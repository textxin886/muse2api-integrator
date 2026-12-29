import { RySearch, RyToolbar, RyTable, RyPagination } from "./common/index.js";
import { api, fmtTime } from "../api.js";
export default {
  name: "MediaLibrary",
  components:{ RySearch, RyToolbar, RyTable, RyPagination },
  data: () => ({ items: [], loading: false, sel: [], preview: null, page:1, pageSize:10, query:{kw:"",kind:""} }),
  computed:{filtered(){return this.items.filter(x=>(!this.query.kw||(x.name||"").toLowerCase().includes(this.query.kw.toLowerCase()))&&(!this.query.kind||this.kindOf(x)===this.query.kind))},paged(){const s=(this.page-1)*this.pageSize;return this.filtered.slice(s,s+this.pageSize)}},
  watch:{query:{deep:true,handler(){this.page=1}}},  // 实时筛选后回第1页，别停在空页
  mounted() { this.load(); },
  methods: {
    fmtTime,
    async load() {
      this.loading = true;
      try { this.items = (await api.media()).media || []; }
      catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.loading = false; }
    },
    kindOf(x) { return x.kind || (/\.(mp4|webm|mov|m4v)$/i.test(x.name || "") ? "video" : "image"); },
    size(x) { const b = x.bytes ?? x.size;
      if (b == null) return "—";
      return b > 1048576 ? (b/1048576).toFixed(1)+" MB" : Math.round(b/1024)+" KB"; },
    async del(names) {
      try {
        await ElementPlus.ElMessageBox.confirm(`删除 ${names.length} 个媒体文件？不可恢复`, "确认");
      } catch { return; }
      try {
        const r = await api.deleteMedia(names);
        ElementPlus.ElMessage.success(`已删 ${r.deleted ?? r.removed ?? 0} 个`);
        this.sel = []; this.load();
      } catch (e) { ElementPlus.ElMessage.error(e.message || "删除失败"); }
    },
  },
  template: `
  <div>
    <ry-search>
      <span class="ry-item"><label>文件名</label><el-input v-model="query.kw" placeholder="请输入文件名" clearable @keyup.enter="page=1" /></span>
      <span class="ry-item"><label>类型</label><el-select v-model="query.kind" placeholder="全部" clearable>
        <el-option label="图片" value="image" /><el-option label="视频" value="video" /></el-select></span>
      <el-button type="primary" @click="page=1">搜索</el-button>
      <el-button @click="query={kw:'',kind:''};page=1">重置</el-button>
    </ry-search>
    <div class="wb-card">
    <ry-toolbar>
      <el-button type="danger" plain :disabled="!sel.length"
        @click="del(sel.map(x=>x.name))">批量删除{{ sel.length ? '（'+sel.length+'）' : '' }}</el-button>
      <template #right>共 {{ items.length }} 个
        <el-button size="small" @click="load" :loading="loading">刷新</el-button></template>
    </ry-toolbar>
    <ry-table :data="paged" :loading="loading" empty-text="媒体库为空，生图/生视频后出现在这里" @selection-change="sel=$event">
      <el-table-column type="selection" width="44" fixed="left" />
      <el-table-column label="预览" width="110">
        <template #default="{row}">
          <img v-if="kindOf(row)==='image'" :src="row.url" class="thumb" alt="" @click="preview=row">
          <img v-else-if="row.thumbnail_url" :src="row.thumbnail_url" class="thumb" @click="preview=row">
          <span v-else class="thumb-ph" @click="preview=row"><img class="wb-icon" src="assets/icons/video.png" alt=""></span>
        </template>
      </el-table-column>
      <el-table-column label="文件" min-width="220" show-overflow-tooltip>
        <template #default="{row}"><a :href="row.url" target="_blank">{{ row.name }}</a>
        <div class="muted">{{ kindOf(row)==='video'?'视频':'图片' }} · {{ size(row) }}</div></template>
      </el-table-column>
      <el-table-column label="时间" width="170">
        <template #default="{row}">{{ row.mtime ? fmtTime(row.mtime) : '—' }}</template>
      </el-table-column>
      <el-table-column label="类型" width="90" align="center">
        <template #default="{row}"><el-tag :type="kindOf(row)==='video'?'warning':'success'" size="small">{{ kindOf(row)==='video'?'视频':'图片' }}</el-tag></template>
      </el-table-column>
      <el-table-column label="操作" width="130" fixed="right" align="center" class-name="ry-op">
        <template #default="{row}">
          <el-button size="small" text type="primary" @click="preview=row">预览</el-button>
          <el-button size="small" text type="danger" @click="del([row.name])">删除</el-button>
        </template>
      </el-table-column>
    </ry-table>
    <ry-pagination v-model:page="page" v-model:page-size="pageSize" :total="filtered.length" />
    </div>
    <el-dialog :model-value="!!preview" @close="preview=null" :title="preview?.name" width="720px">
      <video v-if="preview && kindOf(preview)==='video'" :src="preview.url" controls style="width:100%"></video>
      <img v-else-if="preview" :src="preview.url" alt="" style="width:100%">
    </el-dialog>
  </div>`,
};
