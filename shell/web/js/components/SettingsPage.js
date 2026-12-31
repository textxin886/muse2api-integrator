import { api } from "../api.js";
import ParamsForm from "./ParamsForm.js";
import ChannelForm from "./ChannelForm.js";
import { paramsToForm, formToParams } from "../params-form.js";
import { channelTestState } from "../channel-test.js";
const CAPS = [["chat", "聊天"], ["image", "生图"], ["video", "生视频"]];
export default {
  name: "SettingsPage",
  components: { ParamsForm, ChannelForm },
  data: () => ({ settings: [], queue: null, loading: false, saving: false,
                revealDlg: false, revealInput: "", revealedKey: "", revealing: false,
                resetDlg: false, resetInput: "", newKey: "", resetting: false,
                chgDlg: false, chgOld: "", chgNew: "", chgNew2: "", changing: false,
                caps: CAPS, channels: [], pool: [], poolSaving: "", form: null, chSaving: false,
                testing: "", testResult: {}, upd: null, updChecking: false, updApplying: false, capTab: "all",
                fetchedModels: [], fetchingModels: false, pickedModels: [], origin: location.origin }),
  mounted() { this.load(); },
  methods: {
    async checkUpd() { this.updChecking = true;
      try { this.upd = await api.updateCheck(true); }
      catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.updChecking = false; } },
    async applyUpd() { this.updApplying = true;
      try { const r = await api.updateApply();
        ElementPlus.ElMessage.success(r.message || "更新中");
        setTimeout(() => location.reload(), 15000);
      } catch (e) { ElementPlus.ElMessage.error(e.message); this.updApplying = false; } },
    async load() {
      this.loading = true;
      try {
        const r = await api.settings();
        this.settings = r.settings || []; this.queue = r.queue;
        try { this.channels = (await api.externalChannels()).channels || []; }
        catch { this.channels = []; }
        try { this.pool = ((await api.modelPool()).models || [])
          .filter(m => m.source !== "auto")
          .map(m => ({ ...m, pf: paramsToForm(m.capability, m.params) })); }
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
      this.fetchedModels = []; this.pickedModels = [];
      this.form = { id: "", name: "", baseUrl: "", enabled: true,
        keys: [{ id: "", name: "Key 1", apiKey: "", enabled: true, sort: 0, qpm: 0, concurrency: 0 }],
        models: [{ id: "", capability: "chat", enabled: true, order: 0, pf: paramsToForm("chat", {}), _cap: "chat" }] };
    },
    addKey() { this.form.keys.push({ id: "", name: "Key " + (this.form.keys.length + 1),
      apiKey: "", enabled: true, sort: this.form.keys.length, qpm: 0, concurrency: 0 }); },
    delKey(i) { this.form.keys.splice(i, 1); },
    visibleChannels() {
      if (this.capTab === "all") return this.channels;
      return this.channels.filter(c => (c.models || []).some(m => m.capability === this.capTab));
    },
    chEdit(c) {
      this.fetchedModels = []; this.pickedModels = [];
      this.form = { id: c.id, name: c.name, baseUrl: c.baseUrl,
        enabled: c.enabled !== false,
        keys: (c.keys?.length ? c.keys : [{ name: "Key 1", has_key: c.has_key }])
          .map(k => ({ id: k.id || "", name: k.name || "Key", apiKey: "",
            has_key: k.has_key, enabled: k.enabled !== false, sort: k.sort || 0,
            qpm: k.qpm || 0, concurrency: k.concurrency || 0 })),
        models: (c.models || []).map(m => ({ id: m.id, capability: m.capability,
          enabled: m.enabled !== false, order: m.order || 0,
          pf: paramsToForm(m.capability, m.params), _cap: m.capability })) };
      if (!this.form.models.length) this.form.models = [{ id: "", capability: "chat", enabled: true, order: 0, pf: paramsToForm("chat", {}), _cap: "chat" }];
    },
    addModel() { this.form.models.push({ id: "", capability: "chat", enabled: true, order: 0, pf: paramsToForm("chat", {}), _cap: "chat" }); },
    async fetchModels() {
      const st = channelTestState(this.form);
      if (!st.ready) { ElementPlus.ElMessage.warning(st.hint.replace("测试连接", "获取模型")); return; }
      this.fetchingModels = true;
      try {
        const r = await api.externalChannelModels({ id: this.form.id || undefined,
          name: this.form.name, baseUrl: this.form.baseUrl,
          apiKey: this.form.keys?.find(k => k.apiKey)?.apiKey || "" });
        if (r.ok) {
          this.fetchedModels = r.models || [];
          ElementPlus.ElMessage.success(r.message || `获取到 ${this.fetchedModels.length} 个模型`);
        } else ElementPlus.ElMessage.error((r.message || "获取模型失败") + "，可手填模型 id");
      } catch (e) { ElementPlus.ElMessage.error(e.message + "，可手填模型 id"); }
      finally { this.fetchingModels = false; }
    },
    guessCap(id) {
      const s = String(id).toLowerCase();
      if (/video|t2v|i2v|sora|veo|kling/.test(s)) return "video";
      if (/image|img|flux|dall|imagen|stable-diffusion/.test(s)) return "image";
      return "chat";
    },
    applyPicked() {
      const have = new Set(this.form.models.map(m => m.id.trim()).filter(Boolean));
      let added = 0;
      for (const id of this.pickedModels) {
        if (have.has(id)) continue;
        const cap = this.guessCap(id);
        const empty = this.form.models.find(m => !m.id.trim());
        if (empty) { empty.id = id; empty.capability = cap; empty._cap = cap; empty.pf = paramsToForm(cap, {}); }
        else this.form.models.push({ id, capability: cap, enabled: true, order: 0, pf: paramsToForm(cap, {}), _cap: cap });
        have.add(id); added++;
      }
      this.pickedModels = [];
      ElementPlus.ElMessage.success(added ? `已填入 ${added} 个模型，能力可逐行改` : "所选模型已在列表中");
    },
    capChange(m) { try { m.pf = paramsToForm(m.capability, formToParams(m._cap || m.capability, m.pf)); } catch { m.pf = paramsToForm(m.capability, {}); } m._cap = m.capability; },
    delModel(i) { this.form.models.splice(i, 1); },
    async chSave() {
      let models;
      try {
        models = this.form.models.filter(m => m.id.trim()).map(m => ({
          id: m.id.trim(), capability: m.capability,
          enabled: m.enabled !== false, order: Number(m.order) || 0,
          params: formToParams(m.capability, m.pf) }));
      } catch (e) { ElementPlus.ElMessage.warning(e.message || "扩展参数有误"); return; }
      if (!this.form.name.trim() || !this.form.baseUrl.trim() || !models.length) {
        ElementPlus.ElMessage.warning("名称、Base URL、模型必填"); return;
      }
      this.chSaving = true;
      try {
        const body = { name: this.form.name.trim(), baseUrl: this.form.baseUrl.trim(),
          keys: this.form.keys.map(k => ({ id: k.id || undefined, name: k.name,
            apiKey: k.apiKey || "", enabled: k.enabled !== false,
            sort: Number(k.sort) || 0, qpm: Number(k.qpm) || 0,
            concurrency: Number(k.concurrency) || 0 })),
          models, enabled: this.form.enabled };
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
    formTestState() { return channelTestState(this.form); },
    async chTest(target) {
      if (target === this.form) {
        const st = channelTestState(target);
        if (!st.ready) { ElementPlus.ElMessage.warning(st.hint); return; }
      }
      const key = target.id || "form";
      this.testing = key;
      try {
        const body = target.id && !target.baseUrl
          ? { id: target.id }
          : { id: target.id || undefined, name: target.name,
              baseUrl: target.baseUrl, apiKey: target.keys?.find(k => k.apiKey)?.apiKey || "" };
        const r = await api.externalChannelTest(body);
        this.testResult = { ...this.testResult, [key]: r };
        if (r.ok) ElementPlus.ElMessage.success(`连接成功 ${r.latency_ms}ms`);
        else ElementPlus.ElMessage.error(r.message || "连接失败");
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.testing = ""; }
    },
    async poolSave(m) {
      let params;
      try { params = formToParams(m.capability, m.pf); }
      catch (e) { ElementPlus.ElMessage.warning(e.message || "扩展参数有误"); return; }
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
    async copyOrigin() {
      try { await navigator.clipboard.writeText(this.origin); ElementPlus.ElMessage.success("服务地址已复制"); }
      catch { ElementPlus.ElMessage.warning("复制失败，请手动选中复制"); }
    },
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
    <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
      <h3 style="margin:0"><img class="wb-icon" src="assets/icons/settings.png" alt=""> 设置</h3>
      <span style="flex:1"></span>
      <span class="muted">版本更新</span>
      <el-button size="small" :loading="updChecking" @click="checkUpd">检查更新</el-button>
      <span v-if="upd" class="muted">当前 v{{ upd.current }}<span v-if="upd.head">（{{ upd.head }}）</span>
        <span v-if="upd.has_update">→ 有新版 v{{ upd.latest }}<span v-if="upd.remote_head">（{{ upd.remote_head }}）</span></span>
        <span v-else>已是最新</span></span>
      <el-button v-if="upd?.has_update" size="small" type="primary" :loading="updApplying" @click="applyUpd">一键热更新</el-button>
      <a href="https://github.com/textxin886/muse2api-integrator" target="_blank" rel="noopener">GitHub</a>
    </div>
    <el-divider />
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

    <el-divider />
    <h3>同步 API 与密钥</h3>
    <p class="muted" style="line-height:1.8;max-width:760px">
      登录器 exe 同步账号、以及外部程序调用 /v1 接口，用的都是同一套：
      <b>服务地址</b>填下面这个，<b>API Key</b> 填管理密钥（不是登录工作台的管理密码，两者别混）。
      同步时密钥随请求经 HTTPS 加密传输；服务端不回显密钥，查看前必须先输管理密码验证，
      管理密码在服务端只存加盐哈希、不存明文。渠道 API Key 同样只存服务端、页面只写不回显。
      密钥等同管理员权限，不要发给别人。</p>
    <el-form label-width="200px">
      <el-form-item label="同步服务地址">
        <el-input v-model="origin" readonly style="max-width:420px" />
        <el-button style="margin-left:8px" @click="copyOrigin">复制</el-button>
      </el-form-item>
      <el-form-item label="同步 API Key">
        <span class="muted">即管理密钥，默认隐藏。点「查看」输管理密码后显示，输入框右侧小眼睛可切换显隐。</span>
      </el-form-item>
    </el-form>
    <el-button type="warning" plain @click="openReveal">查看管理密钥</el-button>
    <el-button type="danger" plain @click="openReset">重置管理密钥</el-button>
    <el-button plain @click="openChange">修改管理密码</el-button>
    <p class="muted" style="line-height:1.8;max-width:760px">
      重置管理密钥：生成新密钥，重启服务后旧密钥立即失效，登录器和所有调用 /v1 的程序都要换新密钥；
      远程部署不能在线重置，需改服务器 .env 后重启。修改管理密码只影响登录工作台和查看密钥，不影响同步与 API 调用。</p>

    <el-divider />
    <h3>模型池</h3>
    <div v-for="m in pool" :key="m.id"
         style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px">
      <el-switch v-model="m.enabled" />
      <b>{{ m.model || m.id }}</b>
      <el-tag size="small">{{ sourceLabel(m) }}</el-tag>
      <el-tag size="small" type="info">{{ capLabel(m.capability) }}</el-tag>
      <span class="muted">顺序</span>
      <el-input-number v-model="m.order" size="small" :controls="false" style="width:70px" />
      <ParamsForm :capability="m.capability" :form="m.pf" />
      <el-button size="small" :loading="poolSaving===m.id"
                 @click="poolSave(m)">保存</el-button>
    </div>

    <el-divider />
    <h3>API 渠道
      <el-button type="primary" size="small" style="margin-left:12px" @click="chNew">添加渠道</el-button>
    </h3>
    <el-radio-group v-model="capTab" size="small" style="margin-bottom:12px">
      <el-radio-button value="all">全部</el-radio-button>
      <el-radio-button v-for="[v,label] in caps" :key="v" :value="v">{{ label }}</el-radio-button>
    </el-radio-group>
    <div v-for="c in visibleChannels()" :key="c.id" class="wb-card" style="margin-bottom:12px">
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <el-switch :model-value="c.enabled" @change="chToggle(c)" />
        <b>{{ c.name }}</b>
        <span class="muted">{{ c.baseUrl }}</span>
        <el-tag v-if="testResult[c.id]" size="small"
                :type="testResult[c.id].ok ? 'success' : 'danger'">
          {{ testResult[c.id].ok ? testResult[c.id].latency_ms + 'ms' : '测活失败' }}</el-tag>
        <span style="flex:1"></span>
        <el-button size="small" :loading="testing===c.id" @click="chTest(c)">测活</el-button>
        <el-button size="small" @click="chEdit(c)">编辑</el-button>
        <el-button size="small" type="danger" plain @click="chDelete(c)">删除</el-button>
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">
        <el-tag v-for="m in c.models" :key="m.id+m.capability" size="small"
                :type="m.enabled===false ? 'info' : ''">
          {{ m.id }} · {{ capLabel(m.capability) }}</el-tag>
      </div>
      <div style="margin-top:8px">
        <span class="muted">Key 池（轮询）</span>
        <div v-for="k in (c.keys || [])" :key="k.id"
             style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:4px">
          <el-tag size="small" :type="k.enabled===false ? 'info' : k.cooldown_s ? 'warning' : 'success'">
            {{ k.name }}{{ k.enabled===false ? ' · 停用' : k.cooldown_s ? ' · 冷却' + k.cooldown_s + 's' : ' · 可用' }}</el-tag>
          <span class="muted" v-if="k.qpm">QPM {{ k.qpm }}</span>
          <span class="muted" v-if="k.concurrency">并发 {{ k.concurrency }}</span>
          <span class="muted">顺序 {{ k.sort }}</span>
        </div>
      </div>
    </div>

    <ChannelForm v-if="form" :form="form" :caps="caps"
      :fetched-models="fetchedModels" :fetching-models="fetchingModels"
      :picked-models="pickedModels" :saving="chSaving" :testing="testing"
      :test-ready="formTestState().ready" :test-hint="formTestState().hint"
      @add-key="addKey" @del-key="delKey" @add-model="addModel" @del-model="delModel"
      @fetch-models="fetchModels" @apply-picked="applyPicked" @cap-change="capChange"
      @update:picked-models="pickedModels = $event"
      @save="chSave" @test="chTest(form)" @cancel="form = null" />

    <el-dialog v-model="revealDlg" title="查看管理密钥（同步 API Key）" width="min(520px, 94vw)">
      <p class="muted" style="line-height:1.7">这是登录器同步和 /v1 调用用的 API Key。先输管理密码验证（右侧小眼睛切换显隐），验证通过才显示；显示后同样可用小眼睛隐藏。</p>
      <el-input v-model="revealInput" type="password" show-password autocomplete="current-password"
        placeholder="请输入管理密码" @keyup.enter="reveal" />
      <el-input v-if="revealedKey" v-model="revealedKey" type="password" show-password readonly style="margin-top:12px" />
      <template #footer>
        <el-button @click="revealDlg = false">关闭</el-button>
        <el-button v-if="revealedKey" @click="copyKey">复制密钥</el-button>
        <el-button type="primary" :loading="revealing" @click="reveal">验证并显示</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="resetDlg" title="重置管理密钥（同步 API Key）" width="min(520px, 94vw)">
      <p class="muted" style="line-height:1.7">重置后生成新密钥，重启服务后旧密钥立即失效：登录器同步、/v1 调用都要换成新密钥，没换的会报密钥不正确。远程部署不能在线重置，需改服务器 .env 的 MUSE2API_KEY 后重启。确认无误再输入 RESET。</p>
      <el-input v-if="!newKey" v-model="resetInput" placeholder="输入 RESET 确认重置" @keyup.enter="resetKey" />
      <el-input v-if="newKey" v-model="newKey" type="password" show-password readonly />
      <template #footer>
        <el-button @click="resetDlg = false">关闭</el-button>
        <el-button v-if="newKey" @click="copyNewKey">复制新密钥</el-button>
        <el-button v-if="!newKey" type="danger" :loading="resetting" @click="resetKey">确认重置</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="chgDlg" title="修改管理密码" width="min(520px, 94vw)">
      <p class="muted" style="line-height:1.7">管理密码只用于登录工作台和查看管理密钥，服务端只存加盐哈希。改密码不影响同步 API Key，登录器和 /v1 调用不用改。每个输入框右侧小眼睛可切换显隐。</p>
      <el-form label-width="90px">
        <el-form-item label="原密码">
          <el-input v-model="chgOld" type="password" show-password autocomplete="current-password" placeholder="请输入原密码" /></el-form-item>
        <el-form-item label="新密码">
          <el-input v-model="chgNew" type="password" show-password autocomplete="new-password" placeholder="请输入新密码" /></el-form-item>
        <el-form-item label="确认新密码">
          <el-input v-model="chgNew2" type="password" show-password autocomplete="new-password" placeholder="再输一次新密码" @keyup.enter="changePw" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="chgDlg = false">取消</el-button>
        <el-button type="primary" :loading="changing" @click="changePw">确认修改</el-button>
      </template>
    </el-dialog>
  </div>`,
};
