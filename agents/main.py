from __future__ import annotations

import json
import logging
import uuid
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import Optional

from fastapi import Depends, FastAPI, HTTPException, Query
from fastapi.middleware.trustedhost import TrustedHostMiddleware
from fastapi.responses import JSONResponse

from agents.ask import AskAgent
from agents.bulk_edit import BulkEditAgent
from agents.create_wiki import CreateWikiAgent
from agents.ingestion import IngestionAgent, find_content_root, is_supported_document
from config import settings
from models.schemas import (
    HealthStatus,
    IngestRequest,
    OpenWikiRequest,
    WikiConfig,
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
)
from services.changelog_service import ChangelogService
from services.markitdown_service import MarkItDownService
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

markitdown_svc = MarkItDownService()
changelog_svc = ChangelogService()

agent_backend = get_backend(settings.agent_backend)


def load_llm_rules() -> str:
    """The template's llm-rules.md: the rule text every wiki's assistant files carry."""
    return (settings.wiki_template_dir / ".prompts" / "llm-rules.md").read_text(encoding="utf-8")


ingestion_agent = IngestionAgent(agent_backend, markitdown_svc, changelog_svc, load_llm_rules)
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
        install_url=status.install_url,
        sign_in_command=tuple(status.sign_in_command) if status.sign_in_command else None,
    )


readiness_gate = ReadinessGate(_check_readiness)
ingestion_agent.gate = readiness_gate


async def require_ready() -> None:
    """FastAPI dependency: refuse AI requests until the agent CLI is ready."""
    state = await readiness_gate.status()
    if not state.ready:
        raise HTTPException(status_code=503, detail=not_ready_message(state))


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
# Only the app's own server and Electron call this service, over loopback. No
# CORS, so web pages can't call it, and a loopback Host is required, which
# blocks DNS rebinding.
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["localhost", "127.0.0.1"])


# Agent CLI failures become actionable HTTP errors instead of generic 500s.
@app.exception_handler(AgentAuthError)
async def agent_auth_error_handler(request, exc: AgentAuthError):
    return JSONResponse(status_code=401, content={"detail": f"{agent_backend.display_name}: {exc}"})


@app.exception_handler(AgentRunError)
async def agent_run_error_handler(request, exc: AgentRunError):
    return JSONResponse(status_code=503, content={"detail": f"The AI agent failed: {exc}"})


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
        install_url=state.install_url,
        sign_in_command=list(state.sign_in_command) if state.sign_in_command else None,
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
            "open": ingestion_agent.is_open(wiki_id),
            "watcher_active": wiki_id in ingestion_agent._watchers,
        }
        for wiki_id, config in ingestion_agent._wiki_configs.items()
    ]


@app.post("/wikis/{wiki_id}/register")
async def register_wiki(wiki_id: str, wiki_config: WikiConfig) -> dict:
    """Remember a wiki. It gets no AI work until it's opened."""
    if wiki_config.id != wiki_id:
        raise HTTPException(status_code=422, detail="wiki_id in path must match body id")
    await ingestion_agent.register_wiki(wiki_config)
    return {"ok": True}


# Only the wiki the user has open gets AI work (watching its inbox, ADD). The UI
# opens a wiki when it shows it and closes it when it leaves. `session` names the
# view that opened it, so a late "close" from an earlier view is ignored.

@app.post("/wikis/{wiki_id}/open")
async def open_wiki(wiki_id: str, req: OpenWikiRequest) -> dict:
    if wiki_id not in ingestion_agent._wiki_configs:
        await ingestion_agent.register_wiki(_wiki_config(wiki_id))
    await ingestion_agent.open_wiki(wiki_id, req.session)
    return {"ok": True, "open": ingestion_agent.open_wiki_id}


@app.post("/wikis/{wiki_id}/close")
async def close_wiki(wiki_id: str, req: OpenWikiRequest) -> dict:
    await ingestion_agent.close_wiki(wiki_id, req.session)
    return {"ok": True, "open": ingestion_agent.open_wiki_id}


@app.delete("/wikis/{wiki_id}")
async def delete_wiki(wiki_id: str) -> dict:
    await ingestion_agent.unregister_wiki(wiki_id)
    return {"ok": True}


# ---------------------------------------------------------------------------
# Ingest (ADD)
# ---------------------------------------------------------------------------

@app.post("/ingest", dependencies=[Depends(require_ready)])
async def ingest_file(req: IngestRequest) -> dict:
    if not ingestion_agent.is_open(req.wiki_id):
        raise HTTPException(status_code=409, detail="Open this wiki first. The AI only works on the wiki you have open.")
    file_path = Path(req.file_path)
    if not file_path.exists():
        raise HTTPException(status_code=404, detail=f"File not found: {req.file_path}")
    if not is_supported_document(file_path):
        raise HTTPException(status_code=400, detail=f"{file_path.name} is not a file type the AI can add.")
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

def _wiki_config(wiki_id: str) -> WikiConfig:
    """A registered wiki, or one listed in vaults.json; 404 otherwise."""
    config = ingestion_agent._wiki_configs.get(wiki_id)
    if config is None:
        try:
            data = json.loads(settings.vaults_file.read_text())
            config = next((WikiConfig(**w) for w in data.get("vaults", []) if w.get("id") == wiki_id), None)
        except Exception:
            config = None
    if config is None:
        raise HTTPException(status_code=404, detail=f"Wiki {wiki_id!r} not found")
    return config


def _content_root(wiki_id: str) -> Path:
    """The folder holding the wiki's wiki.md, raw/ and wiki/."""
    config = _wiki_config(wiki_id)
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
# Bulk AI edit (preview on a scratch copy, then apply) and history
# ---------------------------------------------------------------------------

@app.post("/edit/preview", response_model=EditPreviewResponse, dependencies=[Depends(require_ready)])
async def preview_edit(req: EditPreviewRequest) -> EditPreviewResponse:
    root = _content_root(req.wiki_id)
    try:
        return await bulk_edit_agent.preview(req.wiki_id, root, req.instruction, req.history)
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
# Entry point
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    import uvicorn

    # Loopback only: the service reads the wikis and runs the agent with the user's account.
    uvicorn.run(app, host="127.0.0.1", port=settings.agent_port, reload=False)
