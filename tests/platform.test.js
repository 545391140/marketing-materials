import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import worker from "../dist/server/index.js";
import adminWorker from "../dist/admin/index.js";
import { allowed } from "../server/access.js";
import { JSDOM, VirtualConsole } from "jsdom";
import { unzipSync, strFromU8 } from "fflate";
function backend() {
  const objects = new Map();
  return {
    BUCKET: {
      async get(k) {
        const o = objects.get(k);
        return o
          ? {
              etag: o.tag,
              body: o.bytes,
              text: async () => Buffer.from(o.bytes).toString(),
            }
          : null;
      },
      async put(k, v, opt) {
        const o = objects.get(k),
          p = opt?.onlyIf;
        if (
          (p?.etagMatches && o?.tag !== p.etagMatches) ||
          (p?.etagDoesNotMatch === "*" && o)
        )
          return null;
        const val = {
          tag: crypto.randomUUID(),
          bytes: typeof v === "string" ? Buffer.from(v) : v,
        };
        objects.set(k, val);
        return { etag: val.tag };
      },
    },
    DEMO_MODE: "true",
  };
}
function harness(env = backend()) {
  const jar = new Map();
  const get = async (path, body, extra = {}) => {
    const headers = {
      cookie: [...jar].map(([k, v]) => k + "=" + v).join("; "),
      "x-material-client": "hub",
      ...extra,
    };
    if (body && !(body instanceof FormData))
      headers["content-type"] = "application/json";
    const req = new Request(new URL(path, "https://local.test"), {
      headers,
      method: body ? "POST" : "GET",
      body: body
        ? body instanceof FormData
          ? body
          : JSON.stringify(body)
        : undefined,
    });
    const r = await worker.fetch(req, env);
    for (const v of r.headers.getSetCookie()) {
      const pair = v.split(";")[0].split("=");
      jar.set(pair[0], pair[1]);
    }
    return r;
  };
  const data = async () => {
    const r = await get("/api/state");
    assert.equal(r.status, 200);
    return r.json();
  };
  const act = async (a, expect = 200) => {
    const r = await get("/api/actions", a);
    assert.equal(r.status, expect, await r.text());
  };
  const user = async (id) =>
    assert.equal((await get("/api/profile", { id })).status, 200);
  return { get, data, act, user, env, jar };
}
test("detail views are counted across sessions and only for visible published materials", async () => {
  const env = { ...backend(), LOCAL_RUNTIME: true, LOCAL_WORKSPACE: "view-counts" };
  const first = harness(env), second = harness(env);
  await second.user("sales");
  const id = (await first.data()).materials.find(m => m.id === "campus").id;
  const view = { op: "viewMaterial", id };
  const responses = await Promise.all([first.get("/api/actions", view), second.get("/api/actions", view)]);
  const counts = await Promise.all(responses.map(async r => {
    assert.equal(r.status, 200);
    return (await r.json()).viewCount;
  }));
  assert.deepEqual(counts.sort(), [1, 2]);
  await first.act({ ...view, id: "internal" }, 404);
  await first.act({ ...view, id: "missing" }, 404);
  assert.equal((await first.data()).materials.find(m => m.id === id).viewCount, 2);
  assert.equal((await second.data()).materials.find(m => m.id === id).viewCount, 2);
});

test("built-in roles can be updated in place without reassigning existing users", async () => {
  const h = harness();
  await h.user("admin");
  const builtin = (await h.data()).admin.system.roles.find(r=>r.id==="editor");
  await h.act({op:"saveRole",id:builtin.id,version:0,name:"新版内容编辑"});
  const renamed = (await h.data()).admin.system.roles.find(r=>r.id===builtin.id);
  assert.equal(renamed.name,"新版内容编辑");
  assert.equal(renamed.legacy,true);
  assert.deepEqual(renamed.caps,builtin.caps);
  const change = {op:"saveRole",id:builtin.id,version:renamed.version,name:renamed.name,menuIds:["catalog"]};
  await h.act(change);
  await h.act(change,409);
  const matches = (await h.data()).admin.system.roles.filter(r=>r.id===builtin.id);
  assert.equal(matches.length,1);
  assert.equal(matches[0].builtin,true);
  assert.deepEqual(matches[0].menuIds,["catalog"]);
  await h.user("editor");
  assert.deepEqual((await h.data()).user.scopes[0].caps,["catalog"]);
  await h.act({op:"library",kind:"category",name:"内置角色授权回归"});
  await h.act({...change,version:matches[0].version},403);
});

test("role lifecycle suspends and restores grants, rejects stale changes, and removes deleted roles", async () => {
  const h = harness();
  await h.user("admin");
  const name = "角色生命周期验证";
  await h.act({op:"saveRole", name, menuIds:["gaps"]});
  const lookup = async id => (await h.data()).admin.system.roles.find(r => r.id === id);
  const role = (await h.data()).admin.system.roles.find(r => r.name === name);
  const assign = {op:"assignRoles", userId:"sales", bg:"EBG", ids:[role.id], version:0};
  const toggle = {op:"setRoleActive", id:role.id, active:false, version:role.version};
  await h.act(assign);
  await h.act(toggle);
  await h.act(toggle, 409);
  await h.act({...assign, userId:"editor"}, 400);
  await h.user("sales");
  assert.equal((await h.get("/api/admin/gaps")).status, 403);
  assert.deepEqual((await h.data()).user.scopes[0].ids, []);
  await h.act({...toggle, active:true, version:2}, 403);
  await h.act({op:"deleteRole", id:role.id, version:2}, 403);
  await h.user("admin");
  await h.act({op:"saveRole", id:role.id, version:2, name:name+"改名", menuIds:["gaps"]});
  assert.equal((await lookup(role.id)).active, false);
  await h.act({...toggle, version:3, active:true});
  await h.user("sales");
  assert.equal((await h.get("/api/admin/gaps")).status, 200);
  await h.user("admin");
  await h.act({op:"deleteRole", id:role.id, version:4});
  assert.equal(await lookup(role.id), undefined);
  const user = (await h.data()).admin.system.accounts.find(p => p.id === "sales");
  assert.deepEqual(user.scopes[0].ids, []);
  assert.equal(user.version, 2);
  await h.act({...assign, version:2}, 400);
  await h.act({op:"setRoleActive", id:"editor", active:false, version:0});
  await h.act({op:"setRoleActive", id:"editor", active:true, version:1});
  await h.act({op:"deleteRole", id:"editor", version:2});
  assert.equal(await lookup("editor"), undefined);
  await h.act({op:"saveRole", id:"editor", version:3, name:"已删除角色"},409);
  await h.user("editor");
  assert.deepEqual((await h.data()).user.scopes[0].caps, []);
});

test("menu grants are saved server-side, grant all mapped operations, and revoke on role edit", async () => {
  const h = harness();
  await h.user("admin");
  const create = {op:"saveRole",name:"菜单授权回归",menuIds:["materials", "gaps"],caps:["roles", "catalog"]};
  await h.act({...create,menuIds:["roles"]},400);
  await h.act(create);
  const role = (await h.data()).admin.system.roles.find(r=>r.name===create.name);
  assert.deepEqual(role.menuIds,["materials","gaps"]);
  assert.deepEqual(role.caps,["read","edit","withdraw","gaps"]);
  await h.act({op:"assignRoles",userId:"partner",bg:"EBG",ids:[role.id],version:0},400);
  await h.act({op:"assignRoles",userId:"sales",bg:"EBG",ids:[role.id],version:0});
  await h.user("sales");
  const granted = await h.data();
  assert.deepEqual(granted.user.scopes.map(({bg,menuIds,caps})=>({bg,menuIds,caps})),[
    {bg:"EBG",menuIds:role.menuIds,caps:role.caps},
  ]);
  assert.equal((await h.get("/api/admin/gaps")).status,200);
  const upload = new FormData();
  upload.append("file",new Blob(["role test"],{type:"text/plain"}),"role.txt");
  assert.equal((await h.get("/api/upload",upload)).status,200);
  await h.act({op:"library",kind:"category",name:"无目录权限"},403);
  await h.act({...create, name:"不能自行授权"},403);
  await h.user("admin");
  await h.act({op:"saveRole",id:role.id,name:role.name,version:role.version,menuIds:["flow"]});
  await h.act({op:"saveRole",id:role.id,name:role.name,version:role.version,menuIds:[]},409);
  await h.user("sales");
  assert.deepEqual((await h.data()).user.scopes[0].menuIds,["flow"]);
  assert.equal((await h.get("/api/admin/gaps")).status,403);
  assert.equal((await h.get("/api/upload",upload)).status,403);
  await h.act({op:"reassignStep",id:"test"},403);
  await h.act({op:"saveFlow",name:"菜单授予流程配置",bg:"EBG",priority:1,active:true,steps:[{name:"发布审批",reviewerId:"reviewer"}]});
  await h.act({op:"saveFlow",name:"不同 BG",bg:"SBG",priority:1,active:true,steps:[{name:"发布审批"}]},403);
});

test("catalog rename preserves material references and disabling only blocks new assignments", async () => {
  const h = harness();
  await h.user("admin");
  const base = (await h.data()).admin.published.find(m=>m.id==="retail");
  const renamed = base.cat + "（新版）";
  await h.act({op:"library",kind:"category",name:base.cat},409);
  await h.act({op:"library",kind:"category",originalName:base.cat,name:renamed,description:"目录说明",active:false});
  const updated = (await h.data()).admin;
  assert.deepEqual(updated.library.entries.category.find(x=>x.name===renamed),{name:renamed,description:"目录说明",active:false});
  assert.equal(updated.published.find(m=>m.id===base.id).cat,renamed);
  await h.user("partner");
  const visible = await h.data();
  assert.equal(visible.materials.find(m=>m.id===base.id).cat,renamed);
  assert(!visible.library.catalog.category.includes(renamed));
  await h.user("editor");
  const prior = (await h.data()).admin.published.find(m=>m.id===base.id);
  const save = {...prior,op:"save",id:"",mid:prior.id,submit:false};
  await h.act(save);
  const upload = new FormData();
  upload.append("file",new Blob(["catalog test"],{type:"text/plain"}),"catalog.txt");
  const file = await (await h.get("/api/upload",upload)).json();
  const draft = {...save,mid:"",industry:"",files:[{id:file.id,usage:"伙伴学习",inherit:true}]};
  await h.act(draft,400);
  await h.user("admin");
  await h.act({op:"library",kind:"category",originalName:renamed,name:renamed,active:true});
  await h.user("editor");
  await h.act(draft);
});

test("门户资料库目录按配置顺序返回启用名称，并隔离没有资料库菜单的角色", async () => {
  const h = harness();
  const portalState = async () => {
    const response = await h.get("/api/portal/state");
    assert.equal(response.status,200);
    return response.json();
  };
  const baseline = await portalState();
  const kinds = {type:"type",category:"cat",product:"product",solution:"solution"};
  assert.deepEqual(Object.keys(baseline.library.catalog),[...Object.keys(kinds),"industry"]);
  await h.user("admin");
  const adminCatalog = (await h.data()).admin.library.entries;
  const added = "测试启用目录", renamed = "测试启用目录（改名）", last = "测试末尾目录";
  for (const kind of Object.keys(kinds)) {
    assert.deepEqual(baseline.library.catalog[kind],adminCatalog[kind].filter(row=>row.active!==false).map(row=>row.name));
    await h.act({op:"library",kind,name:added,description:"后台目录说明",fields:["后台扩展字段"]});
    await h.act({op:"library",kind,name:last});
  }
  await h.user("partner");
  const created = await portalState();
  assert.equal(created.admin,null);
  assert.deepEqual(created.materials,baseline.materials);
  for (const [kind,field] of Object.entries(kinds)) {
    assert.deepEqual(created.library.catalog[kind],[...baseline.library.catalog[kind],added,last]);
    assert(!created.materials.some(m=>m[field]===added));
  }
  await h.user("admin");
  for (const kind of Object.keys(kinds)) await h.act({op:"library",kind,originalName:added,name:renamed});
  await h.user("partner");
  const updated = await portalState();
  for (const kind of Object.keys(kinds)) {
    assert.deepEqual(updated.library.catalog[kind],[...baseline.library.catalog[kind],renamed,last]);
  }
  await h.user("admin");
  for (const kind of Object.keys(kinds)) await h.act({op:"library",kind,originalName:renamed,name:renamed,active:false});
  await h.user("partner");
  const disabled = await portalState();
  for (const kind of Object.keys(kinds)) {
    assert.deepEqual(disabled.library.catalog[kind],[...baseline.library.catalog[kind],last]);
  }
  await h.user("admin");
  for (const kind of Object.keys(kinds)) await h.act({op:"library",kind,originalName:renamed,name:renamed,active:true});
  const saveRole = {op:"saveRole",name:"仅场景包",menuIds:["portal-kits"]};
  await h.act(saveRole);
  const role = (await h.data()).admin.system.roles.find(r=>r.name===saveRole.name);
  await h.act({op:"assignRoles",userId:"partner",bg:"EBG",ids:[role.id],version:0});
  await h.user("partner");
  const isolated = await portalState();
  assert.deepEqual(isolated.user.scopes[0].menuIds,["portal-kits"]);
  assert.equal(isolated.user.scopes[0].caps.includes("browse"),true);
  assert.deepEqual(isolated.library.catalog,{type:[],category:[],product:[],solution:[],industry:[]});
  assert.deepEqual(isolated.materials,baseline.materials);
  assert.deepEqual(isolated.library.types,baseline.library.types);
  assert.deepEqual(isolated.library.categories,baseline.library.categories);
  await h.user("admin");
  await h.act({...saveRole,id:role.id,version:role.version,menuIds:["resources"]});
  await h.user("partner");
  const enabled = await portalState();
  assert.deepEqual(enabled.library.catalog,updated.library.catalog);
});

test("local demo industries can be managed without changing signing catalog entries", async () => {
  const h = harness({...backend(),LOCAL_RUNTIME:true});
  await h.user("admin");
  const names = ["教育","零售","制造"];
  const {admin} = await h.data();
  assert.deepEqual(admin.audienceCatalog.industries.map(row => row.value), names);
  assert.deepEqual(admin.library.entries.industry.map(row => row.name), names);
  const change = {op:"library",kind:"industry",name:"教育",originalName:"教育"};
  await h.act({...change,name:"改名",active:false},400);
  await h.act({...change,description:"修改说明",active:false},400);
  assert.deepEqual((await h.data()).library.catalog.industry,names);
  await h.act({...change,active:false});
  assert.deepEqual((await h.data()).library.catalog.industry, names.slice(1));
  await h.act({...change,active:true});
  assert.deepEqual((await h.data()).library.catalog.industry, names);
  h.env.LOCAL_RUNTIME = false;
  const live = (await h.data()).admin;
  assert.equal(live.audienceCatalog.industries, undefined);
  assert.deepEqual(live.library.entries.industry, []);
});

test("signing dictionaries drive material metadata and BG-specific permissions", async (t) => {
  const codes = "AD AE AF AG AI AL AM AO AR AT AU TH VN".split(" ");
  const requests = [];
  t.mock.method(globalThis,"fetch",async (url, init) => {
    assert.equal(url.origin,"https://signing.invalid");
    assert.equal(init.headers.token,"test-signing-token");
    assert.equal(init.redirect,"error");
    const key = url.pathname.split("/").at(-1);
    requests.push(key);
    const data = {
      getChannelMainIndustry: ["System Integration"],
      getAllCountries: codes.map(code=>({code,name:"Country " + code,oldcode:"legacy"})),
      getPartnerType: url.searchParams.get("partnerType") === "2" ? [{code:"RDP",name:"RDP Partner"}] : [{code:"SUB",name:"ADP"}],
    }[key];
    assert(data);
    return Response.json({status:"200",data});
  });
  const h = harness({ ...backend(), SIGNING_API_BASE_URL:"https://signing.invalid/partners-customer-service", SIGNING_API_TOKEN:"test-signing-token" });
  assert.equal((await h.get("/api/admin/state")).status,403);
  assert.equal(requests.length,0);
  await h.user("editor");
  const {admin} = await h.data();
  assert.equal(admin.audienceCatalog.signingStatus,"connected");
  assert.deepEqual(admin.audienceCatalog.industries,[{value:"System Integration",label:"System Integration"}]);
  assert.deepEqual(admin.audienceCatalog.countries.map(x=>x.value),codes);
  assert.deepEqual(admin.audienceCatalog.partnerTypesByBg,{
    EBG:[{value:"RDP",label:"RDP Partner"}], SBG:[{value:"SUB",label:"ADP"}],
  });
  const base = admin.published.find(m=>m.id==="retail");
  const scope = {role:"伙伴",bg:"EBG",region:"全部",country:["TH","VN"],channel:["RDP"]};
  const save = {...base, op:"save", id:"", mid:base.id, defaultView:[scope], defaultDownload:[],
    files:base.files.map(f=>({...f,inherit:true})), markets:codes, industry:"System Integration"};
  await h.act(save,400); // A signing value still needs an enabled catalog entry.
  await h.user("admin");
  const entry = {op:"library",kind:"industry",name:"System Integration"};
  await h.act({...entry,name:"Unknown"},400);
  await h.act(entry);
  await h.act(entry,409);
  await h.act({...entry,originalName:entry.name,description:"行业说明",active:false},400);
  await h.act({...entry,originalName:entry.name,fields:["字段"],active:false},400);
  assert.equal((await h.data()).admin.library.entries.industry[0].active,true);
  await h.act({...entry,originalName:entry.name,active:false});
  assert.deepEqual((await h.data()).admin.library.entries.industry,[{name:entry.name,description:"",active:false}]);
  await h.user("editor");
  await h.act(save,400);
  await h.user("admin");
  await h.act({...entry,originalName:entry.name,active:true});
  await h.user("editor");
  await h.act({...save,industry:"Not in dictionary"},400);
  await h.act({...save,defaultView:[{...scope,channel:["SUB"]}]},400);
  await h.act(save);
  const draft = (await h.data()).admin.drafts.find(d=>d.mid===base.id);
  assert.deepEqual(draft.markets,codes);
  assert.equal(draft.industry,"System Integration");
  assert.deepEqual(draft.defaultView[0].country,["TH","VN"]);
  assert.equal(requests.length,4);
});

test("signed-in partner search, indirect visibility, preview-only and isolation", async () => {
  const h = harness();
  const d = await h.data();
  assert.equal(d.admin, null);
  assert(!d.materials.some((m) => m.id === "internal"));
  assert.equal(d.materials.find((m) => m.id === "campus").files.length, 1);
  assert.equal(
    (await h.get("/api/file?m=campus&f=campus-internal")).status,
    404,
  );
  assert.equal(
    (await h.get("/api/file?m=compare&f=compare-main&mode=download")).status,
    403,
  );
  assert.equal((await h.get("/api/file?m=compare&f=compare-main")).status, 200);
  await h.act({ op: "library", kind: "category", name: "x" }, 403);
  await h.act({ op: "request", title: "测试需求", purpose: "首访" });
  assert.equal((await harness(h.env).data()).requests.length, 0);
  assert.equal(
    allowed(
      {
        role: "partner",
        grants: [
          { bg: "A", region: "北", channel: "总代" },
          { bg: "B", region: "南", channel: "经销" },
        ],
      },
      [{ role: "伙伴", bg: "B", region: "北", channel: "全部" }],
    ),
    false,
  );
});
test("attachment ZIP includes only permitted originals and keeps duplicate names distinct", async () => {
  const h = harness();
  assert.equal((await h.get("/api/file-bundle?m=internal")).status, 404);
  assert.equal((await h.get("/api/file-bundle?m=compare")).status, 403);
  await h.user("editor");
  const files = [];
  for (const content of ["第一份", "第二份", "仅预览"]) {
    const form = new FormData();
    form.append("file", new Blob([content]), "同名.txt");
    const upload = await h.get("/api/upload", form);
    assert.equal(upload.status, 200);
    files.push(await upload.json());
  }
  const view = [{role:"伙伴", bg:"EBG", region:"东南亚", country:["VN"], channel:["集成"]}];
  await h.act({op:"save", title:"打包测试", summary:"附件下载", submit:true, bg:"EBG", cat:"园区网络", type:"客户案例",
    defaultView:view, defaultDownload:view,
    files:files.map((f, i) => ({id:f.id, inherit:i<2, view, download:i<2 ? view : [], usage:"伙伴学习"}))});
  await h.user("reviewer");
  const draft = (await h.data()).admin.drafts[0];
  await h.act({op:"review", id:draft.id, approve:true});
  await h.user("partnerVn");
  const url = "/api/file-bundle?m=" + draft.mid;
  const response = await h.get(url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/zip");
  assert.match(decodeURIComponent(response.headers.get("content-disposition")), /打包测试\.zip$/);
  assert.equal(response.headers.get("cache-control"), "private,no-store");
  const archive = unzipSync(new Uint8Array(await response.arrayBuffer()));
  assert.deepEqual(Object.keys(archive), ["同名.txt", "同名 (2).txt"]);
  assert.deepEqual(Object.values(archive).map(bytes => strFromU8(bytes)), ["第一份", "第二份"]);
  await h.user("editor");
  await h.act({op:"withdraw", id:draft.mid, comment:"下架测试"});
  await h.user("partnerVn");
  assert.equal((await h.get(url)).status, 404);
});

test("request submitter is a display name while ownership and reporting use the signed-in account", async () => {
  const h = harness();
  const { user } = await h.data();
  const request = { op: "request", title: "测试需求", purpose: "核对提交人" };
  await h.act({ ...request, submitterName: "  " }, 400);
  await h.act(request);
  await h.act({ ...request, submitterName: "  渠道企业 A  " });
  const [custom, original] = (await h.data()).requests;
  assert.equal(custom.submitterName, "渠道企业 A");
  assert.equal(original.submitterName, user.name);
  assert.equal(custom.by, user.id);
  assert.equal(custom.name, user.name);
  assert.equal(custom.country, original.country);
  assert.equal(custom.channel, original.channel);
});

test("request, upload, independent review, deduplicated delivery, withdrawal and revocation", async () => {
  const h = harness();
  await h.data();
  await h.act({
    op: "request",
    title: "连锁客户案例",
    purpose: "客户首访",
    external: true,
  });
  const rq = (await h.data()).requests[0];
  await h.user("editor");
  await h.act({ op: "claim", id: rq.id });
  const form = new FormData();
  form.append(
    "file",
    new Blob(["连锁门店案例\n访谈提纲与对客资料。"]),
    "门店案例.txt",
  );
  const uploaded = await h.get("/api/upload", form);
  assert.equal(uploaded.status, 200);
  const f = await uploaded.json();
  const rules = [{ role: "全部", bg: "EBG", channel: "全部", region: "全部" }];
  const draft = {
    op: "save",
    title: "门店新资料",
    summary: "用于首次拜访",
    type: "客户案例",
    cat: "园区网络",
    defaultView: rules,
    defaultDownload: rules,
    files: [{ id: f.id, inherit: true, usage: "可发客户" }],
    req: rq.id,
    deliveryFiles: [f.id],
    submit: true,
  };
  await h.act(draft);
  const m = (await h.data()).admin.drafts[0];
  await h.act({ op: "review", id: m.id, approve: true }, 403);
  await h.user("partner");
  assert.equal((await h.data()).notices.length, 0);
  await h.user("reviewer");
  await h.act({ op: "review", id: m.id, approve: true });
  await h.act({ op: "review", id: m.id, approve: true }, 403);
  await h.user("partner");
  const d = await h.data();
  assert.equal(d.requests[0].status, "已交付");
  assert.equal(d.notices.length, 1);
  const mat = d.materials.find((x) => x.title === "门店新资料");
  const url = "/api/file?m=" + mat.id + "&f=" + f.id;
  assert.match(await (await h.get(url + "&mode=download")).text(), /首|连锁/);
  await h.act({ op: "fav", id: mat.id });
  await h.user("editor");
  await h.act({ op: "withdraw", id: mat.id, comment: "撤回" });
  await h.user("partner");
  assert.equal((await h.get(url)).status, 404);
  const after = await h.data();
  assert(!after.prefs.fav.includes(mat.id));
  assert.equal(after.requests[0].material, null);
});
test("partner needing a customer version cannot be sent an internal or view-only item", async () => {
  const h = harness();
  await h.data();
  await h.act({
    op: "request",
    title: "外发材料",
    purpose: "投标",
    external: true,
  });
  const id = (await h.data()).requests[0].id;
  await h.user("editor");
  await h.act(
    { op: "deliver", id, mid: "compare", files: ["compare-main"] },
    409,
  );
  await h.act({ op: "ask", id, comment: "需要什么格式？" });
  await h.user("partner");
  await h.act({ op: "reply", id, comment: "PDF" });
  await h.user("editor");
  await h.act({ op: "deliver", id, mid: "campus", files: ["campus-main"] });
  await h.user("partner");
  const d = await h.data();
  assert.equal(d.requests[0].material, "campus");
  assert.equal(d.notices.filter((n) => n.msg.includes("已发布")).length, 1);
});
test("demo switch closed if configured with real portal and absent session", async () => {
  const h = harness({
    ...backend(),
    PC_SESSION_URL: "https://example.invalid/check",
  });
  assert.equal((await h.get("/api/state")).status, 401);
  assert.equal((await h.get("/api/profile", { id: "reviewer" })).status, 401);
});
test("released interface mounts and navigates the library, attachments, request form and editor", async () => {
  const h = harness();
  const html = await (await h.get("/")).text();
  const script = await (await h.get("/app.js")).text();
  const errs = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errs.push(e.message));
  const dom = new JSDOM(html, {
    url: "https://local.test",
    runScripts: "outside-only",
    virtualConsole: vc,
  });
  const w = dom.window;
  w.scrollTo = () => {};
  w.fetch = async (p, o = {}) =>
    h.get(p, o.body ? JSON.parse(o.body) : undefined);
  w.eval(script);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(40);
  let doc = w.document;
  assert.match(doc.body.innerText || doc.body.textContent, /伙伴资料中心/);
  assert(doc.querySelector(".hero"));
  doc.querySelector(".card-name").click();
  await wait(10);
  assert.match(doc.querySelector(".attachment .grow small").textContent.trim(), /^[A-Z0-9]+(?: · \d+ KB)?$/);
  const previewButton = doc.querySelector(".attachment .attachment-preview-btn");
  assert(previewButton.querySelector("svg"));
  assert.equal(previewButton.textContent.trim(), "");
  assert.equal(previewButton.getAttribute("aria-label"), "在线预览");
  assert.equal(doc.querySelector(".dialog .opportunity-picker"), null);
  assert.match(doc.querySelector(".dialog").textContent, /加入清单/);
  const actions = doc.querySelector(".dialog .action-row");
  assert.doesNotMatch(actions.textContent, /联系支持/);
  assert.match(actions.textContent, /反馈问题/);
  const bundle = actions.querySelector(".attachment-bundle");
  assert.match(bundle.textContent, /打包下载/);
  assert.match(bundle.getAttribute("href"), /\/api\/file-bundle\?m=/);
  assert.equal(actions.querySelector(".material-share-btn"), null);
  const corner = doc.querySelector(".detail-corner-actions");
  assert.ok(corner.querySelector(".material-share-btn"));
  assert.equal(corner.querySelector(".material-share-btn").getAttribute("aria-expanded"), "false");
  corner.querySelector('[aria-label="关闭"]').click();
  doc.querySelector(".request-banner button").click();
  await wait(10);
  assert(
    doc.querySelector(".dialog form") || doc.querySelector(".dialog .form"),
  );
  let root = doc.querySelector("#app").__vue__;
  assert(root);
  await root.profile("editor");
  await wait(80);
  assert.equal(doc.querySelector(".studio"),null);
  assert.equal((await (await h.get("/api/portal/state")).json()).admin,null);
  const adminEnv={PORTAL_ORIGIN:"https://local.test",LOCAL_API:{fetch:r=>worker.fetch(r,h.env)}};
  const adminGet=path=>adminWorker.fetch(new Request("https://admin.test"+path,{headers:{cookie:[...h.jar].map(([k,v])=>k+"="+v).join("; ")}}),adminEnv);
  const entry=await adminGet("/");
  assert.equal(entry.status,200);
  const internal=new JSDOM(await entry.text(),{url:"https://admin.test",runScripts:"outside-only",virtualConsole:vc});
  internal.window.fetch=w.fetch;
  internal.window.eval(await (await adminGet("/admin.js")).text());
  dom.window.close();
  await wait(50);
  doc=internal.window.document;
  root=doc.querySelector("#app").__vue__;
  assert(doc.querySelector(".studio"));
  const adminLocation = internal.window.location;
  const adminHistory = internal.window.history;
  const goHistory = async direction => {
    const done = new Promise(resolve => internal.window.addEventListener("popstate", resolve, {once:true}));
    adminHistory[direction]();
    await done;
    await root.$nextTick();
  };
  assert.equal(adminLocation.hash, "#/materials");
  const tableStudio = doc.querySelector(".studio").__vue__;
  assert(!tableStudio.availableSections.includes("待整理附件"));
  assert(!tableStudio.workItems.some(item => item.section === "待整理附件"));
  assert.doesNotMatch(doc.querySelector(".rail").textContent, /待整理附件/);
  tableStudio.edit();
  tableStudio.$set(tableStudio.form, "coverId", "test-uploaded-cover");
  await tableStudio.$nextTick();
  const coverButton = [...doc.querySelectorAll('.studio form button')].find(b=>b.textContent.trim()==='移除自定义封面');
  assert.equal(coverButton.type, 'button');
  const builtinCover = tableStudio.form.img;
  coverButton.click();
  await tableStudio.$nextTick();
  assert.equal(tableStudio.form.coverId, "");
  assert.equal(tableStudio.form.img, builtinCover);
  assert.equal(tableStudio.$refs.coverInput.value, "");
  assert.equal(coverButton.isConnected, false);
  assert.equal(tableStudio.view, "edit");
  tableStudio.back();
  await tableStudio.$nextTick();
  const retailRow = tableStudio.a.published.find(m => m.id === "retail");
  assert.equal(tableStudio.matchesState({...retailRow, published:true, reviewOn:""}, "待内容复核"), false);
  assert.equal(tableStudio.matchesState({...retailRow, published:true, reviewOn:"2000-01-01"}, "待内容复核"), true);
  const expiresBefore = retailRow.expires;
  const today = new Date().toISOString().slice(0, 10);
  tableStudio.$set(retailRow, "expires", today);
  await tableStudio.$nextTick();
  const materialsTable = doc.querySelector('[aria-label="资料管理列表"] table');
  const headers = [...materialsTable.tHead.rows[0].cells].map(cell => cell.textContent.trim());
  const row = [...materialsTable.tBodies[0].rows].find(row => row.cells[0].textContent.startsWith(retailRow.title));
  assert.equal(row.cells[headers.indexOf("资料名称")].textContent.includes(today), false);
  const expiryCell = row.cells[headers.indexOf("到期日期")];
  assert.equal(expiryCell.firstChild.textContent.trim(), today);
  assert.equal(expiryCell.querySelector("small").textContent, "即将到期");
  retailRow.expires = "";
  await tableStudio.$nextTick();
  assert.equal(expiryCell.textContent.trim(), "长期有效");
  retailRow.expires = expiresBefore;
  await tableStudio.$nextTick();
  [...row.querySelectorAll("button")].find(b => b.textContent.trim() === "查看").click();
  await tableStudio.$nextTick();
  assert.equal(adminLocation.hash, "#/materials/retail");
  await goHistory("back");
  assert(doc.querySelector('[aria-label="资料管理列表"]'));
  await goHistory("forward");
  assert.equal(adminLocation.hash, "#/materials/retail");
  const reopened = new JSDOM(await (await adminGet('/')).text(), {url:adminLocation.href, runScripts:'outside-only', virtualConsole:vc});
  reopened.window.fetch = w.fetch;
  reopened.window.eval(await (await adminGet('/admin.js')).text());
  try {
    await wait(40);
    assert.equal(reopened.window.document.querySelector('.material-detail dd').textContent, retailRow.title);
    reopened.window.location.hash = '#/roles';
    await wait(15);
    assert.equal(reopened.window.location.hash, '#/materials');
    assert.equal(reopened.window.document.querySelector('[aria-label="业务角色列表"]'), null);
    reopened.window.location.hash = '#/materials/missing';
    await wait(15);
    assert.equal(reopened.window.location.hash, '#/materials');
    assert.equal(reopened.window.document.querySelector('.material-detail'), null);
  } finally {
    reopened.window.close();
  }
  const detail = doc.querySelector(".material-detail");
  assert.equal(detail.querySelector("h2").textContent, "查看资料");
  assert.equal(detail.querySelector("dd").textContent, retailRow.title);
  assert.equal(detail.querySelector(".form-cols dt").textContent, "资料类型");
  const attachmentTable = detail.querySelector('.detail-attachment-table');
  assert.deepEqual([...attachmentTable.querySelectorAll('thead th')].map(el => el.textContent), ['附件名称', '附件用途', '类型 / 大小', '权限设置', '客户分享', '操作']);
  assert.deepEqual([...attachmentTable.querySelectorAll('.detail-attachment th')].map(el => el.textContent), Array.from(retailRow.files, f => f.name));
  const scopeDetails = attachmentTable.querySelector('.detail-attachment details');
  scopeDetails.querySelector('summary').click();
  assert.equal(scopeDetails.open, true);
  assert.match(scopeDetails.textContent, /可查看.*可下载/s);
  assert.equal(detail.querySelectorAll('.detail-attachment button[aria-label^="预览附件："]').length, retailRow.files.length);
  assert(detail.querySelector(".audience-panel"));
  assert.match(detail.textContent, /流转记录/);
  tableStudio.historyRows = [
    {action:"审核发布 v1", name:"测试审核人", date:"2026-11-22T08:00:00Z", note:"审核通过", owner:"测试编辑", filenames:["资料.pdf"]},
    {action:"终审通过，等待定时发布", name:"测试审核人", date:"2026-11-21T10:00:00Z", note:"2026-11-25T10:00:00Z"},
    {action:"节点通过：产品审核", name:"测试审核人", date:"2026-11-21T09:00:00Z"},
    {action:"提交审核", name:"测试编辑", date:"2026-11-21T08:00:00Z"},
  ];
  await tableStudio.$nextTick();
  const history = detail.querySelector("details.material-history");
  const historyToggle = history.querySelector(":scope > summary");
  assert.equal(historyToggle.textContent.trim(), "流转记录");
  assert.equal(history.open, true);
  historyToggle.click();
  assert.equal(history.open, false);
  historyToggle.click();
  assert.equal(history.open, true);
  const events = [...history.querySelectorAll(".history-timeline > li")];
  assert.deepEqual(events.map(event => event.querySelector("strong").textContent), ["审核发布 v1", "终审通过，等待定时发布", "节点通过：产品审核", "提交审核"]);
  assert.deepEqual(events.map(event => event.classList.contains("history-event-approved")), [true, true, false, false]);
  assert.equal(events[0].querySelector("time").dateTime, "2026-11-22T08:00:00Z");
  assert.match(events[0].textContent, /测试审核人.*审核通过.*资料\.pdf/s);
  assert.equal(events[1].querySelector(".history-note, .history-files"), null);
  assert.equal(events[1].querySelector("time").dateTime, "2026-11-21T10:00:00Z");
  tableStudio.historyRows = [{action:"更新复核责任", name:"周宁", date:"2026-11-30T05:36:52Z", note:"周宁 · 2027-02-28"}];
  await tableStudio.$nextTick();
  assert.equal(detail.querySelector(".history-note").textContent, "周宁");
  assert.equal(detail.querySelector(".history-timeline time").dateTime, "2026-11-30T05:36:52Z");
  assert.doesNotMatch(detail.querySelector(".history-timeline").textContent, /2027-02-28/);
  assert.equal(detail.querySelector('form,input,select,textarea,button:not([aria-label^="预览附件："])'), null);
  doc.querySelector(".studio-main > .text-btn").click();
  await tableStudio.$nextTick();
  assert(doc.querySelector('[aria-label="资料管理列表"]'));
  doc.querySelector(".studio-main .sec-head .btn").click();
  await wait(20);
  assert(doc.querySelector(".upload"));
  assert.doesNotMatch(doc.querySelector("form.form").textContent, /产品型号|搜索别名|使用指南与证据/);
  const batchScope = doc.querySelector(".upload-scope");
  assert(batchScope);
  const inherit = batchScope.querySelector("input[type=checkbox]");
  inherit.click();
  await wait(5);
  assert.equal(batchScope.querySelectorAll(".rule-editor").length,2);
  inherit.click();
  await wait(5);
  assert.equal(batchScope.querySelectorAll(".rule-editor").length,0);
  const permissions = doc.querySelector(".audience-panel");
  assert(permissions && permissions.open);
  const country = permissions.querySelector(".scope-picker");
  country.open = true;
  await wait(15);
  const countrySearch = country.querySelector('input[type="search"]');
  assert.equal(doc.activeElement, countrySearch);
  countrySearch.value = "TH";
  countrySearch.dispatchEvent(new internal.window.Event("input", { bubbles: true }));
  await wait(5);
  const options = [...country.querySelectorAll("label")];
  assert(!options.some(el => el.textContent.includes("安道尔")));
  const th = options.find(el => el.textContent.includes("泰国"));
  assert(th);
  th.querySelector("input").click();
  await wait(5);
  assert.equal(country.querySelector("summary").textContent.trim(),"泰国");
  countrySearch.dispatchEvent(new internal.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(country.open, false);
  assert.equal(doc.activeElement, country.querySelector("summary"));
  const add = [...permissions.querySelectorAll("button")].find((b) => b.textContent.includes("添加授权组"));
  add.click();
  await wait(5);
  assert.equal(permissions.querySelectorAll("fieldset").length,3);
  const studio = doc.querySelector(".studio").__vue__;
  const base = studio.a.published.find((m) => m.id === "retail");
  studio.edit(base);
  await studio.$nextTick();
  const use = name => [...doc.querySelector('.file-edit .attachment-usage-options').querySelectorAll('label')].find(el => el.textContent.trim() === name).querySelector('input');
  if (!use('伙伴学习').checked) { use('伙伴学习').click(); await studio.$nextTick(); }
  if (!use('可发客户').checked) { use('可发客户').click(); await studio.$nextTick(); }
  assert.equal(use('伙伴学习').checked, true);
  assert.equal(use('可发客户').checked, true);
  use('仅内部').click();
  await studio.$nextTick();
  assert.equal(use('伙伴学习').checked, false);
  assert.equal(use('可发客户').checked, false);
  assert.equal(studio.form.files[0].customerDownload, false);
  use('伙伴学习').click();
  await studio.$nextTick();
  assert.equal(use('仅内部').checked, false);
  const audience = [{role:"伙伴",bg:"EBG",region:"东南亚",country:["TH"],channel:["经销"]}];
  studio.form.defaultView = audience;
  studio.form.defaultDownload = [];
  studio.setInherit(studio.form.files[0], true);
  await studio.save(true);
  await root.profile("reviewer");
  await wait(40);
  const reviewStudio = doc.querySelector(".studio").__vue__;
  const draft = reviewStudio.a.drafts.find((d) => d.mid === base.id);
  assert(draft);
  const approvalHash = '#/publication-review/' + encodeURIComponent(draft.id);
  adminHistory.replaceState(null, '', '/?review=' + encodeURIComponent(draft.id));
  internal.window.dispatchEvent(new internal.window.PopStateEvent("popstate"));
  await root.$nextTick();
  assert.equal(adminLocation.hash, approvalHash);
  assert.equal(adminLocation.search, '');
  const reviewDetail = doc.querySelector('.material-detail');
  assert.equal(reviewDetail.querySelector('h2').textContent.trim(), '发布审核');
  const displayedFields = [...reviewDetail.querySelectorAll(':scope > dl dt')].map(dt=>dt.textContent.trim());
  assert.deepEqual(displayedFields.slice(0,2), ['资料名称','简介']);
  assert(displayedFields.includes('有效期') && displayedFields.includes('下次内容复核'));
  assert(reviewDetail.querySelector('.detail-cover'));
  assert(reviewDetail.querySelector('.detail-attachment-table .detail-attachment summary'));
  assert(reviewDetail.querySelector('.material-history'));
  const approvalActions = reviewDetail.querySelector('[aria-label="审核操作"]');
  assert.doesNotMatch(approvalActions.textContent, /标准发布审核/);
  assert.doesNotMatch(approvalActions.textContent, /按账号核对发布效果|选择销售或伙伴账号/);
  const progress = reviewDetail.querySelector('.material-history .approval-progress');
  assert.match(progress.querySelector('[aria-current="step"]').textContent, /当前审批节点/);
  const originalReview = reviewStudio.review;
  reviewStudio.review = {...originalReview, approval: {name: '实际方案审批', index: 1,
    steps: [{name: '产品审核'}, {name: '方案审核'}, {name: '终审'}]}};
  const displayedSteps = () => Array.from(progress.querySelectorAll('li'), step => [
    step.querySelector('strong').textContent, step.querySelector('.approval-step-status').textContent, step.classList[1],
  ]);
  await reviewStudio.$nextTick();
  assert.deepEqual(displayedSteps(), [
    ['产品审核', '已完成', 'history-event-approved'],
    ['方案审核', '当前审批节点', 'history-event-current'],
    ['终审', '待审批', 'history-event-pending'],
  ]);
  reviewStudio.review.state = '已退回';
  await reviewStudio.$nextTick();
  assert.equal(progress.querySelector('[aria-current="step"]'), null);
  assert.equal(displayedSteps()[1][1], '已退回');
  reviewStudio.review.state = '待定时发布';
  await reviewStudio.$nextTick();
  assert.deepEqual(displayedSteps().map(step => step[1]), ['已完成', '已完成', '已完成']);
  reviewStudio.review = originalReview;
  await reviewStudio.$nextTick();
  assert.match(approvalActions.textContent, /退回修改/);
  const scopeText = reviewDetail.querySelector(".review-scope").textContent;
  assert.match(scopeText,/新增授权组.*国家 泰国 · 伙伴类型 经销商/);
  assert.match(scopeText,/移除授权组.*国家 全部/);
  // jsdom does not implement native dialog methods; the browser handles focus and modality.
  const dialogProto = internal.window.HTMLDialogElement.prototype;
  dialogProto.showModal = function () { this.open = true; };
  dialogProto.close = function () { this.open = false; };
  await root.profile("admin");
  await wait(20);
  const staffMenu = label => [...doc.querySelectorAll(".rail button")].find(b => b.textContent.trim() === label);
  staffMenu("用户管理").click();
  await wait(10);
  assert.equal(adminLocation.hash, '#/users');
  const userList = doc.querySelector('[aria-label="用户列表"]');
  assert.deepEqual([...userList.querySelectorAll('thead th')].map(th => th.textContent),
    ['姓名', '工号', '锐捷邮箱', '组织', '状态', '业务范围（BG）', '角色', '操作']);
  const staffRow = userList.querySelector('[aria-label="查看授权：周宁"]').closest('tr');
  assert.equal(staffRow.cells[1].textContent, '—');
  assert.equal(staffRow.cells[2].textContent, '—');
  assert.equal(staffRow.cells[5].textContent.trim(), 'EBG');
  assert.equal(staffRow.cells[6].textContent.trim(), '内容编辑');
  assert.equal(userList.querySelector('[aria-label="查看授权：林悦"], [aria-label="查看授权：越南集成商"]'), null);
  const userSearch = doc.querySelector('.system-admin input');
  const searchFor = async text => {
    userSearch.value = text;
    userSearch.dispatchEvent(new internal.window.Event("input", { bubbles: true }));
    await wait(10);
  };
  await searchFor("林悦");
  assert.match(doc.querySelector(".system-admin .empty").textContent, /没有匹配的用户/);
  await searchFor("周宁");
  doc.querySelector('[aria-label="查看授权：周宁"]').click();
  await wait(10);
  const assignableRoles = doc.querySelector('.user-role-grid[aria-label="可分配角色"]');
  assert(assignableRoles.querySelector('input[value="editor"]').checked);
  assert(assignableRoles.querySelectorAll('label.tick > input[type="checkbox"]').length >= 3);
  assert.match(doc.querySelector(".system-admin .action-row .red").textContent, /保存授权/);
  staffMenu("分类与类型").click();
  await wait(10);
  assert.equal(doc.querySelector(".catalog-dialog"), null);
  doc.querySelector(".admin-table tbody button").click();
  await wait(10);
  let dialog = doc.querySelector(".catalog-dialog[open]");
  assert(dialog);
  assert.equal(dialog.querySelector("input").value, doc.querySelector(".admin-table tbody th").textContent.trim());
  dialog.querySelector("button[type=button]").click();
  await wait(10);
  assert.equal(doc.querySelector(".catalog-dialog"), null);
  doc.querySelector(".studio-heading button").click();
  await wait(10);
  dialog = doc.querySelector(".catalog-dialog[open]");
  const input = dialog.querySelector("input");
  assert.equal(input.value, "");
  input.value = "弹窗测试资料类型";
  input.dispatchEvent(new internal.window.Event("input", { bubbles: true }));
  dialog.querySelector("button[type=submit]").click();
  await wait(30);
  assert.equal(doc.querySelector(".catalog-dialog"), null);
  assert.match(doc.querySelector(".admin-table tbody").textContent, /弹窗测试资料类型/);
  const tabs = [...doc.querySelectorAll(".catalog-tabs [role=tab]")];
  assert.deepEqual(tabs.map(t=>t.textContent.trim()), ["资料类型","分类","产品","方案","行业"]);
  const panel = tab=>doc.getElementById(tab.getAttribute("aria-controls"));
  assert.equal(tabs[0].getAttribute("aria-selected"),"true");
  tabs[0].dispatchEvent(new internal.window.KeyboardEvent("keydown", { key:"ArrowRight", bubbles:true }));
  await root.$nextTick();
  assert.equal(doc.activeElement,tabs[1]);
  assert.equal(panel(tabs[0]).style.display,"none");
  assert.match(panel(tabs[1]).textContent,/园区网络/);
  for (const tab of tabs.slice(2,4)) {
    tab.click();
    await root.$nextTick();
    assert.equal(tab.getAttribute("aria-selected"),"true");
    assert.notEqual(panel(tab).style.display,"none");
    doc.querySelector(".studio-heading button").click();
    await root.$nextTick();
    dialog = doc.querySelector(".catalog-dialog[open]");
    assert.equal(dialog.querySelector("h2").textContent.trim(),"新增"+tab.textContent.trim());
    assert.equal(dialog.querySelector("select"),null);
    const name = "测试"+tab.textContent.trim();
    const note = dialog.querySelector("textarea");
    note.value = "目录说明示例";
    note.dispatchEvent(new internal.window.Event("input", { bubbles:true }));
    const field = dialog.querySelector("input");
    field.value = name;
    field.dispatchEvent(new internal.window.Event("input", { bubbles:true }));
    dialog.querySelector("button[type=submit]").click();
    await wait(30);
    assert.equal(doc.querySelector(".catalog-dialog"),null);
    assert.equal(panel(tab).querySelector("tbody th").textContent.trim(),name);
    assert.match(panel(tab).querySelector("tbody").textContent,/目录说明示例/);
    panel(tab).querySelector("tbody button").click();
    await root.$nextTick();
    dialog = doc.querySelector(".catalog-dialog[open]");
    assert.equal(dialog.querySelector("textarea").value,"目录说明示例");
    const renamed = dialog.querySelector("input");
    renamed.value = name + "新版";
    renamed.dispatchEvent(new internal.window.Event("input",{bubbles:true}));
    dialog.querySelector("button[type=submit]").click();
    await wait(30);
    assert.equal(panel(tab).querySelectorAll("tbody tr").length,1);
    assert.equal(panel(tab).querySelector("tbody th").textContent.trim(),name+"新版");
    for (const status of ["停用","启用"]) {
      panel(tab).querySelectorAll("tbody button")[1].click();
      await wait(30);
      assert.equal(panel(tab).querySelector("tbody .badge").textContent.trim(),status);
    }
  }
  tabs[4].click();
  await root.$nextTick();
  assert.match(panel(tabs[4]).textContent,/尚未配置签约字典/);
  assert.equal(doc.querySelector(".studio-heading button"),null);
  const rail = [...doc.querySelectorAll('.rail button')];
  assert(!rail.some(b=>b.textContent.trim()==='菜单权限'));
  rail.find(b=>b.textContent.trim()==='角色管理').click();
  await root.$nextTick();
  [...doc.querySelectorAll('.studio-heading button')].find(b=>b.textContent.trim()==='新建业务角色').click();
  await root.$nextTick();
  const roleForm = doc.querySelector('.system-admin form');
  const roleName = roleForm.querySelector('input[required]');
  roleName.value = '浏览器测试角色';
  roleName.dispatchEvent(new internal.window.Event('input', {bubbles:true}));
  const menuInputs = [...roleForm.querySelectorAll('.role-menu-option input')];
  const allMenus = roleForm.querySelector('[data-role-menu-bulk="all"]');
  const firstGroup = roleForm.querySelector('[data-role-menu-bulk="group"]');
  const groupInputs = [...firstGroup.closest('fieldset').querySelectorAll('.role-menu-option input')];
  const materialsMenu = roleForm.querySelector('input[value="materials"]');
  allMenus.click();
  await root.$nextTick();
  assert(menuInputs.every(input => input.checked));
  assert.match(allMenus.textContent, /取消全部菜单/);
  allMenus.click();
  await root.$nextTick();
  assert(menuInputs.every(input => !input.checked));
  materialsMenu.click();
  await root.$nextTick();
  firstGroup.click();
  await root.$nextTick();
  assert(groupInputs.every(input => input.checked));
  assert(materialsMenu.checked);
  firstGroup.click();
  await root.$nextTick();
  assert(groupInputs.every(input => !input.checked));
  assert(materialsMenu.checked);
  firstGroup.click();
  await root.$nextTick();
  roleForm.querySelector('.action-row button').click();
  await wait(30);
  const saved = [...doc.querySelectorAll('.system-admin tbody tr')].find(row=>row.textContent.includes('浏览器测试角色'));
  assert(saved);
  assert.match(saved.textContent,/资料管理/);
  saved.querySelector('button').click();
  await root.$nextTick();
  assert.equal(doc.querySelector('.system-admin input[value="materials"]').checked,true);
  assert.equal(doc.querySelector('.system-admin input[value="gaps"]').checked,false);
  assert(groupInputs.every(input => doc.querySelector(`.system-admin input[value="${input.value}"]`).checked));
  [...doc.querySelectorAll('.system-admin button')].find(b=>b.textContent.trim()==='返回角色列表').click();
  await root.$nextTick();
  doc.querySelector('button[aria-label="编辑角色：内容编辑"]').click();
  await root.$nextTick();
  const builtinForm = doc.querySelector('.system-admin form');
  assert.doesNotMatch(builtinForm.textContent, /改为按菜单授权/);
  assert.equal(builtinForm.querySelector('input[required]').disabled,false);
  const menu = builtinForm.querySelector('input[value="catalog"]');
  assert.equal(menu.matches(':disabled'),false);
  menu.click();
  await root.$nextTick();
  builtinForm.querySelector('.action-row button').click();
  await wait(30);
  doc.querySelector('button[aria-label="编辑角色：内容编辑"]').click();
  await root.$nextTick();
  assert.equal(doc.querySelector('.system-admin input[value="catalog"]').checked,true);
  assert.deepEqual(errs, []);
  internal.window.close();
});

test("attachment upload accepts exactly 50 MB and rejects larger files", async () => {
  const h = harness();
  await h.user("editor");
  const limit = 50 * 1024 * 1024;
  const upload = size => {
    const form = new FormData();
    form.append("file", new Blob([Buffer.alloc(size, 65)], {type:"text/plain"}), "boundary.txt");
    return h.get("/api/upload", form);
  };
  const accepted = await upload(limit);
  assert.equal(accepted.status, 200, await accepted.clone().text());
  assert((await accepted.json()).id);
  const rejected = await upload(limit + 1);
  assert.equal(rejected.status, 413);
  assert.match(await rejected.text(), /50 MB/);
});

test("Chinese PDF, Office, image and text originals generate controlled previews", async () => {
  const { zipSync, strToU8 } = await import("fflate");
  const { encode: png } = await import("fast-png");
  const { default: jpeg } = await import("jpeg-js");
  const pdfs = JSON.parse(
    await fs.readFile(
      new URL("../server/sample-pdf.json", import.meta.url),
      "utf8",
    ),
  );
  const rgba = {
    data: Uint8Array.from([255, 128, 0, 255]),
    width: 1,
    height: 1,
  };
  const inputs = [
    ["PDF.pdf", Buffer.from(pdfs["campus-main"], "base64"), "智慧园区"],
    [
      "提纲.docx",
      zipSync({
        "word/document.xml": strToU8(
          "<w:p><w:r><w:t>拜访提纲</w:t></w:r></w:p>",
        ),
      }),
      "拜访提纲",
    ],
    [
      "演示.pptx",
      zipSync({
        "ppt/slides/slide1.xml": strToU8(
          "<a:p><a:r><a:t>客户演示</a:t></a:r></a:p>",
        ),
      }),
      "客户演示",
    ],
    ["说明.txt", Buffer.from("首访提纲"), "首访提纲"],
    ["图片.png", png({ ...rgba, channels: 4 }), "image/png"],
    ["封面.jpg", jpeg.encode(rgba, 90).data, "image/jpeg"],
  ];
  const h = harness();
  await h.data();
  await h.user("editor");
  const files = [];
  for (const [name, bytes] of inputs) {
    const fd = new FormData();
    fd.append("file", new Blob([bytes]), name);
    const r = await h.get("/api/upload", fd);
    const v = await r.json();
    assert.equal(r.status, 200, JSON.stringify(v));
    files.push({ ...v, inherit: true, usage: "可发客户" });
  }
  const rules = [{ role: "全部", bg: "EBG", region: "全部", channel: "全部" }];
  await h.act({
    op: "save",
    title: "附件验证",
    type: "客户案例",
    cat: "园区网络",
    summary: "预览",
    defaultView: rules,
    defaultDownload: [],
    files,
    submit: true,
  });
  const m = (await h.data()).admin.drafts[0];
  for (const [i, f] of files.entries()) {
    const r = await h.get("/api/file?draft=1&m=" + m.id + "&f=" + f.id);
    assert.equal(r.status, 200);
    if (i >= 4) {
      assert.equal(r.headers.get("content-type"), inputs[i][2]);
      assert((await r.arrayBuffer()).byteLength > 0);
    } else assert((await r.json()).text.includes(inputs[i][2]), f.name);
  }
});

test("update remains private until independent review; deadline and click-through stay current", async () => {
  const h = harness();
  const initial = await h.data();
  const base = initial.materials.find((m) => m.id === "retail");
  await h.act({ op: "fav", id: base.id });
  await h.act({ op: "list", id: base.id });
  const due = new Date(Date.now() + 8 * 86400000).toISOString().slice(0, 10);
  const expires = new Date(Date.now() + 3 * 86400000)
    .toISOString()
    .slice(0, 10);
  await h.act({ op: "checklist", deadline: due, notes: "检查资料有效期" });
  await h.user("reviewer");
  await h.act({
    op: "library",
    kind: "type",
    name: "经营指南",
    fields: ["适用主体"],
  });
  await h.user("editor");
  const source = (await h.data()).admin.published.find((m) => m.id === base.id);
  await h.act({
    ...source,
    id: "",
    mid: source.id,
    op: "save",
    type: "经营指南",
    fields: { 适用主体: "试点伙伴" },
    title: "门店拜访新版",
    expires,
    submit: true,
  });
  const draft = (await h.data()).admin.drafts[0];
  await h.user("partner");
  assert.equal(
    (await h.data()).materials.find((m) => m.id === base.id).title,
    base.title,
  );
  await h.user("reviewer");
  await h.act({ op: "review", id: draft.id, approve: true });
  await h.user("partner");
  const d = await h.data(),
    latest = d.materials.find((m) => m.id === base.id);
  assert.equal(latest.version, 2);
  assert.equal(latest.fields["适用主体"], "试点伙伴");
  assert(latest.expires < d.prefs.deadline);
  const inbox = await (await h.get("/api/inbox")).json();
  assert(inbox.notices.some((n) => n.msg.includes("即将到期")));
  await h.act({ op: "read" });
  assert((await h.data()).notices.every((n) => n.read));
});

test("scene kits go through independent review and hide inaccessible references", async () => {
  const h = harness();
  await h.data();
  await h.user("editor");
  await h.act({
    op: "savePack",
    title: "试点拜访包",
    intro: "适合首次见面",
    steps: ["先确认客户场景"],
    refs: ["internal", "campus"],
    img: "hero",
  });
  const pending = (await h.data()).admin.packDrafts[0];
  await h.act({ op: "packReview", id: pending.id, approve: true }, 403);
  await h.user("reviewer");
  await h.act({ op: "packReview", id: pending.id, approve: true });
  await h.user("partner");
  assert.deepEqual(
    (await h.data()).packs.find((k) => k.title === "试点拜访包").refs,
    ["campus"],
  );
  const original = (await h.data()).packs.find(k => k.title === '试点拜访包');
  await h.act({op: 'setPackActive', id: original.id, active: false}, 403);
  const revision = {op: 'savePack', baseId: original.id, title: '更新后的拜访包', intro: original.intro,
    steps: original.steps, refs: ['campus'], img: original.img};
  await h.user('editor');
  await h.act(revision);
  const updatedDraft = (await h.data()).admin.packDrafts.find(k => k.baseId === original.id);
  assert(updatedDraft);
  await h.act(revision, 409);
  await h.user('partner');
  assert.equal((await h.data()).packs.find(k => k.id === original.id).title, original.title);
  await h.user('editor');
  await h.act({op: 'setPackActive', id: original.id, active: false});
  await h.user('reviewer');
  await h.act({op: 'packReview', id: updatedDraft.id, approve: true});
  await h.user('partner');
  const hidden = await h.data();
  assert(!hidden.packs.some(k => k.id === original.id));
  assert(hidden.materials.some(m => m.id === 'campus'));
  await h.user('editor');
  const disabled = (await h.data()).admin.packs.find(k => k.id === original.id);
  assert.equal(disabled.active, false);
  assert.equal(disabled.title, revision.title);
  await h.act({op: 'setPackActive', id: original.id, active: true});
  await h.user('partner');
  assert.equal((await h.data()).packs.find(k => k.id === original.id).title, revision.title);
});

test("portal message adapter retries failures with one stable delivery key", async () => {
  const { sendPortalNotifications } = await import(
    "../server/portal-notifications.js"
  );
  const env = {
    ...backend(),
    PC_SESSION_URL: "https://example.invalid/session",
    PC_MESSAGE_URL: "https://example.invalid/messages",
    PC_SERVICE_TOKEN: "test-only",
  };
  await env.BUCKET.put(
    "state/portal",
    JSON.stringify({
      notices: [
        { to: "test", key: "delivery-1", msg: "资料已发布", rid: "RQ-1" },
      ],
    }),
  );
  const attempts = [];
  const send = async (url, opts) => {
    attempts.push(opts.headers["idempotency-key"]);
    return new Response(null, { status: attempts.length === 1 ? 503 : 204 });
  };
  for (const t of [1000, 2000, 32000, 64000])
    await sendPortalNotifications(env, send, t);
  assert.deepEqual(attempts, ["delivery-1", "delivery-1"]);
  const state = JSON.parse(await (await env.BUCKET.get("state/portal")).text());
  assert.equal(state.notices[0].portalSent, true);
});

test("content feedback routes to its owner; withdrawing referenced evidence removes dependent downloads and cards", async () => {
  const h = harness();
  await h.data();
  await h.act({
    op: "request",
    title: "资料纠错",
    purpose: "需要核实适用型号",
    subjectId: "campus",
  });
  await h.user("editor");
  const before = (await h.data()).admin;
  const issue = before.queue[0];
  assert.equal(issue.category, "资料纠错");
  assert.equal(
    issue.owner,
    before.published.find((x) => x.id === "campus").owner,
  );
  const source = before.published.find((x) => x.id === "retail");
  await h.act({
    ...source,
    id: "",
    mid: source.id,
    op: "save",
    proofId: "campus",
    submit: true,
  });
  await h.user("reviewer");
  const draft = (await h.data()).admin.drafts[0];
  await h.act({ op: "review", id: draft.id, approve: true });
  await h.user("partner");
  assert((await h.data()).materials.some((x) => x.id === "retail"));
  await h.user("editor");
  await h.act({ op: "withdraw", id: "campus", comment: "证据需重新核实" });
  assert.equal(
    (await h.data()).admin.published.find((x) => x.id === "retail")
      .proofNeedsReview,
    true,
  );
  await h.user("partner");
  assert(!(await h.data()).materials.some((x) => x.id === "retail"));
  assert.equal(
    (await h.get("/api/file?m=retail&f=retail-main&mode=download")).status,
    404,
  );
});

test("production portal contract: active grants and scan decisions govern identity and uploads", async (t) => {
  const { profiles } = await import("../server/seed.js");
  let current = profiles.editor,
    clean = false;
  const fetchStub = t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (String(url) === "https://test.invalid/session") {
      assert.equal(opts.headers.Authorization, "Bearer test-session");
      return Response.json({ ...current, active: current.active !== false });
    }
    if (String(url) === "https://test.invalid/scan")
      return Response.json({ clean });
    throw Error("Unexpected outbound call");
  });
  const h = harness({
    ...backend(),
    DEMO_MODE: "false",
    PC_SESSION_URL: "https://test.invalid/session",
    SCAN_URL: "https://test.invalid/scan",
  });
  h.jar.set("pc_session", "test-session");
  assert.equal((await h.data()).demo, false);
  assert.equal((await h.get("/api/profile", { id: "reviewer" })).status, 403);
  const fd = new FormData();
  fd.append("file", new Blob(["测试资料"]), "验证.txt");
  assert.equal((await h.get("/api/upload", fd)).status, 422);
  clean = true;
  assert.equal((await h.get("/api/upload", fd)).status, 200);
  current = { ...profiles.editor, active: false };
  assert.equal((await h.get("/api/state")).status, 401);
  fetchStub.mock.restore();
});

test("country and partner-type groups enforce revisions, attachment limits and live portal contracts", async (t) => {
  const { profiles } = await import("../server/seed.js");
  const audienceCatalog = {
    countries: [{value:"TH",label:"泰国"},{value:"VN",label:"越南"}],
    partnerTypes: [{value:"reseller",label:"经销商"},{value:"si",label:"系统集成商"}],
  };
  let current = { ...profiles.editor, audienceCatalog };
  t.mock.method(globalThis, "fetch", async (url) => Response.json(String(url).includes("/directory") ? profiles.reviewer : current));
  const h = harness({ ...backend(), PC_SESSION_URL:"https://pc.invalid/session",PC_DIRECTORY_URL:"https://pc.invalid/directory",PC_SERVICE_TOKEN:"test" });
  h.jar.set("pc_session", "test");
  current={...profiles.reviewer,audienceCatalog}; await h.data();
  current={...profiles.editor,audienceCatalog};
  const state = await h.data();
  assert.deepEqual(state.admin.audienceCatalog, audienceCatalog);
  const mat = state.admin.published.find((m) => m.id === "retail");
  const rule = (country,channel) => ({role:"伙伴",bg:"EBG",region:"东南亚",country,channel});
  const th = rule(["TH"],["reseller"]), vn = rule(["VN"],["si"]);
  const draft = {...mat, op:"save", id:"", mid:mat.id, defaultView:[th,vn], defaultDownload:[vn],
    files:mat.files.map((f) => ({...f, inherit:true})), submit:true};
  const preview = "/api/file?m=retail&f=retail-main";
  const download = preview + "&mode=download";
  await h.act({...draft, defaultDownload:[rule(["TH","VN"],["si"])]},400);
  await h.act({...draft, defaultView:[rule(["ZZ"],"全部")], defaultDownload:[]},400);
  await h.act({...draft, defaultView:[rule(["TH"],["invented"])], defaultDownload:[]},400);
  await h.act({...draft, files:[{...draft.files[0],inherit:false,view:[th],download:[th]}]},400);
  await h.act(draft);
  const pending = (await h.data()).admin.drafts[0];
  const grant = (country,channel,active = true) => ({bg:"EBG",region:"东南亚",country,channel,active});
  const asPartner = (...grants) => { current = { ...profiles.partner, grants }; };
  asPartner(grant("TH","si"),grant("VN","reseller"));
  assert.equal((await h.get(download)).status,200, "old published rules are still effective");
  current = {...profiles.reviewer,audienceCatalog};
  await h.act({op:"review",id:pending.id,approve:true});
  asPartner(grant("th","reseller"));
  assert.equal((await h.get(preview)).status,200);
  assert.equal((await h.get(download)).status,403);
  await h.act({op:"fav",id:"retail"});
  asPartner(grant("VN","si"));
  assert.equal((await h.get(download)).status,200);
  asPartner(grant("TH","si"),grant("VN","reseller"),grant("VN","si",false));
  const hidden = await h.data();
  assert(!hidden.materials.some((m)=>m.id==="retail"));
  assert(!hidden.packs.some((k)=>k.refs.includes("retail")));
  assert(!hidden.prefs.fav.includes("retail"));
  assert.equal((await h.get(preview)).status,404);
  assert.equal((await h.get(download)).status,404);
  asPartner(grant(undefined,"si"));
  assert.equal((await h.get(preview)).status,404);
});

test("multi-select download coverage preserves country/type pairs across the union", async () => {
  const { subset } = await import("../shared/audience.js");
  const r = (country, channel) => ({role:"伙伴",bg:"EBG",region:"全部",country,channel});
  const selection = [r(["TH","VN"],["A","B"])];
  const view = [r(["TH"],["A","B"]),r(["VN"],["A"]),r(["VN"],["B"])];
  assert(subset(selection,view));
  assert(!subset(selection,view.slice(0,2)));
  assert(!subset([r("全部",["A"])],view));
  assert(subset(selection,[r(undefined,"全部")]));
});

test("upload saves each batch's permission rules and applies them after approval", async () => {
  const h = harness();
  await h.data(); await h.user("editor");
  const th = { role:"伙伴", bg:"EBG", region:"东南亚", country:["TH"], channel:["经销"] };
  const vn = { ...th, country:["VN"], channel:["集成"] };
  const defaults = { defaultView:[th,vn], defaultDownload:[vn] };
  async function upload(name, options, expected=200) {
    const body = new FormData();
    body.append("file",new Blob([name]),name+".txt");
    body.append("permissions", JSON.stringify({...defaults,...options}));
    const r = await h.get("/api/upload",body);
    assert.equal(r.status,expected);
    return r.json();
  }
  await upload("越权", {inherit:false,view:[th],download:[vn]},400);
  await upload("扩大范围", {inherit:false,view:[{...th,region:"全部"}],download:[]},400);
  const v = await upload("越南专享",{inherit:false,view:[vn],download:[vn]});
  assert.deepEqual(v.view,[vn]); assert.deepEqual(v.download,[vn]);
  const all = await upload("继承权限",{inherit:true});
  assert.deepEqual(all.view,[th,vn]); assert.deepEqual(all.download,[vn]);
  await h.act({op:"save",title:"分批授权",summary:"上传权限验证",type:"客户案例",cat:"园区网络",
    ...defaults,files:[v,all].map((f)=>({...f,usage:"伙伴学习"})),submit:true});
  const m=(await h.data()).admin.drafts[0];
  const file=(f,download=false)=>"/api/file?m="+m.mid+"&f="+f.id+(download?"&mode=download":"");
  await h.user("partnerVn");
  assert.equal((await h.get(file(v))).status,404);
  await h.user("reviewer"); await h.act({op:"review",id:m.id,approve:true});
  await h.user("partner");
  assert.equal((await h.get(file(v))).status,404);
  assert.equal((await h.get(file(all))).status,200);
  assert.equal((await h.get(file(all,true))).status,403);
  await h.user("partnerVn");
  assert.equal(await (await h.get(file(v,true))).text(),"越南专享");
});

test("local shared deployment exposes submitted drafts across sessions and approved files only to allowed partners", async () => {
  const env = { ...backend(), LOCAL_RUNTIME: true, LOCAL_WORKSPACE: "local" };
  const editor = harness(env), reviewer = harness(env), partner = harness(env);
  await editor.user("editor");
  await reviewer.user("reviewer");
  partner.jar.set("material_space", "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa");
  const before = await partner.data();
  const input = new FormData();
  input.append("file", new Blob(["release note"]), "release.txt");
  const file = await (await editor.get("/api/upload", input)).json();
  assert.equal((await reviewer.data()).admin.drafts.length, 0);
  const rule = [{ role:"伙伴", bg:"EBG", region:"东南亚", country:["VN"], channel:["集成"] }];
  const save = {op:"save", title:"共享资料", summary:"现场验收", type:"客户案例",cat:"园区网络",
    defaultView:rule, defaultDownload:rule,files:[{id:file.id, inherit:true,usage:"可发客户"}]};
  await editor.act({...save, submit:true});
  const draft = (await reviewer.data()).admin.drafts.find((m) => m.title === save.title);
  assert.equal(draft.state, "待审核");
  await partner.user("partnerVn");
  assert(!(await partner.data()).materials.some((m) => m.id === draft.mid));
  await reviewer.act({op:"review",id:draft.id,approve:true});
  const inbox = await (await partner.get("/api/inbox")).json();
  assert.notEqual(inbox.revision,before.revision);
  const url = "/api/file?m="+draft.mid+"&f="+file.id+"&mode=download";
  assert.equal(await (await partner.get(url)).text(),"release note");
  await partner.user("partner");
  assert.equal((await partner.get(url)).status,404);
});

test("staff recover their own staged upload and trace it through return, publication, revision and withdrawal", async () => {
  const h = harness();
  await h.data();
  await h.user("editor");
  const rules = [{ role: "伙伴", bg: "EBG", region: "东南亚", country: ["VN"], channel: ["集成"] }];
  const form = new FormData();
  form.append("file", new Blob(["渠道资料验收"]), "渠道资料.txt");
  form.append("permissions", JSON.stringify({
    inherit: false, defaultView: rules, defaultDownload: [], view: rules, download: [],
  }));
  const upload = await h.get("/api/upload", form);
  assert.equal(upload.status, 200);
  const file = await upload.json();
  const staged = (await h.data()).admin.pendingUploads;
  assert.equal(staged.length, 1);
  assert.deepEqual(staged[0].view, rules);
  assert.deepEqual(staged[0].download, []);
  assert(!("original" in staged[0]));
  await h.user("reviewer");
  assert.deepEqual((await h.data()).admin.pendingUploads, []);
  await h.user("editor");
  const save = {
    op: "save", title: "集成商手册", summary: "验收", type: "客户案例", cat: "园区网络",
    defaultView: rules, defaultDownload: [], files: [{ ...file, usage: "伙伴学习" }],
  };
  await h.act(save);
  let admin = (await h.data()).admin;
  assert.deepEqual(admin.pendingUploads, []);
  const draft = admin.drafts[0];
  await h.act({ ...save, id: draft.id, submit: true });
  await h.user("reviewer");
  await h.act({ op: "review", id: draft.id, approve: false, comment: "请校对" });
  await h.user("editor");
  await h.act({ ...save, id: draft.id, submit: true });
  await h.user("reviewer");
  await h.act({ op: "review", id: draft.id, approve: true });
  await h.user("editor");
  await h.act({ ...save, mid: draft.mid, revisionNote: "增加目录", submit: true });
  await h.user("reviewer");
  admin = (await h.data()).admin;
  await h.act({ op: "review", id: admin.drafts[0].id, approve: true });
  await h.act({ op: "withdraw", id: draft.mid, comment: "结束使用" });
  const url = "/api/admin/history?id=" + draft.mid;
  const history = await (await h.get(url)).json();
  assert.deepEqual(history.map((e) => e.action), [
    "下架：结束使用", "审核发布 v2", "待审核", "审核发布 v1", "待审核", "退回草稿", "待审核", "草稿",
  ]);
  assert.equal(history[1].note, "增加目录");
  assert.deepEqual(history[1].filenames, ["渠道资料.txt"]);
  assert.equal(history[5].note, "请校对");
  await h.user("partnerVn");
  assert.equal((await h.get(url)).status, 404);
  assert.equal((await h.data()).admin, null);
});

test("configured product, solution and type routes are scoped, frozen per submission and enforce each reviewer", async () => {
  const h = harness();
  await h.data();
  const rule = { op: "saveFlow", name: "产品技术与运营", bg: "EBG", priority: 10, active: true,
    product: "交换机", solution: "分支互联", type: "客户案例", steps: [
      { name: "技术审查", reviewerId: "productReviewer" },
      { name: "运营发布", reviewerId: "reviewer" },
    ] };
  await h.user("editor");
  await h.act(rule, 403);
  await h.user("reviewer");
  await h.act({ op: "library", kind: "product", name: rule.product });
  await h.act({ op: "library", kind: "solution", name: rule.solution });
  await h.act({ ...rule, bg: "other" }, 403);
  await h.act({ ...rule, steps: [{ name: "产品", reviewerId: "editor" }] }, 400);
  await h.act(rule);
  await h.act({ ...rule, name: "重复优先级" }, 409);
  await h.act({ ...rule, name: "案例复核", priority: 20, product: "", solution: "",
    steps: [{ name: "案例核对", reviewerId: "reviewer" }] });
  const config = (await h.data()).admin.approvalRules[0];
  await h.user("editor");
  const fd = new FormData();
  fd.append("file", new Blob(["测试产品资料"]), "产品资料.txt");
  const file = await (await h.get("/api/upload", fd)).json();
  const save = { op: "save", product: rule.product, solution: rule.solution, type: rule.type, cat: "园区网络",
    summary: "测试", title: "技术案例", defaultView: [], defaultDownload: [],
    files: [{ id: file.id, inherit: true, usage: "伙伴学习" }], submit: true };
  const submit = async (patch) => {
    await h.act({ ...save, ...patch });
    return (await h.data()).admin.drafts.find((d) => d.title === (patch.title || save.title));
  };
  assert.equal((await submit({ product: "", title: "其他产品" })).approval.name, "案例复核");
  assert.equal((await submit({ solution: "", title: "其他方案" })).approval.name, "案例复核");
  assert.equal((await submit({ type: "产品资料", title: "其他类型" })).approval.name, "标准发布审核");
  let draft = await submit({});
  assert.equal(draft.approval.name, rule.name);
  const decide = (token, approve = true, status = 200) => h.act({ op: "review", id: draft.id,
    approve, stepToken: token, comment: "已核对" }, status);
  const first = draft.approval.token;
  await h.user("reviewer");
  await decide(first, true, 403);
  await h.act({ ...rule, ...config, active: false });
  await h.act({ ...rule, ...config }, 409);
  await h.user("productReviewer");
  await decide(undefined, true, 409);
  await decide(first);
  let admin = (await h.data()).admin;
  assert(!admin.published.some((m) => m.id === draft.mid));
  draft = admin.drafts.find((d) => d.id === draft.id);
  assert.equal(draft.approval.index, 1);
  await h.user("reviewer");
  await decide(first, true, 409);
  await decide(draft.approval.token, false);
  await h.user("editor");
  draft = await submit({ id: draft.id });
  assert.equal(draft.approval.name, "案例复核");
  assert.equal(draft.approval.index, 0);
  await h.user("reviewer");
  await decide(draft.approval.token);
  admin = (await h.data()).admin;
  assert(!admin.drafts.some((d) => d.id === draft.id));
  const published = admin.published.find((m) => m.id === draft.mid);
  assert.equal(published.product, rule.product);
  assert.equal(published.approval, undefined);
  assert.deepEqual(published.completedApproval, {
    name: draft.approval.name,
    steps: draft.approval.steps.map(({name, reviewerName}) => ({name, reviewerName})),
  });
});

test("role grants govern menus, role approval, revocation, diagnostic, transfer and direct download", async()=>{
  const h=harness();
  await h.data();
  await h.user("admin");
  await h.act({op:"saveRole",name:"方案专家",caps:["browse","read","review"]});
  const role=(await h.data()).admin.system.roles.find(r=>r.name==="方案专家");
  const grant=(id,ids,version=0)=>h.act({op:"assignRoles",userId:id,bg:"EBG",ids,version});
  await grant("sales",[role.id]);
  await h.user("sales");
  const flow={op:"saveFlow",name:"专家复核",bg:"EBG",priority:1,active:true,steps:[{name:"方案核对",roleId:role.id}]};
  await h.act(flow,403);
  await h.act({op:"assignRoles",userId:"editor",bg:"EBG",ids:["flow"],version:0},403);
  await h.user("admin");await h.act(flow);
  await h.user("editor");
  const mat=(await h.data()).admin.published.find(m=>m.id==="retail");
  const save={...mat,id:"",mid:mat.id,op:"save",submit:true,title:"方案新版本"};
  await h.act(save);
  const d=(await h.data()).admin.drafts[0];
  await h.user("reviewer");
  const approve={op:"review",id:d.id,stepToken:d.approval.token,approve:true};
  await h.act(approve,403);
  await h.user("admin");await grant("sales",["viewer"],1);
  assert((await h.data()).admin.stalled.includes(d.id));
  await h.user("sales");await h.act(approve,403);
  await h.user("editor");await h.act({...save,title:"无法送审"},409);
  await h.user("admin");
  await h.act({op:"reassignStep",id:d.id,token:d.approval.token,to:"productReviewer",comment:"专家已调岗"});
  await h.user("productReviewer");
  await h.act(approve,409);
  const next=(await h.data()).admin.drafts.find(x=>x.id===d.id);
  await h.act({...approve,stepToken:next.approval.token});
  await h.user("admin");
  await h.act({op:"saveRole",name:"只读伙伴",caps:["browse"]});
  const limited=(await h.data()).admin.system.roles.find(r=>r.name==="只读伙伴");
  await grant("partner",[limited.id]);
  const diag=await (await h.get("/api/diagnose",{userId:"partner",id:mat.id})).json();
  assert(diag.files.some(f=>f.reason.includes("角色未授权下载")));
  await h.user("partner");
  assert.deepEqual((await h.data()).user.scopes[0].caps,["browse"]);
  await h.act({op:"request",title:"test",purpose:"test"},403);
  assert.equal((await h.get("/api/file?m=retail&f=retail-main&mode=download")).status,403);
});

test("portal BG assignments do not combine one role's scope with another role's operations", async(t)=>{
  const {profiles}=await import("../server/seed.js");
  const user={...profiles.sales,grants:[...profiles.sales.grants,{bg:"SMB",region:"华东",channel:"员工"}]};
  let current=profiles.admin;
  t.mock.method(globalThis,"fetch",async url=>Response.json(String(url).includes("directory")?user:current));
  const h=harness({...backend(),PC_SESSION_URL:"https://pc.invalid/session",PC_DIRECTORY_URL:"https://pc.invalid/directory",
    PC_ADMIN_IDS:"admin",PC_SERVICE_TOKEN:"test"});
  h.jar.set("pc_session","test");
  await h.data();
  await h.act({op:"assignRoles",userId:"sales",bg:"EBG",ids:["reviewer"],version:0});
  await h.act({op:"assignRoles",userId:"sales",bg:"SMB",ids:["editor"],version:1});
  current=user;
  const d=await h.data();
  const m=d.admin.published.find(m=>m.id==="retail");
  await h.act({...m,id:"",mid:m.id,op:"save",bg:"SMB"},403);
  await h.act({op:"withdraw",id:m.id,comment:"错误范围"},403);
  assert(!d.user.scopes.find(g=>g.bg==="EBG").caps.includes("edit"));
  assert(!d.user.scopes.find(g=>g.bg==="SMB").caps.includes("review"));
});

test("platform administrator synchronizes portal directory pages and retains inactive account status",async(t)=>{
  const {profiles}=await import("../server/seed.js");
  let current=profiles.admin;
  t.mock.method(globalThis,"fetch",async (url,options)=>{
    if(String(url).includes("/session")) return Response.json(current);
    assert.equal(options.headers.authorization,"Bearer service");
    const next=new URL(url).searchParams.has("cursor");
    return Response.json({users:[next?{...profiles.editor,active:false}:profiles.sales],next_cursor:next?null:"next"});
  });
  const h=harness({...backend(),PC_SESSION_URL:"https://pc.invalid/session",PC_USERS_URL:"https://pc.invalid/users",
    PC_SERVICE_TOKEN:"service",PC_ADMIN_IDS:"admin"});
  h.jar.set("pc_session","test");
  await h.act({op:"syncDirectory"});
  assert.equal((await h.data()).admin.system.cursor,"next");
  await h.act({op:"syncDirectory"});
  const system=(await h.data()).admin.system;
  assert.equal(system.cursor,"");
  assert(system.accounts.some(p=>p.id==="sales"));
  assert(system.accounts.some(p=>p.id==="editor" && !p.active));
  current=profiles.reviewer;
  await h.act({op:"syncDirectory"},403);
  await h.act({op:"saveFlow",bg:"EBG"},403);
});

test("separate origins share the library and protect the management entry",async()=>{
  const env={...backend(),LOCAL_RUNTIME:true,LOCAL_WORKSPACE:"local",ADMIN_ORIGIN:"https://admin.test"};
  const adminEnv={PORTAL_ORIGIN:"https://portal.test",LOCAL_API:{fetch:r=>worker.fetch(r,env)}};
  const get=(path,id)=>adminWorker.fetch(new Request("https://admin.test"+path,{headers:{cookie:"material_profile="+id}}),adminEnv);
  for(const role of ["partner","partnerVn","sales"]){
    assert.equal((await get("/",role)).status,403);
    assert.equal((await get("/api/admin/state",role)).status,403);
  }
  assert.equal((await get("/","editor")).status,200);
  assert.equal((await get("/app.js","editor")).status,404);
  assert.equal((await worker.fetch(new Request("https://portal.test/admin.js"),env)).status,404);
  assert.equal((await worker.fetch(new Request("https://portal.test/manage"),env)).headers.get("location"),"https://admin.test/");
  const foreign=new Request("https://admin.test/api/profile",{method:"POST",headers:{origin:"https://other.test","x-material-client":"hub"}});
  assert.equal((await adminWorker.fetch(foreign,adminEnv)).status,403);
});

test("scheduled releases wait for final approval and the deadline, then recall only actual version downloaders", async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const env = { ...backend(), LOCAL_RUNTIME: true, LOCAL_WORKSPACE: "schedule-test" };
  const h = harness(env);
  await h.user("editor");
  const data = new FormData();
  data.append("file", new Blob(["投标附件内容"]), "投标附件.txt");
  const upload = await (await h.get("/api/upload", data)).json();
  const rules = [{ role: "伙伴", bg: "EBG", region: "东南亚", country: ["VN"], channel: ["集成"] }];
  const save = { op: "save", title: "排期资料", summary: "越南投标材料", type: "客户案例",
    cat: "园区网络", bg: "EBG", defaultView: rules, defaultDownload: rules,
    files: [{ id: upload.id, inherit: true, usage: "可发客户" }], submit: true };
  const publishAt = new Date(start + 60000).toISOString();
  await h.act({ ...save, publishAt: "2026-12-03T10:00" }, 400);
  await h.act({ ...save, publishAt, expires: "2020-01-01" }, 400);
  await h.act({ ...save, publishAt });
  const draft = (await h.data()).admin.drafts[0];
  const url = "/api/file?mode=download&m=" + draft.mid + "&f=" + upload.id;
  await h.user("reviewer");
  await h.act({ op: "review", approve: true, id: draft.id });
  assert.equal((await h.data()).admin.drafts[0].state, "待定时发布");
  await h.user("editor");
  await h.act({ ...save, id: draft.id }, 409);
  await h.user("partnerVn");
  await h.act({ op: "cancelSchedule", id: draft.id, publishAt }, 403);
  t.mock.timers.setTime(start + 59999);
  assert(!(await h.data()).materials.some(m => m.id === draft.mid));
  assert.equal((await h.get(url)).status, 404);
  t.mock.timers.setTime(start + 60000);
  // Exercise the unattended handler before any visitor reads the library.
  let job;
  worker.scheduled({}, env, { waitUntil: work => { job = work; } });
  await job;
  const persisted = JSON.parse(await (await env.BUCKET.get("state/schedule-test")).text());
  assert.equal(persisted.materials.find(m => m.id === draft.mid).version, 1);
  assert.equal((await h.data()).materials.find(m => m.id === draft.mid).publishedAt, publishAt);
  assert.equal(await (await h.get(url)).text(), "投标附件内容");
  assert.equal(await (await h.get(url)).text(), "投标附件内容");
  await h.user("partner");
  assert.equal((await h.get(url)).status, 404);
  await h.user("editor");
  const later = new Date(start + 120000).toISOString();
  const revise = { ...save, mid: draft.mid, title: "第二版", publishAt: later };
  await h.act(revise);
  const second = (await h.data()).admin.drafts[0];
  await h.user("reviewer");
  await h.act({ op: "review", approve: true, id: second.id });
  await h.user("partnerVn");
  assert.equal((await h.data()).materials.find(m => m.id === draft.mid).title, save.title);
  await h.user("editor");
  await h.act({ op: "cancelSchedule", id: second.id, publishAt: later });
  assert.equal((await h.data()).admin.drafts[0].state, "已退回");
  // Schedule it again, then withdraw the live version before the next release.
  await h.act({ ...revise, id: second.id });
  await h.user("reviewer");
  await h.act({ op: "review", approve: true, id: second.id });
  await h.act({ op: "withdraw", id: draft.mid, version: 2, comment: "校对" }, 409);
  await h.act({ op: "withdraw", id: draft.mid, version: 1, comment: "报价需校对", replacementId: "internal" });
  t.mock.timers.setTime(start + 120000);
  await h.user("partnerVn");
  assert.equal((await h.get(url)).status, 404);
  const notices = (await h.data()).notices.filter(n => n.msg.includes("停止使用"));
  assert.equal(notices.length, 1);
  assert.match(notices[0].msg, /v1.*报价需校对/);
  assert(!notices[0].mid && !notices[0].replacementId);
  await h.user("partner");
  assert(!(await h.data()).notices.some(n => n.msg.includes("停止使用")));
});

test("late final approval releases immediately and scheduled demand delivery waits for publication", async t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const h = harness();
  await h.data();
  await h.act({ op: "request", title: "投标案例", purpose: "客户投标", external: true });
  const req = (await h.data()).requests[0].id;
  await h.user("editor");
  const base = (await h.data()).admin.published.find(m => m.id === "retail");
  const fileId = base.files[0].id;
  const save = { ...base, op: "save", id: "", mid: base.id, submit: true, req,
    deliveryFiles: [fileId], publishAt: new Date(start + 60000).toISOString() };
  await h.act(save);
  const draft = (await h.data()).admin.drafts[0];
  await h.user("reviewer");
  await h.act({ op: "review", approve: true, id: draft.id });
  await h.user("partner");
  assert.equal((await h.data()).requests[0].status, "待定时发布");
  assert.equal((await h.data()).materials.find(m => m.id === base.id).version, base.version);
  t.mock.timers.setTime(start + 60000);
  const [a,b] = await Promise.all([h.data(), h.data()]);
  for (const state of [a,b]) {
    assert.equal(state.requests[0].status, "已交付");
    assert.equal(state.requests[0].version, base.version + 1);
    assert.equal(state.notices.filter(n => n.rid === req).length, 1);
  }
  await h.user("editor");
  await h.act({ ...save, req: "", title: "尚未终审", publishAt: new Date(start + 120000).toISOString() });
  const next = (await h.data()).admin.drafts[0];
  t.mock.timers.setTime(start + 180000);
  await h.user("partner");
  assert(!(await h.data()).materials.some(m => m.title === "尚未终审"));
  await h.user("reviewer");
  await h.act({ op: "review", approve: true, id: next.id });
  assert.equal((await h.data()).admin.published.find(m => m.id === base.id).version, base.version + 2);
});

test("gap report includes exactly 30 Shanghai dates for both searches and requests", async t => {
  const before = Date.parse("2033-11-02T23:59:59.999+08:00");
  t.mock.timers.enable({apis:["Date"], now:before});
  const h = harness();
  for (const [time,label] of [[before,"前一天"],[before+1,"首日"],[Date.parse("2033-12-02T00:00:00+08:00"),"今天"]]) {
    t.mock.timers.setTime(time);
    await h.act({op:"searchMiss",filters:{query:label+"边界测试"}});
    await h.act({op:"request",title:label,purpose:"边界测试"});
  }
  await h.user("admin");
  const report = await (await h.get("/api/admin/gaps")).json();
  assert.deepEqual(report.terms.map(r=>r.label).sort(), ["今天边界测试","首日边界测试"].sort());
  assert.deepEqual(report.demand.map(r=>r.label.split(" · ").at(-1)).sort(), ["今天","首日"].sort());
});

test("partner-platform search misses respect visible results and the active catalog filters", async () => {
  const h = harness();
  const reportSearch = filters => h.act({op:"searchMiss",source:"partner-platform",filters});
  const material = (await h.data()).materials.find(m=>m.id==="campus");
  await reportSearch({query:" "});
  await reportSearch({query:material.title});
  await reportSearch({query:material.title,product:"其他产品"});
  await reportSearch({query:material.title,industry:"其他行业"});
  await h.user("admin");
  const report = await (await h.get("/api/admin/gaps")).json();
  assert.deepEqual(report.terms,[{label:material.title,count:2}]);
});

test("audience preview is retired; search context, merged delivery, opportunity versions and dated reviews remain", async () => {
  const {matchesMaterial}=await import("../shared/discovery.js");
  const h=harness();
  await h.data();
  const filters={query:"UniWiFi",language:"Tiếng Việt",market:"VN"};
  await h.act({op:"searchMiss",filters});
  await h.act({op:"request",title:"当地投标资料",purpose:"下周投标",searchContext:filters,affiliation:1});
  const th=(await h.data()).requests[0];
  assert.equal(th.country,"TH");assert.equal(th.searchContext.query,"UniWiFi");
  await h.user("partnerVn");
  await h.act({op:"request",title:"当地投标资料",purpose:"系统集成",external:true});
  const vn=(await h.data()).requests[0];
  await h.user("editor");
  await h.act({op:"mergeDemand",id:th.id,childId:vn.id});
  await h.act({op:"planDemand",id:th.id,promised:"2033-09-01"});
  await h.act({op:"claim",id:th.id});
  const form=new FormData();
  form.append("file",new Blob(["partner tender guide"]),"guide.txt");
  const file=await (await h.get("/api/upload",form)).json();
  const rules=[{role:"伙伴",bg:"EBG",region:"东南亚",country:["TH"],channel:"全部"}];
  const save={op:"save",bg:"EBG",title:"手册",type:"客户案例",cat:"园区网络",summary:"产品资料",
    language:"Tiếng Việt",markets:["VN"],models:["RG-X100"],aliases:["UniWiFi"],reviewOn:"2031-06-02",
    defaultView:rules,defaultDownload:rules,req:th.id,deliveryFiles:[file.id],submit:true,
    files:[{id:file.id,inherit:true,usage:"可发客户"}]};
  await h.act(save);
  const draft=(await h.data()).admin.drafts[0];
  assert.equal((await h.get("/api/admin/audience-preview",{id:draft.id,userId:"partner"})).status,404);
  await h.user("reviewer");await h.act({op:"review",id:draft.id,approve:true});
  await h.user("partner");
  const d=await h.data(),m=d.materials.find(m=>m.id===draft.mid);
  assert.equal(m.title,"手册");assert.equal(m.files[0].canDownload,true);
  assert(matchesMaterial(m,filters));assert(matchesMaterial(m,{query:"rgx100"}));
  assert(!matchesMaterial(m,{query:"rgx100",language:"ไทย"}));
  assert.equal(d.requests[0].status,"已交付");
  await h.act({op:"createOpportunity",name:"学校"});
  await h.act({op:"createOpportunity",name:"门店"});
  const list=(await h.data()).opportunities[0];
  await h.act({op:"saveOpportunityItem",listId:list.id,mid:m.id});
  assert.equal((await h.data()).opportunities[0].items[0].status,"可用");
  await h.user("partnerVn");
  const pending=(await h.data()).requests[0];
  assert.equal(pending.status,"处理中"); assert.equal(pending.promised,"2033-09-01");
  assert(!pending.material);assert(!(await h.data()).opportunities.length);
  await h.user("editor");
  const report=await (await h.get("/api/admin/gaps")).json();
  assert.equal(report.terms[0].count,1);assert(report.demand.some(x=>x.label.includes("TH · 经销")));
  await h.act({op:"contentReview",id:m.id,version:m.version,ownerId:"reviewer",reviewOn:"2033-10-01",confirm:true});
  await h.act({op:"contentReview",id:m.id,version:m.version,ownerId:"editor",reviewOn:"2033-10-05"},409);
  const {reviewOn: omitted, ...withoutReviewDate}=save;
  await h.act({...withoutReviewDate,title:"未安排复核的草稿",req:"",deliveryFiles:[],submit:false});
  assert.equal((await h.data()).admin.drafts.find(d=>d.title==="未安排复核的草稿").reviewOn, "");
  await h.act({op:"contentReview",id:m.id,version:m.version,reviewRevision:1,ownerId:"reviewer",reviewOn:"",confirm:true});
  assert.equal((await h.data()).admin.published.find(x=>x.id===m.id).reviewOn, "");
  await h.act({...save,req:"",mid:m.id,reviewOn:""});
  const next=(await h.data()).admin.drafts[0];
  assert.equal(next.reviewOn, "");
  await h.user("reviewer");await h.act({op:"review",id:next.id,approve:true});
  await h.user("partner");
  assert.equal((await h.data()).opportunities[0].items[0].status,"已换版");
  await h.act({op:"saveOpportunityItem",listId:list.id,mid:m.id});
  await h.user("editor");await h.act({op:"withdraw",id:m.id,version:2,comment:"更新规格"});
  await h.user("partner");
  const old=(await h.data()).opportunities[0].items[0];
  assert.equal(old.status,"已下架");assert.equal(old.mid,null);
  await h.act({op:"removeOpportunityItem",listId:list.id,key:old.key});
  assert.equal((await h.data()).opportunities[0].items.length,0);
});

test("unattended writer publishes once and queues notices before any visitor reads",async t=>{
  const start=Date.now();
  t.mock.timers.enable({apis:["Date"],now:start});
  const env={...backend(),SHARED_DEMO_SPACE:"deedeedd-beef-4000-8000-000000000000",PRIVATE_SITE_MAINTENANCE:"enabled"};
  const h=harness(env);
  await h.data();await h.user("editor");
  const base=(await h.data()).admin.published.find(m=>m.id==="retail");
  await h.act({...base,id:"",mid:base.id,op:"save",submit:true,publishAt:new Date(start+30000).toISOString()});
  const draft=(await h.data()).admin.drafts[0];
  await h.user("reviewer");await h.act({op:"review",id:draft.id,approve:true});
  const tick=()=>worker.fetch(new Request("https://local.test/internal/maintenance",{method:"POST",headers:{"x-material-task":"release-due"}}),env);
  assert.equal((await worker.fetch(new Request("https://local.test/internal/maintenance"),env)).status,403);
  t.mock.timers.setTime(start+30001);
  const first=await (await tick()).json();
  assert.equal(first.released,1);assert(first.notified>0);
  const receipt=JSON.parse(await (await env.BUCKET.get("maintenance/"+env.SHARED_DEMO_SPACE)).text());
  assert.deepEqual(receipt,first);
  const repeat=await (await tick()).json();
  assert.equal(repeat.released,0);assert.equal(repeat.notified,0);
  await h.user("partner");assert((await h.data()).notices.some(n=>n.mid===base.id));
});

test("paged PDF preview isolates the selected visual page and rechecks attachment access", async () => {
  const { PDFDocument, PDFName, PDFString } = await import("pdf-lib");
  const source = await PDFDocument.create();
  source.setTitle("Unpublished source metadata");
  source.addPage().drawText("First page");
  const second = source.addPage();
  second.drawText("Second page");
  const privateNote = source.context.obj({ Type: "Annot", Subtype: "Text", Contents: PDFString.of("Private review note") });
  second.node.set(PDFName.of("Annots"), source.context.obj([source.context.register(privateNote)]));
  await source.attach(new TextEncoder().encode("Source-only attachment"), "private.txt");
  const original = await source.save();
  const h = harness();
  await h.user("editor");
  const form = new FormData();
  form.append("file", new Blob([original]), "two-pages.pdf");
  const file = await (await h.get("/api/upload", form)).json();
  const textForm = new FormData();
  textForm.append("file", new Blob(["第二份附件内容"]), "preview-next.txt");
  const nextFile = await (await h.get("/api/upload", textForm)).json();
  const rules = [{ role: "伙伴", bg: "EBG", region: "东南亚", country: ["VN"], channel: ["集成"] }];
  await h.act({ op: "save", title: "图文预览", summary: "两页", submit: true, bg: "EBG",
    cat: "园区网络", type: "客户案例", defaultView: rules, defaultDownload: [],
    files: [file, nextFile].map(f => ({ id: f.id, inherit: true, usage: "伙伴学习" })) });
  await h.user("reviewer");
  const draft = (await h.data()).admin.drafts[0];
  const draftPreview = "/api/file?draft=1&m=" + draft.id + "&f=" + file.id + "&mode=layout";
  assert.deepEqual(await (await h.get(draftPreview)).json(), { count: 2, type: "pdf" });
  await h.act({ op: "review", approve: true, id: draft.id });
  await h.user("partnerVn");
  const base = "/api/file?m=" + draft.mid + "&f=" + file.id;
  assert.equal((await h.get(base + "&mode=download")).status, 403);
  const layout = base + "&mode=layout";
  assert.equal((await h.get(layout + "&page=3")).status, 404);
  const page = await h.get(layout + "&page=2");
  assert.equal(page.headers.get("content-type"), "application/pdf");
  const derived = await PDFDocument.load(await page.arrayBuffer(), { updateMetadata: false });
  assert.equal(derived.getPageCount(), 1);
  assert.equal(derived.getTitle(), undefined);
  assert(!derived.catalog.toString().includes("Names"));
  assert(!derived.context.enumerateIndirectObjects().some(([,object]) => object.toString().includes("Private review note")));

  const dom = new JSDOM(await (await h.get("/")).text(), { url: "https://local.test", runScripts: "outside-only", pretendToBeVisual: true });
  try {
    const w = dom.window, doc = w.document;
    w.scrollTo = () => {};
    w.fetch = (url, opts = {}) => h.get(url, opts.body ? JSON.parse(opts.body) : undefined);
    w.eval(await (await h.get("/app.js")).text());
    const root = doc.querySelector("#app").__vue__;
    const renders = [];
    // JSDOM has no PDF worker or canvas renderer; exercise the real queue and
    // cache with a deterministic page bitmap at the rendering boundary.
    root.constructor.options.components["document-preview"].options.methods.renderPage = async number => {
      renders.push(number);
      const bitmap = doc.createElement("canvas");
      bitmap.width = 320; bitmap.height = 480;
      return bitmap;
    };
    w.HTMLCanvasElement.prototype.getContext = () => ({drawImage(){}, fillRect(){}});
    w.HTMLCanvasElement.prototype.toDataURL = () => "data:image/jpeg;base64,AA==";
    for (let i = 0; i < 50 && !root.d; i++) await new Promise(resolve => setTimeout(resolve, 10));
    root.open(root.d.materials.find(m => m.id === draft.mid));
    await root.$nextTick();
    assert.equal(doc.querySelector(".attachment .download"), null);
    doc.querySelector(".attachment-preview-btn").click();
    for (let i = 0; i < 50 && root.preview.loading; i++) await new Promise(resolve => setTimeout(resolve, 10));
    const reader = doc.querySelector(".attachment-reader");
    const viewer = reader.querySelector(".document-preview").__vue__;
    assert.equal(viewer.count, 2);
    const toolbar = reader.querySelector(".preview-toolbar");
    assert(toolbar.querySelector(".preview-file-nav select"));
    assert(toolbar.querySelector(".preview-tools .preview-page-input"));
    for (let i = 0; i < 50 && !viewer.pageCache.has(2); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(renders, [1, 2], "the next page is prepared before navigation");
    assert.equal(reader.querySelectorAll(".preview-thumbnails img").length, 2);
    const scroller = reader.querySelector(".preview-continuous");
    const sheets = [...scroller.querySelectorAll(".preview-sheet")];
    assert.equal(sheets.length, 2, "all pages are in the same scroll area");
    Object.defineProperties(scroller, {clientHeight:{value:400}, scrollHeight:{value:1200}});
    scroller.getBoundingClientRect = () => ({top:100});
    sheets.forEach((sheet, i) => {
      sheet.getBoundingClientRect = () => ({top:100+i*600-scroller.scrollTop, bottom:700+i*600-scroller.scrollTop});
    });
    scroller.scrollTop = 600;
    scroller.dispatchEvent(new w.Event("scroll"));
    await new Promise(resolve => w.requestAnimationFrame(resolve));
    await root.$nextTick();
    assert.equal(viewer.page, 2, "scrolling advances the selected page");
    assert.equal(reader.querySelector(".preview-thumbnails [aria-current]").textContent.trim(), "2");
    assert.deepEqual(renders, [1, 2]);
    const fullscreen = reader.querySelector(".attachment-reader-actions button");
    fullscreen.click();
    await root.$nextTick();
    assert(reader.classList.contains("attachment-reader-expanded"));
    const jump = reader.querySelector(".preview-page-input");
    jump.value = "2";
    jump.dispatchEvent(new w.Event("input", { bubbles: true }));
    jump.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await root.$nextTick();
    assert.equal(new URL(viewer.src).searchParams.get("page"), "2");
    assert(reader.querySelector('[aria-label="下一页"]').disabled);
    w.dispatchEvent(new w.KeyboardEvent("keydown", {key:"Escape"}));
    await root.$nextTick();
    assert(!reader.classList.contains("attachment-reader-expanded"));
    assert.equal(viewer.page, 2);
    reader.querySelector('.preview-thumbnails button[aria-label="页码 1"]').click();
    await root.$nextTick();
    assert.equal(viewer.page, 1);
    assert.deepEqual(renders, [1, 2], "cached pages are not rendered again");
    reader.querySelector(".preview-file-nav button:last-child").click();
    for (let i = 0; i < 50 && root.preview.loading; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(doc.querySelector(".attachment-reader"), reader);
    assert.match(reader.querySelector(".preview-text").textContent, /第二份附件内容/);
    assert(reader.querySelector(".preview-file-nav button:last-child").disabled);
    reader.querySelector(".attachment-reader-title button").click();
    await root.$nextTick();
    await root.$nextTick();
    assert.equal(doc.activeElement, doc.querySelectorAll(".attachment-preview-btn")[1]);
  } finally {
    dom.window.close();
  }
  await h.user("partner");
  assert.equal((await h.get(layout + "&page=2")).status, 404);
  await h.user("editor");
  await h.act({ op: "withdraw", id: draft.mid, comment: "验收结束" });
  await h.user("partnerVn");
  assert.equal((await h.get(layout + "&page=2")).status, 404);
});

test("a merged request is delivered separately to every eligible submitter", async()=>{
  const h=harness();
  await h.data();
  const users=["partner","partnerVn","sales"];
  const requests=[];
  for(const id of users){
    await h.user(id);
    await h.act({op:"request",title:"门店统一制作",purpose:"内部研究"});
    requests.push((await h.data()).requests[0].id);
  }
  await h.user("editor");
  for(const id of requests.slice(1)) await h.act({op:"mergeDemand",id:requests[0],childId:id});
  await h.act({op:"mergeDemand",id:requests[1],childId:requests[0]},409);
  const f=new FormData();f.append("file",new Blob(["统一介绍"]),"统一.txt");
  const original=await (await h.get("/api/upload",f)).json();
  const rules=[{role:"全部",bg:"EBG",country:"全部",region:"全部",channel:"全部"}];
  await h.act({op:"save",summary:"门店案例",title:"门店方案",type:"客户案例",cat:"园区网络",bg:"EBG",files:[{id:original.id,inherit:true,usage:"可发客户"}],
    defaultView:rules,defaultDownload:rules,submit:true,req:requests[0],deliveryFiles:[original.id]});
  const draft=(await h.data()).admin.drafts[0];
  await h.user("reviewer");await h.act({op:"review",id:draft.id,approve:true});
  for (const [i,id] of users.entries()){
    await h.user(id);
    const s=await h.data();
    assert(s.requests.some(r=>r.id===requests[i] && r.material===draft.mid && r.status==="已交付"));
    assert.equal(s.notices.filter(n=>n.rid===requests[i]).length,1);
    assert(!s.notices.some(n=>n.rid && n.rid!==requests[i]));
  }
});

test("anonymous customer links pin selected files and enforce live rights for every request",async t=>{
  const {default:gateway}=await import("../dist/customer/index.js");
  const start=Date.now();
  t.mock.timers.enable({apis:["Date"],now:start});
  const env={...backend(),SHARE_ORIGIN:"https://customer.test"};
  const h=harness(env);
  const publicEnv={PORTAL_ORIGIN:"https://local.test",LOCAL_API:{fetch:r=>worker.fetch(r,env)}};
  const guest=(url,options)=>gateway.fetch(new Request(url,options),publicEnv);
  await h.data();await h.user("editor");
  const upload=async(name,text)=>{
    const data=new FormData();data.append("file",new Blob([text]),name);
    return (await h.get("/api/upload",data)).json();
  };
  const first=await upload("原规格.txt","original bytes");
  const annex=await upload("客户附件.txt","customer annex");
  const internal=await upload("培训.txt","private training");
  const rules=[{role:"伙伴",bg:"EBG",region:"东南亚",channel:"集成",country:["VN"]}];
  const spec={...first,inherit:true,usage:["伙伴学习","可发客户"],customerDownload:true};
  const extra={...annex,inherit:true,usage:"可发客户",customerShare:false};
  const training={...internal,inherit:true,usage:"伙伴学习"};
  const base={op:"save",title:"固定版本",summary:"方案",cat:"园区网络",type:"客户案例",bg:"EBG",
    defaultView:rules,defaultDownload:rules,submit:true};
  async function publish(mid,files){
    await h.user("editor");
    await h.act({...base,mid,files});
    const draft=(await h.data()).admin.drafts[0];
    await h.user("reviewer");await h.act({op:"review",id:draft.id,approve:true});
    return draft.mid;
  }
  await h.user("editor");
  for (const usage of [[], ["仅内部", "可发客户"], ["伙伴学习", "伙伴学习"], "仅内部"]) {
    await h.act({...base, files: [{...spec, usage}]}, 400);
  }
  const mid=await publish("",[spec,extra,training]);
  const payload={mid,version:1,files:[first.id,annex.id],downloads:[],days:1};
  await h.user("partner");assert.equal((await h.get("/api/shares",payload)).status,403);
  await h.user("partnerVn");
  assert.equal((await h.get("/api/shares",{...payload,files:[internal.id]})).status,403);
  assert.equal((await h.get("/api/shares",{...payload,downloads:[annex.id]})).status,403);
  const make=async(changes={})=>{
    const r=await h.get("/api/shares",{...payload,...changes});assert.equal(r.status,200);
    const {id}=await r.json();
    return (await h.data()).shares.find(x=>x.id===id);
  };
  const link=await make({downloads:[first.id]});
  const before=(await h.data()).shares.length;
  const dom=new JSDOM(await (await h.get("/")).text(), {url:"https://local.test/#/material/"+mid,runScripts:"outside-only"});
  const w=dom.window;
  let submission, posts=0, copied;
  w.scrollTo=()=>{};
  w.fetch=(path,options={})=>{
    const body=options.body && JSON.parse(options.body);
    if (path==="/api/shares") { submission=body; posts++; }
    return h.get(path,body);
  };
  Object.defineProperty(w.navigator,"clipboard",{value:{writeText:async text=>{copied=text;}}});
  try {
    w.eval(await (await h.get("/app.js")).text());
    const waitFor=async selector=>{
      for(let i=0;i<30;i++){
        const element=w.document.querySelector(selector);
        if(element) return element;
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      assert.fail("Missing element: "+selector);
    };
    const button=await waitFor(".material-share-btn");
    assert.equal(button.textContent.trim(), "");
    assert.equal(button.getAttribute("aria-label"), "分享给客户");
    button.click();button.click();
    const url=await waitFor("#material-share-url");
    assert.equal(posts,1);
    assert.deepEqual(submission,{mid,version:1,files:[first.id,annex.id],downloads:[],days:7});
    assert.equal(w.document.querySelectorAll("#material-share-panel input[type=checkbox], #material-share-panel select").length,0);
    const copy=w.document.querySelector(".material-share-copy button");
    copy.click();
    assert.equal(copied,url.value);
    assert.match(url.value,/^https:\/\/customer\.test\/s\/[\w-]{43}$/);
    w.navigator.clipboard.writeText=async()=>{throw new Error("Clipboard blocked");};
    copy.click();
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(w.document.activeElement,url);
    assert.equal(url.selectionEnd,url.value.length);
    assert.equal((await guest(url.value)).status,200);
    assert.equal((await guest(url.value+"?mode=download&f="+first.id)).status,403);
    const shares=(await h.data()).shares;
    assert.equal(shares.length,before+1);
    assert.equal(shares.find(x=>x.path===url.value).expiresAt,new Date(start+7*86400000).toISOString());
    w.navigator.clipboard.writeText=async text=>{copied=text;};
    const routed = new Promise(resolve => w.addEventListener('hashchange', resolve, {once:true}));
    w.location.hash = '#/library';
    await routed;
    await w.document.querySelector('#app').__vue__.$nextTick();
    const cardShare=await waitFor('.resource .card-share-btn[aria-label="分享给客户：固定版本"]');
    assert.equal(cardShare.textContent.trim(),"");
    assert.ok(cardShare.querySelector("svg"));
    assert.match(cardShare.closest('.resource').querySelector('.market-meta').textContent.trim(), /^v\d+$/);
    const pageHash=w.location.hash;
    cardShare.focus();
    cardShare.click();cardShare.click();
    const cardUrl=await waitFor('.card-share-dialog #material-share-url');
    assert.equal(w.location.hash,pageHash);
    assert.equal(w.document.querySelector('.detail-corner-actions'),null);
    assert.equal(posts,2);
    assert.deepEqual(submission,{mid,version:1,files:[first.id,annex.id],downloads:[],days:7});
    w.document.querySelector('.card-share-dialog .material-share-copy button').click();
    assert.equal(copied,cardUrl.value);
    w.document.querySelector('.dialog > .xbtn').click();
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(w.document.activeElement,cardShare);
  } finally {w.close();}
  const previewOnly=await make();
  const view=(record,mode="info",fid="")=>guest(record.path+"?mode="+mode+"&f="+fid);
  assert.equal((await guest(link.path)).status,200);
  const info=await (await view(link)).json();
  assert.deepEqual(info.files.map(f=>f.name),[first.name,annex.name]);
  assert.equal(await (await view(link,"download",first.id)).text(),"original bytes");
  assert.equal((await view(previewOnly,"download",first.id)).status,403);
  assert.equal((await view(link,"download",annex.id)).status,403);
  assert.equal((await view(link,"preview",internal.id)).status,404);
  assert.equal((await guest("https://customer.test/api/admin/state")).status,404);
  assert.equal((await guest("https://customer.test/internal/maintenance",{method:"POST"})).status,405);
  await h.user("partner");
  assert.equal((await h.data()).shares.length,0);
  await h.act({op:"closeShare",id:link.id},404);
  await h.user("editor");const newer=await upload("新规格.txt","version two");
  const revision={...spec,id:newer.id,replaces:first.id};
  await publish(mid,[revision,extra,training]);
  await h.user("partnerVn");
  assert((await h.data()).notices.some(n=>n.msg.includes("已有客户链接")));
  assert.equal((await (await view(link)).json()).version,1);
  assert.equal(await (await view(link,"download",first.id)).text(),"original bytes");
  const v2=await make({version:2,files:[newer.id],downloads:[newer.id]});
  assert.equal(await (await view(v2,"download",newer.id)).text(),"version two");
  await h.act({op:"closeShare",id:previewOnly.id});
  assert.equal((await view(previewOnly)).status,404);
  await h.user("admin");
  await h.act({op:"saveRole",name:"仅使用资料",caps:["browse","download","personal"]});
  const role=(await h.data()).admin.system.roles.find(r=>r.name==="仅使用资料");
  await h.act({op:"assignRoles",userId:"partnerVn",bg:"EBG",ids:[role.id],version:0});
  assert.equal((await view(link)).status,404);
  await h.act({op:"assignRoles",userId:"partnerVn",bg:"EBG",ids:["viewer"],version:1});
  await publish(mid,[{...revision,replaces:undefined,customerDownload:false},{...extra,usage:"伙伴学习"},training]);
  assert.deepEqual((await (await view(link)).json()).files.map(f=>f.id),[first.id]);
  assert.equal((await view(link,"download",first.id)).status,403);
  assert.equal((await view(link,"preview",annex.id)).status,404);
  await h.user("partnerVn");const long=await make({version:3,files:[newer.id],days:30});
  t.mock.timers.setTime(start+86400001);
  assert.equal((await view(link)).status,404);assert.equal((await view(long)).status,200);
  await h.user("editor");await h.act({op:"withdraw",id:mid,comment:"停止外发"});
  assert.equal((await view(long)).status,404);
});

test("verified PC account migration preserves legacy ownership, OA notices use employee IDs and current tasks",async t=>{
  const {profiles}=await import("../server/seed.js");
  const {sendPortalNotifications}=await import("../server/portal-notifications.js");
  const env={...backend(),PC_SESSION_URL:"https://pc.test/session",PC_DIRECTORY_URL:"https://pc.test/directory",
    PC_SERVICE_TOKEN:"pc-token",DEMO_MODE:"false"};
  const row={...profiles.sales,id:"E123",pcAccountId:profiles.sales.id,job:"售前"};
  t.mock.method(globalThis,"fetch",async url=>{
    const address=new URL(url);
    if(address.hostname==="pc.test") return Response.json(address.pathname==="/session"?profiles.sales:profiles.partner);
    if(address.pathname==="/session") return Response.json({id:row.id});
    return Response.json(row);
  });
  const h=harness(env);
  h.jar.set("pc_session","sales-session");
  await h.act({op:"fav",id:"campus"});
  Object.assign(env,{OA_SESSION_URL:"https://oa.test/session",OA_DIRECTORY_URL:"https://oa.test/directory",
    OA_SERVICE_TOKEN:"oa-token",OA_MESSAGE_URL:"https://oa.test/message",PC_MESSAGE_URL:"https://pc.test/message",
    PORTAL_ORIGIN:"https://portal.test",ADMIN_ORIGIN:"https://admin.test",OA_ADMIN_IDS:row.id});
  h.jar.set("oa_session","employee-session");
  const upgraded=await (await h.get("/oa/api/portal/state")).json();
  assert.deepEqual(upgraded.prefs.fav,["campus"]);
  assert.equal(upgraded.user.id,profiles.sales.id);
  assert.equal((await (await h.get("/pc/api/portal/state")).json()).user.root,false);
  const {readState,update}=await import("../server/db.js");
  await update(env,"portal",s=>{
    s.notices=[
      {key:"employee-event",to:profiles.sales.id,msg:"流程配置",studio:true,flowBg:"EBG"},
      {key:"partner-event",to:profiles.partner.id,msg:"处理回复"},
      {key:"obsolete",to:profiles.sales.id,msg:"旧审批",studio:true,draftId:"closed",stepToken:"old"},
    ];
  });
  const sent=[];
  const send=async(url,options)=>{sent.push({url:url.href,data:JSON.parse(options.body)});return new Response(null,{status:204});};
  await sendPortalNotifications(env,send);
  await sendPortalNotifications(env,send);
  assert.equal(sent.length,2);
  assert(sent.some(x=>x.url===env.OA_MESSAGE_URL && x.data.recipientId===row.id && x.data.link===env.ADMIN_ORIGIN+"/?flow=EBG"));
  assert(sent.some(x=>x.url===env.PC_MESSAGE_URL && x.data.recipientId===profiles.partner.id));
  assert((await readState(env,"portal")).s.notices.find(n=>n.key==="obsolete").portalSkipped);
});
