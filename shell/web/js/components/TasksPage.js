import { api, fmtTime } from "../api.js";
export default {
  name: "TasksPage",
  data: () => ({ tasks: [], loading: false }),
  mounted() { this.load(); },
  methods: {
    fmtTime,
    async load() {
      this.loading = true;
      try { this.tasks = (await api.tasks()).tasks || []; }
      catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.loading = false; }
    },
    async del(t) {
      await ElementPlus.ElMessageBox.confirm(`删除任务 ${t.id}？`, "确认");
      await api.deleteTask(t.id); this.load();
    },
    async clear() {
      await ElementPlus.ElMessageBox.confirm("清空全部任务记录？", "确认");
      const r = await api.clearTasks(0);
      ElementPlus.ElMessage.success(`已清 ${r.removed ?? ""} 条`); this.load();
    },
    tag(s) { return { done: "success", completed: "success", success: "success",
      failed: "danger", error: "danger", running: "warning", processing: "warning" }[s] || "info"; },
  },
  template: `
  <div class="wb-card">
    <h3><img class="wb-icon" src="assets/icons/tasks.png" alt=""> 任务记录
      <span class="more">
        <el-button size="small" @click="load" :loading="loading">刷新</el-button>
        <el-button size="small" type="danger" plain @click="clear">清空</el-button>
      </span>
    </h3>
    <el-table :data="tasks" v-loading="loading" empty-text="暂无任务">
      <el-table-column label="任务" min-width="200">
        <template #default="{row}"><div><b>{{ row.kind || row.type || '任务' }}</b></div>
        <div class="muted">{{ row.id }}</div></template>
      </el-table-column>
      <el-table-column label="提示词" min-width="240" show-overflow-tooltip>
        <template #default="{row}">{{ row.prompt || row.message || '—' }}</template>
      </el-table-column>
      <el-table-column label="状态" width="120">
        <template #default="{row}"><el-tag :type="tag(row.status)" size="small">{{ row.status || '—' }}</el-tag>
        <div class="muted" v-if="row.progress!=null">{{ row.progress }}%</div></template>
      </el-table-column>
      <el-table-column label="账号" width="130">
        <template #default="{row}">{{ row.account_label || row.account_id || '—' }}</template>
      </el-table-column>
      <el-table-column label="时间" width="170">
        <template #default="{row}">{{ fmtTime(row.created_at || row.ts) }}</template>
      </el-table-column>
      <el-table-column label="结果/错误" min-width="180" show-overflow-tooltip>
        <template #default="{row}">{{ row.error || row.result_url || row.url || '—' }}</template>
      </el-table-column>
      <el-table-column label="操作" width="80" fixed="right">
        <template #default="{row}"><el-button size="small" type="danger" plain @click="del(row)">删除</el-button></template>
      </el-table-column>
    </el-table>
  </div>`,
};
