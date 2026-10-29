from __future__ import annotations

import asyncio
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient

import main
from agents.ingestion import IngestionAgent
from models.schemas import AISettings
from services.ollama_service import model_installed
from services.readiness import Readiness, ReadinessGate, not_ready_message

READY = Readiness(ready=True, ollama_ok=True, chroma_ok=True)
NO_OLLAMA = Readiness(ready=False, ollama_ok=False, chroma_ok=True)
MISSING = Readiness(ready=False, ollama_ok=True, chroma_ok=True, missing_models=("qwen3:8b",))


# ---------------------------------------------------------------------------
# model_installed
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    "required, installed, expected",
    [
        ("nomic-embed-text", ["nomic-embed-text:latest"], True),
        ("nomic-embed-text", ["nomic-embed-text"], True),
        ("nomic-embed-text", [], False),
        ("qwen3:8b", ["qwen3:8b"], True),
        ("qwen3:8b", ["qwen3:14b"], False),  # a different tag is not a match
        ("qwen3:8b", ["qwen3:latest"], False),
        ("qwen3:8b", ["qwen3:8b-instruct"], False),
    ],
)
def test_model_installed(required, installed, expected):
    assert model_installed(required, installed) is expected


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
    check = AsyncMock(return_value=MISSING)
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


async def test_failing_probe_means_not_ready_not_a_crash():
    gate = ReadinessGate(AsyncMock(side_effect=RuntimeError("boom")))

    assert (await gate.status()).ready is False


async def test_wait_until_ready_blocks_until_the_check_passes():
    states = [NO_OLLAMA, MISSING, MISSING, READY]
    check = AsyncMock(side_effect=states)
    gate = ReadinessGate(check, poll_interval=0.01)

    await asyncio.wait_for(gate.wait_until_ready(), timeout=2)

    assert check.await_count == 4


async def test_wait_until_ready_does_not_return_while_not_ready():
    gate = ReadinessGate(AsyncMock(return_value=MISSING), poll_interval=0.01)

    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(gate.wait_until_ready(), timeout=0.2)


def test_not_ready_messages_name_the_cause():
    assert "Ollama is not running" in not_ready_message(NO_OLLAMA)
    assert "qwen3:8b" in not_ready_message(MISSING)


# ---------------------------------------------------------------------------
# Queues hold work instead of failing it
# ---------------------------------------------------------------------------

async def test_ingestion_queue_holds_files_as_pending_until_ready(tmp_path):
    ready = asyncio.Event()

    async def check() -> Readiness:
        return READY if ready.is_set() else MISSING

    agent = IngestionAgent(MagicMock(), MagicMock(), MagicMock())
    agent.gate = ReadinessGate(check, poll_interval=0.01)
    agent._process_file = AsyncMock()
    doc = tmp_path / "a.txt"
    doc.write_text("x")

    await agent.enqueue_file("w1", doc)
    consumer = asyncio.create_task(agent._process_queue())
    await asyncio.sleep(0.15)

    # Models still missing: nothing processed, nothing failed, still pending.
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
# required_models
# ---------------------------------------------------------------------------

def _settings(provider: str, fallback: bool) -> AISettings:
    return AISettings(active_provider=provider, auto_fallback_to_ollama=fallback)


def test_required_models_with_ollama_needs_embed_and_generation_models():
    with patch.object(main.ai_settings_svc, "load", return_value=_settings("ollama", True)):
        assert main.required_models() == [main.settings.ollama_embed_model, main.settings.ollama_model]


def test_required_models_cloud_with_fallback_still_needs_generation_model():
    with patch.object(main.ai_settings_svc, "load", return_value=_settings("anthropic", True)):
        assert main.settings.ollama_model in main.required_models()


def test_required_models_cloud_without_fallback_needs_only_embeddings():
    with patch.object(main.ai_settings_svc, "load", return_value=_settings("anthropic", False)):
        assert main.required_models() == [main.settings.ollama_embed_model]


# ---------------------------------------------------------------------------
# HTTP behaviour (opts out of the autouse "AI is ready" override)
# ---------------------------------------------------------------------------

@pytest.fixture
def client():
    return TestClient(main.app, raise_server_exceptions=False)


def _set_state(state: Readiness):
    return patch.object(main.readiness_gate, "_check", AsyncMock(return_value=state))


@pytest.mark.real_readiness
def test_health_reports_not_ready_and_which_models_are_missing(client):
    main.readiness_gate._cached = None
    with _set_state(MISSING):
        body = client.get("/health").json()

    assert body["ready"] is False
    assert body["missing_models"] == ["qwen3:8b"]
    assert body["ollama"] == "ok"


@pytest.mark.real_readiness
def test_health_reports_ready(client):
    main.readiness_gate._cached = None
    with _set_state(READY):
        body = client.get("/health").json()

    assert body["ready"] is True
    assert body["missing_models"] == []


@pytest.mark.real_readiness
@pytest.mark.parametrize(
    "method, path, body",
    [
        ("post", "/search", {"wiki_id": "w", "query": "q"}),
        ("post", "/edit/preview", {"wiki_id": "w", "instruction": "x"}),
        ("post", "/edit/apply", {"wiki_id": "w", "edit_id": "e"}),
        ("post", "/ingest", {"wiki_id": "w", "file_path": "/tmp/nope"}),
        ("post", "/wiki/generate", {"wiki_id": "w", "source_file": "a.md"}),
        ("post", "/wiki/propose-structure", {"wiki_name": "n", "topics": ["t"], "source_types": ["s"]}),
        (
            "post",
            "/wiki/setup",
            {"wiki_name": "n", "wiki_path": "/tmp", "topics": ["t"], "source_types": ["s"], "folders": []},
        ),
    ],
)
def test_model_backed_routes_return_503_until_ready(client, method, path, body):
    main.readiness_gate._cached = None
    with _set_state(MISSING):
        response = getattr(client, method)(path, json=body)

    assert response.status_code == 503
    assert "qwen3:8b" in response.json()["detail"]


@pytest.mark.real_readiness
def test_manual_page_edit_is_not_gated_because_it_uses_no_model(client):
    main.readiness_gate._cached = None
    with _set_state(MISSING), patch.object(
        main.edit_agent, "apply_manual_edit", AsyncMock(return_value={"ok": True})
    ):
        response = client.put("/wikis/w1/pages/some-page", json={"content": "x"})

    assert response.status_code != 503


@pytest.mark.real_readiness
def test_routes_work_once_ready(client):
    main.readiness_gate._cached = None
    with _set_state(READY), patch.object(
        main.search_agent, "search", AsyncMock(return_value={"answer": "a", "sources": [], "query_time_ms": 1})
    ):
        response = client.post("/search", json={"wiki_id": "w", "query": "q"})

    assert response.status_code == 200
