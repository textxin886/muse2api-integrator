"""协议内核：Muse 原生协议直连（真会话），供控制台 PROTOCOL_CHAT 使用。

实现见 muse_protocol.py。2026-12-29 真实账号验收通过（本地）：
auth 0.8s / lease 4.1s / Noise 握手 / 首句约 4s / 续聊约 2.5s 且上下文正确。
每账号一条长连接 + 一个旁聊 session，串行发送；断线自动重连重建 session。
账号 cookie/代理从 data/accounts.json（或 data/data/accounts.json）按 id 读，
不打印、不落盘。
"""
from __future__ import annotations

import asyncio
import base64
import ipaddress
import json
import time
import uuid
import urllib.parse
import urllib.request
from pathlib import Path

from api import muse_protocol as mp

ROOT = Path(__file__).resolve().parents[2]
SESSION_TITLE = "整合包控制台旁聊"
SESSIONS_FILE = ROOT / "data" / "sessions.json"


def _load_sessions() -> dict:
    try:
        d = json.loads(SESSIONS_FILE.read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def _save_session(key: str, session_id: str | None) -> None:
    """session 映射落盘（600）：刷新/重启后恢复同一旁聊，真上下文不断。"""
    import os
    d = _load_sessions()
    if session_id:
        d[key] = session_id
    else:
        d.pop(key, None)
    try:
        SESSIONS_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = SESSIONS_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(d, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, SESSIONS_FILE)
        os.chmod(SESSIONS_FILE, 0o600)
    except OSError:
        pass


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
    def __init__(self, ws, noise, cookie_header="", proxy_url=""):
        self.ws, self.noise = ws, noise
        self.cookie_header, self.proxy_url = cookie_header, proxy_url
        self.asm = mp.ChunkAssembler()
        self.next_stream = 2
        self.events: asyncio.Queue = asyncio.Queue()
        self.responses: dict[int, list] = {}
        self.session_id: str | None = None
        self.account_id = ""
        self.scope = "default"
        self.subscribed = False
        self.session_restored = False
        self.lock = asyncio.Lock()
        self.reader_task = None
        self.dead = False
        self.dead_reason = ""

    def is_open(self) -> bool:
        return not self.dead and getattr(self.ws.state, 'name', '') == 'OPEN'

    async def send_req(self, stream_id, verb, path, body=b""):
        req = mp.build_service_request(stream_id, mp.SERVICE_DAEMON,
                                       verb, path, body)
        for chunk in mp.chunk_service_request(req):
            await self.ws.send(self.noise.encrypt(chunk))

    async def reader(self):
        try:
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
        except Exception as e:  # noqa: BLE001 断线原因留给等待方判定重连
            self.dead_reason = str(e) or type(e).__name__
        finally:
            self.dead = True
            await self.events.put(None)  # 唤醒等待方，别静默挂到超时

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
        if self.session_id and self.subscribed:
            return self.session_id
        if self.session_id:  # 落盘恢复的 session：重新订阅同一旁聊
            await self.send_req(1, "POST", "/chat/subscribe",
                                mp.subscribe_body(self.session_id))
            await asyncio.sleep(1.2)
            while not self.events.empty():
                self.events.get_nowait()
            self.subscribed = True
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
        self.session_restored = False
        if self.account_id:
            _save_session(f"{self.account_id}:{self.scope}", sid)
        try:
            await self.unary("POST", "/session/rename",
                             json.dumps({"session_id": sid,
                                         "title": SESSION_TITLE}).encode(),
                             timeout=8)
        except Exception:
            pass
        await self.send_req(1, "POST", "/chat/subscribe",
                            mp.subscribe_body(sid))
        self.subscribed = True
        await asyncio.sleep(1.2)
        while not self.events.empty():
            self.events.get_nowait()
        return sid

    async def ask(self, prompt: str, timeout=300, items=None) -> str:
        sid = await self.ensure_session()
        stream = self.next_stream
        self.next_stream += 1
        body, _ = mp.chat_stream_body(prompt, session_id=sid,
                                      items=items or [])
        await self.send_req(stream, "POST", "/chat/stream", body)
        text, lb, t0 = [], mp.LineBuffer(), time.time()
        while time.time() - t0 < timeout:
            try:
                ev = await asyncio.wait_for(self.events.get(), timeout=15)
            except asyncio.TimeoutError:
                if self.dead:
                    raise ConnectionError(
                        f"协议连接已断开: {self.dead_reason or 'closed'}")
                continue
            if ev is None:
                raise ConnectionError(
                    f"协议连接已断开: {self.dead_reason or 'closed'}")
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


def _drop_conn(conn: _Conn) -> None:
    for k, v in list(_CONNS.items()):
        if v is conn:
            _CONNS.pop(k, None)


def reset_session(account_id: str, scope: str = "private") -> None:
    """开新对话：清落盘 session + 内存连接的 session，下条消息建新旁聊。"""
    _save_session(f"{account_id}:{scope}", None)
    conn = _CONNS.get(f"{account_id}:{scope}")
    if conn is not None:
        conn.session_id = None
        conn.subscribed = False
        conn.session_restored = False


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
        if attempt > 0:  # 按协议约定：重试走默认网关
            q = urllib.parse.urlparse(url).query
            url = mp.DEFAULT_NOISE_WS + "?" + q
        try:
            kw = {"max_size": 2 ** 24, "ping_interval": 20,
                  "ping_timeout": 60, "close_timeout": 10}  # 长等待保活，防代理/服务端空闲断连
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
    conn = _Conn(ws, noise, cookie, proxy)
    conn.reader_task = asyncio.create_task(conn.reader())
    return conn


async def protocol_chat(account: dict | None, messages: list[dict],
                        scope: str = "private",
                        attachments: list | None = None) -> str:
    """按账号+scope 真会话发送末条 user 消息。

    session 落盘恢复（刷新/重启接着聊）；session 失效新建时把历史
    记录回放进首条 prompt 兜底上下文。attachments 为 data URL/http
    图片列表，作为附件随消息发送。scope 隔离私聊/各群/画布会话。
    """
    if not account or not account.get("id"):
        raise RuntimeError("协议通道需要指定账号")
    user_texts = [m.get("content") or "" for m in messages
                  if m.get("role") == "user"]
    if not user_texts or not user_texts[-1].strip():
        raise RuntimeError("消息为空")
    prompt = user_texts[-1]
    system = "\n".join(m.get("content") or "" for m in messages
                       if m.get("role") == "system").strip()
    conn, created = await _get_conn(account["id"], scope)
    fresh = conn.session_id is None  # 将新建 session：需回放历史
    if fresh:
        prior = [m for m in messages[:-1]
                 if m.get("role") in ("user", "assistant")
                 and (m.get("content") or "").strip()][-20:]
        if prior:
            lines = ["[此前对话记录，请延续上下文]"]
            for m in prior:
                who = "我" if m["role"] == "user" else "你"
                lines.append(f"{who}：{str(m['content'])[:1500]}")
            lines.append("[记录结束，以下是新消息]")
            prompt = "\n".join(lines) + "\n\n" + prompt
        if system:
            prompt = system + "\n\n" + prompt
    async with conn.lock:
        try:
            items = []
            if attachments:
                await conn.ensure_session()
                items, _ = await _build_attachment_items(
                    conn, list(attachments)[:8])
                prompt = mp.append_uploaded_manifest(prompt, items)
            return await conn.ask(prompt, items=items)
        except Exception:
            _drop_conn(conn)
            raise


async def _reconnect(conn: _Conn, account_id: str) -> None:
    """断线重连：换新 WS/Noise，保留 session 重新订阅（生成在服务端继续）。"""
    raw = _load_raw_account(account_id)
    if raw is None:
        raise RuntimeError("账号池里找不到该账号的登录态")
    new = await _connect(raw)
    old_task = conn.reader_task
    conn.ws, conn.noise, conn.asm = new.ws, new.noise, new.asm
    conn.events, conn.responses = new.events, new.responses
    conn.reader_task, conn.dead, conn.dead_reason = new.reader_task, False, ""
    if old_task and not old_task.done():
        old_task.cancel()
    conn.subscribed = False
    if conn.session_id:
        await conn.send_req(1, "POST", "/chat/subscribe",
                            mp.subscribe_body(conn.session_id))
        conn.subscribed = True
        await asyncio.sleep(0.8)


async def _get_conn(account_id: str,
                    scope: str = "default") -> tuple[_Conn, bool]:
    """每账号+scope 一条长连接复用；session 从落盘恢复。"""
    key = f"{account_id}:{scope}"
    conn = _CONNS.get(key)
    if conn is not None and conn.ws.state.name == "OPEN":
        return conn, False
    raw = _load_raw_account(account_id)
    if raw is None:
        raise RuntimeError("账号池里找不到该账号的登录态")
    conn = await _connect(raw)
    conn.account_id, conn.scope = account_id, scope
    saved = _load_sessions().get(key)
    if saved:
        conn.session_id = saved
        conn.session_restored = True
    _CONNS[key] = conn
    return conn, True


# ---------- 媒体（生图/生视频）协议通道 ----------
# 无专用端点：/chat/stream 发 prompt（+参考图附件），agent 工具在 VM 内
# 生成，成品经 subscribe 事件 / /chat/history 回流（结构化媒体块、markdown、
# 方括号标签、daemon 路径、media_grant 直链），daemon 路径再经 /fs/raw
# 拉字节转 data URL 交付。复用每账号长连接/session/代理与串行锁，
# 因此媒体生成期间同账号对话会排队。
_MEDIA_DEFAULT_TIMEOUT = {"image": 240, "video": 600}
_MEDIA_DEFAULT_MAX_BYTES = {"image": 15 * 1024 * 1024,
                            "video": 100 * 1024 * 1024}
_REF_DOWNLOAD_MAX = 32 * 1024 * 1024
_FIRST_PARTY_SUFFIXES = (".muse.ai", ".meta.ai", ".metaaivm.com")


def _is_first_party(url: str) -> bool:
    host = (urllib.parse.urlparse(url).hostname or "").lower()
    return host in ("muse.ai", "meta.ai", "metaaivm.com") \
        or host.endswith(_FIRST_PARTY_SUFFIXES)


def _download_bytes(url: str, cookie_header: str, proxy_url: str,
                    max_bytes: int) -> tuple[bytes, str, str]:
    """同步下载 http(s) 媒体/参考图（走账号代理）。

    media_grant 直链自带授权不带 cookie；仅第一方域带 cookie；
    拒绝 localhost/私网字面 IP。返回 (bytes, mime, filename)。
    """
    p = urllib.parse.urlparse(url)
    if p.scheme not in ("http", "https") or not p.hostname:
        raise ValueError(f"不支持的参考图地址: {url[:80]}")
    host = p.hostname.lower()
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local:
            raise ValueError("参考图地址指向内网，已拒绝")
    except ValueError as e:
        if "内网" in str(e):
            raise
    if host in ("localhost",) or host.endswith(".local"):
        raise ValueError("参考图地址指向内网，已拒绝")
    headers = {"User-Agent": "Mozilla/5.0", "Accept": "*/*"}
    if cookie_header and "media_grant=" not in url and _is_first_party(url):
        headers["Cookie"] = cookie_header
        headers["Origin"] = mp.MUSE_ORIGIN
        headers["Referer"] = mp.MUSE_ORIGIN + "/"
    req = urllib.request.Request(url, headers=headers)
    opener = _opener(proxy_url)
    open_fn = opener.open if opener is not None else urllib.request.urlopen
    with open_fn(req, timeout=60) as r:
        raw = r.read(max_bytes + 1) if hasattr(r, "read") else b""
        ctype = ""
        hdrs = getattr(r, "headers", None)
        if hdrs is not None:
            try:
                ctype = hdrs.get("Content-Type") or ""
            except Exception:
                ctype = ""
    if len(raw) > max_bytes:
        raise ValueError(f"参考图超过 {max_bytes // (1024 * 1024)}MB 上限")
    if not raw:
        raise ValueError("参考图下载为空")
    mime = ctype.split(";", 1)[0].strip().lower() \
        or mp.detect_mime_from_magic(raw) \
        or mp.infer_mime_from_ext(p.path) or "application/octet-stream"
    filename = urllib.parse.unquote(p.path.rsplit("/", 1)[-1]) or "ref"
    return raw, mime, filename


async def _resolve_ref(conn: _Conn, ref) -> tuple[str, bytes, str]:
    """参考图引用 → (mime, bytes, filename)。支持 data URL / http(s) /
    {url} / {data_base64|b64_json, mime_type, filename} / 裸 base64。"""
    if isinstance(ref, dict):
        if ref.get("url"):
            return await _resolve_ref(conn, str(ref["url"]))
        b64 = ref.get("data_base64") or ref.get("b64_json") or ""
        if b64:
            data = base64.b64decode(b64)
            mime = ref.get("mime_type") or mp.detect_mime_from_magic(data) \
                or "image/png"
            return mime, data, ref.get("filename") or ref.get("name") or "ref.png"
        raise ValueError("参考图 dict 缺少 url/data_base64")
    s = str(ref or "").strip()
    if not s:
        raise ValueError("参考图为空")
    parsed = mp.parse_data_url(s)
    if parsed:
        mime, data = parsed
        ext = {"image/png": "png", "image/jpeg": "jpg",
               "image/webp": "webp", "image/gif": "gif",
               "video/mp4": "mp4"}.get(mime, "bin")
        return mime, data, f"ref.{ext}"
    # 本地转存媒体 /media/xxx（结果节点下游参考就是这个形态）：
    # 直接读 data/media 文件转附件，不走网络。防目录穿越只取文件名。
    media_name = ""
    if s.startswith("/media/"):
        media_name = s[len("/media/"):]
    elif s.startswith("media/"):
        media_name = s[len("media/"):]
    elif s.startswith(("https://", "http://")) and "/media/" in urllib.parse.urlsplit(s).path:
        media_name = urllib.parse.urlsplit(s).path.split("/media/", 1)[1]
    if media_name:
        name = Path(urllib.parse.unquote(media_name)).name
        f = ROOT / "data" / "media" / name
        if f.is_file():
            data = f.read_bytes()
            if len(data) > _REF_DOWNLOAD_MAX:
                raise ValueError(f"参考图超过 {_REF_DOWNLOAD_MAX // (1024 * 1024)}MB 上限")
            if not data:
                raise ValueError("参考图文件为空")
            mime = mp.detect_mime_from_magic(data) \
                or mp.infer_mime_from_ext(name) or "application/octet-stream"
            return mime, data, name
        if not s.startswith(("https://", "http://")):
            raise ValueError("参考图本地文件不存在（可能已被清理），请重新生成上游图片")
    if s.startswith(("https://", "http://")):
        data, mime, filename = await asyncio.to_thread(
            _download_bytes, s, conn.cookie_header, conn.proxy_url,
            _REF_DOWNLOAD_MAX)
        return mime, data, filename
    try:  # 裸 base64
        data = base64.b64decode(s, validate=True)
    except Exception:
        raise ValueError("参考图格式不支持（需 data URL、http(s) 地址或本地 /media/ 路径）")
    mime = mp.detect_mime_from_magic(data)
    if not mime:
        raise ValueError("参考图 base64 无法识别类型")
    return mime, data, "ref." + mime.split("/")[1].replace("jpeg", "jpg")


async def _fs_write(conn: _Conn, path: str, data: bytes, overwrite: bool,
                    append: bool, create_parent: bool) -> int:
    status, _ = await conn.unary(
        "POST", "/fs/write",
        mp.fs_write_body(path, data, overwrite, append, create_parent),
        timeout=45)
    return status


async def _upload_bytes(conn: _Conn, rel_path: str, filename: str,
                        data: bytes) -> None:
    """分片 POST /fs/write 上传到工作区（256KB/片，append 续写）。

    首片 400 时换相对路径重试；续片 400 且总量 ≤8MB 时整文件单写兜底。
    """
    write_path = "/" + rel_path
    chunks = [data[i:i + mp.FS_WRITE_CHUNK]
              for i in range(0, len(data), mp.FS_WRITE_CHUNK)] or [b""]
    for idx, chunk in enumerate(chunks):
        status = await _fs_write(conn, write_path, chunk, idx == 0,
                                 idx > 0, idx == 0)
        if status == 400 and idx == 0 and write_path != rel_path:
            status = await _fs_write(conn, rel_path, chunk, True, False, True)
            if 200 <= status < 300:
                write_path = rel_path
        if status == 400 and idx > 0:
            if len(data) > mp.FS_SINGLE_WRITE_MAX:
                raise RuntimeError(f"参考图「{filename}」分片上传失败 HTTP 400")
            status = await _fs_write(conn, write_path, data, True, False, True)
            if status == 400 and write_path != rel_path:
                status = await _fs_write(conn, rel_path, data, True, False,
                                         True)
            if not (200 <= status < 300):
                raise RuntimeError(
                    f"参考图「{filename}」上传失败 HTTP {status}")
            return
        if not (200 <= status < 300):
            raise RuntimeError(f"参考图「{filename}」上传失败 HTTP {status}")


async def _build_attachment_items(conn: _Conn, refs: list) -> tuple[list, list]:
    """参考图 → chat items：小图内联 image，大文件/非图 file_ref。

    返回 (items, uploaded_rel_paths)。
    """
    items, uploaded = [], []
    inline_total = 0
    for idx, ref in enumerate(refs):
        mime, data, filename = await _resolve_ref(conn, ref)
        if mime.startswith("image/") and data \
                and len(data) <= mp.INLINE_IMAGE_SINGLE_MAX \
                and inline_total + len(data) <= mp.INLINE_IMAGE_TOTAL_MAX:
            inline_total += len(data)
            items.append(mp.inline_image_item(mime, data, filename))
            continue
        rel = mp.upload_rel_path(filename, idx)
        await _upload_bytes(conn, rel, filename, data)
        uploaded.append(rel)
        items.append(mp.file_ref_item(mime, rel, filename))
    return items, uploaded


async def _fetch_daemon_bytes(conn: _Conn, rel: str, max_bytes: int,
                              allow_thumbnail: bool,
                              timeout: float) -> tuple[bytes, str] | None:
    """daemon 路径拉字节：GET /fs/raw/<rel> → POST /fs/read（两种 path
    形态）→（可选）GET /fs/thumbnail/<rel>；rel 与 workspace/ 前缀互试。"""
    cands = [rel]
    if rel.startswith("workspace/"):
        cands.append(rel[len("workspace/"):])
    elif rel:
        cands.append("workspace/" + rel)
    for cand in dict.fromkeys(c for c in cands if c):
        encoded = "/".join(urllib.parse.quote(seg, safe="")
                           for seg in cand.split("/") if seg)
        attempts = [("GET", f"/fs/raw/{encoded}", b""),
                    ("POST", "/fs/read",
                     json.dumps({"path": "/" + cand}).encode()),
                    ("POST", "/fs/read",
                     json.dumps({"path": cand}).encode())]
        if allow_thumbnail:
            attempts.append(("GET", f"/fs/thumbnail/{encoded}", b""))
        for verb, path, body in attempts:
            try:
                status, raw = await conn.unary(verb, path, body,
                                               timeout=timeout)
            except Exception:
                continue
            if 200 <= status < 300:
                got = mp.extract_daemon_payload_bytes(raw, max_bytes)
                if got:
                    data, mime = got
                    return data, mime or mp.infer_mime_from_ext(cand) \
                        or "application/octet-stream"
    return None


async def _resolve_candidate(conn: _Conn, cand, max_bytes: int,
                             inline: bool,
                             allow_thumbnail: bool) -> dict:
    """候选 → 可交付条目 {kind,url,mime_type,name,path,remote_url,size_bytes}。

    daemon 路径拉字节转 data URL；http 图片下载转 data URL（失败保留直链），
    http 视频保留直链直接播放；inline=False 时不拉字节，只给 path/remote_url。
    """
    item = {"kind": cand.kind, "url": "", "mime_type": cand.mime_type,
            "name": cand.name, "path": None, "remote_url": cand.fallback_url,
            "size_bytes": None}
    if cand.source_type == "data":
        item["url"] = cand.value
        item["size_bytes"] = max(0, len(cand.value) * 3 // 4)
        return item
    if cand.source_type == "http":
        item["remote_url"] = cand.value
        if inline and cand.kind == "image":
            try:
                data, mime, _ = await asyncio.to_thread(
                    _download_bytes, cand.value, conn.cookie_header,
                    conn.proxy_url, max_bytes)
                item["mime_type"] = cand.mime_type or mime
                item["size_bytes"] = len(data)
                item["url"] = (f"data:{item['mime_type']};base64,"
                               + base64.b64encode(data).decode())
                return item
            except Exception:
                pass
        item["url"] = cand.value
        return item
    # daemon
    item["path"] = cand.value
    if inline:
        timeout = 180 if cand.kind == "video" else 60
        got = await _fetch_daemon_bytes(
            conn, cand.value, max_bytes,
            allow_thumbnail and cand.kind == "image", timeout)
        if got:
            data, mime = got
            item["mime_type"] = cand.mime_type or mime
            if item["kind"] == "file":
                item["kind"] = mp.classify_media_kind(
                    cand.value, item["mime_type"], cand.name)
            item["size_bytes"] = len(data)
            item["url"] = (f"data:{item['mime_type']};base64,"
                           + base64.b64encode(data).decode())
            return item
        if cand.fallback_url:
            fb = mp.MediaCandidate(cand.kind, "http", cand.fallback_url,
                                   cand.mime_type, cand.name)
            resolved = await _resolve_candidate(conn, fb, max_bytes, inline,
                                                allow_thumbnail)
            item.update(url=resolved["url"],
                        size_bytes=resolved["size_bytes"])
            return item
        item["error"] = f"读取 daemon 媒体失败: {cand.value}"
    return item


async def _poll_history_media(conn: _Conn, node_id: str, bag) -> None:
    try:
        status, raw = await conn.unary(
            "GET", mp.history_path(conn.session_id, 60), timeout=10)
        if not (200 <= status < 300):
            return
        hist = json.loads(raw)
    except Exception:
        return
    for cand in mp.extract_media_from_history(hist, node_id):
        bag.add(cand)


def ev_is_dead(conn) -> bool:
    ws = getattr(conn, 'ws', None)
    return ws is not None and getattr(ws.state, 'name', 'OPEN') != 'OPEN'


async def _run_media(conn: _Conn, kind: str, prompt: str, refs: list,
                     timeout: float, inline: bool, max_bytes: int,
                     allow_thumbnail: bool,
                     account_id: str | None = None) -> dict:
    sid = await conn.ensure_session()
    while not conn.events.empty():  # 清掉上一轮残留事件，防串话
        conn.events.get_nowait()
    items, uploaded = await _build_attachment_items(conn, refs)
    ref_data_keys = set()
    for it in items:  # 内联参考图回显不能当生成结果
        if it.get("type") == "image":
            ref_data_keys.add(it["data_base64"][:64])
    full_prompt = mp.append_uploaded_manifest(prompt, items)
    node_id = str(uuid.uuid4())
    stream = conn.next_stream
    conn.next_stream += 1
    body, _ = mp.chat_stream_body(full_prompt, session_id=sid,
                                  node_id=node_id, items=items)
    await conn.send_req(stream, "POST", "/chat/stream", body)

    bag = mp._CandBag()
    lb = mp.LineBuffer()
    text_parts: list[str] = []
    t0 = last_event = time.time()
    deadline = t0 + timeout
    done_at = pending_at = media_at = approval_at = None
    last_hist_poll = 0.0
    reconnects = 0
    grace = 120 if kind == "image" else 300
    pending_grace = 180 if kind == "image" else 360

    def expected() -> list:
        cands = mp.filter_uploaded(bag.items, uploaded)
        cands = [c for c in cands
                 if not (c.source_type == "data"
                         and c.value.split(",", 1)[-1][:64] in ref_data_keys)]
        return [c for c in cands if c.kind == kind], cands

    def collect(raw_event: dict, name: str) -> None:
        if name.startswith("message.user"):
            return
        for cand in mp.collect_media_candidates(raw_event):
            bag.add(cand)

    while time.time() < deadline:
        # 长等待断线（视频常见）：重连重订阅同 session，服务端生成不中断，
        # 再靠 history 兜底捞成品，而不是把 no close frame 抛给用户。
        if getattr(conn, "dead", False) or ev_is_dead(conn):
            if account_id and reconnects < 3:
                reconnects += 1
                try:
                    await _reconnect(conn, account_id)
                    last_event = time.time()
                    await _poll_history_media(conn, node_id, bag)
                    exp, _ = expected()
                    if exp:
                        break
                    continue
                except Exception:
                    if reconnects >= 3:
                        raise ConnectionError(
                            "协议连接多次断开重连失败: "
                            f"{getattr(conn, 'dead_reason', '') or 'closed'}")
                    await asyncio.sleep(2)
                    continue
            raise ConnectionError(
                f"协议连接已断开: {getattr(conn, 'dead_reason', '') or 'closed'}")
        try:
            ev = await asyncio.wait_for(conn.events.get(), timeout=2.5)
        except asyncio.TimeoutError:
            ev = None
        if ev is None and getattr(conn, "dead", False):
            continue  # 回到循环头走重连
        now = time.time()
        if ev is not None and ev.kind != "reset":
            for line in lb.feed(ev.body, ev.end_body):
                ce = mp.parse_event_line(line)
                if ce is None:
                    continue
                last_event = now
                collect(ce.raw, ce.name)
                if ce.name == "delta.text_append":
                    text_parts.append(ce.text_delta)
                elif ce.done and ce.text_delta:
                    text_parts = [ce.text_delta]
                if ce.name.startswith(("approval.", "permission.")):
                    approval_at = approval_at or now
                if ce.done:
                    if mp.message_done_has_pending_work(ce.payload):
                        pending_at = pending_at or now
                    else:
                        done_at = done_at or now
            exp, _ = expected()
            if exp and media_at is None:
                media_at = now
            if exp and done_at:
                break
            continue
        # 静默期判定
        exp, _ = expected()
        quiet = now - last_event
        if exp and (done_at or quiet > 10):
            break
        if approval_at and not exp and now - approval_at > 30 \
                and quiet > 30:
            raise RuntimeError("媒体生成触发审批请求，协议通道暂未接审批，"
                               "请在 Muse 里处理后重试")
        text_now = "".join(text_parts)
        quota = mp.detect_media_quota_exhausted(text_now)
        if quota and done_at and quiet > 10 and not exp:
            raise RuntimeError(quota)
        if done_at and not exp and now - done_at > grace \
                and not mp.text_promises_async_media(text_now):
            break
        if done_at and not exp and now - done_at > pending_grace:
            break
        if pending_at and not done_at and not exp \
                and now - pending_at > pending_grace and quiet > 60:
            break
        if not exp and (done_at or pending_at or quiet > 45
                        or now - t0 > 30) \
                and now - last_hist_poll > 20:
            last_hist_poll = now
            await _poll_history_media(conn, node_id, bag)
            exp, _ = expected()
            if exp:
                media_at = media_at or time.time()
                if done_at:
                    break

    # settle：收尾事件 + history 兜底（媒体常只出现在 history 本轮条目）
    await asyncio.sleep(1.5)
    while not conn.events.empty():
        ev = conn.events.get_nowait()
        if ev is None or ev.kind == "reset":
            continue
        for line in lb.feed(ev.body, ev.end_body):
            ce = mp.parse_event_line(line)
            if ce is None:
                continue
            collect(ce.raw, ce.name)
            if ce.done and ce.text_delta:
                text_parts = [ce.text_delta]
    exp, all_cands = expected()
    if not exp:
        await _poll_history_media(conn, node_id, bag)
        exp, all_cands = expected()
    chosen = exp or all_cands
    text = mp.strip_media_placeholders("".join(text_parts).strip())
    if not chosen:
        quota = mp.detect_media_quota_exhausted(text)
        if quota:
            raise RuntimeError(quota)
        if time.time() >= deadline:
            raise TimeoutError(
                f"协议{'生图' if kind == 'image' else '生视频'}超时"
                f"（{timeout:g}s），回复: {text[:200]}")
        raise RuntimeError(
            f"未收到{'图片' if kind == 'image' else '视频'}结果，"
            f"回复: {text[:200]}")
    media = []
    for cand in chosen[:12]:
        media.append(await _resolve_candidate(conn, cand, max_bytes, inline,
                                              allow_thumbnail))
    first = next((m for m in media if m["url"]), media[0])
    if not first["url"] and inline:
        raise RuntimeError(first.get("error") or "媒体拉取失败")
    return {"kind": kind, "url": first["url"],
            "mime_type": first["mime_type"], "name": first["name"],
            "path": first["path"], "remote_url": first["remote_url"],
            "size_bytes": first["size_bytes"], "media": media,
            "text": text, "session_id": sid, "node_id": node_id,
            "channel": "protocol"}


async def protocol_media(account, kind: str, prompt: str,
                         refs: list | None = None,
                         first_frame: str | None = None,
                         timeout: float | None = None,
                         aspect_ratio: str | None = None,
                         size: str | None = None,
                         duration: float | None = None,
                         extra: str | None = None,
                         inline: bool = True,
                         max_bytes: int | None = None,
                         allow_thumbnail: bool = False,
                         scope: str = "default") -> dict:
    """统一媒体入口：kind=image|video，refs 为 data URL/http 地址列表，
    first_frame 为视频首帧（排在 refs 前）。返回含 url（data URL 或直链）
    与 media 列表的 dict。复用账号长连接/session/代理，串行执行。"""
    if kind not in ("image", "video"):
        raise ValueError(f"kind 必须是 image/video，收到 {kind!r}")
    if not (prompt or "").strip():
        raise RuntimeError("提示词为空")
    account_id = account.get("id") if isinstance(account, dict) else account
    if not account_id:
        raise RuntimeError("协议通道需要指定账号")
    all_refs = ([first_frame] if first_frame else []) + list(refs or [])
    all_refs = list(dict.fromkeys(r for r in all_refs if r))
    full_prompt = mp.build_media_prompt(
        kind, prompt, has_refs=bool(all_refs), aspect_ratio=aspect_ratio,
        size=size, duration=duration, extra=extra)
    conn, _ = await _get_conn(account_id, scope)
    async with conn.lock:
        try:
            return await _run_media(
                conn, kind, full_prompt, all_refs,
                timeout or _MEDIA_DEFAULT_TIMEOUT[kind], inline,
                max_bytes or _MEDIA_DEFAULT_MAX_BYTES[kind],
                allow_thumbnail, account_id=account_id)
        except Exception:
            if getattr(conn, "dead", False) or ev_is_dead(conn):
                _drop_conn(conn)
            raise


async def protocol_image(account, prompt: str, refs: list | None = None,
                         **kw) -> dict:
    """生图：protocol_image(account, prompt, refs=[data_url/http,...])。"""
    return await protocol_media(account, "image", prompt, refs=refs, **kw)


async def protocol_video(account, prompt: str,
                         first_frame: str | None = None,
                         refs: list | None = None, **kw) -> dict:
    """生视频：protocol_video(account, prompt, first_frame=..., refs=[...])。"""
    return await protocol_media(account, "video", prompt, refs=refs,
                                first_frame=first_frame, **kw)


# ---------- 协议通用 unary（会话/文件/审批/空间） ----------
async def protocol_unary(account, verb: str, path: str,
                         body: dict | None = None, timeout=25) -> dict:
    """任意协议端点 unary 调用，返回 {status, data}（data 尽量 JSON 化）。"""
    if not account or not account.get("id"):
        raise RuntimeError("协议通道需要指定账号")
    conn, _ = await _get_conn(account["id"])
    raw_body = json.dumps(body).encode() if body is not None else b""
    async with conn.lock:
        try:
            st, raw = await conn.unary(verb, path, raw_body, timeout=timeout)
        except Exception:
            if getattr(conn, "dead", False):
                _drop_conn(conn)
            raise
    try:
        data = json.loads(raw) if raw else None
    except Exception:
        data = raw.decode("utf-8", "replace")[:4000]
    return {"status": st, "data": data}


async def protocol_sessions(account) -> dict:
    """账号的旁聊会话列表（/api/session/list）。"""
    return await protocol_unary(account, "POST", "/api/session/list", {})


async def protocol_fs_list(account, path: str = "/home/hatch/workspace") -> dict:
    """账号 VM 工作区目录列表（/fs/list）。"""
    return await protocol_unary(account, "POST", "/fs/list", {"path": path})


async def protocol_approvals(account) -> dict:
    """待审批项（/approvals）：高危动作审批队列。"""
    return await protocol_unary(account, "GET", "/approvals")


async def protocol_spaces(account) -> dict:
    """账号空间列表（/spaces）。"""
    return await protocol_unary(account, "GET", "/spaces")
