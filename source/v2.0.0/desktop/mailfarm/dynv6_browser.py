"""Confirm a dynv6 signup by driving a real browser past reCAPTCHA v2.

dynv6 guards the e-mail confirmation POST with reCAPTCHA v2. Scripted form
posts cannot pass it, so this module opens the confirmation link in Chromium
(installed Chrome/Edge, else Playwright's bundled build), clicks the reCAPTCHA
checkbox, and - when Google shows a challenge - lets Playwright-reCAPTCHA solve
the audio challenge and type the answer. dynv6's page submits itself as soon as
reCAPTCHA passes, so the module only has to wait for the confirmation notice.

Playwright and playwright-recaptcha are optional dependencies: they are imported
lazily so the rest of MailFarm keeps working without them (the caller can fall
back to opening the link in the user's own browser).
"""

from __future__ import annotations

import importlib.util
import re
import threading
import time
from typing import Callable

DEFAULT_TIMEOUT_S = 150.0
Progress = Callable[[str], None] | None


class BrowserConfirmError(RuntimeError):
    """The browser flow could not confirm the dynv6 signup."""


class BrowserRateLimitError(BrowserConfirmError):
    """Google is rate-limiting reCAPTCHA requests from this network."""


def browser_available() -> bool:
    """True when Playwright and the reCAPTCHA solver can be imported."""
    return (importlib.util.find_spec("playwright") is not None
            and importlib.util.find_spec("playwright_recaptcha") is not None)


def _visible_text(page) -> str:
    try:
        return re.sub(r"\s+", " ", page.inner_text("body")).strip()
    except Exception:  # noqa: BLE001 - page may be navigating
        return ""


def _classify(page) -> str:
    """Map the current page to confirmed / already_confirmed / expired / pending."""
    url = page.url or ""
    visible = _visible_text(page).lower()
    if "successfully confirmed" in visible or "has been confirmed" in visible:
        return "confirmed"
    if "already confirmed" in visible:
        return "already_confirmed"
    if "confirmation link has expired" in visible or (
            "confirmation token" in visible and "invalid" in visible):
        return "expired"
    if "recaptcha verification failed" in visible:
        return "pending"
    if "/users/confirmation" not in url:
        # Devise redirects away from the confirmation page once it worked.
        if "sign in" in visible or "signed in" in visible or "/zones" in url:
            return "confirmed"
    return "pending"


def _response_token(page) -> str:
    """Read g-recaptcha-response from the page or any child frame."""
    frames = list(page.frames)
    for frame in reversed(frames):  # bframe (challenge) usually holds it last
        try:
            value = frame.eval_on_selector(
                "textarea[name='g-recaptcha-response']", "el => el.value")
            if value and str(value).strip():
                return str(value)
        except Exception:  # noqa: BLE001
            continue
    return ""


def _recaptcha_frame_present(page) -> bool:
    for frame in page.frames:
        if "recaptcha" in (frame.url or "") and ("anchor" in frame.url or "bframe" in frame.url):
            return True
    return False


def _submit_confirmation_form(page) -> None:
    """Submit the dynv6 confirmation form with the token already in the DOM."""
    try:
        page.evaluate(
            """() => {
                const form = document.querySelector('form[action*="/users/confirmation"]');
                if (!form) return;
                if (form.requestSubmit) form.requestSubmit(); else form.submit();
            }""")
    except Exception:  # noqa: BLE001 - navigation can race the evaluate
        pass


def _attempt(p, link: str, *, channel: str | None, headless: bool,
             deadline: float, stop: threading.Event | None,
             progress: Progress) -> tuple[str, str]:
    """One browser session. Returns (verdict, note)."""
    from playwright_recaptcha import recaptchav2

    kwargs: dict[str, object] = {"headless": headless}
    if channel:
        kwargs["channel"] = channel
    browser = p.chromium.launch(**kwargs)
    try:
        context = browser.new_context(locale="en-US",
                                      viewport={"width": 1280, "height": 900})
        page = context.new_page()
        page.set_default_timeout(20000)
        page.goto(link, wait_until="domcontentloaded", timeout=45000)
        page.wait_for_timeout(1200)

        status = _classify(page)
        if status in ("confirmed", "already_confirmed", "expired"):
            return status, "opened link"

        solver_note = ""
        solver_error: Exception | None = None
        if _recaptcha_frame_present(page):
            if progress:
                progress("solving dynv6's reCAPTCHA in a real browser")
            try:
                with recaptchav2.SyncSolver(page, attempts=4) as solver:
                    solver.solve_recaptcha(wait=True, wait_timeout=25)
            except Exception as exc:  # noqa: BLE001 - page can navigate mid-solve
                solver_error = exc
                solver_note = type(exc).__name__
        else:
            page.wait_for_timeout(1500)

        # The dynv6 <recaptcha> element submits its form once the token
        # arrives, which also aborts the solver's own locators with a timeout
        # or a detached-frame error. So a solver error is not conclusive:
        # check the page/token first, and give navigation a moment.
        submit_tried = False
        settle_deadline = time.monotonic() + (
            25.0 if solver_error is None else 8.0)
        while True:
            if stop is not None and stop.is_set():
                raise BrowserConfirmError("stopped")
            status = _classify(page)
            if status in ("confirmed", "already_confirmed", "expired"):
                return status, solver_note
            now = time.monotonic()
            token = _response_token(page)
            if solver_error is not None and not token and now >= settle_deadline:
                return "failed", f"{solver_note}: {solver_error}"[:240]
            if token and not submit_tried and "/users/confirmation" in (page.url or ""):
                submit_tried = True
                settle_deadline = now + 20.0
                _submit_confirmation_form(page)
                try:
                    page.wait_for_load_state("domcontentloaded", timeout=15000)
                except Exception:  # noqa: BLE001
                    pass
                continue
            if (token and submit_tried
                    and "recaptcha verification failed" in _visible_text(page).lower()):
                return "failed", "reCAPTCHA token was rejected"
            if now >= min(settle_deadline, deadline):
                return "failed", "timed out waiting for dynv6 confirmation"
            page.wait_for_timeout(400)
    finally:
        try:
            browser.close()
        except Exception:  # noqa: BLE001
            pass


def confirm_link(link: str, *, timeout: float = DEFAULT_TIMEOUT_S,
                 stop: threading.Event | None = None,
                 progress: Progress = None) -> str:
    """Open *link* in a browser, pass dynv6's reCAPTCHA and confirm the address.

    Returns ``"confirmed"``, ``"already_confirmed"`` or ``"expired"``. Raises
    BrowserConfirmError when no browser could complete the confirmation.
    """
    if not browser_available():
        raise BrowserConfirmError(
            "Playwright + playwright-recaptcha are not installed "
            "(pip install playwright-recaptcha)")
    from playwright.sync_api import sync_playwright

    deadline = time.monotonic() + max(20.0, timeout)
    errors: list[str] = []
    rate_limited = False
    # Installed browsers first (they look ordinary to Google), bundled
    # Chromium last. Headless first; a visible window is the fallback.
    candidates: list[tuple[str | None, bool]] = [
        ("chrome", True), ("msedge", True), (None, True),
        ("chrome", False), ("msedge", False), (None, False),
    ]
    with sync_playwright() as p:
        for channel, headless in candidates:
            if time.monotonic() >= deadline:
                break
            if stop is not None and stop.is_set():
                raise BrowserConfirmError("stopped")
            label = f"{channel or 'chromium'}{'' if headless else ' (visible)'}"
            try:
                status, note = _attempt(p, link, channel=channel, headless=headless,
                                        deadline=deadline, stop=stop, progress=progress)
            except BrowserConfirmError:
                raise
            except Exception as exc:  # noqa: BLE001 - try the next browser
                errors.append(f"{label}: {type(exc).__name__}: {str(exc)[:160]}")
                continue
            if status in ("confirmed", "already_confirmed", "expired"):
                if progress:
                    progress(f"dynv6 confirmation page ({status}) via {label}")
                return status
            errors.append(f"{label}: {note}")
            if "rate limit" in note.lower() or "ratelimit" in note.lower():
                # Google rate-limits by IP, not by browser: other browsers will
                # be refused too until the limit lifts.
                rate_limited = True
                break
    message = ("dynv6 reCAPTCHA could not be solved in a browser: "
               + "; ".join(errors[:4]))
    if rate_limited:
        raise BrowserRateLimitError(message)
    raise BrowserConfirmError(message)
