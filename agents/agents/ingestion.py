"""ADD: process files that land in a wiki's raw/inbox/.

The work is done by an agent CLI following the wiki's own wiki.md, exactly as an
IDE assistant would. The app only does what the agent's sandbox doesn't allow:

1. Save a readable text copy beside a non-text file (services/text_copies.py).
2. Ask the READ agent where the file belongs. It replies with one line,
   `MOVE raw/inbox/<name> -> raw/<folder>/<new name>`, which the app validates.
3. Move the file (and its copy) there, never overwriting anything.
4. Ask the WRITE agent to ADD it, the same request an IDE user would type.
5. Record every page the agent changed in the revision history.

One file is processed at a time, across all wikis.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
from datetime import date, datetime
from pathlib import Path, PurePosixPath
from typing import Callable, Optional

import httpx

from config import settings
from models.schemas import WikiConfig
from services.agent_backends import AgentBackend, AgentMode
from services.changelog_service import ChangelogService
from services.markitdown_service import MarkItDownService
from services.page_history import record_changes, snapshot
from services.readiness import ReadinessGate
from services.text_copies import is_text_copy, make_text_copy, needs_text_copy, text_copy_path

logger = logging.getLogger(__name__)

# The single list of file types the pipeline handles. The live inbox watcher and
# the startup catch-up scan must both use it. Keep in sync with
# ALLOWED_UPLOAD_EXTENSIONS in server/index.ts (minus images, which have no text).
SUPPORTED_EXTENSIONS: frozenset[str] = frozenset({
    ".md", ".txt", ".pdf", ".docx", ".doc", ".pptx", ".ppt",
    ".xlsx", ".xls", ".csv", ".json", ".html", ".htm", ".xml",
    ".rst", ".rtf", ".odt", ".epub",
    # Email and web-archive formats (parsed by MarkItDownService)
    ".eml", ".msg", ".mht", ".mhtml",
})


def is_supported_document(path: Path) -> bool:
    """A file ADD should process. Text copies the app made are not sources."""
    return (
        path.suffix.lower() in SUPPORTED_EXTENSIONS
        and not path.name.startswith(".")
        and not is_text_copy(path)
    )


def find_content_root(wiki_path: Path) -> Optional[Path]:
    """Replicate Express's findContentRoot() logic.

    Returns the directory that contains a ``raw/`` or ``wiki/`` sub-directory,
    checking the wiki root itself first, then each immediate child directory.
    """
    if (wiki_path / "raw").exists() or (wiki_path / "wiki").exists():
        return wiki_path
    try:
        for entry in wiki_path.iterdir():
            if entry.is_dir() and not entry.name.startswith("."):
                if (entry / "raw").exists() or (entry / "wiki").exists():
                    return entry
    except (PermissionError, OSError):
        pass
    return None


# ---------------------------------------------------------------------------
# Filing: where does the new file go?
# ---------------------------------------------------------------------------

_MOVE_RE = re.compile(r"^\s*MOVE\s+(.+?)\s+->\s+(.+?)\s*$", re.M)


class MoveError(ValueError):
    """The agent's MOVE reply can't be used. The message is sent back to it."""


def _strip(path: str) -> str:
    return path.strip().strip("`'\"").strip()


def raw_folders(content_root: Path) -> list:
    raw = content_root / "raw"
    return sorted(f"raw/{d.name}/" for d in raw.iterdir() if d.is_dir() and not d.name.startswith(".")) if raw.is_dir() else []


def validate_move(content_root: Path, inbox_file: Path, reply: str) -> Path:
    """Check the agent's `MOVE <from> -> <to>` reply and return the destination."""
    match = _MOVE_RE.search(reply)
    if not match:
        raise MoveError("There was no line of the form: MOVE <current path> -> <new path>")
    src, dst = _strip(match.group(1)), _strip(match.group(2))
    expected = inbox_file.relative_to(content_root).as_posix()
    if src != expected:
        raise MoveError(f"The file to move is {expected}, not {src}.")
    rel = PurePosixPath(dst)
    if rel.is_absolute() or ".." in rel.parts or not rel.parts or rel.parts[0] != "raw":
        raise MoveError(f"{dst} must be a path inside raw/, relative to the wiki folder.")
    if len(rel.parts) < 3:
        raise MoveError(f"Put the file inside one of these folders: {', '.join(raw_folders(content_root))}")
    dest = content_root.joinpath(*rel.parts)
    raw = content_root / "raw"
    if dest.parent == raw / "inbox":
        raise MoveError("The file has to leave raw/inbox/.")
    if not dest.parent.is_dir():
        raise MoveError(
            f"{rel.parent.as_posix()}/ does not exist. Use one of: {', '.join(raw_folders(content_root))}"
        )
    if dest.name.startswith("."):
        raise MoveError(f"{dest.name} is not a valid file name.")
    if dest.suffix.lower() != inbox_file.suffix.lower():
        raise MoveError(f"Keep the file's extension ({inbox_file.suffix}).")
    if dest.exists() or (needs_text_copy(inbox_file) and text_copy_path(dest).exists()):
        raise MoveError(f"{dst} already exists. Choose a different name.")
    return dest


def move_no_overwrite(src: Path, dest: Path) -> None:
    """Move src to dest; fail rather than replace anything at dest."""
    try:
        os.link(src, dest)  # atomic, and refuses an existing target
    except FileExistsError:
        raise
    except OSError:
        if dest.exists():
            raise FileExistsError(dest)
        os.rename(src, dest)
        return
    os.unlink(src)


def file_prompt(content_root: Path, inbox_file: Path, copy: Optional[Path], today: str) -> str:
    rel = inbox_file.relative_to(content_root).as_posix()
    lines = [f"Today's date is {today}.", f"A new file has landed in the inbox: {rel}"]
    if copy is not None:
        lines.append(
            f"It isn't plain text, so Wiki Explorer saved a readable text copy beside it: "
            f"{copy.relative_to(content_root).as_posix()}. Read the copy."
        )
    lines += [
        "",
        "Following wiki.md's rules for raw/, decide which raw/ folder this file belongs in and "
        "what to rename it to. Wiki Explorer moves files for you, so don't move or change anything.",
        f"The raw/ folders are: {', '.join(raw_folders(content_root))}",
        "",
        "Reply with exactly one line and nothing else:",
        f"MOVE {rel} -> raw/<folder>/<new file name>",
    ]
    return "\n".join(lines)


def add_prompt(content_root: Path, dest: Path, copy: Optional[Path], today: str) -> str:
    filed = dest.relative_to(content_root).as_posix()
    copy_note = (
        f", with its text copy at {copy.relative_to(content_root).as_posix()} (read the copy, cite the original)"
        if copy is not None else ""
    )
    return (
        f"Today's date is {today}.\n"
        f"I dropped a new file into raw/inbox/, and Wiki Explorer has already renamed and filed it "
        f"as {filed}{copy_note}, so don't change anything in raw/.\n"
        f"Please ADD it."
    )


def _page_title(wiki_dir: Path, page: str) -> str:
    try:
        text = (wiki_dir / page).read_text(encoding="utf-8")
    except OSError:
        return Path(page).stem
    match = re.search(r"^title:\s*[\"']?(.+?)[\"']?\s*$", text, re.M)
    return match.group(1) if match else Path(page).stem


# ---------------------------------------------------------------------------
# IngestionAgent
# ---------------------------------------------------------------------------

class IngestionAgent:
    def __init__(
        self,
        backend: AgentBackend,
        markitdown: MarkItDownService,
        changelog: ChangelogService,
        load_rules: Callable[[], str],
    ) -> None:
        self._backend = backend
        self._markitdown = markitdown
        self._changelog = changelog
        self._load_rules = load_rules
        self._watchers: dict = {}  # wiki_id -> watcher task (only the open wiki has one)
        # The wiki the user has open in the app, and the view that opened it.
        # Only this wiki gets AI work: its inbox is watched and its files queued.
        self._open_wiki: Optional[str] = None
        self._open_session: Optional[str] = None
        self._queue: asyncio.Queue = asyncio.Queue()
        self._processor_task: Optional[asyncio.Task] = None
        self._vault_watcher_task: Optional[asyncio.Task] = None
        self._queue_history: list = []  # recent completions
        self._active: dict = {}  # "{wiki_id}:{file}" -> status dict
        self._wiki_configs: dict = {}  # wiki_id -> WikiConfig
        self.gate: Optional[ReadinessGate] = None  # wired from main.py

    # -- lifecycle -------------------------------------------------------------

    async def start(self) -> None:
        """Load all wikis from vaults.json and start the queue processor. No inbox
        is watched until the user opens a wiki (open_wiki)."""
        await self._load_and_register_all_wikis()
        self._processor_task = asyncio.create_task(self._process_queue(), name="ingestion-queue-processor")
        self._vault_watcher_task = asyncio.create_task(self._watch_vaults_file(), name="vaults-file-watcher")
        logger.info("IngestionAgent started (%d wikis registered)", len(self._wiki_configs))

    async def stop(self) -> None:
        tasks = [t for t in (self._vault_watcher_task, self._processor_task) if t]
        tasks.extend(self._watchers.values())
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        logger.info("IngestionAgent stopped")

    # -- wiki registration --------------------------------------------------

    async def register_wiki(self, wiki: WikiConfig) -> None:
        """Remember a wiki. It gets no AI work until the user opens it."""
        self._wiki_configs[wiki.id] = wiki

    async def unregister_wiki(self, wiki_id: str) -> None:
        if wiki_id == self._open_wiki:
            await self._close_open_wiki()
        self._wiki_configs.pop(wiki_id, None)
        logger.info("Unregistered wiki %s", wiki_id)

    @property
    def open_wiki_id(self) -> Optional[str]:
        return self._open_wiki

    def is_open(self, wiki_id: str) -> bool:
        return wiki_id == self._open_wiki

    async def open_wiki(self, wiki_id: str, session: str) -> None:
        """The user opened this wiki: watch its inbox and queue the files already
        there. Any other open wiki is closed first, so one wiki at a time gets AI
        work. Raises KeyError for a wiki that isn't registered."""
        wiki = self._wiki_configs[wiki_id]
        if wiki_id == self._open_wiki:
            self._open_session = session  # the same wiki, opened by a newer view
            return
        if self._open_wiki is not None:
            await self._close_open_wiki()
        self._open_wiki, self._open_session = wiki_id, session
        content_root = await asyncio.to_thread(find_content_root, Path(wiki.path))
        if content_root is None:
            logger.info("Opened wiki %s (%s), a plain folder with no inbox", wiki_id, wiki.name)
            return
        inbox = content_root / "raw" / "inbox"
        await asyncio.to_thread(inbox.mkdir, parents=True, exist_ok=True)
        self._watchers[wiki_id] = asyncio.create_task(
            self._watch_inbox(wiki_id, inbox), name=f"inbox-watcher-{wiki_id}"
        )
        asyncio.create_task(self._inbox_catchup(wiki_id, inbox), name=f"inbox-catchup-{wiki_id}")
        logger.info("Opened wiki %s (%s): watching %s", wiki_id, wiki.name, inbox)

    async def close_wiki(self, wiki_id: str, session: str) -> None:
        """The view that opened this wiki left it. Ignored if another wiki, or a
        newer view of this one, is open now (requests can arrive out of order)."""
        if wiki_id == self._open_wiki and session == self._open_session:
            await self._close_open_wiki()

    async def _close_open_wiki(self) -> None:
        """Stop watching the open wiki's inbox and drop its queued jobs. A job
        already running finishes; dropped files stay in the inbox for next time."""
        wiki_id = self._open_wiki
        self._open_wiki = self._open_session = None
        task = self._watchers.pop(wiki_id, None)
        if task:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        for key, entry in list(self._active.items()):
            if entry.get("wiki_id") == wiki_id and entry.get("status") == "pending":
                del self._active[key]
        logger.info("Closed wiki %s", wiki_id)

    # -- queuing ------------------------------------------------------------------

    async def enqueue_file(self, wiki_id: str, file_path: Path) -> None:
        key = f"{wiki_id}:{file_path}"
        if (self._active.get(key) or {}).get("status") == "pending":
            return  # already queued (watchers report a file several times while it's written)
        self._active[key] = {
            "wiki_id": wiki_id,
            "file": str(file_path),
            "status": "pending",
            "created_at": datetime.utcnow().isoformat(),
        }
        await self._queue.put((wiki_id, file_path))
        logger.info("Enqueued %s for wiki %s", file_path.name, wiki_id)

    # -- watchers -----------------------------------------------------------------

    async def _watch_inbox(self, wiki_id: str, inbox_path: Path) -> None:
        """Add new or modified inbox files to the queue."""
        try:
            from watchfiles import Change, awatch

            async for changes in awatch(str(inbox_path)):
                for change_type, path_str in changes:
                    if change_type in (Change.added, Change.modified):
                        file_path = Path(path_str)
                        if file_path.is_file() and is_supported_document(file_path):
                            await self.enqueue_file(wiki_id, file_path)
        except asyncio.CancelledError:
            logger.debug("Inbox watcher for wiki %s cancelled", wiki_id)
        except Exception as exc:
            logger.error("Inbox watcher for wiki %s crashed: %s", wiki_id, exc)

    async def _inbox_catchup(self, wiki_id: str, inbox_path: Path) -> None:
        """Queue files that were dropped while the app was closed."""
        try:
            await asyncio.sleep(0.5)  # let startup finish

            def scan() -> list:
                return sorted(f for f in inbox_path.iterdir() if f.is_file() and is_supported_document(f))

            for file_path in await asyncio.to_thread(scan):
                if wiki_id != self._open_wiki:
                    return  # the user left the wiki meanwhile
                await self.enqueue_file(wiki_id, file_path)
        except Exception as exc:
            logger.error("Inbox catch-up failed for wiki %s: %s", wiki_id, exc)

    async def _watch_vaults_file(self) -> None:
        """Keep registrations in sync with vaults.json."""
        try:
            from watchfiles import awatch

            async for _ in awatch(str(settings.vaults_file)):
                await self._sync_wiki_registrations()
        except asyncio.CancelledError:
            logger.debug("Vaults file watcher cancelled")
        except Exception as exc:
            logger.error("Vaults file watcher crashed: %s", exc)

    # -- queue processor -----------------------------------------------------

    async def _process_queue(self) -> None:
        try:
            while True:
                wiki_id, file_path = await self._queue.get()
                key = f"{wiki_id}:{file_path}"
                # Stay "pending" (not "processing", never "error") until the
                # agent CLI is installed and signed in.
                if self.gate is not None and self._wanted(wiki_id, key):
                    await self.gate.wait_until_ready()
                if not self._wanted(wiki_id, key):
                    # The user left this wiki (its jobs were dropped) or the file
                    # was queued twice. It stays in the inbox for next time.
                    self._active.pop(key, None)
                    self._queue.task_done()
                    continue
                self._active[key]["status"] = "processing"
                try:
                    await self._process_file(wiki_id, file_path)
                except Exception as exc:
                    logger.error("ADD failed for %s in wiki %s: %s", file_path, wiki_id, exc)
                    self._finish(key, "error", error=str(exc))
                    await self._notify("ai:ingest:error", {"wikiId": wiki_id, "file": str(file_path), "error": str(exc)})
                finally:
                    self._queue.task_done()
        except asyncio.CancelledError:
            logger.debug("Queue processor cancelled")

    # -- the ADD job --------------------------------------------------------------

    async def _process_file(self, wiki_id: str, file_path: Path) -> None:
        key = f"{wiki_id}:{file_path}"
        wiki_config = self._wiki_configs.get(wiki_id)
        if wiki_config is None:
            raise RuntimeError(f"Wiki {wiki_id} is not registered")
        content_root = await asyncio.to_thread(find_content_root, Path(wiki_config.path))
        if content_root is None:
            raise RuntimeError(f"Wiki {wiki_config.name} has no raw/ or wiki/ folder")
        if not file_path.is_file():
            logger.info("Skipping %s: it is no longer in the inbox", file_path.name)
            self._finish(key, "skipped")
            return

        await self._notify("ai:ingest:start", {"wikiId": wiki_id, "file": str(file_path)})
        today = date.today().isoformat()

        # 1-2. Text copy, then ask the agent where the file goes.
        copy: Optional[Path] = None
        try:
            copy = await asyncio.to_thread(make_text_copy, file_path, self._markitdown)
            await asyncio.to_thread(self._backend.prepare, content_root, self._load_rules())
            dest = await self._decide_destination(content_root, file_path, copy, today)
        except Exception:
            if copy is not None and copy.exists():
                copy.unlink()  # the file stays in the inbox for a retry; don't leave its copy
            raise

        # 3. The app does the move.
        await asyncio.to_thread(move_no_overwrite, file_path, dest)
        filed_copy: Optional[Path] = None
        if copy is not None:
            filed_copy = text_copy_path(dest)
            await asyncio.to_thread(move_no_overwrite, copy, filed_copy)
        filed_as = dest.relative_to(content_root).as_posix()
        logger.info("Filed %s as %s", file_path.name, filed_as)

        # 4-5. ADD, recording whatever changed even if the run fails partway.
        wiki_dir = content_root / "wiki"
        before = await asyncio.to_thread(snapshot, wiki_dir)
        result = None
        try:
            result = await self._backend.run(
                content_root, add_prompt(content_root, dest, filed_copy, today),
                AgentMode.WRITE, timeout=settings.agent_timeout,
            )
        finally:
            after = await asyncio.to_thread(snapshot, wiki_dir)
            try:
                changes = await record_changes(
                    self._changelog, content_root, before, after,
                    entry_type="agent_add", instruction=f"ADD {filed_as}", user=self._backend.id,
                )
            except Exception as exc:
                logger.error("Could not record history for %s: %s", filed_as, exc)
                changes = []

        pages = [c["page"] for c in changes]
        summary = next((p for p in pages if p.startswith("summaries/")), pages[0] if pages else None)
        self._finish(key, "done", filed_as=filed_as, pages=pages, usage=result.usage if result else {})
        await self._notify("ai:ingest:done", {
            "wikiId": wiki_id, "file": str(file_path), "filedAs": filed_as, "pages": pages,
            "wikiPage": summary[:-3] if summary else None,
        })
        if summary:
            await self._notify("ai:wiki:created", {
                "wikiId": wiki_id, "page": summary[:-3], "title": _page_title(wiki_dir, summary), "pages": pages,
            })

    async def _decide_destination(self, content_root: Path, inbox_file: Path, copy: Optional[Path], today: str) -> Path:
        prompt = file_prompt(content_root, inbox_file, copy, today)
        problem = ""
        for _ in range(2):
            result = await self._backend.run(content_root, prompt, AgentMode.READ, timeout=settings.agent_file_timeout)
            try:
                return validate_move(content_root, inbox_file, result.text)
            except MoveError as exc:
                problem = str(exc)
                prompt = (
                    f"{file_prompt(content_root, inbox_file, copy, today)}\n\n"
                    f"Your previous reply could not be used: {problem}\nReply again with exactly one MOVE line."
                )
        raise RuntimeError(f"Could not decide where to file {inbox_file.name}: {problem}")

    # -- status and notifications --------------------------------------------

    def _finish(self, key: str, status: str, **fields) -> None:
        entry = self._active.pop(key, None) or {"file": key.split(":", 1)[-1]}
        entry.update(status=status, finished_at=datetime.utcnow().isoformat(), **fields)
        self._queue_history.append(entry)
        self._queue_history = self._queue_history[-200:]

    async def _notify(self, event: str, data: dict) -> None:
        try:
            async with httpx.AsyncClient() as client:
                await client.post(
                    f"{settings.express_url}/api/ai/notify",
                    json={"event": event, "data": data},
                    timeout=5.0,
                )
        except Exception:
            pass  # Express may not be running

    def get_queue_status(self) -> list:
        """Items waiting or being processed."""
        return list(self._active.values())

    def get_history(self) -> list:
        """Recently finished items."""
        return list(self._queue_history)

    def _wanted(self, wiki_id: str, key: str) -> bool:
        """A queued job should run: its wiki is open and the job wasn't dropped."""
        return wiki_id == self._open_wiki and (self._active.get(key) or {}).get("status") == "pending"

    # -- vaults.json ------------------------------------------------------------

    async def _load_and_register_all_wikis(self) -> None:
        try:
            data = json.loads(await asyncio.to_thread(settings.vaults_file.read_text))
            for w in data.get("vaults", []):
                await self.register_wiki(WikiConfig(**w))
        except FileNotFoundError:
            logger.warning("vaults.json not found at %s", settings.vaults_file)
        except Exception as exc:
            logger.error("Failed to load vaults.json: %s", exc)

    async def _sync_wiki_registrations(self) -> None:
        try:
            data = json.loads(await asyncio.to_thread(settings.vaults_file.read_text))
            current = {w["id"]: w for w in data.get("vaults", [])}
            for wiki_id, w in current.items():
                if wiki_id not in self._wiki_configs:
                    await self.register_wiki(WikiConfig(**w))
            for removed in set(self._wiki_configs) - set(current):
                await self.unregister_wiki(removed)
        except Exception as exc:
            logger.error("Failed to sync wiki registrations: %s", exc)
