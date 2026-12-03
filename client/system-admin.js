import template from "./system-admin.html";
import { permissions, roleMenuGroups, roleMenuCatalog, has, front, protectedCaps } from "../shared/permissions.js";
import { call } from "./shared.js";
export default {
  template,
  props: ["admin", "section", "user", "busy"],
  data: () => ({
    q: "",
    role: null,
    person: null,
    bg: "",
    ids: [],
    who: "",
    mid: "",
    reason: "",
    to: "",
    result: null,
    error: "",
    transfer: null,
    permissions,
    roleMenuGroups: roleMenuGroups
      .map(([label, items]) => [label, items.filter(([, , , id]) => id !== "pending-uploads")])
      .filter(([, items]) => items.length),
  }),
  computed: {
    allRoleMenuItems() {
      return this.roleMenuGroups.flatMap(([, items]) => items);
    },
    roleMenusChanged() {
      const r = this.role;
      return !!r?.originalMenus && (r.menuIds.length !== r.originalMenus.length || r.menuIds.some(id => !r.originalMenus.includes(id)));
    },
    system() {
      return this.admin.system || { accounts: [], roles: [] };
    },
    allowedRoles() {
      const assigned = this.person?.scopes.find(scope => scope.bg === this.bg)?.ids || [];
      return this.system.roles.filter(
        (r) =>
          (r.active !== false || assigned.includes(r.id)) &&
          (this.person?.role !== "partner" ||
            r.caps.every((k) => front.includes(k))) &&
          (this.user.root ||
            !r.caps.some(k => protectedCaps.includes(k)))
      );
    },
    mayAssign() {
      return (
        this.person &&
        !this.person.root &&
        this.bg &&
        this.person.active !== false &&
        (this.user.root ||
          (this.person.id !== this.user.id &&
            has(this.user, "users", this.bg) &&
            this.person.scopes
              .find((g) => g.bg === this.bg)
              ?.ids.every((id) => this.allowedRoles.some((r) => r.id === id))))
      );
    },
    rows() {
      return this.system.accounts.filter((p) =>
        p.role !== "partner" && [p.name, p.employeeNo, p.workEmail, p.id, p.org]
          .join(" ")
          .toLowerCase()
          .includes(this.q.trim().toLowerCase())
      );
    },
    pending() {
      return this.admin.drafts.filter(
        (d) => d.state === "待审核" && has(this.user, "transfer", d.bg)
      );
    },
  },
  methods: {
    menuNames(r) {
      return r.menuIds.map(id => {
        const name = roleMenuCatalog.get(id)?.[0];
        return id === 'portal-kits' ? name + '（前台）' : id === 'studio-kits' ? name + '（管理端）' : name;
      }).filter(Boolean).join('、') || '无';
    },
    editRole(r) {
      this.role = r
        ? { ...r, menuIds: [...r.menuIds], originalMenus: [...r.menuIds] }
        : { id: "", name: "", menuIds: [] };
    },
    deleteRole(role) {
      if (window.confirm("确认删除角色「" + role.name + "」？该角色的用户授权将一并移除。")) {
        return this.save({ op: "deleteRole", id: role.id, version: role.version });
      }
    },
    allRoleMenusSelected(items) {
      return items.every(item => this.role.menuIds.includes(item[3]));
    },
    toggleRoleMenus(items) {
      if (!this.role || this.busy) return;
      const ids = items.map(item => item[3]);
      this.role.menuIds = this.allRoleMenusSelected(items)
        ? this.role.menuIds.filter(id => !ids.includes(id))
        : [...new Set([...this.role.menuIds, ...ids])];
    },
    saveRole() {
      const {id, name, version, menuIds, legacy} = this.role;
      return this.save({op:'saveRole', id, name, version, ...(!legacy || this.roleMenusChanged ? {menuIds} : {})});
    },
    select(p) {
      this.person = p;
      this.bg = p.scopes[0]?.bg || "";
      this.pick();
    },
    pick() {
      this.ids = [
        ...(this.person.scopes.find((g) => g.bg === this.bg)?.ids || []),
      ];
    },
    names(ids) {
      return (
        ids
          .map((id) => this.system.roles.find((r) => r.id === id)?.name || id)
          .join("、") || "无角色"
      );
    },
    async save(a) {
      if (await this.$root.action(a)) {
        this.role = null;
        this.person = null;
        this.transfer = null;
        this.error = "";
      }
    },
    async check() {
      this.result = null;
      this.error = "";
      try {
        this.result = await call("diagnose", {
          id: this.mid,
          userId: this.who,
        });
      } catch (e) {
        this.error = e.message;
      }
    },
  },
};
