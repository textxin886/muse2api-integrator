// 平台接口文档：只讲对外 OpenAI 格式接口（/v1），不暴露内部管理接口。
// 结构对齐 OpenAI 官方文档习惯：快速开始 -> 鉴权 -> 模型 -> 各接口 -> 错误码。
const P = (name, type, req, desc) => ({ name, type, req, desc });
export default {
  name: "ApiDocs",
  data: () => ({
    base: location.origin, open: {}, cur: "",
    key: (() => { try { return localStorage.getItem("wb_api_key") || ""; } catch { return ""; } })(),
    tryBody: {}, tryPath: {}, resp: {}, busy: {},
  }),
  mounted() { addEventListener("scroll", this.onScroll, { passive: true }); },
  unmounted() { removeEventListener("scroll", this.onScroll); clearTimeout(this._jumpFix); },
  computed: {
    groups() {
      return [
        { name: "模型 Models", eps: [
          { m: "GET", path: "/v1/models", sum: "模型列表", auth: 1,
            desc: "列出当前可用的全部模型。客户端填模型名时从这里选。",
            resp: { object: "list", data: [
              { id: "muse-spark", object: "model", owned_by: "muse" },
              { id: "muse-image", object: "model", owned_by: "muse" },
              { id: "muse-video-2.0", object: "model", owned_by: "muse" } ] } },
        ]},
        { name: "对话 Chat", eps: [
          { m: "POST", path: "/v1/chat/completions", sum: "对话补全（OpenAI 格式）", auth: 1,
            desc: "主力接口，和 OpenAI 官方 Chat Completions 一致。stream:true 流式返回（推荐，首字更快）；"
              + "支持 tools 工具调用，返回标准 tool_calls；messages 里可带图片（image_url）。",
            params: [
              P("model", "string", 1, "模型名：muse-spark"),
              P("messages", "array", 1, "消息列表 [{role, content}]，role 为 system/user/assistant"),
              P("stream", "boolean", 0, "是否流式返回，默认 false"),
              P("tools", "array", 0, "工具定义（OpenAI 格式），返回 tool_calls"),
              P("temperature", "number", 0, "采样温度 0–2")],
            body: { model: "muse-spark", stream: true,
              messages: [{ role: "user", content: "你好，介绍一下你自己" }] },
            resp: { id: "chatcmpl-xxx", object: "chat.completion", model: "muse-spark",
              choices: [{ index: 0, finish_reason: "stop",
                message: { role: "assistant", content: "你好！" } }],
              usage: { prompt_tokens: 12, completion_tokens: 20, total_tokens: 32 } } },
          { m: "POST", path: "/v1/responses", sum: "Responses 格式（Codex）", auth: 1,
            desc: "给 Codex 等用 Responses 协议的客户端。Codex 配置：base_url 填 服务地址/v1，"
              + "model=muse-spark，wire_api=responses，密钥放环境变量。",
            params: [
              P("model", "string", 1, "muse-spark"),
              P("input", "string / array", 1, "输入文本或消息数组"),
              P("stream", "boolean", 0, "是否流式")],
            body: { model: "muse-spark", input: "你好" },
            resp: { id: "resp_xxx", object: "response", model: "muse-spark",
              output: [{ type: "message", role: "assistant",
                content: [{ type: "output_text", text: "你好！" }] }] } },
          { m: "POST", path: "/v1/messages", sum: "Anthropic 格式", auth: 1,
            desc: "给 Claude Code 等 Anthropic 协议客户端。鉴权头用 x-api-key（也兼容 Authorization: Bearer）。",
            params: [
              P("model", "string", 1, "muse-spark"),
              P("messages", "array", 1, "消息列表"),
              P("max_tokens", "integer", 1, "最大输出 token"),
              P("stream", "boolean", 0, "是否流式")],
            body: { model: "muse-spark", max_tokens: 1024,
              messages: [{ role: "user", content: "你好" }] },
            resp: { id: "msg_xxx", type: "message", role: "assistant", model: "muse-spark",
              content: [{ type: "text", text: "你好！" }], stop_reason: "end_turn" } },
        ]},
        { name: "图片 Images", eps: [
          { m: "POST", path: "/v1/images/generations", sum: "生成图片", auth: 1,
            desc: "文生图，返回图片地址。生成需要几十秒，请把客户端超时设到 300 秒以上。",
            params: [
              P("model", "string", 1, "muse-image 或 muse-image-2.0"),
              P("prompt", "string", 1, "图片描述"),
              P("size", "string", 0, "比例，如 16:9、1:1、9:16"),
              P("n", "integer", 0, "生成张数，默认 1")],
            body: { model: "muse-image", prompt: "一只猫坐在窗台上，阳光洒进来", size: "16:9" },
            resp: { created: 1798532866, data: [{ url: "/v1/media/xxx.webp" }] } },
        ]},
        { name: "视频 Videos", eps: [
          { m: "POST", path: "/v1/videos", sum: "创建视频任务", auth: 1,
            desc: "文生视频是异步任务：先创建拿到任务 id，再轮询查询接口直到完成。",
            params: [
              P("model", "string", 1, "muse-video-2.0"),
              P("prompt", "string", 1, "视频描述"),
              P("duration", "integer", 0, "时长秒数，4–30"),
              P("ratio", "string", 0, "比例，如 16:9、9:16")],
            body: { model: "muse-video-2.0", prompt: "枫叶缓缓飘落，慢镜头", duration: 4, ratio: "16:9" },
            resp: { id: "task_xxx", object: "video", status: "processing" } },
          { m: "GET", path: "/v1/videos/{id}", sum: "查询视频任务", auth: 1,
            desc: "每隔几秒查一次。status=completed 时返回视频地址，failed 时返回失败原因。",
            params: [P("id", "path", 1, "创建任务返回的 id")],
            resp: { id: "task_xxx", status: "completed", url: "/v1/media/xxx.mp4" } },
        ]},
      ];
    },
    clients() {
      return [
        { name: "Trae / Cherry Studio 等通用客户端",
          text: `API 格式选 OpenAI Chat Completions\n接口地址：${this.base}/v1\nAPI Key：你的管理密钥\n模型：muse-spark` },
        { name: "Python（OpenAI SDK）",
          text: `from openai import OpenAI\nclient = OpenAI(base_url="${this.base}/v1", api_key="<API_KEY>")\nr = client.chat.completions.create(\n    model="muse-spark",\n    messages=[{"role": "user", "content": "你好"}],\n    stream=True)\nfor chunk in r:\n    print(chunk.choices[0].delta.content or "", end="")` },
        { name: "curl",
          text: `curl ${this.base}/v1/chat/completions \\\n  -H "Authorization: Bearer <API_KEY>" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"muse-spark","messages":[{"role":"user","content":"你好"}]}'` },
      ];
    },
  },
  methods: {
    id(g, e) { return g.name + e.m + e.path; },
    toggle(g, e) { const k = this.id(g, e); const was = !!this.open[k];
      this.open = was ? {} : { [k]: true }; this.cur = k;
      if (!was) { this.tryPath[k] ??= e.path; this.tryBody[k] ??= e.body ? JSON.stringify(e.body, null, 2) : ""; } },
    jump(g, e) { const k = this.id(g, e);
      this.open = { [k]: true }; this.cur = k;
      this.tryPath[k] ??= e.path; this.tryBody[k] ??= e.body ? JSON.stringify(e.body, null, 2) : "";
      this._jumpUntil = Date.now() + 1200;  // 平滑滚动期间别让滚动监听改高亮
      this.$nextTick(() => requestAnimationFrame(() => {
        // getElementById 用原始 id，不能 CSS.escape（转义后查不到元素，二级侧栏点了不滚）
        const el = document.getElementById("ep-" + k);
        if (!el) return;
        this.scrollEpToTop(el, "smooth");
        // 服务器真实布局下平滑滚动可能被外层容器/重排打断，停在文档顶部：
        // 动画结束后校正一次，没到顶就瞬时定位兜底
        clearTimeout(this._jumpFix);
        this._jumpFix = setTimeout(() => {
          if (this.cur !== k) return;
          const top = el.getBoundingClientRect().top;
          const boxTop = Math.max(this.$refs.main?.getBoundingClientRect().top ?? 0, 0);
          if (Math.abs(top - boxTop - 12) > 60) this.scrollEpToTop(el, "auto");
        }, 550);
      })); },
    scrollEpToTop(el, behavior) {
      // 真实滚动容器随布局变：宽屏 ad-main 内滚，窄屏整页滚，
      // 服务器外壳下还可能多一层祖先容器。沿祖先链逐个可滚容器定位，
      // 不假设只有 ad-main 一个容器。
      const chain = [];
      for (let n = el.parentElement; n; n = n.parentElement) {
        const oy = getComputedStyle(n).overflowY;
        if ((oy === "auto" || oy === "scroll" || oy === "overlay")
            && n.scrollHeight > n.clientHeight + 4) chain.push(n);
      }
      const doc = document.scrollingElement;
      if (doc && doc.scrollHeight > doc.clientHeight + 4 && !chain.includes(doc)) chain.push(doc);
      if (!chain.length) { el.scrollIntoView({ behavior, block: "start" }); return; }
      chain.forEach((box, i) => {
        const isDoc = box === doc;
        const boxTop = isDoc ? 0 : box.getBoundingClientRect().top;
        const top = box.scrollTop + el.getBoundingClientRect().top - boxTop - 12;
        // 最内层平滑，其余瞬时，避免嵌套平滑互相打断
        box.scrollTo({ top, behavior: i === 0 ? behavior : "auto" });
      });
    },
    onScroll() {  // 手动滚动时二级侧栏高亮跟随当前章节
      if (Date.now() < (this._jumpUntil || 0) || this._spyRaf) return;
      this._spyRaf = requestAnimationFrame(() => {
        this._spyRaf = 0;
        const box = this.$refs.main; if (!box) return;
        const line = Math.max(box.getBoundingClientRect().top, 0) + 80;
        let best = "";
        for (const g of this.groups) for (const e of g.eps) {
          const el = document.getElementById("ep-" + this.id(g, e));
          if (el && el.getBoundingClientRect().top <= line) best = this.id(g, e);
        }
        this.cur = best;  // 滚回文档头时清高亮
      });
    },
    curl(e) { let s = `curl ${this.base}${e.path}`;
      if (e.auth) s += ` \\\n  -H "Authorization: Bearer <API_KEY>"`;
      if (e.body) s += ` \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(e.body)}'`;
      return s; },
    async copy(t) {
      try { await navigator.clipboard.writeText(t); ElementPlus.ElMessage.success("已复制"); }
      catch { ElementPlus.ElMessage.warning("复制失败，请手动选中复制"); }
    },
    saveKey() {
      try {
        if (this.key.trim()) { localStorage.setItem("wb_api_key", this.key.trim());
          ElementPlus.ElMessage.success("密钥已保存到本浏览器"); }
        else { localStorage.removeItem("wb_api_key");
          ElementPlus.ElMessage.success("已清除本浏览器保存的密钥"); }
      } catch { ElementPlus.ElMessage.warning("浏览器不让存本地数据，密钥只在本次页面有效"); }
    },
    async tryIt(g, e) {
      const k = this.id(g, e);
      if ((this.tryPath[k] || e.path).includes("{")) {
        ElementPlus.ElMessage.warning("先把路径里的 {id} 换成真实任务 id 再发送"); return;
      }
      this.busy[k] = true; const t0 = Date.now();
      try {
        const headers = { "Content-Type": "application/json" };
        if (this.key) { headers.Authorization = "Bearer " + this.key; headers["x-api-key"] = this.key; }
        const opt = { method: e.m, headers };
        if (e.body && this.tryBody[k]) opt.body = this.tryBody[k];
        const r = await fetch(this.tryPath[k] || e.path, opt);
        const txt = await r.text();
        let pretty = txt; try { pretty = JSON.stringify(JSON.parse(txt), null, 2); } catch {}
        this.resp[k] = { status: r.status, ms: Date.now() - t0, body: pretty.slice(0, 8000) };
      } catch (err) { this.resp[k] = { status: 0, ms: Date.now() - t0, body: String(err) }; }
      finally { this.busy[k] = false; }
    },
  },
  template: `
  <div class="ad-wrap">
    <aside class="ad-side">
      <div v-for="g in groups" :key="g.name">
        <h4>{{ g.name }}</h4>
        <a v-for="e in g.eps" :key="e.m+e.path" :class="{on:cur===id(g,e)}" @click="jump(g,e)">
          <span class="ad-m" :class="e.m">{{ e.m }}</span><span>{{ e.sum }}</span></a>
      </div>
    </aside>
    <div class="ad-main" ref="main" @scroll.passive="onScroll">
      <div class="ad-head">
        <h2>API 文档</h2>
        <p>OpenAI 兼容接口，任何支持 OpenAI 格式的客户端都能直接接入。</p>
        <table class="ad-table">
          <tr><th>接口地址 Base URL</th><td><code>{{ base }}/v1</code>
            <el-button size="small" @click="copy(base + '/v1')">复制</el-button></td></tr>
          <tr><th>鉴权</th><td>请求头 <code>Authorization: Bearer &lt;API_KEY&gt;</code>，密钥即管理密钥（系统设置里查看/重置）</td></tr>
          <tr><th>对话模型</th><td><code>muse-spark</code></td></tr>
          <tr><th>生图 / 生视频</th><td><code>muse-image</code> / <code>muse-video-2.0</code></td></tr>
        </table>
        <div class="ad-auth">
          <b>在线调试密钥</b>
          <el-input v-model="key" type="password" show-password placeholder="API Key（仅存本浏览器）" />
          <el-button type="primary" @click="saveKey">保存</el-button>
        </div>
        <template v-for="c in clients" :key="c.name">
          <h5>{{ c.name }} <el-button size="small" @click="copy(c.text)">复制</el-button></h5>
          <pre class="ad-code">{{ c.text }}</pre>
        </template>
        <p class="muted">提示：对话建议开 stream 流式，首字更快、不易超时；生图生视频耗时较长，客户端超时请设 300 秒以上。
          账号额度耗尽或冷却时接口会返回 429，稍后再试。</p>
      </div>
      <template v-for="g in groups" :key="g.name">
        <div class="ad-group">{{ g.name }}</div>
        <div v-for="e in g.eps" :key="e.m+e.path" class="ad-ep" :class="e.m" :id="'ep-'+id(g,e)">
          <div class="ad-ep-head" @click="toggle(g,e)">
            <span class="ad-m" :class="e.m">{{ e.m }}</span><code>{{ e.path }}</code>
            <span class="sum">{{ e.sum }}</span>
            <span style="margin-left:auto">{{ open[id(g,e)] ? '▾' : '▸' }}</span>
          </div>
          <div class="ad-body" v-if="open[id(g,e)]">
            <p v-if="e.desc">{{ e.desc }}</p>
            <template v-if="e.params">
              <h5>参数</h5>
              <table class="ad-table"><tr><th>名称</th><th>类型</th><th>必填</th><th>说明</th></tr>
                <tr v-for="p in e.params" :key="p.name"><td><code>{{ p.name }}</code></td><td>{{ p.type }}</td>
                <td><span v-if="p.req" class="ad-req">必填</span></td><td>{{ p.desc }}</td></tr></table>
            </template>
            <h5>请求示例 <el-button size="small" @click="copy(curl(e))">复制 curl</el-button></h5>
            <pre class="ad-code">{{ curl(e) }}</pre>
            <template v-if="e.resp"><h5>响应示例</h5>
              <pre class="ad-code">{{ JSON.stringify(e.resp, null, 2) }}</pre></template>
            <div class="ad-try">
              <div class="row"><b>在线调试</b>
                <el-input v-model="tryPath[id(g,e)]" style="max-width:420px" />
                <el-button type="primary" :loading="busy[id(g,e)]" @click="tryIt(g,e)">发送</el-button></div>
              <textarea v-if="e.body" v-model="tryBody[id(g,e)]" rows="6" style="margin-top:10px"></textarea>
              <div class="ad-resp" v-if="resp[id(g,e)]">
                <span class="ad-status" :class="resp[id(g,e)].status>=200&&resp[id(g,e)].status<300?'ok':'err'">
                  {{ resp[id(g,e)].status || 'ERR' }}</span>
                <span class="muted"> · {{ resp[id(g,e)].ms }} ms</span>
                <pre class="ad-code" style="margin-top:8px">{{ resp[id(g,e)].body }}</pre>
              </div>
            </div>
          </div>
        </div>
      </template>
      <div class="ad-group">错误码</div>
      <table class="ad-table">
        <tr><th>状态码</th><th>含义</th><th>处理</th></tr>
        <tr><td>401</td><td>密钥无效或缺失</td><td>检查 Authorization 头与管理密钥</td></tr>
        <tr><td>404</td><td>模型或任务不存在</td><td>核对模型名 / 任务 id</td></tr>
        <tr><td>429</td><td>账号额度耗尽或冷却中</td><td>稍后再试，或在账号池看额度</td></tr>
        <tr><td>502 / 504</td><td>上游暂时不可用或生成超时</td><td>重试；对话开 stream 更稳</td></tr>
      </table>
    </div>
  </div>`,
};
