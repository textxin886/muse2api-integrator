# muse2api-integrator

[![GitHub stars](https://img.shields.io/github/stars/textxin886/muse2api-integrator?style=social)](https://github.com/textxin886/muse2api-integrator/stargazers)
[![Release](https://img.shields.io/github/v/release/textxin886/muse2api-integrator)](https://github.com/textxin886/muse2api-integrator/releases/latest)
[![Build](https://github.com/textxin886/muse2api-integrator/actions/workflows/build.yml/badge.svg)](https://github.com/textxin886/muse2api-integrator/actions/workflows/build.yml)

muse2api 整合包：在上游 [czg86389-hub/muse2api](https://github.com/czg86389-hub/muse2api)
（账号池转 OpenAI 兼容 API 内核）之上聚合自有功能的工作台与启动器，
仿秋叶整合包思路——上游只读跟更新，自有功能全部长在外层，更新不冲突。

> ⭐ **觉得有用欢迎点个 Star！** 你的星标是持续更新的最大动力，
> 也方便以后在自己的 Star 列表里找到本项目。

<!-- 截图占位：工作台大屏 / 账号池 / 节点画布截图放 docs/screenshots/ 后取消注释
![工作台大屏](docs/screenshots/dashboard.png)
![账号池](docs/screenshots/accounts.png)
![节点画布](docs/screenshots/canvas.png)
-->
📸 界面截图即将补充（工作台大屏 / 账号池 / 节点画布）。

## 下载

到 [Releases](https://github.com/textxin886/muse2api-integrator/releases/latest) 下载最新版：

| 文件 | 说明 |
|---|---|
| `muse2api-green-windows.zip` | Windows 绿色包，解压运行启动器 |
| `muse2api-green-linux.tar.gz` | Linux 绿色包，解压运行启动器 |
| `Muse-account-login-windows.zip` | Windows 账号登录器 exe，填自己的服务地址与密钥上号 |

绿色包所有环境依赖都在包目录内，不占 C 盘、不写系统环境变量，
删文件夹即卸载干净。首次运行自动下载上游内核并生成管理密钥。

## 功能

- **工作台**（Vue 3 + Element Plus，白色主题、响应式）：首页数据大屏、
  账号池管理（新增/删除/启停/绑代理/验活/刷额度）、任务记录、媒体库、
  接口文档、系统设置、技能列表、接口测试、侧边栏节点画布
  （提示词 → 首帧生图 → 生视频 → 预览）。
- **OpenAI 兼容接口**：`/v1/chat/completions`、`/v1/responses`、
  `/v1/images/generations`、`/v1/videos`（上游内核提供，shell 反向代理）。
- **账号登录器**（Windows exe）：隔离浏览器容器登录 muse.ai，
  自动同步会话到账号池，同标签覆盖更新，支持批量 txt 导入；
  不用浏览器扩展。
- **旁聊清理任务**：每天检查一次（调用时也可触发，一天最多一次），
  自动删除超过 7 天未更新的旁聊，保留主对话与近期对话；
  提供 `/api/cleanup/status|list|run` 接口与面板手动触发。
- **内核管理**：一内核一清单隔离（`kernels/`），面板查看内核列表、
  检测最新版本、有新版才显示更新、支持批量更新；
  仓库不带内核本体，用户首次运行/面板内自行下载。
- **muse-media skill**：给其他 AI 用的技能封装
  （查额度 / 对话 / 生图 / 生视频），见 `skills/muse-media/`。

## 架构

```
upstream/   上游内核（git，只读，永不改文件；不进本仓库，首次运行下载）
shell/      自有工程
  web/      工作台页面（Vue CDN，组件拆分）
  api/      后端（FastAPI），服务端带密钥代理上游，前端不带钥
  adapter/  适配层，唯一碰 upstream 的地方
launcher/   启动器（绿色包原生启动器 + 账号登录器 + 清理脚本）
kernels/    内核清单（只放 kernel.json，不带本体）
skills/     技能插槽，一技能一文件夹
data/       运行时数据与密钥（不进 git，更新永不覆盖）
```

原则：上游的东西不能改，改了就不能跟更新。自有功能经 adapter 调
upstream 的 HTTP 接口聚合；上游接口变化只改 adapter 一层。

端口：shell 工作台 `18610` 对外，upstream `18611` 只绑本机，
浏览器调试端口只绑本机。公网部署建议域名 + HTTPS 反代到 18610，
不要把端口直接暴露公网。

## 快速开始

### 绿色包（推荐，Windows / Linux）

从 [Releases](https://github.com/textxin886/muse2api-integrator/releases/latest)
下载对应平台绿色包（见上方「下载」表），解压后运行
启动器即可。所有环境依赖都在包目录内（包内 Python、缓存、配置、
日志），不占 C 盘、不写系统环境变量，删文件夹即卸载干净。
首次运行自动下载上游内核并生成管理密钥，浏览器打开
http://127.0.0.1:18610 进入工作台。

### 源码运行

```bash
git clone https://github.com/textxin886/muse2api-integrator.git
cd muse2api-integrator
python launcher/launcher.py          # 首次运行下载内核、生成 .env、拉起双进程
# 或手动：pip install -r shell/requirements.txt 后 bash launcher/run.sh
```

账号上号：运行账号登录器 exe，填服务地址（默认
http://127.0.0.1:18610）、API Key、账号标签，登录后自动同步；
也可在工作台账号池页粘贴 cookie 导入。

### 配置（.env）

`.env` 不用自己建：首次运行启动器自动生成（含随机管理密钥），
且已在 `.gitignore` 名单内，不会进仓库。需要手动改配置时，
参考 [.env.example](.env.example) 模板说明，改包目录内的 `.env` 即可，
不要把真实密钥提交到 git。

## 内核管理

`kernels/` 下一内核一文件夹，只放 `kernel.json` 清单
（名称/来源/版本/路径/更新方式）：

| 内核 | 类型 | 说明 |
|---|---|---|
| upstream-muse2api | git | 上游账号池内核，只 `git pull --ff-only` |
| muse-cli | pip | 旁聊清理用的 VM 网关协议包，独立 venv |
| muse-media-skill | local | 自有技能，随仓库走 |

工作台「内核管理」页可检测最新版本、单更新或批量更新，
更新前自动备份 `data/` 与 `.env`，有本地改动时中止。

## 旁聊清理

接口调用会在账号里不断新建旁聊。清理任务每天最多执行一次，
只删 `is_thread` 且非主对话、超过 7 天未更新的旁聊：

- `GET /api/cleanup/status` 状态
- `GET /api/cleanup/list` 只读清单（不删）
- `POST /api/cleanup/run` 手动触发

环境变量 `CLEANUP_ENABLED=0` 可关闭。

## 开发

开发看 [开发说明.md](开发说明.md)，扩展看 [扩展说明.md](扩展说明.md)。
打包：`.github/workflows/build.yml` 双平台（Windows / Linux）
构建绿色包 + 账号登录器 exe，手动触发只出 artifact；
打 `v*` tag 自动创建 GitHub Release 并上传全部产物。

## 免责声明

本项目为非官方社区工具，与 Meta / Muse 官方无关。账号会话 cookie
等同登录凭据，请妥善保管、勿公开分享；部署到公网时务必使用强管理
密钥并开启 HTTPS。使用本项目产生的账号、额度与合规风险由使用者
自行承担，请遵守相关服务条款。
