"""Render the add-on icon: two devices exchanging a document.

Two variants are produced: a detailed one for 48/96 px, and a compact one where
inner screens are dropped and strokes are thicker, so 16/32 px stay readable.
"""

from pathlib import Path

from PIL import Image, ImageDraw

OUT = Path("D:/ActiveProjects/2026-11_Zotero附件管家/addon/content/icons")
OUT.mkdir(parents=True, exist_ok=True)
S = 1024

TOP = (79, 70, 229)
BOTTOM = (124, 58, 237)
WHITE = (255, 255, 255, 255)


def background() -> Image.Image:
    bg = Image.new("RGB", (S, S))
    px = bg.load()
    for y in range(S):
        for x in range(S):
            t = min(1.0, x / S * 0.35 + y / S * 0.65)
            px[x, y] = tuple(
                int(TOP[i] + (BOTTOM[i] - TOP[i]) * t) for i in range(3)
            )
    mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        [0, 0, S - 1, S - 1], radius=232, fill=255
    )
    icon = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    icon.paste(bg, (0, 0), mask)
    return icon


def arrow(d, tail_x, tip_x, y, width, head):
    direction = 1 if tip_x > tail_x else -1
    d.line(
        [tail_x, y, tip_x - direction * head * 0.85, y], fill=WHITE, width=width
    )
    d.polygon(
        [
            (tip_x, y),
            (tip_x - direction * head, y - head * 0.72),
            (tip_x - direction * head, y + head * 0.72),
        ],
        fill=WHITE,
    )


def render(compact: bool) -> Image.Image:
    icon = background()
    d = ImageDraw.Draw(icon)

    if compact:
        # At 16 px the devices turn to mush: keep only the exchange arrows,
        # which is the part that still reads as "sync" at that size.
        arrow(d, 150, 860, 400, 150, 200)
        arrow(d, 874, 164, 626, 150, 200)
        return icon

    # phone
    d.rounded_rectangle([200, 286, 396, 700], radius=52, outline=WHITE, width=42)
    d.rounded_rectangle(
        [248, 348, 348, 618], radius=16, fill=(255, 255, 255, 90)
    )
    d.ellipse([283, 640, 313, 670], fill=WHITE)
    # laptop
    d.rounded_rectangle([628, 286, 848, 632], radius=34, outline=WHITE, width=42)
    d.rounded_rectangle(
        [676, 336, 800, 580], radius=14, fill=(255, 255, 255, 90)
    )
    d.rounded_rectangle([560, 644, 916, 700], radius=26, fill=WHITE)
    # exchange
    arrow(d, 412, 612, 404, 52, 66)
    arrow(d, 612, 412, 556, 52, 66)
    return icon


detailed = render(compact=False)
compact = render(compact=True)

for name, img, size in [
    ("favicon.png", detailed, 96),
    ("favicon@0.5x.png", detailed, 48),
    ("icon-96.png", detailed, 96),
    ("icon-32.png", compact, 32),
    ("icon-16.png", compact, 16),
]:
    img.resize((size, size), Image.LANCZOS).save(OUT / name, "PNG", optimize=True)
    print(f"{name}: {size}x{size}")

svg = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {S} {S}" width="512" height="512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#4f46e5"/>
      <stop offset="1" stop-color="#7c3aed"/>
    </linearGradient>
  </defs>
  <rect width="{S}" height="{S}" rx="232" fill="url(#bg)"/>
  <g fill="none" stroke="#fff" stroke-width="42">
    <rect x="221" y="286" width="154" height="414" rx="52"/>
    <rect x="649" y="286" width="178" height="346" rx="34"/>
  </g>
  <g fill="#fff" fill-opacity=".35">
    <rect x="248" y="348" width="100" height="270" rx="16"/>
    <rect x="676" y="336" width="124" height="244" rx="14"/>
  </g>
  <circle cx="298" cy="655" r="15" fill="#fff"/>
  <rect x="581" y="644" width="335" height="56" rx="26" fill="#fff"/>
  <g fill="#fff">
    <rect x="412" y="378" width="140" height="52" rx="26"/>
    <path d="M612 404l-66-48v96z"/>
    <rect x="472" y="530" width="140" height="52" rx="26"/>
    <path d="M412 556l66 48v-96z"/>
  </g>
</svg>
'''
(OUT / "icon.svg").write_text(svg, encoding="utf-8")
print("icon.svg written")
