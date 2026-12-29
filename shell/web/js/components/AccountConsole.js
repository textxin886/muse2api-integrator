import { api, fmtLeft, downloadLogin } from "../api.js";
import { totalQuotaText, parseExtra, fmtTokens } from "../utils/quota.js";
import ImRail, { avatarLetter, avatarStyle, fmtBubbleTime }
  from "./ImRail.js";

// 多账号私聊控制台：左侧窄导航（消息/群聊/通讯录/代理池/同步/设置），
// 中间账号列表（搜索、智能切号、额度排序、刷新额度），右侧微信式气泡单聊。
// 每号独立会话历史互不串号；对话走协议直连真会话。
export default {
  name: "AccountConsole",
  components: { ImRail },
  data: () => ({
    tab: "chat", accounts: [], activeId: null, channels: null,
    sort: "quota", query: "", loading: false, quotaRefreshing: false,
    curId: null, histories: {}, drafts: {}, sending: false,
    globalProxy: null, keepaliveBusy: false,
  }),
  computed: {
    protocolReady() {
      return !!this.channels?.channels?.find(c => c.id === "protocol")?.available;
    },
    filtered() {
      const q = this.query.trim().toLowerCase();
      if (!q) return this.accounts;
      return this.accounts.filter(a =>
        [a.label, a.id, a.quota?.plan, a.proxy_masked]
          .some(v => String(v || "").toLowerCase().includes(q)));
    },
    cur() { return this.accounts.find(a => a.id === this.curId) || null; },
    history() { return this.histories[this.curId] || []; },
    draft: {
      get() { return this.drafts[this.curId] || ""; },
      set(v) { if (this.curId) this.drafts[this.curId] = v; },
    },
    proxyCounts() {
      const c = { individual: 0, global: 0, none: 0 };
      for (const a of this.accounts) c[a.proxy_source || "none"]++;
      return c;
    },
  },
  mounted() {
    try {
      const t = sessionStorage.getItem("im-console-tab");
      if (t) { this.tab = t; sessionStorage.removeItem("im-console-tab"); }
    } catch { /* 忽略 */ }
    this.load();
    api.proxyGet().then(r => { this.globalProxy = r; }).catch(() => {});
  },
  beforeUnmount() { clearTimeout(this._timer); },
  methods: {
    fmtLeft, totalQuotaText, avatarLetter, avatarStyle, fmtBubbleTime,
    downloadLogin,
    go(hash) { location.hash = hash; },
    onRail(key) {
      if (key === "groups") { location.hash = "groups"; return; }
      if (key === "settings") { location.hash = "settings"; return; }
      this.tab = key;
      if (key === "proxy")
        api.proxyGet().then(r => { this.globalProxy = r; }).catch(() => {});
    },
    async load() {
      this.loading = true;
      try {
        const r = await api.consoleAccounts(this.sort);
        this.accounts = r.accounts || [];
        this.activeId = r.active_account_id;
        this.channels = r.channels;
        if (!this.curId || !this.accounts.some(a => a.id === this.curId))
          this.curId = this.activeId || this.accounts[0]?.id || null;
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.loading = false; }
    },
    toggleSort() {
      this.sort = this.sort === "quota" ? "label" : "quota";
      this.load();
    },
    async smartSwitch() {
      try {
        const r = await api.consoleSwitch({ smart: true });
        this.activeId = r.active_account_id;
        this.curId = r.active_account_id;
        const a = this.accounts.find(x => x.id === r.active_account_id);
        ElementPlus.ElMessage.success(
          `已切到额度最高可用号：${a?.label || r.active_account_id}`);
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
    },
    async switchTo(a) {
      try {
        await api.consoleSwitch({ account_id: a.id });
        this.activeId = a.id;
        ElementPlus.ElMessage.success(`当前账号：${a.label || a.id}`);
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
    },
    pick(a) { this.curId = a.id; this.scrollBottom(); },
    openChat(a) { this.curId = a.id; this.tab = "chat"; this.scrollBottom(); },
    newChat() {
      if (this.curId) this.histories[this.curId] = [];
      ElementPlus.ElMessage.info("已开新对话（本页上下文清空）");
    },
    weeklyLeft(a) {
      const p = a?.quota?.weekly_used_pct;
      return typeof p === "number" ? Math.max(0, 100 - p) : null;
    },
    quotaLine(a) {
      const q = a?.quota || {};
      const parts = [];
      if (typeof q.weekly_used_pct === "number")
        parts.push(`周剩余 ${Math.max(0, 100 - q.weekly_used_pct)}%`);
      if (q.weekly_reset) parts.push(`${q.weekly_reset} 重置`);
      const extra = parseExtra(q.extra_left);
      if (extra != null) parts.push(`额外 ${fmtTokens(extra)}`);
      else if (q.extra_left) parts.push(`额外 ${q.extra_left}`);
      return parts.join(" · ") || "未读到额度，点刷新额度";
    },
    proxyLine(a) {
      const src = a.proxy_source === "individual" ? "单独代理"
        : a.proxy_source === "global" ? "全局代理" : "无代理";
      return a.proxy_masked ? `${src} · ${a.proxy_masked}` : src;
    },
    async refreshQuota() {
      if (this.quotaRefreshing) return;
      try {
        const r = await api.consoleQuotaRefresh();
        this.quotaRefreshing = true;
        ElementPlus.ElMessage.info(
          `已在后台刷新 ${r.started.length} 个账号额度`);
        this.pollQuota();
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
    },
    async pollQuota() {
      clearTimeout(this._timer);
      try {
        const { jobs } = await api.accountJobs();
        if ((jobs || []).some(j => j.kind === "quota"
            && j.status === "running")) {
          this._timer = setTimeout(() => this.pollQuota(), 3000);
          return;
        }
        this.quotaRefreshing = false;
        await this.load();
        ElementPlus.ElMessage.success("额度刷新完成");
      } catch { this.quotaRefreshing = false; }
    },
    async keepalive() {
      this.keepaliveBusy = true;
      try {
        await api.keepalive();
        ElementPlus.ElMessage.success("保活任务已启动，稍后刷新列表看状态");
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.keepaliveBusy = false; }
    },
    onEnter(e) {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this.send();
      }
    },
    scrollBottom() {
      this.$nextTick(() => {
        const el = this.$refs.msgBox;
        if (el) el.scrollTop = el.scrollHeight;
      });
    },
    async send() {
      const text = this.draft.trim();
      if (!text || this.sending || !this.cur) return;
      const id = this.cur.id;
      if (!this.histories[id]) this.histories[id] = [];
      const hist = this.histories[id];
      const prior = hist.filter(m => !m.error)
        .map(m => ({ role: m.role, content: m.content }));
      hist.push({ role: "user", content: text, at: Date.now() });
      this.drafts[id] = "";
      this.sending = true;
      this.scrollBottom();
      try {
        const r = await api.consoleChat(id, text, prior);
        hist.push({ role: "assistant", content: r.reply, at: Date.now() });
      } catch (e) {
        hist.push({ role: "assistant", content: "⚠ " + e.message,
          at: Date.now(), error: true });
      } finally {
        this.sending = false;
        this.scrollBottom();
      }
    },
  },
  template: `
  <div class="im-shell">
    <im-rail :active="tab" @select="onRail" />

    <section v-if="tab==='chat' || tab==='contacts'" class="im-list">
      <div class="im-search">
        <input v-model="query" placeholder="搜索账号、套餐、代理">
        <button class="im-icon-btn" title="刷新列表" @click="load">↻</button>
      </div>
      <div class="im-list-tools">
        <button class="im-tool" @click="smartSwitch">⚡ 智能切号</button>
        <button class="im-tool" :class="{on: sort==='quota'}"
          :title="sort==='quota' ? '当前按额度排序，点按切标签排序' : '当前按标签排序，点按切额度排序'"
          @click="toggleSort">⇅ 额度排序</button>
        <button class="im-tool" :disabled="quotaRefreshing" @click="refreshQuota">
          {{ quotaRefreshing ? '刷新中…' : '↻ 刷新额度' }}</button>
        <button class="im-tool" @click=\"go('quota')\">总览</button>
      </div>
      <div class="im-list-scroll" v-loading="loading">
        <div v-for="a in filtered" :key="a.id" class="im-acct"
             :class="{selected: a.id===curId, disabled: a.enabled===false}"
             @click="pick(a)">
          <div class="im-avatar" :style="avatarStyle(a.label || a.id)">
            {{ avatarLetter(a.label || a.id) }}
            <i class="im-dot" :class="a.ok ? 'ok' : (a.ok===false ? 'bad' : 'warn')"></i>
          </div>
          <div class="im-acct-main">
            <div class="im-acct-name">
              <b>{{ a.label || a.id }}</b>
              <span v-if="a.id===activeId" class="im-badge cur">当前</span>
              <span v-if="a.enabled===false" class="im-badge">已禁用</span>
            </div>
            <div class="im-acct-sub">
              <span>{{ a.quota?.plan || '未读套餐' }}</span>
              <span class="im-proto" :class="{off: !protocolReady}">
                ⚡{{ protocolReady ? '协议' : '协议待开通' }}</span>
            </div>
            <div class="im-quota-bar">
              <i v-if="weeklyLeft(a)!=null"
                 :style="{width: weeklyLeft(a)+'%'}"
                 :class="{low: weeklyLeft(a)<=15, mid: weeklyLeft(a)>15 && weeklyLeft(a)<=40}"></i>
            </div>
            <div class="im-acct-sub">{{ quotaLine(a) }}</div>
          </div>
        </div>
        <el-empty v-if="!filtered.length && !loading"
          :description="accounts.length ? '没有匹配的账号' : '账号池为空，先去同步页导入'" />
      </div>
    </section>

    <section v-if="tab==='chat'" class="im-chat">
      <template v-if="cur">
        <header class="im-chat-head">
          <div class="im-avatar sm" :style="avatarStyle(cur.label || cur.id)">
            {{ avatarLetter(cur.label || cur.id) }}
            <i class="im-dot" :class="cur.ok ? 'ok' : (cur.ok===false ? 'bad' : 'warn')"></i>
          </div>
          <div class="im-chat-title">
            <b>{{ cur.label || cur.id }}</b>
            <span class="im-proto" :class="{off: !protocolReady}">
              ⚡{{ protocolReady ? '协议直连' : '协议待开通' }}</span>
            <div class="muted">{{ cur.quota?.plan || '' }}
              {{ cur.quota?.plan ? '·' : '' }} {{ totalQuotaText(cur) }}
              <template v-if="cur.quota?.weekly_reset">
                · {{ cur.quota.weekly_reset }} 重置</template></div>
          </div>
          <div class="im-head-actions">
            <el-button v-if="cur.id!==activeId" size="small"
              @click="switchTo(cur)">切到此号</el-button>
            <el-button size="small" @click="newChat">新对话</el-button>
          </div>
        </header>
        <el-alert v-if="!protocolReady" type="warning" show-icon
          :closable="false" title="协议直连验收接入中，开通后此号走独立真会话聊天" />
        <div ref="msgBox" class="im-msgs">
          <div v-if="!history.length" class="im-empty-card">
            <b>{{ cur.label || cur.id }} 单聊已就绪</b>
            <p>每个账号独立会话、独立代理，互不串号。
              在下方发消息即可，Enter 发送、Shift+Enter 换行。</p>
          </div>
          <div v-for="(m,i) in history" :key="i" class="im-row"
               :class="m.role==='user' ? 'me' : 'peer'">
            <div v-if="m.role!=='user'" class="im-avatar sm"
                 :style="avatarStyle(cur.label || cur.id)">
              {{ avatarLetter(cur.label || cur.id) }}</div>
            <div class="im-bubble-wrap">
              <div class="im-bubble-meta">
                {{ m.role==='user' ? '我' : (cur.label || cur.id) }}
                · {{ fmtBubbleTime(m.at) }}</div>
              <div class="im-bubble" :class="{err: m.error}">{{ m.content }}</div>
            </div>
            <div v-if="m.role==='user'" class="im-avatar sm me">我</div>
          </div>
          <div v-if="sending" class="im-row peer">
            <div class="im-avatar sm" :style="avatarStyle(cur.label || cur.id)">
              {{ avatarLetter(cur.label || cur.id) }}</div>
            <div class="im-bubble typing"><i></i><i></i><i></i></div>
          </div>
        </div>
        <footer class="im-composer">
          <textarea v-model="draft" rows="2" @keydown="onEnter"
            :placeholder="'给 ' + (cur.label || cur.id) + ' 发消息（Enter 发送，Shift+Enter 换行）'"></textarea>
          <button class="im-send green" :disabled="sending || !draft.trim()"
            @click="send">{{ sending ? '回复中' : '发送' }}</button>
        </footer>
      </template>
      <el-empty v-else description="先在左侧选一个账号" />
    </section>

    <section v-else-if="tab==='contacts'" class="im-chat im-detail">
      <template v-if="cur">
        <div class="im-detail-head">
          <div class="im-avatar lg" :style="avatarStyle(cur.label || cur.id)">
            {{ avatarLetter(cur.label || cur.id) }}
            <i class="im-dot" :class="cur.ok ? 'ok' : (cur.ok===false ? 'bad' : 'warn')"></i>
          </div>
          <div>
            <h3>{{ cur.label || cur.id }}
              <span v-if="cur.id===activeId" class="im-badge cur">当前账号</span></h3>
            <div class="muted">{{ cur.quota?.plan || '未读套餐' }} ·
              {{ cur.ok ? '在线' : (cur.ok===false ? '异常' : '未检测') }} ·
              <span class="im-proto" :class="{off: !protocolReady}">
                ⚡{{ protocolReady ? '协议直连' : '协议待开通' }}</span></div>
          </div>
        </div>
        <div class="kv"><span>总额度</span><b>{{ totalQuotaText(cur) }}</b></div>
        <div class="kv"><span>周额度</span><span>{{ quotaLine(cur) }}</span></div>
        <div class="kv"><span>代理</span><span>{{ proxyLine(cur) }}</span></div>
        <div class="kv"><span>会话租约剩</span>
          <span>{{ fmtLeft(cur.vml_expires_at || cur.expires_at) }}</span></div>
        <div class="kv"><span>免密令牌剩</span>
          <span>{{ fmtLeft(cur.onetap_expires_at) }}</span></div>
        <div class="im-detail-actions">
          <el-button type="primary" @click="openChat(cur)">发消息</el-button>
          <el-button :disabled="cur.id===activeId"
            @click="switchTo(cur)">切到此号</el-button>
          <el-button @click=\"go('accounts')\">账号池管理</el-button>
        </div>
      </template>
      <el-empty v-else description="左侧选一个账号看详情" />
    </section>

    <section v-else-if="tab==='proxy'" class="im-chat im-detail wide">
      <h3 class="im-pane-title">代理池</h3>
      <div class="stat-grid im-proxy-stats">
        <div class="wb-card stat"><div class="stat-num">{{ proxyCounts.individual }}</div>
          <div class="stat-label">单独代理账号</div></div>
        <div class="wb-card stat"><div class="stat-num">{{ proxyCounts.global }}</div>
          <div class="stat-label">跟随全局代理</div></div>
        <div class="wb-card stat"><div class="stat-num">{{ proxyCounts.none }}</div>
          <div class="stat-label">无代理直连</div></div>
      </div>
      <div class="kv"><span>全局代理</span>
        <b>{{ globalProxy?.has_global ? globalProxy.global_masked : '未设置' }}</b></div>
      <p class="muted">每号可绑单独代理，没绑的跟随全局代理。
        改代理在账号池里操作（保存前会真连验证，不通不保存）。</p>
      <div class="im-proxy-rows">
        <div v-for="a in accounts" :key="a.id" class="kv">
          <span><i class="dot" :class="a.ok ? 'ok' : (a.ok===false ? 'bad' : 'warn')"></i>
            {{ a.label || a.id }}</span>
          <span class="muted">{{ proxyLine(a) }}</span>
        </div>
        <el-empty v-if="!accounts.length" description="账号池为空" />
      </div>
      <div class="im-detail-actions">
        <el-button type="primary" @click=\"go('accounts')\">
          去账号池改代理</el-button>
        <el-button @click="load">刷新</el-button>
      </div>
    </section>

    <section v-else-if="tab==='sync'" class="im-chat im-detail wide">
      <h3 class="im-pane-title">同步</h3>
      <p>账号通过登录器同步进账号池：在登录器里登录后自动同步，
        也可以在账号池里手动导入。同步过来的账号会立刻出现在
        消息 / 通讯录列表里，额度点「刷新额度」后台拉取。</p>
      <div class="kv"><span>当前账号数</span><b>{{ accounts.length }}</b></div>
      <div class="kv"><span>在线账号</span>
        <b>{{ accounts.filter(a => a.ok).length }}</b></div>
      <div class="im-detail-actions">
        <el-button type="primary" @click=\"go('accounts')\">
          去账号池导入 / 同步</el-button>
        <el-button @click="downloadLogin">下载账号登录器</el-button>
        <el-button :loading="keepaliveBusy" @click="keepalive">一键保活</el-button>
        <el-button :loading="loading" @click="load">刷新账号列表</el-button>
      </div>
    </section>
  </div>`,
};
