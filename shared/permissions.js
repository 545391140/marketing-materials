export const permissions = {
  browse: "资料发现与资料库",
  kits: "浏览场景包",
  personal: "我的工作台",
  request: "提交资料需求",
  download: "下载已授权附件",
  share: "创建客户分享链接",
  read: "查阅资料台账",
  edit: "上传、编辑与送审",
  withdraw: "下架资料",
  review: "处理审批节点",
  demand: "处理资料需求",
  assign: "分派需求",
  kitEdit: "编排场景包",
  catalog: "维护分类与类型",
  flow: "配置审批流程",
  transfer: "查看在途审批与转派",
  gaps: "查看资料缺口报表",
  workbench: "查看运营待办",
  audit: "查看操作记录",
  users: "用户与 BG 授权",
  roles: "维护角色及其授权",
  diagnose: "查询权限原因",
};
export const front = ["browse", "kits", "personal", "request", "download", "share"];
export const groups = [
  [
    "工作台",
    [
      ["运营待办", "ListChecks", ["workbench"], "workbench"],
      ["发布审核", "ShieldCheck", ["review"], "publication-review"],
    ],
  ],
  [
    "内容管理",
    [
      ["资料管理", "Library", ["read", "edit", "withdraw"], "materials"],
      ["待整理附件", "UploadCloud", ["edit"], "pending-uploads"],
      ["场景包", "Layers", ["kitEdit"], "studio-kits"],
      ["分类与类型", "Settings2", ["catalog"], "catalog"],
    ],
  ],
  ["需求管理", [["需求池", "Inbox", ["demand", "assign"], "demand"], ["资料缺口报表", "Activity", ["gaps"], "gaps"]]],
  [
    "流程管理",
    [
      ["审批流程", "ListChecks", ["flow"], "flow"],
      ["在途审批", "Clock3", ["transfer"], "in-flight"],
    ],
  ],
  [
    "系统管理",
    [
      ["用户管理", "UsersRound", ["users"], "users"],
      ["角色管理", "UsersRound", ["roles"], "roles"],
      ["权限诊断", "ShieldCheck", ["diagnose"], "diagnose"],
      ["操作记录", "Activity", ["audit"], "audit"],
    ],
  ],
];
export const roleMenuGroups = [
  ["伙伴与销售前台", [
    ["资料发现 / 资料库", "", ["browse", "request", "download", "share"], "resources"],
    ["场景包", "", ["kits", "browse", "download", "share", "request"], "portal-kits"],
    ["我的工作台", "", ["personal", "browse", "request", "download", "share"], "personal"],
  ]],
  ...groups.map(([label, items]) => [label, items.filter(([, , , id]) => id !== "roles")]),
];
export const roleMenuCatalog = new Map(roleMenuGroups.flatMap(([, items]) => items.map(item => [item[3], item])));
export const capsForMenus = ids => [...new Set(ids.flatMap(id => roleMenuCatalog.get(id)?.[2] || []))];
// Legacy roles keep their existing operations and navigation until explicitly saved as menu grants.
export function legacyCaps(caps) {
  const hasAny = keys => keys.some(key => caps.includes(key));
  return [...new Set([
    ...caps,
    ...(hasAny(["read", "edit", "review", "demand", "flow", "kitEdit"]) ? ["workbench"] : []),
    ...(hasAny(["demand", "audit"]) ? ["gaps"] : []),
    ...(caps.includes("flow") ? ["transfer"] : []),
  ])];
}
export function legacyMenus(caps) {
  const entry = {resources:["browse"], "portal-kits":["kits"], personal:["personal"], demand:["demand", "assign"]};
  const expanded = legacyCaps(caps);
  return [...roleMenuCatalog].filter(([id, item]) => (entry[id] || item[2]).some(key => expanded.includes(key))).map(([id]) => id);
}
export const protectedCaps = ["users", "roles", "diagnose", "flow", "transfer", "audit", "catalog"];
const role = (id, name, caps) => ({ id, name, caps, builtin: true });
export const builtins = [
  role("viewer", "资料使用者", front),
  role("editor", "内容编辑", [
    ...front,
    "read",
    "edit",
    "withdraw",
    "demand",
    "kitEdit",
  ]),
  role("reviewer", "发布审核员", [...front, "read", "review"]),
  role("product", "产品经理", ["read", "review"]),
  role("operations", "渠道运营经理", [
    "read",
    "review",
    "demand",
    "assign",
    "catalog",
  ]),
  role("flow", "流程管理员", ["flow"]),
  role("bgAdmin", "BG 用户管理员", ["users", "diagnose", "audit"]),
];
export function has(u, key, bg) {
  return (u?.scopes || []).some(
    (s) => (!bg || s.bg === bg) && s.caps.includes(key)
  );
}
export function any(u, keys, bg) {
  return keys.some((key) => has(u, key, bg));
}
export const materialCaps = ["read", "edit", "review", "withdraw", "flow", "transfer"];
export const hasMenu = (u, id, bg) => (u?.scopes || []).some(s =>
  (!bg || s.bg === bg) && s.menuIds?.includes(id));
export const menus = (u) =>
  groups
    .map(([group, items]) => [
      group,
      items.filter(([, , keys, id]) => id !== "pending-uploads" && (id === "roles" ? u?.root && has(u, "roles") :
        (u?.scopes || []).some(s => s.menuIds ? s.menuIds.includes(id) : keys.some(k => s.caps.includes(k))))),
    ])
    .filter(([, items]) => items.length);
