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
import uuid
from pathlib import Path

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, RedirectResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from starlette.background import BackgroundTask

from adapter import Muse2APIAdapter, UpstreamError
from api import auth, cleanup, console, kernels, proxy_test, self_update

ROOT = Path(__file__).resolve().parents[2]          # integrator/
LEDGER = ROOT / "data" / "ledger.json"
CANVAS = ROOT / "data" / "canvas.json"
SKILLS = ROOT / "skills"
WEB = Path(__file__).resolve().parents[1] / "web"

app = FastAPI(title="muse2api-shell")
app.middleware("http")(auth.guard)  # 工作台登录拦截；/v1 API 调用不受影响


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
    # 短超时：upstream 慢时返回 degraded，不挂 600 秒像假死
    try:
        up = await asyncio.wait_for(adapter.healthz(), timeout=4)
    except Exception as e:
        up = {"status": "degraded", "error": str(e)[:120]}
    return {"shell": "ok", "upstream": up}


@app.get("/api/accounts")
async def accounts():
    accts = await _wrap(adapter.list_accounts())
    if isinstance(accts, dict):
        accts = accts.get("accounts") or []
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


# 验活/刷额度/保活要开无头浏览器连 muse.ai，冷启动常要几十秒：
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


@app.post("/api/accounts/{aid}/test")
async def account_test(aid: str):
    async def run():
        r = await adapter.test_account(aid)   # 验活：会话是否有效、账号可用否
        try:
            await adapter.refresh_quota(aid)   # 顺带刷额度，失败不影响验活结果
        except Exception:
            pass
        return r
    return _start_job("test", aid, run)


@app.post("/api/accounts/{aid}/quota")
async def account_quota(aid: str):
    return _start_job("quota", aid, lambda: adapter.refresh_quota(aid))


# ---- 账号管理 / 任务 / 媒体 / 设置（服务端带密钥调 upstream，前端不带钥） ----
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
    accts = await _wrap(adapter.list_accounts())
    if isinstance(accts, dict):
        accts = accts.get("accounts") or []
    done = 0
    for a in accts:
        aid = a.get("id")
        if not aid or aid in ov:
            continue
        try:
            await adapter.patch_account(
                aid, {"proxy": {"server": g} if g else None})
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
    r = await _wrap(adapter.add_account(body))
    if explicit:
        for a in (r.get("accounts") or [r] if isinstance(r, dict) else []):
            if isinstance(a, dict) and a.get("id"):
                _mark_override(a["id"], True)
    return r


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
            "accounts": _raw_accounts()}
    return JSONResponse(data, headers={
        "Content-Disposition": 'attachment; filename="muse2api-accounts.json"'})


@app.post("/api/accounts/import")
async def accounts_import(body: dict):
    """导入账号 JSON 合并去重：同标签或同 hatch_sess 更新现有，否则新增。"""
    if not auth.verify(str((body or {}).get("password") or "")):
        raise HTTPException(401, "管理密码不正确")
    incoming = (body.get("data") or {}).get("accounts") or body.get("accounts") or []
    if not isinstance(incoming, list) or not incoming:
        raise HTTPException(400, "导入文件里没有账号")
    existing = await _wrap(adapter.list_accounts())
    if isinstance(existing, dict):
        existing = existing.get("accounts") or []
    by_label = {(a.get("label") or "").lower(): a for a in existing}
    sess2id = {}
    for a in _raw_accounts():
        v = (a.get("cookies") or {}).get("hatch_sess")
        if v and a.get("id"):
            sess2id[v] = a["id"]
    added = updated = skipped = 0
    failed = []
    seen = set()
    for item in incoming:
        if not isinstance(item, dict):
            skipped += 1
            continue
        cookies = item.get("cookies") or {}
        if not cookies and item.get("cookie_header"):
            cookies = {}
            for part in str(item["cookie_header"]).split(";"):
                if "=" in part:
                    k, v = part.split("=", 1)
                    cookies[k.strip()] = v.strip()
        label = str(item.get("label") or "").strip()
        key = (label.lower(), cookies.get("hatch_sess", ""))
        if not cookies or key in seen:
            skipped += 1
            continue
        seen.add(key)
        target = by_label.get(label.lower()) if label else None
        tid = (target or {}).get("id") or sess2id.get(cookies.get("hatch_sess", ""))
        try:
            if tid:
                await adapter.update_cookies(tid, cookies, item.get("cookies_exp"))
                patch = {}
                if "enabled" in item:
                    patch["enabled"] = bool(item["enabled"])
                if item.get("proxy"):
                    patch["proxy"] = item["proxy"]
                if patch:
                    await adapter.patch_account(tid, patch)
                updated += 1
            else:
                nb = {"label": label, "cookies": cookies}
                if item.get("cookies_exp"):
                    nb["expires"] = item["cookies_exp"]
                if item.get("proxy"):
                    nb["proxy"] = item["proxy"]
                await account_add(nb)
                added += 1
        except Exception as e:
            failed.append({"label": label, "error": str(e)[:200]})
    return {"ok": True, "added": added, "updated": updated,
            "skipped": skipped, "failed": failed}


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
    r = await _wrap(adapter.patch_account(aid, body))
    if "proxy" in body:
        # 回读确认真的清掉/换上，没生效重试一次，再不行明确报错，
        # 不让页面假装清了其实还在。
        want = _global_proxy() if not (
            isinstance(body.get("proxy"), dict)
            and (body["proxy"] or {}).get("server")
            and (body["proxy"] or {}).get("server") != _global_proxy()) \
            else body["proxy"]["server"]
        for _ in range(2):
            accts = await _wrap(adapter.list_accounts())
            if isinstance(accts, dict):
                accts = accts.get("accounts") or []
            cur = next((a for a in accts if a.get("id") == aid), None)
            got = _proxy_server_of(cur) if cur else ""
            # 上游存的是拆分字段，server 不含凭据，按主机端口比对
            if _mask_proxy(got) == _mask_proxy(want) or (not want and not got):
                return {"ok": True, "proxy_masked": _mask_proxy(got),
                        "proxy_source": "global" if want and want == _global_proxy()
                        else ("individual" if got else "none"),
                        "upstream": r}
            await _wrap(adapter.patch_account(
                aid, {"proxy": {"server": want} if want else None}))
        raise HTTPException(502, "清代理未生效：账号上仍有代理，请重试或重启服务后再清")
    return r


@app.delete("/api/accounts/{aid}")
async def account_delete(aid: str):
    return await _wrap(adapter.delete_account(aid))


@app.post("/api/accounts/{aid}/clear-cooldown")
async def account_clear_cooldown(aid: str):
    return await _wrap(adapter.clear_cooldown(aid))


@app.post("/api/accounts/keepalive")
async def accounts_keepalive():
    return _start_job("keepalive", "", lambda: adapter.keepalive())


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
    """查看管理密钥：输入通用管理密码验证通过才回显。"""
    real = os.environ.get("UPSTREAM_API_KEY", "") or _read_env().get("MUSE2API_KEY", "")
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
    refs: list[str] = []  # 多首帧/参考图：第一张作首帧，其余作参考


@app.post("/api/canvas/image")
async def canvas_image(body: CanvasImage):
    return await _wrap(adapter.generate_image(body.prompt, body.refs or None))


@app.post("/api/canvas/video")
async def canvas_video(body: CanvasVideo):
    return await _wrap(adapter.generate_video(body.prompt, body.first_frame, body.refs or None))


@app.get("/api/canvas/task/{task_id}")
async def canvas_task(task_id: str):
    return await _wrap(adapter.poll_task(task_id))


@app.get("/api/canvas/workflow")
async def get_workflow():
    """多工作区：{workspaces:[{id,name,nodes,edges,pan,zoom}], active}，兼容旧单画布。"""
    if CANVAS.is_file():
        d = json.loads(CANVAS.read_text(encoding="utf-8"))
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

@app.post("/api/update/apply")
async def update_apply():
    """一键更新本体：下载新版覆盖程序文件，保留 data/.env/账号，更新前备份。"""
    return await self_update.apply_update()


@app.post("/api/update/restart")
async def update_restart():
    """重启 shell 使更新生效（upstream/账号连接不动）。"""
    import threading
    threading.Timer(0.5, self_update.restart_shell).start()
    return {"ok": True, "note": "正在重启，几秒后刷新页面"}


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


# ---- 叠号式控制台：多账号隔离 / 额度看板 / 群聊派活（协议直连唯一通道） ----
async def _accounts_enriched() -> list:
    accts = await _wrap(adapter.list_accounts())
    if isinstance(accts, dict):
        accts = accts.get("accounts") or []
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


@app.post("/api/console/quota/refresh")
async def console_quota_refresh():
    accts = await _accounts_enriched()
    started = []
    for a in accts:
        if a.get("id"):
            _start_job("quota", a["id"],
                       lambda aid=a["id"]: adapter.refresh_quota(aid))
            started.append(a["id"])
    return {"ok": True, "started": started,
            "note": "后台刷新，查 /api/accounts/jobs，完成后重新拉看板"}


@app.post("/api/console/chat")
async def console_chat(body: dict):
    accts = await _accounts_enriched()
    account = next((a for a in accts if a.get("id") == body.get("account_id")),
                   None)
    if not account:
        raise HTTPException(404, "账号不存在")
    msgs = list(body.get("history") or [])
    msgs.append({"role": "user", "content": body.get("message") or ""})
    try:
        r = await console.chat_via_channel(adapter, account, msgs)
    except console.ProtocolNotReady as e:
        raise HTTPException(503, str(e))
    return {"account_id": account["id"], **r}


@app.get("/api/console/groups")
async def console_groups():
    return {"groups": console.load_groups()}


@app.post("/api/console/groups")
async def console_group_create(body: dict):
    groups = console.load_groups()
    g = {"id": uuid.uuid4().hex[:12],
         "name": (body.get("name") or "未命名群").strip(),
         "members": body.get("members") or [],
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
                g["name"] = body["name"].strip()
            if body.get("members") is not None:
                g["members"] = body["members"]
            console.save_groups(groups)
            return g
    raise HTTPException(404, "群不存在")


@app.delete("/api/console/groups/{gid}")
async def console_group_delete(gid: str):
    groups = [g for g in console.load_groups() if g.get("id") != gid]
    console.save_groups(groups)
    return {"ok": True}


@app.post("/api/console/groups/{gid}/task")
async def console_group_task(gid: str, body: dict):
    group = next((g for g in console.load_groups() if g.get("id") == gid), None)
    if not group:
        raise HTTPException(404, "群不存在")
    message = (body.get("message") or "").strip()
    if not message:
        raise HTTPException(400, "任务内容为空")
    mode = body.get("mode") if body.get("mode") in ("parallel", "commander") \
        else "parallel"
    accts = await _accounts_enriched()
    task = console.start_group_task(adapter, group, accts, message, mode)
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
    key = os.environ.get("UPSTREAM_API_KEY", "") or _read_env().get("MUSE2API_KEY", "")
    given = request.headers.get("authorization", "").removeprefix("Bearer ").strip() \
        or request.headers.get("x-api-key", "")
    if not auth.is_authed(request) and (not key or given != key):
        raise HTTPException(401, "请先登录工作台再下载登录器")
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
    g = _global_proxy()
    if request.method == "POST" and path == "admin/accounts" and g:
        try:
            j = json.loads(body_bytes or b"{}")
            if isinstance(j, dict) and not j.get("proxy"):
                j["proxy"] = {"server": g}  # 跟随全局，不记单独代理
                body_bytes = json.dumps(j).encode()
        except Exception:
            pass
    if request.method == "PATCH" and path.startswith("admin/accounts/"):
        # 登录器同步后绑代理走这里：与全局相同视为跟随全局，不同才记单独代理；
        # 清代理则回落全局。
        aid = path.rsplit("/", 1)[-1]
        try:
            j = json.loads(body_bytes or b"{}")
            if isinstance(j, dict) and "proxy" in j:
                server = (j.get("proxy") or {}).get("server") \
                    if isinstance(j.get("proxy"), dict) else None
                if server and server != g:
                    _mark_override(aid, True)
                elif not server:
                    _mark_override(aid, False)
                    j["proxy"] = {"server": g} if g else None
                    body_bytes = json.dumps(j).encode()
                else:
                    _mark_override(aid, False)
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
