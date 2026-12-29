"""适配层接口：shell 只依赖这里，不直接碰 upstream。"""
from abc import ABC, abstractmethod
from typing import AsyncIterator, Optional


class AccountPool(ABC):
    @abstractmethod
    async def list_accounts(self) -> list[dict]: ...
    @abstractmethod
    async def bind_proxy(self, account_id: str, proxy_url: str) -> dict: ...
    @abstractmethod
    async def test_account(self, account_id: str) -> dict: ...
    @abstractmethod
    async def refresh_quota(self, account_id: str) -> dict: ...


class Chat(ABC):
    @abstractmethod
    async def chat(self, messages: list[dict], account_id: Optional[str] = None) -> dict: ...
    @abstractmethod
    def chat_stream(self, messages: list[dict], account_id: Optional[str] = None) -> AsyncIterator[str]: ...


class Media(ABC):
    @abstractmethod
    async def generate_image(self, prompt: str, refs: list[str] | None = None) -> dict: ...
    @abstractmethod
    async def generate_video(self, prompt: str, first_frame: str | None = None) -> dict: ...
    @abstractmethod
    async def poll_task(self, task_id: str) -> dict: ...


class Health(ABC):
    @abstractmethod
    async def healthz(self) -> dict: ...
