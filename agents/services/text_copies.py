"""Readable text copies of source files the agent can't read directly.

Agent CLIs read plain text. A PDF, Word file, Outlook message or MIME email is
binary or encoded, so before ADD the app converts it with MarkItDown and saves
the result beside the original:

    raw/pdfs/2026-10-20-q3-report.pdf
    raw/pdfs/2026-10-20-q3-report.pdf.md   <- text copy

The wiki's wiki.md says a `.<ext>.md` file is a text copy of the source beside
it: read it, cite the original, never treat it as a separate source. Text files
(.md, .txt, .csv, .html, ...) are read as they are and get no copy.
"""
from __future__ import annotations

from pathlib import Path
from typing import Optional

from services.markitdown_service import MarkItDownService

# Formats an agent can't read usefully as they are.
NEEDS_TEXT_COPY: frozenset[str] = frozenset({
    ".pdf", ".docx", ".doc", ".pptx", ".ppt", ".xlsx", ".xls",
    ".odt", ".epub", ".rtf",
    ".eml", ".msg", ".mht", ".mhtml",
})


def needs_text_copy(path: Path) -> bool:
    return path.suffix.lower() in NEEDS_TEXT_COPY


def text_copy_path(path: Path) -> Path:
    """`report.pdf` -> `report.pdf.md`, in the same folder."""
    return path.with_name(path.name + ".md")


def is_text_copy(path: Path) -> bool:
    """True for `report.pdf.md`, false for `notes.md`."""
    return path.suffix.lower() == ".md" and Path(path.stem).suffix.lower() in NEEDS_TEXT_COPY


def make_text_copy(path: Path, converter: MarkItDownService) -> Optional[Path]:
    """Convert `path` and write its text copy beside it. Returns the copy's path,
    or None if the file is already readable text. Raises RuntimeError if the
    conversion fails or yields no text."""
    if not needs_text_copy(path):
        return None
    text = converter.convert(path).text.strip()
    if not text:
        raise RuntimeError(f"No text could be extracted from {path.name}")
    copy = text_copy_path(path)
    header = (
        f"<!-- Text copy of {path.name}, made by Wiki Explorer so it can be read. "
        f"Cite {path.name}, not this copy. -->\n\n"
    )
    copy.write_text(header + text + "\n", encoding="utf-8")
    return copy
