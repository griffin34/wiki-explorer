from __future__ import annotations

import asyncio
import json
import logging
import uuid
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import Optional

from fastapi import Depends, FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from agents.ask import AskAgent
from agents.bulk_edit import BulkEditAgent
from agents.create_wiki import CreateWikiAgent
from agents.ingestion import IngestionAgent, find_content_root
from agents.search import SearchAgent
from config import settings
from models.schemas import (
    AISettings,
    AISettingsResponse,
    AISettingsUpdateRequest,
    HealthStatus,
    IngestRequest,
    SearchRequest,
    WikiConfig,
    SearchResponse,
    WikiSetupProposeRequest,
    WikiSetupProposeResponse,
    WikiSetupCreateRequest,
    WikiSetupCreateResponse,
    ProposedFolder,
    EditPreviewRequest,
    EditPreviewResponse,
    EditApplyRequest,
    EditApplyResponse,
    AskPage,
    AskRequest,
    AskResponse,
    ProviderKeyRequest,
)
from services.ai_settings_service import AISettingsService
from services.changelog_service import ChangelogService
from services.chroma_service import ChromaService
from services.llm_providers.base import AuthConfigError, TransientProviderError
from services.llm_providers.registry import PROVIDER_SPECS, create_provider
from services.llm_router import LLMRouter
from services.markitdown_service import MarkItDownService
from services.ollama_service import OllamaService
from services.agent_backends import AgentAuthError, AgentRunError, get_backend
from services.readiness import Readiness, ReadinessGate, not_ready_message

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(name)s %(levelname)s %(message)s",
)
logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Service + agent singletons
# ---------------------------------------------------------------------------

ollama_svc = OllamaService()
chroma_svc = ChromaService()
markitdown_svc = MarkItDownService()
changelog_svc = ChangelogService()
ai_settings_svc = AISettingsService()
llm_router = LLMRouter(ollama_svc)

agent_backend = get_backend(settings.agent_backend)


def load_llm_rules() -> str:
    """The template's llm-rules.md: the rule text every wiki's assistant files carry."""
    return (settings.wiki_template_dir / ".prompts" / "llm-rules.md").read_text(encoding="utf-8")


ingestion_agent = IngestionAgent(agent_backend, markitdown_svc, changelog_svc, load_llm_rules)
search_agent = SearchAgent(llm_router, chroma_svc)
ask_agent = AskAgent(agent_backend, load_llm_rules, settings.agent_timeout)
bulk_edit_agent = BulkEditAgent(agent_backend, changelog_svc, load_llm_rules, settings.agent_timeout)
create_agent = CreateWikiAgent(agent_backend, settings.wiki_template_dir, settings.agent_timeout)


# ---------------------------------------------------------------------------
# Readiness: no AI work runs until the agent CLI is installed and signed in.
# Queued files are held (not failed); AI endpoints return 503 meanwhile.
# ---------------------------------------------------------------------------

async def _check_readiness() -> Readiness:
    status = await agent_backend.status()
    return Readiness(
        ready=status.ready,
        backend=agent_backend.id,
        backend_name=agent_backend.display_name,
        installed=status.installed,
        signed_in=status.signed_in,
        detail=status.detail,
        sign_in_hint=status.sign_in_hint,
    )


readiness_gate = ReadinessGate(_check_readiness)
ingestion_agent.gate = readiness_gate


async def require_ready() -> None:
    """FastAPI dependency: refuse model-backed requests until setup is done."""
    state = await readiness_gate.status()
    if not state.ready:
        raise HTTPException(status_code=503, detail=not_ready_message(state))

# In-memory API keys for this process. Set from env/.env at startup (dev
# mode) and/or live via POST /settings (Electron, after decrypting its
# store). Never written back to ai-settings.json — that file holds only
# non-secret provider/model choice.
_api_keys: dict[str, str] = {}
if settings.anthropic_api_key:
    _api_keys["anthropic"] = settings.anthropic_api_key
if settings.openai_api_key:
    _api_keys["openai"] = settings.openai_api_key
if settings.xai_api_key:
    _api_keys["xai"] = settings.xai_api_key


class _UnconfiguredProvider:
    """Sentinel for a provider that's marked active in ai-settings.json but
    has no key available in this process yet (e.g. a fresh dev-mode start
    without the matching env var). generate() must raise AuthConfigError —
    the same contract as a revoked key — never silently behave like Ollama,
    since active_provider_id still correctly reports the real provider."""

    async def generate(self, prompt: str, system: str | None = None) -> str:
        raise AuthConfigError("No API key configured for this provider in this session")


def _apply_ai_settings(ai_settings) -> None:
    """Configure llm_router from an AISettings object + the current _api_keys."""
    provider_id = ai_settings.active_provider
    if provider_id == "ollama":
        llm_router.configure("ollama", None, ai_settings.auto_fallback_to_ollama)
        return
    api_key = _api_keys.get(provider_id)
    provider_settings = ai_settings.providers.get(provider_id)
    if not api_key or not provider_settings:
        llm_router.configure(provider_id, _UnconfiguredProvider(), ai_settings.auto_fallback_to_ollama)
        return
    generator = create_provider(provider_id, api_key=api_key, model=provider_settings.model)
    llm_router.configure(provider_id, generator, ai_settings.auto_fallback_to_ollama)


_apply_ai_settings(ai_settings_svc.load())


# ---------------------------------------------------------------------------
# Lifespan
# ---------------------------------------------------------------------------

@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("Starting agent service...")
    await ingestion_agent.start()
    logger.info("Agent service ready on port %d", settings.agent_port)
    yield
    logger.info("Shutting down agent service...")
    await ingestion_agent.stop()
    logger.info("Agent service stopped")


# ---------------------------------------------------------------------------
# App
# ---------------------------------------------------------------------------

app = FastAPI(title="wiki-explorer agent service", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


# Agent CLI failures become actionable HTTP errors instead of generic 500s.
@app.exception_handler(AgentAuthError)
async def agent_auth_error_handler(request, exc: AgentAuthError):
    return JSONResponse(status_code=401, content={"detail": f"{agent_backend.display_name}: {exc}"})


@app.exception_handler(AgentRunError)
async def agent_run_error_handler(request, exc: AgentRunError):
    return JSONResponse(status_code=503, content={"detail": f"The AI agent failed: {exc}"})


# Provider errors raised by llm_router.generate() (bad/revoked key, provider
# outage) become actionable HTTP errors instead of generic 500s — which
# Express would otherwise surface as "Agent service not running".
@app.exception_handler(AuthConfigError)
async def auth_config_error_handler(request, exc: AuthConfigError):
    return JSONResponse(
        status_code=401,
        content={"detail": f"AI provider authentication failed: {exc}. Check your API key in AI Provider Settings."},
    )


@app.exception_handler(TransientProviderError)
async def transient_provider_error_handler(request, exc: TransientProviderError):
    return JSONResponse(
        status_code=503,
        content={"detail": f"AI provider temporarily unavailable: {exc}"},
    )


# ---------------------------------------------------------------------------
# Health
# ---------------------------------------------------------------------------

@app.get("/health", response_model=HealthStatus)
async def get_health() -> HealthStatus:
    state = await readiness_gate.status(force=True)
    return HealthStatus(
        status="ok" if state.ready else "unavailable",
        ready=state.ready,
        backend=state.backend,
        backend_name=state.backend_name,
        installed=state.installed,
        signed_in=state.signed_in,
        detail=state.detail if state.ready else not_ready_message(state),
        sign_in_hint=state.sign_in_hint,
        watchers=len(ingestion_agent._watchers),
        wikis=len(ingestion_agent._wiki_configs),
    )


# ---------------------------------------------------------------------------
# Wiki registration
# ---------------------------------------------------------------------------

@app.get("/wikis")
async def list_wikis() -> list[dict]:
    return [
        {
            "id": wiki_id,
            "name": config.name,
            "mode": "wiki" if wiki_id in ingestion_agent._watchers else "folder",
            "watcher_active": wiki_id in ingestion_agent._watchers,
        }
        for wiki_id, config in ingestion_agent._wiki_configs.items()
    ]


@app.post("/wikis/{wiki_id}/watch")
async def watch_wiki(wiki_id: str, wiki_config: WikiConfig) -> dict:
    if wiki_config.id != wiki_id:
        raise HTTPException(status_code=422, detail="wiki_id in path must match body id")
    await ingestion_agent.register_wiki(wiki_config)
    return {"ok": True}


@app.delete("/wikis/{wiki_id}/watch")
async def unwatch_wiki(wiki_id: str) -> dict:
    await ingestion_agent.unregister_wiki(wiki_id)
    return {"ok": True}


@app.delete("/wikis/{wiki_id}")
async def delete_wiki(wiki_id: str) -> dict:
    await ingestion_agent.unregister_wiki(wiki_id)
    return {"ok": True}


# ---------------------------------------------------------------------------
# Ingest (ADD)
# ---------------------------------------------------------------------------

@app.post("/ingest", dependencies=[Depends(require_ready)])
async def ingest_file(req: IngestRequest) -> dict:
    file_path = Path(req.file_path)
    if not file_path.exists():
        raise HTTPException(status_code=404, detail=f"File not found: {req.file_path}")
    await ingestion_agent.enqueue_file(req.wiki_id, file_path)
    return {"ok": True, "queued": req.file_path}


@app.get("/ingest/queue")
async def get_ingest_queue() -> list[dict]:
    return ingestion_agent.get_queue_status()


@app.get("/ingest/history")
async def get_ingest_history() -> list[dict]:
    return ingestion_agent.get_history()


# ---------------------------------------------------------------------------
# Content roots
# ---------------------------------------------------------------------------

def _content_root(wiki_id: str) -> Path:
    """The folder holding the wiki's wiki.md, raw/ and wiki/."""
    config = ingestion_agent._wiki_configs.get(wiki_id)
    if config is None:
        try:
            data = json.loads(settings.vaults_file.read_text())
            config = next((WikiConfig(**w) for w in data.get("vaults", []) if w.get("id") == wiki_id), None)
        except Exception:
            config = None
    if config is None:
        raise HTTPException(status_code=404, detail=f"Wiki {wiki_id!r} not found")
    root = find_content_root(Path(config.path))
    if root is None:
        raise HTTPException(status_code=400, detail="This wiki has no raw/ or wiki/ folder.")
    return root


def _clean(items: list) -> list:
    return [i.strip() for i in items if i and i.strip()]


# ---------------------------------------------------------------------------
# Create a wiki (the /create-wiki skill's steps, run by the agent)
# ---------------------------------------------------------------------------

@app.post("/wiki/propose-structure", response_model=WikiSetupProposeResponse, dependencies=[Depends(require_ready)])
async def propose_wiki_structure(req: WikiSetupProposeRequest) -> WikiSetupProposeResponse:
    """Step 1: the template's initial-prompt.md, filled in with the user's answers."""
    name, topics, sources = req.wiki_name.strip(), _clean(req.topics), _clean(req.source_types)
    if not name or not topics or not sources:
        raise HTTPException(status_code=400, detail="A name, at least one topic and at least one source type are needed.")
    try:
        proposal = await create_agent.propose(name, topics, sources)
    except RuntimeError as exc:
        raise HTTPException(status_code=502, detail=str(exc))
    return WikiSetupProposeResponse(
        wiki_name=name,
        summary=proposal.summary,
        folders=[ProposedFolder(name=n, description=d) for n, d in proposal.folders],
    )


@app.post("/wiki/setup", response_model=WikiSetupCreateResponse, dependencies=[Depends(require_ready)])
async def setup_wiki(req: WikiSetupCreateRequest) -> WikiSetupCreateResponse:
    """Step 2: build the wiki with the template's second-prompt.md, then install the rule files."""
    name = req.wiki_name.strip()
    folders = [(f.name, f.description) for f in req.folders if f.name.strip()]
    if not folders:
        raise HTTPException(status_code=400, detail="Approve at least one raw/ folder.")
    try:
        root, files_created = await create_agent.build(
            Path(req.wiki_path).expanduser(), name, _clean(req.topics), _clean(req.source_types),
            req.summary, folders, load_llm_rules(),
        )
    except FileExistsError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except RuntimeError as exc:
        raise HTTPException(status_code=502, detail=str(exc))

    try:
        data = json.loads(settings.vaults_file.read_text())
    except Exception:
        data = {"vaults": []}
    new_wiki = {
        "id": uuid.uuid4().hex[:8],
        "name": name,
        "path": str(root),
        "color": req.color,
        "createdAt": datetime.utcnow().date().isoformat(),
    }
    data.setdefault("vaults", []).append(new_wiki)
    settings.vaults_file.parent.mkdir(parents=True, exist_ok=True)
    settings.vaults_file.write_text(json.dumps(data, indent=2))
    await ingestion_agent.register_wiki(WikiConfig(**new_wiki))
    return WikiSetupCreateResponse(ok=True, wiki_id=new_wiki["id"], wiki_path=str(root), files_created=files_created)


# ---------------------------------------------------------------------------
# ASK
# ---------------------------------------------------------------------------

@app.post("/ask", response_model=AskResponse, dependencies=[Depends(require_ready)])
async def ask(req: AskRequest) -> AskResponse:
    root = _content_root(req.wiki_id)
    try:
        result = await ask_agent.ask(root, req.question)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return AskResponse(
        answer=result.answer,
        pages=[AskPage(**p) for p in result.pages],
        seconds=result.seconds,
        usage=result.usage,
    )


# ---------------------------------------------------------------------------
# Search
# ---------------------------------------------------------------------------

@app.post("/search", response_model=SearchResponse, dependencies=[Depends(require_ready)])
async def search(req: SearchRequest) -> SearchResponse:
    return await search_agent.search(req.wiki_id, req.query, req.top_k)


@app.get("/search/suggestions")
async def search_suggestions(
    wiki_id: str = Query(...),
    prefix: str = Query(default=""),
) -> list[str]:
    # Stub — can be implemented later
    return []


# ---------------------------------------------------------------------------
# Bulk AI edit (preview on a scratch copy, then apply) and history
# ---------------------------------------------------------------------------

@app.post("/edit/preview", response_model=EditPreviewResponse, dependencies=[Depends(require_ready)])
async def preview_edit(req: EditPreviewRequest) -> EditPreviewResponse:
    root = _content_root(req.wiki_id)
    try:
        return await bulk_edit_agent.preview(req.wiki_id, root, req.instruction)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/edit/apply", response_model=EditApplyResponse)
async def apply_edit(req: EditApplyRequest) -> EditApplyResponse:
    """Apply a previewed edit. Needs no AI, so it isn't gated on readiness."""
    try:
        return await bulk_edit_agent.apply(req.wiki_id, req.edit_id, req.selected_pages)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=exc.args[0])


@app.get("/edit/history")
async def get_edit_history(
    wiki_id: str = Query(...),
    page: Optional[str] = Query(default=None),
    limit: int = Query(default=50),
) -> list:
    return await changelog_svc.get_history(_content_root(wiki_id), page=page, limit=limit)


# ---------------------------------------------------------------------------
# AI Settings
# ---------------------------------------------------------------------------

@app.get("/settings", response_model=AISettingsResponse)
async def get_ai_settings() -> AISettingsResponse:
    ai_settings = ai_settings_svc.load()
    return AISettingsResponse(
        active_provider=ai_settings.active_provider,
        auto_fallback_to_ollama=ai_settings.auto_fallback_to_ollama,
        providers=ai_settings.providers,
        keys_configured={pid: pid in _api_keys for pid in PROVIDER_SPECS if pid != "ollama"},
    )


@app.post("/settings", response_model=AISettingsResponse)
async def update_ai_settings(req: AISettingsUpdateRequest) -> AISettingsResponse:
    if req.active_provider not in PROVIDER_SPECS:
        raise HTTPException(status_code=400, detail=f"Unknown provider: {req.active_provider!r}")

    if req.api_key:
        _api_keys[req.active_provider] = req.api_key

    existing_settings = ai_settings_svc.load()
    merged_providers = {**existing_settings.providers, **req.providers}

    new_settings = AISettings(
        active_provider=req.active_provider,
        auto_fallback_to_ollama=req.auto_fallback_to_ollama,
        providers=merged_providers,
    )
    ai_settings_svc.save(new_settings)
    _apply_ai_settings(new_settings)

    return AISettingsResponse(
        active_provider=new_settings.active_provider,
        auto_fallback_to_ollama=new_settings.auto_fallback_to_ollama,
        providers=new_settings.providers,
        keys_configured={pid: pid in _api_keys for pid in PROVIDER_SPECS if pid != "ollama"},
    )


@app.post("/providers/{provider_id}/key")
async def set_provider_key(provider_id: str, req: ProviderKeyRequest) -> dict:
    """Stage an API key in memory so /providers/{id}/models can validate it.

    Deliberately does NOT persist settings, change active_provider, or
    reconfigure llm_router: a provider may only become active via POST
    /settings (Save), after its key has passed a list_models() call.
    """
    if provider_id not in PROVIDER_SPECS:
        raise HTTPException(status_code=404, detail=f"Unknown provider: {provider_id!r}")
    if provider_id == "ollama":
        raise HTTPException(status_code=400, detail="Ollama does not use an API key")
    _api_keys[provider_id] = req.api_key
    return {"ok": True}


@app.get("/providers/{provider_id}/models")
async def list_provider_models(provider_id: str) -> list[str]:
    if provider_id not in PROVIDER_SPECS:
        raise HTTPException(status_code=404, detail=f"Unknown provider: {provider_id!r}")
    if provider_id == "ollama":
        raise HTTPException(status_code=400, detail="Ollama models are not managed here — see OLLAMA_MODEL")

    api_key = _api_keys.get(provider_id)
    if not api_key:
        raise HTTPException(status_code=400, detail=f"No API key set for provider {provider_id!r}")

    # The model field is irrelevant for list_models() — this client is only
    # used to call it, never to generate().
    provider = create_provider(provider_id, api_key=api_key, model="")
    try:
        return await provider.list_models()
    except AuthConfigError as exc:
        raise HTTPException(status_code=401, detail=str(exc))
    except TransientProviderError as exc:
        raise HTTPException(status_code=503, detail=str(exc))


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=settings.agent_port, reload=False)
