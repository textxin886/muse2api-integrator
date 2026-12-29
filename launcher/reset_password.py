#!/usr/bin/env python3
"""忘记通用管理密码时在本机重置：python launcher/reset_password.py
只改 data/auth.json（哈希存储），不影响管理密钥与 API 调用。"""
import getpass
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "shell"))
from api import auth  # noqa: E402

if __name__ == "__main__":
    pw = getpass.getpass("设置新的管理密码（自己定）: ")
    if not pw:
        sys.exit("密码不能为空")
    if pw != getpass.getpass("再输入一次确认: "):
        sys.exit("两次输入不一致")
    auth.set_password(pw)
    auth._save(auth.SESSION_FILE, {})
    print("管理密码已重置，旧登录会话已失效，请用新密码登录工作台。")
