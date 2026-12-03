import { front, builtins, has, capsForMenus, legacyCaps, legacyMenus, roleMenuCatalog } from "../shared/permissions.js";
import { need } from "./access.js";
import { profiles } from "./seed.js";

export const roleList = (s) => {
  const saved = new Map((s.businessRoles || []).map(r => [r.id, r]));
  const roles = builtins.map(r => {
    const result = {...r, ...saved.get(r.id), builtin: true};
    saved.delete(r.id);
    return result;
  });
  return [...roles, ...saved.values()].filter(r => !r.deleted).map(r => ({
    ...r,
    version: r.version ?? 0,
    active: r.active !== false,
    menuIds: r.menuIds ?? legacyMenus(r.caps),
    legacy: !Array.isArray(r.menuIds),
    caps: Array.isArray(r.menuIds) ? capsForMenus(r.menuIds) : legacyCaps(r.caps),
  }));
};
export const people = (s, ctx) =>
  ctx.demo ? Object.values(profiles) : s.directory || [];
export function isRoot(person, ctx, env) {
  return (
    person.role !== "partner" &&
    (ctx.demo
      ? person.id === "admin"
      : ((env.OA_SESSION_URL ? env.OA_ADMIN_IDS : env.PC_ADMIN_IDS) || "")
          .split(",")
          .map((id) => id.trim())
          .includes(env.OA_SESSION_URL ? person.employeeId : person.id))
  );
}
export function effective(s, person, ctx, env) {
  if (!person) return null;
  const root = isRoot(person, ctx, env);
  const record = s.assignments?.find((a) => a.id === person.id);
  let base = ["viewer"];
  if (person.role === "editor") base = ["editor"];
  if (person.role === "reviewer") base = ["reviewer"];
  if (ctx.demo && person.id === "productReviewer")
    base = ["reviewer", "product"];
  if (ctx.demo && person.id === "reviewer")
    base = ["reviewer", "editor", "operations", "flow"];
  const catalog = roleList(s);
  const scopes = [...new Set(person.grants.map((g) => g.bg))].map((bg) => {
    const ids = record?.byBg.find((b) => b.bg === bg)?.ids || base;
    const assigned = catalog.filter(r => ids.includes(r.id));
    const roles = assigned.filter(r => r.active);
    const caps = root
      ? legacyCaps([...front, "read", "roles", "users", "diagnose", "audit", "flow", "catalog"])
      : [...new Set(roles.flatMap((r) => r.caps))].filter(
          (k) => (person.role !== "partner" || front.includes(k)) && k !== "roles"
        );
    const menuIds = root ? [...legacyMenus(caps), "roles"] : [...new Set(roles.flatMap(r => r.menuIds))]
      .filter(id => roleMenuCatalog.get(id)?.[2].some(k => caps.includes(k)) &&
        (person.role !== "partner" || roleMenuCatalog.get(id)[2].every(k => front.includes(k))));
    return { bg, assignedIds: assigned.map(r => r.id), ids: roles.map(r => r.id), caps, menuIds };
  });
  return { ...person, scopes, root };
}
export function knownProfile(p) {
  return {
    id: p.id,
    name: p.name,
    role: p.role,
    org: p.org,
    grants: p.grants,
    ...(p.employeeId ? {employeeId:p.employeeId, job:p.job || ""} : {}),
    active: p.active !== false,
  };
}
export function remember(s, p) {
  const list = s.directory || (s.directory = []);
  const old = list.find((v) => v.id === p.id);
  need(!p.employeeId || !list.some(x=>x.employeeId===p.employeeId && x.id!==p.id),409,"员工已关联其他业务账号");
  if (old) {
    need(!((p.employeeId || old.employeeId) && (p.role==="partner" || old.role==="partner" ||
      (p.employeeId && old.employeeId && p.employeeId!==old.employeeId))),409,"目录账号归属冲突");
    Object.assign(old, knownProfile(p));
  }
  else list.push(knownProfile(p));
}
export function permittedUser(u, key) {
  return { ...u, grants: u.grants.filter((g) => has(u, key, g.bg)) };
}

export function sessionUser(s, person, ctx, env) {
  const u = effective(s, person, ctx, env);
  if (!env.OA_SESSION_URL || (ctx.source === "OA" && !u.actorId)) return u;
  return {...u, root:false, scopes:u.scopes.map(scope => ({...scope, caps:scope.caps.filter(k=>front.includes(k)), menuIds:scope.menuIds.filter(id=>roleMenuCatalog.get(id)?.[2].every(k=>front.includes(k)))}))};
}
