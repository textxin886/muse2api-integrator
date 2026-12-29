"""代理可用性验证：保存前真连一次 muse.ai:443，不通不保存。

只用标准库 asyncio 手写 SOCKS5 / HTTP CONNECT 握手，不依赖 socksio。
验证的是「经代理能连到 muse.ai:443」，不发账号凭据、不带 cookie。
"""
from __future__ import annotations

import asyncio
import base64
import struct
import time
from urllib.parse import unquote, urlsplit

TARGET_HOST = "muse.ai"
TARGET_PORT = 443
TIMEOUT = 15.0


class ProxyTestError(Exception):
    pass


async def _socks5(reader, writer, user: str, pw: str):
    methods = b"\x00\x02" if user else b"\x00"
    writer.write(b"\x05" + bytes([len(methods)]) + methods)
    await writer.drain()
    head = await reader.readexactly(2)
    if head[0] != 5 or head[1] == 0xFF:
        raise ProxyTestError("代理拒绝连接（SOCKS5 握手失败）")
    if head[1] == 2:  # 用户名/密码认证
        u, p = user.encode(), pw.encode()
        writer.write(b"\x01" + bytes([len(u)]) + u + bytes([len(p)]) + p)
        await writer.drain()
        auth = await reader.readexactly(2)
        if auth[1] != 0:
            raise ProxyTestError("代理认证失败（用户名/密码不对）")
    host = TARGET_HOST.encode()
    writer.write(b"\x05\x01\x00\x03" + bytes([len(host)]) + host
                 + struct.pack("!H", TARGET_PORT))
    await writer.drain()
    resp = await reader.readexactly(4)
    if resp[1] != 0:
        raise ProxyTestError(f"代理连不到 {TARGET_HOST}（SOCKS5 错误码 {resp[1]}）")
    atyp = resp[3]
    if atyp == 1:
        await reader.readexactly(4 + 2)
    elif atyp == 3:
        ln = (await reader.readexactly(1))[0]
        await reader.readexactly(ln + 2)
    elif atyp == 4:
        await reader.readexactly(16 + 2)


async def _http_connect(reader, writer, user: str, pw: str):
    req = (f"CONNECT {TARGET_HOST}:{TARGET_PORT} HTTP/1.1\r\n"
           f"Host: {TARGET_HOST}:{TARGET_PORT}\r\n")
    if user:
        cred = base64.b64encode(f"{user}:{pw}".encode()).decode()
        req += f"Proxy-Authorization: Basic {cred}\r\n"
    req += "\r\n"
    writer.write(req.encode())
    await writer.drain()
    line = await reader.readline()
    if b" 200" not in line:
        raise ProxyTestError(
            f"代理 CONNECT 失败：{line.decode(errors='replace').strip()[:80]}")


async def test_proxy(url: str) -> dict:
    """返回 {ok, latency_ms, target}；不可用抛 ProxyTestError（不含凭据）。"""
    x = urlsplit((url or "").strip())
    scheme = (x.scheme or "").lower()
    if scheme not in ("socks5", "socks5h", "http", "https") or not x.hostname:
        raise ProxyTestError(
            "代理地址格式不对，应为 socks5h://用户:密码@主机:端口")
    port = x.port or (1080 if scheme.startswith("socks") else 8080)
    user = unquote(x.username or "")
    pw = unquote(x.password or "")
    t0 = time.monotonic()
    writer = None
    try:
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(x.hostname, port), TIMEOUT)
        if scheme.startswith("socks"):
            await asyncio.wait_for(_socks5(reader, writer, user, pw), TIMEOUT)
        else:
            await asyncio.wait_for(
                _http_connect(reader, writer, user, pw), TIMEOUT)
    except ProxyTestError:
        raise
    except asyncio.TimeoutError:
        raise ProxyTestError(f"连接代理超时（{int(TIMEOUT)} 秒），代理可能不可用")
    except OSError as e:
        raise ProxyTestError(f"连不上代理主机：{e.strerror or e}")
    finally:
        if writer is not None:
            writer.close()
    return {"ok": True,
            "latency_ms": int((time.monotonic() - t0) * 1000),
            "target": f"{TARGET_HOST}:{TARGET_PORT}"}
