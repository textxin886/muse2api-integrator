"""Agnes 可选生成通道：agnes-video-2.5-flash 参考模式生视频。

免费档：720P、4–12 秒、参考图最多 5 张（须公网可达 URL）。
凭据由主人在设置页填 Agnes API Key，存项目 .env（600 权限，不进 git），
本模块只读不回显。参考图是咱们 /media/ 本地路径时，用设置里的
AGNES_PUBLIC_BASE_URL 拼成公网地址再传；结果 mp4 下载转存 data/media。
"""
from __future__ import annotations

import asyncio
import hashlib
import os
import re
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[2]
MEDIA_DIR = ROOT / "data" / "media"
HOST = "apihub.agnes-ai.com"
MODEL = "agnes-video-2.5-flash"
MAX_REFS = 5


class AgnesError(RuntimeError):
    pass


def _env() -> dict:
    out = {}
    f = ROOT / ".env"
    if f.is_file():
        for line in f.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                out[k.strip()] = v.strip().strip('"').strip("'")
    return out


def api_key() -> str:
    return (os.environ.get("AGNES_API_KEY") or _env().get("AGNES_API_KEY")
            or "").strip()


def configured() -> bool:
    return bool(api_key())


def public_base() -> str:
    return (os.environ.get("AGNES_PUBLIC_BASE_URL")
            or _env().get("AGNES_PUBLIC_BASE_URL") or "").strip().rstrip("/")


def is_agnes_model(model) -> bool:
    return isinstance(model, str) and model.startswith("agnes-")


def clamp_seconds(dur) -> int:
    try:
        s = int(round(float(dur)))
    except (TypeError, ValueError):
        s = 10
    return max(4, min(12, s))


def ref_url(ref: str) -> str:
    """参考图转 Agnes 能拉的公网 URL；转不了明确报错，不假装可用。"""
    ref = (ref or "").strip()
    if ref.startswith(("https://", "http://")):
        return ref
    if ref.startswith("/media/"):
        base = public_base()
        if not base:
            raise AgnesError(
                "Agnes 参考图需要公网地址：先在设置页填「公网访问地址」"
                "（如 https://你的域名），咱们的 /media/ 图片才能被 Agnes 拉取")
        return base + ref
    raise AgnesError("Agnes 参考图只支持公网图片地址或画布已生成的图片")


def build_payload(prompt: str, refs, ratio="16:9", dur=10) -> dict:
    images = [ref_url(r) for r in (refs or []) if r][:MAX_REFS]
    text = re.sub(r"@(?:图片|Picture-?)(\d+)", r"<Picture \1>", prompt or "")
    return {"model": MODEL, "prompt": text, "mode": "reference",
            "images": images, "seconds": str(clamp_seconds(dur)),
            "size": "720P",
            "aspect_ratio": ratio if ratio in ("16:9", "9:16", "1:1") else "16:9",
            "n": 1}


def _friendly(status: int, body: str) -> str:
    if "insufficient_user_quota" in body:
        return "Agnes 账号余额不足，无法生成（免费档 flash 一般不扣费，检查账号状态）"
    if status in (401, 403):
        return "Agnes API Key 无效或无权限，去设置页核对"
    return f"Agnes 生成失败（HTTP {status}）：{body[:200]}"


async def _call(client: httpx.AsyncClient, method: str, url: str,
                payload=None) -> tuple[int, dict]:
    # 鉴权请求不跟随重定向，避免凭据被带去别的域名
    r = await client.request(method, url, json=payload,
                             headers={"Authorization": f"Bearer {api_key()}",
                                      "Content-Type": "application/json"},
                             follow_redirects=False)
    try:
        return r.status_code, r.json()
    except Exception:
        return r.status_code, {"error_body": r.text[:500]}


async def agnes_video(prompt: str, refs=None, ratio="16:9", dur=10,
                      timeout: float = 900) -> dict:
    """参考模式生视频，轮询到完成，mp4 转存本地，返回 {url:/media/...}。"""
    if not configured():
        raise AgnesError("还没配置 Agnes API Key：去设置页「Agnes 通道」填写后保存")
    if not (prompt or "").strip():
        raise AgnesError("提示词为空")
    payload = build_payload(prompt, refs, ratio, dur)
    async with httpx.AsyncClient(timeout=60) as client:
        status, resp = await _call(client, "POST",
                                   f"https://{HOST}/v1/videos", payload)
        if status >= 300:
            raise AgnesError(_friendly(status, str(resp)[:500]))
        video_id = resp.get("video_id") or resp.get("id")
        if not video_id:
            raise AgnesError(f"Agnes 没返回任务 id：{str(resp)[:200]}")
        deadline = asyncio.get_running_loop().time() + timeout
        while True:
            await asyncio.sleep(10)
            status, resp = await _call(
                client, "GET",
                f"https://{HOST}/agnesapi?video_id={video_id}&model_name={MODEL}")
            state = resp.get("status")
            if state == "completed":
                url = resp.get("url") or ""
                if not url:
                    raise AgnesError("Agnes 任务完成但没给视频地址")
                return {"url": await _download(url), "model": MODEL,
                        "video_id": video_id}
            if state == "failed":
                raise AgnesError(f"Agnes 生成失败：{str(resp)[:300]}")
            if asyncio.get_running_loop().time() > deadline:
                raise AgnesError("Agnes 生成超时，请稍后重试")


async def _download(url: str) -> str:
    async with httpx.AsyncClient(follow_redirects=True, timeout=300) as c:
        r = await c.get(url)  # 成品地址不带鉴权头
        r.raise_for_status()
        data = r.content
    if not data or len(data) > 300 * 1024 * 1024:
        raise AgnesError("Agnes 视频下载异常")
    MEDIA_DIR.mkdir(parents=True, exist_ok=True)
    name = hashlib.sha256(data).hexdigest()[:24] + ".mp4"
    f = MEDIA_DIR / name
    if not f.is_file():
        f.write_bytes(data)
    return "/media/" + name
