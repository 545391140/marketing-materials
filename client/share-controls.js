export default {
  props:["shares"],
  data(){return {confirmId:"",copyText:""};},
  methods:{
    t(s){return this.$root.tx(s);},
    when(d){return new Date(d).toLocaleString();},
    async copy(link){
      if(!link?.path)return;
      this.copyText="";
      try{await navigator.clipboard.writeText(link.path);this.$root.toast(this.t("已复制客户链接"));}
      catch{this.copyText=link.path;}
    },
    async close(id){
      if(await this.$root.action({op:"closeShare",id})){this.confirmId="";this.copyText="";}
    },
    openCurrent(link){const m=this.$root.d.materials.find(x=>x.id===link.mid);if(m)this.$root.open(m);}
  },
  template:`<section class="share-controls">
    <div class="manage-row" v-for="x in shares" :key="x.id"><div class="grow"><strong>{{x.title}} · v{{x.version}}</strong><small>{{x.count}} {{t('个附件')}} · {{t(x.status)}} · {{when(x.expiresAt)}} {{t('到期')}}</small><small v-if="x.latest>x.version">{{t('已有新版')}} v{{x.latest}}</small></div>
    <button v-if="x.path" class="btn mini" @click="copy(x)">{{t('复制链接')}}</button><button v-if="x.latest>x.version && $root.d.materials.some(m=>m.id===x.mid)" class="btn mini" @click="openCurrent(x)">{{t('查看新版')}}</button>
    <button v-if="!['已关闭','已到期'].includes(x.status)" class="btn mini" @click="confirmId===x.id?close(x.id):confirmId=x.id">{{t(confirmId===x.id?'确认关闭链接':'关闭分享')}}</button></div>
    <p v-if="!shares.length" class="empty">{{t('还没有客户分享链接')}}</p>
    <label v-if="copyText">{{t('可手动复制链接')}}<input readonly :value="copyText" @focus="$event.target.select()"></label>
  </section>`
};
