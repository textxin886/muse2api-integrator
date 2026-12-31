import { api } from "../api.js";
// 账号池调度可视化（对齐 MuseFlow live-queue 形态）：账号状态/冷却 + 任务队列实时刷新。
export default {
  name: "ScheduleBoard",
  props: { accounts: { type: Array, default: () => [] } },
  data: () => ({ jobs: [], tasks: [], timer: null }),
  async mounted() {
    await this.load();
    this.timer = setInterval(this.load, 5000);
  },
  unmounted() { if (this.timer) clearInterval(this.timer); },
  methods: {
    async load() {
      try { this.jobs = (await api.accountJobs()).jobs || []; } catch { /* 静默 */ }
      try { this.tasks = (await api.consoleTasks()).tasks || []; } catch { /* 静默 */ }
    },
    stateOf(a) {
      if (a.enabled === false) return ["已停用", "info"];
      if (a.cooldown_until && a.cooldown_until * 1000 > Date.now()) return ["冷却中", "warning"];
      if (a.ok) return ["可用", "success"];
      return ["异常", "danger"];
    },
  },
  template: `
  <div class="wb-card">
    <h3>调度队列 <span class="muted">一号一任务 · 额度冷却自动换号 · 5 秒刷新</span></h3>
    <div v-if="!accounts.length" class="muted">账号池为空，上号后这里显示每个账号的调度状态。</div>
    <div v-else style="display:flex;gap:10px;flex-wrap:wrap">
      <div v-for="a in accounts" :key="a.id" style="border:1px solid #333;border-radius:10px;padding:10px 14px;min-width:160px">
        <div>{{ a.label || a.id }}</div>
        <el-tag :type="stateOf(a)[1]" size="small" style="margin-top:6px">{{ stateOf(a)[0] }}</el-tag>
      </div>
    </div>
    <h4 style="margin-top:16px">任务队列</h4>
    <div v-if="!tasks.length && !jobs.length" class="muted">暂无排队/运行任务</div>
    <div v-for="t in tasks.slice(0,10)" :key="t.id" class="muted">
      {{ t.kind || t.type || "任务" }} · {{ t.status }} · {{ t.id }}
    </div>
    <div v-for="j in jobs.slice(0,10)" :key="j.id" class="muted">
      {{ j.kind || "job" }} · {{ j.status }} · {{ j.account_id || "" }}
    </div>
  </div>`,
};
