import { api, fmtTime, fmtLeft } from "../api.js";

// 首页大屏总览：深色科技风，只做总览，不堆功能模块。
function countUp(el, to, dur = 1100) {
  if (!el) return;
  const from = parseFloat(el.dataset.v || "0") || 0;
  const t0 = performance.now();
  const step = (t) => {
    const p = Math.min(1, (t - t0) / dur);
    const v = from + (to - from) * (1 - Math.pow(1 - p, 3));
    el.textContent = Math.round(v).toLocaleString("zh-CN");
    if (p < 1) requestAnimationFrame(step);
    else el.dataset.v = String(to);
  };
  requestAnimationFrame(step);
}

export default {
  name: "BigScreen",
  data: () => ({
    now: new Date(), health: null, accounts: [], tasks: [], media: [],
    cleanup: null, err: "", timer: null, charts: [],
  }),
  computed: {
    okCount() { return this.accounts.filter(a => a.ok && a.enabled !== false).length; },
    badCount() { return this.accounts.filter(a => a.ok === false).length; },
    offCount() { return this.accounts.filter(a => a.enabled === false).length; },
    shellOk() { return this.health?.shell === "ok"; },
    upOk() { return this.health?.upstream?.status === "ok"; },
    avgWeekly() {
      const v = this.accounts.map(a => a.quota?.weekly_used_pct)
        .filter(x => typeof x === "number");
      return v.length ? Math.round(v.reduce((s, x) => s + x, 0) / v.length) : null;
    },
    extraList() {
      return this.accounts.map(a => a.quota?.extra_left).filter(Boolean);
    },
    video24h() {
      return this.accounts.reduce((s, a) => s + (a.video_24h_count || 0), 0);
    },
    imgCount() { return this.media.filter(m => m.kind !== "video").length; },
    vidCount() { return this.media.filter(m => m.kind === "video").length; },
    mediaBytes() { return this.media.reduce((s, m) => s + (m.bytes || 0), 0); },
    taskDone() {
      return this.tasks.filter(t => /done|success|complete|ok/i.test(t.status || "")).length;
    },
    taskFail() {
      return this.tasks.filter(t => /fail|error/i.test(t.status || "")).length;
    },
    clock() {
      return this.now.toLocaleTimeString("zh-CN", { hour12: false });
    },
    dateStr() {
      return this.now.toLocaleDateString("zh-CN",
        { year: "numeric", month: "long", day: "numeric", weekday: "long" });
    },
  },
  async mounted() {
    await this.load();
    this.timer = setInterval(() => { this.now = new Date(); }, 1000);
    this.refreshTimer = setInterval(() => this.load(true), 60000);
    window.addEventListener("resize", this.resize);
  },
  beforeUnmount() {
    clearInterval(this.timer); clearInterval(this.refreshTimer);
    window.removeEventListener("resize", this.resize);
    this.charts.forEach(c => c.dispose && c.dispose());
  },
  methods: {
    fmtTime, fmtLeft,
    resize() { this.charts.forEach(c => c.resize && c.resize()); },
    async load(silent) {
      try {
        const [h, a, t, m, c] = await Promise.allSettled([
          api.health(), api.accounts(), api.tasks(), api.media(),
          api.cleanupStatus()]);
        if (h.status === "fulfilled") this.health = h.value;
        if (a.status === "fulfilled") this.accounts = a.value.accounts || [];
        if (t.status === "fulfilled") this.tasks = t.value.tasks || t.value.items || [];
        if (m.status === "fulfilled") this.media = m.value.media || [];
        if (c.status === "fulfilled") this.cleanup = c.value;
        this.err = "";
      } catch (e) { if (!silent) this.err = e.message; }
      this.$nextTick(() => { this.animateNums(); this.drawCharts(); });
    },
    animateNums() {
      this.$el.querySelectorAll("[data-count]").forEach(el =>
        countUp(el, parseFloat(el.dataset.count) || 0));
    },
    drawCharts() {
      if (!window.echarts) return;
      const mk = (ref, opt) => {
        const el = this.$refs[ref];
        if (!el) return;
        let ch = this.charts.find(c => c.getDom && c.getDom() === el);
        if (!ch) { ch = window.echarts.init(el); this.charts.push(ch); }
        ch.setOption(opt, true);
      };
      const pct = this.avgWeekly ?? 0;
      mk("gauge", {
        series: [{
          type: "gauge", startAngle: 210, endAngle: -30, min: 0, max: 100,
          progress: { show: true, width: 16,
            itemStyle: { color: pct > 80 ? "#ff5c7a" : pct > 50 ? "#ffb84d" : "#22d3ee" } },
          axisLine: { lineStyle: { width: 16, color: [[1, "rgba(56,189,248,.15)"]] } },
          axisTick: { show: false }, splitLine: { show: false },
          axisLabel: { show: false }, pointer: { show: false },
          anchor: { show: false },
          detail: { valueAnimation: true, offsetCenter: [0, "5%"],
            formatter: "{value}%", color: "#e0f2fe", fontSize: 34, fontWeight: 800 },
          title: { offsetCenter: [0, "42%"], color: "#7dd3fc", fontSize: 12 },
          data: [{ value: pct, name: "周额度平均已用" }],
        }],
      });
      mk("pie", {
        tooltip: { trigger: "item" },
        legend: { bottom: 0, textStyle: { color: "#bae6fd" } },
        series: [{
          type: "pie", radius: ["45%", "72%"], center: ["50%", "44%"],
          itemStyle: { borderColor: "#071426", borderWidth: 3 },
          label: { color: "#e0f2fe", formatter: "{b} {c}" },
          data: [
            { value: this.okCount, name: "可用", itemStyle: { color: "#34d399" } },
            { value: this.badCount, name: "异常", itemStyle: { color: "#fb7185" } },
            { value: this.offCount, name: "停用", itemStyle: { color: "#64748b" } },
          ].filter(d => d.value > 0),
        }],
      });
      mk("bar", {
        grid: { left: 8, right: 16, top: 26, bottom: 4, containLabel: true },
        xAxis: { type: "value", max: 100,
          axisLabel: { color: "#7dd3fc", formatter: "{value}%" },
          splitLine: { lineStyle: { color: "rgba(56,189,248,.12)" } } },
        yAxis: { type: "category", inverse: true,
          data: this.accounts.map(a => a.label || a.id),
          axisLabel: { color: "#e0f2fe" },
          axisLine: { lineStyle: { color: "rgba(56,189,248,.3)" } } },
        series: [{
          type: "bar", barWidth: 16,
          data: this.accounts.map(a => a.quota?.weekly_used_pct ?? 0),
          itemStyle: { borderRadius: [0, 8, 8, 0],
            color: new window.echarts.graphic.LinearGradient(0, 0, 1, 0, [
              { offset: 0, color: "#0ea5e9" }, { offset: 1, color: "#a78bfa" }]) },
          label: { show: true, position: "right", color: "#bae6fd",
            formatter: "{c}%" },
          showBackground: true,
          backgroundStyle: { color: "rgba(56,189,248,.10)", borderRadius: 8 },
        }],
      });
    },
    mb(b) {
      return b > 1048576 ? (b / 1048576).toFixed(1) + " MB"
        : Math.round(b / 1024) + " KB";
    },
  },
  template: `
  <div class="bs">
    <div class="bs-head">
      <div>
        <div class="bs-title">MUSE2API 数据大屏</div>
        <div class="bs-sub">账号池 · 额度 · 任务 · 媒体 · 清理任务总览</div>
      </div>
      <div class="bs-clock">
        <div class="bs-time">{{ clock }}</div>
        <div class="bs-date">{{ dateStr }}</div>
      </div>
    </div>
    <div v-if="err" class="bs-err">数据加载失败：{{ err }}</div>

    <div class="bs-kpis">
      <div class="bs-kpi">
        <div class="bs-kpi-num" :data-count="okCount">0</div>
        <div class="bs-kpi-label">可用账号 / 共 {{ accounts.length }}</div>
        <div class="bs-kpi-foot"><span class="bs-dot" :class="shellOk&&upOk?'ok':'bad'"></span>
          服务{{ shellOk&&upOk?'运行中':'异常' }} · shell {{ health?.shell||'…' }} · 上游 {{ health?.upstream?.status||'…' }}</div>
      </div>
      <div class="bs-kpi">
        <div class="bs-kpi-num"><span :data-count="avgWeekly ?? 0">0</span><small>%</small></div>
        <div class="bs-kpi-label">周额度平均已用</div>
        <div class="bs-kpi-foot">额外额度 {{ extraList.join(' / ') || '—' }}</div>
      </div>
      <div class="bs-kpi">
        <div class="bs-kpi-num" :data-count="tasks.length">0</div>
        <div class="bs-kpi-label">任务记录</div>
        <div class="bs-kpi-foot">成功 {{ taskDone }} · 失败 {{ taskFail }}</div>
      </div>
      <div class="bs-kpi">
        <div class="bs-kpi-num" :data-count="media.length">0</div>
        <div class="bs-kpi-label">媒体文件 · {{ mb(mediaBytes) }}</div>
        <div class="bs-kpi-foot">图片 {{ imgCount }} · 视频 {{ vidCount }} · 24h 视频 {{ video24h }} 条</div>
      </div>
    </div>

    <div class="bs-grid">
      <section class="bs-panel">
        <h3>额度仪表</h3>
        <div ref="gauge" class="bs-chart"></div>
      </section>
      <section class="bs-panel">
        <h3>账号状态分布</h3>
        <div ref="pie" class="bs-chart"></div>
      </section>
      <section class="bs-panel bs-wide">
        <h3>各账号周额度已用</h3>
        <div ref="bar" class="bs-chart"></div>
      </section>
      <section class="bs-panel">
        <h3>账号一览</h3>
        <div v-for="a in accounts" :key="a.id" class="bs-row">
          <span><span class="bs-dot" :class="a.ok?'ok':(a.ok===false?'bad':'warn')"></span>{{ a.label || a.id }}</span>
          <span class="bs-dim">周已用 {{ a.quota?.weekly_used_pct ?? '—' }}% · 租约 {{ fmtLeft(a.vml_expires_at || a.expires_at) }}</span>
        </div>
        <div v-if="!accounts.length" class="bs-dim">暂无账号，去账号池或用登录器上号</div>
      </section>
      <section class="bs-panel">
        <h3>清理任务</h3>
        <template v-if="cleanup">
          <div class="bs-row"><span>状态</span>
            <span><span class="bs-dot" :class="cleanup.running?'warn':'ok'"></span>
            {{ cleanup.running ? '执行中' : (cleanup.enabled ? '已启用' : '已关闭') }}</span></div>
          <div class="bs-row"><span>上次执行</span><span class="bs-dim">{{ fmtTime(cleanup.last_run) }}</span></div>
          <div class="bs-row"><span>下次到期</span><span class="bs-dim">{{ fmtTime(cleanup.next_due) }}</span></div>
          <div class="bs-row"><span>规则</span><span class="bs-dim">{{ cleanup.rule }}</span></div>
        </template>
        <div v-else class="bs-dim">读取中…</div>
      </section>
      <section class="bs-panel">
        <h3>服务健康</h3>
        <div class="bs-row"><span>Shell</span>
          <span><span class="bs-dot" :class="shellOk?'ok':'bad'"></span>{{ health?.shell || '…' }}</span></div>
        <div class="bs-row"><span>上游内核</span>
          <span><span class="bs-dot" :class="upOk?'ok':'bad'"></span>{{ health?.upstream?.status || '…' }}</span></div>
        <div class="bs-row"><span>对话模型</span><span class="bs-dim">muse-spark</span></div>
        <div class="bs-row"><span>生图 / 视频</span><span class="bs-dim">muse-image / muse-video-2.0</span></div>
      </section>
    </div>
  </div>`,
};
