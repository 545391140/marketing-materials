import Vue from "vue";

const imageTypes = ["png", "jpeg", "jpg"];
export async function readPreview(url, f) {
  if (imageTypes.includes(f.ext)) return { img: url };
  const data = async path => {
    const r = await fetch(path);
    const response = await r.json();
    if (!r.ok) throw Error(response.error || "无法读取预览");
    return response;
  };
  if (["docx", "pptx", "pdf"].includes(f.ext)) {
    const layoutUrl = new URL(url, window.location.origin);
    layoutUrl.searchParams.set("mode", "layout");
    try {
      const layout = await data(layoutUrl);
      return { layout: { ...layout, url: layoutUrl.href } };
    } catch (e) {
      const fallback = await data(url);
      return { text: fallback.text, warning: e.message + "，以下为可提取的文字。" };
    }
  }
  return { text: (await data(url)).text };
}

Vue.component("document-preview", {
  props: ["view", "label"],
  data() { return { page: 1, pageInput: "1", zoom: 100, painting: false, pageError: "", paintId: 0,
    thumbnails: {}, pageRatios: {}, shownPages: {}, failedPages: {}, renderWindow: [1], showThumbnails: true }; },
  created() {
    this.pageCache = new Map();
    this.pendingPages = new Map();
    this.activeRenders = new Set();
    this.previewAbort = new AbortController();
  },
  mounted() { if (this.managed) this.startContinuous(); },
  computed: {
    managed() { return !!(this.label && this.view.layout); },
    count() { return this.view.layout?.count || 1; },
    pdf() { return this.view.layout?.type === "pdf"; },
    src() {
      if (this.view.img) return this.view.img;
      if (!this.view.layout) return "";
      return this.view.layout.url + "&page=" + this.page;
    },
  },
  watch: {
    src: { immediate: true, handler() { if (!this.managed) this.paint(); } },
    managed(enabled) { if (enabled) this.$nextTick(this.startContinuous); },
    page() {
      if (!this.managed) return;
      this.$nextTick(() => {
        const thumb = this.$refs.thumbs?.querySelector('[aria-current="page"]');
        if (!thumb) return;
        const panel = this.$refs.thumbs;
        const outer = panel.getBoundingClientRect(), inner = thumb.getBoundingClientRect();
        if (inner.top < outer.top) panel.scrollTop += inner.top - outer.top;
        else if (inner.bottom > outer.bottom) panel.scrollTop += inner.bottom - outer.bottom;
      });
    },
  },
  beforeDestroy() {
    this.paintId++;
    if (this.scrollFrame) cancelAnimationFrame(this.scrollFrame);
    this.readerResize?.disconnect();
    this.previewAbort.abort();
    for (const task of this.activeRenders) task.destroy().catch(() => {});
    this.pageCache.clear();
  },
  methods: {
    startContinuous() {
      if (!this.$refs.scroller || this.previewAbort.signal.aborted) return;
      this.updateWindow();
      this.onScroll();
      if (!this.readerResize && typeof ResizeObserver !== "undefined") {
        this.readerResize = new ResizeObserver(this.onScroll);
        this.readerResize.observe(this.$refs.scroller);
      }
    },
    pageUrl(number) { return this.view.layout.url + "&page=" + number; },
    async renderPage(number) {
      const url = this.pageUrl(number);
      const signal = this.previewAbort.signal;
      const response = await fetch(url, {signal});
      if (!response.ok) throw Error("Page unavailable");
      if (!this.pdf) {
        const objectUrl = URL.createObjectURL(await response.blob());
        try {
          const img = new Image();
          img.src = objectUrl;
          await img.decode();
          const bitmap = document.createElement("canvas");
          const scale = Math.min(2, 1800 / Math.max(img.naturalWidth, img.naturalHeight));
          bitmap.width = Math.max(1, Math.round(img.naturalWidth * scale));
          bitmap.height = Math.max(1, Math.round(img.naturalHeight * scale));
          bitmap.getContext("2d").drawImage(img, 0, 0, bitmap.width, bitmap.height);
          return bitmap;
        } finally { URL.revokeObjectURL(objectUrl); }
      }
      const data = new Uint8Array(await response.arrayBuffer());
      const lib = await import("/pdf.min.mjs");
      if (signal.aborted) throw Error("Preview closed");
      lib.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
      const fontBase = this.view.fontBase || new URL("./preview-fonts/", this.view.layout.url).href;
      const task = lib.getDocument({data, isEvalSupported:false, useWasm:false,
        cMapUrl:fontBase, cMapPacked:true, standardFontDataUrl:fontBase});
      this.activeRenders.add(task);
      try {
        const page = await (await task.promise).getPage(1);
        const original = page.getViewport({scale:1});
        const viewport = page.getViewport({scale:Math.min(2.5, 1800 / Math.max(original.width, original.height))});
        const bitmap = document.createElement("canvas");
        bitmap.width = Math.ceil(viewport.width);
        bitmap.height = Math.ceil(viewport.height);
        await page.render({canvas:bitmap, canvasContext:bitmap.getContext("2d"), viewport}).promise;
        return bitmap;
      } finally {
        if (this.activeRenders.delete(task)) await task.destroy().catch(() => {});
      }
    },
    rememberPage(number, bitmap) {
      this.pageCache.delete(number);
      this.pageCache.set(number, bitmap);
      if (this.pageCache.size > 10) this.pageCache.delete(this.pageCache.keys().next().value);
    },
    loadPage(number, full = true) {
      if (this.pageCache.has(number)) {
        const bitmap = this.pageCache.get(number);
        if (full) this.rememberPage(number, bitmap);
        return Promise.resolve(bitmap);
      }
      let pending = this.pendingPages.get(number);
      if (!pending) {
        pending = {full, promise: null};
        pending.promise = this.renderPage(number).then(bitmap => {
          if (this.previewAbort.signal.aborted) return bitmap;
          if (pending.full) this.rememberPage(number, bitmap);
          this.$set(this.pageRatios, number, bitmap.width + ' / ' + bitmap.height);
          if (!this.thumbnails[number]) {
            try {
              const thumb = document.createElement("canvas");
              const scale = Math.min(132 / bitmap.width, 136 / bitmap.height);
              thumb.width = Math.max(1, Math.round(bitmap.width * scale));
              thumb.height = Math.max(1, Math.round(bitmap.height * scale));
              const ctx = thumb.getContext("2d");
              ctx.fillStyle = "#fff";
              ctx.fillRect(0, 0, thumb.width, thumb.height);
              ctx.drawImage(bitmap, 0, 0, thumb.width, thumb.height);
              this.$set(this.thumbnails, number, thumb.toDataURL("image/jpeg", .74));
            } catch { /* The page remains readable if its thumbnail fails. */ }
          }
          return bitmap;
        }).finally(() => this.pendingPages.delete(number));
        this.pendingPages.set(number, pending);
      }
      pending.full ||= full;
      return pending.promise;
    },
    updateWindow(visible = [this.page]) {
      const first = visible[0], last = visible[visible.length - 1];
      this.renderWindow = [...new Set([this.page, ...visible.slice(0, 7), last + 1, first - 1, last + 2])]
        .filter(n => n >= 1 && n <= this.count);
      const shown = {};
      for (const n of this.renderWindow) if (this.shownPages[n]) shown[n] = true;
      this.shownPages = shown;
      this.$nextTick(() => { if (!this.previewAbort.signal.aborted) this.warmPages(); });
    },
    onScroll() {
      if (this.scrollFrame) return;
      this.scrollFrame = requestAnimationFrame(() => {
        this.scrollFrame = null;
        const scroller = this.$refs.scroller;
        if (!scroller?.clientHeight) return;
        const top = scroller.getBoundingClientRect().top;
        const bottom = top + scroller.clientHeight;
        const visible = [];
        let current;
        for (const sheet of scroller.querySelectorAll('[data-preview-page]')) {
          const r = sheet.getBoundingClientRect(), n = Number(sheet.dataset.previewPage);
          if (r.top < bottom && r.bottom > top) visible.push(n);
          if (!current && r.bottom > top + Math.min(80, scroller.clientHeight / 4)) current = n;
        }
        if (!visible.length) return;
        if (scroller.scrollTop > 2 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) current = visible.at(-1);
        if (current && current !== this.page) {
          this.page = current;
          if (document.activeElement !== this.$refs.pageInput) this.pageInput = String(current);
        }
        this.updateWindow(visible);
      });
    },
    async warmPages() {
      if (this.warming || this.previewAbort.signal.aborted) return;
      this.warming = true;
      try {
        while (!this.previewAbort.signal.aborted) {
          const full = this.renderWindow.find(n => !this.shownPages[n] && !this.failedPages[n]);
          const number = full ?? Array.from({length:this.count}, (_, i) => i + 1)
            .find(n => !this.thumbnails[n] && !this.failedPages[n]);
          if (!number) break;
          try {
            const bitmap = await this.loadPage(number, !!full);
            await this.$nextTick();
            if (this.previewAbort.signal.aborted) break;
            const canvas = this.$refs.scroller?.querySelector(`[data-preview-page="${number}"] canvas`);
            if (canvas) {
              canvas.width = bitmap.width;
              canvas.height = bitmap.height;
              canvas.getContext('2d').drawImage(bitmap, 0, 0);
              this.$set(this.shownPages, number, true);
            }
            if (!this.thumbnails[number] && !canvas) this.$set(this.failedPages, number, true);
          } catch {
            if (!this.previewAbort.signal.aborted) this.$set(this.failedPages, number, true);
          }
        }
      } finally { this.warming = false; }
    },
    retryPage(number) {
      this.$delete(this.failedPages, number);
      this.warmPages();
    },
    async paint() {
      const id = ++this.paintId;
      this.pageError = "";
      if (!this.pdf || !this.src) return;
      this.painting = true;
      let loadingTask;
      try {
        const lib = await import("/pdf.min.mjs");
        lib.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
        // Only the reconstructed single-page PDF is exposed to the renderer.
        const fontBase = this.view.fontBase || new URL("./preview-fonts/",this.view.layout.url).href;
        loadingTask = lib.getDocument({ url: this.src, isEvalSupported: false,
          useWasm: false, cMapUrl: fontBase, cMapPacked: true,
          standardFontDataUrl: fontBase });
        const document = await loadingTask.promise;
        const page = await document.getPage(1), original = page.getViewport({scale: 1});
        const viewport = page.getViewport({scale: Math.min(2.5, 2200 / Math.max(original.width, original.height))});
        const bitmap = window.document.createElement("canvas");
        bitmap.width = Math.ceil(viewport.width); bitmap.height = Math.ceil(viewport.height);
        await page.render({canvas: bitmap, canvasContext: bitmap.getContext("2d"), viewport}).promise;
        if (id !== this.paintId) return;
        await this.$nextTick();
        const canvas = this.$refs.canvas;
        if (id !== this.paintId || !canvas) return;
        canvas.width = bitmap.width; canvas.height = bitmap.height;
        canvas.getContext("2d").drawImage(bitmap, 0, 0);
      } catch {
        if (id === this.paintId) this.pageError = "此浏览器无法绘制当前 PDF 页面。";
      } finally {
        if (id === this.paintId) this.painting = false;
        await loadingTask?.destroy().catch(() => {});
      }
    },
    t(key) { return this.label ? this.label(key) : key; },
    reset(next) {
      const number = Number(next);
      if (Number.isInteger(number) && number >= 1 && number <= this.count) {
        this.page = number;
        const scroller = this.$refs.scroller;
        if (this.managed && scroller) {
          const sheet = scroller.querySelector('[data-preview-page="' + number + '"]');
          if (sheet) scroller.scrollTop += sheet.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientTop;
          this.updateWindow();
          this.onScroll();
        } else scroller?.scrollTo?.(0, 0);
      }
      this.pageInput = String(this.page);
    },
  },
  template: `<div class="document-preview">
    <div v-if="$slots.files || view.img || view.layout" :class="{'preview-toolbar':label}">
    <slot name="files"/>
    <div v-if="view.img || view.layout" class="preview-tools" role="group" :aria-label="t('预览控制')">
      <div v-if="view.layout" class="preview-pagination">
        <button type="button" :disabled="page===1" @click="reset(page-1)" :aria-label="t('上一页')">‹</button>
        <input v-if="label && count>1" class="preview-page-input" ref="pageInput" type="text" inputmode="numeric" maxlength="3" v-model.trim="pageInput" :aria-label="t('页码')" @keydown.enter.prevent="reset(pageInput)">
        <span aria-live="polite">{{page}} / {{count}}</span>
        <button v-if="label && count>1" type="button" @click="reset(pageInput)">{{t('跳转')}}</button>
        <button type="button" :disabled="page===count" @click="reset(page+1)" :aria-label="t('下一页')">›</button>
      </div>
      <div class="preview-zoom">
        <button type="button" :disabled="zoom<=50" @click="zoom-=25" :aria-label="t('缩小')">−</button>
        <button type="button" @click="zoom=100" :title="t('适应宽度')">{{zoom}}%</button>
        <button type="button" :disabled="zoom>=300" @click="zoom+=25" :aria-label="t('放大')">＋</button>
      </div>
      <button v-if="managed && count>1" type="button" :aria-expanded="String(showThumbnails)" @click="showThumbnails=!showThumbnails">{{t('页面缩略图')}}</button>
    </div></div>
    <p v-if="view.loading" class="preview-feedback" role="status">{{t('正在加载预览…')}}</p>
    <p v-else-if="view.error" class="preview-feedback" role="alert">{{view.error}}</p>
    <template v-else-if="view.img || view.layout"><p v-if="painting" class="preview-feedback" role="status">{{t('正在绘制页面…')}}</p><p v-if="pageError" class="preview-feedback" role="alert">{{t(pageError)}} <a v-if="pdf" :href="src" target="_blank" rel="noopener">{{t('打开此页预览')}}</a></p>
    <div class="preview-layout">
      <nav v-if="managed && count>1 && showThumbnails" ref="thumbs" class="preview-thumbnails" :aria-label="t('页面缩略图')">
        <button v-for="n in count" :key="n" type="button" :aria-current="n===page?'page':null" :aria-label="t('页码')+' '+n" @click="reset(n)">
          <span class="preview-thumb-frame"><img v-if="thumbnails[n]" :src="thumbnails[n]" alt=""></span><span>{{n}}</span>
        </button>
      </nav>
      <div v-if="managed" class="preview-paper preview-continuous" ref="scroller" tabindex="0" :aria-label="view.title" @scroll.passive="onScroll">
        <div class="preview-stack" :style="{width:zoom+'%', '--preview-max-width':(zoom*10)+'px'}">
          <div v-for="n in count" :key="n" class="preview-sheet" :data-preview-page="n" :style="{aspectRatio:pageRatios[n] || (view.layout.type==='pdf'?'1 / 1.414':'4 / 3')}">
            <canvas v-if="renderWindow.includes(n)" v-show="shownPages[n]" :aria-label="t('页码')+' '+n"></canvas>
            <img v-if="!shownPages[n] && thumbnails[n]" class="preview-img" :src="thumbnails[n]" :alt="t('页码')+' '+n" loading="lazy">
            <div v-else-if="!shownPages[n]" class="preview-sheet-status">
              <button v-if="failedPages[n]" type="button" @click="retryPage(n)">{{t('重试此页')}}</button>
              <span v-else>{{t('页码')}} {{n}}</span>
            </div>
          </div>
        </div>
      </div>
      <div v-else class="preview-paper" ref="scroller" tabindex="0" :aria-label="view.title" :aria-busy="String(painting)"><div :style="{width:zoom+'%'}">
        <canvas v-if="pdf" v-show="!pageError && !painting" ref="canvas" :aria-label="view.title+' · '+t('页码')+' '+page"></canvas>
        <img v-else :key="src" class="preview-img" :src="src" :alt="view.title" @error="pageError='页面暂不可用'">
      </div></div>
    </div>
  </template><template v-else><p v-if="view.warning" class="preview-feedback" role="status">{{view.warning}}</p><pre v-if="view.text !== undefined" class="preview-text" tabindex="0">{{view.text}}</pre></template></div>`,
});
