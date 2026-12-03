import { reviewRecord,gapPanel } from "./editor-tools.js";
import { languages } from "../shared/discovery.js";
import { attachmentUsages, hasUsage, storageUsage, usageList } from "../shared/attachment-usage.js";
import systemAdmin from "./system-admin.js";
import {has,any,menus,materialCaps} from "../shared/permissions.js";
import flowConfig from "./flow-config.js";
import { selectFlow, currentStep, canReview, defaultFlow } from "../shared/approval.js";
import { rules, call, date, tasks } from "./shared.js";
import { MAX_UPLOAD_MB, MAX_UPLOAD_BYTES, UPLOAD_SIZE_MESSAGE } from "../shared/upload.js";
import { ruleEditor, reviewScope, scopePicker, partnerTypesFor } from "./audience.js";
import { allowed } from "../shared/audience.js";
import template from "./studio.html";
const clone = (x) => JSON.parse(JSON.stringify(x));
const blank = () => ({
  id: "",
  mid: "",
  title: "",
  type: "解决方案",
  cat: "园区网络",
  product: "",
  solution: "",
  industry: "",
  bg: "EBG",
  task: tasks[0],
  img: "campus",
  summary: "",
  tags: [],
  opening: "",
  advice: "",
  evidence: "",
  proofId: "",
  support: "",
  expires: "",language:"", markets:[],models:[],aliases:[],ownerId:"",reviewOn:"",
  publishAt: "",
  defaultView: rules(),
  defaultDownload: rules(),
  files: [],
  fields: {},
  req: "",
  deliveryFiles: [],
});
export default {
  template,
  props: ["d", "busy"],
  components: { reviewRecord,gapPanel,ruleEditor, reviewScope, scopePicker, flowConfig, systemAdmin },
  data() {
    return {
      sim: { role: "伙伴", job:"售前", companyId:"", bg: "EBG", region: "东南亚", country: "TH", channel: "经销" },
      section: "资料管理",
      filter: "",
      q: "",
      typeFilter: "",
      bgFilter: "",
      historyRows: null,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      replacementId: "",
      mine: false,
      assignedOnly: false,
      view: "",
      form: blank(),
      tagText: "",
      uploadScope: { inherit: true, view: [], download: [] },
      uploading: false,
      localError: "",
      review: null,
      reqId: "",mergeChild:"",promiseDate:"",languages,
      comment: "",
      delivery: "",
      fileIds: [],
      assignTo: "",
      catalogKind: "type",
      catalogTabs: [
        {kind:"type",label:"资料类型"}, {kind:"category",label:"分类",key:"categories"},
        {kind:"product",label:"产品",key:"products"}, {kind:"solution",label:"方案",key:"solutions"},
        {kind:"industry",label:"行业"},
      ],
      lib: null,
      libError: "",
      pack: {},
      steps: "",
      reviewPack: null,
      images: ["campus", "retail", "factory", "office", "datacenter", "event"],
      tasks,

    };
  },
  computed: {
    createAction() {
      if (this.section === "资料管理" && this.can("edit"))
        return { label: this.t("新增资料"), run: () => this.edit() };
      if (this.section === "场景包" && this.can("kitEdit"))
        return { label: this.t("新增场景包"), run: () => this.editKit(null) };
      if (this.section === "分类与类型" && this.can("catalog")) {
        const tab = this.catalogTabs.find(tab => tab.kind === this.catalogKind);
        if (tab.kind === "industry" && !this.industryChoices.length) return null;
        return { label: tab.kind === "industry" ? "从签约字典添加行业" : "新增" + tab.label,
          run: () => this.openLibrary(null, tab.kind) };
      }
      return null;
    },
    industryChoices() {
      const entries = this.a.library.entries.industry;
      return (this.a.audienceCatalog.industries || []).filter(row =>
        !entries.some(entry => entry.name === row.value));
    },
    materialIndustries() {
      return this.catalogOptions("industry");
    },
    maxUploadMb() { return MAX_UPLOAD_MB; },
    canSeeReviewHistory() {
      return this.review && any(this.d.user,materialCaps,this.review.bg);
    },
    approvalProgress() {
      const m = this.review;
      if (!m) return null;
      const completed = m.completedApproval || (m.state === "待定时发布" && m.approval);
      const flow = completed || m.approval || (m.state === "待审核" ? {...defaultFlow, index: 0} : null);
      if (!flow?.steps.length) return null;
      return {
        name: flow.name === defaultFlow.name ? "" : flow.name,
        steps: flow.steps.map((step, i) => {
          const status = completed || i < flow.index ? "approved" : i > flow.index ? "pending" :
            m.state === "已退回" ? "returned" : m.state === "待审核" ? "current" : "pending";
          return {...step, status, label: {approved: "已完成", current: "当前审批节点", pending: "待审批", returned: "已退回"}[status]};
        }),
      };
    },
    detailFields() {
      const m = this.review;
      const { countries = [] } = this.a.audienceCatalog;
      const labelOf = (options, value) => options.find(o => o.value === value)?.label || value;
      return [
        [["资料名称", m.title]],
        ...(m.revisionNote ? [[["版本更新说明", m.revisionNote]]] : []),
        [["简介", m.summary]],
        [["资料类型", m.type], ["分类", m.cat]],
        [["产品", m.product || "通用资料"], ["方案", m.solution || "通用资料"],
          ["审批归属 BG", m.bg], ["行业", m.industry],
          ["标签", (m.tags || []).join("、")], ["有效期", m.expires || "长期有效"]],
        [["资料语言", m.language || "待标注"], ["适用国家／地区", (m.markets || []).map(v => labelOf(countries, v)).join("、")],
          ["内容负责人", m.owner], ["下次内容复核", m.reviewOn || "未安排"]],
        [["计划发布时间（" + this.timezone + "）", m.publishAt ? this.releaseTime(m.publishAt) : "未设置"]],
      ];
    },
    menuGroups(){return menus(this.d.user);},
    currentGroup() { return this.menuGroups.find(([, items]) => items.some(item => item[0] === this.section))?.[0] || ""; },
    availableSections(){return this.menuGroups.flatMap(([,items])=>items.map(i=>i[0]));},
    a() {
      return this.d.admin;
    },
    matchedFlow() { return selectFlow(this.a.approvalRules, this.form, this.a.flowDefaults.find(x=>x.bg===this.form.bg)?.enabled) || {name:"未配置匹配流程",steps:[]}; },
    reviewQueue() {
      return this.a.drafts.filter((d) => d.state === "待审核" && (this.can("review",d.bg) || canReview(d,this.d.user)) &&
        (!this.assignedOnly || canReview(d, this.d.user)));
    },
    reviewKits() {
      return this.a.packDrafts.filter((d) => d.state === "待审核" &&
        (!this.assignedOnly || (this.isRev && d.author !== this.d.user.id)));
    },
    previousMaterial() {
      return this.review && this.a.published.find((m) => m.id === this.review.mid);
    },
    removedFiles() {
      if (!this.previousMaterial) return [];
      const current = new Set(this.review.files.map((f) => f.id));
      return this.previousMaterial.files.filter((f) => !current.has(f.id));
    },
    isRev() {
      return this.can("review");
    },
    pending() {
      return (
        this.a.drafts.filter((x) => x.state === "待审核").length +
        this.a.packDrafts.filter((x) => x.state === "待审核").length
      );
    },
    matchingDemands() {
      const keyword = this.q.trim().toLowerCase();
      return this.a.queue.filter(r =>
        (!this.mine || r.owner === this.d.user.name) &&
        [r.title, r.purpose, r.submitterName, r.name, r.owner, r.id].some(value => value && value.toLowerCase().includes(keyword)));
    },
    demandMetrics() {
      return [
        {label: "全部需求", filter: "", icon: "Layers", color: "blue"},
        {label: "待受理", filter: "待受理", icon: "Inbox", color: "amber"},
        {label: "处理中", filter: "处理中", icon: "Clock3", color: "blue"},
        {label: "待补充", filter: "待补充", icon: "MessagesSquare", color: "violet"},
        {label: "已交付", filter: "已交付", icon: "CheckCircle2", color: "green"},
      ].map(item => ({ ...item, count: this.matchingDemands.filter(r => !item.filter || r.status === item.filter).length }));
    },
    queue() {
      return this.matchingDemands.filter(r => !this.filter || r.status === this.filter)
        .sort((x, y) => (x.due || "9999").localeCompare(y.due || "9999"));
    },
    ledger() {
      const today = new Date().toISOString().slice(0, 10);
      const cutoff = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
      return [
        ...this.a.drafts.map((m) => ({ ...m, draft: true })),
        ...this.a.published.map((m) => ({
          ...m,
          state: !m.published ? "已下架" : m.expires && m.expires < today ? "已过期" : "已发布",
          expiring: m.published && m.expires >= today && m.expires <= cutoff,
        })),
      ];
    },
    workItems() {
      return [
        { title: "待受理需求", count: this.a.queue.filter((r) => r.status === "待受理").length, section: "需求池", filter: "待受理", icon: "Inbox" },
        { title: "待我审核", count: this.a.drafts.filter(d=>canReview(d,this.d.user)).length + this.a.packDrafts.filter(d=>d.state==="待审核" && d.author!==this.d.user.id && this.can("review",d.bg)).length, section: "发布审核", icon: "ShieldCheck" },
        ...["待内容复核","待定时发布", "已退回", "即将到期", "已过期", "证据待复核"].map((title) => ({
          title, count: this.ledger.filter((m) => this.matchesState(m, title)).length,
          section: "资料管理", filter: title, icon: title === "已退回" ? "PenLine" : "Clock3",
        })),
      ].filter(w=>this.availableSections.includes(w.section));
    },
    matchingMaterials() {
      const keyword = this.q.trim().toLowerCase();
      return this.ledger.filter((m) =>
        ["read","edit","withdraw"].some(key=>this.can(key,m.bg)) && (!this.typeFilter || m.type === this.typeFilter) &&
        (!this.bgFilter || m.bg === this.bgFilter) &&
        [m.title, m.owner, m.cat, ...m.files.map((f) => f.name)].some((s) => s?.toLowerCase().includes(keyword)));
    },
    materialRows() {
      return this.matchingMaterials.filter(m => this.matchesState(m, this.filter));
    },
    materialMetrics() {
      return [
        { label: "全部资料", filter: "", icon: "Library", color: "blue" },
        { label: "已发布", filter: "已发布", icon: "CheckCircle2", color: "green" },
        { label: "待审核", filter: "待审核", icon: "Clock3", color: "amber" },
        { label: "草稿", filter: "草稿", icon: "PenLine", color: "violet" },
      ].map(item => ({ ...item, count: this.matchingMaterials.filter(m => this.matchesState(m, item.filter)).length }));
    },
    r() {
      return this.a.queue.find((r) => r.id === this.reqId);
    },
    dm() {
      return this.a.published.find((x) => x.id === this.delivery);
    },
    typ() {
      return this.a.library.types.find((t) => t.name === this.form.type);
    },
  },
  mounted() {
    this.applyRoute();
    window.addEventListener("hashchange", this.onRouteChange);
    window.addEventListener("popstate", this.onRouteChange);
  },
  beforeDestroy() {
    window.removeEventListener("hashchange", this.onRouteChange);
    window.removeEventListener("popstate", this.onRouteChange);
  },
  watch:{
    "sim.bg"(bg) {
      if (!this.partnerTypesFor(this.a.audienceCatalog,bg.trim()).some(o=>o.value===this.sim.channel)) this.sim.channel = "";
    },
    availableSections:{immediate:true,handler(list){
      if (!list.includes(this.section)) {
        if (this._isMounted) this.applyRoute();
        else this.sectionTo(list.includes("资料管理") ? "资料管理" : list[0], false);
      }
    }},
  },
  methods: {
    hasUsage,
    usageText(value) { return usageList(value).join("、") || "—"; },
    usageOptions(value) { return hasUsage(value, "内部学习") ? [...attachmentUsages, "内部学习"] : attachmentUsages; },
    toggleUsage(file, usage, checked) {
      const current = usageList(file.usage);
      const list = checked
        ? (usage === "仅内部" || usage === "内部学习" ? [usage] : [...current.filter(x => x !== "仅内部" && x !== "内部学习" && x !== usage), usage])
        : current.filter(x => x !== usage);
      file.usage = storageUsage(list);
      if (!hasUsage(file.usage, "可发客户")) {
        this.$set(file, "customerDownload", false);
      }
    },
    partnerTypesFor,
    routeMenu(section) {
      const item = this.menuGroups.flatMap(([, items]) => items).find(item => item[0] === section);
      return item?.[3];
    },
    writeRoute(hash, replace = false) {
      const url = new URL(window.location.href);
      url.searchParams.delete("review");
      url.searchParams.delete("flow");
      url.hash = hash;
      if (url.href !== window.location.href)
        window.history[replace ? "replaceState" : "pushState"](null, "", url);
      this.lastRouteUrl = window.location.href;
    },
    onRouteChange() {
      if (this.lastRouteUrl !== window.location.href) this.applyRoute();
    },
    applyRoute() {
      const {hash, search} = window.location;
      const params = new URLSearchParams(search);
      const match = /^#\/([a-z-]+)(?:\/([^/]+))?$/.exec(hash);
      let id;
      try { id = match?.[2] && decodeURIComponent(match[2]); } catch { /* Invalid link. */ }
      const reviewId = hash ? (match?.[1] === "publication-review" ? id : undefined) : params.get("review");
      const draft = reviewId && this.a.drafts.find(d => d.id === reviewId);
      const section = this.menuGroups.flatMap(([, items]) => items).find(item => item[3] === match?.[1])?.[0];
      const assigned = draft && canReview(draft, this.d.user);
      const visibleInQueue = draft && section === "发布审核" && draft.state === "待审核" && this.can("review", draft.bg);
      if (assigned || visibleInQueue) {
        this.sectionTo("发布审核", false);
        this.inspect(draft, false);
        this.writeRoute("#/publication-review/" + encodeURIComponent(draft.id), true);
        return;
      }
      if (section === "资料管理" && id) {
        const material = this.ledger.find(m => m.id === id && ["read", "edit", "withdraw"].some(key => this.can(key, m.bg)));
        if (material) {
          this.sectionTo(section, false);
          this.showHistory(material, false);
          this.lastRouteUrl = window.location.href;
          return;
        }
      }
      const fallback = this.availableSections.includes("资料管理") ? "资料管理" : this.availableSections[0];
      const target = section || (!hash && params.has("flow") && this.can("flow", params.get("flow")) && this.availableSections.includes("审批流程") ? "审批流程" : fallback);
      this.sectionTo(target, false);
      const menu = this.routeMenu(target);
      this.writeRoute(menu ? "#/" + menu : "", true);
    },
    can(k,bg){return has(this.d.user,k,bg);},
    t(v) {
      return this.$root.tx(v);
    },
    date,
    demandOverdue(r) {
      if (!r.promised || ["已交付", "已关闭"].includes(r.status)) return false;
      return r.promised < new Date().toLocaleDateString("sv-SE");
    },
    fileSize(bytes) {
      if (!Number.isFinite(bytes) || bytes < 0) return "—";
      if (bytes < 1024) return `${bytes} B`;
      if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
      return `${(bytes / 1048576).toFixed(1)} MB`;
    },
    releaseTime(value) {
      return value ? new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "long" }) : "终审通过后立即发布";
    },
    currentStep,
    canReview,
    action(a, msg) {
      return this.$root.action(a, msg);
    },
    matchesState(m, filter) {
      if (filter === "待内容复核") return m.published && !!m.reviewOn && m.reviewOn <= new Date().toISOString().slice(0,10);
      if (filter === "即将到期") return m.expiring;
      if (filter === "证据待复核") return m.published && m.proofNeedsReview;
      return !filter || m.state === filter;
    },
    openWork(item) {
      this.sectionTo(item.section);
      this.filter = item.filter || "";
      if(item.section==="发布审核") this.assignedOnly=true;
    },
    resumeUpload(file) {
      this.edit();
      this.form.title = file.name.replace(/\.[^.]+$/, "");
      this.form.defaultView = clone(file.view || []);
      this.form.defaultDownload = clone(file.download || []);
      this.form.files = [{ ...clone(file), view: clone(file.view || []),
        download: clone(file.download || []), usage: "伙伴学习", inherit: !!file.inherit }];
    },
    historyNote(event) {
      if (event.action === "终审通过，等待定时发布") return "";
      if (event.action === "更新复核责任" || event.action === "已确认内容仍有效") {
        return (event.note || "").replace(/(?:^| · )\d{4}-\d{2}-\d{2}$/, "");
      }
      return event.note;
    },
    approvalCompleted(action) {
      return action === "终审通过，等待定时发布" || /^审核发布 v\d+$/.test(action);
    },
    async showHistory(m, navigate = true) {
      if (navigate) this.writeRoute("#/materials/" + encodeURIComponent(m.id));
      this.review = m;
      this.view = "history";
      return this.loadMaterialHistory(m);
    },
    async loadMaterialHistory(m) {
      const view = this.view;
      const stillViewing = () => this.view === view && this.review === m;
      this.localError = "";
      this.historyRows = null;
      if (view === "review" && !any(this.d.user,materialCaps,m.bg)) return;
      try {
        const entries = await call("admin/history?id=" + encodeURIComponent(m.id));
        if (stillViewing()) this.historyRows = entries;
      } catch (e) {
        if (stillViewing()) this.localError = e.message;
      }
    },
    sectionTo(s, navigate = true) {
      if (navigate) {
        const menu = this.routeMenu(s);
        this.writeRoute(menu ? "#/" + menu : "");
      }
      this.section = s;
      this.filter = "";
      this.assignedOnly = false;
      this.q = "";
      this.typeFilter = "";
      this.bgFilter = "";
      this.view = "";
      this.localError = "";
    },
    back() {
      if (this.view === "history" || this.view === "review") {
        const menu = this.routeMenu(this.section);
        this.writeRoute(menu ? "#/" + menu : "", true);
      }
      this.view = "";
      this.localError = "";
    },
    edit(m = null, req = "") {
      this.localError = "";
      let b = blank();
      b.bg = this.d.user.scopes.find(s=>s.caps.includes("edit"))?.bg || "";
      const types = this.catalogOptions("type"), categories = this.catalogOptions("category");
      if (!types.some(x=>x.name===b.type)) b.type = types[0]?.name || "";
      if (!categories.some(x=>x.name===b.cat)) b.cat = categories[0]?.name || "";
      if (m) {
        const isDraft = m.draft || !!m.mid;
        b = {
          ...b,
          ...clone(m),
          id: isDraft ? m.id : "",
          mid: isDraft
            ? this.a.published.some((p) => p.id === m.mid)
              ? m.mid
              : ""
            : m.id,
        };
        if (isDraft && m.publishAt) {
          const time = new Date(m.publishAt);
          b.publishAt = new Date(time.getTime() - time.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
        } else b.publishAt = "";
        const base=this.a.published.find(p=>p.id===b.mid);
        b.files = b.files.map(x => {
          const original=base?.files.find(f=>f.id!==x.id && (f.shareSlot||f.id)===x.shareSlot);
          return {...x,inherit:!!x.inherit,replaces:original?.id||""};
        });
      }
      if (req) {
        const r = this.r;
        b.req = req;
        b.title = r.title;
        b.summary = r.purpose;
      }
      this.uploadScope = { inherit: true, view: [], download: [] };
      if(!b.ownerId) b.ownerId=this.d.user.id;
      b.reviewOn = b.reviewOn || "";
      this.form = b;
      this.tagText = b.tags.join("，");
      this.view = "edit";
    },
    async upload(e) {
      this.localError = "";
      const files = Array.from(e.target.files);
      if (files.some(file => file.size > MAX_UPLOAD_BYTES)) {
        this.localError = UPLOAD_SIZE_MESSAGE;
        e.target.value = "";
        return;
      }
      this.uploading = true;
      try {
        const draft = this.form;
        const scope = JSON.stringify({
          inherit: this.uploadScope.inherit,
          defaultView: draft.defaultView,
          defaultDownload: draft.defaultDownload,
          view: this.uploadScope.inherit ? draft.defaultView : this.uploadScope.view,
          download: this.uploadScope.inherit ? draft.defaultDownload : this.uploadScope.download,
          draftId: draft.id, materialId: draft.mid,
        });
        for (const f of files) {
          const fd = new FormData();
          fd.append("file", f);
          fd.append("permissions", scope);
          const obj = await call("upload", fd);
          draft.files.push({ ...obj, usage: "伙伴学习" });
          if (draft.req) draft.deliveryFiles.push(obj.id);
        }
      } catch (e) {
        this.localError = e.message;
      } finally {
        this.uploading = false;
        e.target.value = "";
        this.$root.pollInbox();
      }
    },
    removeCover() {
      this.$set(this.form, "coverId", "");
      if (this.$refs.coverInput) this.$refs.coverInput.value = "";
    },
    async uploadCover(e) {
      const input = e.target;
      const file = input.files[0];
      if (!file) return;
      const form = this.form;
      this.localError = "";
      this.uploading = true;
      try {
        const fd = new FormData();
        fd.append("file", file);
        const x = await call("upload", fd);
        if (this.form !== form || this.view !== "edit") return;
        this.$set(form, "coverId", x.id);
        this.$root.toast("封面图片已上传");
      } catch (e) {
        input.value = "";
        if (this.form === form && this.view === "edit") this.localError = e.message;
      } finally {
        this.uploading = false;
      }
    },
    simulate(f) {
      const a = { ...this.sim, bg: this.sim.bg.trim() };
      const catalog = this.a.audienceCatalog;
      if (catalog.partnerTypesByBg && !this.partnerTypesFor(catalog,a.bg).some(o=>o.value===a.channel)) a.channel = "";
      const role = a.role === "伙伴" ? "partner" : "sales";
      const match = (rs) => allowed({role, grants: [a]}, rs);
      const v = f.inherit ? this.form.defaultView : f.view,
        d = f.inherit ? this.form.defaultDownload : f.download;
      return match(v) ? (match(d) ? "可查看及下载" : "仅可预览") : "完全隐藏";
    },
    setInherit(f, checked) {
      if (!checked) {
        f.view = clone(this.form.defaultView);
        f.download = clone(this.form.defaultDownload);
      }
      f.inherit = checked;
    },
    oldScope(id, key) {
      if (!this.previousMaterial) return undefined;
      return this.previousMaterial.files.find((f) => f.id === id)?.[key] || [];
    },
    async save(submit) {
      this.form.tags = this.tagText
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (await this.action({ ...this.form, publishAt: this.form.publishAt ? new Date(this.form.publishAt).toISOString() : "", op: "save", submit },
        submit ? "已提交审核，请由另一位审核人到发布审核处理" : "已保存草稿，提交审核后才会进入审核队列")) {
        if (this.availableSections.includes("资料管理")) this.sectionTo("资料管理");
        else this.back();
      } else this.localError = this.$root.err;
    },
    inspect(m, navigate = true) {
      if (navigate) this.writeRoute("#/publication-review/" + encodeURIComponent(m.id));
      this.review = m;
      this.comment = "";
      this.view = "review";
      this.loadMaterialHistory(m);
    },
    async decide(approve) {
      if (
        await this.action({
          op: "review",
          id: this.review.id,
          stepToken: this.review.approval?.token,
          approve,
          comment: this.comment,
        })
      )
        this.back();
    },
    peek(m, f) {
      this.$root.previewFile(m, f, this.view === "review" || !!m.draft);
    },
    startReq(r) {
      this.reqId = r.id; this.mergeChild=""; this.promiseDate=r.promised||"";
      this.view = "req";
      this.comment = "";
      this.fileIds = [];
      this.delivery = "";
      this.assignTo = "";
    },
    async handle(op) {
      if (
        await this.action({
          op,
          id: this.r.id,
          mid: this.delivery,
          files: this.fileIds,
          comment: this.comment,
          owner: this.assignTo,
        })
      ) {
        this.comment = "";
        this.fileIds = [];
      }
    },
    catalogTabKey(event, i) {
      const count = this.catalogTabs.length;
      const next = {ArrowLeft:(i+count-1)%count, ArrowRight:(i+1)%count, Home:0, End:count-1}[event.key];
      if (!Number.isInteger(next)) return;
      event.preventDefault();
      this.catalogKind = this.catalogTabs[next].kind;
      event.currentTarget.parentElement.children[next].focus();
    },
    catalogOptions(kind, current) {
      return this.a.library.entries[kind].filter(item=>item.active!==false || item.name===current);
    },
    toggleCatalog(item, kind) {
      return this.action({op:"library",kind,name:item.name,originalName:item.name,active:item.active===false});
    },
    openLibrary(item, kind) {
      if (!this.can("catalog") || this.lib || (kind === "industry" && item)) return;
      this.libError = "";
      this.lib = {kind, name:item?.name || "", originalName:item?.name || "", description:item?.description || "",
        fields:(item?.fields || []).join("，"), active:item?.active!==false};
      this.$nextTick(() => this.$refs.libraryDialog?.showModal());
    },
    closeLibrary() {
      if (this.busy) return;
      this.$refs.libraryDialog?.close();
      this.lib = null;
    },
    async saveType() {
      if (!this.lib || this.busy || !this.can("catalog")) return;
      this.libError = "";
      const {kind,name,active} = this.lib;
      const data = kind === "industry" ? {kind,name,active} : {
        ...this.lib, fields:this.lib.fields.split(/[,，]/).map(x => x.trim()).filter(Boolean),
      };
      if (await this.action({...data,op:"library"})) {
        this.closeLibrary();
      } else {
        this.libError = this.$root.err || "保存失败，请重试。";
      }
    },
    editKit(k) {
      this.pack = k
        ? {
            ...clone(k),
            id: k.state ? k.id : "",
            baseId: k.state ? k.baseId : k.id,
          }
        : {
            id: "",
            baseId: "",
            title: "",
            intro: "",
            refs: [],
            img: "campus",
            task: tasks[0],
          };
      this.steps = k ? k.steps.join("\n") : "";
      this.view = "pack";
    },
    async submitKit() {
      if (
        await this.action({
          ...this.pack,
          op: "savePack",
          steps: this.steps
            .split("\n")
            .map((x) => x.trim())
            .filter(Boolean),
        })
      )
        this.back();
    },
    withdraw(m) {
      this.review = m;
      this.comment = "";
      this.replacementId = "";
      this.view = "withdraw";
    },
  },
};
