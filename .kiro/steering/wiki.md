---
inclusion: always
---

# Wiki Explorer — Agent Instructions

This is the **wiki-explorer** app: a local-first personal second-brain wiki with
AI-powered semantic search, ingestion, and editing. It runs as an Electron desktop
app and can also run from source in the browser.

## Architecture (three layers)

- **Frontend**: `src/` — React, React Router, Tailwind / Catppuccin theme. Views
  include the wiki selector, page viewer, markdown editor, knowledge graph, AI
  search, activity log, and AI settings.
- **Node/Express server**: `server/index.ts` — REST API + WebSocket file watcher
  (chokidar). Manages the wiki registry, reads/writes pages, computes stats and
  the link graph, handles inbox uploads, tracks a per-page revision changelog,
  and proxies `/api/ai/*` to the Python service.
- **Python FastAPI agent service**: `agents/` (port 8000) — the AI backend with
  three agents: ingestion (files → MarkItDown → chunk → embed → ChromaDB), wiki
  (chunks → LLM → entity/source pages), and search (query → retrieve → RAG).

Data registry: `data/vaults.json` — registry of added wikis (path, name, color).

## AI stack

- **Ollama** (local): `nomic-embed-text` for embeddings (always local) and
  `qwen3:8b` as the default local generation model.
- **ChromaDB** for vector storage (per-wiki collections).
- Optional **Claude / OpenAI / xAI** providers for generation, configured via AI
  settings and selected by the LLM router (`agents/services/`).

## Key conventions

- All terminology uses "wiki" (not "vault"), though some internal code still uses
  `vault` (e.g. `VaultSelector`, `data/vaults.json`).
- The UI supports editing. Pages can be edited manually in `PageEditor.tsx`
  (saved via `PUT /api/wikis/:id/pages/:slug`) and changed in bulk through the
  natural-language AI edit panel (`AIEditPanel.tsx` → `/api/ai/edit/preview` and
  `/api/ai/edit/apply`). Edits are versioned with a per-page revision history.
- There are two wiki-creation paths that produce the same result:
  1. **IDE skill**: `/create-wiki` (in `wiki-template/.claude|.cursor|.github/skills/create-wiki/SKILL.md`)
     is run by an IDE assistant (Claude Code, Cursor, Copilot, etc.). It uses the
     prompts in `wiki-template/.prompts/` (`initial-prompt.md`, `second-prompt.md`,
     `llm-rules.md`) to propose folders, build `wiki.md` + `raw/` + `wiki/`, and
     install `CLAUDE.md`, `.cursor/rules/wiki-assistant.mdc`, and
     `.github/copilot-instructions.md` into the new wiki.
  2. **In-app wizard**: `CreateWikiWizard.tsx` calls `propose_wiki_structure` /
     `setup_wiki` in `agents/main.py`, which reimplements the same steps and writes
     the same rules files.
- The in-app Python agents (Ollama / Claude / OpenAI / xAI via the LLM router) do
  NOT read the skill, `wiki.md`, or `llm-rules.md`. They use their own hardcoded
  prompts in `agents/agents/wiki.py`. The skill and `wiki.md` operating manual
  (ADD / ASK / TIDY UP) govern IDE assistants that open the wiki folder directly.
- The server and sidebar tell users to run `/create-wiki` in their IDE when a wiki
  has no `raw/inbox/` folder.
- Wikis created from this app are self-managed. Each has its own copy of the rules
  (`wiki.md`, `CLAUDE.md`, `.cursor/`, `.github/`, `.kiro/`) and is managed entirely
  from inside its own folder. Assistant sessions in this repo must not read, edit,
  rebuild or validate a created wiki (for example under `~/wikis/`).