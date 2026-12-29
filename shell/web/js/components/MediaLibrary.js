import { api, fmtTime } from "../api.js";
export default {
  name: "MediaLibrary",
  data: () => ({ items: [], loading: false, sel: [], preview: null }),
  mounted() { this.load(); },
  methods: {
    fmtTime,
    async load() {
      this.loading = true;
      try { this.items = (await api.media()).media || []; }
      catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.loading = false; }
    },
    size(b) { return b > 1048576 ? (b/1048576).toFixed(1)+" MB" : Math.round(b/1024)+" KB"; },
    async del(names) {
      await ElementPlus.ElMessageBox.confirm(`删除 ${names.length} 个媒体文件？不可恢复`, "确认");
      const r = await api.deleteMedia(names);
      ElementPlus.ElMessage.success(`已删 ${r.removed} 个`); this.sel = []; this.load();
    },
  },
  template: `
  <div class="wb-card">
    <h3><img class="wb-icon" src="assets/icons/media.png" alt=""> 媒体库 <span class="muted">共 {{ items.length }} 个</span>
      <span class="more">
        <el-button size="small" @click="load" :loading="loading">刷新</el-button>
        <el-button size="small" type="danger" plain :disabled="!sel.length"
          @click="del(sel.map(x=>x.name))">删除选中 ({{ sel.length }})</el-button>
      </span>
    </h3>
    <el-table :data="items" v-loading="loading" empty-text="媒体库为空，生图/生视频后出现在这里"
      @selection-change="sel=$event">
      <el-table-column type="selection" width="44" />
      <el-table-column label="预览" width="110">
        <template #default="{row}">
          <img v-if="row.kind==='image'" :src="row.url" class="thumb" @click="preview=row">
          <img v-else-if="row.thumbnail_url" :src="row.thumbnail_url" class="thumb" @click="preview=row">
          <span v-else class="thumb-ph" @click="preview=row"><img class="wb-icon" src="assets/icons/video.png" alt=""></span>
        </template>
      </el-table-column>
      <el-table-column label="文件" min-width="220" show-overflow-tooltip>
        <template #default="{row}"><a :href="row.url" target="_blank">{{ row.name }}</a>
        <div class="muted">{{ row.kind==='video'?'视频':'图片' }} · {{ size(row.bytes) }}</div></template>
      </el-table-column>
      <el-table-column label="时间" width="170">
        <template #default="{row}">{{ fmtTime(row.mtime) }}</template>
      </el-table-column>
      <el-table-column label="操作" width="150" fixed="right">
        <template #default="{row}">
          <el-button size="small" @click="preview=row">预览</el-button>
          <el-button size="small" type="danger" plain @click="del([row.name])">删除</el-button>
        </template>
      </el-table-column>
    </el-table>
    <el-dialog :model-value="!!preview" @close="preview=null" :title="preview?.name" width="720px">
      <video v-if="preview?.kind==='video'" :src="preview.url" controls style="width:100%"></video>
      <img v-else-if="preview" :src="preview.url" style="width:100%">
    </el-dialog>
  </div>`,
};
