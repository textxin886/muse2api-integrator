import { RySearch, RyToolbar, RyTable, RyPagination } from "./common/index.js";
import { api, downloadLogin, fmtTime, fmtLeft } from "../api.js";

export default {
  name: "AccountPool",
  components:{ RySearch, RyToolbar, RyTable, RyPagination },
  props: { accounts: Array, loading: Boolean },
  emits: ["refresh"],
  data: () => ({ busy: {}, addShow: false, proxyShow: false, globalShow: false,
    cur: null, sel: [], page: 1, pageSize: 10,
    query: { label: "", status: "", proxy: "" },
    globalProxy: { has_global: false, global_masked: "" },
    form: { label: "", cookie_header: "", batch: "", proxy: "" },
    proxyForm: { server: "" }, globalForm: { server: "" } }),
  computed: {
    filtered() {
      return (this.accounts || []).filter((a) => {
        if (this.query.label && !(a.label || a.id || "").toLowerCase()
          .includes(this.query.label.toLowerCase())) return false;
        if (this.query.status === "ok" && !a.ok) return false;
        if (this.query.status === "bad" && a.ok !== false) return false;
        if (this.query.status === "unknown" && a.ok != null) return false;
        if (this.query.proxy === "yes" && !a.proxy) return false;
        if (this.query.proxy === "no" && a.proxy) return false;
        return true;
      });
    },
    paged() {
      const s = (this.page - 1) * this.pageSize;
      return this.filtered.slice(s, s + this.pageSize);
    },
  },
  mounted() { this.loadGlobal(); },
  methods: {
    fmtTime, fmtLeft,
    async loadGlobal() {
      try { this.globalProxy = await api.proxyGet(); } catch { /* 旧后端无接口时静默 */ }
    },
    search() { this.page = 1; },
    resetQuery() { this.query = { label: "", status: "", proxy: "" }; this.page = 1; },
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
      try {
        await ElementPlus.ElMessageBox.confirm(
          `删除账号 ${a.label || a.id}？cookie 与代理配置一并删，不可恢复`, "确认删除");
      } catch { return; }
      await api.deleteAccount(a.id);
      ElementPlus.ElMessage.success("已删除"); this.$emit("refresh");
    },
    async batchDel() {
      try {
        await ElementPlus.ElMessageBox.confirm(
          `删除选中的 ${this.sel.length} 个账号？不可恢复`, "确认批量删除");
      } catch { return; }
      for (const a of this.sel) await api.deleteAccount(a.id);
      ElementPlus.ElMessage.success("已删除"); this.sel = []; this.$emit("refresh");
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
    async clearProxy(a) {
      try {
        await ElementPlus.ElMessageBox.confirm(
          `清空账号 ${a.label || a.id} 的代理？清空后直连`, "确认清空代理");
      } catch { return; }
      await api.patchAccount(a.id, { proxy: null });
      ElementPlus.ElMessage.success("代理已清空"); this.$emit("refresh");
    },
    async saveGlobal() {
      try {
        this.globalProxy = await api.proxyPut(this.globalForm.server.trim());
        ElementPlus.ElMessage.success(this.globalForm.server.trim()
          ? "全局代理已保存，新账号默认绑" : "全局代理已清空");
        this.globalShow = false;
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
    },
    async clearGlobal() {
      try {
        await ElementPlus.ElMessageBox.confirm(
          "清空全局代理？已绑账号不受影响，新账号不再默认绑", "确认清空");
      } catch { return; }
      this.globalProxy = await api.proxyPut("");
      ElementPlus.ElMessage.success("全局代理已清空");
    },
    async applyGlobal(ids) {
      const n = ids ? ids.length : (this.accounts || []).length;
      try {
        await ElementPlus.ElMessageBox.confirm(
          `把全局代理应用到 ${n} 个账号？覆盖各自现有代理`, "确认批量应用");
      } catch { return; }
      try {
        const r = await api.proxyApply(ids);
        ElementPlus.ElMessage.success(`已应用 ${r.applied} 个` +
          (r.failed?.length ? `，失败 ${r.failed.length}` : ""));
        this.$emit("refresh");
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
    },
    async clearAllProxy(ids) {
      const n = ids ? ids.length : (this.accounts || []).length;
      try {
        await ElementPlus.ElMessageBox.confirm(
          `清空 ${n} 个账号的代理？清空后直连`, "确认批量清空代理");
      } catch { return; }
      try {
        const r = await api.proxyClearAccounts(ids);
        ElementPlus.ElMessage.success(`已清空 ${r.cleared} 个` +
          (r.failed?.length ? `，失败 ${r.failed.length}` : ""));
        this.$emit("refresh");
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
  <div>
    <ry-search>
      <span class="ry-item"><label>账号标签</label>
        <el-input v-model="query.label" placeholder="请输入标签" clearable
          @keyup.enter="search" /></span>
      <span class="ry-item"><label>状态</label>
        <el-select v-model="query.status" placeholder="全部" clearable>
          <el-option label="可用" value="ok" /><el-option label="异常" value="bad" />
          <el-option label="未检测" value="unknown" /></el-select></span>
      <span class="ry-item"><label>代理</label>
        <el-select v-model="query.proxy" placeholder="全部" clearable>
          <el-option label="已绑代理" value="yes" /><el-option label="无代理" value="no" />
        </el-select></span>
      <el-button type="primary" @click="search">搜索</el-button>
      <el-button @click="resetQuery">重置</el-button>
    </ry-search>

    <div class="wb-card">
      <ry-toolbar>
        <el-button type="primary" @click="addShow=true">新增账号</el-button>
        <el-button @click="dl">下载登录器 exe</el-button>
        <el-button @click="keepalive">一键保活</el-button>
        <el-button type="danger" plain :disabled="!sel.length" @click="batchDel">
          批量删除</el-button>
        <template #right>
          <el-tag v-if="globalProxy.has_global" type="success" size="small">
            全局代理 {{ globalProxy.global_masked }}</el-tag>
          <el-tag v-else type="info" size="small">未设全局代理</el-tag>
          <el-button size="small" @click="globalForm.server='';globalShow=true">全局代理</el-button>
          <el-button size="small" :disabled="!globalProxy.has_global"
            @click="applyGlobal(sel.length?sel.map(x=>x.id):null)">
            {{ sel.length ? '应用到选中' : '应用到全部' }}</el-button>
          <el-button size="small" @click="clearAllProxy(sel.length?sel.map(x=>x.id):null)">
            {{ sel.length ? '清空选中代理' : '清空全部代理' }}</el-button>
          <el-button size="small" :loading="loading" @click="$emit('refresh');loadGlobal()">刷新</el-button>
        </template>
      </ry-toolbar>

      <ry-table :data="paged" :loading="loading" empty-text="账号池为空，点新增账号导入 cookie 或用登录器同步" @selection-change="sel=$event">
        <el-table-column type="selection" width="44" fixed="left" />
        <el-table-column label="账号" min-width="150" show-overflow-tooltip>
          <template #default="{row}">
            <div><b>{{ row.label || row.id }}</b></div>
            <div class="muted">{{ row.quota?.plan || '' }}</div>
          </template>
        </el-table-column>
        <el-table-column label="状态" width="110" align="center">
          <template #default="{row}">
            <el-tag :type="row.ok?'success':(row.ok===false?'danger':'warning')" size="small">
              {{ row.ok ? '可用' : (row.ok===false ? '异常' : '未检测') }}</el-tag>
            <div class="muted">{{ row.note || '' }}</div>
          </template>
        </el-table-column>
        <el-table-column label="启用" width="70" align="center">
          <template #default="{row}">
            <el-switch :model-value="row.enabled!==false" @change="toggle(row,$event)" />
          </template>
        </el-table-column>
        <el-table-column label="代理" min-width="130" align="center">
          <template #default="{row}">
            <el-tag v-if="row.proxy" type="success" size="small">已绑代理</el-tag>
            <el-tag v-else type="info" size="small">无代理</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="周额度" min-width="170">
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
        <el-table-column label="视频" min-width="130">
          <template #default="{row}">
            <template v-if="row.video_cooldown_until">
              <el-tag type="warning" size="small">冷却至 {{ fmtTime(row.video_cooldown_until) }}</el-tag>
              <el-button size="small" text @click="act('cooldown',row)">清除</el-button>
            </template>
            <span v-else class="muted">24h 已跑 {{ row.video_24h_count ?? 0 }} 条</span>
          </template>
        </el-table-column>
        <el-table-column label="操作" width="300" fixed="right" align="center" class-name="ry-op">
          <template #default="{row}">
            <el-button size="small" text type="primary" :loading="busy[row.id]==='test'" @click="act('test',row)">验活</el-button>
            <el-button size="small" text type="primary" :loading="busy[row.id]==='quota'" @click="act('quota',row)">刷额度</el-button>
            <el-button size="small" text type="primary" @click="openProxy(row)">代理</el-button>
            <el-button size="small" text type="warning" :disabled="!row.proxy" @click="clearProxy(row)">清代理</el-button>
            <el-button size="small" text type="danger" @click="del(row)">删除</el-button>
          </template>
        </el-table-column>
      </ry-table>
      <ry-pagination v-model:page="page" v-model:page-size="pageSize" :total="filtered.length" />
    </div>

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
          <el-input v-model="form.proxy"
            :placeholder="globalProxy.has_global ? '可空，空则自动绑全局代理' : 'socks5h://user:pass@host:port（可空）'" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="addShow=false">取消</el-button>
        <el-button type="primary" @click="add">导入账号</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="proxyShow" :title="'账号代理 · '+(cur?.label||'')" width="520px">
      <el-form label-width="80px">
        <el-form-item label="代理地址">
          <el-input v-model="proxyForm.server" clearable
            placeholder="socks5h://user:pass@host:port" />
        </el-form-item>
      </el-form>
      <div class="muted">单账号代理，保存覆盖现有；留空保存或点清空代理即解绑直连。改完请重新验活。</div>
      <template #footer>
        <el-button type="warning" plain @click="proxyShow=false;clearProxy(cur)">清空代理</el-button>
        <el-button @click="proxyShow=false">取消</el-button>
        <el-button type="primary" @click="bindProxy">保存</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="globalShow" title="全局代理" width="560px">
      <el-alert type="info" show-icon :closable="false" style="margin-bottom:14px"
        :title="globalProxy.has_global
          ? '当前全局代理：'+globalProxy.global_masked+'（密码不回显，重新填写覆盖）'
          : '未设置全局代理'" />
      <el-form label-width="80px">
        <el-form-item label="代理地址">
          <el-input v-model="globalForm.server" clearable
            placeholder="socks5h://user:pass@host:port" />
        </el-form-item>
      </el-form>
      <div class="muted">账号池默认代理：新账号（含登录器同步）没单独填代理时自动绑它；
        已有账号点「应用到全部/选中」批量覆盖。不影响服务器其他项目。</div>
      <template #footer>
        <el-button type="warning" plain :disabled="!globalProxy.has_global"
          @click="globalShow=false;clearGlobal()">清空全局代理</el-button>
        <el-button @click="globalShow=false">取消</el-button>
        <el-button type="primary" @click="saveGlobal">保存</el-button>
      </template>
    </el-dialog>
  </div>`,
};
