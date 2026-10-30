from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient

import main
from agents.ingestion import IngestionAgent
from services.readiness import Readiness, ReadinessGate, not_ready_message

READY = Readiness(ready=True, backend="kiro", backend_name="Kiro CLI", installed=True, signed_in=True)
NOT_INSTALLED = Readiness(ready=False, backend="kiro", backend_name="Kiro CLI",
                          sign_in_hint="Install Kiro CLI from https://kiro.dev/cli, then sign in.")
SIGNED_OUT = Readiness(ready=False, backend="kiro", backend_name="Kiro CLI", installed=True,
                       sign_in_hint="kiro-cli login")


# ---------------------------------------------------------------------------
# ReadinessGate
# ---------------------------------------------------------------------------

async def test_ready_result_is_cached_within_ttl():
    check = AsyncMock(return_value=READY)
    now = [0.0]
    gate = ReadinessGate(check, ready_ttl=30, clock=lambda: now[0])

    await gate.status()
    now[0] = 10
    await gate.status()
    assert check.await_count == 1

    now[0] = 31
    await gate.status()
    assert check.await_count == 2


async def test_not_ready_is_never_cached():
    check = AsyncMock(return_value=SIGNED_OUT)
    gate = ReadinessGate(check)

    await gate.status()
    await gate.status()

    assert check.await_count == 2


async def test_force_bypasses_the_cache():
    check = AsyncMock(return_value=READY)
    gate = ReadinessGate(check)

    await gate.status()
    await gate.status(force=True)

    assert check.await_count == 2


async def test_failing_check_means_not_ready_not_a_crash():
    gate = ReadinessGate(AsyncMock(side_effect=RuntimeError("boom")))

    assert (await gate.status()).ready is False


async def test_wait_until_ready_blocks_until_the_check_passes():
    check = AsyncMock(side_effect=[NOT_INSTALLED, SIGNED_OUT, SIGNED_OUT, READY])
    gate = ReadinessGate(check, poll_interval=0.01)

    await asyncio.wait_for(gate.wait_until_ready(), timeout=2)

    assert check.await_count == 4


async def test_wait_until_ready_does_not_return_while_not_ready():
    gate = ReadinessGate(AsyncMock(return_value=SIGNED_OUT), poll_interval=0.01)

    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(gate.wait_until_ready(), timeout=0.2)


def test_not_ready_messages_name_the_cause_and_the_fix():
    assert "Kiro CLI is not installed" in not_ready_message(NOT_INSTALLED)
    assert "kiro.dev/cli" in not_ready_message(NOT_INSTALLED)
    assert "not signed in" in not_ready_message(SIGNED_OUT)
    assert "kiro-cli login" in not_ready_message(SIGNED_OUT)


# ---------------------------------------------------------------------------
# The queue holds work instead of failing it
# ---------------------------------------------------------------------------

async def test_ingestion_queue_holds_files_as_pending_until_ready(tmp_path):
    ready = asyncio.Event()

    async def check() -> Readiness:
        return READY if ready.is_set() else SIGNED_OUT

    agent = IngestionAgent(MagicMock(), MagicMock(), MagicMock(), lambda: "rules")
    agent.gate = ReadinessGate(check, poll_interval=0.01)
    agent._process_file = AsyncMock()
    doc = tmp_path / "a.txt"
    doc.write_text("x")

    await agent.enqueue_file("w1", doc)
    consumer = asyncio.create_task(agent._process_queue())
    await asyncio.sleep(0.15)

    agent._process_file.assert_not_awaited()
    entry = agent.get_queue_status()[0]
    assert entry["status"] == "pending"
    assert "error" not in entry

    ready.set()
    await asyncio.sleep(0.15)

    agent._process_file.assert_awaited_once_with("w1", doc)
    consumer.cancel()
    await asyncio.gather(consumer, return_exceptions=True)


# ---------------------------------------------------------------------------
# HTTP behaviour (opts out of the autouse "AI is ready" override)
# ---------------------------------------------------------------------------

@pytest.fixture
def client():
    return TestClient(main.app, raise_server_exceptions=False)


def _set_state(state: Readiness):
    main.readiness_gate._cached = None
    return patch.object(main.readiness_gate, "_check", AsyncMock(return_value=state))


@pytest.mark.real_readiness
def test_health_reports_not_ready_with_the_fix(client):
    with _set_state(SIGNED_OUT):
        body = client.get("/health").json()

    assert body["ready"] is False
    assert body["backend"] == "kiro"
    assert body["installed"] is True and body["signed_in"] is False
    assert body["sign_in_hint"] == "kiro-cli login"
    assert "not signed in" in body["detail"]


@pytest.mark.real_readiness
def test_health_reports_ready(client):
    with _set_state(READY):
        body = client.get("/health").json()

    assert body["ready"] is True
    assert body["status"] == "ok"


@pytest.mark.real_readiness
@pytest.mark.parametrize(
    "path, body",
    [
        ("/ingest", {"wiki_id": "w", "file_path": "/tmp/nope"}),
        ("/search", {"wiki_id": "w", "query": "q"}),
        ("/edit/preview", {"wiki_id": "w", "instruction": "x"}),
        ("/edit/apply", {"wiki_id": "w", "edit_id": "e"}),
        ("/wiki/propose-structure", {"wiki_name": "n", "topics": ["t"], "source_types": ["s"]}),
        ("/wiki/setup", {"wiki_name": "n", "wiki_path": "/tmp", "topics": ["t"], "source_types": ["s"], "folders": []}),
    ],
)
def test_ai_routes_return_503_until_ready(client, path, body):
    with _set_state(SIGNED_OUT):
        response = client.post(path, json=body)

    assert response.status_code == 503
    assert "kiro-cli login" in response.json()["detail"]


@pytest.mark.real_readiness
def test_manual_page_edit_is_not_gated(client):
    with _set_state(SIGNED_OUT), patch.object(
        main.edit_agent, "apply_manual_edit", AsyncMock(return_value={"ok": True})
    ):
        response = client.put("/wikis/w1/pages/some-page", json={"content": "x"})

    assert response.status_code != 503
