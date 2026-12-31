import { api } from "../api.js";

// 首页创作台：问候 + 创作/画布切换 + 大创作框 + 素材区。
// 形态对齐专业画布工作台，代码与文案自有；生成走自家链路：
// 图片/视频 -> /api/canvas/image|video，Agent/音频 -> /api/chat/single。
const MODES = [
  ["agent", "Agent 模式", "muse-spark"],
  ["image", "图片创作", "muse-image"],
  ["video", "视频创作", "muse-video"],
  ["audio", "音频创作", "muse-spark"],
];
const MODELS = {
  agent: [["muse-spark", "muse-spark · 对话"]],
  image: [["muse-image", "muse-image · 生图"]],
  video: [["muse-video", "muse-video · 生视频"],
          ["agnes-video-2.5-flash", "agnes-video-2.5-flash · Agnes"]],
  audio: [["muse-spark", "muse-spark · 配音脚本"]],
};
const PROMPTS = [
  ["雨夜街道", "雨夜霓虹街道，电影感构图，撑伞的少女回头，湿润路面倒影"],
  ["产品海报", "极简产品海报，柔和棚拍光，浅色背景，留白充足，高级感"],
  ["国风山水", "水墨山水，云雾缭绕，远山层叠，留白意境，细腻笔触"],
  ["短视频开场", "镜头缓推穿过清晨的市集，蒸汽与阳光交织，烟火气，电影色调"],
  ["角色设定", "角色设定图，正面与侧面，统一服装配色，干净背景，标注风格"],
  ["配音脚本", "为一段城市夜景短片写 30 秒旁白，语气克制，带停顿标记"],
];

function findUrl(r, depth = 0) {
  if (!r || depth > 4) return "";
  if (typeof r === "string")
    return /^(https?:|\/media\/|data:(image|video))/.test(r) ? r : "";
  if (Array.isArray(r)) {
    for (const x of r) { const u = findUrl(x, depth + 1); if (u) return u; }
    return "";
  }
  if (typeof r === "object") {
    for (const k of ["url", "image_url", "video_url", "content_url"])
      if (typeof r[k] === "string" && r[k]) return r[k];
    for (const v of Object.values(r)) {
      const u = findUrl(v, depth + 1); if (u) return u;
    }
  }
  return "";
}
function findText(r) {
  if (!r) return "";
  if (typeof r === "string") return r;
  for (const k of ["text", "content", "reply", "message", "result", "summary"])
    if (typeof r[k] === "string" && r[k]) return r[k];
  return "";
}

export default {
  name: "HomeStudio",
  props: { accounts: { type: Array, default: () => [] },
           health: { type: Object, default: null },
           summary: { type: Object, default: null } },
  emits: ["go"],
  data: () => ({ tab: "create", mode: "agent", model: "muse-spark",
    text: "", refs: [], busy: false, result: null, error: "",
    media: [], modes: MODES, prompts: PROMPTS, extModels: [] }),
  computed: {
    greeting() {
      const h = new Date().getHours();
      if (h < 6) return "夜深了";
      if (h < 12) return "早上好";
      if (h < 14) return "中午好";
      if (h < 18) return "下午好";
      return "晚上好";
    },
    models() {
      const cap = { agent: "chat", image: "image", video: "video", audio: "chat" }[this.mode];
      const ext = this.extModels.filter(m => m.capability === cap)
        .map(m => [m.id, m.label + " · 外部"]);
      return [...(MODELS[this.mode] || MODELS.agent), ...ext];
    },
    placeholder() {
      return { agent: "描述你想完成的任务，助理会先拆解再动手…",
        image: "描述想要的画面，可加参考图…",
        video: "描述镜头与动作，可加首帧参考图…",
        audio: "描述配音需求：场景、语气、时长…" }[this.mode];
    },
    okCount() {
      return this.accounts.filter(a => a.ok && a.enabled !== false).length;
    },
  },
  watch: {
    summary(s) { if (s) this.media = (s.media || []).slice(0, 8); },
  },
  async mounted() {
    try { this.extModels = (await api.externalModels()).models || []; } catch { /* 无外部渠道 */ }
    if (this.summary) { this.media = (this.summary.media || []).slice(0, 8); return; }
    try { this.media = ((await api.media()).media || []).slice(0, 8); }
    catch { /* 素材区拉不到不报错 */ }
  },
  methods: {
    setMode(m) {
      this.mode = m;
      this.model = (MODELS[m] || MODELS.agent)[0][0];
    },
    openCanvas() { location.href = "/canvas-pro"; },
    usePrompt(p) {
      this.text = p[1];
      if (p[0] === "配音脚本") this.setMode("audio");
      else if (p[0] === "短视频开场") this.setMode("video");
      else if (this.mode === "agent") this.setMode("image");
    },
    pickFiles() { this.$refs.fileInput.click(); },
    onFiles(e) {
      for (const f of e.target.files || []) {
        if (!f.type.startsWith("image/")) continue;
        const rd = new FileReader();
        rd.onload = () => this.refs.push({ name: f.name, url: rd.result });
        rd.readAsDataURL(f);
      }
      e.target.value = "";
    },
    removeRef(i) { this.refs.splice(i, 1); },
    async send() {
      const prompt = this.text.trim();
      if (!prompt || this.busy) return;
      this.busy = true; this.error = ""; this.result = null;
      const refs = this.refs.map(r => r.url);
      try {
        let r;
        if (String(this.model).startsWith("ext:"))
          r = await api.externalGenerate({ kind: this.mode === "audio" ? "chat" : this.mode,
            model: this.model, prompt, refs,
            role: this.mode === "agent" ? "你是创作助理，先拆解任务再给出可执行的结果。" : undefined });
        else if (this.mode === "image") r = await api.createImage(prompt, refs);
        else if (this.mode === "video")
          r = await api.createVideo(prompt, refs,
            this.model === "muse-video" ? null : this.model);
        else if (this.mode === "audio")
          r = await api.createChat(prompt,
            "你是配音导演，输出可直接录制的配音脚本与声音设计。");
        else
          r = await api.createChat(prompt,
            "你是创作助理，先拆解任务再给出可执行的结果。");
        const url = findUrl(r);
        this.result = { url, text: findText(r),
          kind: this.mode === "video" ? "video"
            : (this.mode === "image" ? "image" : "text") };
        if (!url && !this.result.text)
          this.result.text = "任务已完成，但没有返回可展示的内容，可去任务记录查看。";
      } catch (e) {
        this.error = e.message || String(e);
      } finally { this.busy = false; }
    },
  },
  template: `
  <section class="studio">
    <h1 class="studio-greet">{{ greeting }}，今天想创作点什么？</h1>
    <div class="studio-tabs" role="tablist" aria-label="创作与画布">
      <button type="button" role="tab" :aria-selected="tab==='create'"
              :class="{ on: tab==='create' }" @click="tab='create'">创作</button>
      <button type="button" role="tab" :aria-selected="tab==='canvas'"
              :class="{ on: tab==='canvas' }"
              @click="tab='canvas'; openCanvas()">画布</button>
    </div>

    <div class="studio-box">
      <div v-if="refs.length" class="studio-refs">
        <span v-for="(r,i) in refs" :key="i" class="studio-ref">
          <img :src="r.url" :alt="r.name">
          <button type="button" aria-label="移除参考图" @click="removeRef(i)">×</button>
        </span>
      </div>
      <button v-else type="button" class="studio-add" title="添加参考图"
              @click="pickFiles">+</button>
      <input ref="fileInput" type="file" accept="image/*" multiple hidden
             @change="onFiles">
      <textarea v-model="text" class="studio-input" rows="3"
                :placeholder="placeholder"
                @keydown.ctrl.enter="send" @keydown.meta.enter="send"></textarea>
      <div class="studio-bar">
        <div class="studio-modes" role="tablist" aria-label="创作模式">
          <button v-for="[k,label] in modes" :key="k" type="button"
                  :class="{ on: mode===k }" @click="setMode(k)">{{ label }}</button>
        </div>
        <select v-model="model" class="studio-model" aria-label="选择模型">
          <option v-for="[v,label] in models" :key="v" :value="v">{{ label }}</option>
        </select>
        <span class="studio-status" v-if="accounts.length">
          账号 {{ okCount }}/{{ accounts.length }} 可用</span>
        <button type="button" class="studio-send" :disabled="busy || !text.trim()"
                :title="busy ? '生成中…' : '发送（Ctrl+Enter）'" @click="send">
          {{ busy ? '…' : '➤' }}</button>
      </div>
    </div>

    <div v-if="busy" class="studio-result muted">正在生成，任务在后台跑，完成后自动显示…</div>
    <div v-if="error" class="studio-result studio-error">{{ error }}</div>
    <div v-if="result" class="studio-result">
      <video v-if="result.url && result.kind==='video'" :src="result.url"
             controls playsinline class="studio-media"></video>
      <img v-else-if="result.url" :src="result.url" alt="生成结果"
           class="studio-media">
      <p v-if="result.text" class="studio-result-text">{{ result.text }}</p>
      <p class="muted">结果已存媒体库/任务记录，可在侧边栏查看。</p>
    </div>

    <div class="studio-section">
      <h2>素材</h2>
      <p class="muted">点提示词填入创作框；下方是媒体库最近生成</p>
      <div class="studio-prompts">
        <button v-for="p in prompts" :key="p[0]" type="button"
                class="studio-prompt" @click="usePrompt(p)">
          <b>{{ p[0] }}</b><span>{{ p[1] }}</span>
        </button>
      </div>
      <div v-if="media.length" class="studio-media-grid">
        <button v-for="m in media" :key="m.name || m.url" type="button"
                class="studio-media-cell" @click="$emit('go','media')"
                :title="m.name || '打开媒体库'">
          <img v-if="(m.type||'').startsWith('image') || /\\.(png|jpe?g|webp|gif)$/i.test(m.name||m.url||'')"
               :src="m.url || ('/media/' + m.name)" alt="">
          <span v-else>{{ m.name || '媒体文件' }}</span>
        </button>
      </div>
      <p v-else class="muted">媒体库暂无文件，生成后会出现在这里。</p>
    </div>
  </section>`,
};
