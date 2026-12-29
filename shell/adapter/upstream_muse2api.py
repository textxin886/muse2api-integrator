"""上游 muse2api 适配实现：唯一碰 upstream 的地方。

配置走环境变量：UPSTREAM_BASE_URL（默认 http://127.0.0.1:18611）、
UPSTREAM_API_KEY（管理/调用同钥，只存服务端环境，不进前端）。
"""
from __future__ import annotations

import json
import os
from typing import AsyncIterator, Optional

import httpx

from .interfaces import AccountPool, Chat, Health, Media


class UpstreamError(RuntimeError):
    def __init__(self, status: int, body: str):
        super().__init__(f"upstream {status}: {body[:300]}")
        self.status = status


class Muse2APIAdapter(AccountPool, Chat, Media, Health):
    def __init__(self, base_url: str | None = None, api_key: str | None = None,
                 timeout: float = 600.0):
        self.base_url = (base_url or os.environ.get(
            "UPSTREAM_BASE_URL", "http://127.0.0.1:18611")).rstrip("/")
        self.api_key = api_key if api_key is not None else os.environ.get(
            "UPSTREAM_API_KEY", "")
        self.timeout = timeout

    def _headers(self) -> dict:
        h = {"Content-Type": "application/json"}
        if self.api_key:
            h["Authorization"] = f"Bearer {self.api_key}"
        return h

    async def _req(self, method: str, path: str, json_body=None) -> dict:
        async with httpx.AsyncClient(trust_env=False, timeout=self.timeout) as c:
            r = await c.request(method, self.base_url + path,
                                headers=self._headers(), json=json_body)
        if r.status_code >= 400:
            raise UpstreamError(r.status_code, r.text)
        return r.json() if r.content else {}

    # ---- Health ----
    async def healthz(self) -> dict:
        return await self._req("GET", "/healthz")

    async def status(self) -> dict:
        return await self._req("GET", "/admin/status")

    # ---- AccountPool ----
    async def list_accounts(self) -> list[dict]:
        d = await self._req("GET", "/admin/accounts")
        return d.get("accounts", d) if isinstance(d, dict) else d

    async def bind_proxy(self, account_id: str, proxy_url: str) -> dict:
        # 上游 PATCH 字段：proxy.server 可直接粘完整代理 URL（服务端拆凭据）
        return await self._req("PATCH", f"/admin/accounts/{account_id}",
                               {"proxy": {"server": proxy_url}})

    async def test_account(self, account_id: str) -> dict:
        return await self._req("POST", f"/admin/accounts/{account_id}/test", {})

    async def refresh_quota(self, account_id: str) -> dict:
        return await self._req("POST", f"/admin/accounts/{account_id}/quota", {})

    async def add_account(self, body: dict) -> dict:
        return await self._req("POST", "/admin/accounts", body)

    async def patch_account(self, account_id: str, body: dict) -> dict:
        return await self._req("PATCH", f"/admin/accounts/{account_id}", body)

    async def update_cookies(self, account_id: str, cookies: dict,
                             expires: dict | None = None) -> dict:
        body: dict = {"cookies": cookies}
        if expires:
            body["expires"] = expires
        return await self._req("POST", f"/admin/accounts/{account_id}/cookies", body)

    async def delete_account(self, account_id: str) -> dict:
        return await self._req("DELETE", f"/admin/accounts/{account_id}")

    async def clear_cooldown(self, account_id: str) -> dict:
        return await self._req("POST", f"/admin/accounts/{account_id}/clear-cooldown", {})

    async def keepalive(self, account_id: str | None = None) -> dict:
        path = f"/admin/accounts/{account_id}/keepalive" if account_id else "/admin/accounts/keepalive"
        return await self._req("POST", path, {})

    async def list_tasks(self, limit: int = 50) -> dict:
        return await self._req("GET", f"/admin/tasks?limit={limit}")

    async def delete_task(self, tid: str) -> dict:
        return await self._req("DELETE", f"/admin/tasks/{tid}")

    async def clear_tasks(self, keep: int = 0) -> dict:
        return await self._req("POST", "/admin/tasks/clear", {"keep": keep})

    async def list_media(self) -> dict:
        return await self._req("GET", "/admin/media")

    async def delete_media(self, names: list[str]) -> dict:
        return await self._req("POST", "/admin/media/delete", {"names": names})

    async def queue_settings(self) -> dict:
        return await self._req("GET", "/admin/generation-queue")

    async def save_queue_settings(self, body: dict) -> dict:
        return await self._req("PUT", "/admin/generation-queue", body)

    # ---- Chat ----
    async def chat(self, messages: list[dict],
                   account_id: Optional[str] = None) -> dict:
        # account_id 上游暂不支持指定，保留签名将来 fork 接入
        return await self._req("POST", "/v1/chat/completions",
                               {"model": "muse", "messages": messages})

    async def chat_stream(self, messages: list[dict],
                          account_id: Optional[str] = None) -> AsyncIterator[str]:
        async with httpx.AsyncClient(trust_env=False, timeout=self.timeout) as c:
            async with c.stream("POST", self.base_url + "/v1/chat/completions",
                                headers=self._headers(),
                                json={"model": "muse", "messages": messages,
                                      "stream": True}) as r:
                if r.status_code >= 400:
                    raise UpstreamError(r.status_code, await r.aread())
                async for line in r.aiter_lines():
                    if line.startswith("data:"):
                        data = line[5:].strip()
                        if data == "[DONE]":
                            break
                        try:
                            delta = json.loads(data)["choices"][0]["delta"]
                            if delta.get("content"):
                                yield delta["content"]
                        except (KeyError, IndexError, json.JSONDecodeError):
                            continue

    # ---- Media ----
    async def generate_image(self, prompt: str,
                             refs: list[str] | None = None) -> dict:
        body: dict = {"prompt": prompt}
        if refs:
            body["images"] = refs
        return await self._req("POST", "/v1/images/generations", body)

    async def generate_video(self, prompt: str,
                             first_frame: str | None = None,
                             refs: list[str] | None = None) -> dict:
        body: dict = {"prompt": prompt}
        imgs = ([first_frame] if first_frame else []) + list(refs or [])
        imgs = list(dict.fromkeys([i for i in imgs if i]))
        if imgs:
            body["image"] = imgs[0]          # 第一张作首帧
            if len(imgs) > 1:
                body["images"] = imgs       # 多首帧/参考图全量透传
        return await self._req("POST", "/v1/videos", body)

    async def poll_task(self, task_id: str) -> dict:
        return await self._req("GET", f"/v1/videos/{task_id}")
