"""Draws the owner rich menu image (spec 9): 2500x843, four equal cells.

Run: python3 scripts/line-richmenu-image.py  (needs Pillow and Noto Sans CJK)
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

W, H = 2500, 843
CELLS = [
    ('取回回答', '取回較長的回答'),
    ('切換對話', '/chat'),
    ('狀態', '/status'),
    ('說明', '/help'),
]
BG, CARD, INK, SUB, LINE = '#F4F5F7', '#FFFFFF', '#1F2328', '#6B7280', '#D9DCE1'
BOLD = '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc'
REGULAR = '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'

img = Image.new('RGB', (W, H), BG)
draw = ImageDraw.Draw(img)
title = ImageFont.truetype(BOLD, 120, index=2)   # index 2 = TC
sub = ImageFont.truetype(REGULAR, 64, index=2)
cell = W // len(CELLS)
pad = 28
for i, (label, hint) in enumerate(CELLS):
    x0, x1 = i * cell + pad, (i + 1) * cell - pad
    draw.rounded_rectangle((x0, pad, x1, H - pad), radius=48, fill=CARD, outline=LINE, width=4)
    cx = (x0 + x1) // 2
    draw.text((cx, H // 2 - 40), label, font=title, fill=INK, anchor='mm')
    draw.text((cx, H // 2 + 110), hint, font=sub, fill=SUB, anchor='mm')

out = Path(__file__).with_name('assets') / 'line-richmenu.png'
img.save(out, optimize=True)
print(out, out.stat().st_size, 'bytes')
