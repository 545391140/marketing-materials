import {readPreview} from "./document-preview.js";
import Vue from "vue";
import Studio from "./studio.js";
import { call, fileUrl } from "./shared.js";
import template from "./admin.html";

Vue.component("studio-heading", {
  props: ["title", "createLabel", "busy"],
  mounted() { this.revealHeading(); },
  watch: {
    createLabel(label, previous) { if (label && !previous) this.$nextTick(this.revealHeading); },
  },
  methods: {
    revealHeading() {
      const bar = this.$root.$el.querySelector(".top");
      if (window.scrollY > 0 && bar && this.$el.getBoundingClientRect().top < bar.getBoundingClientRect().bottom) {
        window.scrollTo({ top: 0, behavior: "instant" });
      }
    },
  },
  template: `<header class="sec-head studio-heading"><h1>{{title}}</h1>
    <button v-if="createLabel" type="button" class="btn red" :disabled="busy" @click="$emit('create')">
      <ic n="Plus" :size="16" aria-hidden="true"/>{{createLabel}}
    </button></header>`,
});

new Vue({
  el: "#app",
  template,
  components: { Studio },
  data: () => ({
    d: null,
    busy: false,
    account: false,
    preview: null,
    alert: "",
    err: "",
    fatal: "",
    reading: false,
  }),
  async created() {
    await this.refresh();
    this.timer = setInterval(this.pollInbox, 30000);
    window.addEventListener("focus", this.pollInbox);
    window.addEventListener("keydown", this.key);
  },
  beforeDestroy() {
    clearInterval(this.timer);
    clearTimeout(this.toastTimer);
    window.removeEventListener("focus", this.pollInbox);
    window.removeEventListener("keydown", this.key);
  },
  methods: {
    tx(value) {
      return value;
    },
    key(e) {
      if (e.key === "Escape") {
        this.preview = null;
        this.account = false;
      }
    },

    reload() {
      location.reload();
    },
    async refresh() {
      try {
        this.d = await call("admin/state");
        this.fatal = "";
        return true;
      } catch (e) {
        this.d = null;
        this.preview = null;
        this.fatal = e.message;
        return false;
      }
    },
    async pollInbox() {
      if (this.busy || this.reading || document.visibilityState === "hidden")
        return;
      this.reading = true;
      try {
        const prev = this.d,
          next = await call("inbox");
        if (
          prev === this.d &&
          !this.busy &&
          (!prev ||
            prev.revision !== next.revision ||
            prev.user.id !== next.userId)
        )
          await this.refresh();
      } catch {
        await this.refresh();
      } finally {
        this.reading = false;
      }
    },
    toast(msg) {
      this.alert = msg;
      clearTimeout(this.toastTimer);
      this.toastTimer = setTimeout(() => (this.alert = ""), 3500);
    },
    async action(payload, message = "操作已保存") {
      if (this.busy) return false;
      this.busy = true;
      this.err = "";
      try {
        const result=await call("actions", payload);
        if (!(await this.refresh())) return false;
        if(result.blocked) {
          this.toast("已保留草稿 · "+result.blocked);
          return true;
        }
        this.toast(message);
        return true;
      } catch (e) {
        this.err = e.message;
        this.toast(e.message);
        return false;
      } finally {
        this.busy = false;
      }
    },
    async profile(id) {
      this.account = false;
      try {
        await call("profile", { id });
        if (!(await this.refresh())) this.reload();
      } catch (e) {
        this.toast(e.message);
      }
    },
    async previewFile(m, f, draft = true) {
      const view = { title: f.name, loading: true };
      this.preview = view;
      try {
        const result = await readPreview(fileUrl(m, f, "preview", draft), f);
        if (this.preview === view) this.preview = { ...view, ...result, loading: false };
      } catch (e) {
        if (this.preview === view) this.preview = { ...view, text: e.message, loading: false };
      }
    },
  },
});
