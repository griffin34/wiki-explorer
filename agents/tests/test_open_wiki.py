"""Only the wiki the user has open gets AI work.

Registering a wiki (the app lists it on its main page) starts nothing. Opening
it watches its inbox and queues the files already there. Opening another wiki,
or leaving it, closes it: its watcher stops and its queued jobs are dropped (the
files stay in the inbox), while a job already running finishes.
"""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient

import main
from agents import ingestion
from agents.ingestion import IngestionAgent
from models.schemas import WikiConfig

_real_sleep = asyncio.sleep  # the fixture stubs asyncio.sleep for catch-up's pause


def _wiki(root: Path, name: str, inbox_files: tuple = ()) -> WikiConfig:
    folder = root / name
    (folder / "raw" / "inbox").mkdir(parents=True)
    (folder / "wiki").mkdir()
    for f in inbox_files:
        (folder / "raw" / "inbox" / f).write_text("x")
    return WikiConfig(id=name, name=name, path=str(folder))


@pytest.fixture
def agent(monkeypatch):
    monkeypatch.setattr(ingestion.asyncio, "sleep", AsyncMock())  # catch-up's startup pause

    async def idle_watch(self, wiki_id, inbox):
        await asyncio.Event().wait()  # stands in for watchfiles until cancelled

    monkeypatch.setattr(IngestionAgent, "_watch_inbox", idle_watch)
    agent = IngestionAgent(MagicMock(), MagicMock(), MagicMock(), lambda: "rules")
    yield agent


async def _settle():
    """Let started tasks (watchers, catch-up and its scan thread) run."""
    for _ in range(10):
        await _real_sleep(0.01)


def _queued(agent) -> list:
    return sorted((e["wiki_id"], Path(e["file"]).name) for e in agent.get_queue_status())


async def test_registering_a_wiki_starts_no_ai_work(agent, tmp_path):
    await agent.register_wiki(_wiki(tmp_path, "a", ("note.txt",)))
    await _settle()

    assert agent._watchers == {}
    assert agent.get_queue_status() == []


async def test_opening_a_wiki_watches_its_inbox_and_queues_waiting_files(agent, tmp_path):
    await agent.register_wiki(_wiki(tmp_path, "a", ("note.txt", "pic.png")))

    await agent.open_wiki("a", "s1")
    await _settle()

    assert list(agent._watchers) == ["a"]
    assert _queued(agent) == [("a", "note.txt")]
    for task in agent._watchers.values():
        task.cancel()


async def test_opening_another_wiki_closes_the_first_and_drops_its_queued_jobs(agent, tmp_path):
    await agent.register_wiki(_wiki(tmp_path, "a", ("a1.txt", "a2.txt")))
    await agent.register_wiki(_wiki(tmp_path, "b", ("b1.txt",)))
    await agent.open_wiki("a", "s1")
    await _settle()
    watcher_a = agent._watchers["a"]

    await agent.open_wiki("b", "s2")
    await _settle()

    assert watcher_a.cancelled()
    assert list(agent._watchers) == ["b"]
    assert _queued(agent) == [("b", "b1.txt")]
    assert (tmp_path / "a" / "raw" / "inbox" / "a1.txt").exists()  # left for next time


async def test_the_queue_skips_jobs_of_a_wiki_that_was_closed(agent, tmp_path):
    await agent.register_wiki(_wiki(tmp_path, "a", ("a1.txt",)))
    await agent.register_wiki(_wiki(tmp_path, "b", ("b1.txt",)))
    await agent.open_wiki("a", "s1")
    await _settle()
    await agent.open_wiki("b", "s2")
    await _settle()
    agent._process_file = AsyncMock()

    consumer = asyncio.create_task(agent._process_queue())
    await _settle()
    consumer.cancel()
    await asyncio.gather(consumer, return_exceptions=True)

    agent._process_file.assert_awaited_once_with("b", tmp_path / "b" / "raw" / "inbox" / "b1.txt")


async def test_a_running_job_is_not_dropped_when_its_wiki_closes(agent, tmp_path):
    await agent.register_wiki(_wiki(tmp_path, "a", ("a1.txt",)))
    await agent.open_wiki("a", "s1")
    await _settle()
    key = next(iter(agent._active))
    agent._active[key]["status"] = "processing"

    await agent.close_wiki("a", "s1")

    assert agent._active[key]["status"] == "processing"


async def test_a_late_close_from_an_earlier_view_is_ignored(agent, tmp_path):
    await agent.register_wiki(_wiki(tmp_path, "a"))
    await agent.register_wiki(_wiki(tmp_path, "b"))
    await agent.open_wiki("a", "s1")
    await agent.open_wiki("a", "s2")  # the same wiki shown again (e.g. a re-render)

    await agent.close_wiki("a", "s1")
    assert agent.open_wiki_id == "a"

    await agent.open_wiki("b", "s3")
    await agent.close_wiki("a", "s2")  # arrives after b was opened
    assert agent.open_wiki_id == "b"

    await agent.close_wiki("b", "s3")
    assert agent.open_wiki_id is None
    assert agent._watchers == {}


async def test_catch_up_stops_if_the_wiki_is_closed_meanwhile(agent, tmp_path):
    await agent.register_wiki(_wiki(tmp_path, "a", ("a1.txt",)))
    inbox = tmp_path / "a" / "raw" / "inbox"

    await agent._inbox_catchup("a", inbox)  # "a" isn't open

    assert agent.get_queue_status() == []


async def test_removing_the_open_wiki_closes_it(agent, tmp_path):
    await agent.register_wiki(_wiki(tmp_path, "a"))
    await agent.open_wiki("a", "s1")

    await agent.unregister_wiki("a")

    assert agent.open_wiki_id is None
    assert agent._watchers == {}


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

@pytest.fixture
def client(tmp_path, monkeypatch):
    vaults = tmp_path / "vaults.json"
    config = _wiki(tmp_path, "w1", ("note.txt",))
    vaults.write_text(json.dumps({"vaults": [config.model_dump()]}))
    monkeypatch.setattr(main.settings, "vaults_file", vaults)
    monkeypatch.setattr(main.ingestion_agent, "_wiki_configs", {})
    monkeypatch.setattr(main.ingestion_agent, "_open_wiki", None)
    monkeypatch.setattr(main.ingestion_agent, "_open_session", None)
    return TestClient(main.app, base_url="http://localhost", raise_server_exceptions=False)


def test_open_and_close_routes(client):
    with patch.object(main.ingestion_agent, "open_wiki", AsyncMock()) as open_wiki, \
            patch.object(main.ingestion_agent, "close_wiki", AsyncMock()) as close_wiki:
        assert client.post("/wikis/w1/open", json={"session": "s1"}).status_code == 200
        assert client.post("/wikis/w1/close", json={"session": "s1"}).status_code == 200

    open_wiki.assert_awaited_once_with("w1", "s1")
    close_wiki.assert_awaited_once_with("w1", "s1")
    assert "w1" in main.ingestion_agent._wiki_configs  # registered from vaults.json on open


def test_open_unknown_wiki_is_404(client):
    assert client.post("/wikis/nope/open", json={"session": "s1"}).status_code == 404


def test_open_needs_a_session(client):
    assert client.post("/wikis/w1/open", json={}).status_code == 422


def test_ingest_is_refused_for_a_wiki_that_is_not_open(client, tmp_path):
    note = tmp_path / "w1" / "raw" / "inbox" / "note.txt"
    with patch.object(main.ingestion_agent, "enqueue_file", AsyncMock()) as enqueue:
        response = client.post("/ingest", json={"wiki_id": "w1", "file_path": str(note)})

    assert response.status_code == 409
    assert "Open this wiki" in response.json()["detail"]
    enqueue.assert_not_awaited()
