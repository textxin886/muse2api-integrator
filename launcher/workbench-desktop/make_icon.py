#!/usr/bin/env python3
"""生成工作台图标（纯标准库，无 Pillow 依赖）：深色圆角底 + 金色星 + 轨道环。

产物：
  assets/icon.png            512x512（文档/商店图）
  assets/icon.ico            多尺寸 PNG 内嵌 ICO（Windows exe 资源）
  ../workbench-android/res/mipmap-*/ic_launcher.png  安卓各密度图标
用法：python make_icon.py
"""
from __future__ import annotations

import math
import struct
import zlib
from pathlib import Path

HERE = Path(__file__).resolve().parent
S = 512  # 主画布


def _inside_rounded(x, y, r=112):
    cx = min(max(x, r), S - r)
    cy = min(max(y, r), S - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def render() -> list[list[tuple[int, int, int, int]]]:
    px = [[(0, 0, 0, 0)] * S for _ in range(S)]
    cx = cy = S / 2
    # 四角星（晚星）：星形线 |x|^2/3+|y|^2/3<=a^2/3，尖角在坐标轴上
    def in_star(dx, dy, a=168):
        return abs(dx) ** (2 / 3) + abs(dy) ** (2 / 3) <= a ** (2 / 3)

    for y in range(S):
        for x in range(S):
            if not _inside_rounded(x, y):
                continue
            t = y / S
            r = int(13 + 10 * t)
            g = int(17 + 12 * t)
            b = int(28 + 26 * t)  # 深蓝黑渐变底
            dx, dy = x - cx, y - cy
            d = math.hypot(dx, dy)
            # 轨道环：倾斜椭圆描边
            ex = dx * math.cos(-0.42) - dy * math.sin(-0.42)
            ey = dx * math.sin(-0.42) + dy * math.cos(-0.42)
            ring = abs(math.hypot(ex / 196, ey / 74) - 1.0)
            if ring < 0.045:
                a = max(0.0, 1 - ring / 0.045)
                r = int(r + (96 - r) * a)
                g = int(g + (165 - g) * a)
                b = int(b + (250 - b) * a)
            # 轨道上的小行星点
            if math.hypot(x - (cx + 168), y - (cy - 78)) < 17:
                r, g, b = 147, 197, 253
            # 金色四角星 + 中心辉光
            if in_star(dx, dy):
                glow = max(0.0, 1 - d / 150)
                r = int(245 + 10 * glow)
                g = int(183 + 55 * glow)
                b = int(49 + 120 * glow)
            px[y][x] = (r, g, b, 255)
    return px


def downscale(px, size):
    step = S / size
    out = []
    for oy in range(size):
        row = []
        for ox in range(size):
            x0, y0 = int(ox * step), int(oy * step)
            x1, y1 = max(x0 + 1, int((ox + 1) * step)), max(y0 + 1, int((oy + 1) * step))
            acc = [0, 0, 0, 0]
            n = 0
            for yy in range(y0, y1):
                for xx in range(x0, x1):
                    p = px[yy][xx]
                    for i in range(4):
                        acc[i] += p[i]
                    n += 1
            row.append(tuple(v // n for v in acc))
        out.append(row)
    return out


def png_bytes(px) -> bytes:
    h, w = len(px), len(px[0])
    raw = b"".join(b"\x00" + b"".join(struct.pack("4B", *p) for p in row) for row in px)

    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9))
            + chunk(b"IEND", b""))


def ico_bytes(images: list[tuple[int, bytes]]) -> bytes:
    head = struct.pack("<HHH", 0, 1, len(images))
    offset = 6 + 16 * len(images)
    entries, blobs = b"", b""
    for size, data in images:
        entries += struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32,
                               len(data), offset)
        blobs += data
        offset += len(data)
    return head + entries + blobs


def main():
    px = render()
    assets = HERE / "assets"
    assets.mkdir(exist_ok=True)
    (assets / "icon.png").write_bytes(png_bytes(px))
    ico = [(s, png_bytes(downscale(px, s))) for s in (256, 128, 64, 48, 32, 16)]
    (assets / "icon.ico").write_bytes(ico_bytes(ico))
    android = HERE.parent / "workbench-android" / "res"
    for density, size in (("mdpi", 48), ("hdpi", 72), ("xhdpi", 96),
                          ("xxhdpi", 144), ("xxxhdpi", 192)):
        d = android / f"mipmap-{density}"
        d.mkdir(parents=True, exist_ok=True)
        (d / "ic_launcher.png").write_bytes(png_bytes(downscale(px, size)))
        (d / "ic_launcher_round.png").write_bytes(png_bytes(downscale(px, size)))
    print("图标已生成：assets/icon.png、assets/icon.ico、安卓 mipmap-*")


if __name__ == "__main__":
    main()
