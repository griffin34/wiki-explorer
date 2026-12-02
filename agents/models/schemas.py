from __future__ import annotations

from typing import Optional

from pydantic import BaseModel, Field


class WikiConfig(BaseModel):
    id: str
    name: str
    path: str
    color: str = "#89b4fa"
    createdAt: str = ""


class IngestRequest(BaseModel):
    wiki_id: str
    file_path: str


class OpenWikiRequest(BaseModel):
    """Opening or closing a wiki. `session` identifies the view that opened it."""
    session: str = Field(min_length=1, max_length=100)


class HealthStatus(BaseModel):
    status: str  # "ok" | "unavailable"
    # True only when the agent CLI is installed and signed in. Clients block
    # the UI until this is true.
    ready: bool = False
    backend: str = ""  # agent backend id, e.g. "kiro"
    backend_name: str = ""  # e.g. "Kiro CLI"
    installed: bool = False
    signed_in: bool = False
    detail: str = ""  # human-readable status or the reason it isn't ready
    sign_in_hint: Optional[str] = None  # e.g. "kiro-cli login"
    install_url: Optional[str] = None  # where to get the agent CLI
    sign_in_command: Optional[list[str]] = None  # argv the desktop app runs in a terminal to sign in
    watchers: int = 0
    wikis: int = 0


# Wiki setup (create-wiki workflow)

class ProposedFolder(BaseModel):
    name: str
    description: str


class WikiSetupProposeRequest(BaseModel):
    wiki_name: str
    topics: list[str]
    source_types: list[str]


class WikiSetupProposeResponse(BaseModel):
    wiki_name: str
    summary: str
    folders: list[ProposedFolder]


class WikiSetupCreateRequest(BaseModel):
    wiki_name: str
    wiki_path: str  # Parent directory where wiki folder will be created
    topics: list[str]
    source_types: list[str]
    folders: list[ProposedFolder]
    color: str = "#89b4fa"
    summary: str = ""  # the proposal's summary, passed back so the build step sees it


class WikiSetupCreateResponse(BaseModel):
    ok: bool
    wiki_id: str
    wiki_path: str
    files_created: list[str]


# Edit Agent models

class EditHunk(BaseModel):
    """A single hunk of changes in a page."""
    line_start: int
    line_end: int
    before: str
    after: str


class PageChange(BaseModel):
    """Changes to a single page."""
    page: str  # e.g., "project-team.md"
    revision: int
    hunks: list[EditHunk]
    original_content: Optional[str] = None  # Full content before edit
    edited_content: Optional[str] = None  # Full content after edit


class EditTurn(BaseModel):
    """An earlier exchange in the same AI edit: what the user asked and what the agent replied."""
    instruction: str
    reply: str = ""


class EditPreviewRequest(BaseModel):
    """Request to preview an AI bulk edit."""
    wiki_id: str
    instruction: str
    # Earlier exchanges, oldest first, when the user replies to the agent
    # (e.g. "Make the changes you suggested").
    history: list[EditTurn] = []


class PageDeletion(BaseModel):
    """A page the agent asked to delete (it can't delete files itself)."""
    page: str  # relative to wiki/, e.g. "people/marcus.md"
    content: str  # the page's text, which the delete removes


class EditPreviewResponse(BaseModel):
    """Response with proposed edit changes."""
    edit_id: str
    instruction: str
    changes: list[PageChange]
    affected_pages: list[str]
    preview_diff: str
    message: str = ""  # the agent's reply, e.g. why it changed nothing
    deletions: list[PageDeletion] = []


class EditApplyRequest(BaseModel):
    """Request to apply an approved edit."""
    wiki_id: str
    edit_id: str
    selected_pages: Optional[list[str]] = None  # If None, apply all


class EditApplyResponse(BaseModel):
    """Response after applying edits."""
    edit_id: str
    applied_pages: list[str]
    revision_count: int
    changelog_recorded: bool
    skipped_pages: list[str] = []  # changed since the preview, so not overwritten
    deleted_pages: list[str] = []  # the applied pages that were deletions


# ASK

class AskRequest(BaseModel):
    wiki_id: str
    question: str


class AskPage(BaseModel):
    page: str  # page id relative to wiki/, without .md, e.g. "people/marcus-lee"
    title: str


class AskResponse(BaseModel):
    answer: str  # markdown, citing pages as [[wikilinks]]
    pages: list[AskPage]  # the cited pages that exist
    seconds: float
    usage: dict = {}  # backend-specific, e.g. {"credits": 0.4}
