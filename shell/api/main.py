"""我们的后端：只调 adapter，对页面提供 /api/*，静态托管 ../web。

运行：cd shell && uvicorn api.main:app --host 127.0.0.1 --port 18620
环境：UPSTREAM_BASE_URL / UPSTREAM_API_KEY（见 adapter）。
"""
from __future__ import annotations

import asyncio
import json
import hmac
import os
import secrets
import time
from pathlib import Path

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, RedirectResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from starlette.background import BackgroundTask

from adapter import Muse2APIAdapter, UpstreamError
from api import cleanup, kernels

ROOT = Path(__file__).resolve().parents[2]          # integrator/
LEDGER = ROOT / "data" / "ledger.json"
CANVAS = ROOT / "data" / "canvas.json"
SKILLS = ROOT / "skills"
WEB = Path(__file__).resolve().parents[1] / "web"

app = FastAPI(title="muse2api-shell")


@app.on_event("startup")
async def _cleanup_daily():
    asyncio.get_running_loop().create_task(cleanup.daily_loop())
adapter = Muse2APIAdapter()


def _wrap(coro):
    async def run():
        try:
            return await coro
        except UpstreamError as e:
            raise HTTPException(e.status, str(e))
    return run()


class Member(BaseModel):
    name: str
    role: str = ""


class GroupChat(BaseModel):
    members: list[Member]
    message: str
    history: list[dict] = []


class SingleChat(BaseModel):
    member: Member
    message: str
    history: list[dict] = []


def _member_messages(m: Member, history: list[dict], message: str) -> list[dict]:
    msgs = [{"role": "system",
             "content": f"你是群成员「{m.name}」。{m.role}".strip()}]
    msgs += history
    msgs.append({"role": "user", "content": message})
    return msgs


def _reply_text(resp: dict) -> str:
    try:
        return resp["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError):
        return json.dumps(resp, ensure_ascii=False)[:2000]


@app.get("/api/health")
async def health():
    return {"shell": "ok", "upstream": await _wrap(adapter.healthz())}


@app.get("/api/accounts")
async def accounts():
    return {"accounts": await _wrap(adapter.list_accounts())}


@app.post("/api/accounts/{aid}/test")
async def account_test(aid: str):
    return await _wrap(adapter.test_account(aid))


@app.post("/api/accounts/{aid}/quota")
async def account_quota(aid: str):
    return await _wrap(adapter.refresh_quota(aid))


# ---- 账号管理 / 任务 / 媒体 / 设置（服务端带密钥调 upstream，前端不带钥） ----

@app.post("/api/accounts")
async def account_add(body: dict):
    g = _global_proxy()
    if g and not body.get("proxy"):
        body = {**body, "proxy": {"server": g}}
    return await _wrap(adapter.add_account(body))


# ---- 全局代理：账号池默认代理（非服务器全局），新账号默认绑，可批量应用/清空 ----
PROXY_FILE = ROOT / "data" / "proxy.json"


def _global_proxy() -> str:
    try:
        return str(json.loads(PROXY_FILE.read_text(encoding="utf-8")).get("global") or "")
    except Exception:
        return ""


def _mask_proxy(u: str) -> str:
    if not u:
        return ""
    try:
        from urllib.parse import urlsplit
        x = urlsplit(u)
        host = x.hostname or ""
        port = f":{x.port}" if x.port else ""
        auth = f"{x.username}:***@" if x.username else ""
        return f"{x.scheme}://{auth}{host}{port}"
    except Exception:
        return "***"


@app.get("/api/proxy")
async def proxy_get():
    g = _global_proxy()
    return {"has_global": bool(g), "global_masked": _mask_proxy(g)}


@app.put("/api/proxy")
async def proxy_put(body: dict):
    val = str((body or {}).get("global") or "").strip()
    PROXY_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = PROXY_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps({"global": val}, ensure_ascii=False), encoding="utf-8")
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, PROXY_FILE)
    return {"ok": True, "has_global": bool(val), "global_masked": _mask_proxy(val)}


@app.post("/api/proxy/apply")
async def proxy_apply(body: dict | None = None):
    """把全局代理批量应用到全部（或指定 ids）账号。"""
    g = _global_proxy()
    if not g:
        raise HTTPException(400, "尚未设置全局代理")
    ids = (body or {}).get("ids")
    accts = await _wrap(adapter.list_accounts())
    if isinstance(accts, dict):
        accts = accts.get("accounts") or []
    done, failed = 0, []
    for a in accts:
        aid = a.get("id")
        if ids and aid not in ids:
            continue
        try:
            await adapter.patch_account(aid, {"proxy": {"server": g}})
            done += 1
        except Exception as e:
            failed.append({"id": aid, "error": str(e)[:200]})
    return {"ok": True, "applied": done, "failed": failed}


@app.post("/api/proxy/clear-accounts")
async def proxy_clear_accounts(body: dict | None = None):
    """批量清空账号代理（全部或指定 ids），不动全局代理设置。"""
    ids = (body or {}).get("ids")
    accts = await _wrap(adapter.list_accounts())
    if isinstance(accts, dict):
        accts = accts.get("accounts") or []
    done, failed = 0, []
    for a in accts:
        aid = a.get("id")
        if ids and aid not in ids:
            continue
        try:
            await adapter.patch_account(aid, {"proxy": None})
            done += 1
        except Exception as e:
            failed.append({"id": aid, "error": str(e)[:200]})
    return {"ok": True, "cleared": done, "failed": failed}


@app.patch("/api/accounts/{aid}")
async def account_patch(aid: str, body: dict):
    return await _wrap(adapter.patch_account(aid, body))


@app.delete("/api/accounts/{aid}")
async def account_delete(aid: str):
    return await _wrap(adapter.delete_account(aid))


@app.post("/api/accounts/{aid}/clear-cooldown")
async def account_clear_cooldown(aid: str):
    return await _wrap(adapter.clear_cooldown(aid))


@app.post("/api/accounts/keepalive")
async def accounts_keepalive():
    return await _wrap(adapter.keepalive())


@app.get("/api/status")
async def status():
    return await _wrap(adapter.status())


@app.get("/api/tasks")
async def tasks(limit: int = 50):
    return await _wrap(adapter.list_tasks(limit))


@app.delete("/api/tasks/{tid}")
async def task_delete(tid: str):
    return await _wrap(adapter.delete_task(tid))


@app.post("/api/tasks/clear")
async def tasks_clear(body: dict | None = None):
    return await _wrap(adapter.clear_tasks(int((body or {}).get("keep") or 0)))


@app.get("/api/media")
async def media():
    return await _wrap(adapter.list_media())


@app.post("/api/media/delete")
async def media_delete(body: dict):
    return await _wrap(adapter.delete_media(body.get("names") or []))


# 系统设置：只读改 .env 白名单安全项，密钥永不回显，改后需重启生效
ENV_FILE = ROOT / ".env"
SETTING_KEYS = {
    "MUSE2API_CONCURRENCY": "并发数",
    "MUSE2API_CHAT_TIMEOUT": "聊天超时(秒)",
    "MUSE2API_IMAGE_TIMEOUT": "生图超时(秒)",
    "MUSE2API_VIDEO_TIMEOUT": "生视频超时(秒)",
    "MUSE2API_MEDIA_RETENTION_DAYS": "媒体保留天数(0永久)",
    "CLEANUP_ENABLED": "旁聊清理开关(1/0)",
    "CLEANUP_INTERVAL_HOURS": "清理间隔(小时)",
}


def _read_env() -> dict:
    out = {}
    if ENV_FILE.is_file():
        for line in ENV_FILE.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                out[k.strip()] = v.strip().strip('"').strip("'")
    return out


@app.get("/api/settings")
async def settings_get():
    env = _read_env()
    return {"settings": [{"key": k, "label": v,
                          "value": env.get(k, os.environ.get(k, ""))}
                         for k, v in SETTING_KEYS.items()],
            "queue": await _wrap(adapter.queue_settings())}


@app.post("/api/settings/reveal-key")
async def settings_reveal_key(body: dict):
    """查看管理密钥：必须输入当前密钥验证通过才回显。"""
    real = os.environ.get("UPSTREAM_API_KEY", "") or _read_env().get("MUSE2API_KEY", "")
    given = str((body or {}).get("key") or "")
    if not real or not hmac.compare_digest(given, real):
        raise HTTPException(401, "当前密钥不正确")
    return {"ok": True, "key": real}


@app.post("/api/settings/reset-key")
async def settings_reset_key(body: dict, request: Request):
    """重置管理密钥：生成新密钥写 .env，重启后生效，旧密钥失效。

    忘了旧密钥时用；须输入 RESET 确认。注意：能打开工作台的人即可重置，
    公网部署请给工作台加访问控制。
    """
    fwd = (request.headers.get("x-forwarded-for") or "").split(",")[0].strip()
    client_ip = fwd or (request.client.host if request.client else "")
    if client_ip not in ("127.0.0.1", "::1"):
        raise HTTPException(403, "重置密钥只能在本机操作；远程部署请改服务器 .env 的 MUSE2API_KEY 后重启")
    if str((body or {}).get("confirm") or "") != "RESET":
        raise HTTPException(400, "请输入 RESET 确认重置")
    new_key = "m2a_" + secrets.token_urlsafe(32)
    lines = ENV_FILE.read_text(encoding="utf-8", errors="ignore").splitlines() \
        if ENV_FILE.is_file() else []
    seen = False
    for i, line in enumerate(lines):
        if "=" in line and line.split("=", 1)[0].strip() == "MUSE2API_KEY":
            lines[i] = f"MUSE2API_KEY={new_key}"; seen = True
    if not seen:
        lines.append(f"MUSE2API_KEY={new_key}")
    ENV_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = ENV_FILE.with_suffix(".tmp")
    tmp.write_text("\n".join(lines) + "\n", encoding="utf-8")
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, ENV_FILE)
    return {"ok": True, "key": new_key,
            "note": "新密钥已写入 .env，重启服务后生效，旧密钥随即失效"}


@app.put("/api/settings")
async def settings_put(body: dict):
    vals = {k: str(v) for k, v in (body.get("settings") or {}).items()
            if k in SETTING_KEYS}
    if vals:
        lines = ENV_FILE.read_text(encoding="utf-8", errors="ignore").splitlines()             if ENV_FILE.is_file() else []
        seen = set()
        for i, line in enumerate(lines):
            k = line.split("=", 1)[0].strip() if "=" in line else ""
            if k in vals:
                lines[i] = f"{k}={vals[k]}"; seen.add(k)
        for k, v in vals.items():
            if k not in seen:
                lines.append(f"{k}={v}")
        ENV_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = ENV_FILE.with_suffix(".tmp")
        tmp.write_text("\n".join(lines) + "\n", encoding="utf-8")
        os.replace(tmp, ENV_FILE)
    if body.get("queue"):
        await _wrap(adapter.save_queue_settings(body["queue"]))
    return {"ok": True, "saved": list(vals), "note": "重启服务后生效"}


@app.post("/api/chat")
async def group_chat(body: GroupChat):
    cleanup.maybe_check()
    async def one(m: Member) -> dict:
        try:
            resp = await adapter.chat(
                _member_messages(m, body.history, body.message))
            return {"name": m.name, "reply": _reply_text(resp)}
        except Exception as e:  # 单成员失败不拖垮全群
            return {"name": m.name, "error": str(e)[:300]}
    return {"replies": await asyncio.gather(*(one(m) for m in body.members))}


@app.post("/api/chat/single")
async def single_chat(body: SingleChat):
    cleanup.maybe_check()
    resp = await _wrap(adapter.chat(
        _member_messages(body.member, body.history, body.message)))
    return {"name": body.member.name, "reply": _reply_text(resp)}


@app.get("/api/skills")
async def skills():
    out = []
    if SKILLS.is_dir():
        for p in sorted(SKILLS.glob("*/skill.json")):
            if p.parent.name.startswith("_"):
                continue
            try:
                out.append(json.loads(p.read_text(encoding="utf-8")))
            except (OSError, json.JSONDecodeError):
                continue
    return {"skills": out}


@app.get("/api/ledger")
async def get_ledger():
    if LEDGER.is_file():
        return json.loads(LEDGER.read_text(encoding="utf-8"))
    return {"notes": "", "projects": []}


@app.put("/api/ledger")
async def put_ledger(body: dict):
    LEDGER.parent.mkdir(parents=True, exist_ok=True)
    tmp = LEDGER.with_suffix(".tmp")
    tmp.write_text(json.dumps(body, ensure_ascii=False, indent=2),
                   encoding="utf-8")
    os.replace(tmp, LEDGER)
    return {"ok": True}


# ---- 旁聊清理任务：每天/调用触发，一天最多一次 ----

@app.get("/api/cleanup/status")
async def cleanup_status():
    return cleanup.status()


@app.get("/api/cleanup/list")
async def cleanup_list():
    return await cleanup.list_chats()


@app.post("/api/cleanup/run")
async def cleanup_run(body: dict | None = None):
    return await cleanup.run_cleanup("manual", force=bool((body or {}).get("force", True)))


# ---- 画布：提示词→首帧→视频，只调 adapter ----

class CanvasImage(BaseModel):
    prompt: str
    refs: list[str] = []


class CanvasVideo(BaseModel):
    prompt: str
    first_frame: str | None = None


@app.post("/api/canvas/image")
async def canvas_image(body: CanvasImage):
    return await _wrap(adapter.generate_image(body.prompt, body.refs or None))


@app.post("/api/canvas/video")
async def canvas_video(body: CanvasVideo):
    return await _wrap(adapter.generate_video(body.prompt, body.first_frame))


@app.get("/api/canvas/task/{task_id}")
async def canvas_task(task_id: str):
    return await _wrap(adapter.poll_task(task_id))


@app.get("/api/canvas/workflow")
async def get_workflow():
    if CANVAS.is_file():
        return json.loads(CANVAS.read_text(encoding="utf-8"))
    return {"nodes": [], "edges": []}


@app.put("/api/canvas/workflow")
async def put_workflow(body: dict):
    CANVAS.parent.mkdir(parents=True, exist_ok=True)
    tmp = CANVAS.with_suffix(".tmp")
    tmp.write_text(json.dumps(body, ensure_ascii=False, indent=2),
                   encoding="utf-8")
    os.replace(tmp, CANVAS)
    return {"ok": True}



# ---- 本体更新检测：查 GitHub 最新 Release 与本地 VERSION 比对（缓存1小时）----
_update_cache = {"ts": 0, "data": None}

def _ver_tuple(v: str):
    return tuple(int(x) if x.isdigit() else 0
                 for x in v.strip().lstrip("v").split(".")[:3])

@app.get("/api/update/check")
async def update_check(force: bool = False):
    cur = "0.0.0"
    vf = ROOT / "VERSION"
    if vf.is_file():
        cur = vf.read_text(encoding="utf-8").strip() or cur
    now = time.time()
    if not force and _update_cache["data"] and now - _update_cache["ts"] < 3600:
        return {**_update_cache["data"], "current": cur,
                "has_update": _ver_tuple(_update_cache["data"].get("latest", cur)) > _ver_tuple(cur)}
    data = {"current": cur, "latest": cur, "has_update": False,
            "name": "", "notes": "", "url": "https://github.com/textxin886/muse2api-integrator/releases",
            "assets": [], "published_at": "", "error": ""}
    try:
        async with httpx.AsyncClient(timeout=10, follow_redirects=True) as c:
            r = await c.get("https://api.github.com/repos/textxin886/muse2api-integrator/releases/latest",
                            headers={"Accept": "application/vnd.github+json",
                                     "User-Agent": "muse2api-integrator"})
        if r.status_code == 200:
            j = r.json()
            latest = (j.get("tag_name") or cur).lstrip("v")
            data.update(latest=latest, name=j.get("name") or latest,
                        notes=(j.get("body") or "")[:4000],
                        url=j.get("html_url") or data["url"],
                        published_at=j.get("published_at") or "",
                        assets=[{"name": a.get("name"), "url": a.get("browser_download_url"),
                                 "size": a.get("size")} for a in j.get("assets", [])],
                        has_update=_ver_tuple(latest) > _ver_tuple(cur))
        elif r.status_code == 404:
            data["error"] = "暂无 Release"
        else:
            data["error"] = f"GitHub HTTP {r.status_code}"
    except Exception as e:
        data["error"] = str(e)[:200]
    _update_cache.update(ts=now, data=data)
    return data

# ---- 内核管理：kernels/ 清单驱动，下载/检测/更新由用户在面板触发 ----

@app.get("/api/kernels")
async def kernels_list():
    return kernels.list_kernels()


@app.post("/api/kernels/update-all")
async def kernels_update_all():
    try:
        return await kernels.update_all()
    except Exception as e:
        raise HTTPException(502, f"批量更新失败: {e}")


@app.post("/api/kernels/{kid}/check")
async def kernels_check(kid: str):
    try:
        return await kernels.check(kid)
    except KeyError:
        raise HTTPException(404, "内核不存在")
    except Exception as e:
        raise HTTPException(502, f"检测失败: {e}")


@app.post("/api/kernels/{kid}/download")
async def kernels_download(kid: str):
    try:
        return await kernels.download(kid)
    except KeyError:
        raise HTTPException(404, "内核不存在")
    except Exception as e:
        raise HTTPException(502, f"下载失败: {e}")


@app.post("/api/kernels/{kid}/update")
async def kernels_update(kid: str):
    try:
        return await kernels.update(kid)
    except KeyError:
        raise HTTPException(404, "内核不存在")
    except Exception as e:
        raise HTTPException(502, f"更新失败: {e}")


# ---- 登录器下载：zip 内 config 含代理凭据，必须管理密钥校验，不走静态目录 ----
DOWNLOADS = ROOT / "data" / "downloads"


@app.get("/api/downloads/account-login")
async def download_account_login(request: Request):
    key = os.environ.get("UPSTREAM_API_KEY", "") or _read_env().get("MUSE2API_KEY", "")
    given = request.headers.get("authorization", "").removeprefix("Bearer ").strip() \
        or request.headers.get("x-api-key", "")
    if not key or given != key:
        raise HTTPException(401, "需要管理密钥才能下载登录器")
    f = DOWNLOADS / "Muse账号登录器.zip"
    if not f.is_file():
        raise HTTPException(404, "登录器文件不在服务器上")
    return FileResponse(f, filename="Muse账号登录器.zip",
                        media_type="application/zip")


# ---- 反向代理：上游路径透传到内部端口（合并单项目部署） ----
# shell 对外 18610，upstream 只绑 127.0.0.1:18611。
UPSTREAM = os.environ.get("UPSTREAM_BASE_URL", "http://127.0.0.1:18611").rstrip("/")
_HOP = {"host", "content-length", "transfer-encoding", "connection",
        "keep-alive", "proxy-authenticate", "proxy-authorization",
        "te", "trailer", "upgrade"}


async def _proxy(request: Request, path: str):
    url = f"{UPSTREAM}/{path}"
    headers = {k: v for k, v in request.headers.items()
               if k.lower() not in _HOP}
    client = httpx.AsyncClient(trust_env=False, timeout=httpx.Timeout(600.0, connect=10.0))
    body_bytes = await request.body()
    if request.method == "POST" and path == "admin/accounts":
        g = _global_proxy()
        if g:
            try:
                j = json.loads(body_bytes or b"{}")
                if isinstance(j, dict) and not j.get("proxy"):
                    j["proxy"] = {"server": g}
                    body_bytes = json.dumps(j).encode()
            except Exception:
                pass
    req = client.build_request(
        request.method, url, headers=headers,
        params=request.query_params,
        content=body_bytes)
    try:
        resp = await client.send(req, stream=True)
    except httpx.HTTPError as e:
        await client.aclose()
        raise HTTPException(502, f"upstream 不可达: {e}")
    resp_headers = {k: v for k, v in resp.headers.items()
                    if k.lower() not in _HOP}
    return StreamingResponse(
        resp.aiter_raw(), status_code=resp.status_code,
        headers=resp_headers,
        background=BackgroundTask(_close_proxy, resp, client))


async def _close_proxy(resp, client):
    await resp.aclose()
    await client.aclose()


@app.api_route("/admin", methods=["GET", "POST", "PUT", "PATCH", "DELETE"])
async def proxy_admin_root(request: Request):
    return await _proxy(request, "admin")


@app.api_route("/admin/{path:path}",
               methods=["GET", "POST", "PUT", "PATCH", "DELETE"])
async def proxy_admin(request: Request, path: str):
    return await _proxy(request, f"admin/{path}")


@app.api_route("/v1/{path:path}",
               methods=["GET", "POST", "PUT", "PATCH", "DELETE"])
async def proxy_v1(request: Request, path: str):
    cleanup.maybe_check()
    return await _proxy(request, f"v1/{path}")


@app.get("/healthz")
async def proxy_healthz(request: Request):
    return await _proxy(request, "healthz")


@app.get("/readyz")
async def proxy_readyz(request: Request):
    return await _proxy(request, "readyz")


# 画布不再做独立单页：直达 /canvas.html 跳回工作台侧边栏画布页，
# 只有工作台 iframe 带 ?embed=1 时才真正吐出 canvas.html 本体。
@app.get("/canvas.html")
@app.get("/canvas")
async def canvas_page(request: Request):
    if request.query_params.get("embed"):
        return FileResponse(WEB / "canvas.html", media_type="text/html")
    return RedirectResponse("/#canvas", status_code=302)


if WEB.is_dir():
    app.mount("/", StaticFiles(directory=WEB, html=True), name="web")
