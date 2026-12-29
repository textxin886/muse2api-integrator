#!/usr/bin/env python3
"""Muse 账号登录器（极简版）：只有服务地址、API Key、账号标签。

点「登录并同步」→ 开隔离容器登录 muse.ai → 按钮变「登录完成，同步」
→ 取 cookie 同步到服务器账号池。复用 account_login.py 逻辑。
"""
from __future__ import annotations

import json
import threading
import tkinter as tk
from tkinter import ttk

import account_login as al

BG, PANEL, FG, MUTED, ACCENT = "#1b1e26", "#232733", "#e8eaf0", "#9aa3b2", "#4f8cff"


class App(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title("Muse 账号登录器")
        self.geometry("440x300")
        self.resizable(False, False)
        self.configure(bg=BG)
        self.pending = None  # (label, proc, port)
        s = ttk.Style(self)
        s.theme_use("clam")
        s.configure(".", background=BG, foreground=FG, fieldbackground=PANEL,
                    bordercolor="#333a4a", font=("Microsoft YaHei UI", 11))
        s.configure("Accent.TButton", background=ACCENT, foreground="white",
                    padding=(10, 10))
        s.map("Accent.TButton", background=[("active", "#3a76e0"),
                                            ("disabled", "#3a4152")])
        s.configure("Muted.TLabel", foreground=MUTED, font=("Microsoft YaHei UI", 9))

        f = ttk.Frame(self, padding=20)
        f.pack(fill="both", expand=True)
        ttk.Label(f, text="服务地址").pack(anchor="w")
        self.server = ttk.Entry(f)
        self.server.insert(0, "http://127.0.0.1:18610")
        self.server.pack(fill="x", pady=(4, 12))
        ttk.Label(f, text="API Key").pack(anchor="w")
        self.key = ttk.Entry(f, show="•")
        self.key.pack(fill="x", pady=(4, 12))
        ttk.Label(f, text="账号标签").pack(anchor="w")
        self.label = ttk.Entry(f)
        self.label.insert(0, "muse2834")
        self.label.pack(fill="x", pady=(4, 16))
        self.btn = ttk.Button(f, text="登录并同步", style="Accent.TButton",
                              command=self.on_click)
        self.btn.pack(fill="x")
        self.status = ttk.Label(f, text="", style="Muted.TLabel", wraplength=400)
        self.status.pack(anchor="w", pady=(12, 0))
        self._load_config()

    def _load_config(self):
        if al.CONFIG.exists():
            try:
                cfg = json.loads(al.CONFIG.read_text(encoding="utf-8"))
                if cfg.get("server"):
                    self.server.delete(0, "end")
                    self.server.insert(0, cfg["server"])
                if cfg.get("api_key"):
                    self.key.insert(0, cfg["api_key"])
            except Exception:
                pass

    def _save_config(self) -> bool:
        server, key = self.server.get().strip(), self.key.get().strip()
        if not server or not key:
            self.status.configure(text="服务地址和 API Key 都要填。")
            return False
        al.CONFIG.write_text(json.dumps(
            {"server": server, "api_key": key}, ensure_ascii=False, indent=2),
            encoding="utf-8")
        return True

    def on_click(self):
        if self.pending is None:
            self._start_login()
        else:
            self.btn.configure(state="disabled", text="同步中…")
            threading.Thread(target=self._sync_worker, daemon=True).start()

    def _start_login(self):
        if not self._save_config():
            return
        try:
            label = al.safe_label(self.label.get())
            proc, port = al.launch(label)
        except SystemExit as e:
            self.status.configure(text=f"启动失败：{e}")
            return
        self.pending = (label, proc, port)
        self.btn.configure(text="登录完成，同步")
        self.status.configure(
            text="已打开隔离容器，请在窗口里登录 muse.ai，"
                 "看到聊天界面后回来点「登录完成，同步」（不要退出登录）。")

    def _sync_worker(self):
        label, proc, port = self.pending
        try:
            cookies, expires = al.extract_cookies(port)
            al.sync_to_server(label, cookies, expires)
            msg = f"✓ {label} 已同步到服务器账号池，登录态保存在本地容器。"
        except SystemExit as e:
            msg = f"✗ 同步失败：{e}"
        except Exception as e:
            msg = f"✗ 同步异常：{e}"
        finally:
            al.stop(proc)
            self.pending = None
        self.after(0, lambda: (self.status.configure(text=msg),
                               self.btn.configure(state="normal",
                                                  text="登录并同步")))


if __name__ == "__main__":
    App().mainloop()
