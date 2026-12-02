from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from agents.ingestion import IngestionAgent, MoveError, move_no_overwrite, validate_move
from models.schemas import WikiConfig
from services.agent_backends import AgentMode, AgentResult, AgentRunError
from services.changelog_service import ChangelogService
from services.markitdown_service import MarkItDownService

EML = """From: Priya Shah <priya@example.com>
Subject: Kickoff
Date: Tue, 20 Oct 2026 09:14:00 -0700
Content-Type: text/plain; charset="utf-8"

Marcus will lead Inventory Sync.
"""


class FakeBackend:
    """Stands in for an agent CLI. READ runs return the queued MOVE replies;
    WRITE runs call `on_write(wiki_root)` to simulate the agent editing pages."""

    id = "fake"
    display_name = "Fake CLI"

    def __init__(self, file_replies, on_write=None, write_error=None):
        self.file_replies = list(file_replies)
        self.on_write = on_write or (lambda root: None)
        self.write_error = write_error
        self.calls: list = []
        self.prepared: list = []

    async def status(self):
        raise NotImplementedError

    def prepare(self, wiki_root, rules_text):
        self.prepared.append((wiki_root, rules_text))

    async def run(self, wiki_root, prompt, mode, timeout):
        self.calls.append((mode, prompt))
        if mode is AgentMode.READ:
            return AgentResult(text=self.file_replies.pop(0), seconds=0.1)
        self.on_write(wiki_root)
        if self.write_error:
            raise self.write_error
        return AgentResult(text="Added.", seconds=0.1, usage={"credits": 1.2})


@pytest.fixture
def wiki(tmp_path) -> Path:
    root = tmp_path / "my-wiki"
    for d in ("raw/inbox", "raw/emails", "raw/text-documents", "wiki/summaries"):
        (root / d).mkdir(parents=True)
    (root / "wiki.md").write_text("# Operating manual")
    (root / "wiki" / "index.md").write_text("# Index\n")
    (root / "wiki" / "log.md").write_text("# Log\n")
    return root


def _agent(backend, wiki: Path) -> IngestionAgent:
    agent = IngestionAgent(backend, MarkItDownService(), ChangelogService(), lambda: "RULES")
    agent._wiki_configs["w1"] = WikiConfig(id="w1", name="My wiki", path=str(wiki))
    agent._notify = AsyncMock()
    return agent


def _write_summary(slug: str):
    def on_write(root: Path):
        (root / "wiki" / "summaries" / f"{slug}.md").write_text(f"---\ntitle: \"{slug} summary\"\n---\nSummary.")
        (root / "wiki" / "index.md").write_text(f"# Index\n- [[summaries/{slug}]]\n")
    return on_write


def _history(wiki: Path) -> list:
    entries = []
    for f in sorted((wiki / "wiki" / ".changelog").glob("????-??-??.json")):
        entries += json.loads(f.read_text())
    return entries


def _events(agent) -> list:
    return [c.args[0] for c in agent._notify.await_args_list]


# ---------------------------------------------------------------------------
# The whole job
# ---------------------------------------------------------------------------

async def test_text_file_is_filed_by_the_app_then_added_by_the_agent(wiki):
    src = wiki / "raw" / "inbox" / "status.txt"
    src.write_text("Weekly status")
    backend = FakeBackend(
        ["MOVE raw/inbox/status.txt -> raw/text-documents/2026-10-27-status.txt"],
        on_write=_write_summary("2026-10-27-status"),
    )
    agent = _agent(backend, wiki)
    await agent.enqueue_file("w1", src)

    await agent._process_file("w1", src)

    filed = wiki / "raw" / "text-documents" / "2026-10-27-status.txt"
    assert filed.read_text() == "Weekly status" and not src.exists()
    assert list((wiki / "raw" / "inbox").iterdir()) == []
    assert not (wiki / "raw" / "text-documents" / "2026-10-27-status.txt.md").exists()  # text needs no copy

    (read_mode, read_prompt), (write_mode, write_prompt) = backend.calls
    assert read_mode is AgentMode.READ and write_mode is AgentMode.WRITE
    assert "MOVE raw/inbox/status.txt -> raw/<folder>/<new file name>" in read_prompt
    assert "raw/emails/, raw/inbox/, raw/text-documents/" in read_prompt
    assert "filed it as raw/text-documents/2026-10-27-status.txt" in write_prompt
    assert write_prompt.endswith("Please ADD it.")
    assert backend.prepared == [(wiki, "RULES")]

    [entry] = _history(wiki)
    assert entry["type"] == "agent_add" and entry["user"] == "fake"
    assert entry["instruction"] == "ADD raw/text-documents/2026-10-27-status.txt"
    assert entry["affected_pages"] == ["index.md", "summaries/2026-10-27-status.md"]

    assert [e for e in _events(agent)] == ["ai:ingest:start", "ai:ingest:done", "ai:wiki:created"]
    done = agent._notify.await_args_list[1].args[1]
    assert done["filedAs"] == "raw/text-documents/2026-10-27-status.txt"
    assert done["wikiPage"] == "summaries/2026-10-27-status"
    created = agent._notify.await_args_list[2].args[1]
    assert created["title"] == "2026-10-27-status summary"
    assert agent.get_history()[-1]["status"] == "done"
    assert agent.get_history()[-1]["usage"] == {"credits": 1.2}


async def test_email_gets_a_text_copy_that_moves_with_it(wiki):
    src = wiki / "raw" / "inbox" / "kickoff.eml"
    src.write_text(EML)
    backend = FakeBackend(["MOVE raw/inbox/kickoff.eml -> raw/emails/2026-10-20-kickoff.eml"],
                          on_write=_write_summary("2026-10-20-kickoff"))
    agent = _agent(backend, wiki)

    await agent._process_file("w1", src)

    filed = wiki / "raw" / "emails" / "2026-10-20-kickoff.eml"
    copy = wiki / "raw" / "emails" / "2026-10-20-kickoff.eml.md"
    assert filed.read_text() == EML
    assert "Marcus will lead Inventory Sync." in copy.read_text()
    assert list((wiki / "raw" / "inbox").iterdir()) == []
    read_prompt, write_prompt = backend.calls[0][1], backend.calls[1][1]
    assert "raw/inbox/kickoff.eml.md" in read_prompt
    assert "text copy at raw/emails/2026-10-20-kickoff.eml.md" in write_prompt


async def test_an_unusable_move_reply_is_retried_with_the_reason(wiki):
    src = wiki / "raw" / "inbox" / "a.txt"
    src.write_text("x")
    backend = FakeBackend([
        "I think it belongs in text-documents.",
        "MOVE raw/inbox/a.txt -> raw/text-documents/2026-10-29-a.txt",
    ])
    agent = _agent(backend, wiki)

    await agent._process_file("w1", src)

    assert (wiki / "raw" / "text-documents" / "2026-10-29-a.txt").exists()
    retry_prompt = backend.calls[1][1]
    assert "Your previous reply could not be used: There was no line of the form" in retry_prompt


async def test_two_unusable_replies_leave_the_file_in_the_inbox(wiki):
    src = wiki / "raw" / "inbox" / "a.eml"
    src.write_text(EML)
    backend = FakeBackend(["MOVE raw/inbox/a.eml -> raw/nowhere/a.eml"] * 2)
    agent = _agent(backend, wiki)

    with pytest.raises(RuntimeError, match="Could not decide where to file a.eml"):
        await agent._process_file("w1", src)

    assert sorted(p.name for p in (wiki / "raw" / "inbox").iterdir()) == ["a.eml"]  # copy cleaned up
    assert [m for m, _ in backend.calls] == [AgentMode.READ, AgentMode.READ]  # never reached ADD
    assert not (wiki / "wiki" / ".changelog").exists()


async def test_a_failed_add_still_records_what_the_agent_changed(wiki):
    src = wiki / "raw" / "inbox" / "a.txt"
    src.write_text("x")
    backend = FakeBackend(["MOVE raw/inbox/a.txt -> raw/text-documents/2026-10-29-a.txt"],
                          on_write=_write_summary("2026-10-29-a"),
                          write_error=AgentRunError("timed out"))
    agent = _agent(backend, wiki)

    with pytest.raises(AgentRunError):
        await agent._process_file("w1", src)

    [entry] = _history(wiki)
    assert "summaries/2026-10-29-a.md" in entry["affected_pages"]


async def test_a_file_already_gone_is_skipped(wiki):
    backend = FakeBackend([])
    agent = _agent(backend, wiki)
    gone = wiki / "raw" / "inbox" / "gone.txt"

    await agent._process_file("w1", gone)

    assert backend.calls == []
    assert agent.get_history()[-1]["status"] == "skipped"


# ---------------------------------------------------------------------------
# validate_move and move_no_overwrite
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    "reply, problem",
    [
        ("Put it in emails", "no line of the form"),
        ("MOVE raw/inbox/other.txt -> raw/emails/x.txt", "The file to move is raw/inbox/a.txt"),
        ("MOVE raw/inbox/a.txt -> wiki/a.txt", "must be a path inside raw/"),
        ("MOVE raw/inbox/a.txt -> raw/../a.txt", "must be a path inside raw/"),
        ("MOVE raw/inbox/a.txt -> /tmp/a.txt", "must be a path inside raw/"),
        ("MOVE raw/inbox/a.txt -> raw/a.txt", "inside one of these folders"),
        ("MOVE raw/inbox/a.txt -> raw/inbox/b.txt", "has to leave raw/inbox/"),
        ("MOVE raw/inbox/a.txt -> raw/missing/a.txt", "raw/missing/ does not exist"),
        ("MOVE raw/inbox/a.txt -> raw/emails/a.md", "Keep the file's extension"),
        ("MOVE raw/inbox/a.txt -> raw/emails/.a.txt", "not a valid file name"),
        ("MOVE raw/inbox/a.txt -> raw/emails/taken.txt", "already exists"),
    ],
)
def test_validate_move_rejects(wiki, reply, problem):
    (wiki / "raw" / "emails" / "taken.txt").write_text("existing source")
    src = wiki / "raw" / "inbox" / "a.txt"
    src.write_text("x")

    with pytest.raises(MoveError, match=problem):
        validate_move(wiki, src, reply)


def test_validate_move_accepts_quoted_paths_with_spaces(wiki):
    src = wiki / "raw" / "inbox" / "Q3 report.txt"
    src.write_text("x")

    dest = validate_move(wiki, src, "Here you go:\nMOVE `raw/inbox/Q3 report.txt` -> `raw/text-documents/2026-10-29-q3-report.txt`")

    assert dest == wiki / "raw" / "text-documents" / "2026-10-29-q3-report.txt"


def test_validate_move_rejects_a_taken_copy_name(wiki):
    src = wiki / "raw" / "inbox" / "a.eml"
    src.write_text(EML)
    (wiki / "raw" / "emails" / "b.eml.md").write_text("someone else's copy")

    with pytest.raises(MoveError, match="already exists"):
        validate_move(wiki, src, "MOVE raw/inbox/a.eml -> raw/emails/b.eml")


def test_move_never_overwrites(tmp_path):
    src, dest = tmp_path / "a.txt", tmp_path / "b.txt"
    src.write_text("new")
    dest.write_text("existing")

    with pytest.raises(FileExistsError):
        move_no_overwrite(src, dest)
    assert dest.read_text() == "existing" and src.read_text() == "new"


def test_move_moves(tmp_path):
    src, dest = tmp_path / "a.txt", tmp_path / "sub" / "b.txt"
    dest.parent.mkdir()
    src.write_text("x")

    move_no_overwrite(src, dest)

    assert dest.read_text() == "x" and not src.exists()
