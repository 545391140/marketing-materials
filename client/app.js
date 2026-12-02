import shareControls from "./share-controls.js";
import {readPreview} from "./document-preview.js";
import { matchesMaterial, searchContext, languages } from "../shared/discovery.js";
import opportunityLists from "./opportunities.js";
import { has, hasMenu } from "../shared/permissions.js";
import Vue from "vue";
import Vuex from "vuex";
import VueI18n from "vue-i18n";
import en from "./i18n.js";
import { call, card, date, fileUrl, tasks, entryPath } from "./shared.js";
import shell from "./shell.html";
import overlays from "./overlays.html";
Vue.use(Vuex);
Vue.use(VueI18n);
Vue.component("share-controls",shareControls);
Vue.component("resource-card", card);
Vue.component("opportunity-lists",opportunityLists);
const store = new Vuex.Store({
  state: { data: null },
  mutations: {
    refresh(s, v) {
      s.data = v;
    },
  },
  actions: {
    async load({ commit }) {
      commit("refresh", await call("portal/state"));
    },
  },
});
const portalLang = new URL(location.href).searchParams.get("lang");
const locale =
  (portalLang && ["en", "zh"].includes(portalLang) ? portalLang : null) ||
  localStorage.getItem("material-language") ||
  (document.documentElement.lang.startsWith("en") ? "en" : "zh");
const i18n = new VueI18n({ locale, messages: { en, zh: {} } });
const initialForm = () => ({
  title: "",
  purpose: "",
  format: "",
  due: "",
  external: false,
  needDownload: false,
});
const app = new Vue({
  el: "#app",
  store,
  i18n,
  template: shell.replace("<!--OVERLAYS-->", overlays),
  data() {
    return {
      cardsOnly: new URLSearchParams(location.search).get('view') === 'cards',
      page: "discover",
      tab: "我的收藏",
      modal: "",
      detailId: "",
      kitId: "",
      requestId: "",
      pick: 0,
      query: "",
      type: "全部",
      cat: "",
      ind: "",
      task: "",
      sort: "new",
      language:"", market:"", languages,
      filters: false,
      account: false,
      menu: false,
      mobileSearch: false,
      locale,
      loading: true,
      fatal: "",
      alert: "",
      alertError: false,
      busy: false,
      err: "",
      form: initialForm(),
      reply: "",
      due: "",
      notes: "",
      preview: {},
      previewSeq: 0,
      previewFullscreen: false,
      share: {},
      shareMaterialId: "",
      toastTimer: null,
      focusReturn: null,
      taskNames: tasks,
      scenes: [
        {
          title: "走进智慧园区",
          desc: "从客户首访到方案交流，备齐园区网络的实战资料。",
          img: "hero",
          kit: "camp",
          en: "CAMPUS COLLECTION",
        },
        {
          title: "连锁门店新实践",
          desc: "从新店规划到集中运维，了解连锁门店的网络需求。",
          img: "retail",
          kit: "store",
          en: "RETAIL COLLECTION",
        },
        {
          title: "制造现场新视角",
          desc: "聚焦工业无线选型，准备客户关心的技术依据。",
          img: "factory",
          kit: "objection",
          en: "INDUSTRY COLLECTION",
        },
      ],
      shortcuts: [
        ["准备客户拜访", "拜访提纲与行业案例", "BriefcaseBusiness", "indigo"],
        ["回应客户问题", "选型依据与应答指南", "MessagesSquare", "green"],
        ["准备投标", "参数、资质与授权核对", "ClipboardCheck", "amber"],
      ],
      tabs: ["我的收藏", "任务清单", "商机清单","我的分享", "我的需求", "站内消息"],
    };
  },
  computed: {
    d() {
      return store.state.data;
    },
    sc() {
      return this.scenes[this.pick];
    },
    frontNav(){
      const nav={discover:["资料发现","resources"],library:["资料库","resources"],packs:["场景包","portal-kits"],work:["我的工作台","personal"]};
      return Object.fromEntries(Object.entries(nav).filter(([,v])=>hasMenu(this.d?.user,v[1])).map(([k,v])=>[k,v[0]]));
    },
    staff() {
      return !!this.d?.canManage;
    },
    searchFilters(){return searchContext(this);},
    markets(){return [...new Set(this.d.materials.flatMap(m=>m.markets||[]))].sort();},
    filtered() {
      let out = this.d.materials.filter(m=>matchesMaterial(m,this.searchFilters));
      return out.sort((a, b) =>
        this.sort === "name"
          ? a.title.localeCompare(b.title, "zh")
          : b.updated.localeCompare(a.updated),
      );
    },
    material() {
      return this.d?.materials.find((m) => m.id === this.detailId);
    },
    shareTarget() {
      return this.modal === "share" ? this.d?.materials.find(m => m.id === this.shareMaterialId) : this.material;
    },
    canShareMaterial() {
      return this.canShareResource(this.shareTarget);
    },
    kit() {
      return this.d?.packs.find((k) => k.id === this.kitId);
    },
    requestItem() {
      return this.d?.requests.find((r) => r.id === this.requestId);
    },
    unread() {
      return this.d?.notices.filter((n) => !n.read).length || 0;
    },
    fav() {
      return this.d.materials.filter((m) => this.d.prefs.fav.includes(m.id));
    },
    checklist() {
      return this.d.prefs.list
        .map((id) => this.d.materials.find((m) => m.id === id))
        .filter(Boolean);
    },
    packsShown() {
      return this.d.packs.filter(
        (p) =>
          (!this.task || p.task === this.task) &&
          (!this.query ||
            [p.title, p.intro, p.task].join("").includes(this.query)),
      );
    },
    title() {
      return this.tx(
        {
          discover: "资料发现",
          library: "资料库",
          packs: "场景包",
          work: "我的工作台",
          studio: "资料维护台",
        }[this.page] || "资料发现",
      );
    },
    roles() {
      return {
        partner: "伙伴",
        sales: "一线销售",
        editor: "资料编辑",
        reviewer: "发布审核",
      };
    },
  },
  async created() {
    try {
      await this.refresh();
      this.route();
    } catch (e) {
      this.fatal = e.message;
    } finally {
      this.loading = false;
    }
    window.addEventListener("hashchange", this.route);
    window.addEventListener("keydown", this.key);
    this.inboxTimer = window.setInterval(this.pollInbox, 30000);
    window.addEventListener("focus", this.pollInbox);
    document.addEventListener("fullscreenchange", this.previewFullscreenChanged);
  },
  beforeDestroy() {
    clearInterval(this.inboxTimer);
    window.removeEventListener("focus", this.pollInbox);
    window.removeEventListener("keydown", this.key);
    window.removeEventListener("hashchange", this.route);
    document.removeEventListener("fullscreenchange", this.previewFullscreenChanged);
    this.exitPreviewFullscreen();
  },
  watch: {
    detailId() { this.share = {}; },
    modal(v, old) {
      if (v !== "detail" && v !== "share") this.share = {};
      if (old === "preview" && v !== "preview") this.exitPreviewFullscreen();
      document.body.classList.toggle("lock", !!v);
      this.err = "";
      if (!old && v) this.focusReturn = document.activeElement;
      if (v) this.$nextTick(() => {
        const dialog = this.$refs.dialog;
        const attachment = old === "preview" && v === "detail"
          ? dialog?.querySelectorAll(".attachment-preview-btn")[this.preview.attachmentIndex] : null;
        (attachment || dialog)?.focus();
      });
      else this.$nextTick(() => this.focusReturn?.focus?.());
    },
  },
  methods: {
    entryPath,
    tx(s) {
      return this.locale === "en" && Object.hasOwn(en, s)
        ? String(this.$t(s))
        : s;
    },
    date,
    fileUrl,
    tasks() {
      return tasks;
    },
    name(m) {
      return this.locale === "en" && m.en ? m.en : m.title;
    },
    async pollInbox() {
      if (
        !this.d ||
        this.busy ||
        this.pollingInbox ||
        document.visibilityState === "hidden"
      )
        return;
      this.pollingInbox = true;
      const prev = this.d;
      try {
        const inbox = await call("inbox");
        if (this.d !== prev || this.busy) return;
        const identityChanged = prev.user.id !== inbox.userId;
        const next = identityChanged || inbox.revision !== prev.revision
          ? await call("portal/state")
          : { ...prev, notices: inbox.notices, requests: inbox.requests };
        if (this.d !== prev || this.busy) return;
        const seen = new Set(prev.notices.map((n) => n.key));
        const fresh = next.notices.find((n) => !n.read && !seen.has(n.key));
        store.commit("refresh", next);
        if (identityChanged || JSON.stringify(prev.user.scopes)!==JSON.stringify(next.user.scopes)) {
          this.due = next.prefs.deadline;
          this.notes = next.prefs.notes;
          this.nav("discover");
        }
        if (fresh) this.toast(fresh.msg);
      } catch {
        /* Keep the open form and retry at the next poll. */
      } finally {
        this.pollingInbox = false;
      }
    },
    async refresh() {
      await store.dispatch("load");
      this.due = this.d.prefs.deadline;
      this.notes = this.d.prefs.notes;
    },
    canShareResource(m) {
      return this.canFront("personal") && !!m?.files.some(f => f.canShare);
    },
    openCardShare(m, button) {
      if (this.modal || !this.canShareResource(m)) return;
      this.share = {};
      this.shareMaterialId = m.id;
      this.modal = "share";
      this.$nextTick(() => { this.focusReturn = button; });
      this.shareMaterial(m);
    },
    async shareMaterial(m = this.material) {
      if (!this.canShareResource(m) || this.share.pending) return;
      if (this.share.path) {
        this.share.open = !this.share.open;
        return;
      }
      const files = m.files.filter(f => f.canShare).map(f => f.id);
      const share = this.share = {open:true,pending:true,error:"",path:"",manual:false};
      try {
        const result = await call("shares", {mid:m.id,version:m.version,files,downloads:[],days:7});
        if (!result.path) throw new Error(this.tx("链接生成失败，请重试。"));
        share.path = result.path;
        // Updating the workspace list must not block copying an already-created link.
        const previous = this.d;
        call("portal/state").then(next => {
          if (this.d === previous && next.user.id === previous.user.id) store.commit("refresh", next);
        }).catch(() => {});
      } catch (e) {
        share.error = this.tx(e.message);
      } finally {
        share.pending = false;
      }
    },
    async copyMaterialShare() {
      const share = this.share;
      if (!share.path) return;
      try {
        await navigator.clipboard.writeText(share.path);
        share.manual = false;
        this.toast(this.tx("已复制客户链接"));
      } catch {
        if (this.share !== share || !share.open) return;
        share.manual = true;
        this.$refs.shareUrl?.focus();
        this.$refs.shareUrl?.select();
      }
    },
    toast(msg, bad = false) {
      this.alert = msg;
      this.alertError = bad;
      clearTimeout(this.toastTimer);
      this.toastTimer = setTimeout(() => (this.alert = ""), 3500);
    },
    async action(a, msg = "操作已保存") {
      if (this.busy) return false;
      this.busy = true;
      this.err = "";
      try {
        await call("actions", a);
        await this.refresh();
        if (msg) this.toast(this.tx(msg));
        return true;
      } catch (e) {
        this.err = e.message;
        this.toast(e.message, true);
        return false;
      } finally {
        this.busy = false;
      }
    },
    nav(page, tab = "") {
      this.menu = false;
      this.account = false;
      this.modal = "";
      this.filters = false;
      const h = "#/" + page + (tab ? "/" + encodeURIComponent(tab) : "");
      if (location.hash === h) this.route();
      else location.hash = h;
    },
    route() {
      let [pg, id] = location.hash.replace(/^#\/?/, "").split("/");
      try {
        id = decodeURIComponent(id || "");
      } catch {
        id = "";
      }
      this.modal = "";
      if (pg === "material" || pg === "kit") {
        this.page = pg === "kit" ? "packs" : "library";
        if (pg === "kit") {
          this.kitId = id;
          this.modal = this.kit ? "kit" : "unavailable";
        } else {
          this.detailId = id;
          this.modal = this.material ? "detail" : "unavailable";
        }
      } else {
        if (pg === "studio") { location.replace("/manage"); return; }
        this.page = ["library", "packs", "work"].includes(pg)
          ? pg
          : "discover";
        if (this.page === "work" && this.tabs.includes(id)) this.tab = id;
      }
      if(this.page!=="studio" && !this.frontNav[this.page]) {
        this.modal="";
        this.page=Object.keys(this.frontNav)[0] || "empty";
      }
      this.account = false;
      this.menu = false;
      window.scrollTo(0, 0);
    },
    setPage(pg) {
      this.query = "";
      this.resetFilters();
      this.nav(pg);
    },
    resetFilters() {
      this.type = "全部";
      this.cat = "";
      this.ind = "";
      this.task = "";
      this.sort = "new"; this.language=""; this.market="";
    },
    measureSearch() {
      clearTimeout(this.measureTimer);
      this.measureTimer=setTimeout(()=>{
        if(this.page==="library" && !this.filtered.length) call("actions",{op:"searchMiss",filters:this.searchFilters}).catch(()=>{});
      },400);
    },
    search() {
      this.measureSearch();
      this.mobileSearch = false;
      this.nav("library");
    },
    shortcut(t) {
      this.query = "";
      this.resetFilters();
      this.task = t;
      this.nav("packs");
    },
    open(m) {
      this.detailId = m.id;
      this.modal = "detail";
      this.err = "";
    },
    openKit(id) {
      this.kitId = id;
      this.modal = this.kit ? "kit" : "unavailable";
    },
    close() {
      const deep = /^#\/(material|kit)\//.test(location.hash);
      this.modal = "";
      if (deep) this.nav(this.page);
    },
    jumpTab(t) {
      this.nav("work", t);
    },
    toggleFav(m) {
      return this.action(
        { op: "fav", id: m.id },
        this.d.prefs.fav.includes(m.id) ? "操作已保存" : "资料已加入收藏",
      );
    },
    toggleList(m) {
      return this.action({ op: "list", id: m.id });
    },
    requestForm() {
      this.form = initialForm();
      this.form.searchContext=this.page==="library" || this.page==="discover" ? this.searchFilters : null;
      this.form.title=this.query || [this.type==="全部"?"":this.type,this.cat,this.language,this.task].filter(Boolean).join(" · ");
      this.form.affiliation=0;
      this.modal = "request";
    },
    reportMaterial(m) {
      this.form = {
        ...initialForm(),
        title: "资料纠错 · " + m.title,
        subjectId: m.id,
      };
      this.modal = "request";
    },
    async submitReq() {
      if (await this.action({ op: "request", ...this.form }, "需求已提交"))
        this.jumpTab("我的需求");
    },
    showReq(id) {
      this.requestId = id;
      this.reply = "";
      this.modal = "reqDetail";
    },
    async openNotice(n) {
      await this.action({ op: "read", key: n.key }, "");
      if(n.studio && this.staff) {
        const query=new URLSearchParams();
        if(n.draftId) query.set("review",n.draftId);
        if(n.flowBg) query.set("flow",n.flowBg);
        location.assign("/manage?"+query);
        return;
      }
      if (n.rid) this.showReq(n.rid);
      else {
        const m = this.d.materials.find((x) => x.id === n.mid);
        if (m) this.open(m);
        else this.modal = "unavailable";
      }
    },
    previewFullscreenChanged() {
      if (this.modal === "preview") {
        this.previewFullscreen = document.fullscreenElement === this.$refs.dialog;
      }
    },
    exitPreviewFullscreen() {
      this.previewFullscreen = false;
      if (document.fullscreenElement && document.fullscreenElement === this.$refs.dialog) {
        document.exitFullscreen?.().catch(() => this.previewFullscreenChanged());
      }
    },
    async togglePreviewFullscreen() {
      if (this.previewFullscreen) return this.exitPreviewFullscreen();
      const dialog = this.$refs.dialog;
      this.previewFullscreen = true;
      // Keep the viewport-sized reader if native fullscreen is unavailable or blocked.
      try { await dialog?.requestFullscreen?.(); } catch { /* fallback already active */ }
      if (this.modal !== "preview" || !this.previewFullscreen) {
        if (dialog && document.fullscreenElement === dialog) this.exitPreviewFullscreen();
      }
    },
    leavePreview(back) {
      this.exitPreviewFullscreen();
      if (back) this.modal = back;
      else this.close();
    },
    switchPreviewFile(index) {
      const m = this.material;
      const file = m?.files[index];
      if (file && m.id === this.preview.materialId && index !== this.preview.attachmentIndex) this.previewFile(m, file);
    },
    async previewFile(m, f, draft = false) {
      let seq = ++this.previewSeq;
      this.preview = {
        title: f.name,
        loading: true,
        back: draft ? "" : "detail",
        attachmentIndex: m.files?.indexOf(f),
        materialId: m.id,
        files: draft ? null : m.files,
      };
      this.modal = "preview";
      try {
        const url = fileUrl(m, f, "preview", draft);
        const result = await readPreview(url, f);
        if (seq === this.previewSeq) this.preview = { ...this.preview, ...result, loading: false };
      } catch (e) {
        if (seq === this.previewSeq)
          this.preview = { ...this.preview, error: e.message, loading: false };
      }
    },
    canFront(key){return has(this.d?.user,key);},
    async switchCompany(companyId) {
      try { const result=await call("identity/context",{companyId}); location.assign(result.path); }
      catch(e) { this.toast(e.message); }
    },
    async bindPcAccount() {
      try { await call("identity/bind",{}); this.toast("PC 员工账号已关联"); }
      catch(e) { this.toast(e.message); }
    },
    async profile(id) {
      this.account = false;
      try {
        await call("profile", { id });
        this.query = "";
        this.resetFilters();
        await this.refresh();
        this.nav("discover");
        this.toast(
          this.d.user.name + " · " + this.tx(this.roles[this.d.user.role]),
        );
      } catch (e) {
        this.toast(e.message, true);
      }
    },
    lang() {
      this.locale = this.locale === "zh" ? "en" : "zh";
      this.$i18n.locale = this.locale;
      document.documentElement.lang = this.locale === "en" ? "en" : "zh-CN";
      localStorage.setItem("material-language", this.locale);
      this.account = false;
    },
    support(m) {
      this.form = initialForm();
      this.form.title = "资料支持 · " + m.title;
      this.modal = "support";
      this.preview = {
        text:
          m.support ||
          "请通过现有渠道经理或区域售前申请方案支撑。示例空间暂未连接正式区域通讯录。",
      };
    },
    exportList() {
      const txt = [
        ["资料", "版本", "有效期", "核对结果"],
        ...this.checklist.map((m) => [
          m.title,
          "v" + m.version,
          m.expires || "未设置",
          this.due && m.expires && m.expires < this.due
            ? "需更新"
            : "请核实适用范围",
        ]),
      ]
        .map((a) =>
          a
            .map(
              (x) =>
                '"' +
                String(x)
                  .replace(/^[=+@-]/, "'$&")
                  .replaceAll('"', '""') +
                '"',
            )
            .join(","),
        )
        .join("\n");
      const url = URL.createObjectURL(
        new Blob(["\ufeff" + txt], { type: "text/csv;charset=utf-8" }),
      );
      const a = document.createElement("a");
      a.href = url;
      a.download = "投标资料核对表.csv";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 3000);
    },
    key(e) {
      if (e.key === "Escape") {
        if (this.modal === "preview" && this.previewFullscreen) this.exitPreviewFullscreen();
        else if (this.modal === "preview") this.leavePreview(this.preview.back);
        else if (this.modal) this.close();
        else {
          this.account = false;
          this.menu = false;
          this.mobileSearch = false;
        }
      }
      if (
        e.key === "/" &&
        !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)
      ) {
        e.preventDefault();
        this.mobileSearch = true;
        this.$nextTick(() => this.$refs.search?.focus());
      }
      if (e.key === "Tab" && this.modal) {
        const nodes = [
          ...this.$refs.dialog.querySelectorAll(
            "button,input,textarea,select,a[href],[tabindex='0']",
          ),
        ].filter((n) => !n.disabled && n.offsetParent !== null);
        if (
          nodes.length &&
          ((e.shiftKey &&
            [nodes[0], this.$refs.dialog].includes(document.activeElement)) ||
            (!e.shiftKey && document.activeElement === nodes.at(-1)))
        ) {
          e.preventDefault();
          (e.shiftKey ? nodes.at(-1) : nodes[0]).focus();
        }
      }
    },
  },
});
