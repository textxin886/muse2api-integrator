import { api } from "../api.js";
// 小助理 Agent Hub（自有实现）：对话走自家 /api/chat/single（协议内核 muse-spark），
// 技能/记忆本地保存，工具与 MCP 入口形态对齐 MuseFlow 小助理。
export default {
  name: "AssistantPage",
  data: () => ({
    msgs: [], input: "", sending: false,
    memory: localStorage.getItem("wb_assistant_memory") || "",
    skills: JSON.parse(localStorage.getItem("wb_assistant_skills") || "[]"),
    newSkill: "", model: "muse-spark", pool: [],
  }),
  async mounted() {
    try { this.pool = ((await api.modelPool(true)).models || [])
      .filter(m => m.capability === "chat");
      if (this.pool.length && !this.pool.some(m => m.id === this.model))
        this.model = this.pool[0].id;
    } catch { /* 无 */ }
  },
  methods: {
    async send() {
      const text = this.input.trim();
      if (!text || this.sending) return;
      this.input = "";
      this.msgs.push({ role: "user", text });
      this.sending = true;
      try {
        const role = "你是北晨工作台小助理，帮主人创作与管理。" +
          (this.memory ? `\n长期记忆：${this.memory}` : "") +
          (this.skills.length ? `\n已启用技能：${this.skills.join("、")}` : "");
        const r = String(this.model).startsWith("ext:")
          ? await api.externalGenerate({ kind: "chat", model: this.model, prompt: text, role })
          : await api.createChat(text, role);
        const reply = r?.reply || r?.text || r?.content || JSON.stringify(r);
        this.msgs.push({ role: "assistant", text: String(reply) });
      } catch (e) {
        this.msgs.push({ role: "assistant", text: "出错了：" + e.message });
      } finally { this.sending = false; }
    },
    saveMemory() {
      localStorage.setItem("wb_assistant_memory", this.memory);
      ElementPlus.ElMessage.success("记忆已保存");
    },
    addSkill() {
      const s = this.newSkill.trim();
      if (!s) return;
      this.skills.push(s); this.newSkill = "";
      localStorage.setItem("wb_assistant_skills", JSON.stringify(this.skills));
    },
    delSkill(i) {
      this.skills.splice(i, 1);
      localStorage.setItem("wb_assistant_skills", JSON.stringify(this.skills));
    },
  },
  template: `
  <div>
    <div class="wb-card">
      <h3>北晨工作台小助理 <span class="muted">Agent Hub · 工具经 MCP 暴露</span>
        <el-select v-model="model" size="small" style="width:260px;margin-left:10px">
          <el-option v-for="m in pool" :key="m.id" :label="m.label" :value="m.id" />
          <el-option v-if="!pool.length" label="muse-spark" value="muse-spark" />
        </el-select></h3>
      <div style="max-height:420px;overflow:auto;display:flex;flex-direction:column;gap:10px;padding:8px 0">
        <div v-if="!msgs.length" class="muted">问我创作、画布、账号池的事，或让我帮你写提示词。</div>
        <div v-for="(m,i) in msgs" :key="i" :style="{alignSelf:m.role==='user'?'flex-end':'flex-start',maxWidth:'80%',background:m.role==='user'?'#2b4acb':'#26272e',color:'#eee',padding:'10px 14px',borderRadius:'12px',whiteSpace:'pre-wrap'}">{{ m.text }}</div>
        <div v-if="sending" class="muted">小助理思考中…</div>
      </div>
      <div style="display:flex;gap:8px">
        <el-input v-model="input" placeholder="给小助理发消息" @keyup.enter="send" />
        <el-button type="primary" :loading="sending" @click="send">发送</el-button>
      </div>
    </div>
    <div class="wb-card">
      <h4>记忆</h4>
      <el-input v-model="memory" type="textarea" :rows="3" placeholder="长期记忆：偏好、项目背景等，对话时自动带上" />
      <el-button size="small" style="margin-top:8px" @click="saveMemory">保存记忆</el-button>
      <h4 style="margin-top:18px">技能 Skills</h4>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px">
        <el-tag v-for="(s,i) in skills" :key="i" closable @close="delSkill(i)">{{ s }}</el-tag>
        <span v-if="!skills.length" class="muted">暂无技能，添加如「导演分镜」「提示词优化」</span>
      </div>
      <div style="display:flex;gap:8px">
        <el-input v-model="newSkill" placeholder="技能名称" @keyup.enter="addSkill" />
        <el-button @click="addSkill">添加技能</el-button>
      </div>
      <h4 style="margin-top:18px">工具 / MCP</h4>
      <p class="muted">外部工具经本服务 /mcp 接入（管理密钥鉴权）；画布内 MCP 工具在无限画布打开时可用。接口细节见侧边栏「接口 / MCP」。</p>
    </div>
  </div>`,
};
