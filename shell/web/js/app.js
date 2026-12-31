import { api, fmtDateTime } from "./api.js";
import AccountPool from "./components/AccountPool.js";
import QuotaBoard from "./components/QuotaBoard.js";
import CleanupPanel from "./components/CleanupPanel.js";
import QuickLinks from "./components/QuickLinks.js";
import TasksPage from "./components/TasksPage.js";
import ApiDocs from "./components/ApiDocs.js";
import SettingsPage from "./components/SettingsPage.js";
import LoginPage from "./components/LoginPage.js";
import ProxyPage from "./components/ProxyPage.js";
import ScheduleBoard from "./components/ScheduleBoard.js";

const { createApp } = Vue;
// 路由表：[内部key, 侧栏图标, 名称]。规范路径 /<key>（首页 /），history 路由不带井号；
// 旧 #/<key> 链接自动改写为 /<key>，旧别名（见 ALIAS）继续兼容。
const NAV = [
  ["home", "home", "首页"],
  ["accounts", "accounts", "账号池"],
  ["quota", "receipt", "额度看板"],
  ["docs", "docs", "接口文档"],
  ["proxy", "health", "代理"],
  ["tasks", "tasks", "任务记录"],
  ["cleanup", "cleanup", "清理任务"],
  ["settings", "settings", "设置"],
];
const ALIAS = {
  skills: "home", skill: "home", kernels: "home",  // 内核/技能已下线（全自研）
  overview: "home", bigscreen: "home", dashboard: "home",
  canvas: "home", api: "docs", media: "home",
  // 聊天/群聊已下线（主人定版），旧链接回首页
  chat: "home", assistant: "home", groups: "home", group: "home", console: "home", im: "home", private: "home",
};
const pathOf = (k) => (k === "home" ? "/" : "/" + k);
const pageFromKey = (raw) => {
  const k = String(raw || "").split(/[/?]/)[0];
  if (!k) return "home";
  const key = ALIAS[k] || k;
  return NAV.some(n => n[0] === key) ? key : "home";
};
const pageFromPath = () => pageFromKey(location.pathname.replace(/^\//, ""));
// 旧井号链接兼容：#/accounts → /accounts（replace 不留历史）
const migrateHash = () => {
  if (!location.hash.startsWith("#")) return false;
  const page = pageFromKey(location.hash.replace(/^#\/?/, ""));
  history.replaceState(null, "", pathOf(page));
  return true;
};
migrateHash();

const App = {
  components: { AccountPool, QuotaBoard, CleanupPanel, QuickLinks,
    TasksPage, ApiDocs, SettingsPage, LoginPage, ProxyPage, ScheduleBoard },
  data: () => ({ page: pageFromPath(), nav: NAV, health: null, accounts: [],
    loading: true, err: "", update: null, updateDlg: false, authErr: "",
    authChecked: false, needSetup: false, authed: false, updating: false, summary: null,
    canvasNav: ["创作", "画布", "资产", "素材", "创作对话", "画布历史"], canvasPage: "创作",
    sideCollapsed: localStorage.getItem("beichen-side-collapsed") === "1",
    canvasIcons: { "创作": "✎", "画布": "⊞", "资产": "◈", "素材": "▧", "创作对话": "☰", "画布历史": "↺" } }),
  async mounted() {
    addEventListener("popstate", () => { this.page = pageFromPath(); });
    addEventListener("hashchange", () => {
      if (migrateHash()) this.page = pageFromPath();
    });
    const setVvh = () => document.documentElement.style.setProperty(
      "--vvh", (window.visualViewport?.height || innerHeight) + "px");
    setVvh(); addEventListener("resize", setVvh);
    window.visualViewport?.addEventListener("resize", setVvh);
    try {
      const st = await api.authStatus();
      this.needSetup = !st.has_password;
      this.authed = !!st.authed;
    } catch (e) { this.authErr = e.message || "无法连接服务"; }
    this.authChecked = true;
    if (this.authed) await this.enter();
  },
  methods: {
    fmtDateTime,
    toggleSide() {
      this.sideCollapsed = !this.sideCollapsed;
      localStorage.setItem("beichen-side-collapsed", this.sideCollapsed ? "1" : "0");
    },
    goCanvas(n) {
      this.canvasPage = n; this.go("home");
      // 画布 iframe 可能刚挂载未加载完，重发几次防丢消息（导航幂等）
      [350, 1200, 2500].forEach(t => setTimeout(() => {
        if (this.page !== "home" || this.canvasPage !== n) return;
        document.querySelector(".canvas-frame")?.contentWindow
          ?.postMessage({ beichenNav: n }, "*");
      }, t));
    },
    reloadPage() { location.reload(); },
    openUpdate() { if (this.update?.url) window.open(this.update.url, "_blank"); },
    async enter() {
      this.authed = true; this.needSetup = false;
      await this.refresh();
      api.updateCheck().then(u => { this.update = u; }).catch(() => {});
    },
    async applyUpdate() {
      try {
        await ElementPlus.ElMessageBox.confirm(
          "一键更新本体？下载新版覆盖程序文件，data/.env/账号状态保留，更新前自动备份。",
          "确认更新");
      } catch { return; }
      this.updating = true;
      try {
        const r = await api.updateApply();
        await ElementPlus.ElMessageBox.confirm(
          `已更新 v${r.from} → v${r.to}，备份在 ${r.backup}。现在重启生效？`,
          "更新完成", { confirmButtonText: "重启生效", cancelButtonText: "稍后" });
        await api.updateRestart();
        ElementPlus.ElMessage.success("正在重启，几秒后自动刷新");
        setTimeout(() => location.reload(), 5000);
      } catch (e) {
        if (e !== "cancel") ElementPlus.ElMessage.error(e.message || String(e));
      } finally { this.updating = false; }
    },
    async logout() {
      try { await api.authLogout(); } catch { /* 忽略 */ }
      this.authed = false; this.accounts = []; this.health = null;
      this.summary = null; this.update = null; this.err = "";
    },
    go(k) {
      const key = ALIAS[k] || k;
      this.page = NAV.some(n => n[0] === key) ? key : "home";
      const target = pathOf(this.page);
      if (location.pathname !== target) history.pushState(null, "", target);
      window.scrollTo({ top: 0 });
    },
    async refresh() {
      this.loading = true; this.err = "";
      try {
        const sum = await api.homeSummary();  // 一次聚合，替代多接口等待
        this.summary = sum;
        this.health = sum.health; this.accounts = sum.accounts || [];
      } catch (e) { this.err = "数据加载失败：" + e.message; }
      finally { this.loading = false; }
    },
  },
  template: `
  <div v-if="!authChecked" class="login-wrap"><div class="muted">加载中…</div></div>
  <div v-else-if="authErr" class="login-wrap"><div class="login-card">
    <h3>连不上服务</h3><p class="muted">{{ authErr }}。服务可能没启动或网络不通，这不是密码问题。</p>
    <el-button type="primary" style="width:100%" @click="reloadPage">重新连接</el-button></div></div>
  <login-page v-else-if="!authed" :need-setup="needSetup" @authed="enter" />
  <div v-else class="wb-layout">
    <aside class="wb-side" :class="{collapsed: sideCollapsed}">
      <div class="wb-side-brand"><img src="assets/icons/logo.png" alt=""><span class="wb-side-label">北晨工作台</span>
        <button class="wb-side-toggle" :title="sideCollapsed ? '展开侧边栏' : '折叠侧边栏'"
                @click="toggleSide">{{ sideCollapsed ? "»" : "«" }}</button></div>
      <button v-for="n in canvasNav" :key="n" class="wb-side-item" :title="n"
              :class="{on: page==='home' && canvasPage===n}" @click="goCanvas(n)"><span class="wb-side-icon">{{ canvasIcons[n] }}</span><span class="wb-side-label">{{ n }}</span></button>
      <div class="wb-side-group">管理</div>
      <button class="wb-side-item" title="账号池" :class="{on: page==='accounts'}" @click="go('accounts')"><span class="wb-side-icon">◎</span><span class="wb-side-label">账号池</span><span class="wb-side-badge" v-if="accounts.length">{{ accounts.filter(a=>a.ok&&a.enabled!==false).length }}/{{ accounts.length }}</span></button>
      <button class="wb-side-item" title="额度" :class="{on: page==='quota'}" @click="go('quota')"><span class="wb-side-icon">◐</span><span class="wb-side-label">额度</span></button>
      <button class="wb-side-item" title="任务记录" :class="{on: page==='tasks'}" @click="go('tasks')"><span class="wb-side-icon">✓</span><span class="wb-side-label">任务记录</span></button>
      <button class="wb-side-item" title="代理" :class="{on: page==='proxy'}" @click="go('proxy')"><span class="wb-side-icon">⇄</span><span class="wb-side-label">代理</span></button>
      <button class="wb-side-item" title="接口 / MCP" :class="{on: page==='docs'}" @click="go('docs')"><span class="wb-side-icon">{}</span><span class="wb-side-label">接口 / MCP</span></button>
      <button class="wb-side-item" title="清理任务" :class="{on: page==='cleanup'}" @click="go('cleanup')"><span class="wb-side-icon">⌫</span><span class="wb-side-label">清理任务</span></button>
      <button class="wb-side-item" title="设置" :class="{on: page==='settings'}" @click="go('settings')"><span class="wb-side-icon">⚙</span><span class="wb-side-label">设置</span></button>
      <div class="wb-side-foot">
        <span class="wb-side-status" v-if="health">服务{{ health.shell==='ok' ? '运行中' : '异常' }} · 内核 {{ health.kernel }}</span>
        <el-badge v-if="update?.has_update" is-dot type="danger">
          <el-button size="small" type="warning" @click="updateDlg=true">有新版 v{{ update.latest }}</el-button>
        </el-badge>
        <span class="row">
          <el-button size="small" :loading="loading" @click="refresh">刷新</el-button>
          <el-button size="small" @click="logout">退出登录</el-button>
        </span>
      </div>
    </aside>
    <main class="wb-main" :class="{full: page==='home'}">
      <el-alert v-if="err" :title="err" type="error" show-icon style="margin-bottom:16px" @close="err=''" />


      <iframe v-if="page==='home'" class="canvas-frame" src="/canvas-pro?embed=1" title="北晨创作"></iframe>
      <quota-board v-else-if="page==='quota'" />
      <template v-else-if="page==='accounts'"><schedule-board :accounts="accounts" /><account-pool :accounts="accounts" :loading="loading" @refresh="refresh" /></template>
      <proxy-page v-else-if="page==='proxy'" :accounts="accounts" @refresh="refresh" @go="go" />
      <tasks-page v-else-if="page==='tasks'" />
      <api-docs v-else-if="page==='docs'" />
      <cleanup-panel v-else-if="page==='cleanup'" />
      <settings-page v-else-if="page==='settings'" />
    </main>
    <el-dialog v-model="updateDlg" title="本体有新版本" width="min(560px,94vw)">
      <p>当前 v{{ update?.current }} → 最新 <b>v{{ update?.latest }}</b>
        <span class="muted">{{ fmtDateTime(update?.published_at) }}</span></p>
      <pre style="white-space:pre-wrap;max-height:300px;overflow:auto;background:#1c1d23;padding:12px;border-radius:8px">{{ update?.notes || "无更新说明" }}</pre>
      <template #footer>
        <el-button @click="updateDlg=false">稍后</el-button>
        <el-button v-if="update?.url" @click="openUpdate">去 GitHub 下载</el-button>
        <el-button type="primary" :loading="updating" @click="applyUpdate">一键更新</el-button>
      </template>
    </el-dialog>
  </div>`,
};

createApp(App).use(ElementPlus).mount("#app");
