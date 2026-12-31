# Muse2API 工作台安卓版（APK，暂时不考虑）

> 主人定版：APK 本轮移出，构建已停用（build_apk.py 已随 Python
> 删除，CI android-workbench job 停用）。源码保留，重启 APK 线时
> 改 Node/shell 构建脚本再启用。下文为停用前形态记录。

两种模式，记住上次选择，顶栏菜单可切换：

- **本地模式（不连服务器）**：手机内跑服务，账号 cookie 存手机本地，
  画布/聊天/生图生视频经协议内核直连 muse.ai，不需要部署服务器。
- **连接服务器**：填服务器地址，WebView 全屏暗色打开服务器工作台，
  记住登录。

Release 里下 `muse2api-workbench.apk` 传手机安装即可。

## 本地模式用法

1. 首屏点「进入本地模式」：App 在手机内启动本地服务（只绑
   `127.0.0.1`，端口优先 18610、占用自动换，顶栏显示实际端口），
   WebView 打开本机地址，免密直达工作台（与服务器版同一套前端）。
2. 上号（三选一）：
   - 顶栏菜单「本地上号」：内嵌 WebView 登录 muse.ai，检测到登录
     自动抓 cookie 入池（同标签/同会话更新现有账号）；换号前先点
     「清除 muse.ai 登录态」。可同时给该账号绑 S5/HTTP 代理
     （`socks5h://user:pass@host:port`）。
   - 账号池页粘贴 cookie / 批量导入（每行 `标签 | cookie串`）。
   - 账号池页导入 JSON（与服务器版导出格式互通，可把服务器账号池
     搬到手机；导出同理，文件含 cookie 请妥善保管）。
3. 代理：账号池/代理页设全局默认代理，没设单独代理的账号自动跟随；
   每号也可单独绑代理。代理传给协议层，聊天/生图/生视频按号走代理。
4. 聊天/画布/群聊照常使用：生图生视频聊天自动选可用号，额度不足
   标记冷却自动换号，登录失效标记异常跳过；私聊/群成员指定号不换号。
   生成走后台任务+轮询，离开页面不丢结果。

数据全存 App 私有目录（账号池/画布/聊天记录/群/任务/设置/媒体），
cookie 不出手机、不进日志；卸载 App 即删。本地服务只绑回环地址，
不对局域网/公网开放。

### 本地模式限制（如实说明）

- 生成在 App 进程内线程跑，不用前台服务保活：切后台/锁屏久了
  可能被系统杀进程，正在生成的任务会中断（任务记录里标记
  「App 重启，生成中断」），重试即可。生成期间尽量让 App 留在前台。
- 额度看板显示账号已知额度快照（导入时带入的），本地暂不抓取新额度；
  「刷新额度」实际做后台验活确认可用性。
- Agnes 视频通道本地不支持（画布视频卡切回 muse-video）。
- 旁聊清理、登录器下载、本体一键更新是服务器版功能，本地模式
  返回说明不报错；更新随 APK 新版安装。
- 专业画布（infinite-canvas）是 Node 服务，手机本地跑不了：本地
  模式用旧画布；连接服务器模式跟随服务器（服务器装了新画布就用
  新画布，没装自动旧画布），APK 不带 Node/vendor、无需为此发新版。
  入口逻辑在 shell/web 前端，本地服务的画布可用性状态须如实返回
  「本地模式无新画布」（对接约定见 packaging/CANVAS-PACKAGING.md）。
- 登录上号的 WebView 走手机直连/系统代理（零第三方依赖下无法给
  WebView 设每号代理）；绑定的代理对协议流量生效。
- 工作台前端的 Vue/ElementPlus 走 unpkg CDN（与服务器版相同），
  首次打开需要联网加载，之后有缓存。

## 连接服务器用法

1. 首屏「连接服务器」填地址，点「连接工作台」：
   - 局域网：填电脑/服务器 IP，如 `192.168.1.5`（自动补 `http://…:18610`），
     手机和服务器连同一 Wi-Fi；
   - 公网：填域名，如 `https://你的域名`（服务器做 HTTPS 反代到 18610，
     不要把 18610 直接暴露公网）。
   连接前会探活 `/api/health`，连不上/不是工作台都给人话原因。
2. 进工作台输通用管理密码，勾「记住密码」后登录态持久保存
   （Cookie 落盘 + DOM Storage），关 App 再开直达工作台。
3. 顶栏：刷新 / 菜单（切换本地模式、换服务器、在浏览器打开、清缓存、
   退出登录清数据、关于）。返回键先退网页历史；画布上传图片走系统
   文件选择器；下载走系统下载管理器（带登录 Cookie）；外链交系统浏览器。
4. 自签 HTTPS 证书会弹窗让用户确认，不静默放行。

明文 http 已放行（局域网部署必需），见 `res/xml/network_security_config.xml`。

## 工程形态

原生 Java + 系统 WebView，零第三方依赖、不用 Gradle/AndroidX：
构建脚本直接调 Android SDK build-tools（aapt2 → javac → d8 → zipalign →
apksigner）。本地模式前端构建时从 `../../shell/web` 拷贝进 APK
`assets/web/`，与服务器版同一套代码只维护一份。图标与桌面版同款
（`../workbench-desktop/make_icon.py` 生成 mipmap + 自适应图标）。
minSdk 26（Android 8.0+），targetSdk 34，版本号取仓库根 `VERSION`
（versionCode = 主*10000+次*100+补丁）。

源码分工（`src/com/muse2api/workbench/`）：

- `MainActivity`：双模式入口/切换、WebView 壳。
- `local/LocalServer`：本地 HTTP 服务（回环）+ API 路由（形状照
  `backend-node` 路由形状）。
- `local/LocalStore`：本地 JSON 存储（账号字段兼容服务器版）。
- `local/LocalEngine`：后台任务 + 账号调度（冷却/换号）+ 群聊派活。
- `local/LoginActivity`：WebView 登录 muse.ai 上号入池。
- `local/MuseProtocol` 等：协议内核（直连 muse.ai）。

## 构建（已停用）

原构建脚本 build_apk.py 已随 Python 删除，CI job 停用标注。
重启时改 Node/shell 构建：前置 JDK 17 + Android SDK
（`platforms;android-34`、`build-tools;34.0.0`），构建时把
`../../shell/web` 拷贝进 assets。

签名：默认自动生成 debug keystore（`build/debug.keystore`，自用侧载够用，
每次 CI 构建签名不同、覆盖安装可能要先卸载）。正式分发用自己的 keystore，
CI 设环境变量 `MUSE2API_KEYSTORE` / `MUSE2API_KEYSTORE_PASS` /
`MUSE2API_KEY_ALIAS` 并加 `--release`。

keystore 绝不进 git（`.gitignore` 已忽略 `*.keystore`）；丢了正式 keystore
就无法覆盖升级已装用户，务必备份。
