import { api, fmtDateTime } from "./api.js";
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
import LoginPage from "./components/LoginPage.js";
import HomeStudio from "./components/HomeStudio.js";
import ProxyPage from "./components/ProxyPage.js";
import AssistantPage from "./components/AssistantPage.js";
import ExternalPoolsPage from "./components/ExternalPoolsPage.js";
import ScheduleBoard from "./components/ScheduleBoard.js";

const { createApp } = Vue;
// 路由表：[内部key, 侧栏图标, 名称]。规范 hash 为 #/<key>（首页 #/），
// 旧 hash #<key> 与旧别名（见 ALIAS）继续兼容，跳转时统一写规范形式。
const NAV = [
  ["home", "home", "首页"],
  ["accounts", "accounts", "账号池"],
  ["quota", "receipt", "额度看板"],
  ["chat", "rocket", "聊天"],
  ["docs", "docs", "接口文档"],
  ["proxy", "health", "代理"],
  ["tasks", "tasks", "任务记录"],
  ["media", "media", "媒体库"],
  ["cleanup", "cleanup", "清理任务"],
  ["assistant", "rocket", "小助理"],
  ["external", "media", "豆包/Dola"],
  ["settings", "settings", "设置"],
];
const ALIAS = {
  console: "chat",        // 旧「多账号控制台」= 私聊
  skills: "home", skill: "home", kernels: "home",  // 内核/技能已下线（全自研）
  overview: "home", bigscreen: "home", dashboard: "home",
  canvas: "home", groups: "chat", group: "chat", api: "docs", im: "chat", private: "chat",
};
const hashOf = (k) => (k === "home" ? "#/" : "#/" + k);
// 聊天页内切换：#/chat 私聊，旧 #/groups（及 #/group）直达群聊页签
const chatTabFromHash = () => {
  const k = location.hash.replace(/^#\/?/, "").split(/[/?]/)[0];
  return (k === "groups" || k === "group") ? "groups" : "chat";
};
const pageFromHash = () => {
  const k = location.hash.replace(/^#\/?/, "").split(/[/?]/)[0];
  if (!k) return "home";
  const key = ALIAS[k] || k;
  return NAV.some(n => n[0] === key) ? key : "home";
};

const App = {
  components: { AccountPool, AccountConsole, QuotaBoard, GroupChat, CleanupPanel, QuickLinks,
    TasksPage, MediaLibrary, ApiDocs, SettingsPage, LoginPage, HomeStudio, ProxyPage, AssistantPage, ExternalPoolsPage, ScheduleBoard },
  data: () => ({ page: pageFromHash(), nav: NAV, health: null, accounts: [],
    loading: true, err: "", update: null, updateDlg: false, authErr: "",
    authChecked: false, needSetup: false, authed: false, updating: false, summary: null, chatTab: chatTabFromHash() }),
  async mounted() {
    addEventListener("hashchange", () => { this.page = pageFromHash(); this.chatTab = chatTabFromHash(); });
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
      if (k === "groups" || k === "group") this.chatTab = "groups";
      else if (k === "chat") this.chatTab = "chat";
      const key = ALIAS[k] || k;
      this.page = NAV.some(n => n[0] === key) ? key : "home";
      // 用 location.hash 写入规范路由（#/xxx），可分享/可前进后退；
      // hashchange 会再同步一次 page，结果一致。
      const target = (this.page === "chat" && this.chatTab === "groups")
        ? "#/groups" : hashOf(this.page);
      if (location.hash !== target) location.hash = target;
      window.scrollTo({ top: 0 });
    },
    switchChat(tab) { this.go(tab === "groups" ? "groups" : "chat"); },
    openCanvasPro() { location.href = "/canvas-pro"; },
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
    <aside class="wb-side">
      <div class="wb-side-brand"><img src="assets/icons/logo.png" alt="">Muse 工作台</div>
      <div class="wb-side-group">创作</div>
      <button class="wb-side-item" :class="{on: page==='home'}" @click="go('home')">创作台</button>
      <button class="wb-side-item" @click="openCanvasPro">无限画布</button>
      <button class="wb-side-item" :class="{on: page==='chat'}" @click="go('chat')">聊天<span class="wb-side-badge">单聊/群聊</span></button>
      <button class="wb-side-item" :class="{on: page==='media'}" @click="go('media')">素材 / 媒体库</button>
      <button class="wb-side-item" :class="{on: page==='assistant'}" @click="go('assistant')">小助理</button>
      <button class="wb-side-item" :class="{on: page==='external'}" @click="go('external')">豆包 / Dola</button>
      <div class="wb-side-group">管理</div>
      <button class="wb-side-item" :class="{on: page==='accounts'}" @click="go('accounts')">账号池<span class="wb-side-badge" v-if="accounts.length">{{ accounts.filter(a=>a.ok&&a.enabled!==false).length }}/{{ accounts.length }}</span></button>
      <button class="wb-side-item" :class="{on: page==='quota'}" @click="go('quota')">额度</button>
      <button class="wb-side-item" :class="{on: page==='tasks'}" @click="go('tasks')">任务记录</button>
      <button class="wb-side-item" :class="{on: page==='proxy'}" @click="go('proxy')">代理</button>
      <button class="wb-side-item" :class="{on: page==='docs'}" @click="go('docs')">接口 / MCP</button>
      <button class="wb-side-item" :class="{on: page==='cleanup'}" @click="go('cleanup')">清理任务</button>
      <button class="wb-side-item" :class="{on: page==='settings'}" @click="go('settings')">设置</button>
      <div class="wb-side-foot">
        <span class="wb-side-status" v-if="health">服务{{ health.shell==='ok' ? '运行中' : '异常' }} · 内核 {{ health.kernel }}</span>
        <span class="row">
          <el-button size="small" :loading="loading" @click="refresh">刷新</el-button>
          <el-button size="small" @click="logout">退出登录</el-button>
        </span>
      </div>
    </aside>
    <main class="wb-main" :class="{ full: page==='chat' }">
      <header v-if="page!=='home'" class="wb-header">
        <button v-if="page!=='home'" class="wb-home-btn" @click="go('home')" aria-label="返回首页">⌂ 首页</button>
        <div class="wb-page-title">{{ nav.find(n=>n[0]===page)?.[2] }}</div>
        <div class="spacer"></div>
        <el-badge v-if="update?.has_update" is-dot type="danger">
          <el-button size="small" type="warning" @click="updateDlg=true">有新版 v{{ update.latest }}</el-button>
        </el-badge>
        <el-button size="small" :loading="loading" @click="refresh">全部刷新</el-button>
        <el-button size="small" @click="logout">退出登录</el-button>
      </header>
      <el-alert v-if="err" :title="err" type="error" show-icon style="margin-bottom:16px" @close="err=''" />

      <nav v-if="page!=='home' && page!=='chat'" class="wb-crumb" aria-label="面包屑">
        <a href="#/" @click.prevent="go('home')">首页</a>
        <span class="sep">/</span>
        <span class="cur">{{ nav.find(n=>n[0]===page)?.[2] }}</span>
        <el-button class="back" size="small" @click="go('home')">← 返回首页</el-button>
      </nav>

      <home-studio v-if="page==='home'" :accounts="accounts" :health="health"
                   :summary="summary" @go="go" />
      <template v-else-if="page==='chat'">
        <div class="chat-tabs" role="tablist" aria-label="私聊群聊切换">
          <button type="button" role="tab" :aria-selected="chatTab==='chat'"
                  :class="{ on: chatTab==='chat' }" @click="switchChat('chat')">私聊</button>
          <button type="button" role="tab" :aria-selected="chatTab==='groups'"
                  :class="{ on: chatTab==='groups' }" @click="switchChat('groups')">群聊</button>
        </div>
        <account-console v-if="chatTab==='chat'" />
        <group-chat v-else />
      </template>
      <quota-board v-else-if="page==='quota'" />
      <template v-else-if="page==='accounts'"><schedule-board :accounts="accounts" /><account-pool :accounts="accounts" :loading="loading" @refresh="refresh" /></template>
      <proxy-page v-else-if="page==='proxy'" :accounts="accounts" @refresh="refresh" @go="go" />
      <tasks-page v-else-if="page==='tasks'" />
      <media-library v-else-if="page==='media'" />
      <api-docs v-else-if="page==='docs'" />
      <cleanup-panel v-else-if="page==='cleanup'" />
      <assistant-page v-else-if="page==='assistant'" />
      <external-pools-page v-else-if="page==='external'" />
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
