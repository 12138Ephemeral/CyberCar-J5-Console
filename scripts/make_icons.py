# -*- coding: utf-8 -*-
"""Generate the Tauri app icons (no external dependencies except Pillow)."""
import math
import os

from PIL import Image, ImageDraw, ImageFont

OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src-tauri", "icons")
os.makedirs(OUT, exist_ok=True)
S = 1024

img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
# rounded-square gradient
grad = Image.new("RGBA", (S, S))
px = grad.load()
for y in range(S):
    for x in range(S):
        t = (x * 0.35 + y * 0.65) / S
        r = int(15 + (11 - 15) * t)
        g = int(44 + (110 - 44) * t)
        b = int(66 + (104 - 66) * t)
        px[x, y] = (r, g, b, 255)

mask = Image.new("L", (S, S), 0)
md = ImageDraw.Draw(mask)
r = 220
md.rectangle([48 + r, 48, S - 48 - r, S - 48], fill=255)
md.rectangle([48, 48 + r, S - 48, S - 48 - r], fill=255)
for cx, cy in ((48 + r, 48 + r), (S - 48 - r, 48 + r), (48 + r, S - 48 - r), (S - 48 - r, S - 48 - r)):
    md.ellipse([cx - r, cy - r, cx + r, cy + r], fill=255)
img.paste(grad, (0, 0), mask)

draw = ImageDraw.Draw(img)

# waveform (matches the in-app logo)
pts = []
xs = [140, 250, 330, 400, 470, 540, 610, 680, 760, 884]
ys = [560, 560, 560, 430, 690, 500, 610, 560, 560, 560]
for i in range(len(xs) - 1):
    x0, y0 = xs[i], ys[i]
    x1, y1 = xs[i + 1], ys[i + 1]
    for j in range(16):
        t = j / 15.0
        # smooth interpolation for a signal trace
        s = t * t * (3 - 2 * t)
        pts.append((x0 + (x1 - x0) * t, y0 + (y1 - y0) * s))
pts.append((xs[-1], ys[-1]))
draw.line(pts, fill=(111, 240, 216, 255), width=46, joint="curve")
draw.ellipse([xs[-1] - 26, ys[-1] - 26, xs[-1] + 26, ys[-1] + 26], fill=(111, 240, 216, 255))

# "J5" badge
font_path = None
for candidate in (
    r"C:\Windows\Fonts\segoeuib.ttf",
    r"C:\Windows\Fonts\segoeui.ttf",
    r"C:\Windows\Fonts\arialbd.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
):
    if os.path.exists(candidate):
        font_path = candidate
        break
font = ImageFont.truetype(font_path, 260) if font_path else ImageFont.load_default()
text = "J5"
tw, th = draw.textsize(text, font=font)
draw.text(((S - tw) / 2, 150), text, font=font, fill=(255, 255, 255, 255))

img.save(os.path.join(OUT, "icon.png"))
for size, name in ((32, "32x32.png"), (128, "128x128.png"), (256, "128x128@2x.png"), (512, "icon.png")):
    img.resize((size, size), Image.LANCZOS).save(os.path.join(OUT, name))
img.resize((256, 256), Image.LANCZOS).save(
    os.path.join(OUT, "icon.ico"),
    format="ICO",
    sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
)
print("icons written to", OUT)
