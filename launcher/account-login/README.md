# 本地账号登录器

把浏览器容器做进应用：在里面登录 muse.ai 本身，然后保存同步。
一号一个隔离容器，登录态留在本地，永不退出、互不串号；
用系统 Edge/Chrome 的隔离 profile 实现，
零第三方依赖，登录完自动把 cookie 同步到服务器 muse2api 账号池。

## exe 单窗口版（2026-12-30，商业化交付）

双击 exe 就是全部：单个大窗口（1280×820，可缩放/最大化），无终端黑窗。
暗色主题（深灰底 + 橙色强调，与工作台一致），控件自绘；带图标
（`app.ico` 多尺寸，窗口/任务栏/文件图标统一）与版本信息
（`app.rc` VERSIONINFO，版本与仓库 `VERSION` 对齐，当前 0.1.7）；
冷启动不初始化 WebView2，首次登录才延迟加载；启动后台查 GitHub
Release 新版，有新版弹窗提示下载，不强制；所有报错中文友好文案 +
下一步建议，不贴原始错误码。

- 左侧面板：服务地址 / API Key / 账号标签 / 代理来源、登录并同步、
  测试连接 / 打开工作台 / 取消、批量文件上号 / 粘贴批量上号、
  账号列表（批量队列逐项状态）、日志区（滚动进度，替代终端输出）。
- 右侧内嵌 WebView2 登录 muse.ai（子窗口区域，不是独立顶层窗口），
  未登录显示占位提示；窗口缩放时浏览器区域跟随。每号独立 profile
  隔离、cookie 检测自动同步、手动同步不变。无 WebView2 时右侧明确
  提示并回退隔离 Edge/Chrome 容器（注明这是回退，才会开外部窗口）。
- GUI 批量在同一进程同一窗口内跑队列：逐个在右侧登录同步，列表与
  日志实时更新，可取消；不 spawn 终端。日志同时写 `batch.log`，
  状态文件照写。命令行 `--batch/--status` 保留供 Muse 操控
  （命令行入口弹终端可接受）。

### 代理防风控与代理池

代理来源三选一（界面切换，存 `config.json` 的
`proxy_mode/proxy/proxy_pool/proxy_extract`）：

1. **单个代理**：所有账号共用。
2. **文本代理池**：多行粘贴导入（一行一个），自动去重；「池测活」
   逐个真连 muse.ai:443 测活并剔除失效；批量每号自动分配一个，
   分配时再测活，失效自动换下一个；同一进程内不重复分配。
3. **提取链接**：填代理商提取 API 链接，访问一次取一个 ip:端口
   （认纯文本、`socks5://账密@ip:端口`、JSON 的 ip/port 字段），
   每号取一个，测活失效自动再取；取到重复的自动跳过再取。
   「提取测试」取一个测活，活的留作下一个账号分配不浪费额度。

格式：`socks5://用户:密码@IP:端口`、`http://用户:密码@IP:端口`、
裸 `IP:端口`（自动探测 SOCKS5/HTTP，绑定服务器时补明确协议）。
批量文本每号可自带代理（优先用，测活失效且配了代理池自动换池里
的）；留空按上面来源分配。登录浏览器走分配到的代理，同步后绑定
到服务器账号。带账密代理经进程内本地转发（浏览器只连
127.0.0.1 无账密 SOCKS5，转发层带账密连上游，域名由上游解析），
绕开 Chromium `--proxy-server` 不支持 URL 账密的限制；回退容器
同样走转发。代理失效绝不静默直连（防暴露真实 IP），该号失败并
说明原因。「测试代理」真连 muse.ai:443（隧道 + TLS 探测）显示
延迟与出口 IP。日志只显示代理 host:端口，绝不带账密。

命令行批量同样支持代理池：缺省读 `config.json` 的代理来源，也可
`--proxy-pool 代理文本文件` / `--proxy-extract 提取链接` /
`--proxy 单个代理` 覆盖。

构建（单文件，图标+版本信息嵌入）：

```
zig rc /c 65001 app.rc app.res
zig c++ -target x86_64-windows-gnu -O2 -std=c++17 -o Muse账号登录器.exe main.cpp app.res -lws2_32 -lwinhttp -lshell32 -lgdi32 -luser32 -lkernel32 -lole32 -lcomdlg32 -Wl,--subsystem,windows -static
```

图标重生成：`python make_icon.py`（需 Pillow，产物 `app.ico` 已随
仓库提交，一般不用重跑）。`app.res` 是构建中间产物，不进 git。

## 准备

1. 复制 `config.example.json` 为 `config.json`，填服务器地址和管理密钥。
2. 本机装有 Edge 或 Chrome，Python 3.10+。

## 使用

```
python account_login.py add muse2834    # 开隔离容器，登录 muse.ai 后回终端按回车，自动同步
python account_login.py sync muse2834   # 不开窗，无头从已有 profile 重新同步（续期/失效时用）
python account_login.py open muse2834   # 打开该号容器看登录状态
python account_login.py list            # 列本地账号与上次同步时间
```

每个账号的登录态保存在 `data/profiles/<label>/`。加新号就换 label 再 `add` 一次，
不用退出任何账号。服务器上会话失效（401）时，先 `sync` 一次；
sync 报缺 `hatch_sess` 说明本地登录也失效了，用 `add` 重新登录。

## 安全说明

- cookie 等同登录态：`data/profiles/` 里存的是每个账号的完整登录会话，
  谁拿到谁就能登你的号。不要外传、不要进 git（.gitignore 已排除）。
- `config.json` 含 muse2api 管理密钥，同样不要外传、不要进 git。
- 同步走 http 时 cookie 和密钥明文过网，长期用请给服务器绑域名上 https，
  或只在可信网络里同步。
- 本地只记录 cookie 名字和同步时间（account-login-meta.json），不另存 cookie 值。

## 可视化窗口

```
python gui.py
```

窗口里填服务器地址和管理密钥（保存到 config.json，密钥掩码显示），
点「添加账号」输标签，弹出隔离容器登录 muse.ai，登录完点「同步选中」。
账号列表显示本地账号与上次同步时间；「打开容器」看登录状态。
耗时操作在后台线程跑，日志区显示进度。

## 打包 exe（Windows）

PyInstaller 不能跨系统打包，exe 必须在 Windows 上生成：
双击 `build_exe.bat`，自动装 PyInstaller 并打包，
产物在 `dist\Muse账号登录器.exe`（单文件、无黑窗口）。
把 exe 放任意目录双击运行，`config.json` 与 `data/`（登录态）
生成在 exe 同目录，不要外传这个目录。

## 覆盖与批量模式（2026-12-29）
- 同步先按标签查账号池：同标签已存在则更新其 cookie（代理等设置保留，不再产生重复号），不存在才新增。此前已产生的重复号需在面板手动删多余的，之后同标签只会剩一个。
- 批量：`Muse账号登录器.exe --batch accounts.txt --server <url> --key <key> [--timeout 秒]`，无窗口，逐行处理，结果输出 stdout + exe 同目录 batch.log，退出码=失败数。
- txt 一行一个：`标签|邮箱|密码`（密码可空）开隔离容器登录 muse.ai 并自动填邮箱/密码，验证码/Google 需在弹出窗口人工完成，检测到 hatch_sess 自动同步；`标签|hatch_sess=...; 其他=...` cookie 行直接同步不登录。`#` 开头为注释。
- 构建：`zig c++ -target x86_64-windows-gnu -O2 -std=c++17 -o Muse账号登录器.exe main.cpp -lws2_32 -lwinhttp -lshell32 -lgdi32 -luser32 -lkernel32 -Wl,--subsystem,windows -static`
- 界面四项：服务地址/API Key/账号标签/代理地址。服务地址、API Key、代理存 exe 同目录 config.json，启动自动预填、同步时保存。标签留空自动生成 muse-XXXX 并回填。同步新增/覆盖后自动 PATCH 绑代理（代理为空不绑）。批量 --proxy 可选，缺省读 config.json 的 proxy。zip 内 config.json 含代理凭据，勿外传。
- 容器目录（2026-12-29 改）：浏览器隔离 profile 放 `%LOCALAPPDATA%\Muse账号登录器\profiles\<标签>`，batch.log 也在该目录；exe 同目录只留 exe 和 config.json。旧版 exe 同目录 `data/` 不自动迁移，换新版后每个号需重新登录一次，旧 data 可手动删除。

## 内置浏览器（WebView2，2026-12-30）
- exe 版「登录并同步」在主窗口右侧内嵌 WebView2 登录 muse.ai：用系统
  Edge WebView2 运行时，不打包 Chromium；每号独立
  `%LOCALAPPDATA%\Muse账号登录器\profiles-webview2\<标签>` 隔离登录态，
  CookieManager 取 cookie（含 HttpOnly），检测到新登录自动同步，
  也可手动点「登录完成，同步」。与旧容器 profile 格式不同，换内置后每号需重新登录一次。
- 构建前先跑 `fetch_webview2_loader.ps1` 从微软官方 NuGet 取
  WebView2Loader.dll 生成嵌入头文件，再 zig 构建（命令加 `-lole32`），
  保持单文件；或把 WebView2Loader.dll 放 exe 同目录。
- 没有 loader 或系统无 WebView2 运行时时，自动回退旧的隔离
  Edge/Chrome 容器 + CDP。批量模式仍走容器。
- 代理带账密时经进程内本地转发进内置浏览器（见上「代理防风控与代理池」），
  同步后绑定到服务器账号。

## 批量上号 + Muse 操控（2026-12-30）
一个文本很多账号，逐个内置浏览器登录同步。三种入口：
- 界面：「批量文件上号」选 txt；或复制账号文本后点「粘贴批量上号」。
  GUI 批量在同一窗口内跑队列（右侧逐个登录，列表/日志实时进度），
  不再另起进程弹终端。
- 命令行（Muse 操控）：`Muse账号登录器.exe --batch accounts.txt`
  server/key/proxy 缺省读 exe 同目录 config.json，Muse 只传账号文件即可；
  也可管道传文本 `--batch -`。可选参数：
  `--interval 秒` 号间隔防风控（默认 8）、`--retries 次` 失败整轮重试
  （默认 1）、`--timeout 秒` 单号等登录（默认 300）、
  `--engine auto|webview|container`、`--status-file 路径`、`--delete-input`
  读完删账号文件、`--server/--key/--proxy` 覆盖配置。
- 查进度：`Muse账号登录器.exe --status` 打印状态 JSON
  （phase/total/done/ok/fail/current/items，邮箱脱敏）；
  默认状态文件 `%LOCALAPPDATA%\Muse账号登录器\batch-status.json`，
  Muse 轮询它即可。退出码=最终失败数。

txt 一行一个（`#` 注释，分隔符 `|`/Tab/逗号/空格均可）：
```
标签|邮箱|密码|代理
邮箱|密码|代理
邮箱 密码
标签|hatch_sess=...; 其他=...
```
代理可空（缺省全局代理），每号可绑不同代理。队列逐个开内置浏览器
（每号隔离 profile、自动填邮箱/密码，验证码/Google 在窗口人工完成），
检测到登录自动同步；失败跳过继续下一个，整轮后重试失败号；
无 WebView2 回退隔离容器。密码绝不写日志/状态文件，日志邮箱脱敏；
账号文本主人自备，含密码勿外传、勿进 git，用完建议删。
构建命令见上「exe 单窗口版」（含 `zig rc` 嵌入图标与版本信息，链接加 `-lole32 -lcomdlg32`）。
