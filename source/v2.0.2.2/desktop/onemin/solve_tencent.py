"""Solve Tencent slider jigsaw from tencent-bg.bin + tencent-fg.bin.
Outputs JSON: { dx, piece_center_src, hole_center_src, ... }
dx is the horizontal drag in CSS pixels for the display scale (bg display width 326 / src width).
"""
import json
import numpy as np
from PIL import Image
from scipy import ndimage

BG_FILE = "tencent-bg.bin"
FG_FILE = "tencent-fg.bin"
DISPLAY_W = 326.0

bg_img = Image.open(BG_FILE).convert("RGB")
fg_img = Image.open(FG_FILE).convert("RGBA")
bg = np.asarray(bg_img).astype(np.float32)
fg = np.asarray(fg_img)
H, W = bg.shape[:2]
scale = DISPLAY_W / W
bg_w_display = DISPLAY_W
bg_h_display = H * scale

# --- extract piece silhouette from the fg sprite ---
alpha = fg[:, :, 3] > 40
lab, n = ndimage.label(alpha)
piece = None
for i in range(1, n + 1):
    m = lab == i
    area = int(m.sum())
    if not (2000 <= area <= 20000):
        continue
    ys, xs = np.nonzero(m)
    w = xs.max() - xs.min() + 1
    h = ys.max() - ys.min() + 1
    # piece tile is roughly square-ish ~80x94, below the slider button/track
    if not (60 <= w <= 115 and 60 <= h <= 115):
        continue
    if not (0.55 <= w / float(h) <= 1.8):
        continue
    if ys.min() < 430 or xs.min() < 10:
        continue
    if piece is None or area > piece["area"]:
        piece = {"area": area, "x0": int(xs.min()), "x1": int(xs.max()), "y0": int(ys.min()), "y1": int(ys.max()), "mask": m[ys.min():ys.max() + 1, xs.min():xs.max() + 1]}
if piece is None:
    print(json.dumps({"error": "piece not found"}))
    raise SystemExit
piece_crop = piece["mask"]
pcx = (piece["x0"] + piece["x1"] + 1) / 2.0
pcy = (piece["y0"] + piece["y1"] + 1) / 2.0

# --- detect hole in the background ---
v = bg.mean(axis=2)
candidates = []
for th in (40, 50, 60, 70, 80, 90, 100, 110, 120):
    dark = v < th
    lab2, n2 = ndimage.label(dark)
    for i in range(1, n2 + 1):
        m = lab2 == i
        a = int(m.sum())
        if not (2500 <= a <= 12000):
            continue
        ys, xs = np.nonzero(m)
        w = xs.max() - xs.min() + 1
        h = ys.max() - ys.min() + 1
        if not (45 <= w <= 150 and 45 <= h <= 150):
            continue
        if not (0.5 <= w / float(h) <= 2.0):
            continue
        crop = ndimage.binary_fill_holes(m[ys.min():ys.max() + 1, xs.min():xs.max() + 1])
        # skip components touching image edges (not an interior hole)
        if xs.min() <= 1 or ys.min() <= 1 or xs.max() >= W - 2 or ys.max() >= H - 2:
            continue
        best = (-1, 0, 0)
        for k in range(4):
            t = np.rot90(piece_crop, k)
            for er in (1, 2, 3, 4):
                t2 = ndimage.binary_erosion(t, iterations=er)
                if not t2.any():
                    continue
                ti = np.asarray(Image.fromarray((t2 * 255).astype(np.uint8)).resize((crop.shape[1], crop.shape[0]), Image.NEAREST)) > 127
                iou = float((ti & crop).sum()) / float((ti | crop).sum())
                if iou > best[0]:
                    best = (iou, k * 90, er)
            # also compare padding-normalized silhouette fit via center-of-mass alignment
        candidates.append({
            "cx": round((xs.min() + xs.max() + 1) / 2.0, 2), "cy": round((ys.min() + ys.max() + 1) / 2.0, 2),
            "w": int(w), "h": int(h), "area": a, "thr": th, "iou": round(best[0], 3), "rot": best[1], "erode": best[2],
            "box": [int(xs.min()), int(ys.min()), int(xs.max() + 1), int(ys.max() + 1)],
        })
candidates.sort(key=lambda c: (c["iou"], c["rot"] == 0), reverse=True)
# dedupe by center
uniq = []
for c in candidates:
    if all(abs(c["cx"] - u["cx"]) > 8 or abs(c["cy"] - u["cy"]) > 8 for u in uniq):
        uniq.append(c)
if not uniq:
    print(json.dumps({"error": "hole not found"}))
    raise SystemExit
hole = uniq[0]
dx = (hole["cx"] - pcx) * scale
print(json.dumps({
    "dx": round(dx, 2),
    "scale": round(scale, 5),
    "piece_tile_bbox_src": [piece["x0"], piece["y0"], piece["x1"] + 1, piece["y1"] + 1],
    "piece_center_src": [pcx, pcy],
    "piece_display_size": [round((piece["x1"] - piece["x0"] + 1) * scale, 2), round((piece["y1"] - piece["y0"] + 1) * scale, 2)],
    "piece_center_display_y": round(pcy * scale, 2),
    "hole": hole,
    "hole_center_display": [round(hole["cx"] * scale, 2), round(hole["cy"] * scale, 2)],
    "other_candidates": uniq[1:4],
}))
