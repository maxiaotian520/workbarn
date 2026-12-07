#!/usr/bin/env python3
"""Generates every brand image from one definition of the mark.

KEEP: rerun after changing the mark or the colours.

    python tools/brand/make_icons.py

Needs Pillow. Writes the application icons (png / ico / icns), the web and PWA
icons, the in-app logo (png + svg) and the default theme cover.

The mark is "Forge W": two solid pieces that form a W on a near-black tile.
Large sizes use a blue-to-cyan gradient; 48 px and below use the flat variant,
because gradients turn to mud at taskbar size.
"""
from __future__ import annotations

import os

from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))

# Palette (contrast checked against WCAG AA on the three backgrounds).
BG = (8, 13, 18)  # #080D12, tile edge and page background
SURFACE = (19, 29, 39)  # #131D27
RAISED = (32, 48, 63)  # #20303F, tile centre
ACCENT = (84, 191, 255)  # #54BFFF
SECONDARY = (90, 240, 208)  # #5AF0D0
TEXT = (242, 247, 252)  # #F2F7FC

UNIT = 1024  # design grid
CORNER = 224
SMALL = 48  # this size and below use the flat variant

# The mark on a 1024 grid: the left piece carries the gradient, the right piece is solid.
LEFT = [(196, 282), (330, 282), (400, 596), (482, 408), (554, 566), (433, 768), (312, 768)]
RIGHT = [(498, 282), (630, 282), (674, 596), (760, 282), (894, 282), (756, 768), (614, 768)]


def hex_colour(colour: 'tuple[int, int, int]') -> str:
    return '#%02X%02X%02X' % colour


def diagonal_gradient(width: int, height: int, start: tuple, end: tuple) -> Image.Image:
    """Top-left to bottom-right gradient across a box, like an SVG objectBoundingBox x1=0 y1=0 x2=1 y2=1."""
    ramp = Image.new('L', (256, 256))
    ramp.putdata([(x + y) // 2 for y in range(256) for x in range(256)])
    ramp = ramp.resize((max(1, width), max(1, height)), Image.BILINEAR)
    return Image.composite(Image.new('RGBA', ramp.size, end + (255,)), Image.new('RGBA', ramp.size, start + (255,)), ramp)


def radial_tile(size: int) -> Image.Image:
    """Tile fill: RAISED in the centre fading to BG at the edge (SVG radialGradient, r = 50%)."""
    ramp = Image.radial_gradient('L').resize((size, size), Image.BILINEAR)
    return Image.composite(Image.new('RGBA', (size, size), BG + (255,)), Image.new('RGBA', (size, size), RAISED + (255,)), ramp)


def draw_mark(size: int, background: bool = True, pad: float = 0.0, flat: 'bool | None' = None) -> Image.Image:
    """Renders the mark at `size` px. `pad` shrinks the tile (0.1 = 10% margin on each side)."""
    if flat is None:
        flat = size <= SMALL
    scale = 4
    canvas = size * scale
    inset = canvas * pad
    factor = (canvas - 2 * inset) / UNIT
    tile_px = int(round(canvas - 2 * inset))

    def point(x: float, y: float) -> 'tuple[float, float]':
        return (inset + x * factor, inset + y * factor)

    image = Image.new('RGBA', (canvas, canvas), (0, 0, 0, 0))
    if background:
        mask = Image.new('L', (canvas, canvas), 0)
        ImageDraw.Draw(mask).rounded_rectangle([point(0, 0), point(UNIT, UNIT)], radius=CORNER * factor, fill=255)
        if flat:
            fill = Image.new('RGBA', (canvas, canvas), BG + (255,))
        else:
            fill = Image.new('RGBA', (canvas, canvas), (0, 0, 0, 0))
            fill.paste(radial_tile(tile_px), (int(round(inset)), int(round(inset))))
        image.paste(fill, (0, 0), mask)

    left = [point(x, y) for x, y in LEFT]
    right = [point(x, y) for x, y in RIGHT]
    if flat:
        draw = ImageDraw.Draw(image)
        draw.polygon(left, fill=ACCENT)
        draw.polygon(right, fill=ACCENT)
    else:
        xs = [p[0] for p in left]
        ys = [p[1] for p in left]
        box = (int(min(xs)), int(min(ys)), int(max(xs)) + 1, int(max(ys)) + 1)
        gradient = diagonal_gradient(box[2] - box[0], box[3] - box[1], ACCENT, SECONDARY)
        mask = Image.new('L', (canvas, canvas), 0)
        ImageDraw.Draw(mask).polygon(left, fill=255)
        layer = Image.new('RGBA', (canvas, canvas), (0, 0, 0, 0))
        layer.paste(gradient, box[:2])
        image.paste(layer, (0, 0), mask)
        ImageDraw.Draw(image).polygon(right, fill=SECONDARY)
    return image.resize((size, size), Image.LANCZOS)


def svg(background: bool = True) -> str:
    def path(points: 'list[tuple[int, int]]') -> str:
        head, *rest = points
        return 'M%d %d' % head + ''.join('L%d %d' % p for p in rest) + 'Z'

    parts = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" role="img" aria-label="Workbarn">',
        '<defs><linearGradient id="wb-ink" x1="0" y1="0" x2="1" y2="1"><stop stop-color="%s"/><stop offset="1" stop-color="%s"/></linearGradient>'
        % (hex_colour(ACCENT), hex_colour(SECONDARY)),
        '<radialGradient id="wb-tile"><stop stop-color="%s"/><stop offset="1" stop-color="%s"/></radialGradient></defs>'
        % (hex_colour(RAISED), hex_colour(BG)),
    ]
    if background:
        parts.append('<rect width="1024" height="1024" rx="%d" fill="url(#wb-tile)"/>' % CORNER)
    parts.append('<path d="%s" fill="url(#wb-ink)"/>' % path(LEFT))
    parts.append('<path d="%s" fill="%s"/>' % (path(RIGHT), hex_colour(SECONDARY)))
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
    image = Image.new('RGB', (width, height), BG)
    draw = ImageDraw.Draw(image)
    draw.rectangle([0, 0, int(width * 0.22), height], fill=SURFACE)
    for row in range(5):
        top = int(height * (0.2 + row * 0.11))
        draw.rounded_rectangle([int(width * 0.03), top, int(width * 0.19), top + int(height * 0.05)], radius=6, fill=RAISED)
    mark = draw_mark(int(height * 0.3))
    image.paste(mark, (int(width * 0.61 - mark.width / 2), int(height * 0.26)), mark)
    label = font(int(height * 0.085))
    text = 'Workbarn'
    box = draw.textbbox((0, 0), text, font=label)
    draw.text((int(width * 0.61 - (box[2] - box[0]) / 2), int(height * 0.62)), text, font=label, fill=TEXT)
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
    # Each ICO frame is drawn at its own size so the small ones get the flat variant.
    ico_sizes = [16, 24, 32, 48, 64, 128, 256]
    frames = [draw_mark(size) for size in ico_sizes]
    save(frames[-1], 'resources/app.ico', sizes=[(s, s) for s in ico_sizes], append_images=frames[:-1])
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
