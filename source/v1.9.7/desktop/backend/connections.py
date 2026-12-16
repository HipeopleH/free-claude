"""One-click attach for OpenAI-compatible client apps.

The Connections page used to be copy-and-paste. This module finds each app's
real configuration file, merges a ``capriole`` provider into it, and leaves a
timestamped backup next to the original. It never writes to a file it cannot
parse, and it reports apps that keep their endpoint somewhere other than a
plain file instead of pretending they were configured.

Everything here is local: paths are under the user's profile and the only
network detail is the loopback URL passed in by the host.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import time
from pathlib import Path

OPENCODE_PACKAGE = "@opencode/ai/providers/openai-compatible"
PROVIDER_ID = "capriole"
PROVIDER_NAME = "freeclaude"
DEFAULT_OUTPUT_TOKENS = 32768

# Apps whose endpoint is not a file we can edit safely. The reason is shown in
# the UI; none of these are written to.
UNSUPPORTED = {
    "codex": (
        "Current Codex only speaks the Responses API. The bridge serves "
        "chat completions, so it cannot be attached by editing a config."
    ),
    "cursor": (
        "Cursor stores its OpenAI endpoint in its own settings database. "
        "There is no config file to edit safely; set it in Cursor's Models settings."
    ),
    "cline": (
        "Cline keeps provider settings inside VS Code's state database, not a "
        "plain file. Configure it once in the Cline settings panel."
    ),
    "roo": (
        "Roo Code keeps provider settings inside VS Code's state database. "
        "Configure it once in the Roo Code settings panel."
    ),
    "kilo": (
        "Kilo Code keeps provider settings inside VS Code's state database. "
        "Configure it once in the Kilo Code settings panel."
    ),
    "zed": (
        "Zed keeps the API key in the OS keychain. A settings edit alone would "
        "leave the provider unusable, so this one stays manual."
    ),
}


# --------------------------------------------------------------------- paths

def _home(home: Path | None = None) -> Path:
    if home is not None:
        return Path(home)
    return Path(os.environ.get("USERPROFILE") or Path.home())


def candidates(app: str, home: Path | None = None) -> list[Path]:
    root = _home(home)
    if app == "opencode":
        return [
            root / ".config" / "opencode" / "opencode.jsonc",
            root / ".config" / "opencode" / "opencode.json",
        ]
    if app == "continue":
        return [root / ".continue" / "config.yaml", root / ".continue" / "config.json"]
    if app == "aider":
        return [root / ".aider.conf.yml", root / ".aider.conf.yaml"]
    return []


def target(app: str, home: Path | None = None) -> Path:
    """The file to edit: the first that exists, else the preferred new path."""
    rows = candidates(app, home)
    for path in rows:
        if path.exists():
            return path
    if app == "opencode":
        return rows[-1]
    return rows[0]


def _vscode_extension(home: Path, prefix: str) -> bool:
    return bool(list((home / ".vscode" / "extensions").glob(f"{prefix}-*")))


def _windows_app(home: Path, folder: str, exe: str) -> bool:
    return (home / "AppData" / "Local" / "Programs" / folder / exe).exists()


def _installed(app: str, home: Path | None = None) -> bool:
    root = _home(home)
    if app == "opencode":
        return bool(
            shutil.which("opencode")
            or (root / ".config" / "opencode").exists()
            or (root / ".cache" / "opencode").exists()
        )
    if app == "continue":
        return bool(
            (root / ".continue").exists()
            or _vscode_extension(root, "continue.continue")
            or shutil.which("cn")
        )
    if app == "aider":
        return bool(shutil.which("aider") or (root / ".aider.conf.yml").exists())
    if app == "codex":
        return bool(shutil.which("codex") or (root / ".codex").exists())
    if app == "cursor":
        return bool(
            shutil.which("cursor")
            or _windows_app(root, "cursor", "Cursor.exe")
            or _windows_app(root, "Cursor", "Cursor.exe")
        )
    if app == "cline":
        return _vscode_extension(root, "saoudrizwan.claude-dev")
    if app == "roo":
        return _vscode_extension(root, "rooveterinaryinc.roo-cline")
    if app == "kilo":
        return _vscode_extension(root, "kilocode.kilo-code")
    if app == "zed":
        return bool(shutil.which("zed") or _windows_app(root, "Zed", "zed.exe"))
    return False


# ---------------------------------------------------------------------- jsonc

def _strip_jsonc(text: str) -> tuple[str, bool]:
    """Remove // and /* */ comments and trailing commas.

    Returns the parseable text and whether any comment was removed, so the
    caller can warn that a rewrite dropped them.
    """
    out: list[str] = []
    i = 0
    size = len(text)
    in_string = False
    comments = False
    while i < size:
        char = text[i]
        if in_string:
            out.append(char)
            if char == "\\" and i + 1 < size:
                out.append(text[i + 1])
                i += 2
                continue
            if char == '"':
                in_string = False
            i += 1
            continue
        if char == '"':
            in_string = True
            out.append(char)
            i += 1
            continue
        if char == "/" and i + 1 < size and text[i + 1] == "/":
            comments = True
            i += 2
            while i < size and text[i] not in "\r\n":
                i += 1
            continue
        if char == "/" and i + 1 < size and text[i + 1] == "*":
            comments = True
            i += 2
            while i + 1 < size and not (text[i] == "*" and text[i + 1] == "/"):
                i += 1
            i += 2
            continue
        if char == ",":
            look = i + 1
            while look < size and text[look] in " \t\r\n":
                look += 1
            if look < size and text[look] in "}]":
                i += 1
                continue
        out.append(char)
        i += 1
    return "".join(out), comments


def _read_json(path: Path) -> tuple[dict, bool]:
    raw = path.read_text(encoding="utf-8-sig")
    if not raw.strip():
        return {}, False
    stripped, comments = _strip_jsonc(raw)
    try:
        data = json.loads(stripped)
    except json.JSONDecodeError as error:
        raise ValueError(
            f"{path.name} is not valid JSON ({error.msg} at line {error.lineno}); nothing was written."
        ) from error
    if not isinstance(data, dict):
        raise ValueError(f"{path.name} does not contain a JSON object; nothing was written.")
    return data, comments


def _atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + ".freeclaude-tmp")
    temp.write_text(text, encoding="utf-8", newline="\n")
    os.replace(temp, path)


def _backup(path: Path, keep: int = 3) -> Path | None:
    if not path.exists():
        return None
    stamp = time.strftime("%Y%m%d-%H%M%S")
    copy = path.with_name(f"{path.name}.freeclaude-backup-{stamp}")
    shutil.copy2(path, copy)
    old = sorted(path.parent.glob(f"{path.name}.freeclaude-backup-*"))
    for stale in old[:-keep]:
        try:
            stale.unlink()
        except OSError:
            pass
    return copy


# -------------------------------------------------------------------- models

def load_catalogue(path: Path | str | None) -> dict:
    """Read the bridge's live model list; empty on anything unexpected."""
    if not path:
        return {"default": "", "models": []}
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"default": "", "models": []}
    models = data.get("models") if isinstance(data, dict) else None
    rows = []
    for row in models or []:
        if isinstance(row, dict) and isinstance(row.get("id"), str) and row["id"].strip():
            rows.append(
                {
                    "id": row["id"].strip(),
                    "name": str(row.get("name") or row["id"]).strip(),
                    "contextWindow": int(row.get("contextWindow") or 0),
                }
            )
    default = data.get("default") if isinstance(data, dict) else ""
    if not isinstance(default, str) or not default:
        default = rows[0]["id"] if rows else ""
    return {"default": default, "models": rows}


def _model_entry(model: dict, legacy: bool = False) -> dict:
    entry: dict = {"name": model.get("name") or model["id"]}
    context = int(model.get("contextWindow") or 0)
    if context:
        entry["limit"] = {"context": context, "output": DEFAULT_OUTPUT_TOKENS}
    thinking = "thinking" in model["id"]
    if legacy:
        # The deprecated ``provider`` schema takes flat model flags.
        entry["tool_call"] = True
        if thinking:
            entry["reasoning"] = True
    else:
        capabilities = {
            "tools": True,
            "input": ["text"],
            "output": ["text"],
        }
        # OpenCode's schema expects ``reasoning`` to be an object such as
        # ``{"supported": true}``, not a bare boolean. A boolean makes the
        # whole provider "malformed", and OpenCode silently skips it.
        if thinking:
            capabilities["reasoning"] = {"supported": True}
        entry["capabilities"] = capabilities
    return entry


def _merge_models(entry: dict, catalogue: dict, all_models: bool, legacy: bool = False) -> None:
    models = entry.get("models")
    if not isinstance(models, dict):
        models = {}
    rows = catalogue.get("models") or []
    if not all_models:
        wanted = catalogue.get("default")
        rows = [row for row in rows if row["id"] == wanted] or rows[:1]
    for row in rows:
        current = models.get(row["id"])
        if isinstance(current, dict):
            _repair_model_entry(current, row["id"], legacy)
        models.setdefault(row["id"], _model_entry(row, legacy=legacy))
    entry["models"] = models


def _repair_model_entry(current: dict, model_id: str, legacy: bool) -> None:
    """Fix entries written by older builds that OpenCode rejected.

    Older builds stored ``capabilities.reasoning`` as a bare boolean (invalid
    in the current ``providers`` schema) and emitted a ``capabilities`` block
    into the deprecated ``provider`` schema (which does not allow it). Repair
    both in place so clicking Update actually fixes an existing config.
    """
    capabilities = current.get("capabilities")
    if legacy:
        if isinstance(capabilities, dict):
            current.pop("capabilities", None)
            current.setdefault("tool_call", bool(capabilities.get("tools", True)))
        if "thinking" in model_id:
            current["reasoning"] = True
        return
    if isinstance(capabilities, dict) and isinstance(capabilities.get("reasoning"), bool):
        capabilities["reasoning"] = {"supported": capabilities["reasoning"]}


# ------------------------------------------------------------------ opencode

def _opencode_shape(data: dict) -> str:
    if isinstance(data.get("providers"), dict):
        return "providers"
    if isinstance(data.get("provider"), dict):
        return "provider"
    return "provider"


def _opencode_apply(path: Path, base_url: str, catalogue: dict) -> tuple[str, str | None]:
    if path.exists():
        data, comments = _read_json(path)
    else:
        data, comments = {}, False
    shape = _opencode_shape(data)
    bucket = data.get(shape)
    if not isinstance(bucket, dict):
        bucket = {}
        data[shape] = bucket

    entry = bucket.get(PROVIDER_ID)
    if not isinstance(entry, dict):
        entry = {}

    if shape == "providers":
        entry["name"] = PROVIDER_NAME
        entry["package"] = OPENCODE_PACKAGE
        settings = entry.get("settings")
        if not isinstance(settings, dict):
            settings = {}
        settings["baseURL"] = base_url
        if not settings.get("apiKey"):
            settings["apiKey"] = "loopback"
        entry["settings"] = settings
    else:
        entry["npm"] = "@ai-sdk/openai-compatible"
        entry["name"] = PROVIDER_NAME
        options = entry.get("options")
        if not isinstance(options, dict):
            options = {}
        options["baseURL"] = base_url
        if not options.get("apiKey"):
            options["apiKey"] = "loopback"
        entry["options"] = options

    _merge_models(entry, catalogue, all_models=True, legacy=(shape == "provider"))
    bucket[PROVIDER_ID] = entry

    if "$schema" not in data:
        data["$schema"] = "https://opencode.ai/config.json"

    text = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    warning = (
        "Comments in the config were not preserved; the original is in the backup."
        if comments
        else None
    )
    return text, warning


def _opencode_status(path: Path, base_url: str) -> dict:
    if not path.exists():
        return {"status": "ready" if _installed("opencode") else "not_installed", "path": str(path)}
    try:
        data, _ = _read_json(path)
    except ValueError as error:
        return {"status": "error", "path": str(path), "message": str(error)}
    shape = _opencode_shape(data)
    bucket = data.get(shape)
    entry = bucket.get(PROVIDER_ID) if isinstance(bucket, dict) else None
    if not isinstance(entry, dict):
        return {"status": "ready", "path": str(path), "shape": shape}
    probe = entry.get("settings") if shape == "providers" else entry.get("options")
    current = probe.get("baseURL") if isinstance(probe, dict) else None
    if current == base_url:
        return {"status": "connected", "path": str(path), "shape": shape}
    return {"status": "update", "path": str(path), "shape": shape, "current": current or ""}


# ------------------------------------------------------------------ continue

CONTINUE_START = "  # freeclaude:capriole start"
CONTINUE_END = "  # freeclaude:capriole end"


def _continue_item(base_url: str, catalogue: dict) -> list[str]:
    model_id = catalogue.get("default") or "YOUR_MODEL_ID"
    name = next(
        (row["name"] for row in catalogue.get("models") or [] if row["id"] == model_id),
        model_id,
    )
    return [
        CONTINUE_START,
        f"  - name: {PROVIDER_NAME} — {name}",
        "    provider: openai",
        f"    model: {model_id}",
        f"    apiBase: {base_url}",
        "    apiKey: loopback",
        "    roles:",
        "      - chat",
        "      - edit",
        "      - apply",
        CONTINUE_END,
    ]


def _continue_apply(path: Path, base_url: str, catalogue: dict) -> tuple[str, str | None]:
    if path.suffix == ".json":
        data, comments = _read_json(path) if path.exists() else ({}, False)
        models = data.get("models")
        if not isinstance(models, list):
            models = []
        model_id = catalogue.get("default") or "YOUR_MODEL_ID"
        name = next(
            (row["name"] for row in catalogue.get("models") or [] if row["id"] == model_id),
            model_id,
        )
        entry = {
            "name": f"{PROVIDER_NAME} — {name}",
            "provider": "openai",
            "model": model_id,
            "apiBase": base_url,
            "apiKey": "loopback",
        }
        models = [row for row in models if not (isinstance(row, dict) and row.get("name") == entry["name"])]
        models.append(entry)
        data["models"] = models
        warning = (
            "Comments in the config were not preserved; the original is in the backup."
            if comments
            else None
        )
        return json.dumps(data, indent=2, ensure_ascii=False) + "\n", warning

    text = path.read_text(encoding="utf-8-sig") if path.exists() else ""
    block = "\n".join(_continue_item(base_url, catalogue))
    if CONTINUE_START in text and CONTINUE_END in text:
        start = text.index(CONTINUE_START)
        end = text.index(CONTINUE_END, start) + len(CONTINUE_END)
        return text[:start] + block + text[end:], None

    if not text.strip():
        header = "name: freeclaude\nversion: 1.0.0\nschema: v1\nmodels:\n"
        return header + block + "\n", None

    lines = text.splitlines()
    for index, line in enumerate(lines):
        if re.match(r"^models\s*:\s*$", line):
            end = len(lines)
            for probe in range(index + 1, len(lines)):
                candidate = lines[probe]
                if candidate.strip() and not candidate.startswith((" ", "\t", "#")):
                    end = probe
                    break
            insert = lines[:end]
            if insert and insert[-1].strip():
                insert.append("")
            insert.extend(block.splitlines())
            insert.append("")
            return "\n".join(insert + lines[end:]).rstrip() + "\n", None
        if re.match(r"^models\s*:\s*\[\s*\]\s*$", line):
            lines[index] = "models:"
            lines[index + 1:index + 1] = block.splitlines()
            return "\n".join(lines).rstrip() + "\n", None

    body = text.rstrip() + "\n\nmodels:\n" + block + "\n"
    return body, None


def _continue_status(path: Path, base_url: str) -> dict:
    if not path.exists():
        return {"status": "ready" if _installed("continue") else "not_installed", "path": str(path)}
    try:
        text = path.read_text(encoding="utf-8-sig")
    except OSError as error:
        return {"status": "error", "path": str(path), "message": str(error)}
    if base_url in text:
        return {"status": "connected", "path": str(path)}
    if PROVIDER_NAME in text:
        return {"status": "update", "path": str(path)}
    return {"status": "ready", "path": str(path)}


# --------------------------------------------------------------------- aider

AIDER_KEYS = ("openai-api-base", "openai-api-key", "model")


def _aider_apply(path: Path, base_url: str, catalogue: dict) -> tuple[str, str | None]:
    text = path.read_text(encoding="utf-8-sig") if path.exists() else ""
    model_id = catalogue.get("default") or "YOUR_MODEL_ID"
    kept = [
        line
        for line in text.splitlines()
        if not re.match(rf"^\s*(?:{'|'.join(AIDER_KEYS)})\s*:", line)
    ]
    while kept and not kept[-1].strip():
        kept.pop()
    kept.extend(
        [
            "",
            "# freeclaude:capriole",
            f"openai-api-base: {base_url}",
            "openai-api-key: loopback",
            f"model: openai/{model_id}",
            "",
        ]
    )
    return "\n".join(kept).lstrip("\n"), None


def _aider_status(path: Path, base_url: str) -> dict:
    if not path.exists():
        return {"status": "ready" if _installed("aider") else "not_installed", "path": str(path)}
    try:
        text = path.read_text(encoding="utf-8-sig")
    except OSError as error:
        return {"status": "error", "path": str(path), "message": str(error)}
    if base_url in text and "openai-api-key" in text:
        return {"status": "connected", "path": str(path)}
    return {"status": "update" if "openai-api-base" in text else "ready", "path": str(path)}


# --------------------------------------------------------------------- public

def snapshot(base_url: str, catalogue: dict | None = None, home: Path | None = None) -> dict:
    catalogue = catalogue or {"default": "", "models": []}
    apps: dict = {}
    for app in ("opencode", "continue", "aider"):
        path = target(app, home)
        if app == "opencode":
            info = _opencode_status(path, base_url)
        elif app == "continue":
            info = _continue_status(path, base_url)
        else:
            info = _aider_status(path, base_url)
        info.setdefault("supported", True)
        info.setdefault("installed", _installed(app, home))
        info["app"] = app
        apps[app] = info

    for app, reason in UNSUPPORTED.items():
        apps[app] = {
            "app": app,
            "supported": False,
            "installed": _installed(app, home),
            "status": "unsupported",
            "reason": reason,
        }
    return {"ok": True, "baseUrl": base_url, "apps": apps}


def apply(
    app: str,
    base_url: str,
    catalogue: dict | None = None,
    home: Path | None = None,
) -> dict:
    app = str(app or "").strip().lower()
    if app in UNSUPPORTED:
        raise ValueError(UNSUPPORTED[app])
    if app not in ("opencode", "continue", "aider"):
        raise ValueError("Unknown app.")
    if not base_url:
        raise ValueError("The lane URL is not ready yet. Start the lane and try again.")

    catalogue = catalogue or {"default": "", "models": []}
    if not catalogue.get("models"):
        raise ValueError(
            "The live model list is empty. Start the Capriole lane once so the model list is cached, then try again."
        )
    path = target(app, home)
    before = path.read_text(encoding="utf-8-sig") if path.exists() else ""
    if app == "opencode":
        text, warning = _opencode_apply(path, base_url, catalogue)
    elif app == "continue":
        text, warning = _continue_apply(path, base_url, catalogue)
    else:
        text, warning = _aider_apply(path, base_url, catalogue)

    if text == before:
        return {
            "ok": True,
            "app": app,
            "path": str(path),
            "action": "unchanged",
            "message": f"{path.name} already points at this lane.",
            "view": snapshot(base_url, catalogue, home),
        }

    backup = _backup(path)
    _atomic_write(path, text)
    action = "created" if not before else "updated"
    result = {
        "ok": True,
        "app": app,
        "path": str(path),
        "backup": str(backup) if backup else "",
        "action": action,
        "message": (
            f"Wrote {path.name}."
            + (f" Backup: {backup.name}." if backup else "")
        ),
        "view": snapshot(base_url, catalogue, home),
    }
    if warning:
        result["warning"] = warning
    return result
