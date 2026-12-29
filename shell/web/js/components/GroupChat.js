import { api } from "../api.js";
import { normMedia, mediaCmdPrompt, readImageAttachments }
  from "../utils/media.js";
import ImRail, { avatarLetter, avatarStyle, fmtBubbleTime, goConsoleTab }
  from "./ImRail.js";

// 多账号群聊：左侧群列表，右侧成员条 + 气泡消息流。
// 四种协作模式：并行 / 评审流 / A2A 接力（上限跳数）/ 指挥官；
// @ 成员点名只派给指定成员，不 @ 全员参与；沉淀本轮结论由指挥官汇总。
const MODES = [
  ["parallel", "并行", "被 @ 的成员同时作答，互不可见；不 @ 全员并行。"],
  ["review", "评审流", "成员按顺序接力，后一位评审前面的方案并给出改进版。"],
  ["relay", "A2A接力", "成员回复里 @ 到谁，谁就自动接下一跳，到上限或没人被 @ 就停。"],
  ["commander", "指挥官", "第一个被 @ 的成员（没 @ 则第一个成员）先拆解分工，其余执行，最后指挥官汇总结论。"],
];
const MODE_LABEL = Object.fromEntries(MODES.map(([k, v]) => [k, v]));

export default {
  name: "GroupChat",
  components: { ImRail },
  data: () => ({
    groups: [], accounts: [], curId: null, tasks: [], channels: null,
    query: "", drafts: {}, mode: "parallel", relayLimit: 2,
    mentions: {}, sendingGid: null, concludingGid: null, attachMap: {},
    atDismissed: false, saving: false, topicBusy: false,
    dlgShow: false, dlgMode: "create", dlgId: null,
    form: { name: "", memberIds: [], roles: {} },
    topicMarks: {},
  }),
  computed: {
    protocolReady() {
      return !!this.channels?.channels?.find(c => c.id === "protocol")?.available;
    },
    cur() { return this.groups.find(g => g.id === this.curId) || null; },
    // 草稿 / @点名 / 附件按群隔离，切群不串；发送中只锁当前群
    draft: {
      get() { return this.drafts[this.curId] || ""; },
      set(v) { if (this.curId) this.drafts[this.curId] = v; },
    },
    mentionIds: {
      get() { return this.mentions[this.curId] || []; },
      set(v) { if (this.curId) this.mentions[this.curId] = v; },
    },
    attachments: {
      get() { return this.attachMap[this.curId] || []; },
      set(v) { if (this.curId) this.attachMap[this.curId] = v; },
    },
    sending() { return this.sendingGid === this.curId && !!this.curId; },
    concluding() {
      return this.concludingGid === this.curId && !!this.curId;
    },
    filteredGroups() {
      const q = this.query.trim().toLowerCase();
      if (!q) return this.groups;
      return this.groups.filter(g =>
        String(g.name || "").toLowerCase().includes(q)
        || (g.members || []).some(m =>
          String(m.label || "").toLowerCase().includes(q)));
    },
    groupTasks() {
      return this.tasks.filter(t => t.group_id === this.curId)
        .sort((a, b) => (Number(a.created_at) || 0)
          - (Number(b.created_at) || 0));
    },
    running() { return this.groupTasks.some(t => t.status === "running"); },
    modeHint() { return MODES.find(m => m[0] === this.mode)?.[2] || ""; },
    modes() { return MODES; },
    // 输入框里正在打 @xxx 时的成员候选
    atCandidates() {
      if (this.atDismissed) return [];
      const m = this.draft.match(/@([^\s@]*)$/);
      if (!m || !this.cur) return [];
      return this.cur.members.filter(x =>
        String(x.label).toLowerCase().includes(m[1].toLowerCase()));
    },
    lastRound() {
      return [...this.groupTasks].reverse().find(t =>
        t.status === "done" && t.kind !== "conclude"
        && (t.replies || []).some(r => r.status === "done"));
    },
  },
  watch: {
    curId: "saveState", mode: "saveState", relayLimit: "saveState",
    query: "saveState",
    drafts: { handler: "saveState", deep: true },
    mentions: { handler: "saveState", deep: true },
    draft(v) {
      this.atDismissed = false;
      // 手工删掉输入框里的 @成员 时，点名状态跟着取消，不会在发送时又被加回去
      if (!this.cur || !this._atTextIds?.size) return;
      for (const id of [...this._atTextIds]) {
        const m = this.cur.members.find(x => x.account_id === id);
        if (!m || !v.includes("@" + m.label)) {
          this._atTextIds.delete(id);
          this.mentionIds = this.mentionIds.filter(x => x !== id);
        }
      }
    },
  },
  mounted() {
    this._dead = false;
    this._atTextIds = new Set();
    try {
      const st = JSON.parse(localStorage.getItem("im-group-state-v1") || "{}");
      if (st.curId) this.curId = st.curId;
      if (MODES.some(m => m[0] === st.mode)) this.mode = st.mode;
      if ([1, 2, 3].includes(st.relayLimit)) this.relayLimit = st.relayLimit;
      if (typeof st.query === "string") this.query = st.query;
      if (st.drafts && typeof st.drafts === "object") this.drafts = st.drafts;
      if (st.mentions && typeof st.mentions === "object")
        this.mentions = st.mentions;
    } catch { /* 忽略 */ }
    this.load();
  },
  beforeUnmount() { this._dead = true; clearTimeout(this._timer); },
  methods: {
    avatarLetter, avatarStyle, fmtBubbleTime,
    mediaOf: normMedia,
    saveState() {
      try {
        localStorage.setItem("im-group-state-v1", JSON.stringify({
          curId: this.curId, mode: this.mode, relayLimit: this.relayLimit,
          query: this.query, drafts: this.drafts, mentions: this.mentions }));
      } catch { /* 忽略 */ }
    },
    nearBottom() {
      const el = this.$refs.msgBox;
      return !el || el.scrollHeight - el.scrollTop - el.clientHeight < 140;
    },
    replyText(r) {
      if (r.status === "done")
        return r.reply || (normMedia(r.media).length ? "" : "（无内容）");
      return "⚠ " + (r.error || "执行失败");
    },
    modeLabel: (m) => MODE_LABEL[m] || m,
    onRail(key) {
      if (key === "groups") return;
      if (key === "settings") { location.hash = "settings"; return; }
      goConsoleTab(key === "chat" ? "chat" : key);
    },
    accountOf(member) {
      return this.accounts.find(a => a.id === member.account_id) || null;
    },
    memberDot(member) {
      const a = this.accountOf(member);
      return a?.ok ? "ok" : (a?.ok === false ? "bad" : "warn");
    },
    lastPreview(g) {
      const t = this.tasks.filter(x => x.group_id === g.id)
        .sort((a, b) => (Number(b.created_at) || 0)
          - (Number(a.created_at) || 0))[0];
      if (t) {
        const r = [...(t.replies || [])].reverse()
          .find(x => x.status === "done");
        return r ? `${r.label || ""}：${String(r.reply || "").slice(0, 40)}`
          : (t.status === "running" ? "成员执行中…"
            : String(t.message || "").slice(0, 40));
      }
      const h = (g.history || []).slice(-1)[0];
      return h ? String(h.message || "").slice(0, 40)
        : `${(g.members || []).length} 位成员 · 点击开始群聊`;
    },
    lastTime(g) {
      const t = this.tasks.filter(x => x.group_id === g.id)
        .sort((a, b) => (Number(b.created_at) || 0)
          - (Number(a.created_at) || 0))[0];
      return t ? fmtBubbleTime(t.created_at) : "";
    },
    async load(scroll = true) {
      const seq = (this._loadSeq = (this._loadSeq || 0) + 1);
      const [g, a, t, ch] = await Promise.allSettled([
        api.consoleGroups(), api.consoleAccounts("quota"),
        api.consoleTasks(), api.consoleChannels()]);
      if (seq !== this._loadSeq || this._dead) return;
      const errs = [];
      if (g.status === "fulfilled")
        this.groups = (g.value.groups || []).filter(x => x && x.id)
          .map(x => ({ ...x, name: x.name || "未命名群",
            members: (x.members || []).filter(m => m && m.account_id),
            history: x.history || [] }));
      else errs.push("群列表：" + g.reason.message);
      if (a.status === "fulfilled")
        this.accounts = (a.value.accounts || []).filter(x => x && x.id);
      else errs.push("账号列表：" + a.reason.message);
      if (t.status === "fulfilled")
        this.tasks = (t.value.tasks || []).filter(x => x && x.id)
          .map(x => ({ ...x, replies: x.replies || [],
            message: x.message || "" }));
      else errs.push("任务记录：" + t.reason.message);
      if (ch.status === "fulfilled") this.channels = ch.value;
      if (errs.length)
        ElementPlus.ElMessage.error("部分数据加载失败（" + errs.join("；") + "）");
      if (!this.curId || !this.groups.some(x => x.id === this.curId))
        this.curId = this.groups[0]?.id || null;
      this.pruneMentions();
      if (this.tasks.some(x => x.status === "running")) this.poll();
      if (scroll) this.scrollBottom();
    },
    pruneMentions() {
      // 成员被移出群后，清掉失效的 @ 点名，避免「全体成员」状态对不上
      if (!this.cur) return;
      const ids = new Set(this.cur.members.map(m => m.account_id));
      const kept = this.mentionIds.filter(id => ids.has(id));
      if (kept.length !== this.mentionIds.length) this.mentionIds = kept;
    },
    pick(g) {
      this.curId = g.id;
      this._atTextIds = new Set();
      this.pruneMentions();
      this.scrollBottom();
    },
    openCreate() {
      this.dlgMode = "create";
      this.dlgId = null;
      this.form = { name: "", memberIds: [], roles: {} };
      this.dlgShow = true;
      if (!this.accounts.length)
        ElementPlus.ElMessage.warning("账号池为空，先去同步页导入账号再建群");
    },
    openEdit(g) {
      this.dlgMode = "edit";
      this.dlgId = g.id;
      this.form = {
        name: g.name,
        memberIds: g.members.map(m => m.account_id),
        roles: Object.fromEntries(
          g.members.map(m => [m.account_id, m.role || ""])),
      };
      this.dlgShow = true;
    },
    async saveGroup() {
      if (this.saving) return;
      const name = this.form.name.trim();
      if (!name) {
        ElementPlus.ElMessage.warning("请先填群名");
        return;
      }
      const members = this.accounts
        .filter(a => this.form.memberIds.includes(a.id))
        .map(a => ({ account_id: a.id, label: a.label || a.id,
          role: (this.form.roles[a.id] || "").trim() }));
      if (!members.length) {
        ElementPlus.ElMessage.warning("至少选一个成员账号");
        return;
      }
      this.saving = true;
      try {
        if (this.dlgMode === "create") {
          const g = await api.consoleGroupCreate(name, members);
          this.curId = g.id;
          ElementPlus.ElMessage.success("群已建好");
        } else {
          await api.consoleGroupUpdate(this.dlgId, { name, members });
          ElementPlus.ElMessage.success("成员已更新");
        }
        this.dlgShow = false;
        await this.load();
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.saving = false; }
    },
    async delGroup(g) {
      try {
        await ElementPlus.ElMessageBox.confirm(
          `删除群「${g.name}」？聊天记录一并删除。`, "确认删除");
      } catch { return; }
      try {
        await api.consoleGroupDelete(g.id);
      } catch (e) {
        ElementPlus.ElMessage.error("删除失败：" + e.message);
        return;
      }
      delete this.drafts[g.id];
      delete this.mentions[g.id];
      delete this.attachMap[g.id];
      if (this.curId === g.id) this.curId = null;
      await this.load();
      ElementPlus.ElMessage.success("群已删除");
    },
    async newTopic() {
      if (!this.cur || this.topicBusy) return;
      this.topicBusy = true;
      try {
        await api.consoleGroupUpdate(this.cur.id, { history: [] });
        this.topicMarks[this.cur.id] = Math.floor(Date.now() / 1000);
        try {
          localStorage.setItem("im-topic-" + this.cur.id,
            String(this.topicMarks[this.cur.id]));
        } catch { /* 忽略 */ }
        ElementPlus.ElMessage.success("已开新话题，之前的上下文不再带入");
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.topicBusy = false; }
    },
    topicMark(gid) {
      if (this.topicMarks[gid]) return this.topicMarks[gid];
      try {
        return Number(localStorage.getItem("im-topic-" + gid)) || 0;
      } catch { return 0; }
    },
    async clearRecords() {
      if (!this.cur) return;
      if (this.running) {
        ElementPlus.ElMessage.warning("成员还在执行，等本轮结束再清空记录");
        return;
      }
      try {
        await ElementPlus.ElMessageBox.confirm(
          `清空群「${this.cur.name}」的全部聊天记录？群和成员保留。`,
          "清空记录");
      } catch { return; }
      try {
        await api.consoleGroupClear(this.cur.id);
        this.topicMarks[this.cur.id] = 0;
        try { localStorage.removeItem("im-topic-" + this.cur.id); }
        catch { /* 忽略 */ }
        await this.load();
        ElementPlus.ElMessage.success("记录已清空");
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
    },
    toggleMention(m) {
      const ids = [...this.mentionIds];
      const i = ids.indexOf(m.account_id);
      if (i >= 0) ids.splice(i, 1);
      else ids.push(m.account_id);
      this.mentionIds = ids;
      if (i >= 0) {
        this._atTextIds?.delete(m.account_id);
        this.draft = this.draft
          .split(`@${m.label} `).join("").split(`@${m.label}`).join("")
          .replace(/^\s+/, "");
      }
    },
    clearMentions() {
      for (const m of this.cur?.members || [])
        if (this.mentionIds.includes(m.account_id)) this.toggleMention(m);
      this.mentionIds = [];
      this._atTextIds = new Set();
    },
    insertAt(m) {
      const already = this.draft.replace(/@[^\s@]*$/, "")
        .includes(`@${m.label}`);
      this.draft = this.draft.replace(/@[^\s@]*$/,
        already ? "" : `@${m.label} `);
      if (!this.mentionIds.includes(m.account_id))
        this.mentionIds = [...this.mentionIds, m.account_id];
      this._atTextIds?.add(m.account_id);
      this.$nextTick(() => this.$refs.composer?.focus());
    },
    async onAttach(e) {
      const files = [...e.target.files];
      e.target.value = "";
      const id = this.curId;
      if (!id) return;
      const { urls, errors } = await readImageAttachments(
        files, (this.attachMap[id] || []).length);
      errors.forEach(m => ElementPlus.ElMessage.warning(m));
      if (urls.length)
        this.attachMap[id] = [...(this.attachMap[id] || []), ...urls];
    },
    mediaCmd(kind) {
      const t = this.draft.trim();
      const m = t.match(/^((?:@\S+\s+)+)?([\s\S]*)$/);
      const rest = (m[2] || "").replace(/^\/(生图|生视频|图片|视频)\s*/, "");
      this.draft = (m[1] || "")
        + (kind === "image" ? "/生图 " : "/生视频 ") + rest;
      if (this.cur && this.cur.members.length > 1 && !this.mentionIds.length)
        ElementPlus.ElMessage.info("生图/生视频请 @ 一位成员执行");
      this.$nextTick(() => this.$refs.composer?.focus());
    },
    onEnter(e) {
      if (e.key === "Escape" && this.atCandidates.length) {
        this.atDismissed = true;
        return;
      }
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing
          && e.keyCode !== 229) {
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
      if (!this.cur) {
        ElementPlus.ElMessage.warning("先选一个群或创建群聊");
        return;
      }
      if (this.sendingGid === this.cur.id) return;
      if (!this.cur.members.length) {
        ElementPlus.ElMessage.warning("这个群还没有成员，先点「编辑成员」加账号");
        return;
      }
      const gid = this.cur.id;
      const atts = [...this.attachments];
      let text = this.draft.trim();
      if (!text && atts.length)
        text = atts.length > 1 ? "请看这几张图片" : "请看这张图片";
      if (!text) return;
      const bare = text.replace(/^(?:@\S+\s+)+/, "");
      const prompt = mediaCmdPrompt(bare);
      if (prompt === "") {
        ElementPlus.ElMessage.warning("请在生图/生视频指令后写上提示词");
        this.$refs.composer?.focus();
        return;
      }
      const mentioned = this.cur.members.filter(m =>
        this.mentionIds.includes(m.account_id)
        || text.includes(`@${m.label}`));
      if (prompt !== null && this.cur.members.length > 1
          && mentioned.length !== 1) {
        ElementPlus.ElMessage.warning(
          "生图/生视频请先 @ 一位成员执行（点成员药丸或输入 @）");
        return;
      }
      const picked = mentioned.filter(m => !text.includes(`@${m.label}`));
      if (picked.length)
        text = picked.map(m => `@${m.label}`).join(" ") + " " + text;
      this.sendingGid = gid;
      try {
        await api.consoleGroupTask(gid, text, this.mode,
          { relay_limit: this.relayLimit, attachments: atts });
        this.drafts[gid] = "";
        this.attachMap[gid] = [];
        this._atTextIds = new Set();
        await this.load(this.nearBottom());
        this.poll();
      } catch (e) {
        ElementPlus.ElMessage.error("发送失败：" + e.message);
      } finally {
        if (this.sendingGid === gid) this.sendingGid = null;
      }
    },
    async conclude() {
      if (!this.cur || this.concludingGid === this.cur.id) return;
      if (this.running) {
        ElementPlus.ElMessage.warning("成员还在执行，等本轮结束再沉淀结论");
        return;
      }
      if (!this.lastRound) {
        ElementPlus.ElMessage.warning("还没有可沉淀的本轮回复，先发一轮任务");
        return;
      }
      const gid = this.cur.id;
      this.concludingGid = gid;
      try {
        await api.consoleGroupTask(gid, "沉淀本轮结论", "commander",
          { kind: "conclude", source_task_id: this.lastRound.id });
        ElementPlus.ElMessage.info("指挥官正在汇总本轮结论…");
        await this.load(this.nearBottom());
        this.poll();
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally {
        if (this.concludingGid === gid) this.concludingGid = null;
      }
    },
    async poll() {
      if (this._dead || this._polling) return;
      this._polling = true;
      clearTimeout(this._timer);
      const stick = this.nearBottom();
      try {
        const t = await api.consoleTasks();
        if (this._dead) return;
        this._pollFails = 0;
        const wasRunning = this.tasks.some(x => x.status === "running");
        this.tasks = (t.tasks || []).filter(x => x && x.id)
          .map(x => ({ ...x, replies: x.replies || [],
            message: x.message || "" }));
        if (stick) this.scrollBottom();
        if (this.tasks.some(x => x.status === "running"))
          this._timer = setTimeout(() => this.poll(), 3000);
        else if (wasRunning) this.load(stick);
      } catch (e) {
        if (this._dead) return;
        this._pollFails = (this._pollFails || 0) + 1;
        if (this.tasks.some(x => x.status === "running")
            && this._pollFails <= 5) {
          this._timer = setTimeout(() => this.poll(), 5000);
        } else if (this._pollFails > 5
            || !this.tasks.some(x => x.status === "running")) {
          ElementPlus.ElMessage.warning(
            "成员执行状态刷新失败：" + e.message + "，可手动刷新页面");
        }
      } finally { this._polling = false; }
    },
    replyTag(r, t) {
      if (r.kind === "conclusion") return "本轮结论";
      if (r.kind === "commander") return "指挥官";
      if (r.kind === "review") return `评审流第 ${r.hop || ""} 棒`;
      if (r.kind === "relay")
        return r.hop ? `A2A 第 ${r.hop} 跳` : "A2A 首发";
      return "";  // 普通回复的角色已单独展示，不重复
    },
  },
  template: `
  <div class="im-shell">
    <im-rail active="groups" @select="onRail" />

    <section class="im-list">
      <div class="im-list-head">
        <b>多账号群聊</b>
        <span class="im-badge">{{ groups.length }}</span>
        <button class="im-create" @click="openCreate">＋ 创建群聊</button>
      </div>
      <div class="im-search">
        <input v-model="query" placeholder="搜索群或成员">
      </div>
      <div class="im-list-scroll">
        <div v-for="g in filteredGroups" :key="g.id" class="im-group"
             :class="{selected: g.id===curId}" @click="pick(g)">
          <div class="im-group-avatars">
            <span v-for="m in g.members.slice(0,3)" :key="m.account_id"
              class="im-avatar mini" :style="avatarStyle(m.label)">
              {{ avatarLetter(m.label) }}</span>
          </div>
          <div class="im-group-main">
            <div class="im-acct-name"><b>{{ g.name }}</b>
              <span class="im-badge">{{ g.members.length }}人</span>
              <span class="im-group-time">{{ lastTime(g) }}</span></div>
            <div class="im-acct-sub im-preview">{{ lastPreview(g) }}</div>
          </div>
          <div class="im-group-ops">
            <button title="编辑成员" @click.stop="openEdit(g)">✎</button>
            <button title="删除群" @click.stop="delGroup(g)">🗑</button>
          </div>
        </div>
        <el-empty v-if="!filteredGroups.length"
          :description="groups.length ? '没有匹配的群' : '还没有群，点创建群聊选成员账号'" />
      </div>
    </section>

    <section class="im-chat" v-if="cur">
      <header class="im-chat-head wrap">
        <div class="im-chat-title">
          <b>{{ cur.name }}</b>
          <span class="im-badge">{{ cur.members.length }} 位成员</span>
        </div>
        <div class="im-head-actions">
          <el-button size="small" :loading="topicBusy" @click="newTopic">新话题</el-button>
          <el-button size="small" :loading="concluding"
            :disabled="!lastRound || running" @click="conclude">
            沉淀本轮结论</el-button>
          <el-button size="small" @click="openEdit(cur)">编辑成员</el-button>
          <el-button size="small" @click="clearRecords">清空记录</el-button>
        </div>
      </header>
      <div class="im-members">
        <span v-for="m in cur.members" :key="m.account_id" class="im-member-chip"
          :class="{on: mentionIds.includes(m.account_id)}"
          :title="(accountOf(m)?.ok ? '在线' : '未检测/异常') + ' · 点按 @ 点名'"
          @click="toggleMention(m)">
          <span class="im-avatar mini" :style="avatarStyle(m.label)">
            {{ avatarLetter(m.label) }}</span>
          <i class="im-dot inline" :class="memberDot(m)"></i>
          {{ m.label }}
          <em v-if="m.role">{{ m.role }}</em>
        </span>
      </div>
      <el-alert v-if="!protocolReady" type="warning" show-icon
        :closable="false"
        title="协议直连验收接入中，开通后成员账号走独立真会话派活" />

      <div ref="msgBox" class="im-msgs">
        <el-empty v-if="!groupTasks.length"
          description="在下方发第一个任务，@成员只派给指定账号" />
        <template v-for="(t,ti) in groupTasks" :key="t.id">
          <div v-if="topicMark(cur.id) && t.created_at>=topicMark(cur.id)
                && (ti===0 || groupTasks[ti-1].created_at<topicMark(cur.id))"
               class="im-divider"><span>新话题</span></div>
          <div class="im-row me">
            <div class="im-bubble-wrap">
              <div class="im-bubble-meta">
                {{ t.kind==='conclude' ? '沉淀结论' : modeLabel(t.mode) }}
                <template v-if="t.mode==='relay' && t.relay_limit">
                  · 上限 {{ t.relay_limit }} 跳</template>
                · {{ fmtBubbleTime(t.created_at) }}
                {{ t.status==='running' ? '· 执行中' : '· 已转发' }}</div>
              <div class="im-bubble blue">{{ t.message }}
                <div v-if="mediaOf(t.attachments).length" class="im-media">
                  <template v-for="(md,mi) in mediaOf(t.attachments)" :key="mi">
                    <video v-if="md.kind==='video'" :src="md.url" controls
                      preload="metadata" class="im-media-item"></video>
                    <img v-else :src="md.url" class="im-media-item" alt="图片"
                      loading="lazy" @error="$event.target.style.display='none'">
                    <a :href="md.url" target="_blank" rel="noopener"
                       :download="md.name || (md.kind==='video' ? 'video.mp4' : 'image.png')"
                       class="im-media-dl">下载</a>
                  </template>
                </div>
              </div>
            </div>
            <div class="im-avatar sm me">我</div>
          </div>
          <div v-for="(r,i) in t.replies" :key="i" class="im-row peer">
            <div class="im-avatar sm" :style="avatarStyle(r.label)">
              {{ avatarLetter(r.label) }}</div>
            <div class="im-bubble-wrap">
              <div class="im-bubble-meta"><b>{{ r.label }}</b>
                <span v-if="r.role_label" class="im-role">{{ r.role_label }}</span>
                <span v-if="replyTag(r,t)" class="im-role kind">
                  {{ replyTag(r,t) }}</span>
                · {{ fmtBubbleTime(r.at || t.created_at) }}
                <template v-if="r.status==='done'"> · {{ r.elapsed_s }}s</template>
              </div>
              <div class="im-bubble"
                :class="{err: r.status==='failed' || r.status==='error',
                  conclusion: r.kind==='conclusion'}">
                <div v-if="r.kind==='conclusion'" class="im-conclusion-title">
                  📌 本轮结论</div>
                {{ replyText(r) }}
                <div v-if="mediaOf(r.media).length" class="im-media">
                  <template v-for="(md,mi) in mediaOf(r.media)" :key="mi">
                    <video v-if="md.kind==='video'" :src="md.url" controls
                      preload="metadata" class="im-media-item"></video>
                    <img v-else :src="md.url" class="im-media-item" alt="图片"
                      loading="lazy" @error="$event.target.style.display='none'">
                    <a :href="md.url" target="_blank" rel="noopener"
                       :download="md.name || (md.kind==='video' ? 'video.mp4' : 'image.png')"
                       class="im-media-dl">下载</a>
                  </template>
                </div>
              </div>
            </div>
          </div>
          <div v-if="t.status==='running'" class="im-row peer">
            <div class="im-bubble typing"><i></i><i></i><i></i></div>
            <span class="muted">成员执行中…</span>
          </div>
          <div v-else-if="t.summary" class="im-summary">{{ t.summary }}</div>
        </template>
      </div>

      <footer class="im-group-composer">
        <div class="im-mode-row">
          <span class="muted">模式</span>
          <button v-for="[k,label] in modes" :key="k" class="im-pill"
            :class="{on: mode===k}" @click="mode=k">{{ label }}</button>
          <span class="im-relay" :class="{dim: mode!=='relay'}">
            接力上限
            <button v-for="n in [1,2,3]" :key="n" class="im-pill"
              :class="{on: relayLimit===n}" :disabled="mode!=='relay'"
              @click="relayLimit=n">{{ n }}跳</button>
          </span>
        </div>
        <div class="im-mention-row">
          <button class="im-pill" :class="{on: !mentionIds.length}"
            @click="clearMentions">全体成员</button>
          <button v-for="m in cur.members" :key="m.account_id" class="im-pill at"
            :class="{on: mentionIds.includes(m.account_id)}"
            @click="toggleMention(m)">
            <span class="im-avatar mini" :style="avatarStyle(m.label)">
              {{ avatarLetter(m.label) }}</span>@{{ m.label }}</button>
        </div>
        <div class="muted im-mode-hint">{{ modeHint }}
          生图/生视频：@一位成员后发 /生图 提示词 或 /生视频 提示词。</div>
        <div v-if="attachments.length" class="im-attach-row">
          <span v-for="(u,i) in attachments" :key="i" class="im-attach">
            <img :src="u" alt="附件">
            <button @click="attachments.splice(i,1)">×</button></span>
        </div>
        <div class="im-composer bare">
          <label class="im-tool-btn" title="发图片附件">＋图
            <input type="file" accept="image/*" multiple hidden
              @change="onAttach"></label>
          <button class="im-tool-btn" @click="mediaCmd('image')">生图</button>
          <button class="im-tool-btn" @click="mediaCmd('video')">生视频</button>
          <div class="im-input-wrap">
            <div v-if="atCandidates.length" class="im-at-popup">
              <button v-for="m in atCandidates" :key="m.account_id"
                @click="insertAt(m)">
                <span class="im-avatar mini" :style="avatarStyle(m.label)">
                  {{ avatarLetter(m.label) }}</span>
                @{{ m.label }}<em v-if="m.role">{{ m.role }}</em></button>
            </div>
            <textarea ref="composer" v-model="draft" rows="2" @keydown="onEnter"
              placeholder="输入消息，输入 @ 可唤起成员点名（Enter 发送，Shift+Enter 换行）"></textarea>
          </div>
          <button class="im-send"
            :disabled="sending || (!draft.trim() && !attachments.length)"
            @click="send">{{ sending ? '派发中' : '发送' }}</button>
        </div>
      </footer>
    </section>
    <section class="im-chat" v-else>
      <el-empty description="选一个群或先创建群聊" />
    </section>

    <el-dialog v-model="dlgShow"
      :title="dlgMode==='create' ? '创建群聊' : '编辑成员'"
      width="min(560px, 94vw)">
      <el-form label-width="80px">
        <el-form-item label="群名">
          <el-input v-model="form.name" placeholder="例如 代码评审组" />
        </el-form-item>
        <el-form-item label="成员账号">
          <el-select v-model="form.memberIds" multiple style="width:100%"
            placeholder="选账号（每号独立会话）"
            no-data-text="账号池为空，先去同步页导入账号">
            <el-option v-for="a in accounts" :key="a.id"
              :label="(a.label||a.id)+(a.ok?'':'（未检测/异常）')" :value="a.id" />
          </el-select>
        </el-form-item>
        <el-form-item v-if="form.memberIds.length" label="成员角色">
          <div class="im-role-rows">
            <div v-for="id in form.memberIds" :key="id" class="im-role-row">
              <span>{{ accounts.find(a=>a.id===id)?.label || id }}</span>
              <el-input v-model="form.roles[id]" size="small"
                placeholder="角色，如 架构师 / 安全审计（可空）" />
            </div>
          </div>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dlgShow=false">取消</el-button>
        <el-button type="primary" :disabled="!form.memberIds.length"
          :loading="saving" @click="saveGroup">
          {{ dlgMode==='create' ? '创建群聊' : '保存' }}</el-button>
      </template>
    </el-dialog>
  </div>`,
};
