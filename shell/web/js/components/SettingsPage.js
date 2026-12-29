import { api } from "../api.js";
export default {
  name: "SettingsPage",
  data: () => ({ settings: [], queue: null, loading: false, saving: false }),
  mounted() { this.load(); },
  methods: {
    async load() {
      this.loading = true;
      try {
        const r = await api.settings();
        this.settings = r.settings || []; this.queue = r.queue;
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.loading = false; }
    },
    async save() {
      this.saving = true;
      try {
        const obj = {};
        this.settings.forEach(s => obj[s.key] = s.value);
        const r = await api.saveSettings(obj, this.queue);
        ElementPlus.ElMessage.success("已保存，" + (r.note || "重启后生效"));
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.saving = false; }
    },
  },
  template: `
  <div class="wb-card" v-loading="loading">
    <h3><img class="wb-icon" src="assets/icons/settings.png" alt=""> 系统设置 <span class="muted">只改安全项，密钥不回显；保存后重启服务生效</span></h3>
    <el-form label-width="220px">
      <el-form-item v-for="s in settings" :key="s.key" :label="s.label">
        <el-input v-model="s.value" style="max-width:320px" />
        <span class="muted" style="margin-left:10px">{{ s.key }}</span>
      </el-form-item>
    </el-form>
    <template v-if="queue">
      <h4>生成队列</h4>
      <pre class="out">{{ JSON.stringify(queue, null, 2) }}</pre>
    </template>
    <el-button type="primary" :loading="saving" @click="save">保存设置</el-button>
    <el-button @click="load">重新读取</el-button>
  </div>`,
};
