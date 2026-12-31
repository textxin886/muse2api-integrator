# 协议内核 TS 移植（任务 C）

目标：全量替代 Python 后端（`shell/api/muse_protocol.py` 1623 行、
`protocol_kernel.py` 1058 行、`scheduler.py` 337 行、
`openai_api.py` 1550 行），最终只剩 Fastify Node 版；
不设计长期双后端共存。APK 本地模式暂不考虑，不为它保留 Python。

本目录只放可独立测试的纯逻辑与可注入 transport，零新增依赖
（Node 内置 `fetch`/`crypto`/`Buffer`）。路由、鉴权、账号池落盘、
canvas https 同源代理（`/create`、`/canvas`、`/assets`、
`/api/storage`、WS `/events`，画布本体绑 `127.0.0.1:17372`，
`/canvas-pro` 同源内嵌 `/create`）由骨架/路由层接，本目录不写占位。

## 已移植（纯逻辑，mock 可测）

| TS 文件 | 对照 Python | 内容 |
| --- | --- | --- |
| `types.ts` | 四文件 dataclass/dict | MediaCandidate、StreamEvent、ChatEvent、ApprovalItem、QuotaClass、AccountRecord/Pool、MediaResult、ChatItem |
| `errors.ts` | `scheduler.classify_quota` 等、`muse_protocol.classify_protocol_error` 等 | 额度文案分类（中英文/地区/周/日/图/视频）、冷却退让秒数、fmt_left/until、协议错误分类、额度耗尽识别、pending work、activity 分类、NeedsAuth/ProtocolFallback |
| `transport.ts` | `muse_headers`、`_cookie_header`、`_proxy_url`、`resolve_noise_ws_url`、`GatewayCreds`、`_download_bytes` 守卫 | cookie/proxy URL 构造、代理类型判定、muse.ai 请求头、Noise WS URL 归一与官方域校验、GatewayCreds.wsUrl、可注入 `JsonTransport`/`BytesTransport` + 内置 fetch 实现、SSRF 字面 IP 守卫、media_grant/第一方 cookie 策略 |
| `wire.ts` | `muse_protocol` protobuf/帧/凭据/审批/session 段 | PbWriter/pbDecode、app/service 帧、chunk 切分与重组、service 响应解析（response/body_chunk/reset）、service 路由（sentinel=1 审批）、auth/check、wake+lease-vm+token+notary 凭据获取（transport 注入）、凭据缓存 TTL 240s、subscribe/chat/history/session 请求构造、审批解析与 decide 请求、delta 去重、widget 占位清理 |
| `sse.ts` | `parse_event_line`、`LineBuffer`、`_sse` | subscribe 逐行 JSON 事件解析、粘包/半包行缓冲、SSE 格式化与解析 |
| `media.ts` | `muse_protocol` 媒体段 | mime 推断/魔数、媒体分类、daemon 路径归一与越界拒绝、候选去重收集、markdown/方括号/裸路径文本提取、结构化递归提取（variants/tool metadata/base64/image_url/path）、history 本轮窗口、占位清理、生图/生视频 prompt 包装（refs/first_frame 语义、比例/尺寸/时长）、附件分流（小图内联/大文件 file_ref）、fs_write body、上传清单、data URL 与 daemon 载荷解码 |
| `scheduler.ts` | `scheduler.py` 全量 | 冷却判定（视频冷却只挡视频）、额度评分、100 号候选排序与同分档轮转、冷却列表、mark_cooldown/success/failure（周额度到重置时间）、信号量、run_with_fallback（换号重试、pinned 不换号、QuotaExhausted 结构化 detail） |
| `openai.ts` | `openai_api.py` 纯逻辑段 | MODELS/别名/resolve_model、OpenAI/Anthropic 错误体、content 拍平、tools 归一/tool_choice、工具注入指令与多轮拍平、工具调用解析（代码块/裸 JSON/XML/函数式）、拒绝话术识别、usage 粗估、chat/responses/messages 的 turns 解析与响应体+流式 SSE 帧、images 响应与 n 钳制、size/duration 下发、videos 任务对象/登记序列化（200 条上限、超大 data URL 不落盘）/content 解码、multipart 手写解析、上传文件转 data URL |

测试：`backend-node/test/protocol.test.ts`（node:test + mock transport，
断言对照 `shell/tests/test_openai_api.py`、`test_protocol_*.py`、
`test_scheduler.py` 的关键用例）。

## 未移植清单（真实网络协议部分，按难度）

1. **Noise XX 握手与加解密（难，核心阻塞）**：Python 版靠
   `noiseprotocol`（Noise_XX_25519_AESGCM_SHA256，initiator 三段
   握手、stateless transport 显式 nonce、msg2 payload 含
   `confidential` 判机密 VM）。Node 标准库有 X25519/AES-256-GCM/
   SHA256 原语但无 Noise 状态机，需自研 SymmetricState/
   HandshakeState 并与真账号联调验证；或引入 npm noise 实现
   （新增依赖，需骨架路统一拍板）。在它落地前，chat/image/video
   真生成链路无法在 Node 侧跑通。
2. **WS 长连接编排（中难，依赖 1）**：`protocol_kernel._Conn`
   的每账号+scope 长连接、reader 任务、stream_id 分发、
   unary 等待、session 落盘恢复与重新订阅、断线重连（保 session）、
   串行锁、ping 保活、代理下 WS 连接。Node 内置无 WS 客户端
   （undici 无，`ws` 包或 Node 22+ 全局 WebSocket 待骨架定版）。
3. **SOCKS5 per-account 代理（中难）**：Python 版两处手写
   （`_SocksOpener` 给 HTTP 下载、`websockets proxy=` 给 WS）。
   Node fetch 的 undici dispatcher 只认 http(s) ProxyAgent；
   SOCKS5 需自研 agent（握手+TLS 隧道）并同时供 fetch 与 WS 复用。
   本目录只定 `ProxyAgentFactory` 接口。
4. **媒体生成编排（中，依赖 1/2）**：`_run_media` 的事件等待
   状态机（done/pending/approval/quota 静默期判定、history 兜底
   轮询、重连后捞成品、settle）、参考图下载与分片上传
   （`/fs/write` 256KB/片及 400 兜底）、daemon 字节拉取
   （`/fs/raw`→`/fs/read`→`/fs/thumbnail` 多形态互试）、
   候选解析为 data URL/直链。纯逻辑件（候选提取、prompt、
   附件分流、载荷解码）已移植，编排本身未写。
5. **/v1 路由与鉴权编排（易，骨架路）**：Fastify 路由注册
   （models/chat/completions/responses/messages/images/generations/
   edits/videos+content）、Bearer/x-api-key 校验、账号轮转调用
   内核与错误映射（429 quota/504 timeout/502 kernel）、工具拒绝
   自动重试一次、video_tasks 原子落盘。格式化件已移植。
6. **账号池与 session 落盘（易，骨架路）**：accounts.json 读写、
   sessions.json（600 权限）恢复、video_tasks.json 原子写。
   序列化纯逻辑已移植，文件 I/O 未写。

## 骨架冲突点说明

开工时 `backend-node/` 不存在（骨架路未落地），本路按任务指示
自建最小 `backend-node/package.json` 与 `tsconfig.json` 占位，
仅含 `test:protocol`/`typecheck:protocol` 脚本与 tsx/typescript
devDependency 声明，**不含 Fastify 依赖与入口**。骨架路落地时
请整体接管这两个文件（合并脚本即可），`src/protocol/` 与
`test/protocol.test.ts` 不依赖骨架文件（不 import
`src/index.ts`/`src/auth.ts`），可直接保留。
