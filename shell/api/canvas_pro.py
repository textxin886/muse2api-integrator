"""无限画布（infinite-canvas）服务集成：子进程守护 + 鉴权反代 + 渠道预置。

上游：@basketikun/infinite-canvas@1.0.0（MIT，Copyright (c) 2026 basketikun，
出处与 LICENSE 见 vendor/THIRD_PARTY_NOTICES.md（packaging/install_canvas.py 生成））。不 fork、不改上游
dist 产物；主题靠反代注入 CSS 变量，渠道靠它自己的 /api/channels 补缺写入。

入口走「同源根路径代理」：上游前端资源与 API 全是绝对路径（/assets、
/api/storage、/events 等），挂 /canvas-pro/* 子路径必然错位；但这些根路径
与工作台自有路由不冲突（工作台页面走 hash 路由、API 在 /api/<自有>），
所以 shell 直接在同源下代理画布拥有的根路径（/create、/canvas、/assets
文件、/api/storage 等，清单见 SAME_ORIGIN_*），https 域名下点开即达、
无混合内容、不需额外放行端口。独立端口反代（默认 18611）保留作直达/
MCP 备用通道。canvas 本体只绑 127.0.0.1:<内网端口>（默认 17372），
永不直接对外；每个连接先过工作台登录会话或管理密钥，未授权 401。

反代是原始 TCP 透传（改写 Host/Origin、剥掉 Cookie/管理密钥再转发），
所以 WS（/events、/api/storage/events）Upgrade 与 SSE 流式都原样通过、
不缓冲；只有 HTML 文档响应走缓冲路径注入暗色主题变量。

无 Node / 未 vendor / canvas 崩溃时优雅降级：shell 照常起，入口页提示原因
并给出旧画布（本地/兜底）入口，守护进程带退让重启。

可配环境变量：
  CANVAS_PRO_ENABLED=0        关闭集成（不拉子进程、不开反代端口）
  CANVAS_PRO_PROXY_PORT       反代端口，默认 18611
  CANVAS_PRO_PROXY_HOST       反代绑定，默认 0.0.0.0（与 shell 同可见面，靠鉴权）
  CANVAS_PRO_INTERNAL_PORT    canvas 内网端口，默认 17372（只绑 127.0.0.1）
  CANVAS_PRO_NODE             node 可执行文件路径（默认 PATH / runtime/node 探测）
  CANVAS_PRO_DIR              上游包目录（含 dist/index.js），默认 vendor 探测
  CANVAS_PRO_DATA_DIR         数据目录，默认 <integrator>/data/canvas-pro
  MUSE2API_PORT/SHELL_PORT    shell 实际端口（渠道 baseUrl 用），默认 18610
"""
from __future__ import annotations

import asyncio
import copy
import hashlib
import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, Request, WebSocket
from fastapi.responses import StreamingResponse
from starlette.background import BackgroundTask
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse

from api import auth

ROOT = Path(__file__).resolve().parents[2]          # integrator/
SHELL = Path(__file__).resolve().parents[1]         # shell/
WEB = SHELL / "web"

UPSTREAM_NAME = "@basketikun/infinite-canvas"
UPSTREAM_VERSION = "1.0.0"
CHANNEL_ID = "muse2api"
GROUP_ID = "muse2api-default"
CHANNEL_MODELS = [
    {"name": "muse-spark", "capability": "text", "scriptId": "openai-chat-text"},
    {"name": "muse-image", "capability": "image", "scriptId": "openai-image"},
    {"name": "muse-video", "capability": "video", "scriptId": "openai-video"},
]

# 自写暗色主题：只覆盖上游 CSS 变量（shadcn 风格变量名），配色与工作台
# --wb-* 一致（bg #16171c / panel #23242a / border #34363f / accent #f5a623）。
THEME_CSS = """
:root,.dark{color-scheme:dark;
--background:oklch(0.205 0.008 285)!important;
--foreground:oklch(0.94 0.005 285)!important;
--card:oklch(0.25 0.01 285)!important;
--card-foreground:oklch(0.94 0.005 285)!important;
--popover:oklch(0.25 0.01 285)!important;
--popover-foreground:oklch(0.94 0.005 285)!important;
--primary:oklch(0.76 0.15 75)!important;
--primary-foreground:oklch(0.22 0.03 75)!important;
--secondary:oklch(0.29 0.01 285)!important;
--secondary-foreground:oklch(0.94 0.005 285)!important;
--muted:oklch(0.27 0.01 285)!important;
--muted-foreground:oklch(0.68 0.015 285)!important;
--accent:oklch(0.3 0.012 285)!important;
--accent-foreground:oklch(0.94 0.005 285)!important;
--border:oklch(0.33 0.012 285)!important;
--input:oklch(0.33 0.012 285)!important;
--ring:oklch(0.76 0.15 75)!important;
--sidebar:oklch(0.225 0.009 285)!important;
--sidebar-foreground:oklch(0.94 0.005 285)!important;
--sidebar-primary:oklch(0.76 0.15 75)!important;
--sidebar-primary-foreground:oklch(0.22 0.03 75)!important;
--sidebar-accent:oklch(0.29 0.01 285)!important;
--sidebar-accent-foreground:oklch(0.94 0.005 285)!important;
--sidebar-border:oklch(0.33 0.012 285)!important;
--sidebar-ring:oklch(0.76 0.15 75)!important}
body{background:#16171c}
""".strip()
HOME_SHIM = ("<script>document.addEventListener('click',function(e){"
             "var a=e.target.closest&&e.target.closest('a[href=\"/\"]');"
             "if(a){e.preventDefault();location.href='/create';}},true);"
             "</script>")
THEME_INJECT = ("<!-- muse2api canvas-pro theme (self-written, "
                "upstream: basketikun/infinite-canvas MIT) -->"
                f"<style id=\"muse2api-canvas-theme\">{THEME_CSS}</style>"
                + HOME_SHIM)


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name) or default)
    except ValueError:
        return default


def shell_port() -> int:
    for name in ("MUSE2API_PORT", "SHELL_PORT"):
        v = _env_int(name, 0)
        if v:
            return v
    return 18610


def management_key() -> str:
    """与 openai_api/auth 同源：env 优先，其次 integrator/.env 的 MUSE2API_KEY。"""
    key = os.environ.get("MUSE2API_KEY", "") or os.environ.get(
        "UPSTREAM_API_KEY", "")
    if not key:
        try:
            for line in (ROOT / ".env").read_text(
                    encoding="utf-8", errors="ignore").splitlines():
                if line.split("=", 1)[0].strip() == "MUSE2API_KEY" and "=" in line:
                    key = line.split("=", 1)[1].strip().strip('"').strip("'")
        except OSError:
            pass
    return key


def find_node() -> tuple[str | None, str]:
    """返回 (node 路径, 版本或失败原因)。要求 Node >= 22（上游 engines）。"""
    candidates = []
    if os.environ.get("CANVAS_PRO_NODE"):
        candidates.append(os.environ["CANVAS_PRO_NODE"])
    for name in ("node", "node.exe"):
        found = shutil.which(name)
        if found:
            candidates.append(found)
    for rel in ("runtime/node/node", "runtime/node/node.exe",
                "runtime/node/bin/node"):
        p = ROOT / rel
        if p.is_file():
            candidates.append(str(p))
    seen: set[str] = set()
    for cand in candidates:
        if cand in seen:
            continue
        seen.add(cand)
        try:
            out = subprocess.run([cand, "-v"], capture_output=True,
                                 text=True, timeout=10)
            ver = (out.stdout or "").strip()
        except (OSError, subprocess.SubprocessError):
            continue
        m = re.match(r"v(\d+)\.", ver)
        if m and int(m.group(1)) >= 22:
            return cand, ver
        if ver:
            return None, f"Node 版本过低（{ver}，需 >=22）"
    return None, "未找到 Node >=22（无限画布需要 Node 运行时）"


def find_upstream_dir() -> Path | None:
    """上游包目录（含 dist/index.js）。vendor 布局见 vendor NOTICE。"""
    cands: list[Path] = []
    if os.environ.get("CANVAS_PRO_DIR"):
        cands.append(Path(os.environ["CANVAS_PRO_DIR"]))
    for base in (ROOT / "vendor" / "infinite-canvas",):
        cands += [base / "node_modules" / "@basketikun" / "infinite-canvas",
                  base / "app", base]
    for c in cands:
        if (c / "dist" / "index.js").is_file():
            return c
    return None


def merge_channels(existing: list, base_url: str, api_key: str,
                   key_needs_write: bool = True) -> tuple[list, bool]:
    """补缺不覆盖：只补 muse2api 渠道/组/模型缺失项，用户改动保留。

    例外（托管项对齐）：渠道 baseUrl 为空或回环地址时对齐到自家 /v1 实际
    地址；托管组 apiKey 在拿到管理密钥时写入（密钥轮换后旧钥必然失效，
    GET 又抹掉 apiKey 无法比对）。用户自建渠道/模型/脚本一概不动。
    """
    channels = copy.deepcopy(existing) if isinstance(existing, list) else []
    changed = False
    ch = next((c for c in channels
               if isinstance(c, dict) and c.get("id") == CHANNEL_ID), None)
    if ch is None:
        ch = {"id": CHANNEL_ID, "name": "Muse 账号池",
              "baseUrl": base_url, "groups": []}
        channels.append(ch)
        changed = True
    if not ch.get("name"):
        ch["name"] = "Muse 账号池"
        changed = True
    cur_base = str(ch.get("baseUrl") or "")
    host = urlsplit(cur_base).hostname if cur_base else None
    if (not cur_base or host in ("127.0.0.1", "localhost", "::1")) \
            and cur_base != base_url:
        ch["baseUrl"] = base_url
        changed = True
    groups = ch.setdefault("groups", [])
    grp = next((g for g in groups
                if isinstance(g, dict) and g.get("id") == GROUP_ID), None)
    if grp is None:
        grp = {"id": GROUP_ID, "name": "默认组", "apiKey": "",
               "models": []}
        groups.append(grp)
        changed = True
    if not grp.get("name"):
        grp["name"] = "默认组"
        changed = True
    models = grp.setdefault("models", [])
    have = {(m.get("name"), m.get("capability"))
            for m in models if isinstance(m, dict)}
    for want in CHANNEL_MODELS:
        if (want["name"], want["capability"]) not in have:
            models.append(dict(want))
            changed = True
    if api_key and key_needs_write:
        if grp.get("apiKey") != api_key:
            grp["apiKey"] = api_key
            changed = True
        grp.pop("hasApiKey", None)
    elif grp.get("hasApiKey"):
        # 无管理密钥可写：保留 hasApiKey 让上游沿用已存密钥，不清钥
        grp["apiKey"] = grp.get("apiKey") or ""
    return channels, changed


def inject_theme(html: str) -> str:
    if "muse2api-canvas-theme" in html:
        return html
    if "</head>" in html:
        return html.replace("</head>", THEME_INJECT + "</head>", 1)
    return THEME_INJECT + html


def _request_authed(cookies: dict, headers: dict) -> bool:
    """复用现有 auth：工作台登录会话 cookie 或管理密钥（Bearer/x-api-key）。"""
    fake = SimpleNamespace(cookies=cookies, headers=headers)
    try:
        return bool(auth.is_authed(fake) or auth._api_key_ok(fake))
    except Exception:
        return False


class CanvasProManager:
    def __init__(self, *, spawn: bool = True,
                 proxy_port: int | None = None,
                 internal_port: int | None = None,
                 proxy_host: str | None = None,
                 data_dir: Path | None = None):
        self.enabled = os.environ.get("CANVAS_PRO_ENABLED", "1") != "0"
        self.spawn_enabled = spawn
        self.proxy_port = (proxy_port if proxy_port is not None
                           else _env_int("CANVAS_PRO_PROXY_PORT", 18611))
        self.internal_port = (internal_port if internal_port is not None
                              else _env_int("CANVAS_PRO_INTERNAL_PORT", 17372))
        self.proxy_host = (proxy_host or os.environ.get(
            "CANVAS_PRO_PROXY_HOST") or "0.0.0.0")
        self.data_dir = data_dir or Path(
            os.environ.get("CANVAS_PRO_DATA_DIR")
            or (ROOT / "data" / "canvas-pro"))
        self.state = "disabled" if not self.enabled else "starting"
        self.reason = "" if self.enabled else "CANVAS_PRO_ENABLED=0 已关闭"
        self.node: str | None = None
        self.node_version = ""
        self.upstream_dir: Path | None = None
        self.healthy = False
        self.external = False        # 内网端口已有服务在跑（非本进程拉起）
        self.restarts = 0
        self.last_error = ""
        self.channel_preset = ""     # ok / skipped:原因 / error:原因
        self._proc: asyncio.subprocess.Process | None = None
        self._proxy: asyncio.AbstractServer | None = None
        self._monitor: asyncio.Task | None = None
        self._stopping = False
        self._health_cache = (0.0, False)
        self._preset_key_hash = ""
        self._preset_base = ""
        self._clients: set[asyncio.StreamWriter] = set()
        self._log_fh = None

    # ---------- 状态 ----------
    def status(self, request: Request | None = None) -> dict:
        port = self.proxy_port
        if self._proxy is not None and self._proxy.sockets:
            port = self._proxy.sockets[0].getsockname()[1]
        return {
            "enabled": self.enabled,
            "available": bool(self.healthy and self._proxy is not None),
            "state": self.state,
            "reason": self.reason or self.last_error,
            "proxy_port": port,
            "internal_port": self.internal_port,
            "node": self.node_version or None,
            "upstream": f"{UPSTREAM_NAME}@{UPSTREAM_VERSION}",
            "upstream_vendored": self.upstream_dir is not None,
            "external": self.external,
            "restarts": self.restarts,
            "channel_preset": self.channel_preset,
            "data_dir": str(self.data_dir),
            "legacy_canvas": "/#/canvas",
            "same_origin_entry": "/create",
            "license": "MIT · Copyright (c) 2026 basketikun",
        }

    # ---------- 健康探活 / 渠道预置 ----------
    async def _probe_health(self, timeout: float = 2.0) -> bool:
        try:
            async with httpx.AsyncClient(timeout=timeout, trust_env=False) as cli:  # 回环直连，不走环境代理
                r = await cli.get(
                    f"http://127.0.0.1:{self.internal_port}/health")
            return r.status_code == 200
        except Exception:
            return False

    async def _healthy_cached(self) -> bool:
        now = time.monotonic()
        ts, val = self._health_cache
        if now - ts < 2.0:
            return val
        val = await self._probe_health()
        self._health_cache = (now, val)
        self.healthy = val
        return val

    async def ensure_channel(self, actual_shell_port: int | None = None) -> str:
        """GET 合并后 PUT 预置 muse2api 渠道（补缺不覆盖）。"""
        base = f"http://127.0.0.1:{actual_shell_port or shell_port()}/v1"
        key = management_key()
        key_hash = hashlib.sha256(key.encode()).hexdigest() if key else ""
        origin = f"http://127.0.0.1:{self.internal_port}"
        try:
            async with httpx.AsyncClient(timeout=10, trust_env=False) as cli:
                r = await cli.get(
                    f"{origin}/api/channels", headers={"Origin": origin})
                r.raise_for_status()
                data = r.json()
                existing = (data.get("channels") if isinstance(data, dict)
                            else data) or []
                channels, changed = merge_channels(
                    existing, base, key,
                    key_needs_write=bool(key) and (
                        key_hash != self._preset_key_hash
                        or base != self._preset_base))
                if changed:
                    r = await cli.put(
                        f"{origin}/api/channels",
                        json={"channels": channels,
                              "clientId": "muse2api-shell"},
                        headers={"Origin": origin})
                    r.raise_for_status()
            self._preset_key_hash = key_hash
            self._preset_base = base
            self.channel_preset = "ok" if key else "ok-no-key:未配置管理密钥，渠道未写 apiKey"
        except Exception as e:  # 预置失败不拖垮画布，状态里明说
            self.channel_preset = f"error:{str(e)[:200]}"
        return self.channel_preset

    # ---------- 子进程守护 ----------
    async def start(self) -> None:
        if not self.enabled:
            return
        self._stopping = False
        try:
            await self._start_proxy()
        except Exception as e:
            self.state = "degraded"
            self.reason = f"反代端口 {self.proxy_port} 启动失败：{e}"
            self.last_error = self.reason
            return
        self._monitor = asyncio.get_running_loop().create_task(
            self._supervise())

    async def _supervise(self) -> None:
        backoff = [1, 2, 5, 10, 30]
        attempt = 0
        while not self._stopping:
            if await self._probe_health():
                if not self.healthy:
                    self.healthy = True
                    self.external = self._proc is None
                    self.state = "running"
                    self.reason = ""
                    await self.ensure_channel()
                attempt = 0
                # 已健康：盯子进程退出 / 外部服务消失
                while not self._stopping:
                    await asyncio.sleep(3)
                    if self._proc is not None and self._proc.returncode is not None:
                        break
                    if not await self._probe_health():
                        break
                self.healthy = False
                self._health_cache = (0.0, False)
                if self._stopping:
                    return
                self.last_error = "canvas 进程退出或健康探活失败，准备重启"
                self.state = "restarting"
                if self._proc is not None:
                    await self._reap()
                self.external = False
                if not self.spawn_enabled:
                    self.state = "degraded"
                    self.reason = self.last_error
                    return
            else:
                self.healthy = False
                if not self.spawn_enabled:
                    self.state = "degraded"
                    self.reason = "canvas 服务未运行（未启用子进程拉起）"
                    return
                ok, why = await self._spawn_once()
                if not ok:
                    self.state = "degraded"
                    self.reason = why
                    self.last_error = why
                    return  # 无 Node/未 vendor 属配置问题，不空转重试
                # 等健康（最长 30s），进程早退立即进退让
                deadline = time.monotonic() + 30
                while time.monotonic() < deadline and not self._stopping:
                    if self._proc is not None and self._proc.returncode is not None:
                        break
                    if await self._probe_health():
                        break
                    await asyncio.sleep(0.5)
                if await self._probe_health():
                    continue
                await self._reap()
                self.last_error = "canvas 启动后未通过健康探活"
                self.state = "restarting"
            if self._stopping:
                return
            delay = backoff[min(attempt, len(backoff) - 1)]
            attempt += 1
            self.restarts += 1
            await asyncio.sleep(delay)

    async def _spawn_once(self) -> tuple[bool, str]:
        self.node, ver = find_node()
        self.node_version = ver if self.node else ""
        if not self.node:
            return False, ver + "；旧画布（本地/兜底）仍可用"
        self.upstream_dir = find_upstream_dir()
        if self.upstream_dir is None:
            return False, ("未 vendor infinite-canvas：运行 "
                           "packaging/install_canvas.py 现装锁定版本，"
                           "或设 CANVAS_PRO_DIR；旧画布（本地/兜底）仍可用")
        self.data_dir.mkdir(parents=True, exist_ok=True)
        log_path = self.data_dir / "canvas-pro.log"
        try:
            if log_path.is_file() and log_path.stat().st_size > 5_000_000:
                log_path.write_bytes(b"")
            self._log_fh = open(log_path, "ab")
        except OSError:
            self._log_fh = None
        env = dict(os.environ)
        env.setdefault("NO_COLOR", "1")
        try:
            self._proc = await asyncio.create_subprocess_exec(
                self.node, str(self.upstream_dir / "dist" / "index.js"),
                "serve", "--data-dir", str(self.data_dir),
                "--port", str(self.internal_port),
                cwd=str(self.upstream_dir), env=env,
                stdout=self._log_fh or asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.STDOUT)
        except OSError as e:
            return False, f"canvas 子进程拉起失败：{e}"
        self.external = False
        self.state = "starting"
        return True, ""

    async def _reap(self) -> None:
        proc, self._proc = self._proc, None
        if proc is not None and proc.returncode is None:
            try:
                proc.terminate()
                await asyncio.wait_for(proc.wait(), 5)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        if self._log_fh is not None:
            try:
                self._log_fh.close()
            except Exception:
                pass
            self._log_fh = None

    async def restart(self) -> dict:
        """管理员手动重启 canvas 子进程（外部服务不杀，只重探）。"""
        if self._monitor is not None:
            self._monitor.cancel()
            try:
                await self._monitor
            except (asyncio.CancelledError, Exception):
                pass
            self._monitor = None
        await self._reap()
        self.healthy = False
        self._health_cache = (0.0, False)
        self._preset_key_hash = ""
        if self.enabled and self._proxy is not None:
            self._monitor = asyncio.get_running_loop().create_task(
                self._supervise())
        return self.status()

    async def stop(self) -> None:
        self._stopping = True
        if self._monitor is not None:
            self._monitor.cancel()
            try:
                await self._monitor
            except (asyncio.CancelledError, Exception):
                pass
            self._monitor = None
        await self._reap()          # 随 shell 退出清理子进程
        for w in list(self._clients):
            try:
                w.close()
            except Exception:
                pass
        self._clients.clear()
        if self._proxy is not None:
            self._proxy.close()
            try:
                await self._proxy.wait_closed()
            except Exception:
                pass
            self._proxy = None
        self.healthy = False
        self.state = "stopped"

    # ---------- 鉴权反代（原始 TCP 透传） ----------
    async def _start_proxy(self) -> None:
        self._proxy = await asyncio.start_server(
            self._handle_client, self.proxy_host, self.proxy_port)

    async def _send_simple(self, writer, status: int, title: str,
                           detail: str) -> None:
        body = json.dumps({"detail": detail}, ensure_ascii=False).encode()
        head = (f"HTTP/1.1 {status} {title}\r\n"
                "Content-Type: application/json; charset=utf-8\r\n"
                f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n")
        writer.write(head.encode() + body)
        try:
            await writer.drain()
        except Exception:
            pass

    async def _handle_client(self, reader, writer) -> None:
        self._clients.add(writer)
        upstream_writer = None
        try:
            try:
                raw_head = await asyncio.wait_for(
                    reader.readuntil(b"\r\n\r\n"), 30)
            except Exception:
                return
            lines = raw_head.decode("iso-8859-1").split("\r\n")
            parts = lines[0].split(" ", 2)
            if len(parts) < 2:
                await self._send_simple(writer, 400, "Bad Request", "请求行无效")
                return
            method, target = parts[0].upper(), parts[1]
            headers: list[tuple[str, str]] = []
            hdict: dict[str, str] = {}
            for line in lines[1:]:
                if ":" in line:
                    k, v = line.split(":", 1)
                    headers.append((k.strip(), v.strip()))
                    hdict[k.strip().lower()] = v.strip()
            cookies = {}
            for pair in hdict.get("cookie", "").split(";"):
                if "=" in pair:
                    k, v = pair.split("=", 1)
                    cookies[k.strip()] = v.strip()
            if not _request_authed(cookies, hdict):
                await self._send_simple(
                    writer, 401, "Unauthorized",
                    "请先用管理密码登录工作台，或携带管理密钥")
                return
            if not await self._healthy_cached():
                await self._send_simple(
                    writer, 502, "Bad Gateway",
                    f"无限画布服务未就绪（{self.state}）："
                    f"{self.reason or self.last_error or '启动中'}；"
                    "旧画布（本地/兜底）在工作台 #/canvas")
                return
            path = urlsplit(target).path or "/"
            is_ws = hdict.get("upgrade", "").lower() == "websocket"
            accept_html = "text/html" in hdict.get("accept", "")
            ext = Path(path).suffix.lower()
            if (method == "GET" and not is_ws and accept_html
                    and not path.startswith(("/api/", "/mcp", "/events"))
                    and ext in ("", ".html")):
                await self._proxy_html(writer, target, hdict)
                return
            upstream_writer = await self._proxy_raw(
                reader, writer, method, target, headers, is_ws)
        except Exception:
            try:
                await self._send_simple(writer, 502, "Bad Gateway",
                                        "无限画布反代失败")
            except Exception:
                pass
        finally:
            self._clients.discard(writer)
            for w in (upstream_writer, writer):
                if w is not None:
                    try:
                        w.close()
                    except Exception:
                        pass

    def _rewrite_headers(self, headers, *, ws: bool,
                         html: bool = False) -> list[tuple[str, str]]:
        origin = f"http://127.0.0.1:{self.internal_port}"
        drop = {"host", "origin", "cookie", "authorization", "x-api-key",
                "proxy-connection", "proxy-authorization"}
        if not ws:
            drop |= {"connection", "keep-alive"}
        if html:
            drop |= {"accept-encoding", "if-none-match", "if-modified-since"}
        out = []
        for k, v in headers:
            lk = k.lower()
            if lk in drop:
                continue
            if lk == "referer":
                x = urlsplit(v)
                v = origin + (x.path or "/") + (
                    f"?{x.query}" if x.query else "")
            out.append((k, v))
        out.append(("Host", f"127.0.0.1:{self.internal_port}"))
        if any(k.lower() == "origin" for k, _ in headers) or ws:
            out.append(("Origin", origin))
        if html:
            out.append(("Accept-Encoding", "identity"))
        if not ws:
            out.append(("Connection", "close"))
        return out

    async def _proxy_html(self, writer, target: str, hdict: dict) -> None:
        """HTML 文档缓冲注入主题；其余流量不走这里。"""
        headers = dict(self._rewrite_headers(
            list(hdict.items()), ws=False, html=True))
        async with httpx.AsyncClient(timeout=30, follow_redirects=False, trust_env=False) as cli:
            r = await cli.get(
                f"http://127.0.0.1:{self.internal_port}{target}",
                headers=headers)
        body = r.content
        ctype = r.headers.get("content-type", "")
        if "text/html" in ctype and r.status_code == 200:
            body = inject_theme(body.decode("utf-8", "replace")).encode()
        skip = {"content-length", "content-encoding", "transfer-encoding",
                "connection", "keep-alive"}
        head = [f"HTTP/1.1 {r.status_code} {r.reason_phrase}"]
        head += [f"{k}: {v}" for k, v in r.headers.items()
                 if k.lower() not in skip]
        head += [f"Content-Length: {len(body)}", "Connection: close", "", ""]
        writer.write("\r\n".join(head).encode("iso-8859-1") + body)
        await writer.drain()

    async def _proxy_raw(self, reader, writer, method, target, headers,
                         is_ws):
        """原始透传：WS Upgrade / SSE / 上传下载都不缓冲（64K 块直通）。"""
        up_reader, up_writer = await asyncio.wait_for(
            asyncio.open_connection("127.0.0.1", self.internal_port), 10)
        new_headers = self._rewrite_headers(headers, ws=is_ws)
        head = [f"{method} {target} HTTP/1.1"]
        head += [f"{k}: {v}" for k, v in new_headers]
        head += ["", ""]
        up_writer.write("\r\n".join(head).encode("iso-8859-1"))
        await up_writer.drain()

        async def pump(src, dst):
            try:
                while True:
                    chunk = await src.read(65536)
                    if not chunk:
                        break
                    dst.write(chunk)
                    await dst.drain()
            except Exception:
                pass
            finally:
                try:
                    if dst.can_write_eof():
                        dst.write_eof()
                except Exception:
                    pass

        t1 = asyncio.create_task(pump(reader, up_writer))
        t2 = asyncio.create_task(pump(up_reader, writer))
        try:
            done, pending = await asyncio.wait(
                {t1, t2}, return_when=asyncio.FIRST_COMPLETED)
            # WS 长连接：任一方向断开即全关；普通请求上游 close 后收尾
            for t in pending:
                t.cancel()
            for t in pending:
                try:
                    await t
                except (asyncio.CancelledError, Exception):
                    pass
        finally:
            t1.cancel()
            t2.cancel()
        return up_writer


manager = CanvasProManager()
router = APIRouter()


def _authed(request: Request) -> bool:
    return _request_authed(dict(request.cookies),
                           {k.lower(): v for k, v in request.headers.items()})


@router.get("/api/canvas-pro/status")
async def canvas_pro_status(request: Request):
    if not _authed(request):
        return JSONResponse({"detail": "请先登录工作台"}, status_code=401)
    # 入口访问时用 shell 实际端口校准渠道 baseUrl（回环地址才对齐）
    if manager.healthy and request.url.port \
            and manager._preset_base != f"http://127.0.0.1:{request.url.port}/v1":
        await manager.ensure_channel(request.url.port)
    return manager.status(request)


@router.post("/api/canvas-pro/restart")
async def canvas_pro_restart(request: Request):
    if not _authed(request):
        return JSONResponse({"detail": "请先登录工作台"}, status_code=401)
    return await manager.restart()


@router.get("/canvas-pro", include_in_schema=False)
@router.get("/canvas-pro/", include_in_schema=False)
async def canvas_pro_page(request: Request):
    if not _authed(request):
        return RedirectResponse("/", status_code=302)
    page = WEB / "canvas-pro.html"
    if page.is_file():
        return FileResponse(page, media_type="text/html",
                            headers={"Cache-Control": "no-store"})
    return JSONResponse({"detail": "canvas-pro 入口页缺失"}, status_code=500)


# ---------- 同源根路径代理（https 域名下点开即达） ----------
# 画布拥有的根路径清单：页面路由 + API 前缀 + 静态目录。与工作台自有
# 路由核对无冲突（/mcp 是工作台 MCP，画布 MCP 走 18611 备用通道；
# /assets/icons/* 是工作台图标，优先本地文件）。
SAME_ORIGIN_PAGES = ("/create", "/canvas", "/assets", "/prompts",
                     "/skills", "/extensions")
SAME_ORIGIN_API = ("/api/storage", "/api/storage-inspection",
                   "/api/channels", "/api/models", "/api/plugins",
                   "/api/assets", "/api/workspace-config", "/api/network",
                   "/api/archive", "/api/tools")
SAME_ORIGIN_STATIC = ("/assets/", "/icons/", "/plugins/", "/agents/",
                      "/sponsors/", "/__plugin_modules__/")
SAME_ORIGIN_FILES = ("/logo.svg", "/config.js", "/plugin-files-sw.js")


def _upstream_headers(request: Request) -> dict:
    origin = f"http://127.0.0.1:{manager.internal_port}"
    drop = {"host", "origin", "cookie", "authorization", "x-api-key",
            "connection", "keep-alive", "content-length",
            "accept-encoding", "if-none-match", "if-modified-since"}
    out = {}
    for k, v in request.headers.items():
        lk = k.lower()
        if lk in drop:
            continue
        if lk == "referer":
            x = urlsplit(v)
            v = origin + (x.path or "/") + (f"?{x.query}" if x.query else "")
        out[k] = v
    out["Host"] = f"127.0.0.1:{manager.internal_port}"
    if "origin" in request.headers:
        out["Origin"] = origin
    out["Accept-Encoding"] = "identity"
    return out


async def _same_origin_proxy(request: Request, path: str):
    if not _authed(request):
        return JSONResponse(
            {"detail": "请先用管理密码登录工作台，或携带管理密钥"},
            status_code=401)
    if not await manager._healthy_cached():
        return JSONResponse(
            {"detail": f"无限画布服务未就绪（{manager.state}）："
                       f"{manager.reason or manager.last_error or '启动中'}"},
            status_code=502)
    target = path + (f"?{request.url.query}" if request.url.query else "")
    cli = httpx.AsyncClient(timeout=httpx.Timeout(30, read=600),
                            follow_redirects=False, trust_env=False)
    try:
        req = cli.build_request(
            request.method, f"http://127.0.0.1:{manager.internal_port}{target}",
            headers=_upstream_headers(request),
            content=request.stream())
        r = await cli.send(req, stream=True)
    except Exception as e:
        await cli.aclose()
        return JSONResponse({"detail": f"无限画布反代失败：{e}"},
                            status_code=502)
    skip = {"content-length", "content-encoding", "transfer-encoding",
            "connection", "keep-alive"}
    headers = {k: v for k, v in r.headers.items() if k.lower() not in skip}
    if "text/html" in r.headers.get("content-type", "") \
            and r.status_code == 200:
        body = inject_theme((await r.aread()).decode("utf-8", "replace"))
        await r.aclose()
        await cli.aclose()
        return StreamingResponse(
            iter([body.encode()]), status_code=r.status_code,
            headers=headers, media_type="text/html; charset=utf-8")
    return StreamingResponse(
        r.aiter_bytes(65536), status_code=r.status_code, headers=headers,
        background=BackgroundTask(_close_upstream, r, cli))


async def _close_upstream(r, cli) -> None:
    try:
        await r.aclose()
    finally:
        await cli.aclose()


def _register_same_origin() -> None:
    methods = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]

    async def page(request: Request, rest: str = ""):
        path = request.url.path
        local = (WEB / path.lstrip("/")).resolve()
        if local.is_file() and str(local).startswith(str(WEB.resolve())):
            return FileResponse(local)  # /assets/icons/* 等工作台静态优先
        if path == "/canvas" and request.query_params.get("embed"):
            return FileResponse(WEB / "canvas.html", media_type="text/html",
                                headers={"Cache-Control": "no-store"})
        return await _same_origin_proxy(request, path)

    async def api(request: Request, rest: str = ""):
        return await _same_origin_proxy(request, request.url.path)

    async def static(request: Request, rest: str = ""):
        path = request.url.path
        local = (WEB / path.lstrip("/")).resolve()
        if local.is_file() and str(local).startswith(str(WEB.resolve())):
            return FileResponse(local)  # 工作台自有静态（如 icons）优先
        return await _same_origin_proxy(request, path)

    for base in SAME_ORIGIN_PAGES:
        router.add_api_route(base, page, methods=["GET", "HEAD"],
                             include_in_schema=False)
        router.add_api_route(base + "/{rest:path}", page,
                             methods=["GET", "HEAD", "POST"],
                             include_in_schema=False)
    for base in SAME_ORIGIN_API:
        router.add_api_route(base, api, methods=methods,
                             include_in_schema=False)
        router.add_api_route(base + "/{rest:path}", api, methods=methods,
                             include_in_schema=False)
    for base in SAME_ORIGIN_STATIC:
        router.add_api_route(base + "{rest:path}", static,
                             methods=["GET", "HEAD"],
                             include_in_schema=False)
    for f in SAME_ORIGIN_FILES:
        router.add_api_route(f, static, methods=["GET", "HEAD"],
                             include_in_schema=False)


_register_same_origin()


async def _ws_proxy(websocket: WebSocket, path: str) -> None:
    cookies = dict(websocket.cookies)
    headers = {k.lower(): v for k, v in websocket.headers.items()}
    if not _request_authed(cookies, headers):
        await websocket.close(code=4401)
        return
    if not await manager._healthy_cached():
        await websocket.close(code=4502)
        return
    import websockets
    origin = f"http://127.0.0.1:{manager.internal_port}"
    query = websocket.url.query
    url = (f"ws://127.0.0.1:{manager.internal_port}{path}"
           + (f"?{query}" if query else ""))
    try:
        upstream = await websockets.connect(
            url, additional_headers={"Origin": origin},
            max_size=None, open_timeout=10)
    except Exception:
        await websocket.close(code=4502)
        return
    await websocket.accept()

    async def client_to_upstream():
        try:
            while True:
                msg = await websocket.receive()
                if msg["type"] == "websocket.disconnect":
                    break
                if msg.get("bytes") is not None:
                    await upstream.send(msg["bytes"])
                elif msg.get("text") is not None:
                    await upstream.send(msg["text"])
        except Exception:
            pass

    async def upstream_to_client():
        try:
            async for msg in upstream:
                if isinstance(msg, bytes):
                    await websocket.send_bytes(msg)
                else:
                    await websocket.send_text(msg)
        except Exception:
            pass

    tasks = [asyncio.create_task(client_to_upstream()),
             asyncio.create_task(upstream_to_client())]
    try:
        done, pending = await asyncio.wait(
            tasks, return_when=asyncio.FIRST_COMPLETED)
        for t in pending:
            t.cancel()
    finally:
        for t in tasks:
            t.cancel()
        try:
            await upstream.close()
        except Exception:
            pass
        try:
            await websocket.close()
        except Exception:
            pass


@router.websocket("/events")
async def canvas_events_ws(websocket: WebSocket):
    await _ws_proxy(websocket, "/events")


@router.websocket("/api/storage/events")
async def canvas_storage_events_ws(websocket: WebSocket):
    await _ws_proxy(websocket, "/api/storage/events")


async def startup() -> None:
    """shell 启动钩子：后台拉起，不阻塞 shell 本体。"""
    asyncio.get_running_loop().create_task(manager.start())


async def shutdown() -> None:
    await manager.stop()
