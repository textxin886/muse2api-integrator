"""协议内核：Muse 原生协议直连（真会话），供控制台 PROTOCOL_CHAT 使用。

协议事实参考叠号 multi-agent-account-manager（Apache-2.0），独立重写，
实现见 muse_protocol.py。2026-12-29 真实账号验收通过（本地）：
auth 0.8s / lease 4.1s / Noise 握手 / 首句约 4s / 续聊约 2.5s 且上下文正确。
每账号一条长连接 + 一个旁聊 session，串行发送；断线自动重连重建 session。
账号 cookie/代理从 data/accounts.json（或 data/data/accounts.json）按 id 读，
不打印、不落盘。
"""
from __future__ import annotations

import asyncio
import json
import time
import urllib.parse
import urllib.request
from pathlib import Path

from api import muse_protocol as mp

ROOT = Path(__file__).resolve().parents[2]
SESSION_TITLE = "整合包控制台旁聊"


def _load_raw_account(account_id: str) -> dict | None:
    for cand in (ROOT / "data" / "accounts.json",
                 ROOT / "data" / "data" / "accounts.json"):
        try:
            d = json.loads(cand.read_text(encoding="utf-8"))
        except Exception:
            continue
        accts = d.get("accounts", d) if isinstance(d, dict) else d
        for a in accts or []:
            if a.get("id") == account_id:
                return a
    return None


def _cookie_header(raw: dict) -> str:
    cookies = raw.get("cookies") or {}
    return "; ".join(f"{k}={v}" for k, v in cookies.items())


def _proxy_url(raw: dict) -> str:
    p = raw.get("proxy")
    if not p:
        return ""
    if isinstance(p, str):
        return p
    server = p.get("server") or ""
    if not server:
        return ""
    scheme, _, host = server.partition("://")
    user, pw = p.get("username") or "", p.get("password") or ""
    if user:
        return (f"{scheme}://{urllib.parse.quote(user, safe='')}:"
                f"{urllib.parse.quote(pw, safe='')}@{host}")
    return server


def _opener(proxy_url: str):
    if not proxy_url:
        return None
    if proxy_url.startswith(("socks5://", "socks5h://")):
        return _SocksOpener(proxy_url)
    return urllib.request.build_opener(
        urllib.request.ProxyHandler({"http": proxy_url, "https": proxy_url}))


class _SocksOpener:
    """最小 SOCKS5 HTTPS opener（复用 proxy_test 的握手思路，同步实现）。"""

    def __init__(self, proxy_url: str):
        self.proxy_url = proxy_url

    def open(self, req, timeout=15):
        import socket
        import ssl
        u = urllib.parse.urlparse(req.full_url)
        host, port = u.hostname, u.port or 443
        p = urllib.parse.urlparse(self.proxy_url)
        sock = socket.create_connection((p.hostname, p.port or 1080),
                                        timeout=timeout)
        user = urllib.parse.unquote(p.username or "")
        pw = urllib.parse.unquote(p.password or "")
        methods = b"\x00\x02" if user else b"\x00"
        sock.sendall(b"\x05" + bytes([len(methods)]) + methods)
        ver, method = sock.recv(2)
        if method == 2:
            ub, pb = user.encode(), pw.encode()
            sock.sendall(b"\x01" + bytes([len(ub)]) + ub
                         + bytes([len(pb)]) + pb)
            sock.recv(2)
        hb = host.encode()
        sock.sendall(b"\x05\x01\x00\x03" + bytes([len(hb)]) + hb
                     + port.to_bytes(2, "big"))
        head = sock.recv(4)
        atyp = head[3]
        if atyp == 1:
            sock.recv(4)
        elif atyp == 3:
            sock.recv(sock.recv(1)[0])
        elif atyp == 4:
            sock.recv(16)
        sock.recv(2)
        ctx = ssl.create_default_context()
        tls = ctx.wrap_socket(sock, server_hostname=host)
        path = u.path + (("?" + u.query) if u.query else "")
        body = req.data or b""
        lines = [f"{req.get_method()} {path} HTTP/1.1",
                 f"Host: {host}", "Connection: close",
                 f"Content-Length: {len(body)}"]
        for k, v in req.header_items():
            lines.append(f"{k}: {v}")
        tls.sendall(("\r\n".join(lines) + "\r\n\r\n").encode() + body)
        raw = b""
        while True:
            chunk = tls.recv(65536)
            if not chunk:
                break
            raw += chunk
        tls.close()
        head_b, _, payload = raw.partition(b"\r\n\r\n")
        status = int(head_b.split(b" ")[1])
        if b"transfer-encoding: chunked" in head_b.lower():
            out, rest = b"", payload
            while True:
                line, _, rest = rest.partition(b"\r\n")
                n = int(line.strip() or b"0", 16)
                if n == 0:
                    break
                out += rest[:n]
                rest = rest[n + 2:]
            payload = out

        class Resp:
            def __init__(self):
                self.status = status

            def read(self):
                return payload

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        if status >= 400:
            raise urllib.error.HTTPError(req.full_url, status, "", {},
                                         _BytesIO(payload))
        return Resp()


class _BytesIO:
    def __init__(self, data):
        self._d = data

    def read(self):
        return self._d


class _Conn:
    def __init__(self, ws, noise):
        self.ws, self.noise = ws, noise
        self.asm = mp.ChunkAssembler()
        self.next_stream = 2
        self.events: asyncio.Queue = asyncio.Queue()
        self.responses: dict[int, list] = {}
        self.session_id: str | None = None
        self.lock = asyncio.Lock()
        self.reader_task = None

    async def send_req(self, stream_id, verb, path, body=b""):
        req = mp.build_service_request(stream_id, mp.SERVICE_DAEMON,
                                       verb, path, body)
        for chunk in mp.chunk_service_request(req):
            await self.ws.send(self.noise.encrypt(chunk))

    async def reader(self):
        async for msg in self.ws:
            if isinstance(msg, str):
                continue
            whole = self.asm.feed_plain_frame(self.noise.decrypt(msg))
            if whole is None:
                continue
            ev = mp.parse_service_response(whole)
            if ev is None:
                continue
            if ev.stream_id == 1:
                await self.events.put(ev)
            else:
                self.responses.setdefault(ev.stream_id, []).append(ev)

    async def unary(self, verb, path, body=b"", timeout=20):
        sid = self.next_stream
        self.next_stream += 1
        await self.send_req(sid, verb, path, body)
        t0, chunks = time.time(), []
        while time.time() - t0 < timeout:
            for ev in self.responses.pop(sid, []):
                if ev.kind == "reset":
                    raise RuntimeError(f"reset {ev.code} {ev.reason[:120]}")
                chunks.append(ev.body)
                if ev.end_body:
                    return ev.status, b"".join(chunks)
            await asyncio.sleep(0.1)
        raise TimeoutError(f"unary {path} timeout")

    async def ensure_session(self):
        if self.session_id:
            return self.session_id
        body = json.dumps({"method": "/api/session/start",
                           "params": {"origin": "fresh",
                                      "lifecycle": "persistent"}}).encode()
        st, raw = await self.unary("POST", "/session/start", body)
        val = json.loads(raw)

        def find(o):
            if isinstance(o, dict):
                if isinstance(o.get("session_id"), str) and o["session_id"]:
                    return o["session_id"]
                for v in o.values():
                    if (r := find(v)):
                        return r
            if isinstance(o, list):
                for v in o:
                    if (r := find(v)):
                        return r
            return None

        sid = find(val)
        if not sid:
            raise RuntimeError("session/start 未返回 session_id")
        self.session_id = sid
        try:
            await self.unary("POST", "/session/rename",
                             json.dumps({"session_id": sid,
                                         "title": SESSION_TITLE}).encode(),
                             timeout=8)
        except Exception:
            pass
        await self.send_req(1, "POST", "/chat/subscribe",
                            mp.subscribe_body(sid))
        await asyncio.sleep(1.2)
        while not self.events.empty():
            self.events.get_nowait()
        return sid

    async def ask(self, prompt: str, timeout=300) -> str:
        sid = await self.ensure_session()
        stream = self.next_stream
        self.next_stream += 1
        body, _ = mp.chat_stream_body(prompt, session_id=sid)
        await self.send_req(stream, "POST", "/chat/stream", body)
        text, lb, t0 = [], mp.LineBuffer(), time.time()
        while time.time() - t0 < timeout:
            try:
                ev = await asyncio.wait_for(self.events.get(), timeout=15)
            except asyncio.TimeoutError:
                continue
            if ev.kind == "reset":
                continue
            for line in lb.feed(ev.body, ev.end_body):
                ce = mp.parse_event_line(line)
                if ce is None:
                    continue
                if ce.name == "delta.text_append":
                    text.append(ce.text_delta)
                elif ce.done and ce.text_delta:
                    text = [ce.text_delta]
                if ce.done:
                    await asyncio.sleep(1.5)  # settle，防串话
                    while not self.events.empty():
                        self.events.get_nowait()
                    return "".join(text).strip()
        raise TimeoutError("协议对话超时")


_CONNS: dict[str, _Conn] = {}


async def _connect(raw: dict) -> _Conn:
    import websockets
    cookie = _cookie_header(raw)
    proxy = _proxy_url(raw)
    opener = _opener(proxy)
    creds = await asyncio.to_thread(
        mp.fetch_gateway_creds, cookie, opener, 14, time.sleep)
    ws = None
    last = None
    for attempt in range(3):
        url = creds.ws_url()
        if attempt > 0:  # 与叠号一致：重试走默认网关
            q = urllib.parse.urlparse(url).query
            url = mp.DEFAULT_NOISE_WS + "?" + q
        try:
            kw = {"max_size": 2 ** 24, "ping_interval": None}
            if proxy:
                kw["proxy"] = proxy
            ws = await asyncio.wait_for(websockets.connect(url, **kw),
                                        timeout=20)
            break
        except Exception as e:  # noqa: BLE001
            last = e
            await asyncio.sleep(1)
    if ws is None:
        raise RuntimeError(f"协议 WS 连接失败: {last}")
    noise = mp.NoiseTransport()
    await ws.send(noise.handshake_msg1())
    msg2 = await asyncio.wait_for(ws.recv(), timeout=30)
    await ws.send(noise.handshake_finish(msg2))
    conn = _Conn(ws, noise)
    conn.reader_task = asyncio.create_task(conn.reader())
    return conn


async def protocol_chat(account: dict | None, messages: list[dict]) -> str:
    """console.PROTOCOL_CHAT 实现：按账号真会话发送末条 user 消息。

    历史由真会话上下文承载，不拼 prompt；system 消息首轮并入正文。
    """
    if not account or not account.get("id"):
        raise RuntimeError("协议通道需要指定账号")
    raw = _load_raw_account(account["id"])
    if raw is None:
        raise RuntimeError("账号池里找不到该账号的登录态")
    user_texts = [m.get("content") or "" for m in messages
                  if m.get("role") == "user"]
    if not user_texts or not user_texts[-1].strip():
        raise RuntimeError("消息为空")
    prompt = user_texts[-1]
    system = "\n".join(m.get("content") or "" for m in messages
                       if m.get("role") == "system").strip()
    conn = _CONNS.get(account["id"])
    if conn is None or conn.ws.state.name != "OPEN":
        conn = await _connect(raw)
        _CONNS[account["id"]] = conn
        if system:
            prompt = system + "\n\n" + prompt
    async with conn.lock:
        try:
            return await conn.ask(prompt)
        except Exception:
            _CONNS.pop(account["id"], None)
            raise
