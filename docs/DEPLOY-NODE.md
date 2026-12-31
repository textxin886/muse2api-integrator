# muse2api Node/Fastify 宝塔部署说明

> 状态：部署准备（未部署）。本文与 `packaging/deploy-node.sh`、
> `packaging/ecosystem.config.cjs` 只写不执行；真正上服务器、停旧
> 进程、改 nginx 均须主人另行批准后操作。
> 依据：`docs/FASTIFY-MIGRATION.md` §9.2/§9.5、规格
> `integrator/shell/docs/canvas-https-node.md`（同源代理定版）、
> `packaging/CANVAS-PACKAGING.md`（vendor/Node 锁定口径）。

## 0. 形态总览

```text
浏览器 ──https 443──> nginx（muse-api 站点，现有证书）
                        │ proxy_pass http://127.0.0.1:18610
                        ▼
                   Fastify（PM2 守护 muse2api）
                        │ 同源代理 /create /canvas /assets /api/storage …
                        │ 渠道预置（onReady 自动，见 §5）
                        ▼
                   infinite-canvas 本体 127.0.0.1:17372（永不对外）
                   渠道 muse2api ──> http://127.0.0.1:18610/v1（自家）
```

- 对外只有 nginx 443。18610 只绑回环、17372 只绑回环，
  安全组/防火墙**不**新增放行；18611 备用口本轮不依赖、不放行。
- 画布入口 `/canvas-pro` iframe 同源内嵌 `/create`，https 无混合内容，
  不再走「https 页内嵌 http 独立端口」旧路线。
- www / apis 两站点与本项目无关，部署全程不得改动其 nginx 配置。

## 1. 上线前必须先确认（还差什么）

以下未就绪项在部署当天逐项核对，未清零不上线：

1. **画布子进程守护**：Node 版代码内尚无拉起画布本体的守护
   （`src/routes/core.ts` 状态口明说守护归模块路，
   `POST /api/canvas-pro/restart` 仍是骨架 501）。二选一：
   - 主代理把守护集成进后端（拉起 vendor、退让重启、关停收子进程）；
   - 或部署侧用 PM2 双进程（本文 §3 的 ecosystem 已备好第二进程）。
   两者只能选一，避免两个实例共用 `data/canvas-pro` 撞单进程锁。
   渠道预置不依赖守护实现：`registerCanvas` 已挂 onReady 自动探活
   `127.0.0.1:17372/health` 并预置，谁拉起画布都适用。
2. **executor 注入**：启动日志若出现「未注入 ctx.executor，走 mock」
   警告，说明真实协议内核未接线，聊天/生成是假数据，不得上线。
3. **vendor 现装**：`vendor/infinite-canvas` 与（可选）`runtime/node`
   不进 git，服务器上须先装好（§2）。Node 版 vendor 安装脚本
   （替代 `packaging/install_canvas.py`）尚未落地前，安装这一步
   仍借旧脚本或在本地装好后整目录上传，部署后按 §8 清理确认。
4. **重复注册警告**：画布代理的重复路由警告已根因修复；
   全量组装仍有一条 multipart content-type 解析器重复警告
   （`src/modules/index.ts` 与骨架 `app.ts` 各注册一次），
   主代理集成时用 `app.hasContentTypeParser` 预检消除，
   上线日志应无 warn 级重复注册。
5. **旧 Python 残留**：规格文件记录外网当时仍有旧服务响应
   （文件已删、进程可能残留）。部署前在服务器确认（§8），
   停旧进程后 Node 版才占 18610；不要试图恢复 Python 服务。

## 2. 前置条件

- 宝塔面板已装 Node **>= 22**（后端 `engines: >=22`；画布本体
  同样要求 Node>=22，锁定参考版本 v22.24.0）。宝塔 Node 项目
  与画布共用同一 Node 即可；不用内嵌 `runtime/node` 时，
  升级 Node 不得降到 22 以下。
- 项目目录（下称 `$ROOT`，宝塔站点/项目目录）包含：
  `backend-node/`、`shell/web/`、`data/`、`.env`、
  `vendor/infinite-canvas/`（现装产物）、`packaging/`。
- vendor 现装口径（`packaging/CANVAS-PACKAGING.md`）：
  `@basketikun/infinite-canvas@1.0.0` 作为依赖装进
  `vendor/infinite-canvas/`，入口
  `vendor/infinite-canvas/node_modules/@basketikun/infinite-canvas/dist/index.js`，
  LICENSE/NOTICE 随包保留；**不要**在画布包目录里直接
  `npm install`（devDependencies 含未发布工作区包会 404）。
- 服务器能访问 npm registry（仅安装/构建时）；运行时回环请求
  （渠道、探活）不得走环境代理，确认 PM2 环境里没有把
  `HTTP_PROXY` 等指向回环劫持的设置。

## 3. 进程守护（宝塔 Node / PM2）

宝塔 Node 项目二选一（推荐 A，画布守护未进代码前必须 A）：

### A. PM2 双进程（ecosystem 文件）

`packaging/ecosystem.config.cjs` 已备好两个 app：

| app | 命令 | 监听 | 说明 |
|---|---|---|---|
| `muse2api` | `node backend-node/dist/src/server.js` | `127.0.0.1:18610` | Fastify 主服务 |
| `infinite-canvas` | `node vendor/.../dist/index.js serve --data-dir data/canvas-pro --port 17372` | `127.0.0.1:17372` | 画布本体 |

- 宝塔 Node 项目：启动文件指向 ecosystem 或用
  `pm2 start packaging/ecosystem.config.cjs`，工作目录 `$ROOT`，
  开机自启（`pm2 startup` + `pm2 save` 或宝塔面板自启开关）。
- 两进程 `autorestart: true`、日志落 `logs/`、单实例
  （`instances: 1`，画布数据目录有单进程锁，禁止 cluster 多开）。
- 主服务收到 SIGTERM/SIGINT 会干净退出（`src/server.ts` 已处理），
  PM2 重启不留孤儿连接；画布进程由 PM2 独立守护，
  主服务重启期间画布不中断，预置循环恢复后自动对齐渠道。
- 若主代理已把画布守护集成进后端，删除 ecosystem 里的
  `infinite-canvas` app，只留 `muse2api`，避免双拉。

### B. 宝塔 Node 项目单进程

守护进代码后：启动命令 `node backend-node/dist/src/server.js`
（或在 `backend-node/` 下 `npm start`），端口 18610，
宝塔面板开守护/自启。构建产物路径以 `backend-node/package.json`
的 `start` 脚本为准。

构建（部署机或本地构建后上传均可）：

```bash
cd "$ROOT/backend-node"
npm ci --omit=dev   # 或 npm install；dev 依赖含 tsc/tsx，构建需要
npm run build       # tsc -> dist/src/server.js
npm run typecheck && npm test   # 上线前本地/CI 全绿再发
```

> 注：`npm ci --omit=dev` 后没有 tsc 无法 build。顺序应为
> 先 `npm ci`（含 dev）→ build → 需要瘦身再 `npm prune --omit=dev`，
> 或本地构建好 `dist/` 连同生产 `node_modules` 一起上传。

## 4. 端口与数据目录

| 端口 | 绑定 | 用途 | 对外 |
|---|---|---|---|
| 443 | nginx | https 入口（现有证书，仅 muse-api 域名） | 是 |
| 18610 | `127.0.0.1` | Fastify 主服务 | 否（只经 nginx） |
| 17372 | `127.0.0.1` | infinite-canvas 本体（无登录保护） | **绝不** |
| 18611 | — | 旧鉴权反代备用口，Node 版未实现监听 | 否，不放行 |

部署后用 `ss -ltnp` 核对 18610/17372 监听地址确为 `127.0.0.1`；
画布 `serve` 若绑了 `0.0.0.0`，立即用防火墙封 17372 并回报，
不得裸奔（等于全量读写画布+烧额度+装插件）。

数据目录（发布/更新**不覆盖**，备份即备份整个 `data/`）：

- `$ROOT/data/`：账号池、auth、任务、媒体等（零迁移，原样读写）。
- `$ROOT/data/canvas-pro/`：画布项目/素材/渠道，
  `private/` 内含渠道密钥，按凭据库保管、不公开分享。
- `$ROOT/.env`：管理密钥等，权限 600，不进 git。
- 可用 `MUSE2API_HOME` 把 data 外置到不随发布覆盖的位置；
  外置后画布 `--data-dir` 与之对齐（`$MUSE2API_HOME/canvas-pro`），
  ecosystem 文件里的路径同步改。

## 5. 环境变量清单

进程环境优先于 `$ROOT/.env`（管理密钥口径）；宝塔 Node 项目
环境变量与 `.env` 二选一为主，避免两处不一致。敏感值只写
服务器本地，不进仓库/文档/回报。

| 变量 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `MUSE2API_KEY` | 是 | — | 管理密钥（/v1、/mcp、/admin、画布渠道共用）；未配置 /v1、/mcp 不裸奔，画布渠道不写 apiKey |
| `UPSTREAM_API_KEY` | 否 | — | 管理密钥别名，env 中优先于 `.env` 的 `MUSE2API_KEY` |
| `MUSE2API_HOST` | 否 | `127.0.0.1` | 主服务绑定；宝塔反代口径保持回环。别名 `SHELL_HOST`/`HOST`（Docker 形态 0.0.0.0 勿带到宝塔） |
| `MUSE2API_PORT` | 否 | `18610` | 主服务端口，渠道 baseUrl 同源推导。别名 `SHELL_PORT`/`PORT` |
| `MUSE2API_HOME` | 否 | `$ROOT/data` | data 目录外置 |
| `MUSE_ACCOUNTS_FILE` | 否 | `data/accounts.json` | 账号文件路径覆盖 |
| `CANVAS_PRO_ENABLED` | 否 | `1` | `0` 关闭画布集成与渠道自动预置 |
| `CANVAS_PRO_INTERNAL_PORT` | 否 | `17372` | 画布本体回环端口（改时 PM2 第二进程 `--port` 同步改） |
| `CANVAS_PRO_PROXY_PORT` | 否 | `18611` | 备用反代端口号（状态口回显；监听未实现） |
| `SCHED_MAX_CONCURRENT` | 否 | `8` | 调度全局并发 |
| `TZ` | 否 | — | 建议 `Asia/Shanghai` |

迁移清单 §7 其余变量（Agnes、清理、设置白名单五项等）以各模块
集成后的实际消费为准，部署时与主代理核对后再填，不预填猜测值。

渠道预置自动行为（无需人工操作）：主服务 onReady 后探活画布
`/health`，就绪即把 `muse2api` 渠道（三模型
`muse-spark`/`muse-image`/`muse-video`，baseUrl 指
`http://127.0.0.1:18610/v1`，apiKey 用管理密钥）补缺写入画布，
不覆盖用户改动；未就绪/失败按 1/2/5/10/30s 退让重试，
日志出现「渠道预置完成」即成功，失败只打 warn 不阻塞主服务。

## 6. nginx https 同源配置

现有 muse-api 站点 443 反代到 18610 即可，**无需为画布新增
location/端口/证书**。核对以下口径（宝塔站点配置里逐项看）：

```nginx
location / {
    proxy_pass http://127.0.0.1:18610;
    proxy_http_version 1.1;
    # WS Upgrade 透传（画布 /events、/api/storage/events）
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    # 长请求：/v1 同步生图/生视频、画布生成类 API 分钟级
    proxy_read_timeout 900s;
    proxy_send_timeout 900s;
    # SSE/流式不缓冲
    proxy_buffering off;
    # multipart 参考图、画布 workflow 大 JSON
    client_max_body_size 256m;
}
```

- `Connection "upgrade"` 若影响普通请求，改用宝塔惯用的
  `map $http_upgrade $connection_upgrade` 写法，效果等价即可。
- `X-Forwarded-Proto` 必须正确传递（Secure Cookie 依赖它）；
  仅本机重置密码/密钥口径取 XFF 首段，部署验收时真测两路
  （远程请求应被拒、本机 curl 经 nginx 的口径与预期一致）。
- 改 nginx 前备份站点配置，`nginx -t` 通过再 reload；
  www/apis 站点配置不动。

## 7. 部署步骤（批准后执行）

```bash
# 0. 备份：data/ + .env + nginx 站点配置 + 旧项目目录清单
# 1. 旧 Python 残留确认与停旧（见 §8），确认 18610 空闲
ss -ltnp | grep -E '18610|17372|18611' || true
# 2. 上传/更新代码（不覆盖 data/、.env、vendor/ 已装产物）
# 3. 构建与自检
bash packaging/deploy-node.sh check   # 只读检查：Node 版本/入口/vendor/env 名
bash packaging/deploy-node.sh build   # npm ci + build + typecheck（可选 test）
# 4. 起进程（宝塔面板或 PM2）
pm2 start packaging/ecosystem.config.cjs && pm2 save
# 5. 本机探活
curl -s http://127.0.0.1:18610/api/health
curl -s http://127.0.0.1:17372/health
pm2 logs muse2api --lines 50   # 确认无 mock 警告、无重复注册警告、
                               # 出现「渠道预置完成」
# 6. https 验收（§9 清单逐项真测）
```

`packaging/deploy-node.sh` 默认只做只读检查，`build` 子命令
才装依赖/构建；脚本不启动/停止任何进程、不改 nginx、不删文件，
进程启停始终走宝塔面板/PM2 人工确认。

## 8. 旧 Python 残留清理确认

主人已删服务器 Python 部署；部署 Node 版时在服务器逐项确认
（只确认、记录，删除动作经主人批准后做）：

- [ ] 进程：`ps aux | grep -E 'uvicorn|python.*(main|launcher)'`
      无旧 shell 进程；18610 无旧进程占用（规格记录外网曾有
      旧服务响应，先停旧再起 Node，避免端口冲突/双写 data）。
- [ ] 宝塔项目：旧 Python 项目已停用/删除，不会开机自启抢 18610；
      旧启动命令（`launcher/run.sh` 等）不再被任何守护引用。
- [ ] 定时任务：宝塔计划任务/cron 里无旧 Python 清理/签到脚本
      指向已删目录。
- [ ] 文件残留：旧 `venv`/site-packages、`__pycache__`、
      `runtime/python` 若还在，确认 Node 版不依赖后按主人
      批准清理；`data/` 与 `.env` 是共享数据，**不在清理范围**。
- [ ] vendor 安装借旧脚本时：`packaging/install_canvas.py`
      仅作安装工具使用一次，Node 版安装脚本落地后随
      FASTIFY-MIGRATION §11 删除清单处置，不长期保留 Python 依赖。
- [ ] nginx：muse-api 站点反代目标仍为 `127.0.0.1:18610`，
      无指向旧 Python 端口/目录的残留 location。

## 9. https 同源画布验收清单

部署后外网真测（登录态与无密钥两路都测），逐项打勾：

- [ ] `https://muse-api.yqtoolbox.cn/` 工作台首页 200，登录正常。
- [ ] `/canvas-pro` 登录后点开即无限画布（iframe 同源 `/create`），
      无混合内容拦截提示、无新窗口 http 跳转、无 18611 依赖。
- [ ] `/create`、`/canvas`、`/prompts`、`/assets` 页面 200；
      `/assets/*.js` 等静态资源 200，画布界面完整不白屏。
- [ ] 未登录/无密钥访问 `/create`、`/api/channels` 回 401；
      带会话 Cookie 或管理密钥可进。
- [ ] `/api/storage/projects`、`/api/channels` 200；
      渠道列表含 `muse2api` 三模型
      （muse-spark/muse-image/muse-video），baseUrl 指自家 `/v1`；
      在画布里真跑一次文本/生图（生视频按额度）能出结果。
- [ ] WS `/events`、`/api/storage/events` 连接成功
      （浏览器控制台无 WS 报错，画布实时状态正常）。
- [ ] `/api/health` 200；`/api/canvas-pro/status` 显示
      available/running，渠道预置状态正常。
- [ ] www、apis 两站点仍 200，未受影响。
- [ ] 安全组未新增放行端口；外网直连 18610/17372/18611 不通。
- [ ] PM2 重启主服务后自动恢复，画布渠道不丢失、不重复；
      服务器重启后两进程自启（或宝塔守护拉起）。

## 10. 回滚

- 代码回滚：保留上一版发布目录/压缩包；回滚 = PM2 指向旧版
  `dist/`（或整目录切回）后重启，`data/`、`.env`、`vendor/`
  原样保留（数据零迁移，旧版可读同一份 data）。
- 画布回滚：vendor 目录整包替换回上一锁定版本后重启画布进程；
  `data/canvas-pro` 不动，渠道预置会自动重新对齐。
- nginx 回滚：恢复备份的站点配置，`nginx -t` 后 reload。
- 回滚后复跑 §9 清单的首页/画布/401/两站点四项再宣布恢复。
- Python 版已删且不恢复：回滚目标只能是上一版 Node 发布，
  因此**首发前**先在本地/预发把 §9 清单同构真跑一遍，
  首发保留旧 data 备份至验收通过后一个周期再清理。
