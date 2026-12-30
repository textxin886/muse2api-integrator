#!/usr/bin/env python3
"""生成 Muse 账号登录器图标 app.ico（16/32/48/256 多尺寸）。
设计：深灰圆角底 + 橙色火花（与暗色 GUI/工作台橙色强调一致）。
用法：python make_icon.py  （需要 Pillow；产物 app.ico 随仓库提交，
构建时由 app.rc 嵌入 exe，一般不用重跑）"""
import math
from PIL import Image, ImageDraw

S = 1024  # 超采样画布，最后缩到各尺寸抗锯齿
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

# 深灰圆角底 + 顶部微光渐变
for y in range(S):
    t = y / S
    r = int(0x2A + (0x17 - 0x2A) * t)
    g = int(0x2B + (0x18 - 0x2B) * t)
    b = int(0x30 + (0x1B - 0x30) * t)
    d.line([(0, y), (S, y)], fill=(r, g, b, 255))
mask = Image.new("L", (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle([8, 8, S - 8, S - 8], radius=210, fill=255)
img.putalpha(mask)
d = ImageDraw.Draw(img)
d.rounded_rectangle([10, 10, S - 10, S - 10], radius=208,
                    outline=(0x3F, 0x40, 0x46, 255), width=6)

# 橙色火花：8 条渐细光芒 + 中心圆（长短交替）
cx = cy = S // 2
orange = (0xF0, 0x6A, 0x1A, 255)
light = (0xFF, 0xB2, 0x7A, 255)
for i in range(8):
    ang = math.radians(i * 45 - 90)
    length = 330 if i % 2 == 0 else 225
    width = 62 if i % 2 == 0 else 46
    tip = (cx + length * math.cos(ang), cy + length * math.sin(ang))
    perp = ang + math.pi / 2
    base_r = 70
    bx, by = cx + base_r * math.cos(ang), cy + base_r * math.sin(ang)
    p1 = (bx + width / 2 * math.cos(perp), by + width / 2 * math.sin(perp))
    p2 = (bx - width / 2 * math.cos(perp), by - width / 2 * math.sin(perp))
    d.polygon([p1, tip, p2], fill=orange if i % 2 == 0 else light)
d.ellipse([cx - 88, cy - 88, cx + 88, cy + 88], fill=orange)
d.ellipse([cx - 40, cy - 40, cx + 40, cy + 40], fill=(255, 255, 255, 255))

img.save("app.ico", format="ICO",
         sizes=[(256, 256), (48, 48), (32, 32), (16, 16)])
img.resize((256, 256), Image.LANCZOS).save("app-icon-preview.png")
print("app.ico written (16/32/48/256)")
