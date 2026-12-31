import { api } from "../api.js";
export default {
  name: "SettingsPage",
  data: () => ({ settings: [], queue: null, loading: false, saving: false,
                revealDlg: false, revealInput: "", revealedKey: "", revealing: false,
                resetDlg: false, resetInput: "", newKey: "", resetting: false,
                chgDlg: false, chgOld: "", chgNew: "", chgNew2: "", changing: false,
                agnesConfigured: false, agnesKey: "", extChannels: [], extForm: { id: "", name: "", baseUrl: "", apiKey: "", modelsText: "", enabled: true }, extSaving: false }),
  mounted() { this.load(); },
  methods: {
    async load() {
      this.loading = true;
      try {
        const r = await api.settings();
        this.settings = r.settings || []; this.queue = r.queue;
        this.agnesConfigured = !!(r.agnes && r.agnes.configured);
        try { this.extChannels = (await api.externalChannels()).channels || []; } catch { this.extChannels = []; }
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.loading = false; }
    },
    async save() {
      if (!this.settings.length) {
        ElementPlus.ElMessage.warning("设置还没读到，先点「重新读取」"); return;
      }
      this.saving = true;
      try {
        const obj = {};
        this.settings.forEach(s => obj[s.key] = s.value);
        if (this.agnesKey.trim()) obj.AGNES_API_KEY = this.agnesKey.trim();
        const r = await api.saveSettings(obj, this.queue);
        if (this.agnesKey.trim()) { this.agnesConfigured = true; this.agnesKey = ""; }
        ElementPlus.ElMessage.success("已保存，Agnes 通道即时生效，其余" + (r.note || "重启后生效"));
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.saving = false; }
    },

    extEdit(c) {
      this.extForm = { id: c.id, name: c.name, baseUrl: c.baseUrl, apiKey: "",
        enabled: c.enabled !== false,
        modelsText: (c.models || []).map(m => `${m.id} ${m.capability}`).join("\n") };
    },
    extNew() { this.extForm = { id: "", name: "", baseUrl: "", apiKey: "", modelsText: "", enabled: true }; },
    async extSave() {
      const models = this.extForm.modelsText.split(/\n/).map(l => l.trim()).filter(Boolean)
        .map(l => { const [id, capability] = l.split(/\s+/); return { id, capability: capability || "chat" }; });
      if (!this.extForm.name.trim() || !this.extForm.baseUrl.trim() || !models.length) {
        ElementPlus.ElMessage.warning("填渠道名称、Base URL 和至少一个模型（每行：模型id chat/image/video）"); return;
      }
      this.extSaving = true;
      try {
        const body = { name: this.extForm.name.trim(), baseUrl: this.extForm.baseUrl.trim(),
          apiKey: this.extForm.apiKey.trim(), models, enabled: this.extForm.enabled };
        if (this.extForm.id) await api.externalChannelUpdate(this.extForm.id, body);
        else await api.externalChannelCreate(body);
        ElementPlus.ElMessage.success("外部渠道已保存，首页/小助理/画布即可选外部模型");
        this.extNew(); await this.load();
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.extSaving = false; }
    },
    async extDelete(c) {
      try { await ElementPlus.ElMessageBox.confirm(`删除外部渠道「${c.name}」？`, "确认删除"); }
      catch { return; }
      try { await api.externalChannelDelete(c.id); ElementPlus.ElMessage.success("已删除"); await this.load(); }
      catch (e) { ElementPlus.ElMessage.error(e.message); }
    },
    openReveal() { this.revealInput = ""; this.revealedKey = ""; this.revealDlg = true; },
    async reveal() {
      this.revealing = true;
      try {
        const r = await api.revealKey(this.revealInput.trim());
        this.revealedKey = r.key || "";
      } catch (e) { ElementPlus.ElMessage.error(e.message || "管理密码不正确"); }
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
    openChange() { this.chgOld = ""; this.chgNew = ""; this.chgNew2 = ""; this.chgDlg = true; },
    async changePw() {
      if (!this.chgNew) { ElementPlus.ElMessage.error("新密码不能为空"); return; }
      if (this.chgNew !== this.chgNew2) { ElementPlus.ElMessage.error("两次新密码不一致"); return; }
      this.changing = true;
      try {
        await api.authChange(this.chgOld, this.chgNew);
        ElementPlus.ElMessage.success("管理密码已修改，其他设备需重新登录");
        this.chgDlg = false;
      } catch (e) { ElementPlus.ElMessage.error(e.message || "修改失败"); }
      finally { this.changing = false; }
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
      title="通用管理密码用于登录工作台、查看管理密钥。管理密钥在项目目录 .env 的 MUSE2API_KEY，登录器 exe 的 API Key、客户端密钥都填它；API 调用不受登录影响。" />
    <el-form label-width="220px">
      <el-form-item v-for="s in settings" :key="s.key" :label="s.label">
        <el-input v-model="s.value" style="max-width:320px" />
        <span class="muted" style="margin-left:10px">{{ s.key }}</span>
      </el-form-item>
    </el-form>
    <template v-if="queue && queue.queue_timeout != null">
      <h4>生成队列</h4>
      <el-form label-width="220px">
        <el-form-item label="排队等待超时(秒)">
          <el-input-number v-model="queue.queue_timeout" :min="0" :max="86400"
            :step="60" style="width:200px" />
          <span class="muted" style="margin-left:10px">
            生成忙时排队等多久放弃，0 = 不限时等待，默认 3600</span>
        </el-form-item>
      </el-form>
    </template>
    <h4>Agnes 通道 <span class="muted">画布视频卡可选 agnes-video-2.5-flash（免费档 720P/4–12秒/参考图≤5）</span></h4>
    <el-form label-width="220px">
      <el-form-item label="Agnes API Key">
        <el-input v-model="agnesKey" type="password" show-password style="max-width:320px"
          :placeholder="agnesConfigured ? '已配置（留空不改）' : '填 Agnes API Key'" />
        <span class="muted" style="margin-left:10px">{{ agnesConfigured ? "已配置" : "未配置" }}；只存服务器 .env，不回显</span>
      </el-form-item>
    </el-form>
    <p class="muted">参考图要被 Agnes 拉取，上面的「Agnes 公网访问地址」填工作台公网域名（如 https://你的域名），画布生成的 /media/ 图片才能作参考图。</p>

    <h4>自定义 OpenAI 兼容渠道 <span class="muted">千问/DeepSeek 等 OpenAI 格式 API，聊天/生图/生视频可选外部模型，画布渠道自动同步</span></h4>
    <p class="muted">Base URL 填到 /v1（如千问 https://dashscope.aliyuncs.com/compatible-mode/v1）；模型每行一个：模型id + 能力 chat/image/video。API Key 只存服务器、不回显，编辑时留空不改。视频各家接口差异大，按 OpenAI /videos 格式转发，非此格式的家可能不通。</p>
    <div v-for="c in extChannels" :key="c.id" style="display:flex;gap:8px;align-items:center;margin-bottom:6px">
      <b>{{ c.name }}</b><span class="muted">{{ c.baseUrl }} · {{ c.has_key ? "已配钥" : "未配钥" }} · {{ c.enabled ? "启用" : "停用" }}</span>
      <el-tag v-for="m in c.models" :key="m.id+m.capability" size="small">{{ m.id }} · {{ m.capability }}</el-tag>
      <el-button size="small" @click="extEdit(c)">编辑</el-button>
      <el-button size="small" type="danger" plain @click="extDelete(c)">删除</el-button>
    </div>
    <p v-if="!extChannels.length" class="muted">暂无外部渠道，在下方添加。</p>
    <el-form label-width="220px">
      <el-form-item label="渠道名称"><el-input v-model="extForm.name" placeholder="如 千问" style="max-width:320px" /></el-form-item>
      <el-form-item label="Base URL"><el-input v-model="extForm.baseUrl" placeholder="https://…/v1" style="max-width:520px" /></el-form-item>
      <el-form-item label="API Key"><el-input v-model="extForm.apiKey" type="password" show-password
        :placeholder="extForm.id ? '留空不改' : '填该家 API Key'" style="max-width:420px" /></el-form-item>
      <el-form-item label="模型列表"><el-input v-model="extForm.modelsText" type="textarea" :rows="4"
        placeholder="qwen-plus chat&#10;qwen-image image&#10;wan2.2-t2v video" style="max-width:520px" /></el-form-item>
      <el-form-item label="启用"><el-switch v-model="extForm.enabled" /></el-form-item>
    </el-form>
    <el-button type="primary" :loading="extSaving" @click="extSave">{{ extForm.id ? "保存渠道" : "添加渠道" }}</el-button>
    <el-button v-if="extForm.id" @click="extNew">取消编辑</el-button>
    <el-divider />
    <el-button type="primary" :loading="saving" @click="save">保存设置</el-button>
    <el-button :loading="loading" @click="load">重新读取</el-button>
    <el-button type="warning" plain @click="openReveal">查看管理密钥</el-button>
    <el-button type="danger" plain @click="openReset">重置管理密钥</el-button>
    <el-button plain @click="openChange">修改管理密码</el-button>

    <el-dialog v-model="revealDlg" title="查看管理密钥" width="min(520px, 94vw)">
      <p class="muted">输入通用管理密码验证后显示管理密钥。</p>
      <el-input v-model="revealInput" type="password" show-password
        placeholder="通用管理密码" @keyup.enter="reveal" />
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

    <el-dialog v-model="chgDlg" title="修改管理密码" width="min(520px, 94vw)">
      <el-form label-width="90px">
        <el-form-item label="原密码">
          <el-input v-model="chgOld" type="password" show-password placeholder="当前管理密码" />
        </el-form-item>
        <el-form-item label="新密码">
          <el-input v-model="chgNew" type="password" show-password placeholder="新管理密码，自己定" />
        </el-form-item>
        <el-form-item label="确认新密码">
          <el-input v-model="chgNew2" type="password" show-password placeholder="再输入一次" @keyup.enter="changePw" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="chgDlg = false">取消</el-button>
        <el-button type="primary" :loading="changing" @click="changePw">确认修改</el-button>
      </template>
    </el-dialog>
  </div>`,
};
