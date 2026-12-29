import { api, fmtTime } from "../api.js";

export default {
  name: "CleanupPanel",
  data: () => ({ status: null, list: null, loading: false, running: false, loadErr: false }),
  async mounted() { await this.load(); },
  methods: {
    fmtTime,
    async load() {
      try { this.status = await api.cleanupStatus(); this.loadErr = false; }
      catch (e) { this.loadErr = true;
        ElementPlus.ElMessage.error("清理状态读取失败：" + e.message); }
    },
    async showList() {
      this.loading = true;
      try { this.list = await api.cleanupList(); }
      catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.loading = false; }
    },
    async run() {
      try {
        await ElementPlus.ElMessageBox.confirm(
          "立即执行清理？会删除超过 7 天未用的旁聊，不可恢复", "确认清理");
      } catch { return; }
      this.running = true;
      try {
        const r = await api.cleanupRun();
        ElementPlus.ElMessage.success(r.skipped ? ("已跳过：" + r.reason) : "清理完成");
        this.list = null;  // 清理前的清单已过期，别留着误导
        await this.load();
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.running = false; }
    },
  },
  template: `
  <div class="wb-card">
    <h3><img class="wb-icon" src="assets/icons/cleanup.png" alt=""> 旁聊清理任务 <span class="more">每天一次 · 删 7 天未用旁聊</span></h3>
    <template v-if="status">
      <div class="kv"><span class="muted">状态</span>
        <span><span class="dot" :class="status.running?'warn':'ok'"></span>
        {{ status.running ? '执行中…' : (status.enabled ? '已启用' : '已关闭') }}</span></div>
      <div class="kv"><span class="muted">上次执行</span><span>{{ fmtTime(status.last_run) }}
        <span class="muted" v-if="status.last_trigger">({{ status.last_trigger }})</span></span></div>
      <div class="kv"><span class="muted">下次到期</span><span>{{ fmtTime(status.next_due) }}</span></div>
      <div class="kv"><span class="muted">规则</span><span style="text-align:right">{{ status.rule }}</span></div>
    </template>
    <div v-else class="muted">{{ loadErr ? '状态读取失败，点「看清单」或刷新页面重试' : '状态读取中…' }}</div>
    <div class="row" style="margin-top:12px">
      <el-button size="small" :loading="loading" @click="showList">看清单</el-button>
      <el-button size="small" type="primary" :loading="running" @click="run">立即清理</el-button>
    </div>
    <div v-if="list" style="margin-top:12px">
      <div v-if="!(list.results || []).length" class="muted">暂无可清理清单（没有启用账号？）</div>
      <div v-for="(r,i) in (list.results || [])" :key="r.label || i" class="kv">
        <span>{{ r.label || '账号' }}</span>
        <span v-if="r.ok" class="muted">共 {{ r.total }} · 旁聊 {{ r.thread_count }} ·
          <b style="color:var(--wb-amber)">可删 {{ r.deletable_count }}</b> · 保留 {{ r.recent_thread_count }}</span>
        <span v-else style="color:var(--wb-red)">{{ r.error }}</span>
      </div>
    </div>
  </div>`,
};
