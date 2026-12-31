# 自定义 OpenAI 兼容渠道（千问等）

设置页「自定义 OpenAI 兼容渠道」添加：名称、Base URL（填到 /v1，如千问
`https://dashscope.aliyuncs.com/compatible-mode/v1`）、API Key（只存服务器
`data/external-channels.json` 600 权限，不回显）、模型列表每行
`模型id chat|image|video`。

保存后：
- 首页创作台 Agent/图片/视频模式、小助理对话的模型下拉出现外部模型；
- 无限画布渠道预置自动同步外部模型（经自家 /v1 转发，钥不出服务端）；
- 对外 /v1 也能用：模型 id 为 `ext:<渠道id>:<上游模型id>`，
  `GET /v1/models` 可见。聊天 `/v1/chat/completions`（含流式）、生图
  `/v1/images/generations`、图生图 `/v1/images/edits`（multipart）、
  生视频 `/v1/videos` + `GET /v1/videos/:id` 轮询 + `/content` 均后端带钥转发。

限制（如实）：
- 只认 OpenAI 格式接口；各家视频接口差异最大（千问万相等原生视频多为
  DashScope 任务格式而非 OpenAI /videos），非 OpenAI 视频格式的家视频不通，
  聊天/生图一般可通。生图带参考图走 generations 的 image 字段透传，
  各家字段名不同可能需用 edits。
- 外部模型不走 /v1/responses 与 /v1/messages（明确报错引导 chat/completions）。
- 额度/计费在上游账号侧，本服务不计量。
