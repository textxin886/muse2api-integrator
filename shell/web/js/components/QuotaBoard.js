import { api, fmtTime } from "../api.js";
import { fmtTokens } from "../utils/quota.js";
import { RyTable } from "./common/index.js";

// 额度看板：总额度汇总、每号周用量/重置/额外额度、剩余额度排序、快到期提醒。
// 刷新走后台任务，不阻塞页面；完成后重新拉看板。
export default {
  name: "QuotaBoard",
  components: { RyTable },
  data: () => ({ board: null, loading: false, refreshing: false }),
  mounted() { this.load(); },
  beforeUnmount() { clearTimeout(this._timer); },
  methods: {
    fmtTime, fmtTokens,
    async load() {
      this.loading = true;
      try { this.board = await api.consoleQuota(); }
      catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.loading = false; }
    },
    async refreshAll() {
      if (this.refreshing) return;
      this.refreshing = true;
      try {
        const r = await api.consoleQuotaRefresh();
        const n = (r.started || []).length;
        if (!n) { this.refreshing = false;
          ElementPlus.ElMessage.info("账号池为空，没有可刷新的额度"); return; }
        ElementPlus.ElMessage.info(
          `已在后台刷新 ${n} 个账号额度，可离开页面`);
        this.poll();
      } catch (e) { this.refreshing = false; ElementPlus.ElMessage.error(e.message); }
    },
    async poll() {
      clearTimeout(this._timer);
      try {
        const { jobs } = await api.accountJobs();
        const running = (jobs || []).some(
          j => j.kind === "quota" && j.status === "running");
        if (running) { this._timer = setTimeout(() => this.poll(), 3000); return; }
        this.refreshing = false;
        await this.load();
        ElementPlus.ElMessage.success("额度刷新完成");
      } catch (e) { this.refreshing = false;
        ElementPlus.ElMessage.warning("额度刷新状态读取失败：" + (e.message || e) + "，点「刷新看板」看最新值"); }
    },
  },
  template: `
  <div>
    <div class="stat-grid" v-if="board">
      <div class="wb-card stat"><div class="stat-num">{{ board.usable_accounts }}/{{ board.total_accounts }}</div>
        <div class="stat-label">可用账号</div></div>
      <div class="wb-card stat"><div class="stat-num">{{ fmtTokens(board.total_extra_tokens) }}</div>
        <div class="stat-label">额外额度合计（tokens）</div></div>
      <div class="wb-card stat"><div class="stat-num">{{ board.avg_weekly_left_pct ?? '—' }}<small v-if="board.avg_weekly_left_pct!=null">%</small></div>
        <div class="stat-label">周额度平均剩余</div></div>
      <div class="wb-card stat"><div class="stat-num">{{ (board.alerts || []).length }}</div>
        <div class="stat-label">待处理提醒</div></div>
    </div>

    <div class="wb-card" v-if="board?.alerts?.length">
      <h3>快到期 / 异常提醒</h3>
      <el-alert v-for="(al,i) in board.alerts" :key="i" type="warning" show-icon
        :closable="false" style="margin-bottom:8px"
        :title="(al.label||'')+'：'+al.text" />
    </div>

    <div class="wb-card">
      <h3>额度看板（按剩余额度排序）
        <span class="more">
          <el-button size="small" type="primary" :loading="refreshing"
            @click="refreshAll">后台刷新全部额度</el-button>
          <el-button size="small" :loading="loading" @click="load">刷新看板</el-button>
        </span>
      </h3>
      <ry-table :data="board?.accounts || []" :loading="loading"
        empty-text="账号池为空">
        <el-table-column label="账号" min-width="150">
          <template #default="{row}"><b>{{ row.label }}</b>
            <div class="muted">{{ row.plan }}</div></template>
        </el-table-column>
        <el-table-column label="状态" width="100" align="center">
          <template #default="{row}">
            <el-tag :type="row.enabled===false?'info':(row.ok?'success':(row.ok===false?'danger':'warning'))" size="small">
              {{ row.enabled===false ? '已停用' : (row.ok ? '可用' : (row.ok===false ? '异常' : '未检测')) }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="周额度" min-width="220">
          <template #default="{row}">
            <template v-if="row.weekly_used_pct!=null">
              <el-progress :percentage="Math.max(0,Math.min(100,row.weekly_used_pct))"
                :status="row.weekly_used_pct>85?'exception':(row.weekly_used_pct>60?'warning':'success')" />
              <div class="muted">已用 {{ row.weekly_used_pct }}% · 剩余 {{ row.weekly_left_pct }}%
                · {{ row.weekly_reset }} 重置</div>
            </template>
            <span v-else class="muted">未读到，点后台刷新</span>
          </template>
        </el-table-column>
        <el-table-column label="额外额度" min-width="170">
          <template #default="{row}">
            <b>{{ row.extra_tokens!=null ? fmtTokens(row.extra_tokens) : (row.extra_left || '—') }}</b>
            <div class="muted">{{ row.extra_expires==='never' ? '永不过期'
              : (row.extra_expires ? row.extra_expires+' 到期' : '') }}</div>
          </template>
        </el-table-column>
        <el-table-column label="代理" min-width="160" align="center">
          <template #default="{row}">
            <el-tag size="small" :type="row.proxy_source==='none'?'info':'success'">
              {{ row.proxy_source==='individual'?'单独':(row.proxy_source==='global'?'全局':'无') }}</el-tag>
            <div class="muted" v-if="row.proxy_masked">{{ row.proxy_masked }}</div>
          </template>
        </el-table-column>
        <el-table-column label="读于" width="170">
          <template #default="{row}">{{ row.quota_checked_at ? fmtTime(row.quota_checked_at) : '—' }}</template>
        </el-table-column>
      </ry-table>
    </div>
  </div>`,
};
