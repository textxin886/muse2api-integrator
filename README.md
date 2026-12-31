# muse2api-integrator

[![GitHub stars](https://img.shields.io/github/stars/textxin886/muse2api-integrator?style=social)](https://github.com/textxin886/muse2api-integrator/stargazers)
[![Release](https://img.shields.io/github/v/release/textxin886/muse2api-integrator)](https://github.com/textxin886/muse2api-integrator/releases/latest)
[![Build](https://github.com/textxin886/muse2api-integrator/actions/workflows/build.yml/badge.svg)](https://github.com/textxin886/muse2api-integrator/actions/workflows/build.yml)

**把 Muse 账号变成你自己的 OpenAI 兼容 API，再配一个好看的北晨工作台。**

全自研：协议直连内核（Noise 加密 WebSocket 真会话，不开无头浏览器）+
Vue 北晨工作台、多账号控制台、北晨创作、账号登录器 exe。
**从内核到界面全部自己的，单进程单端口。**

> ⭐ **觉得有用欢迎点个 Star！** 你的星标是持续更新的最大动力，
> 也方便以后在自己的 Star 列表里找到本项目。

<!-- 截图：把工作台大屏 / 账号池 / 节点画布截图放 docs/screenshots/ 后取消注释
![工作台大屏](docs/screenshots/dashboard.png)
![账号池](docs/screenshots/accounts.png)
![节点画布](docs/screenshots/canvas.png)
-->
📸 界面截图即将补充（工作台大屏 / 账号池 / 节点画布）。

## 痛点

用 Muse 账号做产能，常见几个麻烦：

- **上号麻烦**：原版要装浏览器扩展/油猴同步 cookie，多账号还要隔离容器手动折腾。
- **面板简陋**：只有运维面板，没有额度总览、媒体库、任务记录一体的好用工作台。
- **改了不能更新**：在别人代码上改功能，更新就冲突，越改越不敢更新。
- **旁聊爆炸**：每次 API 调用都在账号里新建一个旁聊，几天就刷满几百个。
- **部署折腾**：装运行时、装依赖、配环境变量、占 C 盘，换台机器又来一遍。
- **给 AI 调用不方便**：别的 AI/Agent 想查额度、生图生视频，没有现成封装。

## 优势

一句话：**协议直连产能 + 隔离容器上号 + 自己的工作台和画布，全部自研。**

## 功能清单

- **数据大屏**：Three.js 粒子背景 + ECharts 额度仪表/趋势/分布，
  账号、额度、任务、媒体、清理状态一屏总览，60 秒自动刷新。
- **通用管理密码**：首次进工作台强制设置，之后没密码进不了页面
  （记住密码 30 天免登录）；只拦工作台，`/v1` API 调用不受影响。
- **账号池管理**：列表、新增（cookie 导入/批量）、删除、启停、
  单独/全局代理（没设单独代理自动走全局）、验活、刷额度、
  总额度（周剩余 + 额外额度合计）、清视频冷却、下载登录器、
  账号导出/导入 JSON（验管理密码，导入合并去重）。
- **账号登录器 exe**（Windows）：隔离浏览器容器登录 muse.ai，
  自动同步会话，同标签覆盖更新不重复建号，支持批量 txt 导入，
  代理一并绑定。不用浏览器扩展。
- **专业画布**：内嵌 infinite-canvas（MIT，© basketikun，许可与出处
  随包保留），项目/素材库/提示词库/插件，生成走自家账号池 `/v1`；
  绿色包与 Docker 开箱可用，服务器装一次即可（见下）；旧画布已删除。
- **任务记录 / 媒体库**：生成任务列表、媒体预览与批量删除。
- **接口文档页**：chat/image/video/quota/cleanup 示例带一键复制。
- **OpenAI 兼容接口**：`/v1/chat/completions`、`/v1/responses`、
  `/v1/images/generations`、`/v1/videos`，Trae/Codex 等客户端直接接。
- **旁聊清理**：原 Python/muse-cli 实现已随 Python 删除，待 Node 协议内核实现后恢复。
- **内核管理**：内核/技能一清单隔离，协议直连内核自研随包。
- **本体一键更新**：工作台自动检测新版，点「有新版 → 一键更新」在
  程序内完成下载与覆盖，不用去 GitHub 手动下载；账号、配置与密钥
  全部保留，更新前自动备份，失败自动回滚。
- **系统设置**：并发/超时/媒体保留/清理开关/生成队列排队超时表单读改，
  查看密钥需管理密码，可修改管理密码。
- **muse-media skill**：给其他 AI 用的封装（查额度/对话/生图/生视频）。
- **白色主题 + 响应式**：手机抽屉导航，图片图标。
- **工作台桌面版 exe**（Windows）：绿色包根目录 `Muse2API工作台.exe` 双击即开，
  无黑窗拉起本地服务 + WebView2 窗口，关窗收托盘服务不断，自动查新版。
- **工作台安卓版 APK**：装手机填服务器地址连工作台，全屏暗色、记住登录，
  画布上传/下载/外链都通。

## 下载

到 [Releases](https://github.com/textxin886/muse2api-integrator/releases/latest) 下载最新版：

| 文件 | 说明 |
|---|---|
| `muse2api-green-windows.zip` | Windows 绿色包，解压双击 `Muse2API工作台.exe` 开工作台（上号器也在包内，见下） |
| `muse2api-green-linux.tar.gz` | Linux 绿色包，解压运行启动器 |
| `muse2api-workbench.apk` | 安卓版，装手机填服务器地址连工作台（记住登录） |

绿色包所有环境依赖都在包目录内，不占 C 盘、不写系统环境变量，
删文件夹即卸载干净。首次运行生成管理密钥，协议内核随包自研、无需下载。

### 上号器在哪

不用单独下载：**Windows 绿色包根目录**里就有
`Muse账号登录器.exe` 和 `config.example.json`，解压后直接双击 exe
即可（`config.example.json` 是空配置示例，api_key/proxy 为空；
exe 首次同步会在同目录自动生成 `config.json` 保存你填的服务地址/
密钥/代理，想预填也可把示例复制改名为 `config.json` 再编辑）。

服务跑起来后，工作台「账号池」页（地址栏 `#accounts`）也有
「下载登录器 exe」按钮，远程部署/换电脑时从那里下同一份上号器。
Linux 绿色包不带 exe，上号请在 Windows 电脑上运行上号器，
服务地址填 Linux 服务的工作台地址即可。

## 快速开始

### 绿色包（推荐）

下载对应平台绿色包：Windows 解压后双击根目录 `Muse2API工作台.exe`
（无黑窗、自动开工作台窗口，关窗收托盘；想看日志用控制台版 `Muse2API.exe`），
Linux 解压运行启动器后浏览器打开 http://127.0.0.1:18610 进入工作台。
手机装安卓版 APK，填服务器地址（局域网 IP 或域名）即可连同一工作台。首次运行自动构建后端、现装画布、生成 `.env` 与随机管理密钥（`.env` 不用自己建，已在 `.gitignore`）。
首次打开工作台会让你设置**通用管理密码（自己定，不限格式）**（登录与查看密钥用它，
可勾选记住密码），设置后没密码进不了工作台；
`/v1` API 调用不受影响。忘记管理密码只能在本机重置：运行
`node launcher/reset-password.mjs`（远程无法重置）。

### 管理密钥在哪（登录器/客户端填的 API Key）

不用自己建、不用找人要：首次运行启动器时，控制台会直接打印
**管理密钥 + 工作台地址**，照抄即可。之后忘了看这里：

- 项目目录 `.env` 文件里的 `MUSE2API_KEY=` 那一行（`.env` 首次运行
  自动生成，不进 git）；
- 或工作台「系统设置 → 查看管理密钥」，输入通用管理密码后显示/复制；
- 忘了旧密钥：工作台「系统设置 → 重置管理密钥」，输入 RESET 生成
  新密钥写入 `.env`，重启服务后生效，旧密钥失效（登录器/客户端
  同步换新）。重置只能在本机操作。

登录器 exe 的 API Key、接客户端（Trae/Codex/任意 OpenAI 兼容客户端）
的密钥，填的都是这个管理密钥。服务地址填工作台地址
（如 `http://127.0.0.1:18610`，部署服务器则填你的域名）。

上号：运行绿色包根目录（或工作台 `#accounts` 页下载）的账号登录器 exe，填服务地址、API Key（管理密钥）、账号标签，
登录 muse.ai 后自动同步到账号池；也可在工作台粘贴 cookie 导入。

接客户端：接口地址 `http://127.0.0.1:18610/v1`，模型 `muse-spark`，
密钥填管理密钥。生图 `muse-image`，生视频 `muse-video-2.0`。

### 源码运行

```bash
git clone https://github.com/textxin886/muse2api-integrator.git
cd muse2api-integrator
npm run start   # 首跑自动构建后端+现装画布，生成 .env，守护后端+画布
```

## 专业画布与三形态

专业画布是 Node>=22 的本地服务，由工作台自动拉起、只绑 127.0.0.1，
对外经工作台鉴权访问，**画布端口（默认 17372）不要对外开放**
（安全组/防火墙/Docker 都不要映射，它本体无登录保护）。

| 形态 | 新画布 | 说明 |
|---|---|---|
| Windows/Linux 绿色包 | ✅ 开箱可用 | 包内已带 Node 运行时 + 画布，不用自己装 Node |
| 服务器（宝塔/Docker） | ✅ 装一次 | Docker 镜像已装 vendor；宝塔 Node 项目目录填工程根、启动命令 `npm run start`、端口 18610，首跑自动现装 vendor（也可手动 `node packaging/install-canvas.mjs --system-node`） |
| 安卓 APK | 暂不考虑 | 工作台 APK 本轮移出，构建停用；安卓上号器 APK 照常 |

服务器没装 vendor 时 launcher 首跑后台现装；装不上画布不可用，
其余功能不受影响，补跑安装脚本并重启即恢复。
自检：`node packaging/canvas-check.mjs --smoke`。
关闭画布：环境变量 `CANVAS_PRO_ENABLED=0`。

画布数据在 `data/canvas-pro/`（项目/素材/渠道配置，渠道密钥在
`private/` 子目录）：备份整个 `data/` 即同时备份账号池与画布，
备份文件按凭据库保管。细节与体积账见
[packaging/CANVAS-PACKAGING.md](packaging/CANVAS-PACKAGING.md)。

## 架构

```
backend-node/ Fastify 后端 + 协议直连内核 + /v1 接口 + 账号池
shell/web/  工作台（Vue 3 + Element Plus 本地 vendor，组件拆分）
launcher/   启动器（守护后端+画布）+ 账号登录器 + 工作台桌面版 exe
packaging/  绿色包组装 + 专业画布安装/检测（install-canvas.mjs / canvas-check.mjs）
vendor/     专业画布 infinite-canvas（构建/部署时现装，不进 git）
runtime/    包内 Node 运行时（绿色包/内嵌形态，不进 git）
kernels/    内核清单（只放 kernel.json，不带本体）
skills/     技能插槽，一技能一文件夹
data/       运行时数据与密钥（不进 git，更新永不覆盖）
```

端口：工作台与 API 同在 `18610`，单进程。
公网部署建议域名 + HTTPS 反代到 18610，不要直接暴露端口。

## 内核管理

| 内核 | 类型 | 说明 |
|---|---|---|
| 协议直连内核 | 自研随包 | Noise 真会话对话/生图/生视频，backend-node/src/protocol+noise+executor |
| muse-media-skill | local | 自有技能，随仓库走 |

协议内核随包自研，无外部内核下载。

## FAQ

**账号会过期要反复登录吗？**
保活守护每 15 分钟静默续签（48h 租约 + 30 天会话 + 90 天免密令牌
滚动续），服务一直跑、代理通，长期不用重新登录。

**支持工具调用吗？**
`/v1/chat/completions` 有协议适配层可返回结构化 `tool_calls`；
`/v1/responses`、`/v1/messages` 为纯文本。

**聊天慢/超时怎么办？**
协议直连不驱动网页，首句约数秒；慢多半是代理链路或 VM 冷启动。

**旁聊清理会误删我的对话吗？**
只删旁聊（is_thread）且非主对话、超过 7 天未更新的；
清单接口可先只读查看。专用账号最稳妥。

**怎么更新？要去 GitHub 下载吗？**
不用。工作台顶部出现「有新版」时点进去选「一键更新」，程序自己
下载新版并覆盖，更新完点重启生效；启动器 exe 与上号器 exe 会在
下次启动启动器时自动换新版。去 GitHub 下载绿色包手动覆盖只是备选
（比如包内 Node 运行时大版本变化时）。

**更新会覆盖我的账号和配置吗？**
不会。`data/`、`.env`、`config.json` 都不覆盖，账号状态
原样保留；更新前自动备份被覆盖的程序文件，失败自动回滚。

**能部署到公网吗？**
可以，域名 + HTTPS 反代 18610，管理密钥上线前换强密钥。

## 开发

开发看 [开发说明.md](开发说明.md)，扩展看 [扩展说明.md](扩展说明.md)。
打包：GitHub Actions 双平台构建绿色包（Windows 包根目录含上号器 + 工作台桌面版 exe）
与安卓 APK，打 `v*` tag 自动创建 Release 上传双平台绿色包 + APK。
桌面版/安卓版单独构建见 `launcher/workbench-desktop/README.md`、
`launcher/workbench-android/README.md`。

## Docker

```bash
docker compose up -d
# 或 docker run -d -p 18610:18610 -v ./data:/app/data ghcr.io/textxin886/muse2api-integrator:latest
```
打开 http://127.0.0.1:18610 ，管理密钥首次运行日志打印（docker logs muse2api-integrator）。

> 协议直连内核随包自研，无需下载外部内核。

## 免责声明

本项目为非官方社区工具，与 Meta / Muse 官方无关。账号会话 cookie
等同登录凭据，请妥善保管、勿公开分享；部署到公网时务必使用强管理
密钥并开启 HTTPS。使用本项目产生的账号、额度与合规风险由使用者
自行承担，请遵守相关服务条款。

