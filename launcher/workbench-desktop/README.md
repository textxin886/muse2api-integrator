# Muse2API 工作台桌面版（Windows exe）

整个工作台的本地单机入口：双击 `Muse2API工作台.exe`，无终端黑窗拉起绿色包内
服务，WebView2 窗口直接打开本地工作台。Windows 绿色包根目录自带，解压即用。

## 方案评估（为什么是这个形态）

| 方案 | 结论 |
|---|---|
| **绿色包 + 单文件壳 exe（采用）** | 复用现有 launcher 嵌入 Python（`runtime/python`），壳只负责拉服务+开窗，551KB 单文件、秒开、数据全在包内、删文件夹即卸载；一键更新的 `*.exe.new` 机制天然覆盖它 |
| PyInstaller onefile 把 Python+shell 全塞一个 exe | 否：每次启动解压几十 MB 到临时目录（慢）、杀毒误报率高、data/.env 落点别扭、更新要整包换 |
| Electron / Tauri 打包 | 否：Electron 体积 100MB+；Tauri 仍要带 Python 服务进程，多一层 Rust 工具链，收益不抵成本 |
| 只开浏览器（旧启动器） | 保留为 `Muse2API.exe` 控制台版（看日志方便）；桌面版是给日常使用的商业化入口 |

壳用系统 Edge WebView2 运行时渲染（Win10/11 基本自带，不打包 Chromium），
`WebView2Loader.dll` 构建时嵌入 exe；系统真没有运行时时自动回退默认浏览器打开，
并提示安装 WebView2 Runtime。

## 行为

- **双击启动**：暗色启动页 → 轮询 `/api/health` 就绪 → 工作台全窗打开。
  首次运行下载内核可能等一两分钟，启动页有提示，不要关窗。
- **已有服务在跑**（比如控制台版先开了）：直接复用，关窗不杀它。
- **关窗收托盘**：服务继续跑，API 客户端不断线；托盘右键「退出（停止服务）」才真停。
  子进程进 Job Object，壳被强杀也不会留僵尸服务。
- **单实例**：重复双击只唤醒已有窗口。
- **底部状态栏**：浏览器打开 / 重启服务 / 日志 / 检查更新。
  启动自动后台查 GitHub Release，有新版状态栏金色提示，点「有新版」去下载页；
  本体更新仍走工作台内一键更新（exe 下次启动自动换新版）。
- **错误友好**：包不完整、端口占用、服务秒退、WebView2 缺失都给人话原因 +
  打开日志（`logs/workbench-desktop.log`，服务输出全记在这里，含首次生成的管理密钥）。
- **暗色**：窗口边框/标题栏/启动页/状态栏全暗色；工作台页面本身保持原主题，
  `--force-dark` 可实验性强制网页深色。
- 图标、版本信息（文件属性可见）、DPI 自适应、长路径清单齐全；
  版本号源头是仓库根 `VERSION`，构建时注入。

## 命令行

```
Muse2API工作台.exe                双击等价：拉本地服务开窗
  --port 18610                    服务端口
  --root <目录>                   绿色包目录（默认 exe 同目录，上一级兜底）
  --url https://你的域名           只开窗连远程工作台，不起本地服务
  --no-tray                       关窗即退出并停止服务
  --force-dark                    网页强制深色（实验）
```

注意：exe 单独拷走没有服务本体，必须放在绿色包根目录（和 `shell`、`runtime` 同级），
放错会弹窗说明。WebView2 登录数据存包内 `data/webview2-workbench`
（包目录只读时回退 `%LOCALAPPDATA%\Muse2API工作台`）。

## 构建

```bash
python build_exe.py              # zig 交叉编译（Linux/CI/Windows）或 MSVC 自动探测
python build_exe.py --out <路径> # 绿色包构建 packaging/build_green.py 这样调用
python make_icon.py              # 重新生成图标（exe + 安卓共用）
```

构建前自动从微软 NuGet 取 WebView2Loader 嵌入（`fetch_webview2_loader.py`，
生成物不进 git）；离线构建加 `--no-loader`，运行时找同目录 DLL，再没有回退浏览器。
