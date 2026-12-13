"""Renders the owner rich menu image (spec 9) from scripts/assets/line-richmenu.html.

Edit the HTML, then run:  python3 scripts/line-richmenu-image.py
Needs google-chrome (headless) and the Noto Sans CJK TC font. Output must stay
2500x843 PNG under 1 MB (LINE's limit).
"""
import subprocess
from pathlib import Path

assets = Path(__file__).resolve().with_name('assets')
html, png = assets / 'line-richmenu.html', assets / 'line-richmenu.png'
subprocess.run([
    'google-chrome', '--headless=new', '--disable-gpu', '--hide-scrollbars',
    '--force-device-scale-factor=1', '--window-size=2500,843',
    f'--screenshot={png}', html.as_uri(),
], check=True, capture_output=True)
size = png.stat().st_size
if size >= 1_000_000:
    raise SystemExit(f'{png} is {size} bytes; LINE allows under 1 MB')
print(png, size, 'bytes')
