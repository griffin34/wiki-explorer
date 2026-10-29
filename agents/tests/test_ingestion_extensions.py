from __future__ import annotations

from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from agents import ingestion
from agents.ingestion import SUPPORTED_EXTENSIONS, IngestionAgent, is_supported_document
from models.schemas import WikiConfig

EMAIL_AND_ARCHIVE_TYPES = [".eml", ".msg", ".mht", ".mhtml"]


def _agent() -> IngestionAgent:
    return IngestionAgent(MagicMock(), MagicMock(delete_collection=AsyncMock()), MagicMock())


@pytest.mark.parametrize("ext", EMAIL_AND_ARCHIVE_TYPES)
def test_email_and_web_archive_types_are_supported(ext):
    assert ext in SUPPORTED_EXTENSIONS
    assert is_supported_document(Path(f"message{ext}"))


def test_extension_check_is_case_insensitive():
    assert is_supported_document(Path("Report.PDF"))
    assert is_supported_document(Path("Thread.EML"))


@pytest.mark.parametrize("name", [".DS_Store", "photo.png", "archive.zip", "noextension"])
def test_unsupported_files_are_not_supported(name):
    assert not is_supported_document(Path(name))


def test_every_server_upload_type_except_images_is_ingestible():
    """server/index.ts lets users upload these. Anything uploaded that has text
    must be ingestible, or it lands in the inbox and is silently never indexed."""
    server_src = (Path(__file__).parent.parent.parent / "server" / "index.ts").read_text()
    block = server_src.split("ALLOWED_UPLOAD_EXTENSIONS = new Set([", 1)[1].split("])", 1)[0]
    uploadable = {tok.strip().strip("'\"") for tok in block.replace("\n", ",").split(",")}
    uploadable = {t for t in uploadable if t.startswith(".")}
    images = {".png", ".jpg", ".jpeg", ".gif", ".webp"}

    assert uploadable - images - SUPPORTED_EXTENSIONS == set()


async def test_inbox_catchup_enqueues_emails(tmp_path, monkeypatch):
    monkeypatch.setattr(ingestion.asyncio, "sleep", AsyncMock())
    inbox = tmp_path / "inbox"
    inbox.mkdir()
    for name in ("thread.eml", "outlook.msg", "page.mhtml", "notes.txt", ".DS_Store", "pic.png"):
        (inbox / name).write_text("x")
    agent = _agent()

    await agent._inbox_catchup("w1", inbox)

    queued = {agent._queue.get_nowait()[1].name for _ in range(agent._queue.qsize())}
    assert queued == {"thread.eml", "outlook.msg", "page.mhtml", "notes.txt"}


async def test_reindex_keeps_processed_emails(tmp_path):
    wiki = tmp_path / "wiki-root"
    processed = wiki / "raw" / "processed" / "2026-10"
    processed.mkdir(parents=True)
    for name in ("thread.eml", "outlook.msg", "report.pdf"):
        (processed / name).write_text("x")
    agent = _agent()
    agent._wiki_configs["w1"] = WikiConfig(id="w1", name="W", path=str(wiki))

    result = await agent.reindex_wiki("w1", include_wiki_pages=False)

    assert result["files_queued"] == 3
    queued = {agent._queue.get_nowait()[1].name for _ in range(agent._queue.qsize())}
    assert queued == {"thread.eml", "outlook.msg", "report.pdf"}


async def test_live_watcher_ignores_unsupported_files(tmp_path, monkeypatch):
    """The live watcher must apply the same filter as the scans."""
    import sys
    import types

    inbox = tmp_path / "inbox"
    inbox.mkdir()
    for name in ("a.eml", "junk.zip", ".DS_Store"):
        (inbox / name).write_text("x")

    class _Change:
        added = "added"
        modified = "modified"

    async def fake_awatch(_path):
        yield {(_Change.added, str(inbox / n)) for n in ("a.eml", "junk.zip", ".DS_Store")}

    fake = types.ModuleType("watchfiles")
    fake.awatch = fake_awatch
    fake.Change = _Change
    monkeypatch.setitem(sys.modules, "watchfiles", fake)
    agent = _agent()

    await agent._watch_inbox("w1", inbox)

    assert [agent._queue.get_nowait()[1].name for _ in range(agent._queue.qsize())] == ["a.eml"]
