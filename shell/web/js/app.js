import { api, fmtDateTime } from "./api.js";
import BigScreen from "./components/BigScreen.js";
import AccountPool from "./components/AccountPool.js";
import AccountConsole from "./components/AccountConsole.js";
import QuotaBoard from "./components/QuotaBoard.js";
import GroupChat from "./components/GroupChat.js";
import CleanupPanel from "./components/CleanupPanel.js";
import QuickLinks from "./components/QuickLinks.js";
import TasksPage from "./components/TasksPage.js";
import MediaLibrary from "./components/MediaLibrary.js";
import ApiDocs from "./components/ApiDocs.js";
import SettingsPage from "./components/SettingsPage.js";
import KernelsPage from "./components/KernelsPage.js";
import LoginPage from "./components/LoginPage.js";

const { createApp } = Vue;
const NAV = [
  ["home", "home", "大屏总览"],
  ["canvas", "canvas", "节点画布"],
  ["console", "accounts", "多账号控制台"],
  ["quota", "receipt", "额度看板"],
  ["groups", "tasks", "群聊派活"],
  ["accounts", "accounts", "账号池"],
  ["tasks", "tasks", "任务记录"],
  ["media", "media", "媒体库"],
  ["docs", "docs", "接口文档"],
  ["cleanup", "cleanup", "清理任务"],
  ["kernels", "kernels", "内核管理"],
  ["settings", "settings", "系统设置"],
];

const pageFromHash = () => {
  const k = location.hash.replace(/^#\/?/, "");
  if (k === "skills") return "kernels";  // 技能已合并进内核管理分类
  return NAV.some(n => n[0] === k) ? k : "home";
};

const App = {
  components: { BigScreen, AccountPool, AccountConsole, QuotaBoard, GroupChat, CleanupPanel, QuickLinks,
    TasksPage, MediaLibrary, ApiDocs, SettingsPage, KernelsPage, LoginPage },
  data: () => ({ page: pageFromHash(), nav: NAV, health: null, accounts: [],
    loading: true, err: "", sideOpen: false, update: null, updateDlg: false,
    authChecked: false, needSetup: false, authed: false, updating: false }),
  async mounted() {
    addEventListener("hashchange", () => { this.page = pageFromHash(); });
    try {
      const st = await api.authStatus();
      this.needSetup = !st.has_password;
      this.authed = !!st.authed;
    } catch { this.needSetup = false; this.authed = false; }
    this.authChecked = true;
    if (this.authed) await this.enter();
  },
  methods: {
    fmtDateTime,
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
    },
    go(k) {
      this.page = k; this.sideOpen = false;
      history.replaceState(null, "", "#" + k);
    },
    async refresh() {
      this.loading = true; this.err = "";
      try {
        const [h, a] = await Promise.all([api.health(), api.accounts()]);
        this.health = h; this.accounts = a.accounts || [];
      } catch (e) { this.err = "数据加载失败：" + e.message; }
      finally { this.loading = false; }
    },
  },
  template: `
  <div v-if="!authChecked" class="login-wrap"><div class="muted">加载中…</div></div>
  <login-page v-else-if="!authed" :need-setup="needSetup" @authed="enter" />
  <div v-else class="wb-layout">
    <div v-if="sideOpen" class="wb-mask" @click="sideOpen=false"></div>
    <aside class="wb-side" :class="{open: sideOpen}">
      <div class="wb-brand"><div class="wb-logo"><img class="wb-logo-img" src="assets/icons/logo.png" alt=""></div>
        <div><div class="wb-title">Muse 工作台</div>
        </div>
      </div>
      <nav>
        <a v-for="[k,icon,label] in nav" :key="k" href="javascript:void 0"
           :class="{active: page===k}" @click="go(k)">
          <img class="wb-icon" :src="'assets/icons/'+icon+'.png'" alt="">{{ label }}</a>
      </nav>
      <div class="wb-side-foot muted">Vue 3 + Element Plus<br>upstream 未改动<br v-if="update">本体 v{{ update?.current }}</div>
    </aside>
    <main class="wb-main">
      <header class="wb-header">
        <button class="wb-menu-btn" @click="sideOpen=true" aria-label="菜单"><img class="wb-icon" src="assets/icons/menu.png" alt=""></button>
        <div class="wb-page-title">{{ nav.find(n=>n[0]===page)?.[2] }}</div>
        <div class="spacer"></div>
        <el-badge v-if="update?.has_update" is-dot type="danger">
          <el-button size="small" type="warning" @click="updateDlg=true">有新版 v{{ update.latest }}</el-button>
        </el-badge>
        <el-button size="small" :loading="loading" @click="refresh">全部刷新</el-button>
        <el-button size="small" @click="logout">退出登录</el-button>
      </header>
      <el-alert v-if="err" :title="err" type="error" show-icon style="margin-bottom:16px" />

      <big-screen v-if="page==='home'" />
      <iframe v-else-if="page==='canvas'" class="canvas-frame" src="canvas.html?embed=1" title="节点画布"></iframe>
      <account-console v-else-if="page==='console'" />
      <quota-board v-else-if="page==='quota'" />
      <group-chat v-else-if="page==='groups'" />
      <account-pool v-else-if="page==='accounts'" :accounts="accounts" :loading="loading" @refresh="refresh" />
      <tasks-page v-else-if="page==='tasks'" />
      <media-library v-else-if="page==='media'" />
      <api-docs v-else-if="page==='docs'" />
      <cleanup-panel v-else-if="page==='cleanup'" />
      <kernels-page v-else-if="page==='kernels'" />
      <settings-page v-else-if="page==='settings'" />
    </main>
    <el-dialog v-model="updateDlg" title="本体有新版本" width="min(560px,94vw)">
      <p>当前 v{{ update?.current }} → 最新 <b>v{{ update?.latest }}</b>
        <span class="muted">{{ fmtDateTime(update?.published_at) }}</span></p>
      <pre style="white-space:pre-wrap;max-height:300px;overflow:auto;background:#f5f7fa;padding:12px;border-radius:8px">{{ update?.notes || "无更新说明" }}</pre>
      <template #footer>
        <el-button @click="updateDlg=false">稍后</el-button>
        <el-button @click="window.open(update.url,'_blank')">去 GitHub 下载</el-button>
        <el-button type="primary" :loading="updating" @click="applyUpdate">一键更新</el-button>
      </template>
    </el-dialog>
  </div>`,
};

createApp(App).use(ElementPlus).mount("#app");
