@echo off
chcp 65001 >nul
cd /d %~dp0
echo 正在构建 Muse账号登录器.exe（需要 zig）...
powershell -ExecutionPolicy Bypass -File fetch_webview2_loader.ps1
if errorlevel 1 (
  echo WebView2Loader 获取失败，看上方报错。
  pause
  exit /b 1
)
zig rc /c 65001 /I . app.rc app.res
if errorlevel 1 (
  echo 资源编译失败。没装 zig 的话到 https://ziglang.org/download/ 下载解压并加 PATH。
  pause
  exit /b 1
)
zig c++ -target x86_64-windows-gnu -O2 -std=c++17 -o Muse账号登录器.exe main.cpp app.res -lws2_32 -lwinhttp -lshell32 -lgdi32 -luser32 -lkernel32 -lole32 -lcomdlg32 -ladvapi32 -Wl,--subsystem,windows -static
if errorlevel 1 (
  echo 构建失败，看上方报错。
  pause
  exit /b 1
)
echo 构建完成：Muse账号登录器.exe（单文件、无黑窗口），config.json 生成在 exe 同目录。
pause
