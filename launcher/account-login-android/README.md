# Muse 账号登录器（安卓版）

exe 版（`../account-login/`）的安卓对应物：手机 WebView 登录 muse.ai，
抓 cookie 同步到服务器账号池。原生 Java 单 Activity，暗色 GUI（深灰+橙，
与工作台一致），自适应图标。唯一依赖官方 `androidx.webkit`
（只为 `ProxyController` 给 WebView 设代理，系统 WebView 无公开代理 API）。

## 功能

- **单号上号**：填服务地址 / API Key / 标签 / 代理，点「登录并同步」，
  下方 WebView 打开 muse.ai，检测到 `hatch_sess`（连续两轮同值）自动同步，
  也可手动点「登录完成，同步」。
- **批量上号**：粘贴多行文本或导入 txt 文件，逐个登录（自动填邮箱/密码，
  验证码 / Google 登录在窗口人工完成），号间隔 8 秒，单号超时 300 秒，
  失败跳过继续、整轮后失败重试 1 轮，可跳过此号 / 取消。格式与 exe 版一致：

  ```text
  标签|邮箱|密码|代理        # 代理可空，缺省用全局代理
  邮箱|密码|代理             # 标签自动取邮箱前缀
  邮箱 密码                  # 最简格式（分隔符 | 、Tab、逗号、空格均可）
  标签|hatch_sess=...; 其他=...   # cookie 行，不登录直接同步
  ```

- **每号隔离**：安卓 WebView 无每号独立存储的公开 API（exe 版靠独立
  userDataFolder），这里每号登录前清全部 cookie / WebStorage / 缓存 / 历史，
  不串号；代价是手机上不保留各号登录态（同步到服务器后本就不需要）。
- **日志区**：全过程日志，邮箱脱敏，密码 / cookie 值 / 代理密码绝不进日志；
  批量粘贴框在开始后自动清空。

## 代理防风控（S5 / HTTP）

- 每号独立代理：批量行第 4 段，缺省用全局代理框。格式
  `socks5://用户:密码@主机:端口`、`socks5h://…`、`http://…`、`https://…`，
  省略协议默认 socks5。同步时完整 URL 绑到服务器账号（PATCH，同 exe 版）。
- **WebView 真走代理**：经 `ProxyController` 把 WebView 流量切到该号代理；
  规则带不了账密（Chromium 限制，exe 版同样只能给无账密代理传
  `--proxy-server`），带账密的上游先在本机 `127.0.0.1` 起无账密 CONNECT 桥
  转发（`LocalProxyBridge`，只绑回环、随每号启停），桥再带账密连上游。
  SOCKS5 目标域名交代理远端解析，不泄漏本地 DNS。
- **先测后登、失败不直连**：每号登录前先经代理连 `muse.ai:443` 测试
  （8 秒超时，含账密校验）；代理不通 / 格式不对 / 本机 WebView 不支持
  `ProxyController` 时跳过该号，绝不直连登录泄漏真实 IP。
  「测试代理」按钮可单独测全局代理。
- 同步请求始终直连服务器（不走每号代理），代理绑到账号后由服务端出网，
  与 exe 版一致。WebView 里服务器地址也设了 bypass。

## 同步接口（与 exe 版一致）

| 步骤 | 请求 |
|---|---|
| 查同标签 | `GET /admin/accounts`，同 `label` 命中则覆盖不新增 |
| 覆盖更新 | `POST /admin/accounts/{id}/cookies` |
| 新增 | `POST /admin/accounts`（`label` + `cookies` + `expires`） |
| 绑代理 | `PATCH /admin/accounts/{id}`，`{"proxy":{"server":"完整代理URL"}}` |

鉴权 `Authorization: Bearer <api_key>`；本地配置字段 `server` / `api_key` /
`proxy` 与 exe 版 `config.json` 一致（安卓存 SharedPreferences，不备份）。
差异：`CookieManager` 只给 `name=value`（含 HttpOnly），拿不到过期时间，
`expires` 传空对象（exe 版也只写有过期时间的条目）。

## 使用注意

- 服务地址填服务器**局域网 IP**（如 `http://192.168.1.10:18610`）或公网地址，
  手机与服务器需同网段；`127.0.0.1` 指手机自己。已放行明文 HTTP
  （`usesCleartextTraffic`）以便局域网直连；公网部署请用 HTTPS 反代，
  否则 API Key 与 cookie 明文传输。
- Google 登录在内嵌 WebView 里可能被 Google 拦截（`disallowed_useragent`），
  已去掉 UA 的 `; wv` 标记并支持弹窗，但不保证；被拦时用邮箱密码登录，
  或在电脑上取 cookie 用 cookie 行直同步。
- 要求 Android 8.0+（minSdk 26）；`ProxyController` 需较新的
  Android System WebView，不支持时带代理的号会被跳过（见上），直连号不受影响。

## 构建 APK

前置：JDK 17 + Android SDK（Platform 34 + Build-Tools 34）。

```bash
./build.sh            # debug APK，可直接安装
./build.sh --release  # release（未设签名环境变量时为未签名包）
# Windows: build.bat [--release]
```

脚本自动找 `ANDROID_HOME` / `local.properties`，没有 Gradle 时下载
Gradle 8.7 到 `.gradle-dist/`。产物：
`app/build/outputs/apk/debug/app-debug.apk`，`adb install -r` 或发到手机安装。

也可以用 Android Studio 打开本目录直接 Run / Build APK。

**不想装 SDK**：GitHub 仓库 Actions 页手动运行 `android-apk` 工作流
（仅 `workflow_dispatch`，push 不构建），在 Artifacts 下载 `app-debug.apk`。

release 签名（可选）：生成 keystore 后设环境变量再 `./build.sh --release`：

```bash
keytool -genkeypair -keystore release.jks -alias muse -keyalg RSA -keysize 2048 -validity 10000
export ANDROID_KEYSTORE=$PWD/release.jks ANDROID_KEYSTORE_PASSWORD=... \
       ANDROID_KEY_ALIAS=muse ANDROID_KEY_PASSWORD=...
```

## 工程结构

```text
app/src/main/java/com/muse2api/accountlogin/
  MainActivity.java       界面 + 登录队列 + WebView 隔离/抓 cookie + 代理切换
  SyncClient.java         同步服务器（与 exe 版 syncToServer 对齐）
  BatchParser.java        批量文本解析（与 exe 版 parseBatchLine 对齐）
  ProxySpec.java          代理地址解析/脱敏/绑定 URL
  UpstreamConnector.java  SOCKS5/HTTP(S) 带账密隧道 + 代理测试
  LocalProxyBridge.java   带账密代理的本地回环桥
```
