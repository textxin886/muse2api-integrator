import { api, fmtLeft } from "../api.js";
import { totalQuotaText } from "../utils/quota.js";

// 多账号隔离视图：每号独立卡片（状态/额度/代理/会话），智能切号、额度排序、单号聊天。
// 通道只按协议直连设计；协议内核未接入时聊天明确提示待开通，不走无头。
export default {
  name: "AccountConsole",
  data: () => ({ accounts: [], activeId: null, channels: null, sort: "quota",
    loading: false, chatShow: false, cur: null, draft: "", history: [],
    sending: false }),
  computed: {
    protocolReady() {
      return !!this.channels?.channels?.find(c => c.id === "protocol")?.available;
    },
  },
  mounted() { this.load(); },
  methods: {
    fmtLeft, totalQuotaText,
    async load() {
      this.loading = true;
      try {
        const r = await api.consoleAccounts(this.sort);
        this.accounts = r.accounts || [];
        this.activeId = r.active_account_id;
        this.channels = r.channels;
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.loading = false; }
    },
    async smartSwitch() {
      try {
        const r = await api.consoleSwitch({ smart: true });
        this.activeId = r.active_account_id;
        const a = this.accounts.find(x => x.id === r.active_account_id);
        ElementPlus.ElMessage.success(`已切到额度最高可用号：${a?.label || r.active_account_id}`);
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
    },
    async switchTo(a) {
      try {
        await api.consoleSwitch({ account_id: a.id });
        this.activeId = a.id;
        ElementPlus.ElMessage.success(`当前账号：${a.label || a.id}`);
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
    },
    openChat(a) {
      this.cur = a; this.history = []; this.draft = ""; this.chatShow = true;
    },
    async send() {
      const text = this.draft.trim();
      if (!text || this.sending) return;
      this.sending = true;
      this.history.push({ role: "user", content: text });
      this.draft = "";
      try {
        const r = await api.consoleChat(this.cur.id, text,
          this.history.slice(0, -1));
        this.history.push({ role: "assistant", content: r.reply });
      } catch (e) {
        this.history.push({ role: "assistant", content: "⚠ " + e.message });
      } finally { this.sending = false; }
    },
  },
  template: `
  <div>
    <div class="wb-card">
      <h3>多账号控制台
        <el-tag size="small" :type="protocolReady ? 'success' : 'warning'">
          协议直连{{ protocolReady ? '已接入' : '验收接入中' }}</el-tag>
        <span class="more">
          <el-select v-model="sort" size="small" style="width:130px" @change="load">
            <el-option label="额度排序" value="quota" />
            <el-option label="标签排序" value="label" />
          </el-select>
          <el-button size="small" type="primary" @click="smartSwitch">智能切号</el-button>
          <el-button size="small" :loading="loading" @click="load">刷新</el-button>
        </span>
      </h3>
      <div class="muted" style="margin-bottom:12px">
        每号独立会话与代理，互不串号；智能切号切到剩余额度最高的可用号。
        对话走协议直连真会话{{ protocolReady ? '' : '，协议内核开通后即可单号聊天' }}。</div>
      <div class="acct-grid">
        <div v-for="a in accounts" :key="a.id" class="acct-card"
             :class="{active: a.id===activeId}">
          <div class="acct-head">
            <b>{{ a.label || a.id }}</b>
            <el-tag v-if="a.id===activeId" type="primary" size="small">当前</el-tag>
            <el-tag :type="a.ok?'success':(a.ok===false?'danger':'warning')" size="small">
              {{ a.ok ? '在线' : (a.ok===false ? '异常' : '未检测') }}</el-tag>
            <el-tag v-if="a.enabled===false" type="info" size="small">已禁用</el-tag>
          </div>
          <div class="muted">{{ a.quota?.plan || '' }}</div>
          <div class="acct-quota"><b>{{ totalQuotaText(a) }}</b></div>
          <el-progress v-if="a.quota?.weekly_used_pct!=null"
            :percentage="Math.min(100,a.quota.weekly_used_pct)"
            :status="a.quota.weekly_used_pct>85?'exception':(a.quota.weekly_used_pct>60?'warning':'success')" />
          <div class="muted">
            代理：{{ a.proxy_source==='individual' ? '单独' : (a.proxy_source==='global' ? '全局' : '无') }}
            <span v-if="a.proxy_masked">{{ a.proxy_masked }}</span></div>
          <div class="muted">会话租约剩 {{ fmtLeft(a.vml_expires_at || a.expires_at) }}
            · 免密令牌剩 {{ fmtLeft(a.onetap_expires_at) }}</div>
          <div class="acct-actions">
            <el-button size="small" :disabled="a.id===activeId" @click="switchTo(a)">切到此号</el-button>
            <el-button size="small" type="primary" plain @click="openChat(a)">单号聊天</el-button>
          </div>
        </div>
        <el-empty v-if="!accounts.length && !loading" description="账号池为空，先去账号池导入" />
      </div>
    </div>

    <el-drawer v-model="chatShow" :title="'单号聊天 · '+(cur?.label||'')" size="min(560px,94vw)">
      <el-alert v-if="!protocolReady" type="warning" show-icon :closable="false"
        title="协议直连验收接入中，开通后此号走独立真会话聊天" style="margin-bottom:12px" />
      <div class="chat-log">
        <div v-for="(m,i) in history" :key="i" class="chat-msg" :class="m.role">
          <div class="chat-role">{{ m.role==='user' ? '我' : (cur?.label||'账号') }}</div>
          <div class="chat-body">{{ m.content }}</div>
        </div>
        <div v-if="sending" class="muted">回复中…</div>
      </div>
      <div class="chat-input">
        <el-input v-model="draft" type="textarea" :rows="3"
          placeholder="发给这个账号（独立会话上下文）" @keyup.enter.exact.prevent="send" />
        <el-button type="primary" :loading="sending" @click="send">发送</el-button>
      </div>
    </el-drawer>
  </div>`,
};
