import { api } from "../api.js";

export default {
  name: "ApiTest",
  data: () => ({
    prompt: "用一句话介绍你自己",
    out: "", busy: false, ms: null, ok: null,
  }),
  methods: {
    async run() {
      if (!this.prompt.trim()) return;
      this.busy = true; this.out = ""; this.ok = null;
      const t0 = performance.now();
      try {
        const r = await api.chatSingle(
          { name: "测试", role: "" }, this.prompt.trim(), []);
        this.out = r.reply || JSON.stringify(r, null, 2);
        this.ok = true;
      } catch (e) {
        this.out = "失败：" + e.message +
          "\n（页面加载超时多为服务器内存紧/代理慢，稍后重试；接口本身走 /api/chat/single）";
        this.ok = false;
      } finally {
        this.ms = Math.round(performance.now() - t0);
        this.busy = false;
      }
    },
    async ping() {
      this.busy = true; const t0 = performance.now();
      try {
        const r = await api.health();
        this.out = JSON.stringify(r, null, 2); this.ok = true;
      } catch (e) { this.out = "失败：" + e.message; this.ok = false; }
      finally { this.ms = Math.round(performance.now() - t0); this.busy = false; }
    },
  },
  template: `
  <div class="wb-card">
    <h3><img class="wb-icon" src="assets/icons/test.png" alt=""> 接口测试
      <span class="more" v-if="ms!==null">
        <el-tag size="small" :type="ok?'success':'danger'">{{ ok?'成功':'失败' }} · {{ ms }}ms</el-tag>
      </span>
    </h3>
    <el-input v-model="prompt" type="textarea" :rows="2" placeholder="输入测试提示词" />
    <div class="row" style="margin-top:10px">
      <el-button type="primary" size="small" :loading="busy" @click="run">发送对话测试</el-button>
      <el-button size="small" :loading="busy" @click="ping">健康检查</el-button>
      <span class="muted">对话要开 muse.ai 页面生成，慢时一分钟以上</span>
    </div>
    <pre class="out" v-if="out" style="margin-top:12px">{{ out }}</pre>
  </div>`,
};
