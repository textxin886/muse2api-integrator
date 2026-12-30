# Muse2API 工作台安卓版（APK）

手机上连服务器工作台：填服务器地址，WebView 全屏暗色打开，记住登录。
Release 里下 `muse2api-workbench.apk` 传手机安装即可（81KB 量级）。

## 用法

1. 首次打开填服务器地址，点「连接工作台」：
   - 局域网：填电脑/服务器 IP，如 `192.168.1.5`（自动补 `http://…:18610`），
     手机和服务器连同一 Wi-Fi；
   - 公网：填域名，如 `https://你的域名`（服务器做 HTTPS 反代到 18610，
     不要把 18610 直接暴露公网）。
   连接前会探活 `/api/health`，连不上/不是工作台都给人话原因。
2. 进工作台输通用管理密码，勾「记住密码」后登录态持久保存
   （Cookie 落盘 + DOM Storage），关 App 再开直达工作台。
3. 顶栏：刷新 / 菜单（换服务器、在浏览器打开、清缓存、退出登录清数据、关于）。
   返回键先退网页历史；画布上传图片走系统文件选择器；
   下载走系统下载管理器（带登录 Cookie）；外链交系统浏览器。
4. 自签 HTTPS 证书会弹窗让用户确认，不静默放行。

明文 http 已放行（局域网部署必需），见 `res/xml/network_security_config.xml`。

## 工程形态

原生 Java 单 Activity + 系统 WebView，零第三方依赖、不用 Gradle/AndroidX：
构建脚本直接调 Android SDK build-tools（aapt2 → javac → d8 → zipalign →
apksigner），不用下载 AGP/Gradle，CI 与本机都可复现。图标与桌面版同款
（`../workbench-desktop/make_icon.py` 生成 mipmap + 自适应图标）。
minSdk 26（Android 8.0+），targetSdk 34，版本号取仓库根 `VERSION`
（versionCode = 主*10000+次*100+补丁）。

## 构建

前置：JDK 17 + Android SDK（`platforms;android-34`、`build-tools;34.0.0`），
SDK 位置从 `ANDROID_HOME` 等自动探测。

```bash
python build_apk.py            # 或 ./build_apk.sh / build_apk.bat
python build_apk.py --out <路径>
```

签名：默认自动生成 debug keystore（`build/debug.keystore`，自用侧载够用，
每次 CI 构建签名不同、覆盖安装可能要先卸载）。正式分发用自己的 keystore：

```bash
export MUSE2API_KEYSTORE=/path/release.keystore
export MUSE2API_KEYSTORE_PASS=...
export MUSE2API_KEY_ALIAS=muse2api
python build_apk.py --release
```

keystore 绝不进 git（`.gitignore` 已忽略 `*.keystore`）；丢了正式 keystore
就无法覆盖升级已装用户，务必备份。
