export default {
  name: "ApiDocs",
  data: () => ({ base: location.origin }),
  computed: {
    docs() {
      const b = this.base;
      return [
        { title: "对话 Chat（OpenAI 兼容，支持流式/工具调用适配）", code:
`curl ${b}/v1/chat/completions \\
  -H "Authorization: Bearer <API_KEY>" -H "Content-Type: application/json" \\
  -d '{"model":"muse-spark","messages":[{"role":"user","content":"你好"}]}'
# Codex: base_url=${b}/v1 model=muse-spark wire_api=responses
# Anthropic 格式: POST ${b}/v1/messages (x-api-key)` },
        { title: "生图 Image", code:
`curl ${b}/v1/images/generations \\
  -H "Authorization: Bearer <API_KEY>" -H "Content-Type: application/json" \\
  -d '{"model":"muse-image","prompt":"一只猫坐在窗台上，阳光","size":"16:9"}'
# 返回 data[].url 媒体地址` },
        { title: "生视频 Video（建任务后轮询）", code:
`curl ${b}/v1/videos \\
  -H "Authorization: Bearer <API_KEY>" -H "Content-Type: application/json" \\
  -d '{"model":"muse-video-2.0","prompt":"枫叶飘落","duration":4,"ratio":"16:9"}'
# 拿返回 id 轮询: GET ${b}/v1/videos/<id> 直到 status=completed` },
        { title: "额度 Quota", code:
`curl ${b}/api/accounts
# 每号 quota: weekly_used_pct 周已用% / weekly_reset / extra_left 额外额度
# 刷新单个: POST ${b}/api/accounts/<id>/quota` },
        { title: "旁聊清理 Cleanup", code:
`GET  ${b}/api/cleanup/status   # 状态/上次执行/下次到期
GET  ${b}/api/cleanup/list     # 只读清单
POST ${b}/api/cleanup/run      # 手动清理 {"force":true}
# 规则: 删 7 天未更新的旁聊，每天最多自动一次` },
        { title: "账号管理 Accounts", code:
`GET    ${b}/api/accounts
POST   ${b}/api/accounts            {"label":"muse-01","cookie_header":"hatch_sess=..."}
PATCH  ${b}/api/accounts/<id>       {"enabled":false} 或 {"proxy":{"server":"socks5h://..."}}
DELETE ${b}/api/accounts/<id>
POST   ${b}/api/accounts/<id>/test  # 验活` },
        { title: "任务 / 媒体 / 设置", code:
`GET  ${b}/api/tasks            DELETE ${b}/api/tasks/<id>
GET  ${b}/api/media            POST ${b}/api/media/delete {"names":["x.webp"]}
GET  ${b}/api/settings         PUT ${b}/api/settings {"settings":{"MUSE2API_CONCURRENCY":"1"}}
GET  ${b}/api/health           GET ${b}/api/skills` },
      ];
    },
  },
  methods: {
    copy(t) { navigator.clipboard.writeText(t); ElementPlus.ElMessage.success("已复制"); },
  },
  template: `
  <div class="wb-card">
    <h3><img class="wb-icon" src="assets/icons/docs.png" alt=""> 接口文档 <span class="muted">服务地址 {{ base }} · 密钥用管理密钥，上线请更换</span></h3>
    <div v-for="d in docs" :key="d.title" style="margin-bottom:18px">
      <div class="row"><b>{{ d.title }}</b>
        <el-button size="small" @click="copy(d.code)">复制</el-button></div>
      <pre class="out">{{ d.code }}</pre>
    </div>
  </div>`,
};
