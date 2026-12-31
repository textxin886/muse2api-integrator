import { api } from "../api.js";
const CAPS = [["chat", "聊天"], ["image", "生图"], ["video", "生视频"]];
export default {
  name: "SettingsPage",
  data: () => ({ settings: [], queue: null, loading: false, saving: false,
                revealDlg: false, revealInput: "", revealedKey: "", revealing: false,
                resetDlg: false, resetInput: "", newKey: "", resetting: false,
                chgDlg: false, chgOld: "", chgNew: "", chgNew2: "", changing: false,
                caps: CAPS, channels: [], pool: [], poolSaving: "", form: null, chSaving: false,
                testing: "", testResult: {} }),
  mounted() { this.load(); },
  methods: {
    async load() {
      this.loading = true;
      try {
        const r = await api.settings();
        this.settings = r.settings || []; this.queue = r.queue;
        try { this.channels = (await api.externalChannels()).channels || []; }
        catch { this.channels = []; }
        try { this.pool = ((await api.modelPool()).models || [])
          .map(m => ({ ...m, paramsText: JSON.stringify(m.params || {}) })); }
        catch { this.pool = []; }
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.loading = false; }
    },
    async save() {
      if (!this.settings.length) return;
      this.saving = true;
      try {
        const obj = {};
        this.settings.forEach(s => obj[s.key] = s.value);
        await api.saveSettings(obj, this.queue);
        ElementPlus.ElMessage.success("已保存");
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.saving = false; }
    },
    chNew() {
      this.form = { id: "", name: "", baseUrl: "", apiKey: "", enabled: true,
        models: [{ id: "", capability: "chat", enabled: true, order: 0, paramsText: "{}" }] };
    },
    chEdit(c) {
      this.form = { id: c.id, name: c.name, baseUrl: c.baseUrl, apiKey: "",
        enabled: c.enabled !== false,
        models: (c.models || []).map(m => ({ id: m.id, capability: m.capability,
          enabled: m.enabled !== false, order: m.order || 0,
          paramsText: JSON.stringify(m.params || {}) })) };
      if (!this.form.models.length) this.form.models = [{ id: "", capability: "chat", enabled: true, order: 0, paramsText: "{}" }];
    },
    addModel() { this.form.models.push({ id: "", capability: "chat", enabled: true, order: 0, paramsText: "{}" }); },
    delModel(i) { this.form.models.splice(i, 1); },
    async chSave() {
      let models;
      try {
        models = this.form.models.filter(m => m.id.trim()).map(m => ({
          id: m.id.trim(), capability: m.capability,
          enabled: m.enabled !== false, order: Number(m.order) || 0,
          params: m.paramsText?.trim() ? JSON.parse(m.paramsText) : {} }));
      } catch { ElementPlus.ElMessage.warning("扩展参数须为 JSON 对象"); return; }
      if (!this.form.name.trim() || !this.form.baseUrl.trim() || !models.length) {
        ElementPlus.ElMessage.warning("名称、Base URL、模型必填"); return;
      }
      this.chSaving = true;
      try {
        const body = { name: this.form.name.trim(), baseUrl: this.form.baseUrl.trim(),
          apiKey: this.form.apiKey.trim(), models, enabled: this.form.enabled };
        if (this.form.id) await api.externalChannelUpdate(this.form.id, body);
        else await api.externalChannelCreate(body);
        ElementPlus.ElMessage.success("已保存");
        this.form = null; await this.load();
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.chSaving = false; }
    },
    async chToggle(c) {
      try {
        await api.externalChannelUpdate(c.id, { enabled: !c.enabled });
        c.enabled = !c.enabled;
      } catch (e) { ElementPlus.ElMessage.error(e.message); await this.load(); }
    },
    async chDelete(c) {
      try { await ElementPlus.ElMessageBox.confirm(`删除渠道「${c.name}」？`, "确认删除"); }
      catch { return; }
      try {
        await api.externalChannelDelete(c.id);
        if (this.form?.id === c.id) this.form = null;
        ElementPlus.ElMessage.success("已删除"); await this.load();
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
    },
    async chTest(target) {
      const key = target.id || "form";
      this.testing = key;
      try {
        const body = target.id && !target.baseUrl
          ? { id: target.id }
          : { id: target.id || undefined, name: target.name,
              baseUrl: target.baseUrl, apiKey: target.apiKey || "" };
        const r = await api.externalChannelTest(body);
        this.testResult = { ...this.testResult, [key]: r };
        if (r.ok) ElementPlus.ElMessage.success(`连接成功 ${r.latency_ms}ms`);
        else ElementPlus.ElMessage.error(r.message || "连接失败");
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.testing = ""; }
    },
    async poolSave(m) {
      let params;
      try { params = m.paramsText?.trim() ? JSON.parse(m.paramsText) : {}; }
      catch { ElementPlus.ElMessage.warning("扩展参数须为 JSON 对象"); return; }
      this.poolSaving = m.id;
      try {
        await api.modelPoolUpdate({ id: m.id, enabled: m.enabled,
          order: Number(m.order) || 0, params });
        ElementPlus.ElMessage.success("已保存"); await this.load();
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.poolSaving = ""; }
    },
    sourceLabel(m) {
      return m.source === "muse" ? "Muse" : m.source === "auto" ? "自动轮询" : (m.channel_name || "外部");
    },
    capLabel(cap) { return CAPS.find(c => c[0] === cap)?.[1] || cap; },
    openReveal() { this.revealInput = ""; this.revealedKey = ""; this.revealDlg = true; },
    async reveal() {
      this.revealing = true;
      try { this.revealedKey = (await api.revealKey(this.revealInput.trim())).key || ""; }
      catch (e) { ElementPlus.ElMessage.error(e.message || "管理密码不正确"); }
      finally { this.revealing = false; }
    },
    async copyKey() {
      try { await navigator.clipboard.writeText(this.revealedKey); ElementPlus.ElMessage.success("已复制"); }
      catch { ElementPlus.ElMessage.warning("复制失败，请手动选中复制"); }
    },
    openReset() { this.resetInput = ""; this.newKey = ""; this.resetDlg = true; },
    async resetKey() {
      this.resetting = true;
      try {
        const r = await api.resetKey(this.resetInput.trim());
        this.newKey = r.key || "";
        ElementPlus.ElMessage.warning(r.note || "重启后生效");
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
        ElementPlus.ElMessage.success("已修改");
        this.chgDlg = false;
      } catch (e) { ElementPlus.ElMessage.error(e.message || "修改失败"); }
      finally { this.changing = false; }
    },
    async copyNewKey() {
      try { await navigator.clipboard.writeText(this.newKey); ElementPlus.ElMessage.success("已复制"); }
      catch { ElementPlus.ElMessage.warning("复制失败，请手动选中复制"); }
    },
  },
  template: `
  <div class="wb-card" v-loading="loading">
    <h3><img class="wb-icon" src="assets/icons/settings.png" alt=""> 设置</h3>
    <el-form label-width="200px">
      <el-form-item v-for="s in settings" :key="s.key" :label="s.label">
        <el-input v-model="s.value" style="max-width:320px" />
      </el-form-item>
      <el-form-item v-if="queue && queue.queue_timeout != null" label="排队超时(秒)">
        <el-input-number v-model="queue.queue_timeout" :min="0" :max="86400" :step="60" style="width:200px" />
      </el-form-item>
    </el-form>
    <el-button type="primary" :loading="saving" @click="save">保存设置</el-button>
    <el-button :loading="loading" @click="load">重新读取</el-button>
    <el-button type="warning" plain @click="openReveal">查看管理密钥</el-button>
    <el-button type="danger" plain @click="openReset">重置管理密钥</el-button>
    <el-button plain @click="openChange">修改管理密码</el-button>

    <el-divider />
    <h3>模型池</h3>
    <div v-for="m in pool" :key="m.id"
         style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">
      <el-switch v-model="m.enabled" :disabled="m.source==='auto'" />
      <b>{{ m.id }}</b>
      <el-tag size="small">{{ sourceLabel(m) }}</el-tag>
      <el-tag size="small" type="info">{{ capLabel(m.capability) }}</el-tag>
      <span class="muted">顺序</span>
      <el-input-number v-model="m.order" size="small" :controls="false" style="width:70px" />
      <el-input v-model="m.paramsText" size="small" placeholder='扩展参数 JSON，如 {"temperature":0.7}'
                style="width:340px" :disabled="m.source==='auto'" />
      <el-button v-if="m.source!=='auto'" size="small" :loading="poolSaving===m.id"
                 @click="poolSave(m)">保存</el-button>
    </div>

    <el-divider />
    <h3>API 渠道
      <el-button type="primary" size="small" style="margin-left:12px" @click="chNew">添加渠道</el-button>
    </h3>
    <div v-for="c in channels" :key="c.id"
         style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">
      <el-switch :model-value="c.enabled" @change="chToggle(c)" />
      <b>{{ c.name }}</b>
      <span class="muted">{{ c.baseUrl }}</span>
      <el-tag v-for="m in c.models" :key="m.id+m.capability" size="small">
        {{ m.id }} · {{ capLabel(m.capability) }}</el-tag>
      <el-tag v-if="testResult[c.id]" size="small"
              :type="testResult[c.id].ok ? 'success' : 'danger'">
        {{ testResult[c.id].ok ? testResult[c.id].latency_ms + 'ms' : '失败' }}</el-tag>
      <el-button size="small" :loading="testing===c.id" @click="chTest(c)">测试连接</el-button>
      <el-button size="small" @click="chEdit(c)">编辑</el-button>
      <el-button size="small" type="danger" plain @click="chDelete(c)">删除</el-button>
    </div>

    <template v-if="form">
      <el-divider />
      <el-form label-width="200px">
        <el-form-item label="渠道名称">
          <el-input v-model="form.name" style="max-width:320px" /></el-form-item>
        <el-form-item label="Base URL">
          <el-input v-model="form.baseUrl" placeholder="https://…/v1" style="max-width:520px" /></el-form-item>
        <el-form-item label="API Key">
          <el-input v-model="form.apiKey" type="password" show-password
            :placeholder="form.id ? '留空不改' : ''" style="max-width:420px" /></el-form-item>
        <el-form-item label="模型">
          <div>
            <div v-for="(m,i) in form.models" :key="i"
                 style="display:flex;gap:8px;margin-bottom:6px">
              <el-input v-model="m.id" placeholder="模型 id" style="width:300px" />
              <el-select v-model="m.capability" style="width:110px">
                <el-option v-for="[v,label] in caps" :key="v" :value="v" :label="label" />
              </el-select>
              <el-switch v-model="m.enabled" />
              <el-input-number v-model="m.order" :controls="false" style="width:70px" placeholder="顺序" />
              <el-input v-model="m.paramsText" placeholder='扩展参数 JSON' style="width:300px" />
              <el-button plain @click="delModel(i)">删</el-button>
            </div>
            <el-button size="small" plain @click="addModel">添加模型</el-button>
          </div>
        </el-form-item>
        <el-form-item label="启用"><el-switch v-model="form.enabled" /></el-form-item>
      </el-form>
      <el-button type="primary" :loading="chSaving" @click="chSave">
        {{ form.id ? "保存渠道" : "添加渠道" }}</el-button>
      <el-button :loading="testing==='form' || testing===form.id" @click="chTest(form)">测试连接</el-button>
      <el-button @click="form=null">取消</el-button>
    </template>

    <el-dialog v-model="revealDlg" title="查看管理密钥" width="min(520px, 94vw)">
      <el-input v-model="revealInput" type="password" show-password
        placeholder="管理密码" @keyup.enter="reveal" />
      <el-input v-if="revealedKey" v-model="revealedKey" readonly style="margin-top:12px" />
      <template #footer>
        <el-button @click="revealDlg = false">关闭</el-button>
        <el-button v-if="revealedKey" @click="copyKey">复制密钥</el-button>
        <el-button type="primary" :loading="revealing" @click="reveal">验证并显示</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="resetDlg" title="重置管理密钥" width="min(520px, 94vw)">
      <el-input v-if="!newKey" v-model="resetInput" placeholder="输入 RESET 确认重置" @keyup.enter="resetKey" />
      <el-input v-if="newKey" v-model="newKey" readonly />
      <template #footer>
        <el-button @click="resetDlg = false">关闭</el-button>
        <el-button v-if="newKey" @click="copyNewKey">复制新密钥</el-button>
        <el-button v-if="!newKey" type="danger" :loading="resetting" @click="resetKey">确认重置</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="chgDlg" title="修改管理密码" width="min(520px, 94vw)">
      <el-form label-width="90px">
        <el-form-item label="原密码">
          <el-input v-model="chgOld" type="password" show-password /></el-form-item>
        <el-form-item label="新密码">
          <el-input v-model="chgNew" type="password" show-password /></el-form-item>
        <el-form-item label="确认新密码">
          <el-input v-model="chgNew2" type="password" show-password @keyup.enter="changePw" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="chgDlg = false">取消</el-button>
        <el-button type="primary" :loading="changing" @click="changePw">确认修改</el-button>
      </template>
    </el-dialog>
  </div>`,
};
