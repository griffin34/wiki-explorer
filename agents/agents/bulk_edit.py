"""Bulk AI edit with a preview, done by the wiki's agent.

The agent edits files directly, so a preview runs it on a scratch copy of the
wiki: the app copies wiki.md, .kiro/steering/ and wiki/, hard-links raw/ (the
agent can't write there, so the originals are safe), runs the WRITE agent with
the user's instruction, and compares the copy with the real wiki. Apply copies
the selected pages into the real wiki and records them in the revision history,
skipping any page that changed since the preview.
"""
from __future__ import annotations

import asyncio
import difflib
import os
import shutil
import tempfile
import uuid
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from typing import Callable, Optional

from models.schemas import EditApplyResponse, EditHunk, EditPreviewResponse, PageChange
from services.agent_backends import AgentBackend, AgentMode
from services.changelog_service import ChangelogService
from services.page_history import compute_hunks, record_changes, snapshot

_MAX_PREVIEWS = 20


@dataclass
class _Preview:
    wiki_id: str
    content_root: Path
    instruction: str
    base: dict  # page -> text in the real wiki when the preview ran
    proposed: dict  # page -> text the agent produced (only changed pages)
    usage: dict = field(default_factory=dict)


def _link_or_copy(src: str, dst: str) -> None:
    try:
        os.link(src, dst)
    except OSError:
        shutil.copy2(src, dst)


def make_scratch_copy(content_root: Path, scratch: Path) -> None:
    """The parts of the wiki the agent needs. wiki/ is copied (the agent edits
    it); raw/ is hard-linked where possible (read-only to the agent)."""
    scratch.mkdir(parents=True, exist_ok=True)
    if (content_root / "wiki.md").is_file():
        shutil.copy2(content_root / "wiki.md", scratch / "wiki.md")
    steering = content_root / ".kiro" / "steering"
    if steering.is_dir():
        shutil.copytree(steering, scratch / ".kiro" / "steering")
    if (content_root / "wiki").is_dir():
        shutil.copytree(content_root / "wiki", scratch / "wiki", ignore=shutil.ignore_patterns(".changelog"))
    if (content_root / "raw").is_dir():
        shutil.copytree(content_root / "raw", scratch / "raw", copy_function=_link_or_copy)


def edit_prompt(instruction: str, today: str) -> str:
    return f"Today's date is {today}.\n{instruction.strip()}"


def _unified(page: str, before: str, after: str) -> str:
    return "".join(difflib.unified_diff(
        before.splitlines(keepends=True), after.splitlines(keepends=True),
        fromfile=f"a/{page}", tofile=f"b/{page}",
    ))


class BulkEditAgent:
    def __init__(
        self,
        backend: AgentBackend,
        changelog: ChangelogService,
        load_rules: Callable[[], str],
        timeout: float,
        scratch_parent: Optional[Path] = None,
    ) -> None:
        self._backend = backend
        self._changelog = changelog
        self._load_rules = load_rules
        self._timeout = timeout
        self._scratch_parent = scratch_parent
        self._previews: dict = {}

    async def preview(self, wiki_id: str, content_root: Path, instruction: str) -> EditPreviewResponse:
        if not instruction.strip():
            raise ValueError("The instruction is empty.")
        base = await asyncio.to_thread(snapshot, content_root / "wiki")
        scratch_root = Path(tempfile.mkdtemp(prefix="wiki-explorer-edit-", dir=self._scratch_parent))
        scratch = scratch_root / content_root.name
        try:
            await asyncio.to_thread(make_scratch_copy, content_root, scratch)
            self._backend.prepare(scratch, self._load_rules())
            result = await self._backend.run(
                scratch, edit_prompt(instruction, date.today().isoformat()), AgentMode.WRITE, timeout=self._timeout
            )
            edited = await asyncio.to_thread(snapshot, scratch / "wiki")
        finally:
            await asyncio.to_thread(shutil.rmtree, scratch_root, True)

        proposed = {page: text for page, text in edited.items() if base.get(page) != text}
        edit_id = f"edit_{uuid.uuid4().hex[:8]}"
        self._previews[edit_id] = _Preview(wiki_id, content_root, instruction, base, proposed, result.usage)
        while len(self._previews) > _MAX_PREVIEWS:
            self._previews.pop(next(iter(self._previews)))

        changes = []
        for page in sorted(proposed):
            before = base.get(page, "")
            changes.append(PageChange(
                page=page,
                revision=0,  # assigned when applied
                hunks=[EditHunk(**h) for h in compute_hunks(before, proposed[page])],
                original_content=before,
                edited_content=proposed[page],
            ))
        return EditPreviewResponse(
            edit_id=edit_id,
            instruction=instruction,
            changes=changes,
            affected_pages=sorted(proposed),
            preview_diff="".join(_unified(p, base.get(p, ""), proposed[p]) for p in sorted(proposed)),
            message=result.text,
        )

    async def apply(self, wiki_id: str, edit_id: str, selected_pages: Optional[list]) -> EditApplyResponse:
        preview = self._previews.get(edit_id)
        if preview is None or preview.wiki_id != wiki_id:
            raise KeyError(f"No preview {edit_id} for this wiki. Preview the edit again.")
        wiki_dir = preview.content_root / "wiki"
        pages = sorted(preview.proposed) if selected_pages is None else [p for p in selected_pages if p in preview.proposed]

        current = await asyncio.to_thread(snapshot, wiki_dir)
        applied, skipped = [], []
        for page in pages:
            if current.get(page) != preview.base.get(page):
                skipped.append(page)  # changed since the preview; don't overwrite it
                continue
            target = wiki_dir / page
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(preview.proposed[page], encoding="utf-8")
            applied.append(page)

        changes = await record_changes(
            self._changelog, preview.content_root,
            {p: current[p] for p in applied if p in current},
            {p: preview.proposed[p] for p in applied},
            entry_type="ai_bulk", instruction=preview.instruction, user=self._backend.id,
        ) if applied else []
        self._previews.pop(edit_id, None)
        return EditApplyResponse(
            edit_id=edit_id,
            applied_pages=applied,
            revision_count=len(applied),
            changelog_recorded=bool(changes),
            skipped_pages=skipped,
        )
