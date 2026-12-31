"""我们的后端：全自研，协议直连内核 + 自有账号池，无上游无头内核。

运行：cd shell && uvicorn api.main:app --host 127.0.0.1 --port 18610
"""
from __future__ import annotations

import asyncio
import json
import hmac
import os
import secrets
import time
import uuid
from pathlib import Path

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, RedirectResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from starlette.background import BackgroundTask

from api import accounts as account_pool, agnes, auth, canvas_pro, cleanup, console, proxy_test, self_update
from api.openai_api import router as openai_router
from api.mcp_bridge import router as mcp_router, localize_media
from api import perf, protocol_kernel, scheduler

ROOT = Path(__file__).resolve().parents[2]          # integrator/
LEDGER = ROOT / "data" / "ledger.json"
CANVAS = ROOT / "data" / "canvas.json"
WEB = Path(__file__).resolve().parents[1] / "web"

app = FastAPI(title="muse2api-shell")


@app.exception_handler(account_pool.AccountNotFound)
async def _acct_not_found(request: Request, exc: Exception):
    from fastapi.responses import JSONResponse
    return JSONResponse({"detail": str(exc) or "账号不存在"}, status_code=404)


@app.exception_handler(account_pool.AccountError)
async def _acct_error(request: Request, exc: Exception):
    from fastapi.responses import JSONResponse
    return JSONResponse({"detail": str(exc)[:300]}, status_code=400)
app.middleware("http")(auth.guard)  # 工作台登录拦截；/v1 API 调用不受影响
app.add_middleware(perf.PerfMiddleware)  # 静态不缓存+gzip（最外层）


@app.get("/api/auth/status")
async def auth_status(request: Request):
    return await auth.status(request)


@app.post("/api/auth/setup")
async def auth_setup(body: dict, request: Request):
    return await auth.setup(body, request)


@app.post("/api/auth/login")
async def auth_login(body: dict, request: Request):
    return await auth.login(body, request)


@app.post("/api/auth/logout")
async def auth_logout(request: Request):
    return await auth.logout(request)


@app.post("/api/auth/reset-password")
async def auth_reset_password(body: dict, request: Request):
    return await auth.reset_password_local(body, request)


@app.post("/api/auth/change")
async def auth_change(body: dict, request: Request):
    return await auth.change(body, request)


@app.on_event("startup")
async def _cleanup_daily():
    asyncio.get_running_loop().create_task(cleanup.daily_loop())
pool = account_pool.get_default_pool()
app.include_router(openai_router)
app.include_router(mcp_router)  # 本地 MCP：POST /mcp（Bearer 管理密钥）
app.include_router(canvas_pro.router)  # 无限画布入口/状态（本体走独立端口鉴权反代）


@app.on_event("startup")
async def _canvas_pro_startup():
    await canvas_pro.startup()  # 后台拉起 canvas 子进程，不阻塞 shell


@app.on_event("shutdown")
async def _canvas_pro_shutdown():
    await canvas_pro.shutdown()


async def _wrap(coro):
    try:
        return await coro
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(502, str(e)[:300])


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
    return {"shell": "ok", "kernel": "protocol",
            "accounts": len(pool.list_accounts())}


@app.get("/api/accounts")
async def accounts():
    accts = pool.list_accounts()
    st = _proxy_state()
    ov = set(st["overrides"])
    for a in accts:
        server = _proxy_server_of(a)
        a["proxy_masked"] = _mask_proxy(server) if server else ""
        if a.get("id") in ov and server:
            a["proxy_source"] = "individual"
        elif st["global"] and (not server or server == st["global"]):
            a["proxy_source"] = "global"
        elif server:
            # 账号自带代理（登录器同步/导入时绑的），不是全局跟随
            a["proxy_source"] = "individual"
        else:
            a["proxy_source"] = "none"
    return {"accounts": accts}


# 验活/刷额度/保活走协议直连也要几秒到几十秒：
# 改后台任务，接口立刻返回，用户不用在页面等；状态查 /api/accounts/jobs。
_JOBS: dict[str, dict] = {}


def _start_job(kind: str, aid: str, coro_factory) -> dict:
    key = f"{kind}:{aid}"
    job = _JOBS.get(key)
    if job and job["status"] == "running":
        return {"ok": True, "started": False, "running": True, "job": job}
    job = {"kind": kind, "account_id": aid, "status": "running",
           "started_at": int(time.time()), "finished_at": None,
           "error": ""}
    _JOBS[key] = job

    async def run():
        try:
            await coro_factory()
            job["status"] = "done"
        except Exception as e:  # 上游错误原样留给前端提示
            job["status"] = "failed"
            job["error"] = str(e)[:300]
        job["finished_at"] = int(time.time())

    asyncio.create_task(run())
    return {"ok": True, "started": True, "running": True, "job": job}


@app.get("/api/accounts/jobs")
async def account_jobs():
    return {"jobs": list(_JOBS.values())}


# ---- 生成后台任务：生图/生视频/聊天生成耗时几十秒到几分钟，
# 同步长请求会被 nginx 反代超时掐成 504、服务重启掐成 502。
# 改后台任务：接口立刻返回 task_id，前端轮询 /api/gen/task/{id}。
# 任务落盘，重启时还在跑的标记中断（不假装完成），结果保留最近 100 条。
GEN_JOBS_FILE = ROOT / "data" / "gen_jobs.json"


def _load_gen_jobs() -> dict[str, dict]:
    try:
        d = json.loads(GEN_JOBS_FILE.read_text(encoding="utf-8"))
        out = {}
        for t in d.get("tasks") or []:
            if t.get("status") == "running":
                t["status"] = "failed"
                t["error"] = "服务重启，生成中断，请重试"
                t["finished_at"] = int(time.time())
            out[t["id"]] = t
        return out
    except Exception:
        return {}


_GEN_JOBS: dict[str, dict] = _load_gen_jobs()


def _save_gen_jobs() -> None:
    try:
        GEN_JOBS_FILE.parent.mkdir(parents=True, exist_ok=True)
        tasks = sorted(_GEN_JOBS.values(),
                       key=lambda t: t["created_at"])[-100:]
        tmp = GEN_JOBS_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps({"tasks": tasks}, ensure_ascii=False),
                       encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, GEN_JOBS_FILE)
    except Exception:
        pass


def _start_gen_job(kind: str, coro_factory) -> dict:
    """立刻返回任务号；coro_factory() 在后台跑，结果/错误落任务记录。"""
    tid = uuid.uuid4().hex[:12]
    job = {"id": tid, "task_id": tid, "kind": kind, "status": "running",
           "created_at": int(time.time()), "finished_at": None,
           "result": None, "error": ""}
    _GEN_JOBS[tid] = job
    _save_gen_jobs()

    async def run():
        try:
            job["result"] = await coro_factory()
            job["status"] = "done"
        except scheduler.QuotaExhausted as e:
            job["status"] = "failed"
            job["error"] = e.detail.get("message") or str(e)
            job["error_detail"] = e.detail
        except HTTPException as e:
            job["status"] = "failed"
            job["error"] = str(e.detail)[:300]
        except Exception as e:
            job["status"] = "failed"
            job["error"] = str(e)[:300] or "生成失败，请重试"
        job["finished_at"] = int(time.time())
        _save_gen_jobs()

    asyncio.create_task(run())
    return {"ok": True, "async": True, "id": tid, "task_id": tid,
            "kind": kind, "status": "running"}


def _gen_job_view(tid: str) -> dict | None:
    job = _GEN_JOBS.get(tid)
    if not job:
        return None
    out = {"id": tid, "task_id": tid, "kind": job.get("kind"),
           "status": job.get("status"),
           "elapsed_s": (job.get("finished_at") or int(time.time()))
           - job.get("created_at", int(time.time())),
           "error": job.get("error") or "",
           "error_detail": job.get("error_detail")}
    if job.get("status") == "done":
        out["result"] = job.get("result")
    return out


@app.get("/api/gen/task/{task_id}")
async def gen_task(task_id: str):
    view = _gen_job_view(task_id)
    if view is None:
        raise HTTPException(404, "任务不存在（可能已过期清理）")
    return view


@app.post("/api/accounts/{aid}/test")
async def account_test(aid: str):
    if not pool.get_account(aid):
        raise HTTPException(404, "账号不存在")
    async def run():
        r = await pool.atest_account(aid)   # 验活：会话是否有效、账号可用否
        try:
            await pool.arefresh_quota(aid)   # 顺带刷额度，失败不影响验活结果
        except Exception:
            pass
        return r
    return _start_job("test", aid, run)


@app.post("/api/accounts/{aid}/quota")
async def account_quota(aid: str):
    if not pool.get_account(aid):
        raise HTTPException(404, "账号不存在")
    return _start_job("quota", aid, lambda: pool.arefresh_quota(aid))


# ---- 账号管理 / 任务 / 媒体 / 设置（自有账号池，前端不带钥） ----
# 代理模型：账号没设单独代理 = 走全局代理（自动跟随，无需「应用到全部」）；
# 设了单独代理才记 override，清掉单独代理后自动回落全局。
PROXY_FILE = ROOT / "data" / "proxy.json"


def _proxy_state() -> dict:
    try:
        d = json.loads(PROXY_FILE.read_text(encoding="utf-8"))
        return {"global": str(d.get("global") or ""),
                "overrides": list(d.get("overrides") or [])}
    except Exception:
        return {"global": "", "overrides": []}


def _save_proxy_state(st: dict):
    PROXY_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = PROXY_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(st, ensure_ascii=False), encoding="utf-8")
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, PROXY_FILE)


def _global_proxy() -> str:
    return _proxy_state()["global"]


def _mark_override(aid: str, on: bool):
    st = _proxy_state()
    ov = set(st["overrides"])
    (ov.add if on else ov.discard)(aid)
    st["overrides"] = sorted(ov)
    _save_proxy_state(st)


def _proxy_server_of(a: dict) -> str:
    """账号实际代理地址：上游存 {server,username,password}，也兼容字符串。"""
    pr = a.get("proxy")
    if isinstance(pr, dict):
        server = str(pr.get("server") or "").strip()
        if server and pr.get("username") and "@" not in server:
            from urllib.parse import quote, urlsplit, urlunsplit
            x = urlsplit(server if "://" in server else "socks5h://" + server)
            netloc = (quote(str(pr["username"]), safe="") + ":"
                      + quote(str(pr.get("password") or ""), safe="")
                      + "@" + (x.hostname or "")
                      + (f":{x.port}" if x.port else ""))
            return urlunsplit((x.scheme, netloc, "", "", ""))
        return server
    return str(pr or "").strip()


def _mask_proxy(u: str) -> str:
    if not u:
        return ""
    try:
        from urllib.parse import urlsplit
        x = urlsplit(u)
        host = x.hostname or ""
        port = f":{x.port}" if x.port else ""
        cred = f"{x.username}:***@" if x.username else ""
        return f"{x.scheme}://{cred}{host}{port}"
    except Exception:
        return "***"


async def _sync_global_to_followers():
    """全局代理变更后，同步到所有没设单独代理的账号（上游实际连接用）。"""
    st = _proxy_state()
    g, ov = st["global"], set(st["overrides"])
    accts = pool.list_accounts()
    done = 0
    for a in accts:
        aid = a.get("id")
        if not aid or aid in ov:
            continue
        try:
            pool.update_account(aid, {"proxy": {"server": g} if g else None})
            done += 1
        except Exception:
            pass
    return done


@app.post("/api/accounts")
async def account_add(body: dict):
    explicit = bool(body.get("proxy"))
    g = _global_proxy()
    if g and not explicit:
        body = {**body, "proxy": {"server": g}}  # 跟随全局，不记单独代理
    r = pool.add_account(body)
    if explicit and isinstance(r, dict) and r.get("id"):
        _mark_override(r["id"], True)
    return {"accounts": [r]}


@app.get("/api/proxy")
async def proxy_get():
    g = _global_proxy()
    return {"has_global": bool(g), "global_masked": _mask_proxy(g)}


@app.put("/api/proxy")
async def proxy_put(body: dict):
    val = str((body or {}).get("global") or "").strip()
    test = None
    if val:  # 保存前真连 muse.ai 验证，不通不保存、旧全局不变
        try:
            test = await proxy_test.test_proxy(val)
        except proxy_test.ProxyTestError as e:
            raise HTTPException(400, f"全局代理不可用，未保存：{e}")
    st = _proxy_state()
    st["global"] = val
    _save_proxy_state(st)
    synced = await _sync_global_to_followers()
    return {"ok": True, "has_global": bool(val),
            "global_masked": _mask_proxy(val), "synced": synced,
            "proxy_test": test}


def _raw_accounts() -> list:
    f = ROOT / "data" / "accounts.json"
    try:
        d = json.loads(f.read_text(encoding="utf-8"))
        return d.get("accounts", d) if isinstance(d, dict) else d
    except Exception:
        return []


@app.post("/api/accounts/export")
async def accounts_export(body: dict):
    """导出账号 JSON（含 cookie/代理，敏感文件）：须验通用管理密码。"""
    if not auth.verify(str((body or {}).get("password") or "")):
        raise HTTPException(401, "管理密码不正确")
    from fastapi.responses import JSONResponse
    data = {"app": "muse2api-integrator", "version": 1,
            "exported_at": int(time.time()),
            "accounts": pool.export_accounts()}
    return JSONResponse(data, headers={
        "Content-Disposition": 'attachment; filename="muse2api-accounts.json"'})


@app.post("/api/accounts/import")
async def accounts_import(body: dict):
    """导入账号 JSON 合并去重（自有账号池）。"""
    if not auth.verify(str((body or {}).get("password") or "")):
        raise HTTPException(401, "管理密码不正确")
    incoming = (body.get("data") or {}).get("accounts") or body.get("accounts") or []
    if not isinstance(incoming, list) or not incoming:
        raise HTTPException(400, "导入文件里没有账号")
    return {"ok": True, **pool.import_accounts(incoming)}


@app.patch("/api/accounts/{aid}")
async def account_patch(aid: str, body: dict):
    if "proxy" in body:
        server = (body.get("proxy") or {}).get("server") \
            if isinstance(body.get("proxy"), dict) else None
        if server:
            try:
                await proxy_test.test_proxy(server)
            except proxy_test.ProxyTestError as e:
                raise HTTPException(400, f"代理不可用，未保存：{e}")
            _mark_override(aid, True)
        else:
            # 清单独代理 -> 回落全局代理（没有全局则直连）
            _mark_override(aid, False)
            g = _global_proxy()
            body = {**body, "proxy": {"server": g} if g else None}
    r = pool.update_account(aid, body)
    if "proxy" in body:
        cur = pool.get_account(aid)
        got = _proxy_server_of(cur) if cur else ""
        return {"ok": True, "proxy_masked": _mask_proxy(got),
                "proxy_source": "global" if got and _mask_proxy(got) == _mask_proxy(_global_proxy())
                else ("individual" if got else "none"), "account": r}
    return r


@app.delete("/api/accounts/{aid}")
async def account_delete(aid: str):
    return {"ok": pool.delete_account(aid)}


@app.post("/api/accounts/{aid}/clear-cooldown")
async def account_clear_cooldown(aid: str):
    return pool.clear_cooldown(aid)


@app.post("/api/accounts/keepalive")
async def accounts_keepalive():
    return _start_job("keepalive", "", lambda: pool.akeepalive())


@app.get("/api/status")
async def status():
    accts = pool.list_accounts()
    return {"kernel": "protocol", "accounts": len(accts),
            "usable": sum(1 for a in accts if a.get("ok") and a.get("enabled", True))}


@app.get("/api/tasks")
async def tasks(limit: int = 50):
    return {"tasks": console.list_tasks()[:max(1, min(500, limit))]}


@app.delete("/api/tasks/{tid}")
async def task_delete(tid: str):
    if not console.delete_task(tid):
        raise HTTPException(404, "任务不存在")
    return {"ok": True}


@app.post("/api/tasks/clear")
async def tasks_clear(body: dict | None = None):
    try:
        keep = max(0, int((body or {}).get("keep") or 0))
    except (TypeError, ValueError):
        keep = 0
    return {"ok": True, "cleared": console.clear_tasks(keep)}


@app.get("/api/media")
async def media():
    d = ROOT / "data" / "media"
    items = []
    if d.is_dir():
        for f in sorted((x for x in d.iterdir() if x.is_file()),
                        key=lambda x: x.stat().st_mtime, reverse=True):
            st = f.stat()
            items.append({"name": f.name, "size": st.st_size,
                          "mtime": int(st.st_mtime),
                          "url": f"/media/{f.name}"})
    return {"media": items}


@app.get("/media/{name}")
async def media_file(name: str):
    """本地转存媒体直出（画布视频/图片播放），防目录穿越，支持 Range 拖进度。"""
    f = ROOT / "data" / "media" / Path(name).name
    if not f.is_file():
        raise HTTPException(404, "媒体不存在")
    return FileResponse(f)


@app.post("/api/media/delete")
async def media_delete(body: dict):
    d = ROOT / "data" / "media"
    n = 0
    for name in body.get("names") or []:
        f = d / Path(str(name)).name
        if f.is_file():
            f.unlink(); n += 1
    return {"ok": True, "deleted": n}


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
    "AGNES_PUBLIC_BASE_URL": "Agnes 公网访问地址(拼参考图)",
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
            "queue": {},
            "agnes": {"configured": agnes.configured(),
                      "model": agnes.MODEL}}


@app.post("/api/settings/reveal-key")
async def settings_reveal_key(body: dict):
    """查看管理密钥：输入通用管理密码验证通过才回显。"""
    real = os.environ.get("MUSE2API_KEY", "") or os.environ.get("UPSTREAM_API_KEY", "") or _read_env().get("MUSE2API_KEY", "")
    given = str((body or {}).get("password") or (body or {}).get("key") or "")
    if not auth.verify(given):
        raise HTTPException(401, "管理密码不正确")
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
    vals = {k: str(v).replace("\r", "").replace("\n", "").strip()
            for k, v in (body.get("settings") or {}).items()
            if k in SETTING_KEYS}
    # Agnes Key 是密钥：只写不回显，空值表示不改，存 .env(600)不进 git
    agnes_key = str((body.get("settings") or {}).get("AGNES_API_KEY") or "") \
        .replace("\r", "").replace("\n", "").strip()
    if agnes_key:
        vals["AGNES_API_KEY"] = agnes_key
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
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, ENV_FILE)
    return {"ok": True, "saved": list(vals), "note": "重启服务后生效"}


def _pick_account():
    accts = [a for a in pool.list_accounts()
             if a.get("enabled", True) and a.get("ok") is not False]
    return accts[0] if accts else None


@app.post("/api/chat")
async def group_chat(body: GroupChat):
    if not body.members:
        raise HTTPException(400, "至少选一个成员")
    if not body.message.strip():
        raise HTTPException(400, "消息为空")
    cleanup.maybe_check()
    account = _pick_account()
    if not account:
        raise HTTPException(503, "没有可用账号")
    async def one(m: Member) -> dict:
        try:
            reply = await protocol_kernel.protocol_chat(
                account, _member_messages(m, body.history, body.message))
            return {"name": m.name, "reply": reply}
        except Exception as e:
            return {"name": m.name, "error": str(e)[:300]}

    async def run():
        return {"replies": await asyncio.gather(
            *(one(m) for m in body.members))}
    return _start_gen_job("chat_group", run)


@app.post("/api/chat/single")
async def single_chat(body: SingleChat):
    if not body.message.strip():
        raise HTTPException(400, "消息为空")
    cleanup.maybe_check()
    account = _pick_account()
    if not account:
        raise HTTPException(503, "没有可用账号")
    async def run():
        reply = await protocol_kernel.protocol_chat(
            account, _member_messages(body.member, body.history,
                                      body.message))
        return {"name": body.member.name, "reply": reply}
    return _start_gen_job("chat_single", run)


@app.get("/api/ledger")
async def get_ledger():
    if LEDGER.is_file():
        try:
            d = json.loads(LEDGER.read_text(encoding="utf-8"))
            if isinstance(d, dict):
                return {"notes": d.get("notes") or "",
                        "projects": d.get("projects") or []}
        except Exception:
            pass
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


# ---- 画布：提示词→首帧→视频，协议直连 ----

class CanvasImage(BaseModel):
    prompt: str
    refs: list[str] = []


class CanvasVideo(BaseModel):
    prompt: str
    first_frame: str | None = None
    refs: list[str] = []  # 多首帧/参考图：第一张作首帧，其余作参考
    model: str | None = None  # agnes-video-2.5-flash 走 Agnes 通道
    ratio: str | None = None
    dur: float | None = None


async def _localize_result(o):
    """生成结果里的远程媒体 URL 转存本地，前端直接可播不黑屏。"""
    if isinstance(o, dict):
        out = {}
        for k, v in o.items():
            if k in ("url", "image_url", "video_url", "content_url") and isinstance(v, str):
                out[k] = await localize_media(v)
            else:
                out[k] = await _localize_result(v)
        return out
    if isinstance(o, list):
        return [await _localize_result(v) for v in o]
    return o


@app.post("/api/canvas/image")
async def canvas_image(body: CanvasImage):
    if not body.prompt.strip():
        raise HTTPException(400, "提示词为空")
    async def run():
        r, _acct = await scheduler.run_with_fallback(
            pool, "image",
            lambda account: protocol_kernel.protocol_image(
                account, body.prompt, refs=body.refs or None))
        return await _localize_result(r)
    return _start_gen_job("canvas_image", run)


@app.post("/api/canvas/video")
async def canvas_video(body: CanvasVideo):
    if not body.prompt.strip():
        raise HTTPException(400, "提示词为空")
    if agnes.is_agnes_model(body.model):
        refs = ([body.first_frame] if body.first_frame else []) + list(body.refs or [])

        async def run_agnes():
            try:
                return await agnes.agnes_video(
                    body.prompt, refs=refs, ratio=body.ratio or "16:9",
                    dur=body.dur or 10)
            except agnes.AgnesError as e:
                raise HTTPException(502, str(e)[:300])
        return _start_gen_job("canvas_video", run_agnes)
    async def run():
        r, _acct = await scheduler.run_with_fallback(
            pool, "video",
            lambda account: protocol_kernel.protocol_video(
                account, body.prompt, first_frame=body.first_frame,
                refs=body.refs or None))
        return await _localize_result(r)
    return _start_gen_job("canvas_video", run)


@app.get("/api/canvas/task/{task_id}")
async def canvas_task(task_id: str):
    # 画布生成是后台任务，前端轮询这里（同 /api/gen/task）。
    view = _gen_job_view(task_id)
    if view is not None:
        return view
    t = console.get_task(task_id)
    if t:
        return {"id": task_id, "status": t.get("status") or "failed",
                "result": t.get("summary") or ""}
    return {"id": task_id, "status": "failed",
            "error": "任务不存在（可能已过期清理）"}


@app.get("/api/canvas/workflow")
async def get_workflow():
    """多工作区：{workspaces:[{id,name,nodes,edges,pan,zoom}], active}，兼容旧单画布。"""
    if CANVAS.is_file():
        try:
            d = json.loads(CANVAS.read_text(encoding="utf-8"))
        except Exception:
            d = None
        if isinstance(d, dict) and d.get("workspaces"):
            return d
        if isinstance(d, dict) and (d.get("nodes") is not None):
            return {"workspaces": [{"id": "ws1", "name": "工作区 1",
                                    "nodes": d.get("nodes") or [],
                                    "edges": d.get("edges") or []}],
                    "active": "ws1"}
    return {"workspaces": [], "active": ""}


@app.put("/api/canvas/workflow")
async def put_workflow(body: dict):
    if not isinstance(body, dict) or not isinstance(
            body.get("workspaces"), list):
        raise HTTPException(400, "画布数据格式不对：缺少 workspaces")
    CANVAS.parent.mkdir(parents=True, exist_ok=True)
    tmp = CANVAS.with_suffix(".tmp")
    tmp.write_text(json.dumps(body, ensure_ascii=False, indent=2),
                   encoding="utf-8")
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, CANVAS)
    return {"ok": True}

# ---- 协议通用端点：会话/文件/审批/空间（账号 VM 直连） ----
@app.get("/api/protocol/{aid}/sessions")
async def protocol_sessions(aid: str):
    acct = next((a for a in pool.list_accounts() if a.get("id") == aid), None)
    if not acct:
        raise HTTPException(404, "账号不存在")
    return await _wrap(protocol_kernel.protocol_sessions(acct))


@app.get("/api/protocol/{aid}/fs")
async def protocol_fs(aid: str, path: str = "/home/hatch/workspace"):
    acct = next((a for a in pool.list_accounts() if a.get("id") == aid), None)
    if not acct:
        raise HTTPException(404, "账号不存在")
    return await _wrap(protocol_kernel.protocol_fs_list(acct, path))


@app.get("/api/protocol/{aid}/approvals")
async def protocol_approvals(aid: str):
    acct = next((a for a in pool.list_accounts() if a.get("id") == aid), None)
    if not acct:
        raise HTTPException(404, "账号不存在")
    return await _wrap(protocol_kernel.protocol_approvals(acct))


@app.get("/api/protocol/{aid}/spaces")
async def protocol_spaces(aid: str):
    acct = next((a for a in pool.list_accounts() if a.get("id") == aid), None)
    if not acct:
        raise HTTPException(404, "账号不存在")
    return await _wrap(protocol_kernel.protocol_spaces(acct))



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

@app.post("/api/update/apply")
async def update_apply():
    """一键更新本体：下载新版覆盖程序文件，保留 data/.env/账号，更新前备份。"""
    return await self_update.apply_update()


@app.post("/api/update/restart")
async def update_restart():
    """重启 shell 使更新生效。"""
    import threading
    threading.Timer(0.5, self_update.restart_shell).start()
    return {"ok": True, "note": "正在重启，几秒后刷新页面"}


# ---- 多账号控制台：多账号隔离 / 额度看板 / 群聊派活（协议直连唯一通道） ----
async def _accounts_enriched() -> list:
    accts = pool.list_accounts()
    st = _proxy_state()
    ov = set(st["overrides"])
    for a in accts:
        server = _proxy_server_of(a)
        a["proxy_masked"] = _mask_proxy(server) if server else ""
        if a.get("id") in ov and server:
            a["proxy_source"] = "individual"
        elif st["global"] and (not server or server == st["global"]):
            a["proxy_source"] = "global"
        elif server:
            a["proxy_source"] = "individual"
        else:
            a["proxy_source"] = "none"
        a["quota_score"] = console.quota_score(a)
    return accts


@app.get("/api/console/channels")
async def console_channels():
    return console.channel_status()


@app.get("/api/console/accounts")
async def console_accounts(sort: str = "quota"):
    accts = await _accounts_enriched()
    if sort == "quota":
        accts.sort(key=lambda a: a["quota_score"], reverse=True)
    elif sort == "label":
        accts.sort(key=lambda a: a.get("label") or "")
    st = console.load_console_state()
    return {"accounts": accts, "active_account_id": st.get("active_account_id"),
            "channels": console.channel_status()}


@app.post("/api/console/switch")
async def console_switch(body: dict):
    accts = await _accounts_enriched()
    aid = body.get("account_id")
    if body.get("smart") or not aid:
        usable = [a for a in accts if a.get("ok") and a.get("enabled", True)]
        if not usable:
            raise HTTPException(400, "没有可用账号可切")
        aid = max(usable, key=lambda a: a["quota_score"])["id"]
    if not any(a.get("id") == aid for a in accts):
        raise HTTPException(404, "账号不存在")
    console.save_console_state({"active_account_id": aid})
    return {"ok": True, "active_account_id": aid}


@app.get("/api/console/quota")
async def console_quota():
    return console.quota_overview(await _accounts_enriched())


_SUMMARY_CACHE: dict = {"at": 0.0, "data": None}


@app.get("/api/home-summary")
async def home_summary():
    """首页聚合：九宫格角标+大屏一次拉齐，替代前端十余个接口串行/并行等待。

    全部是本地文件/内存数据（额度为已落盘快照，不触发上游刷新），
    5 秒缓存防刷新风暴；单项失败只缺该角标，不拖垮整页。
    """
    now = time.time()
    if _SUMMARY_CACHE["data"] is not None and now - _SUMMARY_CACHE["at"] < 5:
        return _SUMMARY_CACHE["data"]
    accts = await _accounts_enriched()

    def safe(fn, default=None):
        try:
            return fn()
        except Exception:
            return default

    def media_items():
        d = ROOT / "data" / "media"
        return [{"name": f.name, "size": f.stat().st_size,
                 "mtime": int(f.stat().st_mtime),
                 "url": f"/media/{f.name}"}
                for f in sorted(d.iterdir(), key=lambda x: x.stat().st_mtime,
                                reverse=True) if f.is_file()] \
            if d.is_dir() else []

    data = {
        "health": {"shell": "ok", "kernel": "protocol",
                   "accounts": len(accts)},
        "accounts": accts,
        "quota": safe(lambda: console.quota_overview(accts)),
        "groups": safe(lambda: len(console.load_groups())),
        "proxy": {"has_global": bool(_global_proxy()),
                  "global_masked": _mask_proxy(_global_proxy())},
        "tasks": safe(lambda: console.list_tasks()[:100], []),
        "media": safe(media_items, []),
        "cleanup": safe(cleanup.status),
    }
    _SUMMARY_CACHE.update(at=now, data=data)
    return data


_QUOTA_SEM = asyncio.Semaphore(4)  # 100 号批量刷额度限速，不打爆上游


@app.post("/api/console/quota/refresh")
async def console_quota_refresh(body: dict | None = None):
    accts = await _accounts_enriched()
    force = bool((body or {}).get("force"))
    now = int(time.time())
    started, skipped = [], 0
    for a in accts:
        if not a.get("id"):
            continue
        checked = (a.get("quota") or {}).get("checked_at") or 0
        if not force and now - int(checked) < 600:
            skipped += 1
            continue

        async def one(aid=a["id"]):
            async with _QUOTA_SEM:
                return await pool.arefresh_quota(aid)
        _start_job("quota", a["id"], one)
        started.append(a["id"])
    return {"ok": True, "started": started, "skipped_fresh": skipped,
            "note": "后台限速刷新（并发4，10分钟内刷过的跳过），"
                    "查 /api/accounts/jobs，完成后重新拉看板"}


def _clean_attachments(body: dict) -> list[str]:
    out = []
    for u in (body.get("attachments") or [])[:4]:
        if isinstance(u, str) and len(u) <= 3_000_000 and (
                u.startswith("data:image/") or u.startswith("http")
                or u.startswith("/media/")):
            out.append(u)
    return out


@app.get("/api/console/chat/{aid}")
async def console_chat_history(aid: str):
    return {"account_id": aid, **console.get_private_chat(aid)}


@app.post("/api/console/chat/{aid}/clear")
async def console_chat_clear(aid: str):
    console.clear_private(aid)
    return {"ok": True}


@app.post("/api/console/chat")
async def console_chat(body: dict):
    accts = await _accounts_enriched()
    account = next((a for a in accts if a.get("id") == body.get("account_id")),
                   None)
    if not account:
        raise HTTPException(404, "账号不存在")
    message = str(body.get("message") or "").strip()
    if not message:
        raise HTTPException(400, "消息为空")
    attachments = _clean_attachments(body)
    stored = console.get_private_chat(account["id"]).get("messages") or []
    msgs = [{"role": m["role"], "content": m.get("content") or ""}
            for m in stored if m.get("role") in ("user", "assistant")
            and not m.get("error")]
    msgs.append({"role": "user", "content": message})
    now = int(time.time() * 1000)
    user_msg = {"role": "user", "content": message, "at": now,
                "media": [{"kind": "image", "url": u} for u in attachments]}
    # 后台任务：生图/生视频/长对话都不占长连接，防网关 504。
    # 用户消息先落盘，助手回复完成后再追加，刷新页面记录不丢。
    console.append_private(account["id"], [user_msg])

    async def run():
        try:
            r = await console.chat_via_channel(
                None, account, msgs, scope="private",
                attachments=attachments)
        except console.ProtocolNotReady as e:
            raise HTTPException(503, str(e))
        for m in r.get("media") or []:  # 媒体转存本地，任务记录不塞 data URL
            if m.get("url"):
                m["url"] = await localize_media(m["url"])
        console.append_private(account["id"], [
            {"role": "assistant", "content": r["reply"],
             "media": r.get("media") or [], "at": int(time.time() * 1000)}])
        return {"account_id": account["id"], **r}
    return _start_gen_job("console_chat", run)


@app.get("/api/console/groups")
async def console_groups():
    return {"groups": console.load_groups()}


@app.post("/api/console/groups")
async def console_group_create(body: dict):
    groups = console.load_groups()
    members = body.get("members") or []
    if not isinstance(members, list):
        raise HTTPException(400, "成员格式不对")
    g = {"id": uuid.uuid4().hex[:12],
         "name": str(body.get("name") or "未命名群").strip() or "未命名群",
         "members": members,
         "history": [], "created_at": int(time.time())}
    if not g["members"]:
        raise HTTPException(400, "至少选一个成员账号")
    groups.append(g)
    console.save_groups(groups)
    return g


@app.put("/api/console/groups/{gid}")
async def console_group_update(gid: str, body: dict):
    groups = console.load_groups()
    for g in groups:
        if g.get("id") == gid:
            if body.get("name"):
                g["name"] = str(body["name"]).strip() or g.get("name") or "未命名群"
            if body.get("members") is not None:
                if not isinstance(body["members"], list) or not body["members"]:
                    raise HTTPException(400, "至少留一个成员账号")
                g["members"] = body["members"]
            if body.get("history") is not None:
                # 新话题：只清话题上下文，聊天记录保留
                g["history"] = body["history"] if isinstance(
                    body["history"], list) else []
            console.save_groups(groups)
            return g
    raise HTTPException(404, "群不存在")


@app.delete("/api/console/groups/{gid}")
async def console_group_delete(gid: str):
    groups = console.load_groups()
    kept = [g for g in groups if g.get("id") != gid]
    if len(kept) == len(groups):
        raise HTTPException(404, "群不存在")
    console.save_groups(kept)
    return {"ok": True}


@app.post("/api/console/groups/{gid}/clear")
async def console_group_clear(gid: str):
    """清空记录：话题上下文 + 本群任务记录一起清，群和成员保留。"""
    groups = console.load_groups()
    group = next((g for g in groups if g.get("id") == gid), None)
    if not group:
        raise HTTPException(404, "群不存在")
    group["history"] = []
    console.save_groups(groups)
    return {"ok": True, "cleared_tasks": console.clear_group_tasks(gid)}


@app.post("/api/console/groups/{gid}/task")
async def console_group_task(gid: str, body: dict):
    group = next((g for g in console.load_groups() if g.get("id") == gid), None)
    if not group:
        raise HTTPException(404, "群不存在")
    kind = body.get("kind") if body.get("kind") == "conclude" else ""
    message = str(body.get("message") or "").strip()
    if kind == "conclude" and not message:
        message = "沉淀本轮结论"
    if not message:
        raise HTTPException(400, "任务内容为空")
    mode = body.get("mode") if body.get("mode") in console.GROUP_MODES \
        else "parallel"
    try:
        relay_limit = max(1, min(3, int(body.get("relay_limit") or 2)))
    except (TypeError, ValueError):
        relay_limit = 2
    accts = await _accounts_enriched()
    task = console.start_group_task(
        None, group, accts, message, mode, relay_limit=relay_limit,
        kind=kind, source_task_id=str(body.get("source_task_id") or ""),
        attachments=_clean_attachments(body))
    return task


@app.get("/api/console/tasks")
async def console_tasks():
    return {"tasks": console.list_tasks()}


@app.get("/api/console/tasks/{tid}")
async def console_task(tid: str):
    t = console.get_task(tid)
    if not t:
        raise HTTPException(404, "任务不存在")
    return t


# ---- 登录器下载：zip 内 config 含代理凭据，必须管理密钥校验，不走静态目录 ----
DOWNLOADS = ROOT / "data" / "downloads"


@app.get("/api/downloads/account-login")
async def download_account_login(request: Request):
    key = os.environ.get("MUSE2API_KEY", "") or os.environ.get("UPSTREAM_API_KEY", "") or _read_env().get("MUSE2API_KEY", "")
    given = request.headers.get("authorization", "").removeprefix("Bearer ").strip() \
        or request.headers.get("x-api-key", "")
    if not auth.is_authed(request) and (not key or given != key):
        raise HTTPException(401, "请先登录工作台再下载登录器")
    f = DOWNLOADS / "Muse账号登录器.zip"
    if not f.is_file():
        raise HTTPException(404, "登录器文件不在服务器上")
    return FileResponse(f, filename="Muse账号登录器.zip",
                        media_type="application/zip")


# ---- /admin 兼容：登录器同步账号走这里，自有账号池承接 ----
def _admin_key_ok(request: Request) -> bool:
    from api.auth import _api_key_ok
    return _api_key_ok(request)


@app.get("/admin/accounts")
async def admin_accounts(request: Request):
    if not _admin_key_ok(request):
        raise HTTPException(401, "管理密钥不正确")
    return {"accounts": pool.list_accounts()}


@app.post("/admin/accounts")
async def admin_add_account(body: dict, request: Request):
    if not _admin_key_ok(request):
        raise HTTPException(401, "管理密钥不正确")
    g = _global_proxy()
    if g and not body.get("proxy"):
        body = {**body, "proxy": {"server": g}}
    return {"accounts": [pool.add_account(body)]}


@app.patch("/admin/accounts/{aid}")
async def admin_patch_account(aid: str, body: dict, request: Request):
    if not _admin_key_ok(request):
        raise HTTPException(401, "管理密钥不正确")
    if "proxy" in body:
        server = (body.get("proxy") or {}).get("server") \
            if isinstance(body.get("proxy"), dict) else None
        g = _global_proxy()
        if server and server != g:
            _mark_override(aid, True)
        elif not server:
            _mark_override(aid, False)
            body = {**body, "proxy": {"server": g} if g else None}
        else:
            _mark_override(aid, False)
    return pool.update_account(aid, body)


@app.get("/healthz")
async def healthz():
    return {"status": "ok", "kernel": "protocol"}


@app.get("/readyz")
async def readyz():
    return {"status": "ok", "kernel": "protocol"}


@app.get("/", include_in_schema=False)
@app.get("/index.html", include_in_schema=False)
async def index_page():
    # 本地 css/js 注入版本指纹防中间层旧缓存；响应 no-store 不缓存
    return HTMLResponse(perf.render_index(WEB))


# 画布不再做独立单页：直达 /canvas.html 跳回工作台画布页，
# 只有工作台 iframe 带 ?embed=1 时才真正吐出 canvas.html 本体。
@app.get("/canvas.html")
@app.get("/canvas")
async def canvas_page(request: Request):
    if request.query_params.get("embed"):
        return FileResponse(WEB / "canvas.html", media_type="text/html",
                            headers={"Cache-Control": "no-store"})
    return RedirectResponse("/#/canvas", status_code=302)


if WEB.is_dir():
    app.mount("/", StaticFiles(directory=WEB, html=True), name="web")
