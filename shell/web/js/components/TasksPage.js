import { RySearch, RyToolbar, RyTable, RyPagination } from "./common/index.js";
import { api, fmtTime } from "../api.js";
export default {
  name: "TasksPage",
  components:{ RySearch, RyToolbar, RyTable, RyPagination },
  data: () => ({ tasks: [], loading: false, sel: [], page: 1, pageSize: 10, query:{kw:"",status:""} }),
  computed:{filtered(){return this.tasks.filter(t=>(!this.query.kw||JSON.stringify(t).toLowerCase().includes(this.query.kw.toLowerCase()))&&(!this.query.status||t.status===this.query.status))},paged(){const s=(this.page-1)*this.pageSize;return this.filtered.slice(s,s+this.pageSize)}},
  watch:{query:{deep:true,handler(){this.page=1}}},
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
      try {
        await ElementPlus.ElMessageBox.confirm(`删除任务 ${t.id}？`, "确认");
      } catch { return; }
      try {
        await api.deleteTask(t.id);
        await this.load();
        // 后端若没真删，刷新后还在：明说，别让按钮像没反应
        if (this.tasks.some(x => x.id === t.id))
          ElementPlus.ElMessage.warning("后端未删除该任务记录（接口返回成功但记录还在）");
        else ElementPlus.ElMessage.success("已删除");
      } catch (e) { ElementPlus.ElMessage.error(e.message || "删除失败"); }
    },
    async clear() {
      try {
        await ElementPlus.ElMessageBox.confirm("清空全部任务记录？（运行中的保留）", "确认");
      } catch { return; }
      try {
        const r = await api.clearTasks(0);
        await this.load();
        const left = this.tasks.filter(x => x.status !== "running").length;
        if (left) ElementPlus.ElMessage.warning(
          `后端未清空：仍剩 ${left} 条已结束记录（接口返回成功但记录还在）`);
        else ElementPlus.ElMessage.success(`已清 ${r.cleared ?? r.removed ?? 0} 条`);
      } catch (e) { ElementPlus.ElMessage.error(e.message || "清空失败"); }
    },
    tag(s) { return { done: "success", completed: "success", success: "success",
      failed: "danger", error: "danger", running: "warning", processing: "warning" }[s] || "info"; },
  },
  template: `
  <div>
    <ry-search>
      <span class="ry-item"><label>关键词</label><el-input v-model="query.kw" placeholder="提示词/任务ID" clearable @keyup.enter="page=1" /></span>
      <span class="ry-item"><label>状态</label><el-select v-model="query.status" placeholder="全部" clearable>
        <el-option label="完成" value="done" /><el-option label="失败" value="failed" />
        <el-option label="运行中" value="running" /></el-select></span>
      <el-button type="primary" @click="page=1">搜索</el-button>
      <el-button @click="query={kw:'',status:''};page=1">重置</el-button>
    </ry-search>
    <div class="wb-card">
    <ry-toolbar>
      <el-button type="danger" plain :disabled="!tasks.length" @click="clear">清空记录</el-button>
      <template #right><el-button size="small" @click="load" :loading="loading">刷新</el-button></template>
    </ry-toolbar>
    <ry-table :data="paged" :loading="loading" empty-text="暂无任务" @selection-change="sel=$event">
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
      <el-table-column label="操作" width="80" fixed="right" align="center" class-name="ry-op">
        <template #default="{row}"><el-button size="small" text type="danger" @click="del(row)">删除</el-button></template>
      </el-table-column>
    </ry-table>
    <ry-pagination v-model:page="page" v-model:page-size="pageSize" :total="filtered.length" />
    </div>
  </div>`,
};
