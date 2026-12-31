# muse2api Fastify 迁移清单与对齐矩阵

> 状态：盘点完成，全部路由「待移植」。本文是迁移与验收的对齐基线，不代表已实现。
> 范围：独立 worktree `integrator-fastify`（分支 `fastify-backend`）。不碰主工作区
> `integrator`（https 修复在那边），本文不部署、不 push。
> 定版（主人）：**Python 删掉**——重构完成后工程内不再保留 Python 后端，最终只剩
> Fastify。执行顺序：**先全量对齐验收，再删 Python 回归；对齐前不先删。**
> 服务器 Python 部署主人已删，后续服务器直接上 Node/Fastify 版，部署目标为
> 宝塔 Node 项目形态（见 §9）；**APK 暂时不考虑，移出本轮，不为它保留 Python**。
> 完成标准 = 本地全量对齐 + 部署服务器 Node 版 + https 工作台与无限画布外网真测。

## 0. 盘点口径与总量

盘点方法：对 `shell/api/*.py` 做 AST 装饰器清点 + 全仓 grep
（`websocket` / `StreamingResponse` / `text/event-stream` / 环境变量 / 数据文件路径），
逐文件读实现确认结构；敏感值（密钥、cookie、代理凭据、会话令牌）一律不抄录。

| 项 | 数量 | 说明 |
|---|---|---|
| HTTP 路由（装饰器） | **93** | `main.py` 78 + `openai_api.py` 10 + `canvas_pro.py` 4 + `mcp_bridge.py` 1 |
| 路由口径注 | — | `openai_api.py` 尾部注释里提到的 `@app.api_route("/v1/{path:path}")` 反代兜底**不存在于现代码**（仅注释），不计入；`/v1` 前缀由 `APIRouter(prefix="/v1")` 提供，矩阵里写全路径 |
| 静态挂载 | 1 | `main.py` 末尾 `app.mount("/", StaticFiles(shell/web, html=True))`，兜底所有未匹配 GET（含 `canvas-pro.html` 等静态页） |
| 中间件 | 2 | `auth.guard`（工作台登录拦截）+ `perf.PerfMiddleware`（gzip/brotli、缓存头，最外层） |
| 异常处理器 | 2 | `AccountNotFound`→404、`AccountError`→400，均返回 `{"detail": ...}` |
| 生命周期钩子 | 3 | startup×2（旁聊清理日循环、canvas-pro 拉起）、shutdown×1（canvas-pro 收尾） |
| 服务端 WebSocket 路由 | **0** | 无 `@app.websocket`；WS 只出现在：①协议内核作为**客户端**连 Muse 网关；②canvas-pro 原始 TCP 反代透传上游的 Upgrade |
| SSE 出口 | 3 | `/v1/chat/completions`、`/v1/responses`、`/v1/messages` 的 `stream:true`（伪流式，见 §5）+ canvas-pro 反代透传上游 SSE |
| Python 后端代码 | 17 文件 / 10,173 行 | `shell/api/*.py`（含空 `__init__.py`）；其中无路由的支撑模块 13 个 |
| 全仓 Python 文件 | 44 文件 / 15,856 行 | 后端 17 + 测试 13 + launcher/packaging/skills 等 14（删除清单见 §11） |
| 数据文件 | 16 类 JSON + 5 类目录/文件 | `data/` 下 JSON 16 类 + `media/`、`downloads/`、`canvas-pro/` 等目录 + 根 `.env`（见 §6） |
| 环境变量 | 运行时 30 个名 | 含只写不读的设置项与别名；另有构建期变量（见 §7） |
| 前端调用面 | `api.js` 59 个方法 | 组件实际引用 51 个 + canvas.html / canvas-pro.html / ApiDocs 直连（见 §8） |
| Python 测试 | 13 文件 / 164 个用例 | `shell/tests/`，unittest 风格（见 §10） |
| 对外端口 | 3 | shell 18610、canvas-pro 鉴权反代 18611、canvas 本体 17372（仅回环，永不对外） |

### 迁移原则（对齐口径）

1. **行为对齐优先于代码形态**：路径、方法、状态码、响应 JSON 形状、错误文案口径、
   Cookie 属性、落盘格式全部照旧；前端 `shell/web` 本轮不改（除非对齐验收发现必须改，
   单独报主人）。Fastify 路径参数写 `:aid` 形式，与 Python `{aid}` 一一对应。
2. **数据零迁移**：`data/` 与 `.env` 原样被 Node 版读写（§6 兼容要求），
   不做格式转换、不丢未知字段；回滚 = 切回旧包读同一份 data（删除 Python 前）。
3. **先对齐、后删除**：93 条路由 + WS/SSE + 数据兼容 + 打包形态全部验收通过后，
   才执行 §11 删除清单并做删除后回归。对齐前 Python 代码是唯一行为基准，保留不动。
4. **不新增、不顺手改**：盘点中发现的现存怪癖（只写不读的设置项、伪流式、
   错误形状不统一等）在矩阵/备注中标注，是否修正由主人另行拍板，不借迁移私自变更。
5. 模块命名下表为**建议归属**（`routes/*`、`services/*`、`protocol/*`），
   实际工程结构定版后回填本表，不影响对齐口径。

### 目标形态（建议）

```text
server/                     # Fastify 工程（Node >= 22，与画布运行时同版本线）
  src/app.ts|js             # 组装：插件、中间件等价物（guard/perf）、错误处理、静态托管
  src/routes/               # auth / accounts / proxy / tasks / media / settings / chat /
                            # ledger / cleanup / canvas / protocol / update / console /
                            # admin / health / pages / openai(/v1) / mcp / canvas-pro
  src/services/             # account-pool / scheduler / console-store / gen-jobs /
                            # agnes / cleanup / self-update / perf / proxy-test / proxy-pool
  src/protocol/             # muse-protocol（protobuf/Noise/媒体解析）+ protocol-kernel（长连接）
  src/store/                # data/*.json 原子读写层（§6 约定统一收口）
shell/web/                  # 前端原样静态托管（本轮不改）
data/  .env                 # 原样保留，零迁移
```

关键等价物选型提示（实现时定版，本文只列要求）：静态托管需支持 Range
（`/media/{name}` 拖进度）、gzip/brotli 与 `no-store` 缓存口径（§4）；
multipart 需支持 `/v1/images/edits`、`/v1/videos` 的文件字段（现为手写解析）；
出站代理需 socks5/socks5h/http/https（账号代理与协议 WS 都走）；
Noise XX（`Noise_XX_25519_AESGCM_SHA256`）与手写 protobuf 需 Node 实现
（协议内核是最高风险项，见 §5.3）。

## 1. 路由对齐矩阵（93 条）

难度：低 = 纯本地读写/转发；中 = 有状态、后台任务或外部 HTTP；高 = 协议内核、
流式、反代、子进程守护。状态列统一「待移植」，移植后逐条改「已对齐（附验收方式）」。
鉴权口径速记：**会话** = 工作台登录 Cookie（`auth.guard` 拦 `/api/*`，公开路径除外）；
**管理密钥** = `Authorization: Bearer` 或 `x-api-key` 对 `MUSE2API_KEY`（别名
`UPSTREAM_API_KEY`，或 `.env` 兜底）；**公开** = guard 放行。

### 1.1 main.py（78 条）

#### 认证与健康（7）

| # | Python 路由 | Fastify 路由 | 模块 | 鉴权 | 状态 | 难度/风险 |
|---|---|---|---|---|---|---|
| 1 | GET `/api/auth/status` | GET `/api/auth/status` | routes/auth | 公开 | 待移植 | 低。返回 `{has_password, authed}` |
| 2 | POST `/api/auth/setup` | POST `/api/auth/setup` | routes/auth | 公开 | 待移植 | 中。首设密码（已设 409）；PBKDF2 哈希格式必须兼容旧 `auth.json`（§6）；发会话 Cookie |
| 3 | POST `/api/auth/login` | POST `/api/auth/login` | routes/auth | 公开 | 待移植 | 中。未设密码 409、错密码 401；记住 30 天 / 不记住服务端 12h；Cookie HttpOnly、SameSite=Lax、https 时 Secure（看 `x-forwarded-proto`） |
| 4 | POST `/api/auth/logout` | POST `/api/auth/logout` | routes/auth | 公开 | 待移植 | 低。销毁会话 + 删 Cookie |
| 5 | POST `/api/auth/reset-password` | POST `/api/auth/reset-password` | routes/auth | 公开+仅本机 | 待移植 | 中。非回环 IP 403（`x-forwarded-for` 首段优先——反代下口径须原样保留并在宝塔部署时复核，§9）；重置后清全部会话 |
| 6 | POST `/api/auth/change` | POST `/api/auth/change` | routes/auth | 会话 | 待移植 | 中。验旧密码→改密→清全部会话→重发当前会话 |
| 7 | GET `/api/health` | GET `/api/health` | routes/health | 公开 | 待移植 | 低。`{shell:"ok", kernel:"protocol", accounts:<数>}`；宝塔/反代探活与 APK 连服务器探活都认它 |

#### 账号池、代理与后台 job（17）

| # | Python 路由 | Fastify 路由 | 模块 | 鉴权 | 状态 | 难度/风险 |
|---|---|---|---|---|---|---|
| 8 | GET `/api/accounts` | GET `/api/accounts` | routes/accounts | 会话 | 待移植 | 中。脱敏 public 视图（无 cookie、代理只给 has_password/masked、递归剔 token/secret 类键）+ `proxy_source` 三态（global/individual/none）推导 |
| 9 | GET `/api/accounts/jobs` | GET `/api/accounts/jobs` | routes/accounts | 会话 | 待移植 | 低。内存 job 表（验活/额度/保活），不落盘，重启即空——口径保留 |
| 10 | GET `/api/gen/task/{task_id}` | GET `/api/gen/task/:task_id` | routes/tasks | 会话 | 待移植 | 中。生成后台任务轮询口；`done` 才带 result；不存在 404。前端 `postTask` 每 3s 轮询、容忍 20 次瞬时失败 |
| 11 | POST `/api/accounts/{aid}/test` | POST `/api/accounts/:aid/test` | routes/accounts | 会话 | 待移植 | 高。后台 job：协议验活（auth/check）+ 顺带刷额度（失败不影响验活）；同 kind+aid 运行中去重返回 `started:false` |
| 12 | POST `/api/accounts/{aid}/quota` | POST `/api/accounts/:aid/quota` | routes/accounts | 会话 | 待移植 | 高。后台 job 刷额度：Next.js Server Action 发现 action id + RSC 文本解析（§6 quota 形状）；查不到不覆盖旧缓存 |
| 13 | POST `/api/accounts` | POST `/api/accounts` | routes/accounts | 会话 | 待移植 | 中。无显式代理时跟随全局代理；显式代理记 override；cookie 清洗（剔瞬时 cookie）；未知字段保留 |
| 14 | GET `/api/proxy` | GET `/api/proxy` | routes/proxy | 会话 | 待移植 | 低。只回 `has_global` + masked，不回明文 |
| 15 | PUT `/api/proxy` | PUT `/api/proxy` | routes/proxy | 会话 | 待移植 | 高。保存前真连 muse.ai:443 验证（手写 SOCKS5/HTTP CONNECT 握手），不通 400 不保存；保存后同步到所有跟随全局的账号 |
| 16 | POST `/api/accounts/export` | POST `/api/accounts/export` | routes/accounts | 会话+管理密码 | 待移植 | 中。含 cookie/代理明文，须验管理密码；附件下载头；导出形状 `{app,version,exported_at,accounts}`（注：现实现 `accounts` 内嵌了 pool.export 的整包形状，属现存怪癖，迁移照抄、验收时与前端导入互测） |
| 17 | POST `/api/accounts/import` | POST `/api/accounts/import` | routes/accounts | 会话+管理密码 | 待移植 | 中。合并导入：同 id/同会话/同标签更新，否则新增；重复与无 cookie 跳过，单条失败不影响其余 |
| 18 | PATCH `/api/accounts/{aid}` | PATCH `/api/accounts/:aid` | routes/accounts | 会话 | 待移植 | 高。改代理先真连验证、记/清 override、清代理回落全局；代理变更重置验活状态；id 不可改；未知字段透传 |
| 19 | DELETE `/api/accounts/{aid}` | DELETE `/api/accounts/:aid` | routes/accounts | 会话 | 待移植 | 低。返回 `{ok:<是否真删>}`，删不存在不报错 |
| 20 | POST `/api/accounts/{aid}/clear-cooldown` | POST `/api/accounts/:aid/clear-cooldown` | routes/accounts | 会话 | 待移植 | 低。清 video/image/quota 三类冷却字段 |
| 21 | POST `/api/accounts/keepalive` | POST `/api/accounts/keepalive` | routes/accounts | 会话 | 待移植 | 高。后台 job 全池保活：auth/check + wake/lease-vm/hatch-token 唤醒；token 不落盘不返回 |
| 22 | GET `/api/status` | GET `/api/status` | routes/health | 会话 | 待移植 | 低。`{kernel, accounts, usable}` |
| 23 | GET `/api/tasks` | GET `/api/tasks` | routes/tasks | 会话 | 待移植 | 低。群聊任务列表，`limit` 默认 50、钳制 1–500 |
| 24 | DELETE `/api/tasks/{tid}` | DELETE `/api/tasks/:tid` | routes/tasks | 会话 | 待移植 | 低。不存在 404（与删账号口径不同，照抄） |

#### 任务清理、媒体、设置（11）

| # | Python 路由 | Fastify 路由 | 模块 | 鉴权 | 状态 | 难度/风险 |
|---|---|---|---|---|---|---|
| 25 | POST `/api/tasks/clear` | POST `/api/tasks/clear` | routes/tasks | 会话 | 待移植 | 低。`keep` 保留最近 N 条非运行任务；body 可空 |
| 26 | GET `/api/media` | GET `/api/media` | routes/media | 会话 | 待移植 | 低。`data/media` 文件清单按 mtime 倒序 `{name,size,mtime,url}` |
| 27 | GET `/media/{name}` | GET `/media/:name` | routes/media | 公开（guard 不拦） | 待移植 | 中。防目录穿越（只取 basename）；须支持 Range 拖视频进度；不存在 404。公开口径是现状（Agnes 参考图拼公网地址也靠它），迁移不擅自加鉴权 |
| 28 | POST `/api/media/delete` | POST `/api/media/delete` | routes/media | 会话 | 待移植 | 低。按名批量删（basename），回删除数 |
| 29 | GET `/api/settings` | GET `/api/settings` | routes/settings | 会话 | 待移植 | 中。`.env` 白名单 8 项回显（密钥永不回显）+ Agnes 是否已配置；其中 5 项现后端只写不读（§7），照抄 |
| 30 | POST `/api/settings/reveal-key` | POST `/api/settings/reveal-key` | routes/settings | 会话+管理密码 | 待移植 | 中。验管理密码后回显管理密钥 |
| 31 | POST `/api/settings/reset-key` | POST `/api/settings/reset-key` | routes/settings | 会话+仅本机 | 待移植 | 中。须 `confirm:"RESET"`；新密钥写 `.env`（600、原子写），重启生效；非回环 403（反代口径同 #5） |
| 32 | PUT `/api/settings` | PUT `/api/settings` | routes/settings | 会话 | 待移植 | 中。白名单写 `.env`，剥 CR/LF 防注入；Agnes Key 只写不回显、空值不改；改后需重启 |
| 33 | POST `/api/chat` | POST `/api/chat` | routes/chat | 会话 | 待移植 | 高。群聊（成员人设）：后台 gen job、成员并行、单成员失败带 error 不拖垮整组；空成员/空消息 400；无可用号 503；触发旁聊清理检查。请求体为强类型模型（members/message/history），422 形状须对齐或前端可读（§8 errText） |
| 34 | POST `/api/chat/single` | POST `/api/chat/single` | routes/chat | 会话 | 待移植 | 高。同上单聊；首页创作台与旧画布助理都走它 |
| 35 | GET `/api/ledger` | GET `/api/ledger` | routes/ledger | 会话 | 待移植 | 低。`{notes, projects}`；文件损坏回空不 500 |

#### 台账、清理、旧画布、协议透传（11）

| # | Python 路由 | Fastify 路由 | 模块 | 鉴权 | 状态 | 难度/风险 |
|---|---|---|---|---|---|---|
| 36 | PUT `/api/ledger` | PUT `/api/ledger` | routes/ledger | 会话 | 待移植 | 低。整包写 `ledger.json`（原子写） |
| 37 | GET `/api/cleanup/status` | GET `/api/cleanup/status` | routes/cleanup | 会话 | 待移植 | 低。清理开关/间隔/上次结果/是否到期 |
| 38 | GET `/api/cleanup/list` | GET `/api/cleanup/list` | routes/cleanup | 会话 | 待移植 | 高。逐启用账号跑清理子进程只读清单（现依赖 Python muse-cli，替代方案见 §11）；单账号超时 10 分钟 |
| 39 | POST `/api/cleanup/run` | POST `/api/cleanup/run` | routes/cleanup | 会话 | 待移植 | 高。手动触发删除（默认 force）；一天最多一次限频（force 跳过）；单账号超时 30 分钟；规则：删 is_thread 且非 primary 且 >7 天未更新 |
| 40 | POST `/api/canvas/image` | POST `/api/canvas/image` | routes/canvas | 会话 | 待移植 | 高。后台 gen job；调度选号+额度失败换号；结果媒体 URL 转存本地 `/media/`；空提示词 400 |
| 41 | POST `/api/canvas/video` | POST `/api/canvas/video` | routes/canvas | 会话 | 待移植 | 高。同上；`model` 为 Agnes 模型时走 Agnes 通道（不占账号池）；refs 首张作首帧 |
| 42 | GET `/api/canvas/task/{task_id}` | GET `/api/canvas/task/:task_id` | routes/canvas | 会话 | 待移植 | 中。先查 gen job，再查群聊任务；不存在回 `status:"failed"`+error（**不** 404，与 #10 不同，照抄） |
| 43 | GET `/api/canvas/workflow` | GET `/api/canvas/workflow` | routes/canvas | 会话 | 待移植 | 中。多工作区形状；兼容旧单画布 `{nodes,edges}` 自动包装；无文件回空工作区 |
| 44 | PUT `/api/canvas/workflow` | PUT `/api/canvas/workflow` | routes/canvas | 会话 | 待移植 | 中。须含 `workspaces` 数组否则 400；整包原子写 600；前端有 keepalive 保存路径（关页时），body 体积上限须够大 |
| 45 | GET `/api/protocol/{aid}/sessions` | GET `/api/protocol/:aid/sessions` | routes/protocol | 会话 | 待移植 | 高。协议内核 unary 透传（账号 VM 会话列表）；账号不存在 404；内核异常统一 502 |
| 46 | GET `/api/protocol/{aid}/fs` | GET `/api/protocol/:aid/fs` | routes/protocol | 会话 | 待移植 | 高。同上文件列表，`path` 默认 `/home/hatch/workspace` |

#### 更新、控制台（18）

| # | Python 路由 | Fastify 路由 | 模块 | 鉴权 | 状态 | 难度/风险 |
|---|---|---|---|---|---|---|
| 47 | GET `/api/protocol/{aid}/approvals` | GET `/api/protocol/:aid/approvals` | routes/protocol | 会话 | 待移植 | 高。协议透传待审批列表 |
| 48 | GET `/api/protocol/{aid}/spaces` | GET `/api/protocol/:aid/spaces` | routes/protocol | 会话 | 待移植 | 高。协议透传空间列表 |
| 49 | GET `/api/update/check` | GET `/api/update/check` | routes/update | 会话 | 待移植 | 中。查 GitHub 最新 Release 与 `VERSION` 比对，缓存 1 小时，`force` 跳缓存；无网/404 回可读 error 不 500 |
| 50 | POST `/api/update/apply` | POST `/api/update/apply` | routes/update | 会话 | 待移植 | 高。一键更新：下载绿色包覆盖程序文件，保留 data/.env/config/runtime 等，更新前备份、失败回滚、exe 写 `.new` 待启动器换。Node 版包形态变化后覆盖清单须重定（§9.4） |
| 51 | POST `/api/update/restart` | POST `/api/update/restart` | routes/update | 会话 | 待移植 | 高。延迟 0.5s 自重启进程使更新生效；宝塔守护下须与进程守护配合（自杀式重启会被守护拉起，口径要真测） |
| 52 | GET `/api/console/channels` | GET `/api/console/channels` | routes/console | 会话 | 待移植 | 低。唯一通道 protocol，内核缺失时如实 `available:false`，不回退 |
| 53 | GET `/api/console/accounts` | GET `/api/console/accounts` | routes/console | 会话 | 待移植 | 中。账号富集（proxy_source/quota_score）+ `sort=quota|label` + 当前激活号 |
| 54 | POST `/api/console/switch` | POST `/api/console/switch` | routes/console | 会话 | 待移植 | 低。切激活号；`smart` 或空 id 时按额度分自动选；落盘 console.json |
| 55 | GET `/api/console/quota` | GET `/api/console/quota` | routes/console | 会话 | 待移植 | 中。额度看板聚合（分数、最佳号、到期/高用量告警），只读落盘快照 |
| 56 | GET `/api/home-summary` | GET `/api/home-summary` | routes/console | 会话 | 待移植 | 中。首页聚合（health/accounts/quota/groups/proxy/tasks/media/cleanup），5 秒缓存，单项失败只缺该项；perf 可压缩白名单内 |
| 57 | POST `/api/console/quota/refresh` | POST `/api/console/quota/refresh` | routes/console | 会话 | 待移植 | 高。批量刷额度后台 job，并发 4、10 分钟内刷过的跳过（`force` 跳过此限）；回 started/skipped 名单 |
| 58 | GET `/api/console/chat/{aid}` | GET `/api/console/chat/:aid` | routes/console | 会话 | 待移植 | 低。私聊记录（落盘 chats.json），无记录回空 messages |
| 59 | POST `/api/console/chat/{aid}/clear` | POST `/api/console/chat/:aid/clear` | routes/console | 会话 | 待移植 | 中。清私聊记录 + 重置该号协议 session 映射 |
| 60 | POST `/api/console/chat` | POST `/api/console/chat` | routes/console | 会话 | 待移植 | 高。私聊后台 gen job；用户消息先落盘、回复后追加；附件上限 4 个/单条 3M 字符（data:image、http、/media/ 三形态）；聊天内 `/生图`、`/生视频` 指令走媒体通道；媒体转存本地；指定号不换号、额度失败标记冷却 |
| 61 | GET `/api/console/groups` | GET `/api/console/groups` | routes/console | 会话 | 待移植 | 低。群列表（含成员与 history） |
| 62 | POST `/api/console/groups` | POST `/api/console/groups` | routes/console | 会话 | 待移植 | 低。建群，成员为空 400 |
| 63 | PUT `/api/console/groups/{gid}` | PUT `/api/console/groups/:gid` | routes/console | 会话 | 待移植 | 低。改名/成员/history（清话题上下文）；群不存在 404；成员改空 400 |
| 64 | DELETE `/api/console/groups/{gid}` | DELETE `/api/console/groups/:gid` | routes/console | 会话 | 待移植 | 低。群不存在 404 |

#### 群任务、下载、admin 兼容、健康与页面（14）

| # | Python 路由 | Fastify 路由 | 模块 | 鉴权 | 状态 | 难度/风险 |
|---|---|---|---|---|---|---|
| 65 | POST `/api/console/groups/{gid}/clear` | POST `/api/console/groups/:gid/clear` | routes/console | 会话 | 待移植 | 低。清 history + 本群任务记录，群与成员保留 |
| 66 | POST `/api/console/groups/{gid}/task` | POST `/api/console/groups/:gid/task` | routes/console | 会话 | 待移植 | 高。群聊派活后台任务，四模式 parallel/review/relay（1–3 跳）/commander + kind=conclude 沉淀；边跑边露 replies 供轮询；完成后 history 落盘（保留 50 轮、回复截 2000 字，conclude 不进上下文） |
| 67 | GET `/api/console/tasks` | GET `/api/console/tasks` | routes/console | 会话 | 待移植 | 低。全部群任务倒序 |
| 68 | GET `/api/console/tasks/{tid}` | GET `/api/console/tasks/:tid` | routes/console | 会话 | 待移植 | 低。不存在 404 |
| 69 | GET `/api/downloads/account-login` | GET `/api/downloads/account-login` | routes/downloads | 会话或管理密钥 | 待移植 | 中。下 `data/downloads/Muse账号登录器.zip`（内含代理凭据，故不走静态）；文件不在 404；中文文件名头编码须对齐 |
| 70 | GET `/admin/accounts` | GET `/admin/accounts` | routes/admin | 管理密钥 | 待移植 | 中。登录器同步兼容口；脱敏列表。guard 对 `/admin/*` 另有规则：浏览器 HTML 请求未登录 302 回首页、程序带密钥直通 |
| 71 | POST `/admin/accounts` | POST `/admin/accounts` | routes/admin | 管理密钥 | 待移植 | 中。上号同步新增；无代理时注入全局代理 |
| 72 | PATCH `/admin/accounts/{aid}` | PATCH `/admin/accounts/:aid` | routes/admin | 管理密钥 | 待移植 | 中。同步更新；代理 override 记/清与回落全局（此口不做代理真连验证，与 #18 不同，照抄） |
| 73 | GET `/healthz` | GET `/healthz` | routes/health | 公开 | 待移植 | 低。`{status:"ok", kernel:"protocol"}` |
| 74 | GET `/readyz` | GET `/readyz` | routes/health | 公开 | 待移植 | 低。同上（现实现与 healthz 无区别，照抄） |
| 75 | GET `/` | GET `/` | routes/pages | 公开 | 待移植 | 中。吐 index.html 并注入本地 css/js 版本指纹，`no-store`；与静态挂载的优先级须对齐 |
| 76 | GET `/index.html` | GET `/index.html` | routes/pages | 公开 | 待移植 | 中。同上（同一处理函数双装饰器） |
| 77 | GET `/canvas.html` | GET `/canvas.html` | routes/pages | 公开 | 待移植 | 低。带 `?embed=1` 吐旧画布本体（no-store），否则 302 `/#/canvas` |
| 78 | GET `/canvas` | GET `/canvas` | routes/pages | 公开 | 待移植 | 低。同上双装饰器 |

### 1.2 openai_api.py（10 条，统一前缀 `/v1`）

鉴权：本层自拦（guard 不拦 `/v1`）；未配置管理密钥 503 不裸奔，密钥错 401。
错误形状与工作台不同：OpenAI 形 `{"error":{message,type,code,param}}`，
Anthropic 口（#87）用 Anthropic 形。模型表与别名照抄（含 gpt-4o 等别名映射，
以代码 `MODELS`/`MODEL_ALIASES` 为准）；usage 为字符粗估（非计费口径）；
工具调用走提示词协议（注入指令块、解析 tool_calls/tool_use/function_call、
容忍裸 JSON/XML/函数式写法、拒绝时带纠正重试一次）；无状态多轮历史拍平为
单条 user prompt 交内核（system 仅首连并入的代价照旧）；选号轮转、失败切号
（最多试 5 个候选）、额度失败结构化冷却。

| # | Python 路由 | Fastify 路由 | 模块 | 状态 | 难度/风险 |
|---|---|---|---|---|---|
| 79 | GET `/v1/models` | GET `/v1/models` | routes/openai | 待移植 | 低 |
| 80 | GET `/v1/models/{model_id}` | GET `/v1/models/:model_id` | routes/openai | 待移植 | 低。别名解析后查表，不存在 404 `model_not_found` |
| 81 | POST `/v1/chat/completions` | POST `/v1/chat/completions` | routes/openai | 待移植 | 高。OpenAI 形；`stream:true` SSE 伪流式（§5.1）；tools/tool_choice；messages 可带图片；非法 body 400 OpenAI 形 |
| 82 | POST `/v1/responses` | POST `/v1/responses` | routes/openai | 待移植 | 高。Responses 形（Codex）；input 字符串/数组；流式为带 `event:` 名与 sequence_number 的事件序列 |
| 83 | POST `/v1/messages` | POST `/v1/messages` | routes/openai | 待移植 | 高。Anthropic 形（Claude Code）；x-api-key 鉴权；tool_use/tool_result；流式 message_start…message_stop 事件序列；错误形独立 |
| 84 | POST `/v1/images/generations` | POST `/v1/images/generations` | routes/openai | 待移植 | 高。文生图同步长请求；size 透传内核，quality/output_format/background/response_format 静默忽略回 url（现状照抄）；n 张；内核缺失 503 |
| 85 | POST `/v1/images/edits` | POST `/v1/images/edits` | routes/openai | 待移植 | 高。multipart 手写解析（单/多参考图）；n 钳制；错误口径与 #84 一致 |
| 86 | POST `/v1/videos` | POST `/v1/videos` | routes/openai | 待移植 | 高。JSON 与 multipart 双形态（画布脚本形态）；seconds→duration、size 透传；返回任务 id 或直接 completed+url；登记落盘 video_tasks.json |
| 87 | GET `/v1/videos/{video_id}` | GET `/v1/videos/:video_id` | routes/openai | 待移植 | 中。查登记并向内核刷新状态（内核提供 status 时）；重启后仍可查；不存在 404 `video_not_found` |
| 88 | GET `/v1/videos/{video_id}/content` | GET `/v1/videos/:video_id/content` | routes/openai | 待移植 | 中。按登记 url 转发视频二进制（data URL 解码 / http 拉取）；无内容 404 可读码；`Content-Disposition: inline`。注：ApiDocs 示例里的 `/v1/media/xxx.mp4` 只是文档示例，**无此路由** |

### 1.3 canvas_pro.py（4 条）+ 独立反代端口

无限画布本体是上游 Node 服务（`@basketikun/infinite-canvas@1.0.0`，MIT，
不 fork 不改 dist），由 shell 子进程守护拉起、只绑 `127.0.0.1:17372`；
对外只有鉴权反代端口 18611（原始 TCP 透传，见 §5.2）。以下 4 条在 shell
主端口 18610 上。

| # | Python 路由 | Fastify 路由 | 模块 | 鉴权 | 状态 | 难度/风险 |
|---|---|---|---|---|---|---|
| 89 | GET `/api/canvas-pro/status` | GET `/api/canvas-pro/status` | routes/canvas-pro | 会话 | 待移植 | 中。enabled/available/state/reason/端口/Node 版本/上游版本/重启数/渠道预置状态/data_dir；顺带按实际 shell 端口对齐渠道 baseUrl |
| 90 | POST `/api/canvas-pro/restart` | POST `/api/canvas-pro/restart` | routes/canvas-pro | 会话 | 待移植 | 高。重启画布子进程+反代；无 Node/vendor 时优雅降级不崩 shell |
| 91 | GET `/canvas-pro` | GET `/canvas-pro` | routes/canvas-pro | 会话（页内自检） | 待移植 | 中。入口页（静态 canvas-pro.html）：探状态、iframe 嵌反代端口、https 混合内容时明说并给直达链接、不可用时给旧画布入口 |
| 92 | GET `/canvas-pro/` | GET `/canvas-pro/` | routes/canvas-pro | 同上 | 待移植 | 低。双装饰器同处理 |

子进程守护口径（随 #89–92 一并移植）：退让重启（1/2/5/10/30s）、健康探活
`/health`、外部已有服务时不重复拉起（external 标记）、渠道预置
（GET 合并后 PUT `/api/channels`，补缺不覆盖、托管项对齐 baseUrl 与 apiKey、
用户自建渠道不动）、日志落 `data/canvas-pro/canvas-pro.log`（>5MB 清空）、
关停时收子进程与反代连接。无 Node/未 vendor/崩溃一律降级旧画布，shell 照常起。

### 1.4 mcp_bridge.py（1 条，19 个工具）

| # | Python 路由 | Fastify 路由 | 模块 | 鉴权 | 状态 | 难度/风险 |
|---|---|---|---|---|---|---|
| 93 | POST `/mcp` | POST `/mcp` | routes/mcp | 管理密钥（仅 Bearer） | 待移植 | 高。JSON-RPC 2.0 单端点：`initialize`（protocolVersion 2024-11-05）/ `tools/list` / `tools/call`；未知工具回错误不崩；不暴露 cookie |

19 个工具逐项对齐（工具名与 inputSchema 照抄）：账号类 `accounts_list`、
`quota_overview`、`chat`、`protocol_sessions`；生成类 `image_generate`、
`video_generate`（可走 Agnes）；画布读 `canvas_get`、`canvas_workflow_get`；
画布写 `canvas_node_create`、`canvas_node_update`、`canvas_node_delete`、
`canvas_connect`、`canvas_disconnect`、`canvas_config_batch`、
`canvas_arrange`、`canvas_generate`、`canvas_result_get`、
`canvas_workflow_put`（高危，须 `confirm=true`）。画布数据与前端共用
`data/canvas.json`，写后前端刷新即见；远程媒体转存 `data/media`
（上限 300MB）；节点类型/行布局/尺寸表照抄。

## 2. 无路由支撑模块（13 个，随路由一并移植）

| Python 模块 | 行数 | 职责 | Fastify 归属 | 难度/风险 |
|---|---|---|---|---|
| `accounts.py` | 1,182 | 账号池：导入/导出/验活/额度/保活/代理归一与脱敏/冷却清理 | services/account-pool | 高。落盘兼容与脱敏是红线（§6） |
| `auth.py` | 208 | 管理密码、会话、guard、API key 校验 | services/auth + 中间件 | 中。哈希/会话格式兼容 |
| `console.py` | 606 | 控制台：额度看板、私聊、群聊四模式派活、任务落盘 | services/console | 高。模式语义与落盘形状 |
| `cleanup.py` | 185 | 旁聊清理调度/限频/状态，子进程执行 | services/cleanup | 高。执行器替代见 §11 |
| `agnes.py` | 160 | Agnes 视频通道：建任务/轮询/下载转存 | services/agnes | 中。参考图公网 URL 拼接、5 张上限、720P/4–12s 钳制 |
| `perf.py` | 156 | gzip/brotli、缓存头、index 指纹注入 | 中间件 | 中。流式/长耗时透传不缓冲（§4） |
| `scheduler.py` | 337 | 选号轮转、额度分类、冷却退让、失败换号、并发信号量（默认 8） | services/scheduler | 高。冷却落盘字段与分类文案照抄 |
| `proxy_pool.py` | 102 | 代理订阅解析（行 URL/Clash YAML/base64；ss/vmess 等标注 unsupported） | services/proxy-pool | 低。纯解析；注：现无路由直接暴露它，随模块保留能力 |
| `proxy_test.py` | 100 | 代理真连验证（手写 SOCKS5/HTTP CONNECT） | services/proxy-test | 中。不带凭据探 muse.ai:443 |
| `self_update.py` | 156 | 一键更新下载/覆盖/备份/回滚/自重启 | services/self-update | 高。包形态变化（§9.4） |
| `muse_protocol.py` | 1,623 | 协议层：手写 protobuf、Noise XX 帧、媒体候选解析、history 兜底、审批解析、creds 缓存 | protocol/muse-protocol | **最高**。字节级对齐，须黄金样本回归 |
| `protocol_kernel.py` | 1,058 | 内核：每账号长连接+旁聊 session、串行发送、断线重连、媒体生成、附件上传、unary 透传、SOCKS opener | protocol/kernel | **最高**。WS 客户端+代理+session 落盘 |
| `__init__.py` | 0 | 包标记 | — | 随删除清单处理 |

## 3. 全局行为对齐（路由之外）

- **guard 口径**：`/api/*` 除公开集 {auth/status、auth/setup、auth/login、
  auth/logout、auth/reset-password、health} 外，无密码回 401「请先设置管理密码」、
  未登录回 401「请先登录工作台」；`/admin` 与 `/admin/*` 未登录且无管理密钥时，
  浏览器 HTML 请求 302 回 `/`，其余 401；`/v1`、`/mcp`、`/media/*`、页面与静态
  不被 guard 拦（各自鉴权见矩阵）。Fastify 用 onRequest/preHandler 钩子等价实现，
  注意与静态托管、404 的先后顺序。
- **错误形状三套并存，照抄不统一**：工作台 `{"detail": "..."}`（含 422 数组形）；
  `/v1` OpenAI 形；`/v1/messages` Anthropic 形。前端 errText 已兼容三套（§8）。
- **后台任务两套**：账号 job（内存、去重、查 `/api/accounts/jobs`）与
  gen job（落盘 gen_jobs.json、保留 100 条、重启把 running 标记 failed
  「服务重启，生成中断，请重试」）。群任务第三套（落盘 group_tasks.json、
  保留 200 条、重启 running 标记 failed）。三套状态机与文案照抄。
- **启动/关停**：启动即起清理日循环（每小时醒来查到期）与 canvas-pro 守护；
  关停收 canvas 子进程。Node 版用 Fastify onReady/onClose + 信号处理等价，
  宝塔守护下 SIGTERM 须能干净退出（不留画布孤儿进程）。
- **并发口径**：调度全局信号量默认 8（`SCHED_MAX_CONCURRENT`）；批量刷额度
  并发 4；每账号协议长连接串行发送、按 scope（private/group:{gid} 等）隔离 session。

## 4. 静态托管与 perf 口径

- `shell/web` 全量静态：index/canvas/canvas-pro 三页 + js/css/assets；
  Vue/ElementPlus 走 unpkg CDN（现状，迁移不改前端则照旧）。
- 缓存：主人定 `Cache-Control: no-store` 拉最新版，慢靠压缩与合并；
  带版本指纹的静态资源长缓存、ETag 304、无指纹 js no-store
  （细节以 `perf.py` 与 test_perf 为准逐项对齐）。
- 压缩：gzip（有 brotli 优先 brotli）；只压 GET 静态与小型 JSON 白名单
  {home-summary、health、accounts、console/quota、console/groups、tasks、media}，
  最小 512 字节；`/v1`、`/mcp`、聊天/生成/流式一律透传不缓冲——
  Fastify 压缩插件必须按此白名单配置，**绝不能攒 SSE**。
- index 注入本地资源版本指纹（任一 js/css/html 变化指纹变），响应 no-store。

## 5. WebSocket / SSE 全量盘点

grep 口径：`websocket|WebSocket|StreamingResponse|text/event-stream|EventSource|ws://|wss://`
全仓（后端+前端+launcher+packaging）。结论：**服务端无 WS 路由、前端无
EventSource/WebSocket 直连**；长任务靠轮询（gen job 3s、群任务轮询、账号 job）。
WS/SSE 只出现在以下四处，逐项对齐：

### 5.1 SSE 出口（3 条，伪流式）

| 出口 | 触发 | 帧格式 | 头 |
|---|---|---|---|
| POST `/v1/chat/completions` | `stream:true` | `data: {chat.completion.chunk}\n\n`，正文 24 字一片，tool_calls 整块一帧，末帧 finish_reason + `data: [DONE]` | `text/event-stream`、`Cache-Control: no-cache`、`X-Accel-Buffering: no` |
| POST `/v1/responses` | `stream:true` | `event: response.*\ndata: {...sequence_number}\n\n` 事件序列（created→output_item.added→content_part.added→output_text.delta→…→completed） | 同上 |
| POST `/v1/messages` | `stream:true` | `event: message_start/content_block_*/message_delta/message_stop` Anthropic 事件序列 | 同上 |

口径：内核只有整段返回，**拿到全文后分片**，首 token 延迟 = 全程延迟，
格式与真流式一致——迁移照抄伪流式，不借机改真流式（要改另行拍板）。
Fastify 须以原始流写出并逐帧 flush；压缩中间件与宝塔 nginx 均不得缓冲
（`X-Accel-Buffering: no` 保留，nginx 侧 `proxy_buffering off` 见 §9）。

### 5.2 canvas-pro 反代透传（WS + SSE + 上传下载）

现 Python 实现是原始 TCP 透传（`canvas_pro.py` 独立监听 18611）：
先鉴权（工作台会话或管理密钥，未授权 401；画布未就绪 502），改写
Host/Origin、剥掉 Cookie/管理密钥再转发，64K 块双向 pump 不缓冲，
故上游 WS（`/events`、`/api/storage/events`）Upgrade 与 SSE 原样通过；
仅 HTML 文档响应走缓冲路径注入暗色主题 CSS 变量。

**https 定版（主人规格，取代「18611 http 内嵌」路线）**：规格文件在主工作区
`integrator/shell/docs/canvas-https-node.md`（commit 9e90b01；Python 参考实现
06f2093 已本地真跑验收，只读参照、不改主工作区）。要点：

- 不用 18611 http 内嵌（https 页面嵌 http 被混合内容拦截，主人已实测）；
  nginx 443 现有 https 入口足够，**无需新增端口/安全组放行**；证书仅覆盖
  `muse-api.yqtoolbox.cn`（至 2027-03-29），子域名方案需新证书，不采用。
- **Fastify 同源代理画布根路径**：画布本体只绑 `127.0.0.1:17372` 永不对外；
  `/canvas-pro` 入口页 iframe 同源内嵌 `/create`，https/http 均无混合内容；
  18611 独立端口仅保留作直达/MCP 备用，用户入口不依赖它、不要求放行。
- 需代理的根路径（与工作台自有路由不冲突）：页面 `/create`、`/canvas`、
  `/canvas/:id`、`/assets`、`/prompts`、`/skills`、`/extensions/:id`
  （`/canvas?embed=1` 保留旧画布，#78 口径不变）；API `/api/storage`、
  `/api/storage-inspection`、`/api/channels`、`/api/models`、`/api/plugins`、
  `/api/assets`、`/api/workspace-config`、`/api/network`、`/api/archive`、
  `/api/tools`（全方法，含 SSE 与 multipart，流式透传不缓冲）；静态
  `/assets/*`（`/assets/icons/*` 工作台图标本地优先）、`/icons/*`、
  `/plugins/*`、`/agents/*`、`/sponsors/*`、`/__plugin_modules__/*`、
  `/logo.svg`、`/config.js`、`/plugin-files-sw.js`；
  WS `/events`、`/api/storage/events`（Upgrade 透传双向转发）；
  `/mcp` 归工作台 MCP（#93），画布 MCP 走 18611 备用，不混。
- 鉴权与转发：每个代理连接先过会话或管理密钥，未授权 401（全局 `/api`
  守卫对画布 API 前缀同样放行管理密钥）；转发改写 Host/Origin/Referer 为
  `http://127.0.0.1:17372`，剥 Cookie/Authorization/x-api-key；
  HTML 注入暗色主题 + 首页链接垫片（logo `href="/"` 改跳 `/create`）；
  保留 basketikun MIT 版权声明；渠道预置不变（baseUrl 指自家 `/v1`）。
- 这组同源代理路由是**规格新增对齐项**，不计入本 worktree 的 93 条
  （本分支 Python 尚无此实现，参考实现在主工作区 06f2093）；矩阵 #91
  入口页行为按本规格实现（同源内嵌 `/create`），不再拼 18611 iframe。
  部署验收清单按规格文件（§9.5 原样收录）。

Fastify 实现提示：同源代理可用 `@fastify/http-proxy` 或原始透传，
但 WS Upgrade、SSE 不缓冲、multipart 流式、HTML 注入四件事必须逐项真测；
若插件做不到 HTML 注入与头改写的精确口径，宁可手写透传层。

### 5.3 协议内核 WS 客户端（最高风险）

`protocol_kernel._connect` 用 `websockets` 库连 Muse 网关
`wss://hatch.metaaivm.com/v1/noise`（gatewayUrl 归一、非官方域回退默认），
之上跑 Noise XX（`Noise_XX_25519_AESGCM_SHA256`，现依赖 `noiseprotocol`）
+ 手写 protobuf 分帧（chunk→service_req→service_frame→app，单 chunk 上限
60,000 字节）。每账号一条长连接 + 一个旁聊 session，串行发送，reader
后台任务收帧，断线重连重建 session；出站可走账号 SOCKS5/HTTP 代理
（手写 SOCKS opener）；WS keepalive 已开启（有测试锁定）。

Node 移植要求：WS 客户端须支持代理（socks5/socks5h/http/https）与
自定义头（cookie 鉴权走网关凭据流程：auth/check→wake→lease-vm 轮询→
hatch/token→noise-notary-token）；Noise XX 需 Node 实现并与 Python 版
做字节级黄金样本对拍（握手帧、加解密 nonce 顺序、chunk 切分）；
protobuf 只需 varint/length-delimited/32·64 位跳过的手写编解码等价物。
此项不过关，聊天/生图/生视频/协议透传/MCP 生成类工具全部不可用，
故列为迁移第一阶段的攻坚项（§10）。

### 5.4 其余 WS 提及（非服务端面）

- `console.py` 注释：缺 noiseprotocol/websockets 时明确未接入、不回退无头
  ——Node 版对应为协议模块加载失败时 channels 如实报不可用。
- `launcher/cleanup_chats.py`：依赖 muse-cli 的 Noise WS 做旁聊清理
  （替代方案见 §11，属删除清单难点）。
- `packaging/build_green.py` 依赖清单含 `websocket-client`、`websockets`
  ——随 Python 打包一并删除（§11）。
- 前端：无 WS/SSE 客户端代码，全部轮询；迁移不引入新长连接。

## 6. 数据文件格式与兼容要求

总口径：`data/` 与根 `.env` **零迁移原样读写**；JSON 均为 UTF-8、
`ensure_ascii=False`（中文不转义）；时间戳以秒级 epoch 为主
（私聊消息 `at` 为毫秒，照抄）；未知字段一律保留不丢；
写盘普遍为同目录临时文件 + `os.replace` 原子写，敏感文件 0600。
Node 版收口到统一 store 层实现同一口径（临时文件须同目录、写后 rename；
Windows 上 rename 覆盖语义与权限位差异须真测，0600 在 Windows 为尽力而为）。

| 文件 | 形状（结构） | 读写方 | 兼容要点 |
|---|---|---|---|
| `data/accounts.json`（兼容 `data/data/accounts.json` 嵌套布局，及 `MUSE_ACCOUNTS_FILE` 指定路径） | 顶层 list[账号]，或 `{"accounts":[...]}` 包装（读到哪种写回哪种、包装其它键保留）。账号字段：`id/label/cookies{}/cookies_exp{}/expires_at/expiry_anchor/enabled/created_at/last_used/last_keepalive/use_count/ok/note/synced_at/proxy{server,username,password}|null/quota{...}/proxy_status/video_*_cooldown_*/image_cooldown_*/quota_cooldown_*/checked_at` + 未知字段 | accounts.py 主写；openai_api/protocol_kernel/cleanup 只读；每次操作重读盘再改再写 | **红线**：含 cookie 与代理明文，0600、fsync、目录 fsync；文件损坏抛错且**绝不覆盖原文件**；脱敏视图口径见 #8；quota 形状 `{plan,weekly_used_pct,weekly_reset,weekly_reset_at,weekly_reset_text,quota_status,usage_state,unlimited,extra_left,extra_balance,extra_total,extra_used_pct,extra_expires,extra_label,found,source,checked_at}` |
| `data/quota-action.json` | `{action_id}` 额度 Server Action id 缓存（与 accounts 同目录） | accounts.py 读写 | 可再生缓存；`MUSE_SUB_ACTION_ID` 可覆盖发现结果 |
| `data/auth.json` | `{salt, hash, created_at}`，PBKDF2-HMAC-SHA256、200,000 轮、salt 16 字节 hex | auth.py | 0600；Node `crypto.pbkdf2` 同参数即可验旧密码，**不要求用户重设密码** |
| `data/auth-sessions.json` | `{<令牌SHA256>: {exp, remember}}`，只存哈希 | auth.py | 0600；旧会话迁移后继续有效（Cookie 名以现 `auth.py` 常量为准原样保留）；过期项写入时清理 |
| `data/sessions.json` | `{<account_id:scope 键>: <旁聊 session_id>}` | protocol_kernel | 0600；重启恢复同一旁聊真上下文；清私聊时删对应键 |
| `data/groups.json` | `{"groups":[{id,name,members:[{account_id,label,role,...}],history:[{message,mode,task_id,at,replies:[{label,reply}]}],created_at}]}`，history 保留 50 轮 | console.py | 0600；成员形状前端定义、后端透传，迁移不收紧校验 |
| `data/console.json` | `{active_account_id}` | console.py | 0600 |
| `data/chats.json` | `{"accounts":{<aid>:{messages:[{role,content,at(毫秒),media:[{kind,url}]}],updated_at}}}`，每号保留最近 200 条 | console.py | 0600；用户消息先落盘、回复后追加的顺序口径保留 |
| `data/group_tasks.json` | `{"tasks":[{id,group_id,group_name,mode,kind,relay_limit,channel,message,status,created_at,finished_at,replies:[{account_id,label,role_label,kind,at,status,reply,media,channel_used,fallback,elapsed_s|error}],summary,attachments}]}`，保留 200 条 | console.py | 重启 running→failed「服务重启，任务中断」；边跑边写 replies |
| `data/gen_jobs.json` | `{"tasks":[{id,task_id,kind,status,created_at,finished_at,result,error,error_detail}]}`，保留 100 条 | main.py | 0600；重启 running→failed「服务重启，生成中断，请重试」；result 内媒体已转存本地路径不塞 data URL |
| `data/video_tasks.json` | `{"tasks":[{id,model,status,progress,created_at,seconds,size,url,error,account_id}]}`，保留 200 条；超 1MB 的 data URL 不落盘（重启后 GET 在、/content 404 不假装） | openai_api.py | 0600、带 pid+随机后缀临时名防并发交错；文件损坏回空不拖垮服务 |
| `data/proxy.json` | `{global:"<代理URL>", overrides:[aid...]}` | main.py | 0600；含代理凭据按敏感文件对待；全局变更同步跟随者账号的 proxy 字段 |
| `data/ledger.json` | `{notes, projects:[...]}`（PUT 整包透传） | main.py | 损坏回空不 500 |
| `data/canvas.json` | `{workspaces:[{id,name,nodes,edges,groups,clips,pan,zoom}], active}`；兼容旧 `{nodes,edges}` 单画布读法 | main.py + mcp_bridge 共写 | 0600；前端与 MCP 共用同一文件，两写方口径一致；节点字段前端/MCP 定义、透传保留 |
| `data/cleanup-state.json` | `{last_run,last_trigger,last_result,running}` | cleanup.py | 限频依据；running 残留时口径照抄 |
| `data/cleanup-list.json` | 清理清单 `{total,thread_count,deletable_count,recent_thread_count,listed_at,...}` | cleanup 子进程写、cleanup.py 读 | 0600；可再生 |
| `data/media/` | 转存媒体文件（图片/视频），文件名即 `/media/{name}` | agnes/mcp_bridge/main 写，main 读删 | 单文件下载上限 300MB；不做格式转换；删除只按 basename |
| `data/downloads/` | `Muse账号登录器.zip` 等待下载件 | 部署侧放入，main 读 | 不进 git、不进绿色包默认内容（现状） |
| `data/canvas-pro/` | 上游画布数据目录（含 `private/` 渠道密钥、`projects/`）+ `canvas-pro.log` | 画布子进程自有 | **整目录原样保留**，Node 版只传 `--data-dir`；备份 data 即备份画布；按凭据库保管；`CANVAS_PRO_DATA_DIR` 可改 |
| `data/home/`、`logs/`、`tmp/` | 绿色包便携环境（HOME/XDG/TEMP 重定向）、日志与 pid | launcher | 打包形态相关（§9），服务器部署不依赖 |
| `data/.kernels-ready.json` | 内核/技能就绪状态 `{id:bool}` | launcher.py | 随 launcher Python 化处置（§11） |
| `data/backup-update-<时间戳>/`、`data/.update-stage-<时间戳>/` | 一键更新备份与暂存 | self_update.py | 更新流程产物，保留/清理口径随 §9.4 重定 |
| 根 `.env` | `KEY=VALUE` 行式；管理密钥、Agnes Key、设置白名单 | launcher 生成、settings 读写、多模块兜底读 | 0600；解析口径：剥引号、忽略注释行；写入口剥 CR/LF；**不进 git** |
| 根 `VERSION`、`config.json` | 版本号文本；上号器配置（自更新保留不动） | update/launcher/上号器 | 保留 |
| `vendor/infinite-canvas/`、`runtime/node/` | 画布 vendor 与内嵌 Node（构建期现装，不进 git） | install_canvas 生成、canvas_pro 消费 | 锁定版本+SHA 校验口径保留（§9） |

损坏文件口径**不统一、照抄**：accounts.json 损坏抛错不覆盖；
auth/console/ledger/canvas/video_tasks 等损坏多为回默认值继续跑。
迁移验收须逐文件用旧 data 样本（脱敏构造）做读写往返对拍，
并验「Node 版写过的文件 Python 版仍能读」（删除 Python 前的回滚保证）。

## 7. 环境变量全量

来源口径：`os.environ/os.getenv` 代码引用 + `.env.example` + 设置白名单 +
launcher/脚本注入。敏感值不抄。优先级通则：进程环境 > 根 `.env` 兜底
（管理密钥、Agnes 两项如此）；设置页改 `.env` 后需重启生效。

| 变量 | 用途 | 默认/口径 | 迁移处置 |
|---|---|---|---|
| `MUSE2API_KEY` | 管理密钥（/v1、/mcp、/admin、画布渠道、登录器同步共用） | launcher 首跑生成 `m2a_…` 写 `.env`；未配置时 /v1、/mcp 503/401 不裸奔 | 保留同名同口径 |
| `UPSTREAM_API_KEY` | 管理密钥别名（env 优先于 .env 的 MUSE2API_KEY） | — | 保留别名兼容 |
| `MUSE2API_HOST` | 绑定地址（.env.example/launcher 注入） | 127.0.0.1；注：后端代码实际未读它，绑定由启动命令决定 | Node 版正式消费（默认 127.0.0.1，宝塔反代口径） |
| `MUSE2API_PORT` / `SHELL_PORT` | shell 端口（canvas 渠道 baseUrl 用） | 18610 | 保留；Node 版监听与渠道预置共用同一来源 |
| `SHELL_HOST` | start.sh 绑定地址 | 127.0.0.1 | 随启动脚本 Node 化保留或并入 MUSE2API_HOST（定版时二选一并写明） |
| `HOST` / `PORT` | Dockerfile 注入（现后端未读） | 0.0.0.0 / 18610 | Docker 形态处置见 §9.3；避免与宝塔口径混淆 |
| `MUSE2API_HOME` | launcher 注入 data 目录（现后端未读，路径按工程根推导） | `<root>/data` | Node 版可正式支持 data 目录外置（宝塔部署有利），但默认行为不变 |
| `MUSE_ACCOUNTS_FILE` | accounts.json 路径覆盖 | data/accounts.json（嵌套布局自动探测） | 保留 |
| `MUSE_SUB_ACTION_ID` | 额度 Server Action id 指定 | 自动发现+缓存 | 保留 |
| `AGNES_API_KEY` | Agnes 通道密钥（env 或 .env） | 空=未配置 | 保留，只写不回显 |
| `AGNES_PUBLIC_BASE_URL` | Agnes 参考图公网拼接基址（设置白名单） | 空 | 保留 |
| `CANVAS_PRO_ENABLED` | 画布集成开关 | `1`，`0` 关闭（不拉子进程不开反代） | 保留 |
| `CANVAS_PRO_PROXY_PORT` / `CANVAS_PRO_PROXY_HOST` | 画布鉴权反代监听 | 18611 / 0.0.0.0 | 保留作直达/MCP 备用（https 入口不依赖，§5.2） |
| `CANVAS_PRO_INTERNAL_PORT` | 画布本体端口（只绑回环） | 17372 | 保留 |
| `CANVAS_PRO_NODE` | Node 可执行文件路径 | PATH / runtime/node 探测（>=22） | 保留；Node 版自身运行时可复用作画布运行时（§9） |
| `CANVAS_PRO_DIR` | 画布 vendor 目录 | vendor/infinite-canvas 探测 | 保留 |
| `CANVAS_PRO_DATA_DIR` | 画布数据目录 | data/canvas-pro | 保留 |
| `CLEANUP_ENABLED` / `CLEANUP_INTERVAL_HOURS` | 旁聊清理开关/间隔 | 1 / 24 | 保留（设置白名单内） |
| `CLEANUP_PYTHON` | 清理子进程 Python 路径 | venv-cleanup 探测 | 随清理执行器 Node 化删除（§11） |
| `SCHED_MAX_CONCURRENT` | 调度全局并发 | 8 | 保留 |
| `MUSE2API_CONCURRENCY`、`MUSE2API_CHAT_TIMEOUT`、`MUSE2API_IMAGE_TIMEOUT`、`MUSE2API_VIDEO_TIMEOUT`、`MUSE2API_MEDIA_RETENTION_DAYS` | 设置页白名单五项 | launcher 写 CONCURRENCY=1；**现 Python 后端只写不读**（APK 本地 Java 版有消费，本轮 APK 移出） | 迁移照抄读写口径；是否在 Node 版正式生效（超时/并发/媒体保留）属行为变更，须主人拍板，不默认启用 |
| `MUSE2API_BASE` | muse-media 技能 CLI 服务地址 | http://127.0.0.1:18610 | 随技能脚本处置（§11） |
| `TZ` | 容器时区 | Asia/Shanghai（compose） | 部署保留 |
| 构建期：`PYTHONUTF8`、`ANDROID_HOME`/`ANDROID_SDK_ROOT`/`JAVA_HOME`、`MUSE2API_KEYSTORE(_PASS)`/`MUSE2API_KEY_ALIAS`/`MUSE2API_KEY_PASS`、`BROWSER_PATH` | CI/APK/上号器构建 | — | APK 移出本轮，相关项暂不处置（§11 标注）；CI Python 步骤删除见 §11 |

注：出站 HTTP 现多处显式 `trust_env=False`（回环与画布渠道不走环境代理）；
Node 版须等价处理 `HTTP_PROXY` 等环境代理变量，**不得**让回环/渠道请求
被服务器环境代理劫持；账号代理只按账号配置走。

## 8. 前端调用面（对齐验收的另一半）

前端本轮不改，Node 版必须让现有页面零改动跑通：

- `shell/web/js/api.js`：统一接口层，59 个方法，组件实际引用 51 个；
  全部同源 `fetch` + `credentials:"same-origin"`、JSON 体、前端不带管理密钥。
  覆盖矩阵 #1–68、#69（下载走 blob）中的工作台面；未被组件引用的方法
  （如 status、consoleTask 等）仍须对齐（可能是大屏/预留入口）。
- `postTask` 轮询口径：生成/聊天接口回 `{task_id|id, status:"running"}`
  后每 3 秒轮询 `/api/gen/task/:id`，最多 400 次（20 分钟），
  瞬时失败容忍 20 次；`done` 取 result，`failed` 抛 error 文案。
  Node 版 gen job 的字段与状态机必须与此严丝合缝。
- `shell/web/canvas.html`（旧画布）：直连 `/api/accounts`（含 test/
  clear-cooldown）、`/api/canvas/image|video`、`/api/chat/single`、
  `/api/gen/task/:id`、`/api/canvas/workflow`（含 `keepalive:true` 关页保存）。
- `shell/web/canvas-pro.html`（画布入口）：`GET /api/canvas-pro/status`
  探活后内嵌画布；按 https 规格改为同源内嵌 `/create`（§5.2），
  此页是前端唯一可能要动的点，改动范围以规格为准、单独验收。
- `ApiDocs.js`：在线调试直连 `/v1/models|chat/completions|responses|
  messages|images/generations|videos|videos/{id}`，密钥存浏览器
  localStorage（`wb_api_key`），请求带 Bearer + x-api-key 双头。
- 错误文案：api.js `errText` 解析 `detail`（字符串/422 数组/对象）/
  `message` / `error` / 网关 HTML 原始页，401 追加登录过期提示。
  Node 版错误形状只要守 §3 三套口径，前端提示即不变。
- 浏览器本地存储键（`im-console-state-v1`、`im-group-state-v1`、
  `im-topic-*`、`wb_remember`、`canvas-hide-wires` 等）与后端无关，不迁移。

## 9. 打包与部署影响

### 9.1 绿色包（Windows/Linux）：去 Python

现状：`packaging/build_green.py` 组装绿色包——内嵌 Python 3.12.7
（Win embeddable / Linux python-build-standalone）到 `runtime/python`，
pip 依赖（fastapi/uvicorn/pydantic/httpx/noiseprotocol/websockets/
python-socks 等）装进包内 site-packages；同时内嵌官方 Node v22.24.0
（SHA-256 写死校验）+ `vendor/infinite-canvas` 供专业画布；
原生启动器 exe 与工作台 exe（C++/WebView2）拉起包内 Python 跑 launcher。

Node 版取舍（定版方向，细节实现时确认）：

- **只带一份 Node 运行时**：Fastify 后端与画布子进程共用 `runtime/node`
  （现已内嵌、版本锁定+SHA 校验机制现成），删 `runtime/python` 与全部
  pip 依赖，包体积与启动链显著简化；后端依赖走 npm 生产依赖随包
  （`node_modules` 或打包单文件，二选一实现时定版，须离线可跑、不联网装）。
- 启动器：原生 exe / 工作台 exe 改为拉起 `runtime/node` 跑 Fastify 入口
  （替代 pythonw+launcher.py）；首跑生成 `.env`/管理密钥、便携环境
  （HOME/TEMP 重定向包内）、健康探活、开窗/托盘、Job Object 收进程树等
  现有行为逐项对齐；`.exe.new` 一键更新换装口径保留。
- Linux 绿色包同理：原生启动器 exec 包内 Node；`launcher/run.sh` 等
  脚本改 Node 版（宝塔亦用，见 §9.2）。
- 验收：解压即跑、无系统 Python/Node 依赖、删文件夹即卸载干净、
  旧包 data/.env 拷入新包直接可用（账号/密码/画布不丢）。

### 9.2 宝塔 Node 部署（服务器定版形态）

服务器 Python 部署主人已删，直接上 Node/Fastify 版；域名
`muse-api.yqtoolbox.cn`，证书仅覆盖该域名至 2027-03-29；
`www`、`apis` 两站点不得影响。

- **进程守护**：宝塔 Node 项目（PM2 守护）托管 Fastify：启动命令
  `node <入口>`（或 npm start），工作目录为项目根，Node >= 22；
  开机自启、崩溃自动拉起、日志落宝塔/项目 logs；画布子进程由
  Fastify 守护拉起（同 §1.3 口径），PM2 重启时须收干净不留孤儿。
  一键更新的自重启（#51）与守护配合口径真测（退出后被守护拉起新版）。
- **端口分工**：nginx 443（现有证书）→ Fastify `127.0.0.1:18610`；
  画布本体 `127.0.0.1:17372` 永不对外；18611 仅直达/MCP 备用，
  **不要求安全组放行**；18610 不直接暴露公网。
- **https 入口**：工作台与无限画布同源 https（§5.2 规格）：nginx 无需
  为画布新增 location/端口，Fastify 同源代理画布根路径，
  `/canvas-pro` 内嵌 `/create` 无混合内容。
- **nginx 口径**：`proxy_read_timeout` 须覆盖 /v1 同步生图/生视频长请求
  （分钟级）；SSE 路径 `proxy_buffering off`（或靠 `X-Accel-Buffering: no`）；
  `client_max_body_size` 覆盖 multipart 参考图与画布 workflow 大 JSON；
  WS Upgrade 头透传（画布 `/events`、`/api/storage/events`）；
  `x-forwarded-proto`/`x-forwarded-for` 正确传递（Secure Cookie 与
  仅本机重置口径依赖它——注意 #5/#31 的回环判定在反代下须复核：
  现口径取 XFF 首段，宝塔 nginx 若追加 XFF，远程请求首段为真实 IP
  仍会被拒，本机 curl 经 nginx 时首段为回环可放行，部署时真测两路）。
- **数据与配置**：`data/` 与 `.env` 放项目目录（或 `MUSE2API_HOME`
  外置到不随发布覆盖的位置），发布/更新不覆盖；备份即备份整个 data
  （含 canvas-pro/private 渠道密钥，按凭据库保管）。
- **环境变量**：宝塔 Node 项目环境变量或项目 `.env` 二选一为主，
  口径与 §7 一致（管理密钥、端口、画布开关等）；不把密钥写进仓库。
- 部署前在服务器确认旧 Python 进程是否残留占用 18610（规格文件已注：
  外网当时仍有旧服务响应），**不要试图恢复 Python 服务**，停旧进程后
  再起 Node 版占 18610。

### 9.3 Docker（现状与取舍）

现状：`Dockerfile` 为 python:3.11-slim + pip 依赖 + 内嵌 Node/vendor
画布，`EXPOSE 18610`，`data` 卷，healthcheck 打 `/api/health`；
`docker-compose.yml` 只映射 18610、挂 `./data`；CI `docker.yml`
在 v* tag 时推 GHCR。Node 版改为 node:22 基础镜像、npm 生产依赖、
同端口/卷/healthcheck 口径，画布 vendor 现装逻辑改 Node 脚本（§11）；
compose 的「18611 绝不映射」注释口径保留。是否继续维护 Docker 形态
由主人定版（服务器已定宝塔 Node，Docker 可保留为可选形态，不阻塞主线）。

### 9.4 一键更新与 CI

- 一键更新（#49–51）：现下载 GitHub Release 绿色包覆盖程序文件。
  Node 版包内无 Python 后，覆盖清单（KEEP 集）须重定：保留 data/.env/
  config.json/logs 与运行时（runtime/node 正在运行的二进制在 Windows
  被锁定，沿用「不覆盖 runtime、大版本变化下新包」口径）；exe 走
  `.new` 待启动器换装；备份/回滚口径保留。
- CI（`.github/workflows/build.yml`）：现三 job——绿色包（Win/Linux，
  setup-python+setup-node+zig）、工作台 APK（setup-python+JDK+SDK）、
  上号器 APK（JDK/Gradle）；v* tag 发 Release 四资产。Node 版：
  绿色包 job 去 setup-python、构建脚本改 Node（§11），新增后端测试
  job（Node 测试全量，§10）；APK job 本轮移出（暂不考虑，不为它保留
  Python；其去留随 APK 线另行拍板，§11 标注）；Release 资产清单
  随形态定版更新。`docker.yml` 随 §9.3 取舍。

### 9.5 部署验收清单（按 https 规格文件原样收录）

1. https://muse-api.yqtoolbox.cn/canvas-pro 登录后点开即无限画布，
   无混合内容拦截提示、无新窗口 http 跳转。
2. `/create`、`/canvas`、`/prompts`、`/assets` 页面 200，`/assets/*.js`
   资源 200；无密钥/未登录 401，带会话或管理密钥可进。
3. `/api/storage/projects`、`/api/channels` 200；WS `/events` 与
   `/api/storage/events` 连接成功、无报错。
4. 工作台首页 200，www/apis 两站点仍 200。
5. 安全组无需新增放行端口（18611 不对外依赖）。

另加本轮完成标准：本地全量对齐（§10）+ 服务器 Node 版部署 +
https 工作台与无限画布外网真测（上表即画布部分，工作台另验登录、
账号池、聊天/生图/生视频、/v1 调用各一轮真跑）。

## 10. 测试覆盖面与分阶段计划

### 10.1 现 Python 测试盘点（13 文件 / 164 用例）

| 测试文件 | 用例 | 覆盖面 | Node 版对应 |
|---|---|---|---|
| test_accounts.py | 21 | 账号池落盘双格式/未知字段/权限/损坏不覆盖/脱敏/导入合并/验活/额度映射与缓存/保活/代理归一 | services/account-pool 单测+落盘对拍 |
| test_openai_api.py | 30 | /v1 全面：鉴权形状/模型别名/三协议对话与流式/工具调用全链/图片 edits/视频 multipart 与落盘恢复/并发登记 | routes/openai 集成测（mock 内核） |
| test_protocol_media.py | 28 | 媒体候选解析/history 兜底/附件形态/媒体事件流/断线重连/WS keepalive | protocol 黄金样本回归 |
| test_protocol_extras.py | 11 | 审批解析/活动分类/session 辅助/history seq/代理订阅解析 | protocol + proxy-pool 单测 |
| test_canvas_pro.py | 10 | 反代鉴权/HTML 主题注入/头改写/渠道预置/SSE 不缓冲/WS 透传/无 Node 降级 | canvas-pro 代理集成测（含同源新口径） |
| test_mcp_canvas.py | 9 | MCP 鉴权/initialize/工具表/画布增删连/confirm 守卫/arrange | routes/mcp 集成测 |
| test_console_modes.py | 8 | 群聊四模式语义 | services/console 单测（假通道） |
| test_perf.py | 8 | gzip/ETag/no-store/SSE 透传/index 指纹/暗色 | 中间件集成测 |
| test_agnes.py | 7 | Agnes 钳制/参考图规则/建任务轮询下载转存 | services/agnes 单测（mock HTTP） |
| test_chat_context_media.py | 6 | 私聊落盘/session 隔离/媒体指令/群任务落盘 | console+kernel 单测 |
| test_scheduler.py | 14 | 额度分类/冷却退让/换号/钉号/排序 | services/scheduler 单测 |
| test_bugfix.py | 12 | 媒体路径穿越/任务删除与清理/空提示 400/设置注入剥离/workflow 形状/ledger 损坏 | 路由回归集 |
| test_gen_jobs.py | 4 | gen job 立即返回/失败落任务/404/重启标记 | gen-jobs 集成测 |

覆盖缺口（现 Python 也无测，迁移验收须补真测而非只靠移植用例）：
auth 全流程（设密/登录/改密/仅本机重置）、settings 读写与 reveal/reset-key、
accounts 路由层（export/import/proxy 真连）、update 三口、downloads、
admin 三口、protocol 四透传口、home-summary 聚合、cleanup 三口、
页面三口与静态托管、guard 全口径。Node 版测试以「移植 164 用例等价物
+ 补缺口集成测 + 旧 data 对拍 + 前端零改动真跑」为对齐门槛。

### 10.2 分阶段计划（先对齐、后删除）

| 阶段 | 内容 | 出口标准 |
|---|---|---|
| 0 基线冻结 | 本文档定版；构造脱敏旧 data 样本集与协议黄金样本 | 矩阵 93 条+规格新增项无遗漏 |
| 1 协议内核攻坚 | muse-protocol + protocol-kernel Node 实现（Noise/protobuf/WS 代理/session） | 黄金样本对拍通过；真账号聊天/生图/生视频本地真跑 |
| 2 骨架与数据层 | Fastify 组装、guard/perf 等价物、store 原子写、auth/accounts/scheduler | 旧 data 样本读写往返对拍；登录/账号池页面真跑 |
| 3 工作台路由 | main.py 78 条全量 + 前端零改动联调 | 逐条矩阵改「已对齐」；工作台各页真跑验收 |
| 4 对外接口 | /v1 十条 + /mcp + SSE 三出口 | 移植用例通过；OpenAI/Anthropic 客户端形态真测 |
| 5 画布 | 子进程守护、渠道预置、同源根路径代理（https 规格）、18611 备用 | 本地 http/https 形态真跑；WS/SSE/上传不缓冲 |
| 6 打包与部署 | 绿色包去 Python、宝塔 Node 部署、CI 改 Node | §9.5 清单 + 外网真测通过（完成标准） |
| 7 删 Python 与回归 | 执行 §11 删除清单，全量回归（测试+真跑+打包） | 工程内无 Python 后端；删除后构建/部署/运行全绿 |

每阶段只在本 worktree 本地测试；部署服务器（阶段 6）与 push 均须主人另行批准。

## 11. Python 删除清单与状态

定版：**Python 删掉**，重构完成后工程内不再保留 Python 后端，最终只剩
Fastify。顺序：先全量对齐验收（§10 阶段 0–6），再删 Python 并回归
（阶段 7）；**对齐前不先删**——删除前 Python 代码是行为基准与回滚路。
下表逐项标注删除时机 / 替代 / 状态；删不掉或本轮不处置的明确标注
「需主人拍板」，不擅自保留为长期方案。全仓现 Python 文件 44 个
（后端 17、测试 13、其余 14），另有运行时/打包/CI/文档中的 Python 引用。

### 11.1 后端与测试（`shell/`）

| 项 | 删除时机 | 替代 | 状态 |
|---|---|---|---|
| `shell/api/main.py`（78 路由） | 阶段 7，矩阵 #1–78 全对齐后 | Fastify routes/* | 待对齐后删 |
| `shell/api/openai_api.py`（10 路由） | 阶段 7，#79–88 对齐后 | routes/openai | 待对齐后删 |
| `shell/api/canvas_pro.py`（4 路由+守护+反代） | 阶段 7，#89–92+同源代理规格对齐后 | routes/canvas-pro + 守护服务 | 待对齐后删 |
| `shell/api/mcp_bridge.py`（1 路由 19 工具） | 阶段 7，#93 对齐后 | routes/mcp | 待对齐后删 |
| `shell/api/accounts.py` / `auth.py` / `console.py` / `cleanup.py` / `agnes.py` / `perf.py` / `scheduler.py` / `proxy_pool.py` / `proxy_test.py` / `self_update.py` | 阶段 7，对应服务对齐后 | services/* + 中间件 | 待对齐后删 |
| `shell/api/muse_protocol.py` / `protocol_kernel.py` | 阶段 7，协议黄金样本+真账号真跑对齐后（最后删的一批） | protocol/* | 待对齐后删 |
| `shell/api/__init__.py` | 随 api 目录一并 | — | 待对齐后删 |
| `shell/tests/test_*.py`（13 文件 164 用例） | 阶段 7，Node 等价测试全绿后 | Node 测试套件（§10.1） | 待对齐后删 |
| `shell/requirements.txt` | 阶段 7 | package.json 依赖 | 待对齐后删 |
| `shell/docs/ARCHITECTURE.md` 中 Python 分层描述 | 阶段 7 文档收口 | Fastify 架构描述 | 待更新 |

### 11.2 Python 运行时与打包脚本（`packaging/`、绿色包）

| 项 | 删除时机 | 替代 | 状态 |
|---|---|---|---|
| 绿色包 `runtime/python`（Win embeddable / Linux standalone 内嵌）与 pip 依赖安装（`build_green.py` 的 `install_python`/`DEPS`/`PY_VER`/下载 URL） | 阶段 6 打包对齐后、阶段 7 删代码 | 只带 `runtime/node` 一份运行时（后端+画布共用） | 待对齐后删 |
| `packaging/build_green.py` | 阶段 7 | Node 构建脚本（如 `packaging/build-green.mjs`）：组装、内嵌 Node、vendor、原生 exe 编译、压缩、安全检查（无 .env/账号/canvas-pro private）逐项等价 | 待对齐后删 |
| `packaging/install_canvas.py`（vendor 现装、Node 下载 SHA 校验、THIRD_PARTY_NOTICES 生成） | 阶段 7 | Node 脚本等价实现；锁定版本与 SHA 口径不变；随包分发改随 Node 脚本 | 待对齐后删 |
| `packaging/canvas_check.py`（可用性检测+smoke） | 阶段 7 | Node 脚本等价（JSON 输出与退出码口径保留，CI 依赖） | 待对齐后删 |
| `packaging/CANVAS-PACKAGING.md` 中 Python 命令与路径 | 阶段 7 文档收口 | Node 命令 | 待更新 |
| Dockerfile 的 python 基础镜像/pip 安装/`launcher.py` CMD | 阶段 6–7（若保留 Docker 形态，§9.3） | node:22 镜像 + npm 生产依赖 + Node 入口 | 待主人定 Docker 去留后执行 |

### 11.3 启动器与桌面壳（`launcher/`）

| 项 | 删除时机 | 替代 | 状态 |
|---|---|---|---|
| `launcher/launcher.py`（便携环境、首跑生成 .env/密钥、内核/技能 pip 安装、拉 uvicorn、健康探活、更新检测、exe.new 换装） | 阶段 7 | Node 启动器或原生 exe 直拉 Fastify 入口；pip 内核/技能安装逻辑整段删除（见下 cleanup/skills 行）；其余行为逐项对齐（§9.1） | 待对齐后删 |
| `launcher/run.sh`（宝塔 Python 项目启动命令）/ `start.sh` / `stop.sh` | 阶段 6 宝塔 Node 部署对齐后 | 宝塔 Node 项目守护（PM2）为主；脚本改 Node 版作兜底 | 待对齐后删 |
| `launcher/native/main.cpp` 拉包内 Python 跑 launcher.py | 阶段 6–7 | 改拉 `runtime/node` 跑 Fastify/Node 启动器 | 待对齐后改（C++ 本身保留） |
| `launcher/workbench-desktop/main.cpp` 拉 pythonw+launcher.py | 阶段 6–7 | 改拉包内 Node（无黑窗、Job Object 收树口径保留） | 待对齐后改（C++ 壳保留） |
| `launcher/workbench-desktop/build_exe.py` / `fetch_webview2_loader.py` / `make_icon.py`、`build_exe.bat` 中的 python 调用 | 阶段 7 | Node/shell 构建脚本（zig/MSVC 编译、WebView2Loader 获取、图标生成等价） | 待对齐后删 |
| `launcher/reset_password.py` | 阶段 7 | Node CLI 子命令（共用 auth store，改 auth.json+清会话口径不变）；后端 403 文案中的命令提示同步改 | 待对齐后删 |
| `launcher/cleanup_chats.py` + `kernels/muse-cli/kernel.json`（pip 内核）+ `venv-cleanup` + `CLEANUP_PYTHON` | 阶段 3–7：清理三口对齐时先落替代、阶段 7 删 | **用自有协议内核 Node 实现**旁聊 list/delete（sessions 列表已有协议透传，删除走内核 unary），不再依赖 muse-cli pip 包与独立 venv；删除规则（is_thread/非 primary/>7 天、--yes 等价守卫、限频）逐项对齐并真测 | 待对齐后删（难点项，替代未真测前不删） |
| `kernels/README.md` 中 pip 内核描述、`data/.kernels-ready.json` 生成逻辑 | 随上行 | 内核清单只剩自研协议内核+技能说明 | 待更新 |
| `launcher/account-login/account_login.py` / `gui.py` / `make_icon.py`、`build_exe.bat`（PyInstaller）、`添加账号.bat` | 阶段 7 | 绿色包上号器已是 C++ exe（`main.cpp`，zig 编译）；Python 版为旧路，删除；README 同步 | 待主人确认旧路无人使用后删 |
| `skills/muse-media/scripts/muse_media.py` + `skill.json` entry、launcher 的技能 pip 依赖安装 | 阶段 7 | Node 脚本 CLI（`MUSE2API_BASE/KEY` 口径不变）；技能依赖声明改 npm/无依赖 | 待对齐后删 |

### 11.4 APK（本轮移出，不为它保留 Python）

主人定版：APK 暂时不考虑，移出本轮。事实澄清：APK 本地模式现为
**Java 自研内核**（`launcher/workbench-android/src/.../local/` 约
10,184 行，本地 HTTP 服务+协议内核），不依赖 Python 后端，
故 Python 删除不被 APK 阻塞；本轮不为 APK 设计 Node 本地替代方案。

| 项 | 删除时机 | 替代 | 状态 |
|---|---|---|---|
| `launcher/workbench-android/build_apk.py`、`build_apk.bat/.sh` 中 python 调用、图标生成对 `make_icon.py` 的依赖 | APK 线重启时 | 改 Node/shell 构建脚本，或随 APK 一并下线 | **需主人拍板**（本轮暂不考虑；不作为保留 Python 的理由，也不擅自删除 APK 资产） |
| CI `android-workbench` job 的 setup-python + `build_apk.py` 步骤 | 同上 | 同上 | **需主人拍板**（随 APK 线） |
| APK 本地 Java 内核与 Fastify 的双实现漂移 | APK 线重启时 | 届时再议（保留 Java 本地 / 内嵌 Node / 只连服务器三选一） | **需主人拍板**（本轮不议） |

### 11.5 CI 与文档

| 项 | 删除时机 | 替代 | 状态 |
|---|---|---|---|
| `.github/workflows/build.yml` 绿色包 job 的 setup-python、`python packaging/build_green.py`、`python packaging/canvas_check.py`、`python -c` 配置检查 | 阶段 6–7 | setup-node + Node 构建/检测脚本 + Node 配置检查；新增后端测试 job | 待对齐后删 |
| `.github/workflows/docker.yml` | 随 §9.3 | Node 镜像构建（若保留 Docker） | 待主人定 Docker 去留 |
| `README.md`、`开发说明.md`、`扩展说明.md` 中 Python 启动/部署/依赖描述 | 阶段 7 文档收口 | Fastify/宝塔 Node 口径 | 待更新 |
| `launcher/*/README.md`、`skills/README.md`、`skills/muse-media/SKILL.md` 中 Python 命令 | 阶段 7 | Node 命令 | 待更新 |
| `CHANGELOG.md` | 不改历史 | 新增迁移版本条目 | 待更新（只追加） |
| `.env.example`、`docker-compose.yml` 注释中的 Python 口径 | 阶段 6–7 | Node 口径 | 待更新 |
| `.gitignore` 的 `__pycache__/`、`*.pyc`、`venv-cleanup/` 等 | 阶段 7 | Node 忽略项（node_modules 等按工程定版） | 待更新 |
| 代码内文案引用：auth 重置提示的 `python launcher/reset_password.py`、canvas 降级提示的 `packaging/install_canvas.py`、self_update KEEP 集中的 venv 项、前端/文档中的 uvicorn 字样 | 随对应模块移植 | Node 等价文案/清单 | 待对齐时逐项改 |

删除后回归（阶段 7 出口）：全仓 grep 无 Python 后端引用
（`fastapi|uvicorn|pip install|requirements.txt|runtime/python` 等，
历史 CHANGELOG 与本文除外）、Node 测试全绿、绿色包解压真跑、
宝塔部署 §9.5 清单复验、旧 data 样本在删除后版本仍可读。

## 追加定版（2026-12-31 主人）

- 旧画布删除：Fastify 版只留无限画布。`shell/web/canvas.html` 已删，首页/侧边栏旧画布入口已删，旧画布后端 `/api/canvas/*` 与 MCP 12 个 canvas_* 工具不移植（迁移矩阵相关项按删除处理），无限画布与生成/账号类 MCP 工具保留。
- Python 删除清单不变：对齐验收后删，APK 不考虑；Docker 保留、设置页照旧、account-login 不删（保守默认，待主人拍板）。

## 执行完成（2026-12-31，阶段 7 落地）

主人指令「python删了吧」+ 宝塔 Node 项目部署，§11 清单已逐项执行：

- 全仓 44 个 .py 全部删除（后端 17、测试 13、launcher/packaging/
  skills 等 14），`git ls-files '*.py'` 为零，无保留例外。
  `shell/api/`、`shell/tests/`、`shell/requirements.txt`、
  `kernels/muse-cli/` 一并删除。
- Node 替代：`packaging/install-canvas.mjs` / `canvas-check.mjs` /
  `build-green.mjs`、`launcher/launcher.mjs` /
  `reset-password.mjs`、`skills/muse-media/scripts/muse-media.mjs`、
  workbench-desktop `build-exe.mjs` / `fetch-webview2-loader.mjs` /
  `make-icon.mjs`；原生启动器与桌面壳 C++ 改拉包内 Node；
  account-login 只留 C++ exe（旧 Python 版删除，图标产物保留）。
- 无替代删除（功能暂缺，如实标注）：`launcher/cleanup_chats.py`
  旁聊清理（待 Node 协议内核实现）、工作台 APK 构建
  `build_apk.py`（APK 暂不考虑，CI job 停用标注）、
  account-login 图标生成脚本（app.ico 已入库）。
- 宝塔单项目形态：工程根 `package.json`，`npm run start` 拉起
  Fastify 并守护画布子进程（首跑自动构建后端、现装 vendor）；
  项目目录 /www/wwwroot/muse2api、端口 18610、绑定
  muse-api.yqtoolbox.cn。管理密钥由部署侧生成写入服务器 .env。
- Docker 改 Node 镜像；CI 去 Python 步骤、新增后端测试 job；
  README/开发说明/部署文档同步 Node 口径。
