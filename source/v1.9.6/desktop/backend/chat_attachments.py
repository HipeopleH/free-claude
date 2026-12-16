"""Local attachment intake for free-claude desktop.

Uploads stay on this PC under ``<data>\\chat\\uploads``. Text is pulled out
locally: plain text and code directly, Office and PDF containers through their
own XML/text streams, and images through the Windows OCR engine. Nothing is
sent to a third party to be read. OCR needs the language pack that ships with
Windows; when it is missing the file is still listed, just without text.
"""

from __future__ import annotations

import base64
import html
import json
import os
import re
import subprocess
import uuid
import zipfile
from pathlib import Path
from xml.etree import ElementTree

MAX_FILE_BYTES = 10 * 1024 * 1024
MAX_TEXT_CHARS = 30_000
MAX_TOTAL_CHARS = 60_000
MAX_ATTACHMENTS = 8
CREATE_NO_WINDOW = 0x08000000

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".tif", ".tiff"}
TEXT_EXTS = {
    ".txt", ".md", ".markdown", ".log", ".csv", ".tsv", ".json", ".jsonl",
    ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".env", ".xml", ".html",
    ".htm", ".css", ".scss", ".less", ".js", ".mjs", ".cjs", ".ts", ".tsx",
    ".jsx", ".py", ".pyw", ".rb", ".php", ".java", ".kt", ".kts", ".c", ".h",
    ".cc", ".cpp", ".hpp", ".cs", ".go", ".rs", ".swift", ".lua", ".pl", ".sh",
    ".bash", ".ps1", ".bat", ".cmd", ".sql", ".r", ".m", ".mm", ".vue", ".svelte",
    ".dockerfile", ".gitignore", ".editorconfig", ".tex", ".rtf",
}
OFFICE_EXTS = {".docx", ".pptx", ".xlsx"}

NS_WORD = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
NS_DRAWING = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
NS_SHEET = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"

OCR_SCRIPT = r"""param([Parameter(Mandatory=$true)][string]$Path, [string]$Out = "")

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    $netTask.Result
}

[Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType = WindowsRuntime] | Out-Null

$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (-not $engine) { throw "No OCR language is installed." }
$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$stream.Dispose()
if ($Out) {
    [System.IO.File]::WriteAllText($Out, $result.Text, (New-Object System.Text.UTF8Encoding($true)))
}
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$result.Text
"""


def uploads_dir(data_dir) -> Path:
    return Path(data_dir) / "chat" / "uploads"


def _clean_name(value) -> str:
    name = Path(str(value or "file")).name.strip()
    name = re.sub(r"[\x00-\x1f<>:\"/\\|?*]+", "_", name)
    return name[:120] or "file"


def _clean_type(value) -> str:
    kind = str(value or "").strip().lower()
    if not re.fullmatch(r"[a-z0-9.+-]+/[a-z0-9.+-]+", kind):
        return ""
    return kind[:100]


def normalize(meta) -> dict | None:
    if not isinstance(meta, dict):
        return None
    ident = str(meta.get("id") or "").strip().lower()
    if not re.fullmatch(r"[a-f0-9]{16,64}", ident):
        return None
    name = _clean_name(meta.get("name"))
    kind = _clean_type(meta.get("type"))
    size = meta.get("size")
    try:
        size = max(0, int(size or 0))
    except (TypeError, ValueError):
        size = 0
    return {"id": ident, "name": name, "type": kind, "size": size}


def save_upload(data_dir, payload: dict) -> dict:
    if not isinstance(payload, dict):
        raise ValueError("The upload was empty.")
    raw = payload.get("data")
    if not isinstance(raw, str) or not raw:
        raise ValueError("The upload was empty.")
    if raw.startswith("data:"):
        raw = raw.split(",", 1)[-1]
    try:
        blob = base64.b64decode(raw, validate=True)
    except Exception as error:  # noqa: BLE001 - report the bad upload
        raise ValueError("The file could not be decoded.") from error
    if not blob:
        raise ValueError("The file was empty.")
    if len(blob) > MAX_FILE_BYTES:
        raise ValueError(f"Files are limited to {MAX_FILE_BYTES // (1024 * 1024)} MB.")

    meta = normalize(
        {
            "id": uuid.uuid4().hex,
            "name": payload.get("name"),
            "type": payload.get("type"),
            "size": len(blob),
        }
    )
    if not meta:
        raise ValueError("The upload was not valid.")
    folder = uploads_dir(data_dir)
    folder.mkdir(parents=True, exist_ok=True)
    (folder / f"{meta['id']}.bin").write_bytes(blob)
    (folder / f"{meta['id']}.json").write_text(
        json.dumps(meta, ensure_ascii=False), encoding="utf-8"
    )
    return meta


def _file_text(path: Path) -> str:
    try:
        blob = path.read_bytes()[:4_000_000]
    except OSError:
        return ""
    if b"\x00" in blob[:4000] and not blob.startswith((b"\xff\xfe", b"\xfe\xff")):
        return ""
    for encoding in ("utf-8-sig", "utf-16", "cp1252"):
        try:
            return blob.decode(encoding, errors="strict")[:MAX_TEXT_CHARS]
        except UnicodeDecodeError:
            continue
    return blob.decode("utf-8", errors="replace")[:MAX_TEXT_CHARS]


def _pdf_text(path: Path) -> str:
    try:
        from pypdf import PdfReader
    except Exception:  # noqa: BLE001 - optional dependency
        return ""
    try:
        reader = PdfReader(str(path))
    except Exception:  # noqa: BLE001 - malformed or encrypted PDFs
        return ""
    chunks: list[str] = []
    for page in reader.pages[:60]:
        try:
            chunks.append(page.extract_text() or "")
        except Exception:  # noqa: BLE001 - one bad page should not lose the rest
            continue
    return "\n".join(chunks)


def _strip_xml(xml: str) -> str:
    xml = re.sub(r"</(?:w|a):p>", "\n", xml)
    xml = re.sub(r"<(?:w|a):tab[^>]*/>", "\t", xml)
    xml = re.sub(r"<(?:w|a):br[^>]*/>", "\n", xml)
    text = re.sub(r"<[^>]+>", "", xml)
    return html.unescape(text)


def _docx_text(path: Path) -> str:
    with zipfile.ZipFile(path) as archive:
        if "word/document.xml" not in archive.namelist():
            return ""
        xml = archive.read("word/document.xml").decode("utf-8", errors="replace")
    return _strip_xml(xml)


def _pptx_text(path: Path) -> str:
    chunks: list[str] = []
    with zipfile.ZipFile(path) as archive:
        slides = sorted(
            name
            for name in archive.namelist()
            if re.fullmatch(r"ppt/slides/slide\d+\.xml", name)
        )
        for index, name in enumerate(slides[:80], start=1):
            xml = archive.read(name).decode("utf-8", errors="replace")
            text = _strip_xml(xml).strip()
            if text:
                chunks.append(f"[slide {index}]\n{text}")
    return "\n\n".join(chunks)


def _xlsx_text(path: Path) -> str:
    chunks: list[str] = []
    with zipfile.ZipFile(path) as archive:
        names = set(archive.namelist())
        shared: list[str] = []
        if "xl/sharedStrings.xml" in names:
            try:
                root = ElementTree.fromstring(archive.read("xl/sharedStrings.xml"))
                for item in root.findall(f"{NS_SHEET}si"):
                    shared.append("".join(node.text or "" for node in item.iter(f"{NS_SHEET}t")))
            except ElementTree.ParseError:
                shared = []
        sheets = sorted(
            name
            for name in names
            if re.fullmatch(r"xl/worksheets/sheet\d+\.xml", name)
        )
        for name in sheets[:20]:
            try:
                root = ElementTree.fromstring(archive.read(name))
            except ElementTree.ParseError:
                continue
            lines: list[str] = []
            for row in root.iter(f"{NS_SHEET}row"):
                cells: list[str] = []
                for cell in row.findall(f"{NS_SHEET}c"):
                    kind = cell.get("t")
                    value = cell.find(f"{NS_SHEET}v")
                    if kind == "s" and value is not None:
                        try:
                            cells.append(shared[int(value.text or "0")])
                        except (ValueError, IndexError):
                            cells.append("")
                    elif kind == "inlineStr":
                        cells.append("".join(node.text or "" for node in cell.iter(f"{NS_SHEET}t")))
                    else:
                        cells.append(value.text if value is not None and value.text else "")
                if any(cell.strip() for cell in cells):
                    lines.append(" | ".join(cells))
            if lines:
                chunks.append(f"[{name.rsplit('/', 1)[-1]}]\n" + "\n".join(lines))
    return "\n\n".join(chunks)


def _ocr_text(data_dir, path: Path) -> str:
    folder = Path(data_dir) / "chat"
    folder.mkdir(parents=True, exist_ok=True)
    script = folder / "ocr.ps1"
    try:
        if not script.exists() or script.read_text(encoding="utf-8") != OCR_SCRIPT:
            script.write_text(OCR_SCRIPT, encoding="utf-8")
    except OSError:
        return ""
    # Windows.Storage requires an absolute path and writes text much more
    # reliably to a UTF-8 file than through a redirected console.
    path = path.resolve()
    result_file = folder / f"{path.stem}.ocr.txt"
    try:
        result_file.unlink()
    except OSError:
        pass
    try:
        result = subprocess.run(
            [
                "powershell",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(script),
                "-Path",
                str(path),
                "-Out",
                str(result_file),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=75,
            creationflags=CREATE_NO_WINDOW,
        )
    except (OSError, subprocess.TimeoutExpired):
        return ""
    if result.returncode != 0:
        return ""
    try:
        text = result_file.read_text(encoding="utf-8-sig", errors="replace")
    except OSError:
        text = result.stdout
    try:
        result_file.unlink()
    except OSError:
        pass
    return text.strip()


def extract(data_dir, meta: dict) -> str:
    item = normalize(meta)
    if not item:
        return ""
    folder = uploads_dir(data_dir)
    path = folder / f"{item['id']}.bin"
    if not path.is_file():
        return ""
    cache = folder / f"{item['id']}.txt"
    try:
        if cache.is_file():
            return cache.read_text(encoding="utf-8", errors="replace")[:MAX_TEXT_CHARS]
    except OSError:
        pass

    extension = Path(item["name"]).suffix.lower()
    kind = item["type"]
    text = ""
    try:
        if kind.startswith("image/") or extension in IMAGE_EXTS:
            text = _ocr_text(data_dir, path)
        elif extension == ".pdf" or kind == "application/pdf":
            text = _pdf_text(path)
        elif extension == ".docx":
            text = _docx_text(path)
        elif extension == ".pptx":
            text = _pptx_text(path)
        elif extension == ".xlsx":
            text = _xlsx_text(path)
        elif extension in TEXT_EXTS or kind.startswith("text/") or kind in (
            "application/json",
            "application/xml",
            "application/javascript",
        ):
            text = _file_text(path)
        else:
            text = _file_text(path)
    except (OSError, zipfile.BadZipFile, ValueError):
        text = ""
    text = (text or "").strip()[:MAX_TEXT_CHARS]
    try:
        cache.write_text(text, encoding="utf-8")
    except OSError:
        pass
    return text


def _size_label(size: int) -> str:
    if size >= 1024 * 1024:
        return f"{size / (1024 * 1024):.1f} MB"
    if size >= 1024:
        return f"{size / 1024:.0f} KB"
    return f"{size} B"


def prompt_block(data_dir, meta: dict) -> str:
    item = normalize(meta)
    if not item:
        return ""
    extension = Path(item["name"]).suffix.lower()
    image = item["type"].startswith("image/") or extension in IMAGE_EXTS
    label = "image" if image else "file"
    header = f"[Attached {label}: {item['name']} \u00b7 {_size_label(item['size'])}]"
    text = extract(data_dir, item)
    if text:
        return f"{header}\n{text}"
    if image:
        return f"{header}\n(No readable text was found in this image.)"
    return f"{header}\n(The file could not be read as text.)"


def _truncate(text: str, room: int) -> str:
    if len(text) <= room:
        return text
    return text[: max(0, room - 32)].rstrip() + "\n[attachment truncated]"


def attach_to_messages(messages: list[dict], data_dir) -> None:
    """Append attachment text to user turns, newest first, under a total cap."""
    remaining = MAX_TOTAL_CHARS
    for message in reversed(messages):
        if remaining <= 0:
            break
        if message.get("role") != "user":
            continue
        rows = message.get("attachments")
        if not isinstance(rows, list) or not rows:
            continue
        blocks: list[str] = []
        for row in rows[:MAX_ATTACHMENTS]:
            block = prompt_block(data_dir, row)
            if not block:
                continue
            block = _truncate(block, remaining)
            remaining -= len(block)
            blocks.append(block)
            if remaining <= 0:
                break
        if blocks:
            body = message.get("content") or ""
            message["content"] = "\n\n".join([body, *blocks]).strip()
