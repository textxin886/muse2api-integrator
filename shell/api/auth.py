"""通用管理密码：只拦工作台页面与 shell /api/*，不影响 /v1 API 调用。

- 首次进入首页无密码时强制设置（data/auth.json，只存 PBKDF2 哈希，600 权限）
- 登录发 HttpOnly Cookie 会话（data/auth-sessions.json 只存令牌哈希）
- 记住密码：30 天会话；不记住：浏览器会话 Cookie，服务端 12 小时过期
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
import time
from pathlib import Path

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse, RedirectResponse

ROOT = Path(__file__).resolve().parents[2]
AUTH_FILE = ROOT / "data" / "auth.json"
SESSION_FILE = ROOT / "data" / "auth-sessions.json"
COOKIE = "wb_session"
REMEMBER_TTL = 30 * 86400
SESSION_TTL = 12 * 3600


def _load(p: Path) -> dict:
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _save(p: Path, data: dict):
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, p)


def has_password() -> bool:
    return bool(_load(AUTH_FILE).get("hash"))


def _hash(pw: str, salt: str) -> str:
    return hashlib.pbkdf2_hmac("sha256", pw.encode(), bytes.fromhex(salt),
                               200_000).hex()


def set_password(pw: str):
    salt = secrets.token_hex(16)
    _save(AUTH_FILE, {"salt": salt, "hash": _hash(pw, salt),
                      "created_at": int(time.time())})


def verify(pw: str) -> bool:
    d = _load(AUTH_FILE)
    if not d.get("hash") or not pw:
        return False
    return hmac.compare_digest(_hash(pw, d["salt"]), d["hash"])


def _token_hash(tok: str) -> str:
    return hashlib.sha256(tok.encode()).hexdigest()


def create_session(remember: bool) -> tuple[str, int]:
    tok = secrets.token_urlsafe(32)
    ttl = REMEMBER_TTL if remember else SESSION_TTL
    now = int(time.time())
    sessions = {k: v for k, v in _load(SESSION_FILE).items()
                if isinstance(v, dict) and v.get("exp", 0) > now}
    sessions[_token_hash(tok)] = {"exp": now + ttl, "remember": bool(remember)}
    _save(SESSION_FILE, sessions)
    return tok, ttl


def destroy_session(request: Request):
    tok = request.cookies.get(COOKIE, "")
    if tok:
        sessions = _load(SESSION_FILE)
        sessions.pop(_token_hash(tok), None)
        _save(SESSION_FILE, sessions)


def is_authed(request: Request) -> bool:
    tok = request.cookies.get(COOKIE, "")
    if not tok:
        return False
    s = _load(SESSION_FILE).get(_token_hash(tok))
    return bool(s and s.get("exp", 0) > time.time())


def _set_cookie(resp, request: Request, tok: str, ttl: int, remember: bool):
    secure = (request.headers.get("x-forwarded-proto") == "https"
              or request.url.scheme == "https")
    resp.set_cookie(COOKIE, tok, max_age=ttl if remember else None,
                    httponly=True, samesite="lax", secure=secure, path="/")
    return resp


def _check_pw_len(pw: str):
    if not pw:
        raise HTTPException(400, "管理密码不能为空")


async def status(request: Request):
    return {"has_password": has_password(), "authed": is_authed(request)}


async def setup(body: dict, request: Request):
    if has_password():
        raise HTTPException(409, "管理密码已设置，请直接登录")
    pw = str((body or {}).get("password") or "")
    _check_pw_len(pw)
    set_password(pw)
    tok, ttl = create_session(bool(body.get("remember", True)))
    return _set_cookie(JSONResponse({"ok": True}), request, tok, ttl,
                       bool(body.get("remember", True)))


async def login(body: dict, request: Request):
    if not has_password():
        raise HTTPException(409, "尚未设置管理密码，请先设置")
    if not verify(str((body or {}).get("password") or "")):
        raise HTTPException(401, "管理密码不正确")
    remember = bool(body.get("remember"))
    tok, ttl = create_session(remember)
    return _set_cookie(JSONResponse({"ok": True}), request, tok, ttl, remember)


async def logout(request: Request):
    destroy_session(request)
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(COOKIE, path="/")
    return resp


async def change(body: dict, request: Request):
    if not is_authed(request):
        raise HTTPException(401, "请先登录")
    if not verify(str((body or {}).get("old") or "")):
        raise HTTPException(401, "原管理密码不正确")
    new = str(body.get("new") or "")
    _check_pw_len(new)
    set_password(new)
    _save(SESSION_FILE, {})  # 改密后旧会话全失效，重新发当前会话
    tok, ttl = create_session(True)
    return _set_cookie(JSONResponse({"ok": True}), request, tok, ttl, True)


# 不拦的路径：登录相关 + 健康检查；/v1、/admin、/healthz 本就不走 /api
PUBLIC = {"/api/auth/status", "/api/auth/setup", "/api/auth/login",
          "/api/auth/logout", "/api/auth/reset-password", "/api/health"}


def _api_key_ok(request: Request) -> bool:
    """登录器 exe 等程序带管理密钥调 /admin/* 接口，不走浏览器登录。"""
    key = os.environ.get("MUSE2API_KEY", "") or os.environ.get("UPSTREAM_API_KEY", "")
    if not key:
        try:
            for line in (ROOT / ".env").read_text(
                    encoding="utf-8", errors="ignore").splitlines():
                if line.split("=", 1)[0].strip() == "MUSE2API_KEY" and "=" in line:
                    key = line.split("=", 1)[1].strip().strip('"').strip("'")
        except OSError:
            pass
    given = request.headers.get("authorization", "").removeprefix("Bearer ").strip() \
        or request.headers.get("x-api-key", "")
    return bool(key and given and hmac.compare_digest(given, key))


# 无限画布同源代理的 API 前缀（与 canvas_pro.SAME_ORIGIN_API 一致）：
# 登录会话或管理密钥任一可进，canvas_pro 内部再验一次。
CANVAS_API_PREFIXES = ("/api/storage", "/api/storage-inspection",
                       "/api/channels", "/api/models", "/api/plugins",
                       "/api/assets", "/api/workspace-config",
                       "/api/network", "/api/archive", "/api/tools",
                       "/api/canvas-pro/")


async def guard(request: Request, call_next):
    path = request.url.path
    if path.startswith("/api/") and path not in PUBLIC:
        if not has_password():
            return JSONResponse({"detail": "请先设置管理密码"}, status_code=401)
        if not is_authed(request) and not (
                path.startswith(CANVAS_API_PREFIXES)
                and _api_key_ok(request)):
            return JSONResponse({"detail": "请先登录工作台"}, status_code=401)
    if path == "/admin" or path.startswith("/admin/"):
        # 上游管理面板也必须先用通用管理密码登录工作台；
        # 程序带管理密钥调接口（登录器同步账号）不受影响。
        if not is_authed(request) and not _api_key_ok(request):
            if request.method == "GET" and "text/html" in request.headers.get("accept", ""):
                return RedirectResponse("/", status_code=302)
            return JSONResponse(
                {"detail": "请先用管理密码登录工作台"}, status_code=401)
    return await call_next(request)


async def reset_password_local(body: dict, request: Request):
    """忘记管理密码：只能在本机重置（远程一律拒绝）。"""
    fwd = (request.headers.get("x-forwarded-for") or "").split(",")[0].strip()
    client_ip = fwd or (request.client.host if request.client else "")
    if client_ip not in ("127.0.0.1", "::1"):
        raise HTTPException(
            403, "忘记管理密码只能在本机重置：服务器上运行 "
                 "python launcher/reset_password.py，或删 data/auth.json 后重启重新设置")
    new = str((body or {}).get("new") or "")
    _check_pw_len(new)
    set_password(new)
    _save(SESSION_FILE, {})
    return {"ok": True, "note": "管理密码已重置，请用新密码登录"}
