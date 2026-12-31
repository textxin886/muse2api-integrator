@echo off
chcp 65001 >nul
cd /d %~dp0
echo 正在构建 Muse2API工作台.exe（需要 Node>=22 + zig 或 Visual Studio）...
node build-exe.mjs %*
if errorlevel 1 (
  echo 构建失败，看上方报错。没装 zig 的话到 https://ziglang.org/download/ 下载解压并加 PATH。
  pause
  exit /b 1
)
echo 构建完成：Muse2API工作台.exe 放绿色包根目录双击运行。
pause
