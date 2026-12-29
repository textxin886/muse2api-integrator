"""内核管理：kernels/<id>/kernel.json 清单驱动，一内核一文件夹。

隔离设计：仓库只带清单不带内核本体，用户在面板点下载/更新。
- git 内核：download=git clone 到 path，update=备份 data/.env 后 git pull --ff-only
- pip 内核：download/update=在 path 的 venv 里 pip install (-U) package
- local 内核：只展示版本，不下载不更新
upstream 只 git pull，永不改其文件。
"""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
import tarfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]          # integrator/
KERNELS = ROOT / "kernels"


def _manifests() -> list[dict]:
    out = []
    if KERNELS.is_dir():
        for p in sorted(KERNELS.glob("*/kernel.json")):
            try:
                out.append(json.loads(p.read_text(encoding="utf-8")))
            except (OSError, json.JSONDecodeError):
                continue
    return out


def _get(kid: str) -> dict | None:
    return next((m for m in _manifests() if m.get("id") == kid), None)


def _run(cmd: list[str], cwd: Path | None = None, timeout: int = 300) -> str:
    r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True,
                       timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout or "命令失败")[-500:])
    return r.stdout.strip()


def _current(m: dict) -> dict:
    path = ROOT / m.get("path", "")
    info = {"installed": path.exists(), "version": None}
    try:
        if m["type"] == "git" and (path / ".git").exists():
            info["version"] = _run(["git", "-C", str(path), "rev-parse",
                                    "--short", "HEAD"], timeout=30)
            info["version_full"] = _run(["git", "-C", str(path),
                                         "rev-parse", "HEAD"], timeout=30)
        elif m["type"] == "pip":
            py = path / "bin" / "python"
            if py.exists():
                out = _run([str(py), "-m", "pip", "show", m["package"]],
                           timeout=60)
                info["version"] = next((l.split(":", 1)[1].strip()
                                        for l in out.splitlines()
                                        if l.startswith("Version:")), None)
                info["installed"] = info["version"] is not None
        elif m["type"] == "local":
            sj = path / "skill.json"
            if sj.is_file():
                info["version"] = json.loads(
                    sj.read_text(encoding="utf-8")).get("version")
    except Exception as e:  # 版本读不到不拖垮列表
        info["error"] = str(e)[:200]
    return info


def list_kernels() -> dict:
    return {"kernels": [{**m, **_current(m)} for m in _manifests()]}


def _check(m: dict) -> dict:
    cur = _current(m)
    latest = None
    if m["type"] == "git":
        # 在内核目录内跑，借用仓库 git config 里的代理（服务器直连 GitHub 不通）
        path = ROOT / m.get("path", "")
        out = _run(["git", "ls-remote", m["source"], "HEAD"],
                   cwd=path if (path / ".git").exists() else None, timeout=60)
        latest = out.split()[0] if out else None
        has = bool(latest and cur.get("version_full") != latest)
        return {**cur, "latest": latest[:7] if latest else None,
                "has_update": has}
    if m["type"] == "pip":
        import urllib.request
        with urllib.request.urlopen(
                f"https://pypi.org/pypi/{m['package']}/json",
                timeout=30) as r:
            latest = json.loads(r.read())["info"]["version"]
        return {**cur, "latest": latest,
                "has_update": bool(latest and cur.get("version") != latest)}
    return {**cur, "latest": cur.get("version"), "has_update": False}


async def check(kid: str) -> dict:
    m = _get(kid)
    if not m:
        raise KeyError(kid)
    return {"id": kid, **await asyncio.to_thread(_check, m)}


def _backup() -> str:
    """更新前备份 data/ 与 .env 到 data/backups/。"""
    dst = ROOT / "data" / "backups"
    dst.mkdir(parents=True, exist_ok=True)
    name = f"pre-update-{time.strftime('%Y%m%d-%H%M%S')}.tar.gz"
    with tarfile.open(dst / name, "w:gz") as tar:
        for item in ("data/accounts.json", ".env"):
            p = ROOT / item
            if p.is_file():
                tar.add(p, arcname=item)
    return name


def _download(m: dict) -> dict:
    path = ROOT / m["path"]
    if m["type"] == "git":
        if (path / ".git").exists():
            return {"ok": True, "note": "已存在，未重复下载"}
        path.parent.mkdir(parents=True, exist_ok=True)
        _run(["git", "clone", "--depth", "50", m["source"], str(path)],
             timeout=600)
    elif m["type"] == "pip":
        if not (path / "bin" / "python").exists():
            _run(["python3", "-m", "venv", str(path)], timeout=300)
        _run([str(path / "bin" / "python"), "-m", "pip", "install",
              m["package"]], timeout=600)
    else:
        return {"ok": True, "note": "本地内核随仓库，无需下载"}
    return {"ok": True, **_current(m)}


def _update(m: dict) -> dict:
    backup = _backup()
    path = ROOT / m["path"]
    if m["type"] == "git":
        if not (path / ".git").exists():
            return {"ok": False, "backup": backup,
                    "error": "内核未下载，先点下载"}
        # 只 pull 不改文件；有本地改动直接报错不硬覆盖
        dirty = _run(["git", "-C", str(path), "status", "--porcelain"],
                     timeout=30)
        if dirty:
            return {"ok": False, "backup": backup,
                    "error": "内核目录有本地改动，已中止更新（不硬覆盖）"}
        out = _run(["git", "-C", str(path), "pull", "--ff-only"],
                   timeout=600)
        return {"ok": True, "backup": backup, "output": out[-500:],
                **_current(m), "note": "更新后请重启服务生效"}
    if m["type"] == "pip":
        out = _run([str(path / "bin" / "python"), "-m", "pip", "install",
                    "-U", m["package"]], timeout=600)
        return {"ok": True, "backup": backup, "output": out[-500:],
                **_current(m)}
    return {"ok": True, "backup": backup, "note": "本地内核无需更新"}


async def download(kid: str) -> dict:
    m = _get(kid)
    if not m:
        raise KeyError(kid)
    return {"id": kid, **await asyncio.to_thread(_download, m)}


async def update(kid: str) -> dict:
    m = _get(kid)
    if not m:
        raise KeyError(kid)
    return {"id": kid, **await asyncio.to_thread(_update, m)}


def _update_all() -> dict:
    """批量更新：逐个串行检测，只更新有新版的已安装内核，汇总结果。

    每个内核更新前各自备份（_update 内 _backup）；单个失败不拖垮其余。
    """
    results = []
    for m in _manifests():
        kid = m.get("id")
        if m.get("update") == "none" or m.get("type") == "local":
            results.append({"id": kid, "name": m.get("name"),
                            "status": "skipped", "note": "本地内核无需更新"})
            continue
        try:
            chk = _check(m)
        except Exception as e:
            results.append({"id": kid, "name": m.get("name"),
                            "status": "failed", "error": f"检测失败: {e}"[:300]})
            continue
        if not chk.get("installed"):
            results.append({"id": kid, "name": m.get("name"),
                            "status": "skipped", "note": "未下载，先点下载",
                            "latest": chk.get("latest")})
            continue
        if not chk.get("has_update"):
            results.append({"id": kid, "name": m.get("name"),
                            "status": "latest", "version": chk.get("version"),
                            "latest": chk.get("latest")})
            continue
        try:
            r = _update(m)
            results.append({"id": kid, "name": m.get("name"),
                            "status": "updated" if r.get("ok") else "failed",
                            "from": chk.get("version"),
                            "latest": chk.get("latest"),
                            "version": r.get("version"),
                            "backup": r.get("backup"),
                            "error": r.get("error"), "note": r.get("note")})
        except Exception as e:
            results.append({"id": kid, "name": m.get("name"),
                            "status": "failed", "error": str(e)[:300]})
    summary = {s: sum(1 for r in results if r["status"] == s)
               for s in ("updated", "latest", "skipped", "failed")}
    return {"ok": summary["failed"] == 0, "summary": summary,
            "results": results,
            "note": "有内核更新时请重启服务生效" if summary["updated"] else "无可更新内核"}


async def update_all() -> dict:
    return await asyncio.to_thread(_update_all)
