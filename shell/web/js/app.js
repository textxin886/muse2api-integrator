import { api } from "./api.js";
import BigScreen from "./components/BigScreen.js";
import AccountPool from "./components/AccountPool.js";
import CleanupPanel from "./components/CleanupPanel.js";
import QuickLinks from "./components/QuickLinks.js";
import SkillList from "./components/SkillList.js";
import ApiTest from "./components/ApiTest.js";
import TasksPage from "./components/TasksPage.js";
import MediaLibrary from "./components/MediaLibrary.js";
import ApiDocs from "./components/ApiDocs.js";
import SettingsPage from "./components/SettingsPage.js";
import KernelsPage from "./components/KernelsPage.js";

const { createApp } = Vue;
const NAV = [
  ["home", "home", "大屏总览"],
  ["canvas", "canvas", "节点画布"],
  ["accounts", "accounts", "账号池"],
  ["tasks", "tasks", "任务记录"],
  ["media", "media", "媒体库"],
  ["docs", "docs", "接口文档"],
  ["cleanup", "cleanup", "清理任务"],
  ["skills", "skills", "技能"],
  ["test", "test", "接口测试"],
  ["kernels", "kernels", "内核管理"],
  ["settings", "settings", "系统设置"],
];

const pageFromHash = () => {
  const k = location.hash.replace(/^#\/?/, "");
  return NAV.some(n => n[0] === k) ? k : "home";
};

const App = {
  components: { BigScreen, AccountPool, CleanupPanel, QuickLinks, SkillList,
    ApiTest, TasksPage, MediaLibrary, ApiDocs, SettingsPage, KernelsPage },
  data: () => ({ page: pageFromHash(), nav: NAV, health: null, accounts: [],
    loading: true, err: "", sideOpen: false }),
  async mounted() {
    addEventListener("hashchange", () => { this.page = pageFromHash(); });
    await this.refresh();
  },
  methods: {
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
  <div class="wb-layout">
    <div v-if="sideOpen" class="wb-mask" @click="sideOpen=false"></div>
    <aside class="wb-side" :class="{open: sideOpen}">
      <div class="wb-brand"><div class="wb-logo"><img class="wb-logo-img" src="assets/icons/logo.png" alt=""></div>
        <div><div class="wb-title">Muse 工作台</div>
        <div class="wb-sub">muse2api 自有封装</div></div>
      </div>
      <nav>
        <a v-for="[k,icon,label] in nav" :key="k" href="javascript:void 0"
           :class="{active: page===k}" @click="go(k)">
          <img class="wb-icon" :src="'assets/icons/'+icon+'.png'" alt="">{{ label }}</a>
        <a href="/admin" target="_blank"><img class="wb-icon" src="assets/icons/admin.png" alt="">上游管理面板</a>
      </nav>
      <div class="wb-side-foot muted">Vue 3 + Element Plus<br>upstream 未改动</div>
    </aside>
    <main class="wb-main">
      <header class="wb-header">
        <button class="wb-menu-btn" @click="sideOpen=true" aria-label="菜单"><img class="wb-icon" src="assets/icons/menu.png" alt=""></button>
        <div class="wb-page-title">{{ nav.find(n=>n[0]===page)?.[2] }}</div>
        <div class="spacer"></div>
        <el-button size="small" :loading="loading" @click="refresh">全部刷新</el-button>
      </header>
      <el-alert v-if="err" :title="err" type="error" show-icon style="margin-bottom:16px" />

      <big-screen v-if="page==='home'" />
      <iframe v-else-if="page==='canvas'" class="canvas-frame" src="canvas.html?embed=1" title="节点画布"></iframe>
      <account-pool v-else-if="page==='accounts'" :accounts="accounts" :loading="loading" @refresh="refresh" />
      <tasks-page v-else-if="page==='tasks'" />
      <media-library v-else-if="page==='media'" />
      <api-docs v-else-if="page==='docs'" />
      <cleanup-panel v-else-if="page==='cleanup'" />
      <skill-list v-else-if="page==='skills'" />
      <api-test v-else-if="page==='test'" />
      <kernels-page v-else-if="page==='kernels'" />
      <settings-page v-else-if="page==='settings'" />
    </main>
  </div>`,
};

createApp(App).use(ElementPlus).mount("#app");
