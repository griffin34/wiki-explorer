---
inclusion: always
---

# Wiki Explorer — Agent Instructions

This is the **wiki-explorer** app: a friendly UI over personal second-brain
wikis, for people who don't use an IDE. It runs the same wiki workflow an IDE
assistant runs, following each wiki's own rules. It runs as an Electron desktop
app and can also run from source in the browser.

## Architecture (three layers)

- **Frontend**: `src/` — React, React Router, Tailwind / Catppuccin theme. Views
  include the wiki selector, create-wiki wizard, page viewer and editor with
  page history, knowledge graph, Ask (`AskView.tsx`), activity log, and the AI
  bulk edit panel. `ReadinessGate.tsx` keeps the UI closed until the agent CLI
  is ready.
- **Node/Express server**: `server/index.ts` — REST API + WebSocket file watcher
  (chokidar). Manages the wiki registry, reads/writes pages, computes stats and
  the link graph, handles inbox uploads, keeps the per-page revision history in
  `wiki/.changelog/`, and proxies `/api/ai/*` to the Python service.
- **Python FastAPI agent service**: `agents/` (port 8000) — runs an agent CLI
  headlessly inside the wiki folder: ADD (`agents/ingestion.py`), ASK
  (`agents/ask.py`), create-wiki (`agents/create_wiki.py`) and bulk edit
  (`agents/bulk_edit.py`). MarkItDown makes text copies of non-text sources.

Data registry: `data/vaults.json` — registry of added wikis (path, name, color).
Both services listen on `127.0.0.1` only. The server rejects other `Host` and
`Origin` headers, and the agent service has no CORS, so the browser reaches it
only through the server.

## AI stack

- An **agent CLI**, run headlessly with the user's own account. Kiro CLI is the
  first backend (`agents/services/agent_backends/kiro.py`); backends are
  swappable behind `agent_backends/base.py` and chosen with `AGENT_BACKEND`.
- The agent reads the wiki's own rules (`wiki.md` plus the `llm-rules.md`
  copies, including `.kiro/steering/wiki.md`), exactly as in an IDE. There are
  no app-specific prompts for page content.
- Sandbox, per run mode: READ reads the wiki folder; WRITE can also write under
  `wiki/`; CREATE can also write `wiki.md`. No shell, web or MCP tools, and
  never writes to `raw/`, `.kiro/` or `.git/`. For Kiro this is
  `<wiki>/.kiro/agents/wiki-explorer-{read,write,create}.json`.
- Only the wiki the user has open gets AI work. `useOpenWiki()` (called by
  `Layout.tsx`) posts `/api/ai/wikis/:id/open` and `/close`; the agent service
  watches only that wiki's inbox and queues the files already in it. Wikis on
  the main page, including files dropped on their cards, wait until opened.
- ADD is two-step: the READ agent replies `MOVE raw/inbox/<file> -> raw/<folder>/<name>`,
  the app validates it and moves the file without overwriting, then the WRITE
  agent is asked to ADD it. PDFs, Office files and emails get a readable text
  copy `<name>.<ext>.md` beside the original.
- The app snapshots `wiki/` around each AI job and records the changes as
  history entries (`agent_add`, `ai_bulk`) with the full page text before and
  after, so a page can be restored exactly.
- No Ollama, ChromaDB, embeddings or cloud provider keys. Those were removed.

## Key conventions

- All terminology uses "wiki" (not "vault"), though some internal code still uses
  `vault` (e.g. `VaultSelector`, `data/vaults.json`).
- The UI supports editing. Pages can be edited manually in `PageEditor.tsx`
  (saved via `PUT /api/wikis/:id/pages/:slug`, which sets the page's `updated:`
  date) and changed in bulk through `AIEditPanel.tsx` → `/api/ai/edit/preview`
  (the agent edits a scratch copy) and `/api/ai/edit/apply`. Every change is
  recorded in the page's history and can be restored.
- AI Edit replies: when a preview changes nothing, the user can answer the
  agent ("Make these changes" or a typed reply), and the next preview sends the
  earlier exchanges as `history`, because each agent run starts without memory.
- AI Edit deletes: the agent can't delete files, so it ends its reply with
  `DELETE wiki/<path>.md` lines. `agents/bulk_edit.py` accepts only existing
  pages (not `index.md` or `log.md`), and a page is deleted only if the user
  applies it. Deleted pages keep their text in the history; the sidebar's
  **Deleted pages** (`DeletedPagesView.tsx`) and `POST /api/wikis/:id/pages/*/restore`
  bring them back.
- There are two wiki-creation paths that produce the same result:
  1. **IDE skill**: `/create-wiki` (in `wiki-template/.claude|.cursor|.github/skills/create-wiki/SKILL.md`)
     is run by an IDE assistant (Claude Code, Cursor, Copilot, etc.). It uses the
     prompts in `wiki-template/.prompts/` (`initial-prompt.md`, `second-prompt.md`,
     `llm-rules.md`) to propose folders, build `wiki.md` + `raw/` + `wiki/`, and
     install `CLAUDE.md`, `.cursor/rules/wiki-assistant.mdc`,
     `.github/copilot-instructions.md` and `.kiro/steering/wiki.md` into the new wiki.
  2. **In-app wizard**: `CreateWikiWizard.tsx` → `/api/ai/wiki/propose-structure`
     and `/api/ai/wiki/setup` → `agents/create_wiki.py`, which runs the same
     template prompts through the agent CLI and installs the same four rule files.
- The template defines the page format the UI reads: frontmatter `type` is
  free-form, `sources` is a list of `raw/` paths, and `wiki/log.md` entries
  start with `## [YYYY-MM-DD] operation | Title` (add, ask, tidy, edit, init).
- The server and sidebar tell users to run `/create-wiki` in their IDE when a wiki
  has no `raw/inbox/` folder.
- Wikis created from this app are self-managed. Each has its own copy of the rules
  (`wiki.md`, `CLAUDE.md`, `.cursor/`, `.github/`, `.kiro/`) and is managed entirely
  from inside its own folder. Assistant sessions in this repo must not read, edit,
  rebuild or validate a created wiki (for example under `~/wikis/`).
