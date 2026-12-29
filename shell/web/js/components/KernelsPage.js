import { RySearch, RyToolbar, RyTable, RyPagination } from "./common/index.js";
import { api } from "../api.js";
export default {
  name: "KernelsPage",
  components:{ RySearch, RyToolbar, RyTable, RyPagination },
  data: () => ({ kernels: [], loading: false, busy: {}, checked: {},
                 batchBusy: false, page:1, pageSize:10, query:{kw:'',installed:''} }),
  computed:{filtered(){return this.kernels.filter(k=>(!this.query.kw||(k.name+k.description).toLowerCase().includes(this.query.kw.toLowerCase()))&&(this.query.installed===''||String(!!k.installed)===this.query.installed))},paged(){const s=(this.page-1)*this.pageSize;return this.filtered.slice(s,s+this.pageSize)}},
  mounted() { this.load(); },
  methods: {
    async load() {
      this.loading = true;
      try { this.kernels = (await api.kernels()).kernels || []; }
      catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.loading = false; }
    },
    async act(kind, k) {
      if (kind === "update") {
        await ElementPlus.ElMessageBox.confirm(
          `更新内核 ${k.name}？更新前自动备份 data/.env，upstream 只 git pull 不改文件。`,
          "确认更新");
      }
      this.busy[k.id] = kind;
      try {
        const fn = { check: api.kernelCheck, download: api.kernelDownload,
                     update: api.kernelUpdate }[kind];
        const r = await fn(k.id);
        if (kind === "check") {
          this.checked[k.id] = r;
          ElementPlus.ElMessage.success(r.has_update
            ? `有新版本 ${r.latest}` : "已是最新");
        } else {
          ElementPlus.ElMessage.success(r.note || "完成");
          delete this.checked[k.id];
          await this.load();
        }
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { delete this.busy[k.id]; }
    },
    async batchUpdate() {
      try {
        await ElementPlus.ElMessageBox.confirm(
          "批量更新所有有新版的内核？逐个串行检测更新，更新前自动备份 data/.env，已最新/未下载的跳过。",
          "确认批量更新");
      } catch { return; }
      this.batchBusy = true;
      try {
        const r = await api.kernelUpdateAll();
        const s = r.summary || {};
        const lines = (r.results || []).map((x) => {
          const tag = { updated: "已更新", latest: "已最新",
                        skipped: "跳过", failed: "失败" }[x.status] || x.status;
          const extra = x.error || x.note ||
            (x.status === "updated" ? `${x.from || ""} → ${x.version || x.latest || ""}` : "");
          return `${x.name || x.id}：${tag}${extra ? "（" + extra + "）" : ""}`;
        });
        const esc = (t) => String(t).replace(/[&<>"]/g,
          (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
        await ElementPlus.ElMessageBox.alert(
          lines.map(esc).join("<br>") +
          `<br><br>汇总：更新 ${s.updated || 0} · 已最新 ${s.latest || 0}` +
          ` · 跳过 ${s.skipped || 0} · 失败 ${s.failed || 0}` +
          (s.updated ? "<br>更新后请重启服务生效。" : ""),
          "批量更新结果", { dangerouslyUseHTMLString: true });
        this.checked = {};
        await this.load();
      } catch (e) {
        if (e !== "cancel") ElementPlus.ElMessage.error(e.message || String(e));
      } finally { this.batchBusy = false; }
    },
  },
  template: `
  <div>
    <ry-search>
      <span class="ry-item"><label>内核名称</label><el-input v-model="query.kw" placeholder="请输入名称" clearable @keyup.enter="page=1" /></span>
      <span class="ry-item"><label>状态</label><el-select v-model="query.installed" placeholder="全部" clearable>
        <el-option label="已安装" value="true" /><el-option label="未下载" value="false" /></el-select></span>
      <el-button type="primary" @click="page=1">搜索</el-button>
      <el-button @click="query={kw:'',installed:''};page=1">重置</el-button>
    </ry-search>
    <div class="wb-card">
    <ry-toolbar>
      <el-button type="primary" @click="batchUpdate" :loading="batchBusy">批量更新</el-button>
      <template #right>仓库只带清单不带本体，更新由你决定
        <el-button size="small" @click="load" :loading="loading">刷新</el-button></template>
    </ry-toolbar>
    <ry-table :data="paged" :loading="loading" empty-text="kernels/ 下暂无清单" @selection-change="sel=$event">
      <el-table-column label="内核" min-width="200">
        <template #default="{row}"><div><b>{{ row.name }}</b></div>
        <div class="muted">{{ row.description }}</div></template>
      </el-table-column>
      <el-table-column label="来源" min-width="200" show-overflow-tooltip>
        <template #default="{row}">{{ row.source }}<div class="muted">路径 {{ row.path }} · {{ row.type }}</div></template>
      </el-table-column>
      <el-table-column label="当前版本" width="140">
        <template #default="{row}">
          <el-tag v-if="!row.installed" type="warning" size="small">未下载</el-tag>
          <span v-else>{{ row.version || '已安装' }}</span>
          <div class="muted" v-if="checked[row.id]">
            最新 {{ checked[row.id].latest || '—' }}
            {{ checked[row.id].has_update ? '· 有更新' : '· 已最新' }}</div>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="240" fixed="right" align="center" class-name="ry-op">
        <template #default="{row}">
          <el-button size="small" text type="primary" :loading="busy[row.id]==='check'" @click="act('check',row)">检测最新</el-button>
          <el-button size="small" v-if="!row.installed" type="primary"
            :loading="busy[row.id]==='download'" @click="act('download',row)">下载</el-button>
          <el-button size="small" v-else-if="checked[row.id] && checked[row.id].has_update && row.update!=='none'"
            type="primary" plain
            :loading="busy[row.id]==='update'" @click="act('update',row)">更新</el-button>
          <el-tag v-else-if="checked[row.id] && !checked[row.id].has_update"
            type="success" size="small">已最新</el-tag>
        </template>
      </el-table-column>
    </ry-table>
    <ry-pagination v-model:page="page" v-model:page-size="pageSize" :total="filtered.length" />
    </div>
  </div>`,
};
