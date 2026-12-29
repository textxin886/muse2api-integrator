import { api, downloadLogin, fmtTime, fmtLeft } from "../api.js";

export default {
  name: "AccountPool",
  props: { accounts: Array, loading: Boolean },
  emits: ["refresh"],
  data: () => ({ busy: {}, addShow: false, proxyShow: false, cur: null,
    form: { label: "", cookie_header: "", batch: "", proxy: "" },
    proxyForm: { server: "" } }),
  methods: {
    fmtTime, fmtLeft,
    async act(kind, a) {
      this.busy[a.id] = kind;
      try {
        if (kind === "test") await api.testAccount(a.id);
        else if (kind === "quota") await api.refreshQuota(a.id);
        else if (kind === "cooldown") await api.clearCooldown(a.id);
        ElementPlus.ElMessage.success("完成");
        this.$emit("refresh");
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { delete this.busy[a.id]; }
    },
    async toggle(a, v) {
      try { await api.patchAccount(a.id, { enabled: v }); this.$emit("refresh"); }
      catch (e) { ElementPlus.ElMessage.error(e.message); }
    },
    async del(a) {
      await ElementPlus.ElMessageBox.confirm(
        `删除账号 ${a.label || a.id}？cookie 与代理配置一并删，不可恢复`, "确认删除");
      await api.deleteAccount(a.id);
      ElementPlus.ElMessage.success("已删除"); this.$emit("refresh");
    },
    async add() {
      const body = {};
      if (this.form.batch.trim()) body.batch = this.form.batch;
      else { body.label = this.form.label; body.cookie_header = this.form.cookie_header; }
      if (this.form.proxy.trim()) body.proxy = { server: this.form.proxy.trim() };
      try {
        const r = await api.addAccount(body);
        ElementPlus.ElMessage.success(`导入 ${r.count ?? 1} 个账号` +
          (r.warning ? "：" + r.warning : ""));
        this.addShow = false; this.$emit("refresh");
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
    },
    openProxy(a) { this.cur = a; this.proxyForm.server = ""; this.proxyShow = true; },
    async bindProxy() {
      try {
        await api.patchAccount(this.cur.id,
          { proxy: this.proxyForm.server.trim() ? { server: this.proxyForm.server.trim() } : null });
        ElementPlus.ElMessage.success("代理已保存，请重新验活");
        this.proxyShow = false; this.$emit("refresh");
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
    },
    async keepalive() {
      try { await api.keepalive(); ElementPlus.ElMessage.success("保活完成"); this.$emit("refresh"); }
      catch (e) { ElementPlus.ElMessage.error(e.message); }
    },
    quotaPct(a) { return a.quota?.weekly_used_pct ?? null; },
    async dl() {
      try { await downloadLogin(); }
      catch (e) { if (e !== "cancel") ElementPlus.ElMessage.error(e.message || "下载失败"); }
    },
  },
  template: `
  <div class="wb-card">
    <h3><img class="wb-icon" src="assets/icons/accounts.png" alt=""> 账号池与额度
      <span class="more">
        <el-button size="small" type="primary" @click="addShow=true">新增账号</el-button>
        <el-button size="small" @click="dl">下载登录器 exe</el-button>
        <el-button size="small" @click="keepalive">一键保活</el-button>
        <el-button size="small" :loading="loading" @click="$emit('refresh')">刷新</el-button>
      </span>
    </h3>
    <el-table :data="accounts" v-loading="loading" empty-text="账号池为空，点新增账号导入 cookie 或用登录器同步">
      <el-table-column label="账号" min-width="130">
        <template #default="{row}">
          <div><b>{{ row.label || row.id }}</b></div>
          <div class="muted">{{ row.quota?.plan || '' }} {{ row.proxy ? '· 已绑代理' : '· 无代理' }}</div>
        </template>
      </el-table-column>
      <el-table-column label="状态" width="110">
        <template #default="{row}">
          <span class="dot" :class="row.ok?'ok':(row.ok===false?'bad':'warn')"></span>
          {{ row.ok ? '可用' : (row.ok===false ? '异常' : '未检测') }}
          <div class="muted">{{ row.note || '' }}</div>
        </template>
      </el-table-column>
      <el-table-column label="启用" width="70">
        <template #default="{row}">
          <el-switch :model-value="row.enabled!==false" @change="toggle(row,$event)" />
        </template>
      </el-table-column>
      <el-table-column label="周额度" min-width="160">
        <template #default="{row}">
          <template v-if="quotaPct(row)!==null">
            <el-progress :percentage="Math.min(100,quotaPct(row))"
              :status="quotaPct(row)>85?'exception':(quotaPct(row)>60?'warning':'success')" />
            <div class="muted">已用 {{ quotaPct(row) }}% · {{ row.quota.weekly_reset||'' }} 重置</div>
          </template>
          <span v-else class="muted">未读到，点刷额度</span>
        </template>
      </el-table-column>
      <el-table-column label="额外额度" min-width="120">
        <template #default="{row}">{{ row.quota?.extra_left || '—' }}
          <div class="muted" v-if="row.quota?.checked_at">读于 {{ fmtTime(row.quota.checked_at) }}</div>
        </template>
      </el-table-column>
      <el-table-column label="会话" min-width="140">
        <template #default="{row}">
          <div>租约剩 {{ fmtLeft(row.vml_expires_at || row.expires_at) }}</div>
          <div class="muted">免密令牌剩 {{ fmtLeft(row.onetap_expires_at) }} · 自动续签</div>
        </template>
      </el-table-column>
      <el-table-column label="视频" min-width="120">
        <template #default="{row}">
          <template v-if="row.video_cooldown_until">
            <el-tag type="warning" size="small">冷却至 {{ fmtTime(row.video_cooldown_until) }}</el-tag>
            <el-button size="small" text @click="act('cooldown',row)">清除</el-button>
          </template>
          <span v-else class="muted">24h 已跑 {{ row.video_24h_count ?? 0 }} 条</span>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="230" fixed="right">
        <template #default="{row}">
          <el-button size="small" :loading="busy[row.id]==='test'" @click="act('test',row)">验活</el-button>
          <el-button size="small" :loading="busy[row.id]==='quota'" @click="act('quota',row)">刷额度</el-button>
          <el-button size="small" @click="openProxy(row)">代理</el-button>
          <el-button size="small" type="danger" plain @click="del(row)">删除</el-button>
        </template>
      </el-table-column>
    </el-table>

    <el-dialog v-model="addShow" title="新增账号" width="640px">
      <el-alert type="info" show-icon :closable="false" style="margin-bottom:14px"
        title="上号不用浏览器扩展：下载账号登录器 exe，填服务地址/API Key/标签/代理，在 exe 里登录 muse.ai 自动同步到账号池。下面 cookie 导入是备用方式。" />
      <el-form label-width="90px">
        <el-form-item label="账号标签"><el-input v-model="form.label" placeholder="例如 muse-01" /></el-form-item>
        <el-form-item label="Cookie">
          <el-input v-model="form.cookie_header" type="textarea" :rows="4"
            placeholder="hatch_sess=...; hatch_vml=...（从 muse.ai 复制）" />
        </el-form-item>
        <el-form-item label="批量导入">
          <el-input v-model="form.batch" type="textarea" :rows="3"
            placeholder="每行一个：标签 | cookie串（填了批量则忽略上面单条）" />
        </el-form-item>
        <el-form-item label="代理">
          <el-input v-model="form.proxy" placeholder="socks5h://user:pass@host:port（可空）" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="addShow=false">取消</el-button>
        <el-button type="primary" @click="add">导入账号</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="proxyShow" :title="'绑代理 · '+(cur?.label||'')" width="520px">
      <el-input v-model="proxyForm.server"
        placeholder="socks5h://user:pass@host:port，留空保存=解绑" />
      <div class="muted" style="margin-top:8px">只按账号绑，不设服务器全局代理；改完请重新验活。</div>
      <template #footer>
        <el-button @click="proxyShow=false">取消</el-button>
        <el-button type="primary" @click="bindProxy">保存</el-button>
      </template>
    </el-dialog>
  </div>`,
};
