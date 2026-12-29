import { api, fmtTime } from "../api.js";

// 群聊派活：建群选成员账号、发任务、@指定账号、并行讨论/指挥官派活、
// 成员回复汇总、任务状态跟踪。通道只按协议直连设计，未开通时任务明确报错。
export default {
  name: "GroupChat",
  data: () => ({ groups: [], accounts: [], cur: null, tasks: [],
    createShow: false, form: { name: "", memberIds: [] },
    draft: "", mode: "parallel", sending: false, channels: null }),
  computed: {
    protocolReady() {
      return !!this.channels?.channels?.find(c => c.id === "protocol")?.available;
    },
    groupTasks() {
      return this.tasks.filter(t => t.group_id === this.cur?.id);
    },
  },
  mounted() { this.load(); },
  beforeUnmount() { clearTimeout(this._timer); },
  methods: {
    fmtTime,
    async load() {
      try {
        const [g, a, t, ch] = await Promise.all([
          api.consoleGroups(), api.consoleAccounts("quota"),
          api.consoleTasks(), api.consoleChannels()]);
        this.groups = g.groups || [];
        this.accounts = a.accounts || [];
        this.tasks = t.tasks || [];
        this.channels = ch;
        if (!this.cur && this.groups.length) this.cur = this.groups[0];
        else if (this.cur)
          this.cur = this.groups.find(x => x.id === this.cur.id) || this.cur;
        if (this.tasks.some(t => t.status === "running")) this.poll();
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
    },
    async create() {
      const members = this.accounts
        .filter(a => this.form.memberIds.includes(a.id))
        .map(a => ({ account_id: a.id, label: a.label || a.id, role: "" }));
      try {
        const g = await api.consoleGroupCreate(this.form.name, members);
        this.createShow = false;
        this.form = { name: "", memberIds: [] };
        await this.load();
        this.cur = this.groups.find(x => x.id === g.id) || g;
        ElementPlus.ElMessage.success("群已建好");
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
    },
    async delGroup(g) {
      try {
        await ElementPlus.ElMessageBox.confirm(`删除群「${g.name}」？`, "确认删除");
      } catch { return; }
      await api.consoleGroupDelete(g.id);
      if (this.cur?.id === g.id) this.cur = null;
      this.load();
    },
    mention(m) { this.draft += `@${m.label} `; },
    async send() {
      const text = this.draft.trim();
      if (!text || !this.cur || this.sending) return;
      this.sending = true;
      try {
        await api.consoleGroupTask(this.cur.id, text, this.mode);
        this.draft = "";
        ElementPlus.ElMessage.info("任务已派发，后台执行中");
        await this.load();
        this.poll();
      } catch (e) { ElementPlus.ElMessage.error(e.message); }
      finally { this.sending = false; }
    },
    async poll() {
      clearTimeout(this._timer);
      try {
        const t = await api.consoleTasks();
        this.tasks = t.tasks || [];
        if (this.tasks.some(x => x.status === "running"))
          this._timer = setTimeout(() => this.poll(), 3000);
        else this.load();
      } catch { /* 静默 */ }
    },
  },
  template: `
  <div class="group-layout">
    <div class="wb-card group-side">
      <h3>群聊派活
        <span class="more"><el-button size="small" type="primary"
          @click="createShow=true">建群</el-button></span>
      </h3>
      <el-alert v-if="!protocolReady" type="warning" show-icon :closable="false"
        title="协议直连验收接入中，开通后成员账号走独立真会话派活"
        style="margin-bottom:12px" />
      <div v-for="g in groups" :key="g.id" class="group-item"
           :class="{active: cur?.id===g.id}" @click="cur=g">
        <div><b>{{ g.name }}</b>
          <span class="muted">{{ g.members.length }} 个成员账号</span></div>
        <div class="muted">{{ g.members.map(m=>m.label).join('、') }}</div>
        <el-button size="small" text type="danger" @click.stop="delGroup(g)">删除</el-button>
      </div>
      <el-empty v-if="!groups.length" description="还没有群，点建群选成员账号" />
    </div>

    <div class="wb-card group-main" v-if="cur">
      <h3>{{ cur.name }}
        <span class="more">
          <el-radio-group v-model="mode" size="small">
            <el-radio-button value="parallel">并行讨论</el-radio-button>
            <el-radio-button value="commander">指挥官派活</el-radio-button>
          </el-radio-group>
        </span>
      </h3>
      <div class="muted" style="margin-bottom:10px">
        成员：
        <el-tag v-for="m in cur.members" :key="m.account_id" size="small"
          style="margin-right:6px;cursor:pointer" @click="mention(m)"
          title="点击 @ 这个账号">@{{ m.label }}</el-tag>
        <span v-if="mode==='commander'">指挥官为第一个被 @ 的成员（没 @ 则第一个成员），先拆解分工再汇总</span>
      </div>

      <div class="chat-log group-log">
        <div v-for="t in [...groupTasks].reverse()" :key="t.id" class="task-block">
          <div class="chat-msg user"><div class="chat-role">任务 · {{ t.mode==='commander'?'指挥官派活':'并行讨论' }}
            · {{ fmtTime(t.created_at) }}</div>
            <div class="chat-body">{{ t.message }}</div></div>
          <div v-if="t.status==='running'" class="muted">成员执行中…</div>
          <div v-for="(r,i) in t.replies" :key="i" class="chat-msg assistant">
            <div class="chat-role">{{ r.label }}{{ r.role==='commander'?'（指挥官）':'' }}
              · {{ r.status==='done' ? r.elapsed_s+'s' : '失败' }}</div>
            <div class="chat-body">{{ r.reply || ('⚠ '+r.error) }}</div>
          </div>
          <div v-if="t.summary" class="muted">汇总：{{ t.summary }}</div>
        </div>
        <el-empty v-if="!groupTasks.length" description="在下方发第一个任务" />
      </div>

      <div class="chat-input">
        <el-input v-model="draft" type="textarea" :rows="3"
          placeholder="发任务，@账号名 只派给指定成员，不 @ 全员并行" />
        <el-button type="primary" :loading="sending" @click="send">派发任务</el-button>
      </div>
    </div>
    <div class="wb-card group-main" v-else>
      <el-empty description="选一个群或先建群" />
    </div>

    <el-dialog v-model="createShow" title="建群选成员账号" width="560px">
      <el-form label-width="80px">
        <el-form-item label="群名">
          <el-input v-model="form.name" placeholder="例如 代码评审组" /></el-form-item>
        <el-form-item label="成员账号">
          <el-select v-model="form.memberIds" multiple style="width:100%"
            placeholder="选账号（每号独立会话）">
            <el-option v-for="a in accounts" :key="a.id"
              :label="(a.label||a.id)+(a.ok?'':'（未检测/异常）')" :value="a.id" />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="createShow=false">取消</el-button>
        <el-button type="primary" :disabled="!form.memberIds.length"
          @click="create">建群</el-button>
      </template>
    </el-dialog>
  </div>`,
};
