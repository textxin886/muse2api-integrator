# 专业画布打包与三形态

专业画布 = @basketikun/infinite-canvas@1.0.0（MIT，Copyright (c) 2026
basketikun，LICENSE 与出处随包保留，见 `vendor/THIRD_PARTY_NOTICES.md`）。
它是一个 Node>=22 本地服务；生成渠道指向自家 `/v1`，旧画布已删除，只留无限画布。
本文是打包侧与 shell 侧的对接约定，改约定先改本文。

## 统一布局（三形态共用，只维护一套）

```
vendor/infinite-canvas/            npm 依赖式安装根（package.json 锁定 1.0.0 + lock）
  node_modules/@basketikun/infinite-canvas/dist/index.js   画布入口
runtime/node/node.exe              Windows 内嵌 Node（官方 v22.24.0，只带二进制）
runtime/node/bin/node              Linux 内嵌 Node（同上）+ runtime/node/LICENSE
data/canvas-pro/                   画布数据目录（项目/素材/渠道，运行时生成）
packaging/install-canvas.mjs        安装脚本（CI/服务器/绿色包共用）
packaging/canvas-check.mjs          可用性检测 + --smoke 真起探活
```

- `vendor/`、`runtime/` 不进 git，构建/部署时由 `install-canvas.mjs` 现装；
  绿色包与 Docker 镜像里是装好的成品，开箱可用。
- 安装方式必须是「作为依赖装进 vendor 目录」：在画布包目录里直接
  `npm install` 会因其 devDependencies 含未发布的 `@infinite-canvas/*`
  工作区包而 404（`--omit=dev` 也一样，2026-12-31 实测）。
- Node 官方归档锁定 v22.24.0，SHA-256 写死在脚本里校验
  （win-x64.zip `4263b6f7…`、linux-x64.tar.xz `d97f6cf3…`，
  与 nodejs.org SHASUMS256.txt 一致），校验不过中止、不使用该文件。
  只抽 node 二进制 + LICENSE，不带 npm/corepack/headers。

## 后端对接约定（backend-node + launcher）

- 拉起（launcher 守护，崩溃退让重启）：`<node> vendor/infinite-canvas/node_modules/@basketikun/infinite-canvas/dist/index.js serve --data-dir data/canvas-pro --port <内部端口>`
- Node 检测顺序：环境变量 `CANVAS_PRO_NODE` > `runtime/node/` >
  系统 PATH，且版本 >=22；vendor 入口存在才算可用。
  参考实现 `packaging/canvas-check.mjs`（JSON 输出 available/reason）。
- 开关：`CANVAS_PRO_ENABLED=0` 关闭集成（默认开启）。开启但 vendor 缺失时 launcher 后台现装；装不上画布不可用并
  给出原因，工作台其余功能不受影响（无旧画布降级）。内部/反代端口可用 `CANVAS_PRO_INTERNAL_PORT`/
  `CANVAS_PRO_PROXY_PORT` 改，数据目录 `CANVAS_PRO_DATA_DIR`。
- 内部端口默认 17372，只绑 127.0.0.1，**不对外开放**：安全组/防火墙/
  docker-compose 都不放行、不映射；对外只经工作台同源代理。
  画布本体无登录保护，端口一旦暴露等于全量读写+烧额度+装插件。
- 渠道由后端预置：baseUrl 指自家 `http://127.0.0.1:18610/v1`，
  apiKey 用管理密钥（落 `data/canvas-pro/private/`，明文 0600）。

## 三形态

### 1. 服务器（宝塔 Node 项目）

- 宝塔 Node 项目：项目目录填工程根，启动命令 `npm run start`，
  端口 18610，域名经 nginx 反代 127.0.0.1:18610；launcher 同时
  守护 Fastify 与画布子进程，面板单项目形态。vendor 二选一：
  - **内嵌运行时（推荐，零面板依赖）**：在项目目录跑一次
    `node packaging/install-canvas.mjs`，自动下载校验官方 Node 到
    `runtime/node/` 并装好 vendor；之后 shell 自动拉起。
  - **宝塔 Node**：面板装 Node>=22 后跑
    `node packaging/install-canvas.mjs --system-node`，只装 vendor，
    运行时用面板的 Node（升级 Node 时注意别降到 22 以下）。
- 没跑安装脚本时 launcher 首跑后台现装 vendor；装不上画布不可用，
  其余功能不受影响，补跑安装脚本并重启即恢复。
  自检：`node packaging/canvas-check.mjs --smoke`。
- 服务器需能访问 nodejs.org 与 npm registry（仅安装时）；
  装不上就先修网络，不要手工拷不明来源的 node 二进制。
- Docker 形态同理：镜像构建时已装 vendor（见 Dockerfile），
  compose 只映射 18610，画布端口不映射。

### 2. Windows 绿色包 / 工作台 exe（及 Linux 绿色包）

- CI 构建时装好：`runtime/node/node.exe`（Linux 为 `bin/node`）+
  `vendor/` 随包，用户解压双击即用，不装 Node、不写系统变量、
  不占 C 盘（与现有绿色包口径一致）。exe 拉起包内 Node 跑 launcher，
  后端与画布都由 launcher 守护。
- 本地快速验证可 `--skip-canvas`，但正式出包禁止跳过（CI 不传该参数，
  且有产物校验 + canvas-check.mjs --smoke 把关）。

### 3. 安卓 APK（暂时不考虑，构建停用）

- APK 不带 Node/vendor（手机本地跑不了 Node 服务，体积也不允许）。
- APK 本轮移出，不为它保留旧画布或 Python；源码保留，构建停用。
- 重启 APK 线时再定本地模式画布方案（连服务器模式跟随服务器）。


## 体积账（2026-12-31 本机实测，压缩为绿色包口径估算）

| 项 | 解压体积 | 进包压缩增量（估） | 说明 |
|---|---|---|---|
| vendor（画布+生产依赖，裁剪后） | 53MB | ~13MB | 画布 dist 23MB（ui assets 15MB/plugins 5.5MB/sponsors 3MB）+ 依赖约 30MB；已裁依赖 .map 约 5MB 与非本平台 prebuilds 约 1MB |
| Node 二进制（Windows node.exe） | 87MB | ~32MB | 官方 zip 内压缩 31.5MB |
| Node 二进制（Linux bin/node） | 119MB | ~44MB（tar.gz） | gzip 实测 44.1MB |
| **Windows 绿色包新增** | **~140MB** | **~45MB** | |
| **Linux 绿色包新增** | **~172MB** | **~57MB** | 现 Linux 包约 18MB（tar.gz），新增后约 75MB 量级 |
| 服务器（宝塔内嵌形态） | ~172MB 磁盘 | — | 用宝塔 Node 则只多 vendor 53MB |
| Docker 镜像新增 | ~172MB | 层压缩约 57MB | |
| APK 新增 | 0 | 0 | 不带 Node/vendor |

优化已做：只带 node 二进制（不带 npm/corepack/headers，省约 15MB 解压）、
只装生产依赖、裁 .map 与异平台 prebuilds。可选再裁（未做，怕功能受损）：
`dist/ui/sponsors` 3MB（赞助商图，删了关于页可能破图）、
ui assets 里代码高亮语言包（删了脚本编辑器部分语言不高亮）。
上游升级时重测体积，锁定版本变更需同步改脚本常量与本文。

## 数据与备份

- 画布数据全在 `data/canvas-pro/`（projects/works/library/assets/
  chats/plugins + `private/` 渠道与工作区配置含密钥）。
  备份整个 `data/` 即同时备份账号池与画布；只备份画布就打包
  `data/canvas-pro/`。`private/` 按凭据库保管，不公开分享。
- 恢复：停服务 -> 覆盖 `data/canvas-pro/` -> 起服务。
  目录有单进程锁（.canvas.lock），不要两个实例共用同一数据目录，
  也不要在服务运行时直接改里面的 JSON。
- 绿色包一键更新/覆盖升级不得覆盖 `data/`（含 canvas-pro）；
  `vendor/` 与 `runtime/node/` 可随包覆盖，覆盖后跑一次
  `canvas-check.mjs` 自检。
