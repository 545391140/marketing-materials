import { ALL, countriesOf, values } from "../shared/audience.js";
import { rules } from "./shared.js";

export const partnerTypesFor = (catalog, bg) => !catalog.partnerTypesByBg || bg === ALL
  ? catalog.partnerTypes : (Object.hasOwn(catalog.partnerTypesByBg, bg) ? catalog.partnerTypesByBg[bg] : []);
const optionsFor = (catalog, key, bg) => key === "country" ? catalog.countries : partnerTypesFor(catalog, bg);
const formValue = (r, k) => k === "country" ? countriesOf(r) : r.channel;
const labelFor = (opts, code) => opts.find((o) => o.value === code)?.label || code;
const labels = (opts, value) => values(value).map((v) => labelFor(opts, v)).join("、");

export const scopePicker = {
  props: ["value", "options", "label", "noAll"],
  data: () => ({ search: "", open: false }),
  computed: {
    selected() { return values(this.value); },
    caption() { return labels(this.options, this.value) || "请选择"; },
    choices() {
      const extra = this.selected.filter((v) => v !== ALL && !this.options.some((o) => o.value === v));
      const q = this.search.trim().toLowerCase();
      return [...this.options, ...extra.map((value) => ({value, label: value}))]
        .filter((o) => (o.label + " " + o.value).toLowerCase().includes(q));
    },
  },
  mounted() { document.addEventListener("pointerdown", this.onOutside); },
  beforeDestroy() { document.removeEventListener("pointerdown", this.onOutside); },
  methods: {
    onOutside(event) {
      if (!this.$el.contains(event.target)) this.close();
    },
    onBlur(event) {
      if (event.relatedTarget && !this.$el.contains(event.relatedTarget)) this.close();
    },
    onToggle(event) {
      this.open = event.target.open;
      if (this.open) this.$nextTick(() => this.$refs.search?.focus());
      else this.search = "";
    },
    close(restoreFocus = false) {
      if (!this.$refs.picker?.open) return;
      this.$refs.picker.open = false;
      if (restoreFocus) this.$refs.trigger.focus();
    },
    toggle(value, checked) {
      if (value === ALL) return this.$emit("input", checked ? ALL : []);
      const selected = this.selected.filter((v) => v !== ALL && v !== value);
      if (checked) selected.push(value);
      this.$emit("input", selected);
    },
  },
  template: `<div class="scope-field"><span>{{label}}</span><details ref="picker" class="scope-picker" @toggle="onToggle" @focusout="onBlur" @keydown.esc.stop.prevent="close(true)">
    <summary ref="trigger" :aria-label="label+'：'+caption" :title="caption"><span>{{caption}}</span><ic n="ChevronDown" :size="16" aria-hidden="true"/></summary><div v-if="open" class="scope-options">
    <input ref="search" type="search" v-model="search" :aria-label="'搜索'+label" :placeholder="'搜索'+label" @keydown.enter.prevent>
    <div class="scope-choice-list">
    <label v-if="!noAll" class="tick"><input type="checkbox" :checked="value==='全部'" @change="toggle('全部',$event.target.checked)">全部</label>
    <label v-for="o in choices" :key="o.value" class="tick"><input type="checkbox" :checked="selected.includes(o.value)" @change="toggle(o.value,$event.target.checked)">{{o.label}}</label>
    <small v-if="!choices.length" role="status">没有匹配选项</small></div></div></details></div>`,
};

export const ruleEditor = {
  props: ["value", "catalog"],
  components: { scopePicker },
  methods: {
    countriesOf,
    typesFor(bg) { return partnerTypesFor(this.catalog, bg); },
    setBg(r, bg) {
      if (this.catalog.partnerTypesByBg && bg !== r.bg && r.channel !== ALL) {
        const next = this.typesFor(bg).map(o=>o.value);
        this.$set(r, "channel", values(r.channel).filter(value=>next.includes(value)));
      }
      this.$set(r, "bg", bg);
    },
    add() { this.$emit("input", [...this.value, { ...rules()[0], role: "伙伴", country: [], channel: [] }]); },
    remove(i) { this.$emit("input", this.value.filter((_, j) => j !== i)); },
  },
  template: `<div class="rule-editor"><fieldset class="scope-group" v-for="(r,i) in value" :key="i">
    <legend>授权组 {{i+1}}</legend><div class="scope-line">
    <label>身份<select v-model="r.role" @change="$delete(r,'job');$delete(r,'companyId');$set(r,'channel','全部')"><option v-for="s in [...new Set(['全部','员工','伙伴',r.role])]" :value="s">{{s}}</option></select></label>
    <label>BG<select v-if="catalog.partnerTypesByBg" :value="r.bg" @change="setBg(r,$event.target.value)"><option v-for="bg in [...new Set(['全部', ...Object.keys(catalog.partnerTypesByBg), r.bg])]" :key="bg">{{bg}}</option></select><input v-else v-model.trim="r.bg"></label><label>区域<input v-model.trim="r.region"></label>
    <scope-picker :label="catalog.signingStatus ? '签约国家／地区' : '国家'" :value="countriesOf(r)" :options="catalog.countries" @input="$set(r,'country',$event)"/>
    <label v-if="r.role==='员工'">岗位<select :value="r.job || '全部'" @change="$set(r,'job',$event.target.value)"><option v-for="job in [...new Set(['全部','销售','售前','售后',r.job].filter(Boolean))]">{{job}}</option></select></label>
    <label v-if="r.role==='伙伴'">伙伴企业 ID<input :value="r.companyId" placeholder="留空包含全部企业" @input="$set(r,'companyId',$event.target.value.trim())"></label>
    <scope-picker v-if="r.role!=='员工' || r.channel!=='全部'" label="伙伴类型" v-model="r.channel" :options="typesFor(r.bg)"/>
    </div><button type="button" class="text-btn" @click="remove(i)">移除本组</button></fieldset>
    <p v-if="!value.length" class="muted">无人获准</p>
    <button type="button" class="text-btn" @click="add" :disabled="value.length>=25"><ic n="Plus" :size="14"/>添加授权组</button></div>`,
};

function describe(rule, catalog) {
  return [rule.role, ...(rule.job ? ["岗位 "+rule.job] : []), ...(rule.companyId ? ["企业 "+rule.companyId] : []), "BG "+rule.bg, "区域 "+rule.region,
    ...[["country", "国家"], ["channel", "伙伴类型"]].map(([key, label]) =>
      label+" "+labels(optionsFor(catalog, key, rule.bg), formValue(rule, key)))].join(" · ");
}
const signature = (r) => JSON.stringify([r.role, r.job, r.companyId, r.bg, r.region,
  [...values(countriesOf(r))].sort(), [...values(r.channel)].sort()]);

export const reviewScope = {
  props: ["title", "rules", "previous", "catalog"],
  computed: {
    rows() {
      const now = this.rules || [], before = this.previous || [];
      const oldKeys = new Set(before.map(signature)), newKeys = new Set(now.map(signature));
      return [
        ...now.map((r) => ({ text: describe(r, this.catalog), change:
          this.previous && !oldKeys.has(signature(r)) ? "新增授权组" : "" })),
        ...before.filter((r) => !newKeys.has(signature(r))).map((r) =>
          ({ text: describe(r, this.catalog), change: "移除授权组" })),
      ];
    },
  },
  template: `<section class="review-scope"><strong>{{title}}</strong><p v-if="!rules.length">无人获准</p><p v-for="row in rows"><b v-if="row.change">{{row.change}} · </b>{{row.text}}</p></section>`,
};
