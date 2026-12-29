"""一键更新本体：下载 GitHub Release 绿色包覆盖程序文件。

保留不动：data/（账号/媒体/密码哈希）、.env、config.json（上号器配置）、
upstream/ 内核、runtime/ 包内 Python、venv*、logs/、profiles/。
runtime 不覆盖：正在运行的 Python/DLL 在 Windows 上被锁定，硬覆盖必失败；
依赖大版本变化时请下载新版绿色包。exe 同理不硬覆盖运行中的文件，
写成 <名字>.exe.new，launcher 下次启动时自动换上（见 launcher.py）。
更新前备份被覆盖的程序文件到 data/backup-update-<时间戳>/，失败自动回滚。
更新后重启 shell 进程生效，exe 在下次启动启动器时生效。
"""
from __future__ import annotations

import os
import platform
import shutil
import tarfile
import time
import zipfile
from pathlib import Path

import httpx
from fastapi import HTTPException

ROOT = Path(__file__).resolve().parents[2]
KEEP = {"data", ".env", "config.json", "upstream", "runtime", "logs",
        "profiles", "dist", "tmp", "venv", "venv-cleanup", ".git",
        "__pycache__"}
REPO = "textxin886/muse2api-integrator"


def _asset_name() -> str:
    return ("muse2api-green-windows.zip" if os.name == "nt"
            else "muse2api-green-linux.tar.gz")


async def _latest() -> dict:
    async with httpx.AsyncClient(timeout=20, follow_redirects=True) as c:
        r = await c.get(f"https://api.github.com/repos/{REPO}/releases/latest",
                        headers={"Accept": "application/vnd.github+json",
                                 "User-Agent": "muse2api-integrator"})
    if r.status_code != 200:
        raise HTTPException(502, f"查最新版失败 HTTP {r.status_code}")
    return r.json()


def _ver_tuple(v: str):
    return tuple(int(x) if x.isdigit() else 0
                 for x in (v or "0").split(".")[:3])


def _safe_members(names):
    for n in names:
        parts = Path(n).parts
        if n.startswith("/") or ".." in parts:
            raise HTTPException(400, f"更新包含不安全路径 {n}")


async def apply_update() -> dict:
    rel = await _latest()
    latest = (rel.get("tag_name") or "").lstrip("v")
    cur = (ROOT / "VERSION").read_text(encoding="utf-8").strip() \
        if (ROOT / "VERSION").is_file() else "0.0.0"
    if _ver_tuple(latest) <= _ver_tuple(cur):
        return {"ok": True, "from": cur, "to": cur, "copied": [],
                "backup": "", "note": f"已是最新版 v{cur}，无需更新"}
    asset = next((a for a in rel.get("assets", [])
                  if a.get("name") == _asset_name()), None)
    if not asset:
        raise HTTPException(502, f"最新版没有本平台包 {_asset_name()}")
    ts = time.strftime("%Y%m%d-%H%M%S")
    stage = ROOT / "data" / f".update-stage-{ts}"
    backup = ROOT / "data" / f"backup-update-{ts}"
    stage.mkdir(parents=True, exist_ok=True)
    pkg = stage / asset["name"]
    try:
        async with httpx.AsyncClient(timeout=300, follow_redirects=True) as c:
            async with c.stream("GET", asset["browser_download_url"]) as r:
                if r.status_code != 200:
                    raise HTTPException(502, f"下载更新包失败 HTTP {r.status_code}")
                with pkg.open("wb") as f:
                    async for chunk in r.aiter_bytes(1 << 20):
                        f.write(chunk)
        extract = stage / "extract"
        extract.mkdir()
        if pkg.suffix == ".zip":
            with zipfile.ZipFile(pkg) as z:
                _safe_members(z.namelist())
                z.extractall(extract)
        else:
            with tarfile.open(pkg) as t:
                _safe_members(t.getnames())
                t.extractall(extract)
        # 包内可能多一层目录，找到含 VERSION/shell 的根
        src = extract
        if not (src / "shell").is_dir():
            cands = [d for d in extract.iterdir() if (d / "shell").is_dir()]
            if not cands:
                raise HTTPException(400, "更新包结构不对，找不到 shell/")
            src = cands[0]
        # 备份 + 覆盖（保留 KEEP）
        backup.mkdir(parents=True, exist_ok=True)
        copied = []
        pending_exe = []
        try:
            for item in src.iterdir():
                if item.name in KEEP:
                    continue
                dst = ROOT / item.name
                # 先登记再覆盖：中途失败也要能回滚这一项
                copied.append(item.name)
                if dst.exists():
                    bak = backup / item.name
                    if dst.is_dir():
                        shutil.copytree(dst, bak, ignore=shutil.ignore_patterns(
                            "__pycache__", "data", ".env"))
                    else:
                        shutil.copy2(dst, bak)
                if item.is_dir():
                    shutil.copytree(item, dst, dirs_exist_ok=True,
                                    ignore=shutil.ignore_patterns("__pycache__"))
                elif item.suffix.lower() == ".exe":
                    # 运行中的 exe 不能覆盖：写 .new，下次启动 launcher 时换上
                    shutil.copy2(item, ROOT / (item.name + ".new"))
                    pending_exe.append(item.name)
                else:
                    shutil.copy2(item, dst)
        except Exception as e:
            # 回滚
            for name in copied:
                bak, dst = backup / name, ROOT / name
                try:
                    (ROOT / (name + ".new")).unlink(missing_ok=True)
                    if bak.is_dir():
                        shutil.copytree(bak, dst, dirs_exist_ok=True)
                    elif bak.exists():
                        shutil.copy2(bak, dst)
                except Exception:
                    pass
            raise HTTPException(500, f"更新失败已回滚: {e}")
        note = ("程序文件已更新，data/.env/config.json/账号状态保留；"
                "点重启或重启服务后生效")
        if pending_exe:
            note += ("；" + "、".join(pending_exe) +
                     " 将在下次启动启动器时自动换新版")
        return {"ok": True, "from": cur, "to": latest, "copied": copied,
                "pending_exe": pending_exe,
                "backup": str(backup.relative_to(ROOT)), "note": note}
    finally:
        shutil.rmtree(stage, ignore_errors=True)


def restart_shell():
    """以原启动参数重启当前 shell 进程（upstream 不动）。"""
    import sys
    os.chdir(ROOT / "shell")
    os.execv(sys.executable, [sys.executable] + sys.argv)
