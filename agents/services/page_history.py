"""Record what an agent job changed in the wiki's revision history.

The app snapshots wiki/ before a job and diffs it afterwards, so every page the
agent creates or edits shows up in the page's history, like a manual edit.
Entries use the same `wiki/.changelog/YYYY-MM-DD.json` format the server writes
for manual edits (`changes[{page, revision, hunks}]`). Each change also stores
the page's full text before and after, so a revert can restore it exactly.
"""
from __future__ import annotations

import difflib
import re
import uuid
from datetime import datetime, timezone
from pathlib import Path

import yaml

from services.changelog_service import ChangelogEntry, ChangelogService

_FRONTMATTER_RE = re.compile(r"\A---\n(.*?)\n---", re.S)


def snapshot(wiki_dir: Path) -> dict:
    """Every markdown page under wiki/ (path relative to wiki/ -> text).
    Skips hidden folders such as wiki/.changelog."""
    pages: dict = {}
    if not wiki_dir.is_dir():
        return pages
    for path in sorted(wiki_dir.rglob("*.md")):
        rel = path.relative_to(wiki_dir)
        if any(part.startswith(".") for part in rel.parts):
            continue
        try:
            pages[rel.as_posix()] = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
    return pages


def compute_hunks(before: str, after: str) -> list:
    """Changed line ranges, numbered from 1 in the `before` text."""
    old, new = before.splitlines(), after.splitlines()
    hunks = []
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(a=old, b=new, autojunk=False).get_opcodes():
        if tag == "equal":
            continue
        hunks.append({
            "line_start": i1 + 1,
            "line_end": max(i2, i1 + 1),
            "before": "\n".join(old[i1:i2]),
            "after": "\n".join(new[j1:j2]),
        })
    return hunks


def _frontmatter_revision(text: str) -> int:
    match = _FRONTMATTER_RE.match(text or "")
    if not match:
        return 0
    try:
        data = yaml.safe_load(match.group(1)) or {}
    except yaml.YAMLError:
        return 0
    value = data.get("revision") if isinstance(data, dict) else None
    return value if isinstance(value, int) else 0


async def _next_revision(changelog: ChangelogService, content_root: Path, page: str, text_before: str) -> int:
    revisions = await changelog.get_page_revisions(content_root, page)
    recorded = max((r.get("revision") or 0 for r in revisions), default=0)
    return max(recorded, _frontmatter_revision(text_before)) + 1


async def record_changes(
    changelog: ChangelogService,
    content_root: Path,
    before: dict,
    after: dict,
    *,
    entry_type: str,
    instruction: str,
    user: str,
) -> list:
    """Diff two snapshots and record one history entry covering every changed
    page. Returns the changes (empty list, and nothing recorded, if nothing changed)."""
    changes = []
    for page in sorted(set(before) | set(after)):
        old, new = before.get(page), after.get(page)
        if old == new:
            continue
        action = "create" if old is None else ("delete" if new is None else "update")
        changes.append({
            "page": page,
            "action": action,
            "revision": await _next_revision(changelog, content_root, page, old or ""),
            "hunks": compute_hunks(old or "", new or ""),
            "before_content": old,
            "after_content": new,
        })
    if not changes:
        return []
    entry = ChangelogEntry(
        id=f"{entry_type}_{uuid.uuid4().hex[:8]}",
        timestamp=datetime.now(timezone.utc).isoformat(),
        type=entry_type,
        instruction=instruction,
        changes=changes,
        affected_pages=[c["page"] for c in changes],
        user=user,
    )
    await changelog.record_edit(content_root, entry)
    return changes
