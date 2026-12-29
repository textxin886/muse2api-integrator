import { api } from "../api.js";
import { fmtTokens } from "../utils/quota.js";

// 首页功能九宫格（+任务/媒体/清理）：每格图标+名称+说明+状态角标。
// 角标数据全部来自现有接口，任一接口拉不到就隐藏对应角标，不报错、不虚构。
// accounts/health 由 app.js 传入（已加载），其余在本组件挂载时并行拉取。
const ICONS = {
  accounts: '<circle cx="9" cy="8" r="3.2"/><path d="M3.5 19c.6-3 2.8-4.5 5.5-4.5S13.9 16 14.5 19"/><circle cx="17" cy="9" r="2.4"/><path d="M16.5 14.6c2.2.2 3.6 1.6 4 4.4"/>',
  quota: '<path d="M4 20V10M10 20V4M16 20v-8M22 20H2" transform="translate(-1 0)"/><path d="M4 20h16"/>',
  chat: '<path d="M21 12a8 8 0 0 1-8 8H4l2.3-2.9A8 8 0 1 1 21 12Z"/><path d="M8.5 11h.01M12.5 11h.01M16.5 11h.01"/>',
  groups: '<circle cx="8" cy="9" r="3"/><circle cx="16.5" cy="9" r="3"/><path d="M2.5 19c.5-2.8 2.7-4.2 5.5-4.2s5 1.4 5.5 4.2M13.8 14.9c2.9-.3 5.2 1.1 5.7 4.1"/>',
  canvas: '<rect x="3" y="4" width="7" height="7" rx="1.5"/><rect x="14" y="13" width="7" height="7" rx="1.5"/><path d="M10 7.5h4a3 3 0 0 1 3 3V13M6.5 11v3a3 3 0 0 0 3 3H14"/>',
  docs: '<path d="M6 3h8l4 4v14H6Z"/><path d="M14 3v4h4M9 12h6M9 16h6"/>',
  proxy: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3Z"/>',
  kernels: '<rect x="7" y="7" width="10" height="10" rx="2"/><rect x="10.2" y="10.2" width="3.6" height="3.6" rx="1"/><path d="M9.5 7V4M14.5 7V4M9.5 20v-3M14.5 20v-3M7 9.5H4M7 14.5H4M20 9.5h-3M20 14.5h-3"/>',
  settings: '<circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1"/>',
  tasks: '<path d="M5 4h14v17H5Z"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  media: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.8"/><path d="m4 18 5.5-5 3.5 3.5L17 12l3 3.5"/>',
  cleanup: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/>',
};

// key 与 app.js 路由表一致；route 为规范 hash（#/xxx）
const TILES = [
  ["accounts", "账号池", "上号、启停、保活与单号代理", "#409eff"],
  ["quota", "额度看板", "周额度、额外额度与到期提醒", "#e6a23c"],
  ["chat", "私聊", "选一个账号一对一对话（控制台）", "#07c160"],
  ["groups", "群聊", "多账号组群派活、并行/接力", "#9b5bff"],
  ["canvas", "创作画布", "节点编排生图、生视频与对话", "#f56c9c"],
  ["docs", "接口文档", "OpenAI 兼容接口与调用示例", "#2f9e8f"],
  ["proxy", "代理", "全局代理与各账号代理来源", "#5b8def"],
  ["kernels", "内核 / 技能", "内核下载更新与技能清单", "#7c6cf0"],
  ["settings", "设置", "并发、超时、密钥与管理密码", "#909399"],
  ["tasks", "任务记录", "历次派活与生成任务结果", "#409eff"],
  ["media", "媒体库", "生成的图片与视频文件", "#e67e22"],
  ["cleanup", "清理任务", "定时清理过期文件与记录", "#67c23a"],
];

export default {
  name: "HomeGrid",
  props: { accounts: { type: Array, default: () => [] },
           health: { type: Object, default: null } },
  emits: ["go"],
  data: () => ({ tiles: TILES, icons: ICONS, extra: {} }),
  computed: {
    okCount() {
      return this.accounts.filter(a => a.ok && a.enabled !== false).length;
    },
    serviceOk() {
      return this.health?.shell === "ok" && this.health?.kernel === "protocol";
    },
    badges() {
      const e = this.extra, b = {};
      const n = this.accounts.length;
      if (n) b.accounts = `${this.okCount}/${n} 可用`;
      if (e.quota) {
        const q = e.quota, parts = [];
        if (q.avg_weekly_left_pct != null) parts.push(`周剩 ${q.avg_weekly_left_pct}%`);
        if (q.total_extra_tokens != null)
          parts.push(`额外 ${fmtTokens(q.total_extra_tokens)}`);
        if (parts.length) b.quota = parts.join(" · ");
        if (q.alerts?.length) b.quotaAlert = `${q.alerts.length} 条提醒`;
      }
      if (n) b.chat = `${this.okCount} 号可聊`;
      if (e.groups != null) b.groups = `${e.groups} 个群`;
      if (e.proxy) b.proxy = e.proxy.has_global ? "全局已设" : "未设全局";
      if (e.kernels != null || e.skills != null) {
        const p = [];
        if (e.kernels) p.push(`内核 ${e.kernels.installed}/${e.kernels.total}`);
        if (e.skills != null) p.push(`技能 ${e.skills}`);
        if (p.length) b.kernels = p.join(" · ");
      }
      if (e.tasks != null) b.tasks = `${e.tasks} 条`;
      if (e.media != null) b.media = `${e.media} 个文件`;
      if (e.cleanup) b.cleanup = e.cleanup.running ? "执行中"
        : (e.cleanup.enabled ? "已启用" : "已关闭");
      return b;
    },
  },
  async mounted() {
    // 全部 allSettled：拉不到就没角标，首页照常可用
    const [q, g, p, k, s, t, m, c] = await Promise.allSettled([
      api.consoleQuota(), api.consoleGroups(), api.proxyGet(),
      api.kernels(), api.skills(), api.tasks(), api.media(),
      api.cleanupStatus()]);
    const e = {};
    if (q.status === "fulfilled") e.quota = q.value;
    if (g.status === "fulfilled") e.groups = (g.value.groups || []).length;
    if (p.status === "fulfilled") e.proxy = p.value;
    if (k.status === "fulfilled") {
      const ks = k.value.kernels || [];
      e.kernels = { total: ks.length,
                    installed: ks.filter(x => x.installed).length };
    }
    if (s.status === "fulfilled") e.skills = (s.value.skills || []).length;
    if (t.status === "fulfilled")
      e.tasks = (t.value.tasks || t.value.items || []).length;
    if (m.status === "fulfilled") e.media = (m.value.media || []).length;
    if (c.status === "fulfilled") e.cleanup = c.value;
    this.extra = e;
  },
  methods: {
    go(key) { this.$emit("go", key); },
  },
  template: `
  <section class="hg">
    <div class="hg-hero">
      <div>
        <div class="hg-hero-title">功能导航</div>
        <div class="hg-hero-sub">点任意一格进入对应功能页，各页顶部可返回首页</div>
      </div>
      <div class="hg-hero-pills">
        <span v-if="health" class="hg-pill" :class="serviceOk ? 'ok' : 'bad'">
          <i class="hg-dot"></i>服务{{ serviceOk ? '运行中' : '异常' }}
          <span class="hg-pill-dim">shell {{ health.shell }} · 内核 {{ health.kernel }}</span>
        </span>
        <span v-if="accounts.length" class="hg-pill">
          可用账号 <b>{{ okCount }}/{{ accounts.length }}</b></span>
        <span v-if="badges.quota" class="hg-pill">额度 <b>{{ badges.quota }}</b></span>
        <span v-if="badges.quotaAlert" class="hg-pill warn">{{ badges.quotaAlert }}</span>
      </div>
    </div>
    <div class="hg-grid">
      <button v-for="[key, label, desc, color] in tiles" :key="key" type="button"
              class="hg-tile" :style="{ '--hg-c': color }" @click="go(key)"
              :aria-label="label + '：' + desc">
        <span v-if="badges[key]" class="hg-badge">{{ badges[key] }}</span>
        <span class="hg-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
               stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"
               v-html="icons[key]"></svg>
        </span>
        <span class="hg-name">{{ label }}</span>
        <span class="hg-desc">{{ desc }}</span>
      </button>
    </div>
  </section>`,
};
