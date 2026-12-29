#!/usr/bin/env python3
"""本地账号登录器：把浏览器容器做进应用，在里面登录 muse.ai，然后保存同步。

原理（与叠号一致）：每个账号一个独立的浏览器 profile 目录
（data/profiles/<label>/），用系统 Edge/Chrome 以 --user-data-dir 指向它
打开 muse.ai，用户在容器里正常登录（邮箱验证码/Google 都是官网页面处理），
登录态保存在该目录里，永不退出、互不串号。同步时通过 CDP 读取该
profile 的 muse.ai cookie，POST 到服务器 muse2api 账号池。

零第三方依赖：仅 Python 标准库。CDP WebSocket 客户端为手写最小实现。
Windows 本地运行为主，也兼容 macOS/Linux 探测路径（便于开发自测）。
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import socket
import struct
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

# exe 打包（PyInstaller frozen）时 __file__ 在临时解压目录，
# 配置与 profile 必须落在 exe 所在目录，才能持久保存。
BASE = (Path(sys.executable).resolve().parent if getattr(sys, "frozen", False)
        else Path(__file__).resolve().parent)
PROFILES = BASE / "data" / "profiles"
CONFIG = BASE / "config.json"
SITE = "https://muse.ai"
ESSENTIAL = "hatch_sess"  # 上游 ESSENTIAL_COOKIES，缺它账号无法生成


# ---------------------------------------------------------------- 浏览器探测
def find_browser() -> str:
    env = os.environ.get("BROWSER_PATH")
    if env and Path(env).exists():
        return env
    candidates = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        os.path.expandvars(r"%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"),
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/usr/bin/microsoft-edge", "/usr/bin/google-chrome",
        "/usr/bin/chromium", "/usr/bin/chromium-browser",
    ]
    for c in candidates:
        if Path(c).exists():
            return c
    for name in ("msedge", "chrome", "google-chrome", "chromium"):
        p = shutil.which(name)
        if p:
            return p
    sys.exit("未找到 Edge/Chrome，请安装或用环境变量 BROWSER_PATH 指定路径。")


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def safe_label(label: str) -> str:
    label = re.sub(r"[^A-Za-z0-9._-]", "_", label.strip())
    if not label or label in (".", ".."):
        sys.exit("label 不合法，只能用字母数字 . _ -")
    return label


def launch(label: str, headless: bool = False, url: str = SITE):
    """以该账号隔离目录启动浏览器容器，返回 (proc, cdp_port)。"""
    profile = PROFILES / label
    profile.mkdir(parents=True, exist_ok=True)
    port = free_port()
    args = [
        find_browser(),
        f"--user-data-dir={profile}",
        f"--remote-debugging-port={port}",
        "--remote-allow-origins=*",
        "--no-first-run", "--no-default-browser-check",
    ]
    if headless:
        args += ["--headless=new", "--disable-gpu"]
    args.append(url)
    proc = subprocess.Popen(args, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL)
    return proc, port


def wait_cdp(port: int, timeout: float = 20) -> dict:
    """等 CDP 就绪，返回页面 target。"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(
                    f"http://127.0.0.1:{port}/json/list", timeout=2) as r:
                targets = json.loads(r.read())
            pages = [t for t in targets if t.get("type") == "page"
                     and t.get("webSocketDebuggerUrl")]
            if pages:
                # 优先 muse.ai 页面，否则第一个页面
                for t in pages:
                    if "muse.ai" in t.get("url", ""):
                        return t
                return pages[0]
        except Exception:
            time.sleep(0.4)
    raise SystemExit("浏览器 CDP 未就绪，启动失败。")


# ------------------------------------------------- 最小 WebSocket 客户端
class WS:
    """RFC6455 客户端最小实现：握手、文本帧收发、分片重组、ping/pong。"""

    def __init__(self, url: str):
        m = re.match(r"ws://([^:/]+):(\d+)(/.*)", url)
        if not m:
            raise SystemExit(f"不支持的 WebSocket 地址：{url}")
        host, port, path = m.group(1), int(m.group(2)), m.group(3)
        self.sock = socket.create_connection((host, port), timeout=15)
        key = base64.b64encode(os.urandom(16)).decode()
        req = (f"GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\n"
               "Upgrade: websocket\r\nConnection: Upgrade\r\n"
               f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n")
        self.sock.sendall(req.encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise SystemExit("WebSocket 握手失败（连接关闭）")
            buf += chunk
        head, _, rest = buf.partition(b"\r\n\r\n")
        if b" 101" not in head.split(b"\r\n")[0]:
            raise SystemExit(f"WebSocket 握手失败：{head.splitlines()[0]!r}")
        expect = base64.b64encode(hashlib.sha1(
            (key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest())
        if expect not in head:
            raise SystemExit("WebSocket 握手校验失败")
        self.buf = rest

    def _recv_exact(self, n: int) -> bytes:
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise SystemExit("WebSocket 连接中断")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def send_text(self, text: str) -> None:
        data = text.encode()
        mask = os.urandom(4)
        head = bytearray([0x81])
        n = len(data)
        if n < 126:
            head.append(0x80 | n)
        elif n < 65536:
            head.append(0x80 | 126)
            head += struct.pack(">H", n)
        else:
            head.append(0x80 | 127)
            head += struct.pack(">Q", n)
        head += mask
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        self.sock.sendall(bytes(head) + masked)

    def _send_pong(self, payload: bytes) -> None:
        mask = os.urandom(4)
        head = bytes([0x8A, 0x80 | len(payload)]) + mask
        self.sock.sendall(head + bytes(
            b ^ mask[i % 4] for i, b in enumerate(payload)))

    def recv_text(self) -> str:
        parts: list[bytes] = []
        while True:
            b0, b1 = self._recv_exact(2)
            fin, opcode = b0 & 0x80, b0 & 0x0F
            masked, n = b1 & 0x80, b1 & 0x7F
            if n == 126:
                n = struct.unpack(">H", self._recv_exact(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", self._recv_exact(8))[0]
            mask = self._recv_exact(4) if masked else None
            payload = self._recv_exact(n) if n else b""
            if mask:
                payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
            if opcode == 0x9:      # ping
                self._send_pong(payload)
                continue
            if opcode == 0x8:
                raise SystemExit("WebSocket 被对端关闭")
            if opcode in (0x1, 0x2, 0x0):
                parts.append(payload)
                if fin:
                    return b"".join(parts).decode("utf-8", "replace")

    def call(self, method: str, params: dict | None = None,
             msg_id: int = 1) -> dict:
        self.send_text(json.dumps(
            {"id": msg_id, "method": method, "params": params or {}}))
        while True:
            msg = json.loads(self.recv_text())
            if msg.get("id") == msg_id:
                if "error" in msg:
                    raise SystemExit(f"CDP {method} 失败：{msg['error']}")
                return msg.get("result", {})

    def close(self) -> None:
        try:
            self.sock.close()
        except OSError:
            pass


# ---------------------------------------------------------------- cookie
def extract_cookies(port: int) -> tuple[dict, dict]:
    """通过 CDP 取 muse.ai cookie，返回 (cookies, expires)。"""
    target = wait_cdp(port)
    ws = WS(target["webSocketDebuggerUrl"])
    try:
        try:
            result = ws.call("Network.getCookies",
                             {"urls": [SITE + "/", "https://www.muse.ai/"]})
            raw = result.get("cookies", [])
        except SystemExit:
            result = ws.call("Storage.getCookies", {}, msg_id=2)
            raw = result.get("cookies", [])
    finally:
        ws.close()
    cookies, expires = {}, {}
    for c in raw:
        name, domain = c.get("name", ""), c.get("domain", "")
        if "muse.ai" not in domain and not name.startswith("hatch"):
            continue
        cookies[name] = c.get("value", "")
        exp = c.get("expires", -1)
        if isinstance(exp, (int, float)) and exp > 0:
            expires[name] = int(exp)
    if ESSENTIAL not in cookies:
        raise SystemExit(
            f"未读到核心 cookie {ESSENTIAL}：该容器可能还没登录 muse.ai，"
            "或登录已失效。请用 add 重新登录后再同步。")
    return cookies, expires


def load_config() -> dict:
    if not CONFIG.exists():
        sys.exit("缺少 config.json，请复制 config.example.json 改名为 "
                 "config.json 并填服务器地址和管理密钥。")
    cfg = json.loads(CONFIG.read_text(encoding="utf-8"))
    if not cfg.get("server") or not cfg.get("api_key"):
        sys.exit("config.json 需包含 server 和 api_key。")
    return cfg


def sync_to_server(label: str, cookies: dict, expires: dict) -> None:
    cfg = load_config()
    body = json.dumps({"label": label, "cookies": cookies,
                       "expires": expires}).encode()
    req = urllib.request.Request(
        cfg["server"].rstrip("/") + "/admin/accounts", data=body,
        headers={"Authorization": f"Bearer {cfg['api_key']}",
                 "Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            resp = json.loads(r.read())
    except urllib.error.HTTPError as e:
        raise SystemExit(f"同步失败 HTTP {e.code}：{e.read().decode('utf-8', 'replace')[:300]}")
    except Exception as e:
        raise SystemExit(f"同步失败：{e}")
    if resp.get("essential_missing"):
        print(f"警告：服务器提示缺少核心 cookie {resp['essential_missing']}")
    meta = {"label": label, "synced_at": int(time.time()),
            "cookie_names": sorted(cookies)}  # 只记名字，绝不存值
    (PROFILES / label / "account-login-meta.json").write_text(
        json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"已同步账号 {label}：{len(cookies)} 条 cookie 进服务器账号池。")


def stop(proc: subprocess.Popen) -> None:
    try:
        proc.terminate()
        proc.wait(timeout=8)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


# ---------------------------------------------------------------- 子命令
def cmd_add(label: str) -> None:
    label = safe_label(label)
    proc, port = launch(label)
    print(f"已打开账号 {label} 的隔离容器，请在窗口里登录 muse.ai。")
    print("登录到能看到聊天界面后，回到终端按回车同步（不要退出登录）。")
    try:
        input()
        cookies, expires = extract_cookies(port)
        sync_to_server(label, cookies, expires)
    finally:
        stop(proc)
    print("容器已关闭，登录态保存在本地 profile，下次 sync 免登录。")


def cmd_sync(label: str) -> None:
    label = safe_label(label)
    if not (PROFILES / label).exists():
        sys.exit(f"本地没有账号 {label}，先用 add 登录。")
    proc, port = launch(label, headless=True, url="about:blank")
    try:
        cookies, expires = extract_cookies(port)
        sync_to_server(label, cookies, expires)
    finally:
        stop(proc)


def cmd_open(label: str) -> None:
    label = safe_label(label)
    launch(label)  # 不等待，用户自己关窗口
    print(f"已打开账号 {label} 的容器，关窗口即退出，登录态保留。")


def cmd_list() -> None:
    if not PROFILES.exists() or not any(PROFILES.iterdir()):
        print("本地暂无账号，用 add <label> 添加。")
        return
    for d in sorted(PROFILES.iterdir()):
        if not d.is_dir():
            continue
        meta_file = d / "account-login-meta.json"
        info = ""
        if meta_file.exists():
            try:
                meta = json.loads(meta_file.read_text(encoding="utf-8"))
                info = time.strftime("上次同步 %Y-%m-%d %H:%M",
                                     time.localtime(meta.get("synced_at", 0)))
            except Exception:
                pass
        print(f"{d.name}\t{info or '未同步'}")


def main() -> None:
    p = argparse.ArgumentParser(description="本地账号登录器（隔离容器登录 muse.ai 并同步）")
    sub = p.add_subparsers(dest="cmd", required=True)
    for name, help_ in [("add", "开容器登录并同步"),
                        ("sync", "无头从已有 profile 同步"),
                        ("open", "打开该号容器看状态")]:
        sp = sub.add_parser(name, help=help_)
        sp.add_argument("label")
    sub.add_parser("list", help="列本地账号")
    a = p.parse_args()
    {"add": cmd_add, "sync": cmd_sync, "open": cmd_open}.get(
        a.cmd, lambda _=None: cmd_list())(getattr(a, "label", None))


if __name__ == "__main__":
    main()
