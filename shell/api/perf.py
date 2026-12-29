"""加载性能：gzip（有 brotli 则优先）+ 接口合并；静态资源不缓存。

主人定：Cache-Control no-store，每次拉最新版，慢靠压缩与合并解决。

只处理 GET 的静态文件与小型 JSON 接口；/v1、/mcp、聊天/生成等流式或
长耗时接口一律透传，绝不缓冲，避免 SSE 被攒住。
"""
from __future__ import annotations

import gzip
import hashlib
import re
from pathlib import Path

try:  # 可选依赖：装了才用，没装 gzip 兜底，不强加服务器安装负担
    import brotli  # type: ignore
except Exception:  # pragma: no cover
    brotli = None

STATIC_EXT = (".js", ".css", ".png", ".jpg", ".jpeg", ".webp", ".svg",
              ".ico", ".woff", ".woff2", ".html")
COMPRESSIBLE = ("text/", "application/javascript", "application/json",
                "image/svg+xml")
# 小型只读 JSON 接口可压缩；其余 /api 一律透传
COMPRESS_API = ("/api/home-summary", "/api/health", "/api/accounts",
                "/api/console/quota", "/api/console/groups", "/api/tasks",
                "/api/media")
MIN_GZIP = 512


def asset_version(web: Path) -> str:
    """前端文件指纹：任一 js/css/html 变化版本号就变，iframe/引用 URL 随之变化。"""
    h = hashlib.sha256()
    for p in sorted(web.rglob("*")):
        if p.is_file() and p.suffix in (".js", ".css", ".html"):
            st = p.stat()
            h.update(f"{p.relative_to(web)}:{st.st_size}:{int(st.st_mtime)}"
                     .encode())
    return h.hexdigest()[:12]


_index_cache: dict[str, tuple[str, str]] = {}


def render_index(web: Path) -> str:
    """index.html 本地 css/js 引用注入 ?v=指纹（防中间层旧缓存）。"""
    ver = asset_version(web)
    hit = _index_cache.get(str(web))
    if hit and hit[0] == ver:
        return hit[1]
    html = (web / "index.html").read_text(encoding="utf-8")
    html = re.sub(r'((?:href|src)="(?:css|js)/[^"?]+\.(?:css|js))"',
                  rf'\1?v={ver}"', html)
    _index_cache[str(web)] = (ver, html)
    return html


def _cache_control(path: str, query: str) -> str | None:
    # 不缓存：HTML/静态/API 一律 no-store，每次拉最新，防旧画布/旧 JS
    if path == "/" or path.endswith(STATIC_EXT) or path.startswith("/api/"):
        return "no-store"
    return None


class PerfMiddleware:
    """纯 ASGI 中间件：不缓冲流式响应，只攒可压缩的小响应。"""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope.get("method") not in ("GET", "HEAD"):
            return await self.app(scope, receive, send)
        path = scope.get("path", "")
        query = scope.get("query_string", b"").decode("latin-1")
        headers = {k.decode("latin-1").lower(): v.decode("latin-1")
                   for k, v in scope.get("headers", [])}
        accept = headers.get("accept-encoding", "")
        eligible = (path.endswith(STATIC_EXT) or path == "/"
                    or path in COMPRESS_API)
        if not eligible:
            return await self.app(scope, receive, send)

        if scope.get("method") == "HEAD":
            async def head_wrap(msg):
                if msg["type"] == "http.response.start":
                    cc = _cache_control(path, query)
                    if cc:
                        msg = {**msg, "headers": [
                            (k, v) for k, v in msg.get("headers", [])
                            if k.lower() != b"cache-control"]
                            + [(b"cache-control", cc.encode())]}
                await send(msg)
            return await self.app(scope, receive, head_wrap)

        start: dict = {}
        body = bytearray()

        async def send_wrap(msg):
            if msg["type"] == "http.response.start":
                start.update(msg)
                return
            if msg["type"] != "http.response.body":
                return await send(msg)
            body.extend(msg.get("body", b""))
            if msg.get("more_body"):
                return
            status = start.get("status", 200)
            hdrs = [(k.decode("latin-1").lower(), v.decode("latin-1"))
                    for k, v in start.get("headers", [])]
            hdict = dict(hdrs)
            ctype = hdict.get("content-type", "")
            etag = hdict.get("etag") or (
                'W/"' + hashlib.sha256(bytes(body)).hexdigest()[:24] + '"'
                if status == 200 and body else None)
            cc = _cache_control(path, query)

            def out_headers(extra):
                skip = {"content-length", "content-encoding", "etag",
                        "cache-control"}
                hs = [(k.encode(), v.encode()) for k, v in hdrs
                      if k not in skip]
                hs += [(k.encode(), v.encode()) for k, v in extra]
                if etag:
                    hs.append((b"etag", etag.encode()))
                if cc:
                    hs.append((b"cache-control", cc.encode()))
                hs.append((b"vary", b"Accept-Encoding"))
                return hs

            # ETag 校验命中：304 无正文，省掉整包传输（延迟大头）
            inm = headers.get("if-none-match", "")
            if status == 200 and etag and inm and etag in inm:
                await send({"type": "http.response.start", "status": 304,
                            "headers": out_headers([])})
                await send({"type": "http.response.body", "body": b""})
                return

            payload = bytes(body)
            extra = []
            compressible = (status == 200 and len(payload) >= MIN_GZIP
                            and "content-encoding" not in hdict
                            and any(ctype.startswith(c)
                                    for c in COMPRESSIBLE))
            if compressible and brotli is not None and "br" in accept:
                payload = brotli.compress(payload, quality=5)
                extra.append(("content-encoding", "br"))
            elif compressible and "gzip" in accept:
                payload = gzip.compress(payload, compresslevel=6)
                extra.append(("content-encoding", "gzip"))
            extra.append(("content-length", str(len(payload))))
            await send({"type": "http.response.start", "status": status,
                        "headers": out_headers(extra)})
            await send({"type": "http.response.body", "body": payload})

        await self.app(scope, receive, send_wrap)
