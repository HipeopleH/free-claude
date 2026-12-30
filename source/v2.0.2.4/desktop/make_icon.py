"""Generate the freeclaude .ico with Pillow (build time only)."""

from __future__ import annotations

import math
from pathlib import Path

from PIL import Image, ImageDraw

SIZE = 256
ORANGE = (201, 100, 66, 255)
ORANGE_DARK = (176, 82, 52, 255)
CREAM = (249, 246, 239, 255)


def star(draw: ImageDraw.ImageDraw, cx: float, cy: float, outer: float, inner: float) -> None:
    points = []
    for index in range(16):
        angle = (math.pi * 2 * index) / 16 - math.pi / 2
        radius = outer if index % 2 == 0 else inner
        points.append((cx + math.cos(angle) * radius, cy + math.sin(angle) * radius))
    draw.polygon(points, fill=CREAM)


def main() -> None:
    image = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle((8, 8, SIZE - 8, SIZE - 8), radius=52, fill=ORANGE)
    draw.rounded_rectangle((8, 8, SIZE - 8, 132), radius=52, fill=(214, 112, 76, 255))
    draw.rounded_rectangle((8, 100, SIZE - 8, SIZE - 8), radius=40, fill=ORANGE_DARK)
    star(draw, SIZE / 2, SIZE / 2, 88, 34)
    target = Path(__file__).resolve().parent / "freeclaude.ico"
    image.save(target, sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    print(f"wrote {target}")


if __name__ == "__main__":
    main()
