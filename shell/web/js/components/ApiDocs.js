// Swagger / Redoc 风格接口文档：左侧目录 + 方法徽章 + 参数表 + 示例 + Try it 在线调试
const P = (name, type, req, desc) => ({ name, type, req, desc });
export default {
  name: "ApiDocs",
  data: () => ({
    base: location.origin, open: {}, cur: "", key: localStorage.getItem("wb_api_key") || "",
    tryBody: {}, tryPath: {}, resp: {}, busy: {},
  }),
  computed: {
    groups() {
      return [
        { name: "对话 Chat", eps: [
          { m: "POST", path: "/v1/chat/completions", sum: "OpenAI 兼容对话（流式/工具调用适配）", auth: 1,
            desc: "模型 muse-spark。stream:true 流式返回；tools 走协议适配层解析为标准 tool_calls。",
            params: [P("model","string",1,"muse-spark"),P("messages","array",1,"[{role,content}]"),P("stream","boolean",0,"流式"),P("tools","array",0,"工具定义")],
            body: { model: "muse-spark", messages: [{ role: "user", content: "你好" }] },
            resp: { choices: [{ message: { role: "assistant", content: "你好！" } }] } },
          { m: "POST", path: "/v1/responses", sum: "Codex Responses 格式", auth: 1,
            desc: "Codex 接入：base_url=<服务>/v1，model=muse-spark，wire_api=responses，env_key=MUSE2API_KEY。",
            params: [P("model","string",1,"muse-spark"),P("input","string/array",1,"输入")],
            body: { model: "muse-spark", input: "你好" }, resp: { output: [{ type: "message" }] } },
          { m: "POST", path: "/v1/messages", sum: "Anthropic 格式（x-api-key）", auth: 1,
            desc: "请求头 x-api-key 传密钥，其余同 Anthropic Messages。",
            params: [P("model","string",1,"muse-spark"),P("messages","array",1,"消息"),P("max_tokens","int",1,"上限")],
            body: { model: "muse-spark", max_tokens: 1024, messages: [{ role: "user", content: "你好" }] },
            resp: { content: [{ type: "text", text: "你好！" }] } },
        ]},
        { name: "媒体 Media", eps: [
          { m: "POST", path: "/v1/images/generations", sum: "生图", auth: 1,
            desc: "模型 muse-image / muse-image-2.0，返回 data[].url。",
            params: [P("model","string",1,"muse-image"),P("prompt","string",1,"提示词"),P("size","string",0,"如 16:9")],
            body: { model: "muse-image", prompt: "一只猫坐在窗台上，阳光", size: "16:9" },
            resp: { data: [{ url: "/v1/media/xxx.webp" }] } },
          { m: "POST", path: "/v1/videos", sum: "生视频（建任务）", auth: 1,
            desc: "模型 muse-video-2.0，时长 4–30 秒，拿 id 轮询下一个接口。",
            params: [P("model","string",1,"muse-video-2.0"),P("prompt","string",1,"提示词"),P("duration","int",0,"秒"),P("ratio","string",0,"如 16:9")],
            body: { model: "muse-video-2.0", prompt: "枫叶飘落", duration: 4, ratio: "16:9" },
            resp: { id: "task_xxx", status: "processing" } },
          { m: "GET", path: "/v1/videos/{id}", sum: "轮询视频任务", auth: 1,
            desc: "status=completed 时返回媒体地址。",
            params: [P("id","path",1,"任务 id")], resp: { status: "completed", url: "/v1/media/xxx.mp4" } },
        ]},
        { name: "账号 Accounts", eps: [
          { m: "GET", path: "/api/accounts", sum: "账号列表（含额度快照）",
            desc: "每号 quota：weekly_used_pct 周已用% / weekly_reset / extra_left 额外额度。",
            resp: { accounts: [{ label: "muse-01", ok: true, quota: { weekly_used_pct: 45 } }] } },
          { m: "POST", path: "/api/accounts", sum: "新增账号（cookie 导入）",
            params: [P("label","string",1,"账号标签"),P("cookie_header","string",1,"hatch_sess=...")],
            body: { label: "muse-01", cookie_header: "hatch_sess=..." }, resp: { ok: true } },
          { m: "PATCH", path: "/api/accounts/{id}", sum: "启停 / 绑代理",
            params: [P("id","path",1,"账号 id"),P("enabled","boolean",0,"启停"),P("proxy","object",0,"{server:socks5h://...}")],
            body: { enabled: true }, resp: { ok: true } },
          { m: "DELETE", path: "/api/accounts/{id}", sum: "删除账号",
            params: [P("id","path",1,"账号 id")], resp: { ok: true } },
          { m: "POST", path: "/api/accounts/{id}/test", sum: "验活",
            params: [P("id","path",1,"账号 id")], resp: { ok: true } },
          { m: "POST", path: "/api/accounts/{id}/quota", sum: "刷新额度",
            params: [P("id","path",1,"账号 id")], resp: { ok: true, quota: {} } },
          { m: "POST", path: "/api/accounts/keepalive", sum: "一键保活", resp: { ok: true } },
        ]},
        { name: "任务 / 媒体库", eps: [
          { m: "GET", path: "/api/tasks", sum: "任务记录", resp: { tasks: [] } },
          { m: "DELETE", path: "/api/tasks/{id}", sum: "删除任务", params: [P("id","path",1,"任务 id")], resp: { ok: true } },
          { m: "GET", path: "/api/media", sum: "媒体库列表", resp: { media: [] } },
          { m: "POST", path: "/api/media/delete", sum: "批量删媒体",
            params: [P("names","array",1,"文件名数组")], body: { names: ["x.webp"] }, resp: { ok: true } },
        ]},
        { name: "旁聊清理 Cleanup", eps: [
          { m: "GET", path: "/api/cleanup/status", sum: "清理状态", desc: "上次执行 / 下次到期。规则：删 7 天未更新旁聊，每天最多自动一次。", resp: { enabled: true } },
          { m: "GET", path: "/api/cleanup/list", sum: "只读清单", resp: { total: 1, deletable: 0 } },
          { m: "POST", path: "/api/cleanup/run", sum: "手动清理",
            params: [P("force","boolean",0,"绕过每日限频")], body: { force: true }, resp: { ok: true } },
        ]},
        { name: "内核 Kernels", eps: [
          { m: "GET", path: "/api/kernels", sum: "内核列表", resp: { kernels: [] } },
          { m: "POST", path: "/api/kernels/{id}/check", sum: "检测最新版", params: [P("id","path",1,"内核 id")], resp: { has_update: false } },
          { m: "POST", path: "/api/kernels/{id}/update", sum: "更新单个（先备份）", params: [P("id","path",1,"内核 id")], resp: { ok: true } },
          { m: "POST", path: "/api/kernels/update-all", sum: "批量更新", resp: { ok: true, summary: {} } },
        ]},
        { name: "系统 System", eps: [
          { m: "GET", path: "/api/health", sum: "健康检查", resp: { ok: true, shell: "ok", upstream: "ok" } },
          { m: "GET", path: "/api/settings", sum: "读取设置（密钥不回显）", resp: { settings: {} } },
          { m: "PUT", path: "/api/settings", sum: "保存设置（重启生效）",
            params: [P("settings","object",1,"白名单键值")],
            body: { settings: { MUSE2API_CONCURRENCY: "1" } }, resp: { ok: true } },
          { m: "GET", path: "/api/skills", sum: "技能列表", resp: { skills: [] } },
        ]},
      ];
    },
  },
  methods: {
    id(g, e) { return g.name + e.m + e.path; },
    toggle(g, e) { const k = this.id(g, e); const was = !!this.open[k];
      this.open = was ? {} : { [k]: true }; this.cur = k;
      if (!was) { this.tryPath[k] ??= e.path; this.tryBody[k] ??= e.body ? JSON.stringify(e.body, null, 2) : ""; } },
    jump(g, e) { const k = this.id(g, e);
      // 手风琴：只展开当前接口，关掉其余，避免右侧高度越点越长
      this.open = { [k]: true }; this.cur = k;
      this.tryPath[k] ??= e.path; this.tryBody[k] ??= e.body ? JSON.stringify(e.body, null, 2) : "";
      this.$nextTick(() => { const box = this.$refs.main, el = document.getElementById("ep-" + CSS.escape(k));
        if (box && el) box.scrollTo({ top: el.offsetTop - box.offsetTop - 12, behavior: "smooth" }); }); },
    curl(e) { let s = `curl ${this.base}${e.path}`;
      if (e.auth) s += ` \\\n  -H "Authorization: Bearer <API_KEY>"`;
      if (e.body) s += ` \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(e.body)}'`;
      return s; },
    copy(t) { navigator.clipboard.writeText(t); ElementPlus.ElMessage.success("已复制"); },
    saveKey() { localStorage.setItem("wb_api_key", this.key); ElementPlus.ElMessage.success("密钥已保存到本浏览器"); },
    async tryIt(g, e) {
      const k = this.id(g, e); this.busy[k] = true; const t0 = Date.now();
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
      this.busy[k] = false;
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
    <div class="ad-main" ref="main">
      <div class="ad-head">
        <h2>muse2api-integrator API</h2>
        <p>服务地址 <code>{{ base }}</code> · OpenAI / Anthropic / Codex 三格式兼容 · 密钥用管理密钥，上线请更换</p>
        <div class="ad-auth">
          <b>Authorize</b>
          <el-input v-model="key" type="password" show-password placeholder="API Key（在线调试用，仅存本浏览器）" />
          <el-button type="primary" @click="saveKey">保存密钥</el-button>
        </div>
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
              <h5>参数 Parameters</h5>
              <table class="ad-table"><tr><th>名称</th><th>类型</th><th>必填</th><th>说明</th></tr>
                <tr v-for="p in e.params" :key="p.name"><td><code>{{ p.name }}</code></td><td>{{ p.type }}</td>
                <td><span v-if="p.req" class="ad-req">required</span></td><td>{{ p.desc }}</td></tr></table>
            </template>
            <h5>请求示例 Request <el-button size="small" @click="copy(curl(e))">复制 curl</el-button></h5>
            <pre class="ad-code">{{ curl(e) }}</pre>
            <template v-if="e.resp"><h5>响应示例 Response 200</h5>
              <pre class="ad-code">{{ JSON.stringify(e.resp, null, 2) }}</pre></template>
            <div class="ad-try">
              <div class="row"><b>Try it out 在线调试</b>
                <el-input v-model="tryPath[id(g,e)]" style="max-width:420px" />
                <el-button type="primary" :loading="busy[id(g,e)]" @click="tryIt(g,e)">Execute 执行</el-button></div>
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
    </div>
  </div>`,
};
