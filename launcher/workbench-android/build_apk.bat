@echo off
chcp 65001 >nul
cd /d %~dp0
echo 正在构建 Muse2API 工作台 APK（需要 JDK 17 + Android SDK）...
python build_apk.py %*
if errorlevel 1 (
  echo 构建失败，看上方报错（多半是没装 SDK 或没设 ANDROID_HOME）。
  pause
  exit /b 1
)
echo 构建完成：muse2api-workbench.apk 传到手机安装即可。
pause
