"""Draw the home-screen icons (the brand mark: green bar over blue bar on a dark gradient tile) as PNG files.

Standard library only: shapes are drawn with a signed distance to a rounded rectangle, which gives smooth
(anti-aliased) edges without supersampling; the PNG is written by hand with zlib + struct.

Run from anywhere:   python deployment/ops-page/tools/make_icons.py
Writes www/icons/icon-192.png, icon-512.png, maskable-512.png, apple-touch-icon.png (180) and icon.svg.
The output is deterministic, so running it again gives the same bytes.
"""

import math
import os
import struct
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "www", "icons")

TILE_FROM = (0x1E, 0x3A, 0x5F)  # top-left of the 135deg gradient (same as .brand-mark)
TILE_TO = (0x0F, 0x2A, 0x24)  # bottom-right
GREEN = (0x34, 0xD3, 0x99)
BLUE = (0x60, 0xA5, 0xFA)

# Geometry of .brand-mark in style.css, in units of the tile side: a 38 px tile, 8 px padding, 4 px gap,
# bars 22 x 9 px with a 3 px radius, tile radius 12 px.
TILE_RADIUS = 12 / 38
BAR_LEFT, BAR_RIGHT = 8 / 38, 30 / 38
BAR1 = (8 / 38, 17 / 38)
BAR2 = (21 / 38, 30 / 38)
BAR_RADIUS = 3 / 38


def rounded_rect_sdf(px, py, x0, y0, x1, y1, r):
    """Signed distance from (px, py) to a rounded rectangle; negative inside."""
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    hx, hy = (x1 - x0) / 2 - r, (y1 - y0) / 2 - r
    dx, dy = abs(px - cx) - hx, abs(py - cy) - hy
    outside = math.hypot(max(dx, 0.0), max(dy, 0.0))
    inside = min(max(dx, dy), 0.0)
    return outside + inside - r


def coverage(sdf):
    """Share of a pixel covered by a shape, from its distance to the edge (in pixels)."""
    return min(1.0, max(0.0, 0.5 - sdf))


def blend(dst, src, a):
    return tuple(d + (s - d) * a for d, s in zip(dst, src))


def draw(size, full_bleed, content_scale):
    """RGBA rows for one icon.

    full_bleed: the gradient fills the whole square (maskable and Apple icons; the OS cuts the shape);
                otherwise a rounded tile on a transparent background.
    content_scale: the bars are drawn as on a tile of this share of the icon, centred (smaller for maskable,
                   so they stay inside the 80 % safe circle).
    """
    rows = []
    off = (1 - content_scale) / 2 * size
    unit = content_scale * size
    bars = []
    for (y0, y1), color in ((BAR1, GREEN), (BAR2, BLUE)):
        bars.append(((off + BAR_LEFT * unit, off + y0 * unit, off + BAR_RIGHT * unit, off + y1 * unit), color))
    bar_r = BAR_RADIUS * unit
    tile_r = TILE_RADIUS * size
    for y in range(size):
        row = bytearray()
        py = y + 0.5
        for x in range(size):
            px = x + 0.5
            t = (px + py) / (2 * size)
            rgb = blend(TILE_FROM, TILE_TO, t)
            if full_bleed:
                alpha = 1.0
            else:
                alpha = coverage(rounded_rect_sdf(px, py, 0, 0, size, size, tile_r))
            for box, color in bars:
                a = coverage(rounded_rect_sdf(px, py, *box, bar_r))
                if a:
                    rgb = blend(rgb, color, a)
            row += bytes((round(rgb[0]), round(rgb[1]), round(rgb[2]), round(alpha * 255)))
        rows.append(bytes(row))
    return rows


def png_bytes(size, rows):
    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    raw = b"".join(b"\x00" + r for r in rows)  # filter type 0 (none) on every row
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)  # 8-bit RGBA, no interlace
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")


SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 38 38">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#1e3a5f"/>
      <stop offset="1" stop-color="#0f2a24"/>
    </linearGradient>
  </defs>
  <rect width="38" height="38" rx="12" fill="url(#g)"/>
  <rect x="8" y="8" width="22" height="9" rx="3" fill="#34d399"/>
  <rect x="8" y="21" width="22" height="9" rx="3" fill="#60a5fa"/>
</svg>
"""

# name, size, full_bleed, content_scale
ICONS = [
    ("icon-192.png", 192, False, 1.0),
    ("icon-512.png", 512, False, 1.0),
    ("maskable-512.png", 512, True, 0.8),  # bar corners 0.33 of the side from the centre (safe circle 0.40)
    ("apple-touch-icon.png", 180, True, 0.9),  # iOS rounds the corners itself and fills transparency black
]


def main():
    os.makedirs(OUT, exist_ok=True)
    for name, size, full_bleed, scale in ICONS:
        with open(os.path.join(OUT, name), "wb") as f:
            f.write(png_bytes(size, draw(size, full_bleed, scale)))
        print("wrote", name, size)
    with open(os.path.join(OUT, "icon.svg"), "w", encoding="ascii", newline="\n") as f:
        f.write(SVG)
    print("wrote icon.svg")


if __name__ == "__main__":
    main()
