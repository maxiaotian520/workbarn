#!/usr/bin/env python3
"""Generates every brand image from one definition of the mark.

KEEP: rerun after changing the mark or the colours.

    python tools/brand/make_icons.py

Needs Pillow. Writes the application icons (png / ico / icns), the web and PWA
icons, the in-app logo (png + svg) and the default theme cover.
"""
from __future__ import annotations

import os

from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))

BACKGROUND = (178, 58, 46)  # barn red
MARK = (255, 246, 229)  # cream
UNIT = 1024  # design grid

# The mark on a 1024 grid: a gambrel-roof barn with a door and a loft window.
BARN = [(232, 800), (232, 500), (330, 330), (512, 228), (694, 330), (792, 500), (792, 800)]
DOOR = (436, 568, 588, 800)
LOFT = (512, 404, 46)  # centre x, centre y, radius
CORNER = 228


def draw_mark(size: int, background: bool = True, pad: float = 0.0) -> Image.Image:
    """Renders the mark at `size` px. `pad` shrinks the tile (0.1 = 10% margin on each side)."""
    scale = 4
    canvas = size * scale
    image = Image.new('RGBA', (canvas, canvas), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    inset = canvas * pad
    factor = (canvas - 2 * inset) / UNIT

    def point(x: float, y: float) -> 'tuple[float, float]':
        return (inset + x * factor, inset + y * factor)

    hole = BACKGROUND if background else (0, 0, 0, 0)
    if background:
        draw.rounded_rectangle([point(0, 0), point(UNIT, UNIT)], radius=CORNER * factor, fill=BACKGROUND)
    draw.polygon([point(x, y) for x, y in BARN], fill=MARK)
    draw.rectangle([point(DOOR[0], DOOR[1]), point(DOOR[2], DOOR[3] + 2)], fill=hole)
    cx, cy, radius = LOFT
    draw.ellipse([point(cx - radius, cy - radius), point(cx + radius, cy + radius)], fill=hole)
    return image.resize((size, size), Image.LANCZOS)


def svg(background: bool = True) -> str:
    points = ' '.join('%d,%d' % p for p in BARN)
    fill = '#%02x%02x%02x' % MARK
    back = '#%02x%02x%02x' % BACKGROUND
    parts = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" role="img" aria-label="Workbarn">']
    if background:
        parts.append('<rect width="1024" height="1024" rx="%d" fill="%s"/>' % (CORNER, back))
    door = 'M%d %dH%dV%dH%dZ' % (DOOR[0], DOOR[1], DOOR[2], DOOR[3], DOOR[0])
    cx, cy, radius = LOFT
    loft = 'M%d %da%d %d 0 1 0 %d 0a%d %d 0 1 0 -%d 0Z' % (cx - radius, cy, radius, radius, 2 * radius, radius, radius, 2 * radius)
    parts.append('<path fill="%s" fill-rule="evenodd" d="M%sZ %s %s"/>' % (fill, ' L'.join(points.split(' ')), door, loft))
    parts.append('</svg>')
    return ''.join(parts) + '\n'


def font(size: int) -> ImageFont.FreeTypeFont:
    for name in ('segoeuib.ttf', 'segoeui.ttf', 'arialbd.ttf', 'DejaVuSans-Bold.ttf'):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    return ImageFont.load_default()


def theme_cover(width: int, height: int) -> Image.Image:
    """Thumbnail shown for the default theme in appearance settings."""
    image = Image.new('RGB', (width, height), (24, 26, 31))
    draw = ImageDraw.Draw(image)
    draw.rectangle([0, 0, int(width * 0.22), height], fill=(32, 35, 42))
    for row in range(5):
        top = int(height * (0.2 + row * 0.11))
        draw.rounded_rectangle([int(width * 0.03), top, int(width * 0.19), top + int(height * 0.05)], radius=6, fill=(48, 52, 62))
    mark = draw_mark(int(height * 0.3))
    image.paste(mark, (int(width * 0.61 - mark.width / 2), int(height * 0.26)), mark)
    label = font(int(height * 0.085))
    text = 'Workbarn'
    box = draw.textbbox((0, 0), text, font=label)
    draw.text((int(width * 0.61 - (box[2] - box[0]) / 2), int(height * 0.62)), text, font=label, fill=(236, 238, 242))
    return image


def save(image: Image.Image, relative: str, **options) -> None:
    path = os.path.join(ROOT, relative)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    image.save(path, **options)
    print('wrote', relative)


def main() -> None:
    full = draw_mark(1024)
    save(full, 'resources/app.png')
    save(draw_mark(1024, pad=0.08), 'resources/app_dev.png')
    save(full, 'resources/app.ico', sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    save(draw_mark(1024, pad=0.08), 'resources/app.icns')
    for size in (180, 192, 512):
        save(draw_mark(size), 'public/pwa/icon-%d.png' % size)
    save(draw_mark(512), 'packages/desktop/src/renderer/assets/logos/brand/app.png')
    with open(os.path.join(ROOT, 'packages/desktop/src/renderer/assets/logos/brand/app.svg'), 'w', encoding='utf-8', newline='\n') as handle:
        handle.write(svg())
    print('wrote packages/desktop/src/renderer/assets/logos/brand/app.svg')
    cover_path = 'packages/desktop/src/renderer/assets/themes/default-theme.png'
    existing = os.path.join(ROOT, cover_path)
    size = Image.open(existing).size if os.path.exists(existing) else (960, 600)
    save(theme_cover(*size), cover_path)


if __name__ == '__main__':
    main()
