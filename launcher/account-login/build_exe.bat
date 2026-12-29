@echo off
chcp 65001 >nul
cd /d %~dp0
echo 正在安装打包工具 PyInstaller（首次较慢）...
python -m pip install --upgrade pyinstaller
if errorlevel 1 (
  echo pip 安装失败，请确认已装 Python 并勾选 Add to PATH。
  pause
  exit /b 1
)
echo 正在打包 Muse账号登录器.exe ...
python -m PyInstaller --noconsole --onefile --name "Muse账号登录器" gui.py
if errorlevel 1 (
  echo 打包失败，看上方报错。
  pause
  exit /b 1
)
echo.
echo 打包完成：dist\Muse账号登录器.exe
echo 把 exe 放到任意目录双击运行，config.json 和 data 会生成在 exe 同目录。
pause
