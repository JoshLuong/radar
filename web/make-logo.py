"""RADAR icon PNGs: the wordmark R Λ D Λ Я in the app's own face (Helvetica Neue Bold), gold on black.
Also web/og-image.png (link preview). Usage: python3 -I web/make-logo.py        (from the repo root; macOS fonts; rewrites the icon PNGs)"""
from PIL import Image, ImageDraw, ImageFont, ImageOps

FG, BG = (132, 105, 0), (0, 0, 0)   # --fg and the page's black
FONT = "/System/Library/Fonts/HelveticaNeue.ttc"   # index 1 = Bold

def mark(px, tracking):
    f = ImageFont.truetype(FONT, px, index=1)
    tiles, x = [], 0
    for i, ch in enumerate("RΛDΛR"):
        l, t, r, b = f.getbbox(ch)
        m = Image.new("L", (r - l, b - t), 0); ImageDraw.Draw(m).text((-l, -t), ch, font=f, fill=255)
        if i == 4: m = ImageOps.mirror(m)
        tiles.append((x, t, m)); x += m.width + tracking
    top = min(t for _, t, _ in tiles)
    out = Image.new("L", (x - tracking, max(t + m.height for _, t, m in tiles) - top), 0)
    for x0, t, m in tiles: out.paste(m, (x0, t - top))
    return out

def png(path, size, fill):
    S = 4; w = round(size * S * fill)
    m = mark(100, 22); m = m.resize((w, round(m.height * w / m.width)), Image.LANCZOS)
    img = Image.new("RGB", (size * S, size * S), BG)
    img.paste(Image.new("RGB", m.size, FG), ((size * S - m.width) // 2, (size * S - m.height) // 2), m)
    img.resize((size, size), Image.LANCZOS).save(path, optimize=True)

def og(path, w=1200, h=630, fill=0.6):   # link-preview card
    S = 2; m = mark(100, 22); mw = round(w * S * fill); m = m.resize((mw, round(m.height * mw / m.width)), Image.LANCZOS)
    img = Image.new("RGB", (w * S, h * S), BG)
    img.paste(Image.new("RGB", m.size, FG), ((w * S - m.width) // 2, (h * S - m.height) // 2), m)
    img.resize((w, h), Image.LANCZOS).save(path, optimize=True)

if __name__ == "__main__":
    png("assets/icon.png", 117, 0.8)             # Tizen widget icon
    png("web/icon-192.png", 192, 0.66)           # install icons: inside the 80% maskable safe zone
    png("web/icon-512.png", 512, 0.66)
    png("web/apple-touch-icon.png", 180, 0.66)
    png("web/favicon-32.png", 32, 0.94)
    og("web/og-image.png")
