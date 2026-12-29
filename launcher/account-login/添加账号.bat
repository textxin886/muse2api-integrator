@echo off
chcp 65001 >nul
cd /d %~dp0
set /p LABEL=输入账号标签（如 muse2834）:
python account_login.py add %LABEL%
pause
