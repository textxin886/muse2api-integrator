#!/usr/bin/env python3
"""安装专业画布 infinite-canvas 到 vendor/，并内嵌官方 Node 运行时。

三形态共用同一套布局（只维护一套代码，CI/服务器/绿色包都跑本脚本）：
  vendor/infinite-canvas/node_modules/@basketikun/infinite-canvas/dist/index.js
  runtime/node/node.exe（Windows）或 runtime/node/bin/node（Linux）+ LICENSE
  data/canvas-pro/            画布数据目录（运行时生成，不进包/不进 git）

shell 拉起画布的约定：node 运行 vendor 的 dist/index.js serve
--data-dir data/canvas-pro --port <内网端口>，只绑 127.0.0.1，
渠道 baseUrl 指自家 /v1。检测不到 Node>=22 或 vendor 时降级旧画布
（见 packaging/canvas_check.py 的检测顺序与 JSON 输出）。

版本锁定：@basketikun/infinite-canvas@1.0.0（MIT，保留其 LICENSE 与
basketikun 版权声明，见 vendor/THIRD_PARTY_NOTICES.md）；
Node v22.24.0 官方二进制，下载后按写死的 SHA-256 校验（与 nodejs.org
SHASUMS256.txt 一致），只抽 node 二进制 + LICENSE 进包，不带 npm/corepack。

用法：
  python packaging/install_canvas.py [--root <包根目录>] [--platform windows|linux]
      [--system-node]   用系统/宝塔面板已装的 Node>=22，不内嵌 runtime/node
      [--skip-node]     只装 vendor（CI 已有 Node 时也可单独验 vendor）
      [--force]         删掉已有 vendor/node_modules 与 lock 后重装

注意：必须把 infinite-canvas 作为依赖装进 vendor 目录，不能在包目录里
直接 npm install——其 package.json 的 devDependencies 含未发布的
@infinite-canvas/* 工作区包，npm 解析时会 404（--omit=dev 也一样）。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
import zipfile
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

CANVAS_PKG = "@basketikun/infinite-canvas"
CANVAS_VER = "1.0.0"
NODE_VER = "22.24.0"
NODE_MIN = 22
# 官方归档 SHA-256（nodejs.org/dist/v22.24.0/SHASUMS256.txt，2026-12-31 核对）
NODE_ARCHIVES = {
    "windows": ("node-v22.24.0-win-x64.zip",
                "4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366"),
    "linux": ("node-v22.24.0-linux-x64.tar.xz",
              "d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2"),
}
VENDOR_REL = Path("vendor") / "infinite-canvas"
ENTRY_REL = VENDOR_REL / "node_modules" / "@basketikun" / "infinite-canvas" / "dist" / "index.js"


def host_platform() -> str:
    return "windows" if os.name == "nt" else "linux"


def runtime_node(root: Path, platform: str) -> Path:
    if platform == "windows":
        return root / "runtime" / "node" / "node.exe"
    return root / "runtime" / "node" / "bin" / "node"


def node_version(node: Path | str) -> tuple[int, ...] | None:
    try:
        r = subprocess.run([str(node), "--version"], capture_output=True,
                           text=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        return None
    v = r.stdout.strip().lstrip("v")
    try:
        return tuple(int(x) for x in v.split("."))
    except ValueError:
        return None


def find_node(root: Path, platform: str) -> tuple[Path | None, str]:
    """检测顺序（与 shell 约定一致）：环境变量 > 包内 runtime/node > 系统 PATH。
    返回 (可用 node 路径或 None, 说明)。只认 >=22。"""
    cands: list[tuple[str, Path | str | None]] = [
        ("CANVAS_PRO_NODE", os.environ.get("CANVAS_PRO_NODE")),
        ("runtime/node", runtime_node(root, platform)),
        ("PATH", shutil.which("node")),
    ]
    seen = []
    for src, cand in cands:
        if not cand:
            continue
        p = Path(cand)
        if src == "runtime/node" and not p.exists():
            continue
        ver = node_version(p)
        if ver and ver[0] >= NODE_MIN:
            return p, f"{src}: {p} v{'.'.join(map(str, ver))}"
        seen.append(f"{src}={cand} 版本={ver}")
    return None, "无可用 Node>=22（" + "; ".join(seen or ["未找到 node"]) + "）"


def download_node_archive(platform: str, tmp: Path) -> Path:
    name, sha = NODE_ARCHIVES[platform]
    dst = tmp / name
    if not dst.exists():
        url = f"https://nodejs.org/dist/v{NODE_VER}/{name}"
        print(f"[canvas] 下载官方 Node v{NODE_VER}: {url}")
        urllib.request.urlretrieve(url, dst)
    got = hashlib.sha256(dst.read_bytes()).hexdigest()
    if got != sha:
        raise SystemExit(f"[canvas] Node 归档 SHA-256 校验失败: {name}\n"
                         f"  期望 {sha}\n  实际 {got}（已中止，不使用该文件）")
    print(f"[canvas] Node 归档校验通过: {name} sha256={sha[:16]}…")
    return dst


def _extract_member(archive: Path, platform: str, member_suffix: str,
                    dst: Path) -> bool:
    """从官方归档抽单个文件（按后缀匹配，容忍顶层目录名）。"""
    dst.parent.mkdir(parents=True, exist_ok=True)
    if platform == "windows":
        with zipfile.ZipFile(archive) as z:
            for n in z.namelist():
                if n.endswith("/" + member_suffix) or n == member_suffix:
                    dst.write_bytes(z.read(n))
                    return True
    else:
        with tarfile.open(archive) as t:
            for m in t.getmembers():
                if m.isfile() and (m.name.endswith("/" + member_suffix)
                                   or m.name == member_suffix):
                    f = t.extractfile(m)
                    if f:
                        dst.write_bytes(f.read())
                        return True
    return False


def _extract_npm(archive: Path, platform: str, tmp: Path) -> Path:
    """抽官方归档里的 npm 到临时目录（装 vendor 用，不进包）。返回 npm-cli.js。"""
    out = tmp / "npm-pkg"
    prefix = "node_modules/npm/" if platform == "windows" else "lib/node_modules/npm/"
    if platform == "windows":
        with zipfile.ZipFile(archive) as z:
            for n in z.namelist():
                i = n.find(prefix)
                if i >= 0 and not n.endswith("/"):
                    d = out / n[i + len(prefix):]
                    d.parent.mkdir(parents=True, exist_ok=True)
                    d.write_bytes(z.read(n))
    else:
        with tarfile.open(archive) as t:
            for m in t.getmembers():
                i = m.name.find(prefix)
                if i >= 0 and m.isfile():
                    f = t.extractfile(m)
                    if f:
                        d = out / m.name[i + len(prefix):]
                        d.parent.mkdir(parents=True, exist_ok=True)
                        d.write_bytes(f.read())
    cli = out / "bin" / "npm-cli.js"
    if not cli.exists():
        raise SystemExit("[canvas] 官方归档里没抽到 npm，无法安装 vendor")
    return cli


def ensure_embedded_node(root: Path, platform: str, tmp: Path) -> Path:
    """内嵌官方 Node 二进制到 runtime/node（只带二进制 + LICENSE）。"""
    dst = runtime_node(root, platform)
    if dst.exists() and platform == host_platform():
        ver = node_version(dst)
        if ver and ver[0] >= NODE_MIN:
            print(f"[canvas] 包内 Node 已存在: {dst} v{'.'.join(map(str, ver))}")
            return dst
    archive = download_node_archive(platform, tmp)
    member = "node.exe" if platform == "windows" else "bin/node"
    if not _extract_member(archive, platform, member, dst):
        raise SystemExit(f"[canvas] 归档里没找到 {member}")
    _extract_member(archive, platform, "LICENSE",
                    root / "runtime" / "node" / "LICENSE")
    if platform != "windows":
        dst.chmod(0o755)
    print(f"[canvas] 已内嵌 Node v{NODE_VER}: {dst} "
          f"({dst.stat().st_size // 1048576}MB)")
    return dst


def npm_command(root: Path, platform: str, tmp: Path,
                node: Path | None) -> list[str]:
    """优先用 PATH 上的 npm；没有就从官方归档抽 npm 用包内/系统 node 跑。"""
    npm = shutil.which("npm")
    if npm and platform == host_platform():
        return [npm]
    if node is None:
        raise SystemExit("[canvas] 无 npm 且无可用 Node，无法安装 vendor；"
                         "请先装 Node>=22 或去掉 --system-node/--skip-node")
    archive = download_node_archive(platform, tmp)
    cli = _extract_npm(archive, platform, tmp)
    return [str(node), str(cli)]


def trim_vendor(vendor: Path, platform: str) -> int:
    """裁剪：依赖的 .map（约5MB）+ 非本平台原生 prebuilds（约1MB）。
    不动 dist/ui（含 sponsors/plugins/assets），零功能风险优先。返回删掉字节数。"""
    freed = 0
    nm = vendor / "node_modules"
    for p in nm.rglob("*.map"):
        freed += p.stat().st_size
        p.unlink()
    keep = "win32-x64" if platform == "windows" else "linux-x64"
    for pre in nm.rglob("prebuilds"):
        if pre.is_dir():
            for d in pre.iterdir():
                if d.is_dir() and d.name != keep:
                    freed += sum(f.stat().st_size for f in d.rglob("*") if f.is_file())
                    shutil.rmtree(d)
    return freed


def write_notices(root: Path, vendor: Path):
    """生成 vendor/THIRD_PARTY_NOTICES.md：画布出处 + 全部生产依赖许可清单。
    各依赖自己的 LICENSE 文件原样留在 node_modules 里。"""
    rows = []
    for pj in sorted((vendor / "node_modules").rglob("package.json")):
        # 只收顶层与 scope 一层，跳过依赖内部嵌套的 package.json
        rel = pj.relative_to(vendor / "node_modules")
        if len(rel.parts) not in (2, 3):
            continue
        try:
            d = json.loads(pj.read_text(encoding="utf-8", errors="replace"))
        except (ValueError, OSError):
            continue
        lic = d.get("license") or d.get("licenses") or "见包内 LICENSE"
        if isinstance(lic, list):
            lic = ", ".join(str(x.get("type", x)) if isinstance(x, dict) else str(x)
                            for x in lic)
        rows.append((d.get("name", rel.parts[0]), d.get("version", "?"), str(lic)))
    lines = [
        "# 第三方组件声明（专业画布）",
        "",
        f"- 专业画布：{CANVAS_PKG}@{CANVAS_VER}，MIT License，"
        "Copyright (c) 2026 basketikun。完整许可文本见 "
        "`infinite-canvas/node_modules/@basketikun/infinite-canvas/LICENSE`，"
        "随包保留、不得删除。",
        f"- Node.js 运行时：v{NODE_VER} 官方二进制（绿色包/内嵌形态），"
        "许可文本见 `../runtime/node/LICENSE`。",
        "- 以下为画布的生产依赖（npm 安装时生成清单，各包 LICENSE 在其目录内）：",
        "",
        "| 包 | 版本 | 许可 |",
        "|---|---|---|",
    ]
    lines += [f"| {n} | {v} | {lic} |" for n, v, lic in sorted(set(rows))]
    (root / "vendor" / "THIRD_PARTY_NOTICES.md").write_text(
        "\n".join(lines) + "\n", encoding="utf-8")


def install_vendor(root: Path, platform: str, npm_cmd: list[str],
                   force: bool = False) -> Path:
    vendor = root / VENDOR_REL
    vendor.mkdir(parents=True, exist_ok=True)
    (vendor / "package.json").write_text(json.dumps({
        "name": "muse2api-canvas-vendor",
        "private": True,
        "description": "专业画布 vendor：锁定版本，勿手改；重装跑 packaging/install_canvas.py",
        "dependencies": {CANVAS_PKG: CANVAS_VER},
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if force:
        shutil.rmtree(vendor / "node_modules", ignore_errors=True)
        (vendor / "package-lock.json").unlink(missing_ok=True)
    print(f"[canvas] npm 安装 {CANVAS_PKG}@{CANVAS_VER} -> {vendor}")
    subprocess.run([*npm_cmd, "install", "--omit=dev", "--ignore-scripts",
                    "--no-audit", "--no-fund"],
                   cwd=vendor, check=True)
    entry = root / ENTRY_REL
    pkg_dir = vendor / "node_modules" / "@basketikun" / "infinite-canvas"
    ver = json.loads((pkg_dir / "package.json").read_text(encoding="utf-8"))["version"]
    assert ver == CANVAS_VER, f"画布版本不符: {ver} != {CANVAS_VER}"
    assert entry.exists(), f"画布入口缺失: {entry}"
    lic = (pkg_dir / "LICENSE").read_text(encoding="utf-8", errors="replace")
    assert "basketikun" in lic, "画布 LICENSE 出处缺失，禁止出包"
    freed = trim_vendor(vendor, platform)
    write_notices(root, vendor)
    size = sum(f.stat().st_size for f in vendor.rglob("*") if f.is_file())
    print(f"[canvas] vendor 完成: {size // 1048576}MB（裁剪省 {freed // 1048576}MB）")
    return vendor


def install(root: Path, platform: str | None = None, system_node: bool = False,
            skip_node: bool = False, force: bool = False) -> dict:
    platform = platform or host_platform()
    root = Path(root)
    (root / "data" / "canvas-pro").mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="canvas-install-") as td:
        tmp = Path(td)
        node: Path | None = None
        if not skip_node and not system_node:
            node = ensure_embedded_node(root, platform, tmp)
        if node is None:
            node, why = find_node(root, platform)
            print(f"[canvas] Node 检测: {why}")
            if node is None and (system_node or skip_node):
                raise SystemExit("[canvas] 指定了系统 Node 但没检测到 Node>=22；"
                                 "宝塔请先装 Node>=22，或去掉该选项走内嵌运行时")
        npm_cmd = npm_command(root, platform, tmp, node)
        install_vendor(root, platform, npm_cmd, force=force)
    return {"node": str(node) if node else None,
            "entry": str(root / ENTRY_REL), "platform": platform}


def main():
    ap = argparse.ArgumentParser(description="安装专业画布 vendor + Node 运行时")
    ap.add_argument("--root", default=str(Path(__file__).resolve().parent.parent),
                    help="包根目录（默认仓库根）")
    ap.add_argument("--platform", choices=["windows", "linux"], default=None)
    ap.add_argument("--system-node", action="store_true",
                    help="用系统/宝塔 Node>=22，不内嵌 runtime/node")
    ap.add_argument("--skip-node", action="store_true", help="只装 vendor")
    ap.add_argument("--force", action="store_true", help="重装 vendor")
    a = ap.parse_args()
    r = install(Path(a.root), a.platform, a.system_node, a.skip_node, a.force)
    print(f"[canvas] 完成。node={r['node']} entry={r['entry']}")
    print("[canvas] 验证: python packaging/canvas_check.py --root "
          f"{a.root} --smoke")


if __name__ == "__main__":
    main()
