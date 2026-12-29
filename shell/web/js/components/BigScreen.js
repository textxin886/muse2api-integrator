import { api, fmtTime, fmtLeft, fmtClock, fmtDate } from "../api.js";
import { totalQuotaText, totalExtra, fmtTokens } from "../utils/quota.js";

// 首页大屏总览：暗色风，只做总览，不堆功能模块。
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

// ECharts/Three 体积大且只有大屏用：首页首屏不加载，挂载后懒加载
const _lazy = {};
function loadScript(src) {
  if (!_lazy[src]) _lazy[src] = new Promise((res, rej) => {
    const el = document.createElement("script");
    el.src = src; el.onload = res; el.onerror = rej;
    document.head.appendChild(el);
  });
  return _lazy[src];
}
async function loadChartsLib() {
  if (!window.echarts)
    await loadScript("https://unpkg.com/echarts@5/dist/echarts.min.js");
  if (!window.THREE)
    await loadScript("https://unpkg.com/three@0.160.0/build/three.min.js");
}

const isVideo = (m) => m.kind === "video" ||
  (!m.kind && /\.(mp4|webm|mov|m4v)$/i.test(m.name || m.url || ""));

export default {
  name: "BigScreen",
  props: { summary: { type: Object, default: null } },
  data: () => ({
    now: new Date(), health: null, accounts: [], tasks: [], media: [],
    cleanup: null, err: "", chartErr: false, timer: null, charts: [],
  }),
  computed: {
    okCount() { return this.accounts.filter(a => a.ok && a.enabled !== false).length; },
    badCount() { return this.accounts.filter(a => a.ok === false && a.enabled !== false).length; },
    offCount() { return this.accounts.filter(a => a.enabled === false).length; },
    shellOk() { return this.health?.shell === "ok"; },
    upOk() { return this.health?.kernel === "protocol"; },
    avgWeekly() {
      const v = this.accounts.map(a => a.quota?.weekly_used_pct)
        .filter(x => typeof x === "number");
      return v.length ? Math.round(v.reduce((s, x) => s + x, 0) / v.length) : null;
    },
    extraList() {
      return this.accounts.map(a => a.quota?.extra_left).filter(Boolean);
    },
    extraTotal() { const t = totalExtra(this.accounts);
      return t == null ? "—" : fmtTokens(t); },
    weeklyLeftAvg() { return this.avgWeekly == null ? null
      : Math.max(0, 100 - this.avgWeekly); },
    video24h() {
      return this.accounts.reduce((s, a) => s + (a.video_24h_count || 0), 0);
    },
    imgCount() { return this.media.filter(m => !isVideo(m)).length; },
    vidCount() { return this.media.filter(m => isVideo(m)).length; },
    mediaBytes() { return this.media.reduce((s, m) => s + (m.bytes ?? m.size ?? 0), 0); },
    taskDone() {
      return this.tasks.filter(t => /done|success|complete|ok/i.test(t.status || "")).length;
    },
    taskFail() {
      return this.tasks.filter(t => /fail|error/i.test(t.status || "")).length;
    },
    clock() { return fmtClock(this.now); },
    dateStr() { return fmtDate(this.now); },
  },
  watch: { summary(s) { if (s) { this.applySummary(s); this.redraw(); } } },
  async mounted() {
    await this.load();
    this.timer = setInterval(() => { this.now = new Date(); }, 1000);
    this.refreshTimer = setInterval(() => this.load(true), 60000);
    window.addEventListener("resize", this.resize);
  },
  beforeUnmount() {
    this._dead = true;
    clearInterval(this.timer); clearInterval(this.refreshTimer);
    window.removeEventListener("resize", this.resize);
    if (this.threeResize) removeEventListener("resize", this.threeResize);
    this.charts.forEach(c => c.dispose && c.dispose());
    if (this.raf) cancelAnimationFrame(this.raf);
    this.renderer?.dispose?.();
  },
  methods: {
    fmtTime, fmtLeft, totalQuotaText,
    resize() { this.charts.forEach(c => c.resize && c.resize()); },
    applySummary(sum) {
      this.health = sum.health; this.accounts = sum.accounts || [];
      this.tasks = sum.tasks || []; this.media = sum.media || [];
      this.cleanup = sum.cleanup;
    },
    async load(silent) {
      try {
        const sum = (!silent && this.summary) || await api.homeSummary();
        this.applySummary(sum);
        this.err = "";
      } catch (e) { if (!silent) this.err = e.message; }
      this.redraw();
    },
    redraw() {
      this.$nextTick(async () => {
        if (this._dead) return;
        this.animateNums();
        try { await loadChartsLib(); this.chartErr = false; }
        catch { this.chartErr = true; return; }  // 图表库拉不到要明说，别留空白面板
        if (this._dead) return;
        this.drawCharts(); this.initThree();
      });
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
            itemStyle: { color: pct > 80 ? "#f56c6c" : pct > 50 ? "#e6a23c" : "#f5a623" } },
          axisLine: { lineStyle: { width: 16, color: [[1, "rgba(245,166,35,.15)"]] } },
          axisTick: { show: false }, splitLine: { show: false },
          axisLabel: { show: false }, pointer: { show: false },
          anchor: { show: false },
          detail: { valueAnimation: true, offsetCenter: [0, "5%"],
            formatter: "{value}%", color: "#eceef2", fontSize: 34, fontWeight: 800 },
          title: { offsetCenter: [0, "42%"], color: "#909399", fontSize: 12 },
          data: [{ value: pct, name: "周额度平均已用" }],
        }],
      });
      mk("pie", {
        tooltip: { trigger: "item" },
        legend: { bottom: 0, textStyle: { color: "#b6bac4" } },
        series: [{
          type: "pie", radius: ["45%", "72%"], center: ["50%", "44%"],
          itemStyle: { borderColor: "#23242a", borderWidth: 3 },
          label: { color: "#eceef2", formatter: "{b} {c}" },
          data: [
            { value: this.okCount, name: "可用", itemStyle: { color: "#67c23a" } },
            { value: this.badCount, name: "异常", itemStyle: { color: "#f56c6c" } },
            { value: this.offCount, name: "停用", itemStyle: { color: "#555866" } },
          ].filter(d => d.value > 0),
        }],
      });
      mk("bar", {
        grid: { left: 8, right: 16, top: 26, bottom: 4, containLabel: true },
        xAxis: { type: "value", max: 100,
          axisLabel: { color: "#909399", formatter: "{value}%" },
          splitLine: { lineStyle: { color: "rgba(245,166,35,.12)" } } },
        yAxis: { type: "category", inverse: true,
          data: this.accounts.map(a => a.label || a.id),
          axisLabel: { color: "#eceef2" },
          axisLine: { lineStyle: { color: "rgba(245,166,35,.35)" } } },
        series: [{
          type: "bar", barWidth: 16,
          data: this.accounts.map(a => a.quota?.weekly_used_pct ?? 0),
          itemStyle: { borderRadius: [0, 8, 8, 0],
            color: new window.echarts.graphic.LinearGradient(0, 0, 1, 0, [
              { offset: 0, color: "#f5a623" }, { offset: 1, color: "#9b5bff" }]) },
          label: { show: true, position: "right", color: "#b6bac4",
            formatter: "{c}%" },
          showBackground: true,
          backgroundStyle: { color: "rgba(245,166,35,.08)", borderRadius: 8 },
        }],
      });

      // 近24h真实趋势：任务创建 + 媒体产出按小时
      const hours = [...Array(24)].map((_, i) => {
        const d = new Date(Date.now() - (23 - i) * 3600e3);
        return { label: d.getHours() + ":00", t0: Math.floor(d.setMinutes(0,0,0) / 1000) };
      });
      const inH = (ts, h) => ts >= h.t0 && ts < h.t0 + 3600;
      mk("trend", {
        tooltip: { trigger: "axis" },
        legend: { textStyle: { color: "#b6bac4" }, top: 0 },
        grid: { left: 8, right: 14, top: 34, bottom: 4, containLabel: true },
        xAxis: { type: "category", data: hours.map(h => h.label),
          axisLabel: { color: "#909399", interval: 3 },
          axisLine: { lineStyle: { color: "rgba(245,166,35,.35)" } } },
        yAxis: { type: "value", minInterval: 1,
          axisLabel: { color: "#909399" },
          splitLine: { lineStyle: { color: "rgba(245,166,35,.12)" } } },
        series: [
          { name: "任务", type: "line", smooth: true, symbolSize: 6,
            data: hours.map(h => this.tasks.filter(t => inH(t.created_at, h)).length),
            lineStyle: { color: "#f5a623", width: 2.5 }, itemStyle: { color: "#f5a623" },
            areaStyle: { color: "rgba(245,166,35,.15)" } },
          { name: "媒体产出", type: "line", smooth: true, symbolSize: 6,
            data: hours.map(h => this.media.filter(m => inH(m.mtime, h)).length),
            lineStyle: { color: "#9b5bff", width: 2.5 }, itemStyle: { color: "#9b5bff" },
            areaStyle: { color: "rgba(155,91,255,.13)" } },
        ],
      });
      // 额度水位（剩余）：用核心 gauge，liquidFill 需额外扩展未加载会空白
      mk("liquid", {
        series: [{ type: "gauge", startAngle: 210, endAngle: -30, min: 0, max: 100,
          progress: { show: true, width: 16, itemStyle: { color: "#f5a623" } },
          axisLine: { lineStyle: { width: 16, color: [[1, "rgba(245,166,35,.15)"]] } },
          axisTick: { show: false }, splitLine: { show: false },
          axisLabel: { show: false }, pointer: { show: false },
          anchor: { show: false },
          detail: { valueAnimation: true, offsetCenter: [0, "5%"],
            formatter: "{value}%", color: "#eceef2", fontSize: 34, fontWeight: 800 },
          title: { offsetCenter: [0, "42%"], color: "#909399", fontSize: 12 },
          data: [{ value: Math.max(0, 100 - pct), name: "周额度平均剩余" }],
        }],
      });
      // 媒体构成（真实字节）
      mk("mediaPie", {
        tooltip: { trigger: "item", formatter: p =>
          p.name + " " + p.value + " 个 · " + p.percent + "%" },
        legend: { bottom: 0, textStyle: { color: "#b6bac4" } },
        series: [{ type: "pie", radius: ["42%", "70%"], center: ["50%", "44%"],
          roseType: "radius",
          itemStyle: { borderColor: "#23242a", borderWidth: 3, borderRadius: 6 },
          label: { color: "#eceef2", formatter: "{b} {c}" },
          data: [
            { value: this.imgCount, name: "图片", itemStyle: { color: "#f5a623" } },
            { value: this.vidCount, name: "视频", itemStyle: { color: "#9b5bff" } },
          ].filter(d => d.value > 0),
        }],
      });
      // 任务状态真实分布
      const st = {};
      this.tasks.forEach(t => st[t.status || "unknown"] = (st[t.status || "unknown"] || 0) + 1);
      mk("taskBar", {
        grid: { left: 8, right: 16, top: 20, bottom: 4, containLabel: true },
        xAxis: { type: "category", data: Object.keys(st),
          axisLabel: { color: "#b6bac4" },
          axisLine: { lineStyle: { color: "rgba(245,166,35,.35)" } } },
        yAxis: { type: "value", minInterval: 1, axisLabel: { color: "#909399" },
          splitLine: { lineStyle: { color: "rgba(245,166,35,.12)" } } },
        series: [{ type: "bar", barWidth: 34,
          data: Object.values(st),
          itemStyle: { borderRadius: [7, 7, 0, 0],
            color: new window.echarts.graphic.LinearGradient(0, 1, 0, 0, [
              { offset: 0, color: "#79bbff" }, { offset: 1, color: "#f5a623" }]) },
          label: { show: true, position: "top", color: "#b6bac4" } }],
      });
    },

    initThree() {
      const el = this.$refs.three;
      if (!el || !window.THREE || this.renderer) return;
      const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: false });
      renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
      el.appendChild(renderer.domElement);
      const scene = new THREE.Scene();
      const cam = new THREE.PerspectiveCamera(55, 2, .1, 100); cam.position.z = 9;
      // 粒子星空
      const N = innerWidth < 768 ? 350 : 700, pos = new Float32Array(N * 3);
      for (let i = 0; i < N * 3; i++) pos[i] = (Math.random() - .5) * 26;
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      const stars = new THREE.Points(g, new THREE.PointsMaterial(
        { color: 0x409eff, size: .045, transparent: true, opacity: .45 }));
      scene.add(stars);
      // 地球线框
      const globe = new THREE.Mesh(new THREE.SphereGeometry(2.6, 28, 20),
        new THREE.MeshBasicMaterial({ color: 0x79bbff, wireframe: true,
          transparent: true, opacity: .22 }));
      globe.position.set(4.6, 1.1, -1); scene.add(globe);
      const ring = new THREE.Mesh(new THREE.TorusGeometry(3.4, .012, 8, 90),
        new THREE.MeshBasicMaterial({ color: 0x9b5bff, transparent: true, opacity: .35 }));
      ring.position.copy(globe.position); ring.rotation.x = 1.25; scene.add(ring);
      this.renderer = renderer;
      const size = () => { const w = el.clientWidth, h = el.clientHeight;
        renderer.setSize(w, h); cam.aspect = w / h; cam.updateProjectionMatrix(); };
      size(); this.threeResize = size; addEventListener("resize", size);
      const tick = () => { this.raf = requestAnimationFrame(tick);
        if (document.hidden) return;
        stars.rotation.y += .00045; globe.rotation.y += .0022;
        ring.rotation.z += .0016; renderer.render(scene, cam); };
      tick();
    },
    mb(b) {
      return b > 1048576 ? (b / 1048576).toFixed(1) + " MB"
        : Math.round(b / 1024) + " KB";
    },
  },
  template: `
  <div class="bs"><div ref="three" class="bs-three"></div>
    <div class="bs-head">
      <div>
        <div class="bs-title">Muse 数据大屏</div>
        <div class="bs-sub">账号池 · 额度 · 任务 · 媒体 · 清理任务总览</div>
      </div>
      <div class="bs-clock">
        <div class="bs-time">{{ clock }}</div>
        <div class="bs-date">{{ dateStr }}</div>
      </div>
    </div>
    <div v-if="err" class="bs-err">数据加载失败：{{ err }}</div>
    <div v-else-if="chartErr" class="bs-err">图表库加载失败（CDN 不通），数字仍为真实数据，图表暂不可用</div>

    <div class="bs-kpis">
      <div class="bs-kpi">
        <div class="bs-kpi-num" :data-count="okCount">0</div>
        <div class="bs-kpi-label">可用账号 / 共 {{ accounts.length }}</div>
        <div class="bs-kpi-foot"><span class="bs-dot" :class="shellOk&&upOk?'ok':'bad'"></span>
          服务{{ shellOk&&upOk?'运行中':'异常' }} · shell {{ health?.shell||'…' }} · 内核 {{ health?.kernel||'…' }}</div>
      </div>
      <div class="bs-kpi">
        <div class="bs-kpi-num"><span :data-count="avgWeekly ?? 0">0</span><small>%</small></div>
        <div class="bs-kpi-label">周额度平均已用 · 剩余 {{ weeklyLeftAvg ?? '—' }}%</div>
        <div class="bs-kpi-foot">总额度：额外额度合计 <b>{{ extraTotal }}</b>
          <span v-if="extraList.length">（{{ extraList.join(' / ') }}）</span></div>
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
        <h3>近 24 小时任务 / 媒体产出（真实数据）</h3>
        <div ref="trend" class="bs-chart"></div>
      </section>
      <section class="bs-panel">
        <h3>额度水位</h3>
        <div ref="liquid" class="bs-chart"></div>
      </section>
      <section class="bs-panel">
        <h3>媒体构成</h3>
        <div ref="mediaPie" class="bs-chart"></div>
      </section>
      <section class="bs-panel">
        <h3>任务状态分布</h3>
        <div ref="taskBar" class="bs-chart"></div>
      </section>
      <section class="bs-panel bs-wide">
        <h3>各账号周额度已用 · 额外额度合计 {{ extraTotal }}</h3>
        <div ref="bar" class="bs-chart"></div>
      </section>
      <section class="bs-panel">
        <h3>账号一览</h3>
        <div v-for="a in accounts" :key="a.id" class="bs-row">
          <span><span class="bs-dot" :class="a.ok?'ok':(a.ok===false?'bad':'warn')"></span>{{ a.label || a.id }}</span>
          <span class="bs-dim">总额度 {{ totalQuotaText(a) }} · 租约 {{ fmtLeft(a.vml_expires_at || a.expires_at) }}</span>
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
          <span><span class="bs-dot" :class="upOk?'ok':'bad'"></span>{{ health?.kernel || '…' }}</span></div>
        <div class="bs-row"><span>对话模型</span><span class="bs-dim">muse-spark</span></div>
        <div class="bs-row"><span>生图 / 视频</span><span class="bs-dim">muse-image / muse-video-2.0</span></div>
      </section>
    </div>
  </div>`,
};
