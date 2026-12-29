import { api } from "../api.js";
export default {
  name: "SettingsPage",
  data: () => ({ settings: [], queue: null, loading: false, saving: false,
                revealDlg: false, revealInput: "", revealedKey: "", revealing: false,
                resetDlg: false, resetInput: "", newKey: "", resetting: false }),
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
    openReveal() { this.revealInput = ""; this.revealedKey = ""; this.revealDlg = true; },
    async reveal() {
      this.revealing = true;
      try {
        const r = await api.revealKey(this.revealInput.trim());
        this.revealedKey = r.key || "";
      } catch (e) { ElementPlus.ElMessage.error(e.message || "密钥不正确"); }
      finally { this.revealing = false; }
    },
    async copyKey() {
      try { await navigator.clipboard.writeText(this.revealedKey); ElementPlus.ElMessage.success("已复制"); }
      catch (e) { ElementPlus.ElMessage.warning("复制失败，请手动选中复制"); }
    },
    openReset() { this.resetInput = ""; this.newKey = ""; this.resetDlg = true; },
    async resetKey() {
      this.resetting = true;
      try {
        const r = await api.resetKey(this.resetInput.trim());
        this.newKey = r.key || "";
        ElementPlus.ElMessage.warning(r.note || "重启服务后生效，旧密钥失效");
      } catch (e) { ElementPlus.ElMessage.error(e.message || "重置失败"); }
      finally { this.resetting = false; }
    },
    async copyNewKey() {
      try { await navigator.clipboard.writeText(this.newKey); ElementPlus.ElMessage.success("已复制"); }
      catch (e) { ElementPlus.ElMessage.warning("复制失败，请手动选中复制"); }
    },
  },
  template: `
  <div class="wb-card" v-loading="loading">
    <h3><img class="wb-icon" src="assets/icons/settings.png" alt=""> 系统设置 <span class="muted">只改安全项；保存后重启服务生效</span></h3>
    <el-alert type="info" :closable="false" style="margin-bottom:14px"
      title="管理密钥在哪：首次运行启动器控制台会打印；也在项目目录 .env 的 MUSE2API_KEY。登录器 exe 的 API Key、客户端密钥都填它。" />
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
    <el-button type="warning" plain @click="openReveal">查看管理密钥</el-button>
    <el-button type="danger" plain @click="openReset">重置管理密钥</el-button>

    <el-dialog v-model="revealDlg" title="查看管理密钥" width="min(520px, 94vw)">
      <p class="muted">输入当前管理密钥验证后显示（密钥在 .env 的 MUSE2API_KEY）。</p>
      <el-input v-model="revealInput" type="password" show-password
        placeholder="当前管理密钥" @keyup.enter="reveal" />
      <el-input v-if="revealedKey" v-model="revealedKey" readonly style="margin-top:12px" />
      <template #footer>
        <el-button @click="revealDlg = false">关闭</el-button>
        <el-button v-if="revealedKey" @click="copyKey">复制密钥</el-button>
        <el-button type="primary" :loading="revealing" @click="reveal">验证并显示</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="resetDlg" title="重置管理密钥" width="min(520px, 94vw)">
      <el-alert type="warning" :closable="false" style="margin-bottom:12px"
        title="忘了旧密钥时重置：生成新密钥写入 .env，重启服务后生效，旧密钥随即失效。登录器 exe 和客户端都要换新密钥。" />
      <el-input v-if="!newKey" v-model="resetInput" placeholder="输入 RESET 确认重置" @keyup.enter="resetKey" />
      <el-input v-if="newKey" v-model="newKey" readonly />
      <p v-if="newKey" class="muted">请立即复制保存，并重启服务使新密钥生效。</p>
      <template #footer>
        <el-button @click="resetDlg = false">关闭</el-button>
        <el-button v-if="newKey" @click="copyNewKey">复制新密钥</el-button>
        <el-button v-if="!newKey" type="danger" :loading="resetting" @click="resetKey">确认重置</el-button>
      </template>
    </el-dialog>
  </div>`,
};
