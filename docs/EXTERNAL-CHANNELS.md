# API 渠道

设置页「API 渠道」添加多个渠道：名称、Base URL（填到 /v1）、API Key
（只存服务器 `data/external-channels.json` 600 权限，不回显）、多个模型
（每个模型选聊天/生图/生视频）。渠道可启用/停用、编辑、删除、测试连接。

用法：
- 创作台、小助理、画布的模型下拉出现渠道模型；
- 选「自动轮询」：同能力模型跨渠道轮换选用，失败自动换下一个重试，
  失败模型冷却（默认 60 秒，429 为 5 分钟）后恢复；
- 选具体模型直达该渠道，不轮换；
- 对外 /v1：具体模型 id `ext:<渠道id>:<上游模型id>`，自动轮询
  `ext:auto:chat|image|video`，`GET /v1/models` 可见。聊天/生图/图生图/
  生视频均后端带钥转发。

限制：只认 OpenAI 格式接口，非 OpenAI 视频格式的渠道视频不通；
不走 /v1/responses 与 /v1/messages；计费在上游账号侧。


## 统一模型池

Muse 内置模型与外部 API 模型在设置页「模型池」同一列表管理：来源、能力（chat/image/video）、启停、轮询顺序、扩展参数（JSON）。扩展参数请求时合并透传，请求显式参数优先。创作台、小助理、画布、对外 `/v1/models` 同取模型池启用模型。接口：`GET /api/model-pool`、`POST /api/model-pool/update`。
