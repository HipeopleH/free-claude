"""Tencent Turing slider solver for the 1min.ai lane (Playwright async).

The captcha widget lives at ``ca.turing.captcha.qcloud.com`` (appId
189970317). Instead of loading the whole 1min app, the lane opens a tiny
same-origin page, injects the Tencent SDK, asks for a ticket, solves the
jigsaw drag in a real Chromium, and hands the ticket to the JSON API from
inside that page.

Ported from the verified standalone runner: edge/dark-socket delta detection
on one composited screenshot, then an eased, jittered, overshoot-corrected
drag.
"""

from __future__ import annotations

import asyncio
import random
import time

APP_ID = "189970317"
ORIGIN = "https://app.1min.ai/"
HOST_PAGE = "https://app.1min.ai/robots.txt"
SDK = "https://ca.turing.captcha.qcloud.com/TJNCaptcha-global.js"
API = "https://api.1min.ai"

HUMAN_BOX_JS = """() => {
    const all = [];
    const walk = (root) => {
        let nodes;
        try { nodes = root.querySelectorAll('*'); } catch (e) { return; }
        for (const el of nodes) {
            all.push(el);
            if (el.shadowRoot) walk(el.shadowRoot);
        }
    };
    walk(document);

    const R = el => {
        const r = el.getBoundingClientRect();
        return {x: r.x, y: r.y, w: r.width, h: r.height};
    };

    const HUMAN_LABEL = /^(?:i\\s*am\\s*(?:a\\s*)?human|i['\u2019]m\\s*human|verify\\s+you\\s+are\\s+human|我是人类|我是人類|我是真人|私は人間です|저는 사람입니다|soy\\s+humano|sou\\s+humano|je\\s+suis\\s+humain|ich\\s+bin\\s+(?:ein\\s+)?mensch|jestem\\s+człowiekiem|\\u044f\\s+\\u0447еловек|أنا بشر|ben\\s+insanım|tôi\\s+là\\s+người)$/i;

    for (const el of all) {
        const t = (el.textContent || '').trim();
        if (t.length <= 24 && HUMAN_LABEL.test(t)) {
            const r = R(el);
            if (r.w > 0 && r.h > 0) {
                return {x: r.x - 22, y: r.y + r.h / 2, w: 20, h: 20,
                        source: 'label', label: [r.x, r.y, r.w, r.h]};
            }
        }
    }

    const modal = [...document.querySelectorAll('.ant-modal')]
        .find(m => m.offsetWidth > 0);
    if (modal) {
        for (const el of modal.querySelectorAll(
                '[role="checkbox"], input[type="checkbox"], [class*="check"] *')) {
            const r = R(el);
            if (r.w >= 10 && r.w <= 40 && r.h >= 10 && r.h <= 40) {
                return {x: r.x + r.w / 2, y: r.y + r.h / 2, w: r.w, h: r.h,
                        source: 'box'};
            }
        }
    }
    return null;
}"""

TENCENT_GEOM_JS = """() => {
    const cap = document.querySelector('#tCaptchaDyContent');
    const bg = document.querySelector('.tencent-captcha-dy__verify-bg-img');
    const fg = document.querySelector('.tencent-captcha-dy__fg-item');
    const hd = document.querySelector('.tencent-captcha-dy__slider-block');
    const area = document.querySelector('.tencent-captcha-dy__image-area');
    const R = el => {
        const r = el.getBoundingClientRect();
        return [Math.round(r.x), Math.round(r.y),
                Math.round(r.width), Math.round(r.height)];
    };
    return {
        cap: cap ? R(cap) : null,
        area: area ? R(area) : null,
        bg: bg ? R(bg) : null,
        fg: fg ? R(fg) : null,
        handle: hd ? R(hd) : null,
    };
}"""

ARM = """(appid) => {
    window.__cap = null;
    try { if (window.__tc && window.__tc.destroy) window.__tc.destroy(); } catch (e) {}
    document.querySelectorAll('div[id^="cap_host_"]').forEach(el => el.remove());
    const host = document.createElement('div');
    host.id = 'cap_host_' + Date.now();
    document.body.appendChild(host);
    window.__tc = new TencentCaptcha(host, appid,
        (r) => { window.__cap = r; }, {});
    window.__tc.show();
}"""


async def find_human_box(page, timeout_s: float = 20.0) -> dict | None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        try:
            box = await page.evaluate(HUMAN_BOX_JS)
        except Exception:
            box = None
        if box:
            return box
        await page.wait_for_timeout(300)
    return None


def _tencent_delta(img, px: int, py: int, size: int) -> tuple[int, float, dict]:
    """Locate the floating piece and the socket in one rendered composite."""
    import cv2
    import numpy as np

    hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
    s, v = hsv[:, :, 1], hsv[:, :, 2]
    h, w = v.shape[:2]

    y0, y1 = max(0, py), min(h, py + size)
    x0, x1 = max(0, px), min(w, px + size)
    crop_bgr = img[y0:y1, x0:x1]
    if crop_bgr.size == 0:
        return 0, 0.0, {"why": "empty fg box"}
    mn = crop_bgr.min(axis=2).astype(np.float32)
    sat = s[y0:y1, x0:x1]
    xs = None
    thr = 0.0
    for pct in (95, 90, 98):
        thr = float(np.percentile(mn, pct))
        light = (mn >= thr) & (sat < 120)
        ys, xs = np.where(light)
        if len(xs) >= 40:
            break
    if xs is None or len(xs) < 40:
        return 0, 0.0, {"why": "no piece outline"}

    piece = (int(xs.min()) + x0, int(ys.min()) + y0,
             int(xs.max() - xs.min() + 1), int(ys.max() - ys.min() + 1),
             int(len(xs)))
    detail = {"piece": piece[:4], "thr": round(thr, 1)}

    pxc = piece[0] + piece[2] / 2
    pyc = piece[1] + piece[3] / 2

    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    dark = (gray < 75).astype(np.uint8)
    band = np.zeros(gray.shape, np.uint8)
    by0 = max(0, int(pyc - size * 0.6))
    by1 = min(h, int(pyc + size * 0.6))
    band[by0:by1, :] = 1
    dark = dark * band

    n, _lab, stats, _ = cv2.connectedComponentsWithStats(dark, 8)
    pw, ph = max(1, piece[2]), max(1, piece[3])
    cands = []
    for i in range(1, n):
        x, y, ww, hh, area = stats[i]
        if area < 0.25 * pw * ph:
            continue
        if not (0.50 * pw <= ww <= 1.60 * pw):
            continue
        if not (0.45 * ph <= hh <= 1.60 * ph):
            continue
        if x < piece[0] + 30:
            continue
        cy = y + hh / 2
        if abs(cy - pyc) > ph * 0.6:
            continue
        delta_c = x - piece[0]
        if not (10 < delta_c < 340):
            continue
        size_pen = (abs(ww - pw) + abs(hh - ph)) / pw
        row_pen = abs(cy - pyc) / ph
        score = (area / (pw * ph)) - 0.6 * size_pen - 0.5 * row_pen
        cands.append((round(score, 3), int(x), int(y), int(ww), int(hh),
                      int(area)))
    if not cands:
        return 0, 0.0, {**detail, "why": "no socket blob"}

    cands.sort(reverse=True)
    detail["cands"] = [list(c) for c in cands[:4]]
    _sc, sx, sy, sw, sh, _sa = cands[0]
    detail["socket"] = [sx, sy, sw, sh]

    delta = sx - piece[0]
    ratio = sw / max(1, piece[2])
    detail["ratio"] = round(ratio, 2)

    conf = 1.0
    if not (0.75 <= ratio <= 1.30):
        conf -= 0.35
    if abs((sy + sh / 2) - pyc) > ph * 0.35:
        conf -= 0.25
    if len(cands) > 1 and (cands[0][0] - cands[1][0]) < 0.4:
        conf -= 0.20
    if not (10 < delta < 340):
        conf *= 0.2
    return delta, max(0.0, min(1.0, conf)), detail


async def wait_tencent_ready(page, timeout_s: float = 12.0) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        try:
            st = await page.evaluate(
                """() => {
                    const fg = document.querySelector(
                        '.tencent-captcha-dy__fg-item');
                    const load = document.querySelector(
                        '.tencent-captcha-dy__verify-status-img--loading');
                    const bg = document.querySelector(
                        '.tencent-captcha-dy__verify-bg-img');
                    const bi = bg ? getComputedStyle(bg).backgroundImage : '';
                    return {
                        fg: !!fg,
                        loading: load ? getComputedStyle(load).display : null,
                        bg: !!(bi && bi.startsWith('url(')),
                    };
                }""")
        except Exception:
            st = None
        if st and st["fg"] and st["bg"] and st["loading"] != "flex":
            return True
        await page.wait_for_timeout(300)
    return False


async def _human_drag(page, sx: float, sy: float, delta: float) -> None:
    await page.mouse.move(sx - random.randint(60, 130),
                          sy - random.randint(20, 60), steps=12)
    await page.wait_for_timeout(random.randint(180, 420))
    await page.mouse.move(sx + random.uniform(-1.5, 1.5),
                          sy + random.uniform(-1.5, 1.5), steps=4)
    await page.wait_for_timeout(random.randint(90, 220))

    await page.mouse.down()
    await page.wait_for_timeout(random.randint(70, 160))

    for _ in range(random.randint(2, 4)):
        await page.mouse.move(sx + random.uniform(0.5, 2.5),
                              sy + random.uniform(-1, 1), steps=1)
        await page.wait_for_timeout(random.randint(25, 70))

    steps = random.randint(26, 38)
    total_ms = random.randint(620, 980)
    y_drift = random.uniform(-2.2, 2.2)
    hesitation = random.randint(steps // 3, max(steps // 3, steps - 6))
    deadline = time.monotonic() + total_ms / 1000
    for i in range(1, steps + 1):
        t = i / steps
        ease = t * t * (3 - 2 * t)
        jx = random.uniform(-0.8, 0.8)
        jy = y_drift * ease + random.uniform(-0.9, 0.9)
        await page.mouse.move(sx + delta * ease + jx, sy + jy, steps=1)
        if i == hesitation:
            await page.wait_for_timeout(random.randint(60, 150))
        else:
            await page.wait_for_timeout(random.randint(8, 26))
    remaining = deadline - time.monotonic()
    if remaining > 0:
        await page.wait_for_timeout(int(remaining * 1000))

    over = random.uniform(1.5, 4.0)
    await page.mouse.move(sx + delta + over, sy + random.uniform(-0.7, 0.7),
                          steps=2)
    await page.wait_for_timeout(random.randint(60, 140))
    await page.mouse.move(sx + delta, sy, steps=3)
    await page.wait_for_timeout(random.randint(110, 260))
    await page.mouse.up()


async def solve_tencent(page, tag: str = "", log=None) -> tuple[bool, dict]:
    """Tick, measure, drag the handle 1:1. Returns (verified, info)."""
    import base64

    import cv2
    import numpy as np

    info: dict = {}
    if not await wait_tencent_ready(page, timeout_s=15.0):
        info["error"] = "widget never finished loading"
        return False, info
    await page.wait_for_timeout(350)
    geo = await page.evaluate(TENCENT_GEOM_JS)
    info["geo"] = geo
    if not geo or not geo["bg"] or not geo["fg"] or not geo["handle"]:
        info["error"] = "widget geometry missing"
        return False, info

    bx, by, bw, bh = geo["bg"]
    cap_bottom = geo["cap"][1] + geo["cap"][3] if geo["cap"] else by + bh
    vis_h = max(60, min(bh, cap_bottom - by))
    png = await page.screenshot(
        clip={"x": bx, "y": by, "width": bw, "height": vis_h})
    arr = np.frombuffer(png, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        info["error"] = "screenshot decode failed"
        return False, info
    scale = img.shape[1] / bw
    info["scale"] = round(scale, 3)

    px = int(round((geo["fg"][0] - bx) * scale))
    py = int(round((geo["fg"][1] - by) * scale))
    size = int(round(geo["fg"][2] * scale))

    delta_px, conf, detail = _tencent_delta(img, px, py, size)
    delta = int(round(delta_px / scale))
    info.update({"piece_x": px, "delta": delta, "conf": round(conf, 2),
                 "detail": detail})
    if log:
        log(f"slider {tag}: delta={delta}px conf={conf:.2f} "
            f"scale={scale:.2f}")
    if conf < 0.6 or delta <= 0:
        info["error"] = "low confidence"
        return False, info

    hx, hy, hw, hh = geo["handle"]
    sx = hx + min(hw / 2, 24)
    sy = hy + hh / 2
    info["start"] = (round(sx, 1), round(sy, 1))

    await _human_drag(page, sx, sy, delta)
    await page.wait_for_timeout(700)

    after = await page.evaluate(TENCENT_GEOM_JS)
    info["fg_after"] = after["fg"][0] if after and after.get("fg") else None
    if after and after.get("fg"):
        info["moved"] = after["fg"][0] - geo["fg"][0]

    refresh: list[str] = []

    def on_req(r) -> None:
        u = r.url
        if "cap_union_new_getsig" in u or "cap_union_new_getcapbysig" in u:
            refresh.append(u)

    page.on("request", on_req)
    try:
        st = {}
        for _ in range(16):
            await page.wait_for_timeout(400)
            st = await page.evaluate(
                """() => {
                    const cap = document.querySelector('#tCaptchaDyContent');
                    const r = cap ? cap.getBoundingClientRect() : null;
                    const ok = document.querySelector(
                        '.tencent-captcha-dy__verify-status-img--success');
                    const fail = document.querySelector(
                        '.tencent-captcha-dy__slider-img--fail');
                    return {
                        cap_y: r ? Math.round(r.y) : null,
                        success: ok ? getComputedStyle(ok).display : null,
                        fail: fail ? getComputedStyle(fail).display : null,
                    };
                }""")
            if st.get("success") == "flex":
                info["state"] = st
                return True, info
            if st.get("cap_y") is not None and st["cap_y"] < -1000:
                info["state"] = st
                return True, info
            if st.get("fail") == "flex":
                info["state"] = st
                info["error"] = "rejected"
                return False, info
            if refresh and st.get("cap_y") is not None and st["cap_y"] > -1000:
                info["state"] = st
                info["error"] = "miss - new challenge issued"
                return False, info
        info["state"] = st
        return False, info
    finally:
        page.remove_listener("request", on_req)


# --------------------------------------------------------------------------- #
# page + ticket + API
# --------------------------------------------------------------------------- #


async def open_page(browser, log=None):
    ctx = browser.contexts[0] if browser.contexts else await browser.new_context()
    page = ctx.pages[0] if ctx.pages else await ctx.new_page()
    await page.goto(HOST_PAGE, referer=ORIGIN, wait_until="domcontentloaded",
                    timeout=90000)
    await page.evaluate(
        """() => {
            document.open();
            document.write('<!doctype html><html><head><meta charset=utf-8>' +
                '</head><body><div id=cap_host></div></body></html>');
            document.close();
        }""")
    await asyncio.sleep(0.4)
    ok = await page.evaluate(
        """(src) => new Promise((res) => {
            const s = document.createElement('script');
            s.src = src; s.onload = () => res(true); s.onerror = () => res(false);
            document.head.appendChild(s);
        })""", SDK)
    if not ok:
        raise RuntimeError("tencent sdk refused to load")
    return page


async def solve_on_page(page, tag: str = "", log=None,
                        rounds: int = 2) -> dict:
    """Solve one ticket, re-arming the widget once if the first drag misses."""
    last = "unknown"
    for rnd in range(1, rounds + 1):
        label = tag if rounds == 1 else f"{tag}r{rnd}"
        await page.evaluate(ARM, APP_ID)

        box = await find_human_box(page, timeout_s=25.0)
        if not box:
            raise RuntimeError(f"{label}: no human checkbox")
        await page.mouse.click(box["x"], box["y"])

        shown = False
        for _ in range(45):
            await asyncio.sleep(0.35)
            pos = await page.evaluate(
                """() => {
                    const c = document.querySelector('#tCaptchaDyContent');
                    const r = c ? c.getBoundingClientRect() : null;
                    return r ? [Math.round(r.x), Math.round(r.y)] : null;
                }""")
            if pos and pos[1] > -1000:
                shown = True
                break
        if not shown:
            last = "slider did not open"
        else:
            try:
                ok, info = await solve_tencent(page, tag=label, log=log)
                cap = None
                for _ in range(60):
                    cap = await page.evaluate("() => window.__cap")
                    if cap:
                        break
                    await asyncio.sleep(0.2)
                if ok and cap and cap.get("ret") == 0:
                    return cap
                if ok:
                    last = f"ticket missing or ret!=0: {cap}"
                else:
                    last = f"captcha not solved: {info.get('error') or info}"
            except Exception as e:  # noqa: BLE001 - remote page may vanish
                if "closed" in str(e).lower():
                    raise
                last = str(e)
        if log:
            log(f"{label} round {rnd}/{rounds} failed: {last}")
        if rnd < rounds:
            await asyncio.sleep(1.0)
    raise RuntimeError(f"{tag}: captcha failed after {rounds} rounds ({last})")


async def open_ticket(browser, tag: str, log=None, attempts: int = 3):
    """Open a page and solve one ticket; returns (page, cap)."""
    err: Exception | None = None
    for attempt in range(1, attempts + 1):
        page = None
        try:
            page = await open_page(browser, log=log)
            cap = await solve_on_page(page, f"{tag}{attempt}", log=log)
            return page, cap
        except Exception as e:  # noqa: BLE001 - retry on a fresh page
            err = e
            if log:
                log(f"{tag} attempt {attempt}: {e}")
            if page is not None:
                try:
                    await page.close()
                except Exception:
                    pass
            if attempt < attempts:
                await asyncio.sleep(2)
    raise RuntimeError(f"{tag}: no captcha after {attempts} attempts ({err})")


async def api_post(page, path: str, payload: dict) -> tuple[int, str]:
    out = await page.evaluate(
        """async ({path, payload}) => {
            const r = await fetch('https://api.1min.ai' + path, {
                method: 'POST',
                headers: {'content-type': 'application/json'},
                body: JSON.stringify(payload),
            });
            return {status: r.status, body: await r.text()};
        }""", {"path": path, "payload": payload})
    return int(out["status"]), str(out["body"])


async def solve_and_post(browser, path: str, payload: dict, tag: str,
                         log=None, attempts: int = 3) -> tuple[int, str]:
    """One solve + one POST in a single fresh page; retries the whole pair."""
    err: Exception | None = None
    for attempt in range(1, attempts + 1):
        page = None
        try:
            page, cap = await open_ticket(browser, tag, log=log, attempts=1)
            body = {**payload,
                    "tencentCaptchaTicket": cap["ticket"],
                    "tencentCaptchaRandstr": cap["randstr"]}
            return await api_post(page, path, body)
        except Exception as e:  # noqa: BLE001
            err = e
            if log:
                log(f"{tag} attempt {attempt}: {e}")
            await asyncio.sleep(2)
        finally:
            if page is not None:
                try:
                    await page.close()
                except Exception:
                    pass
    raise RuntimeError(f"{tag}: no captcha after {attempts} attempts ({err})")


async def login(browser, email: str, password: str, tag: str = "login",
                log=None, attempts: int = 3) -> tuple[str, int, str, dict]:
    """Request a ticket, try the accepted body shapes, return (shape, status, body, page).

    Bright Data sometimes drops an idle remote tab mid-request. Retry the
    whole ticket + POST pair on a fresh page so a closed page never aborts a
    signup that already succeeded.
    """
    base = {"email": email, "password": password}
    last = (0, "")
    err: Exception | None = None
    for attempt in range(1, attempts + 1):
        page = None
        try:
            page, cap = await open_ticket(browser, f"{tag}{attempt}", log=log,
                                          attempts=1)
            ticket = cap.get("ticket", "")
            randstr = cap.get("randstr", "")
            shapes = [
                ("nested_full", {**base, "captcha": {
                    "ret": cap.get("ret", 0), "ticket": ticket,
                    "randstr": randstr}}),
                ("nested_min", {**base, "captcha": {"ticket": ticket,
                                                    "randstr": randstr}}),
                ("flat_min", {**base, "ticket": ticket, "randstr": randstr}),
                ("flat_tencent", {**base, "tencentCaptchaTicket": ticket,
                                  "tencentCaptchaRandstr": randstr}),
                ("nested_tencent", {**base, "captcha": {
                    "tencentCaptchaTicket": ticket,
                    "tencentCaptchaRandstr": randstr}}),
            ]
            answered = False
            for name, payload in shapes:
                status, body = await api_post(page, "/auth/login", payload)
                last = (status, body)
                answered = True
                if log:
                    log(f"login shape {name}: {status} {body[:140]}")
                if status == 200:
                    return name, status, body, page
                # Schema rejections and a refused ticket both allow the next
                # body shape; a wrong password stops immediately.
                if status != 400 or (
                        "TENCENT" not in body and "VALIDATION" not in body):
                    break
            if answered:
                try:
                    await page.close()
                except Exception:
                    pass
                page = None
                return "none", last[0], last[1], None
        except Exception as e:  # noqa: BLE001 - closed remote tab / network blip
            err = e
            if log:
                log(f"{tag} attempt {attempt}: {e}")
            last = (0, str(e))
            await asyncio.sleep(2)
        finally:
            if page is not None:
                try:
                    await page.close()
                except Exception:
                    pass
    if err is not None and not last[1]:
        last = (0, str(err))
    return "none", last[0], last[1], None
