# 本地账号登录器

把浏览器容器做进应用：在里面登录 muse.ai 本身，然后保存同步。
一号一个隔离容器，登录态留在本地，永不退出、互不串号；
用系统 Edge/Chrome 的隔离 profile 实现，
零第三方依赖，登录完自动把 cookie 同步到服务器 muse2api 账号池。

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
- exe 版「登录并同步」优先打开内置 WebView2 窗口登录 muse.ai：用系统
  Edge WebView2 运行时，不打包 Chromium；每号独立
  `%LOCALAPPDATA%\Muse账号登录器\profiles-webview2\<标签>` 隔离登录态，
  CookieManager 取 cookie（含 HttpOnly），检测到新登录自动同步，
  也可手动点「登录完成，同步」。与旧容器 profile 格式不同，换内置后每号需重新登录一次。
- 构建前先跑 `fetch_webview2_loader.ps1` 从微软官方 NuGet 取
  WebView2Loader.dll 生成嵌入头文件，再 zig 构建（命令加 `-lole32`），
  保持单文件；或把 WebView2Loader.dll 放 exe 同目录。
- 没有 loader 或系统无 WebView2 运行时时，自动回退旧的隔离
  Edge/Chrome 容器 + CDP。批量模式仍走容器。
- 代理带账密时不传给内置浏览器（Chromium --proxy-server 不支持 URL 账密），
  代理仍按原流程绑定到服务器账号；无账密代理会传 --proxy-server。

## 批量上号 + Muse 操控（2026-12-30）
一个文本很多账号，逐个内置浏览器登录同步。三种入口：
- 界面：「批量文件上号」选 txt；或复制账号文本后点「粘贴批量上号」
  （粘贴文本落临时文件，批量进程读完即删）。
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
构建命令在原基础上加 `-lole32 -lcomdlg32`。
