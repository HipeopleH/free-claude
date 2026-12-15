/**
 * Tiny PNG reader + pixel helpers.
 *
 * The Turnstile widget paints inside a closed shadow root, so its layout is
 * invisible to DOM queries. A screenshot is the only honest source for where
 * the checkbox is; this module turns those bytes into coordinates.
 */

import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";

export function decodePng(path) {
  const buf = readFileSync(path);
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  const idat = [];

  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    pos += 4;
    const type = buf.toString("ascii", pos, pos + 4);
    pos += 4;
    const data = buf.subarray(pos, pos + len);
    pos += len;
    pos += 4; // CRC
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
  }

  const raw = inflateSync(Buffer.concat(idat));
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 3;
  const bpp = channels * (bitDepth / 8);
  const stride = width * bpp;
  const out = Buffer.alloc(height * stride);

  let rp = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[rp];
    rp += 1;
    const line = raw.subarray(rp, rp + stride);
    rp += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x += 1) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      switch (filter) {
        case 0:
          break;
        case 1:
          v = (v + a) & 255;
          break;
        case 2:
          v = (v + b) & 255;
          break;
        case 3:
          v = (v + ((a + b) >> 1)) & 255;
          break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
          break;
        }
        default:
          break;
      }
      cur[x] = v;
    }
  }

  return { width, height, channels, data: out };
}

export function pixel(img, x, y) {
  const i = (y * img.width + x) * img.channels;
  return { r: img.data[i], g: img.data[i + 1], b: img.data[i + 2] };
}

/**
 * Find the widget card: a mostly-white rectangle with a light gray border.
 * Returns the largest such rectangle in the lower half of the viewport.
 */
export function findWidgetCard(img, { minW = 90, maxW = 420, minH = 60, maxH = 260 } = {}) {
  const isBorder = (p) =>
    p.r > 150 && p.r < 232 && Math.abs(p.r - p.g) < 14 && Math.abs(p.g - p.b) < 14;

  const rows = [];
  for (let y = 0; y < img.height; y += 1) {
    let best = null;
    let runStart = -1;
    for (let x = 0; x < img.width; x += 1) {
      const hit = isBorder(pixel(img, x, y));
      if (hit && runStart < 0) runStart = x;
      if ((!hit || x === img.width - 1) && runStart >= 0) {
        const end = hit ? x : x - 1;
        const len = end - runStart + 1;
        if (len >= minW && len <= maxW) {
          if (!best || len > best.len) best = { x1: runStart, x2: end, len };
        }
        runStart = -1;
      }
    }
    if (best) rows.push({ y, ...best });
  }

  // A card is a top edge and a bottom edge with the same span.
  let best = null;
  for (const top of rows) {
    for (const bottom of rows) {
      const h = bottom.y - top.y;
      if (h < minH || h > maxH) continue;
      const dx = Math.abs(bottom.x1 - top.x1) + Math.abs(bottom.x2 - top.x2);
      if (dx > 6) continue;
      const area = top.len * h;
      if (!best || area > best.area) {
        best = {
          x: top.x1,
          y: top.y,
          w: top.len,
          h,
          area,
          top,
          bottom,
        };
      }
    }
  }
  return best;
}

/**
 * Locate the checkbox inside the card: a small square outline near the top-left.
 * Returns the center in page pixels.
 */
export function findCheckbox(img, card) {
  const inCard = (x, y) =>
    x >= card.x && x <= card.x + card.w && y >= card.y && y <= card.y + card.h;
  const isEdge = (p) => {
    const max = Math.max(p.r, p.g, p.b);
    const min = Math.min(p.r, p.g, p.b);
    return max < 200 && max - min < 26 && max > 90;
  };

  const xs = new Map();
  const ys = new Map();
  const limitY = card.y + Math.min(card.h, 110);

  for (let y = card.y; y < limitY; y += 1) {
    for (let x = card.x; x < card.x + Math.min(card.w, 90); x += 1) {
      if (!inCard(x, y) || !isEdge(pixel(img, x, y))) continue;
      xs.set(x, (xs.get(x) || 0) + 1);
      ys.set(y, (ys.get(y) || 0) + 1);
    }
  }

  // The square's vertical sides show up as two columns with many edge pixels.
  const columns = [...xs.entries()].filter(([, n]) => n >= 12).map(([x]) => x).sort((a, b) => a - b);
  const rows = [...ys.entries()].filter(([, n]) => n >= 12).map(([y]) => y).sort((a, b) => a - b);

  if (columns.length >= 2 && rows.length >= 2) {
    const left = columns[0];
    let right = columns[columns.length - 1];
    for (const x of columns) {
      if (x > left + 8 && x - left <= 34) {
        right = x;
        break;
      }
    }
    const top = rows[0];
    let bottom = rows[rows.length - 1];
    for (const y of rows) {
      if (y > top + 8 && y - top <= 34) {
        bottom = y;
        break;
      }
    }
    const w = right - left;
    const h = bottom - top;
    if (w >= 10 && w <= 36 && h >= 10 && h <= 36) {
      return { x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2), w, h };
    }
  }

  return null;
}

/**
 * Find a square outline (the Turnstile checkbox) anywhere in the image.
 * A real checkbox is a 16-30px box drawn with a continuous stroke, so the test
 * is: a horizontal run, a matching run one box-height below, and continuous
 * vertical strokes at both ends.
 */
export function detectCheckbox(img) {
  const isEdge = (p) => {
    const max = Math.max(p.r, p.g, p.b);
    const min = Math.min(p.r, p.g, p.b);
    return max < 225 && max - min < 30;
  };

  const yStart = Math.floor(img.height * 0.35);
  const hits = [];

  for (let y = yStart; y < img.height - 20; y += 1) {
    let runStart = -1;
    for (let x = 0; x < img.width; x += 1) {
      const on = isEdge(pixel(img, x, y));
      if (on && runStart < 0) runStart = x;
      if ((!on || x === img.width - 1) && runStart >= 0) {
        const end = on ? x : x - 1;
        const len = end - runStart + 1;
        if (len >= 15 && len <= 30) {
          // Look for the matching bottom edge 15-30 rows below.
          for (let d = 15; d <= 30; d += 1) {
            const y2 = y + d;
            if (y2 >= img.height) break;
            let ok = true;
            for (let x2 = runStart; x2 <= end; x2 += 1) {
              if (!isEdge(pixel(img, x2, y2))) { ok = false; break; }
            }
            if (!ok) continue;
            // Both vertical strokes must be continuous.
            let vs = true;
            for (let yy = y; yy <= y2 && vs; yy += 1) {
              if (!isEdge(pixel(img, runStart, yy)) || !isEdge(pixel(img, end, yy))) vs = false;
            }
            if (!vs) continue;
            hits.push({ x: Math.round((runStart + end) / 2), y: Math.round((y + y2) / 2), w: len, h: d });
            break;
          }
        }
        runStart = -1;
      }
    }
  }

  if (!hits.length) return null;
  // Prefer the squarest, most checkbox-sized hit.
  hits.sort((a, b) => Math.abs(a.w - a.h) - Math.abs(b.w - b.h) || b.h - a.h);
  return hits[0];
}

export function asciiMap(img, x0, y0, x1, y1, step = 4) {
  const lines = [];
  for (let y = y0; y < y1; y += step) {
    let line = "";
    for (let x = x0; x < x1; x += step) {
      const p = pixel(img, Math.min(x, img.width - 1), Math.min(y, img.height - 1));
      const max = Math.max(p.r, p.g, p.b);
      const min = Math.min(p.r, p.g, p.b);
      if (max > 245) line += " ";
      else if (max - min > 30) line += (p.r > p.g ? "r" : "c");
      else if (max > 200) line += ".";
      else if (max > 150) line += ":";
      else if (max > 90) line += "*";
      else line += "#";
    }
    lines.push(line);
  }
  return lines.join("\n");
}
