"""Solve the Proton 2D jigsaw captcha from the raw bg + piece images.

Reads cap-bg.bin (JPEG 370x400) and cap-puzzle.bin (PNG RGBA 65x65).

The background contains dark puzzle-shaped holes outlined in white.  Each hole
is the piece silhouette (opaque piece alpha, 55x55) at some rotation, with the
dark interior roughly 2px eroded; decoy holes are rotated silhouettes and the
target hole matches the piece at 0 degrees.

Hole centre = centre of the dark interior bounding box (the outline is
symmetric around it).  Piece silhouette centre sits at (32.25, 31.0) in stage
coords when the piece container is at its start (32, 32); the bg is drawn at
stage y = 50.  So the drag delta is dx = hx - 32.25, dy = hy + 50 - 31.
The client's answer is { x: dx, y: dy - 50 }.

Outputs JSON: { dx, dy, answer_x, answer_y, hole, others }
"""
import json

import numpy as np
from PIL import Image
from scipy import ndimage

PIECE_CX = 32.25
PIECE_CY = 31.0
BG_Y = 50.0
MIN_IOU = 0.86


def load():
    bg = np.asarray(Image.open("cap-bg.bin").convert("RGB")).astype(np.float32)
    pz = np.asarray(Image.open("cap-puzzle.bin").convert("RGBA"))
    return bg, pz


def piece_box(pz):
    sil = ndimage.binary_fill_holes(pz[:, :, 3] > 100)
    ys, xs = np.nonzero(sil)
    return sil[ys.min():ys.max() + 1, xs.min():xs.max() + 1]


def iou_at_rot(pbox, hole_box, rot):
    t = np.rot90(pbox, rot // 90)
    ti = Image.fromarray((t * 255).astype(np.uint8)).resize((hole_box.shape[1], hole_box.shape[0]), Image.NEAREST)
    b = np.asarray(ti) > 127
    return float((b & hole_box).sum()) / float((b | hole_box).sum())


def find_holes(bg, pbox):
    v = bg.mean(axis=2)
    holes = []
    seen = []
    for th in (75.0, 85.0, 95.0, 65.0, 105.0, 115.0):
        dark = v < th
        lab, n = ndimage.label(dark)
        for i in range(1, n + 1):
            m = lab == i
            area = int(m.sum())
            if not (1100 <= area <= 3000):
                continue
            ys, xs = np.nonzero(m)
            w = xs.max() - xs.min() + 1
            h = ys.max() - ys.min() + 1
            if not (42 <= w <= 60 and 42 <= h <= 60):
                continue
            hx = (xs.min() + xs.max() + 1) / 2.0
            hy = (ys.min() + ys.max() + 1) / 2.0
            if any(abs(hx - sx) < 12 and abs(hy - sy) < 12 for sx, sy in seen):
                continue
            # fill small holes in the interior mask (image noise / highlights)
            crop = m[ys.min():ys.max() + 1, xs.min():xs.max() + 1]
            crop = ndimage.binary_fill_holes(crop)
            ious = {r: iou_at_rot(pbox, crop, r) for r in (0, 90, 180, 270)}
            best_rot = max(ious, key=ious.get)
            seen.append((hx, hy))
            holes.append({
                "cx": round(float(hx), 2), "cy": round(float(hy), 2),
                "w": int(w), "h": int(h), "area": int(area), "thr": th,
                "iou_rot0": round(ious[0], 3),
                "best_rot": best_rot, "best_iou": round(ious[best_rot], 3),
                "ious": {str(k): round(val, 3) for k, val in ious.items()},
            })
        if len(holes) >= 2:
            break
    return holes


def main():
    bg, pz = load()
    pbox = piece_box(pz)
    holes = find_holes(bg, pbox)
    if not holes:
        print(json.dumps({"error": "no hole found", "piece": list(pbox.shape)}))
        return
    # target = hole whose unrotated silhouette matches; prefer pure rot-0 match
    target = max(holes, key=lambda h: (h["iou_rot0"], h["best_rot"] == 0 and h["best_iou"], h["area"]))
    if target["iou_rot0"] < MIN_IOU:
        print(json.dumps({"error": "no unrotated hole match", "holes": holes}))
        return
    dx = target["cx"] - PIECE_CX
    dy = target["cy"] + BG_Y - PIECE_CY
    print(json.dumps({
        "dx": round(dx, 2), "dy": round(dy, 2),
        "answer_x": round(dx, 2), "answer_y": round(dy - BG_Y, 2),
        "hole": target,
        "others": [h for h in holes if h is not target],
    }))


if __name__ == "__main__":
    main()
