export default {
  name: "StatCards",
  props: { health: Object, accounts: Array },
  computed: {
    okCount() { return this.accounts.filter(a => a.ok && a.enabled !== false).length; },
    extra() {
      return this.accounts.map(a => a.quota?.extra_left).filter(Boolean).join(" / ") || "—";
    },
    shellOk() { return this.health?.shell === "ok"; },
    upOk() { return this.health?.upstream?.status === "ok"; },
  },
  template: `
  <div class="wb-grid" style="margin-bottom:16px">
    <div class="wb-card col-3">
      <div class="stat-num"><span class="dot" :class="shellOk&&upOk?'ok':'bad'"></span>{{ shellOk&&upOk?'运行中':'异常' }}</div>
      <div class="stat-label">服务状态（shell {{ health?.shell||'…' }} · 上游 {{ health?.upstream?.status||'…' }}）</div>
    </div>
    <div class="wb-card col-3">
      <div class="stat-num">{{ okCount }}<span class="muted"> / {{ accounts.length }}</span></div>
      <div class="stat-label">可用账号 / 账号池总数</div>
    </div>
    <div class="wb-card col-3">
      <div class="stat-num" style="font-size:22px;padding-top:6px">{{ extra }}</div>
      <div class="stat-label">额外额度（缓存快照）</div>
    </div>
    <div class="wb-card col-3">
      <div class="stat-num" style="font-size:22px;padding-top:6px">muse-spark</div>
      <div class="stat-label">对话模型 · 生图 muse-image · 视频 muse-video-2.0</div>
    </div>
  </div>`,
};
