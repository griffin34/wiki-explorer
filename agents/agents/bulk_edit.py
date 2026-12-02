"""Bulk AI edit with a preview, done by the wiki's agent.

The agent edits files directly, so a preview runs it on a scratch copy of the
wiki: the app copies wiki.md, .kiro/steering/ and wiki/, hard-links raw/ (the
agent can't write there, so the originals are safe), runs the WRITE agent with
the user's instruction, and compares the copy with the real wiki. Apply copies
the selected pages into the real wiki and records them in the revision history,
skipping any page that changed since the preview.

The agent's file tools can't delete files, so it names a page to delete with a
`DELETE wiki/<page>.md` line in its reply. The app checks each one and lists it
in the preview; the page is deleted only if the user applies it, and its text
stays in the history so it can be restored.

When the agent changes nothing (for example it only lists what it found), the
user can reply. The next preview sends the earlier exchanges with the reply,
because each agent run starts without memory of the last one.
"""
from __future__ import annotations

import asyncio
import difflib
import os
import re
import shutil
import tempfile
import uuid
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path, PurePosixPath
from typing import Callable, Optional, Sequence

from models.schemas import EditApplyResponse, EditHunk, EditPreviewResponse, EditTurn, PageChange, PageDeletion
from services.agent_backends import AgentBackend, AgentMode
from services.changelog_service import ChangelogService
from services.page_history import compute_hunks, record_changes, snapshot

_MAX_PREVIEWS = 20
_MAX_TURNS = 10  # earlier exchanges sent with a reply; older ones are dropped

# The template's index and log: the wiki's structure and the app's activity log rely on them.
_PROTECTED_PAGES = {"index.md", "log.md"}

# One page per line, optionally as a list item or in backticks.
_DELETE_LINE_RE = re.compile(r"^[ \t]*(?:[-*][ \t]+)?`?DELETE[ \t]+(.+?)`?[ \t]*$")

DELETE_NOTE = (
    "You can't delete files. If a page should be deleted (for example a duplicate you merged into "
    "another page), end your reply with one line per page in this form: DELETE wiki/<path>.md\n"
    "The app deletes those pages if the user approves."
)


@dataclass
class _Preview:
    wiki_id: str
    content_root: Path
    instruction: str
    base: dict  # page -> text in the real wiki when the preview ran
    proposed: dict  # page -> text the agent produced (only changed pages)
    deletions: list = field(default_factory=list)  # pages the agent asked to delete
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


def edit_prompt(instruction: str, today: str, history: Sequence[EditTurn] = ()) -> str:
    """The user's instruction, with the earlier exchanges when it is a reply."""
    lines = [f"Today's date is {today}.", DELETE_NOTE, ""]
    if not history:
        return "\n".join(lines) + instruction.strip()
    lines.append(
        "This continues an earlier request. Those earlier runs worked on a copy and nothing from them was "
        "saved, so the wiki is as it was before. The conversation so far, oldest first:"
    )
    for turn in history:
        lines += ["", "[User]", turn.instruction.strip(), "", "[You]", turn.reply.strip() or "(no reply)"]
    lines += ["", "[User, now]", instruction.strip()]
    return "\n".join(lines)


def conversation_label(instruction: str, history: Sequence[EditTurn] = ()) -> str:
    """What the history records as the edit's instruction, e.g.
    "identify duplicates → Make the changes you suggested."."""
    return " → ".join([t.instruction.strip() for t in history] + [instruction.strip()])


def _deletable(path_text: str, base: dict) -> tuple:
    """(page relative to wiki/, None) or (None, why it can't be deleted)."""
    path = path_text.strip().strip("'\"`").replace("\\", "/")
    if path.startswith("./"):
        path = path[2:]
    if not path.startswith("wiki/"):
        return None, "it isn't under wiki/"
    page = path[len("wiki/"):]
    parts = PurePosixPath(page).parts
    if not page.endswith(".md") or not parts or any(p in ("..", ".") or p.startswith(".") for p in parts):
        return None, "it isn't a wiki page"
    if page in _PROTECTED_PAGES:
        return None, "the wiki needs it"
    if page not in base:  # base lists every real page, so this also rules out any other path
        return None, "there is no such page"
    return page, None


def parse_deletions(reply: str, base: dict) -> tuple:
    """Take the DELETE lines out of the agent's reply.

    Returns (pages to delete, relative to wiki/; the reply without DELETE lines,
    plus a note on any that can't be used)."""
    pages: list = []
    problems: list = []
    kept: list = []
    for line in reply.splitlines():
        match = _DELETE_LINE_RE.match(line)
        if not match:
            kept.append(line)
            continue
        page, problem = _deletable(match.group(1), base)
        if problem:
            problems.append(f"- {match.group(1).strip()}: {problem}")
        elif page not in pages:
            pages.append(page)
    message = re.sub(r"\n{3,}", "\n\n", "\n".join(kept)).strip()
    if problems:
        message = (message + "\n\n" if message else "") + "The AI asked to delete these, but they can't be deleted:\n" + "\n".join(problems)
    return pages, message


def _unified(page: str, before: str, after: str) -> str:
    return "".join(difflib.unified_diff(
        before.splitlines(keepends=True), after.splitlines(keepends=True),
        fromfile=f"a/{page}", tofile=f"b/{page}",
    ))


def _inside(path: Path, folder: Path) -> bool:
    try:
        path.resolve().relative_to(folder.resolve())
        return True
    except (OSError, ValueError):
        return False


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

    async def preview(
        self, wiki_id: str, content_root: Path, instruction: str, history: Sequence[EditTurn] = ()
    ) -> EditPreviewResponse:
        if not instruction.strip():
            raise ValueError("The instruction is empty.")
        history = list(history)[-_MAX_TURNS:]
        base = await asyncio.to_thread(snapshot, content_root / "wiki")
        scratch_root = Path(tempfile.mkdtemp(prefix="wiki-explorer-edit-", dir=self._scratch_parent))
        scratch = scratch_root / content_root.name
        try:
            await asyncio.to_thread(make_scratch_copy, content_root, scratch)
            self._backend.prepare(scratch, self._load_rules())
            result = await self._backend.run(
                scratch, edit_prompt(instruction, date.today().isoformat(), history), AgentMode.WRITE,
                timeout=self._timeout,
            )
            edited = await asyncio.to_thread(snapshot, scratch / "wiki")
        finally:
            await asyncio.to_thread(shutil.rmtree, scratch_root, True)

        deletions, message = parse_deletions(result.text or "", base)
        # A page that is deleted needs no edit, even if the agent rewrote it first.
        proposed = {
            page: text for page, text in edited.items()
            if base.get(page) != text and page not in deletions
        }
        label = conversation_label(instruction, history)
        edit_id = f"edit_{uuid.uuid4().hex[:8]}"
        self._previews[edit_id] = _Preview(
            wiki_id, content_root, label, base, proposed, sorted(deletions), result.usage
        )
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
        affected = sorted(set(proposed) | set(deletions))
        return EditPreviewResponse(
            edit_id=edit_id,
            instruction=label,
            changes=changes,
            affected_pages=affected,
            preview_diff="".join(_unified(p, base.get(p, ""), proposed.get(p, "")) for p in affected),
            message=message,
            deletions=[PageDeletion(page=p, content=base[p]) for p in sorted(deletions)],
        )

    async def apply(self, wiki_id: str, edit_id: str, selected_pages: Optional[list]) -> EditApplyResponse:
        preview = self._previews.get(edit_id)
        if preview is None or preview.wiki_id != wiki_id:
            raise KeyError(f"No preview {edit_id} for this wiki. Preview the edit again.")
        wiki_dir = preview.content_root / "wiki"
        deletions = set(preview.deletions)
        available = set(preview.proposed) | deletions
        pages = sorted(available) if selected_pages is None else [p for p in dict.fromkeys(selected_pages) if p in available]

        current = await asyncio.to_thread(snapshot, wiki_dir)
        applied, skipped, deleted = [], [], []
        for page in pages:
            if current.get(page) != preview.base.get(page):
                skipped.append(page)  # changed (or deleted) since the preview; leave it alone
                continue
            target = wiki_dir / page
            if page in deletions:
                if not _inside(target, wiki_dir):
                    skipped.append(page)
                    continue
                target.unlink()
                deleted.append(page)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(preview.proposed[page], encoding="utf-8")
            applied.append(page)

        # A deleted page is in `before` but not `after`, so it is recorded as a
        # delete with its full text, which is what restoring it uses.
        changes = await record_changes(
            self._changelog, preview.content_root,
            {p: current[p] for p in applied if p in current},
            {p: preview.proposed[p] for p in applied if p not in deletions},
            entry_type="ai_bulk", instruction=preview.instruction, user=self._backend.id,
        ) if applied else []
        self._previews.pop(edit_id, None)
        return EditApplyResponse(
            edit_id=edit_id,
            applied_pages=applied,
            revision_count=len(applied),
            changelog_recorded=bool(changes),
            skipped_pages=skipped,
            deleted_pages=deleted,
        )
