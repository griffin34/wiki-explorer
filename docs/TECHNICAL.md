# Wiki Explorer — Technical Documentation

Architecture and developer guide for Wiki Explorer. Request and response
details are in [API.md](API.md), and the reasoning behind the agent design is in
[ai-agents-design.md](ai-agents-design.md).

Wiki Explorer is a UI over personal wikis. It runs the same workflow an IDE
assistant runs: an agent CLI, started headlessly inside the wiki folder, follows
the wiki's own rules (`wiki.md` and the rule files copied from the template's
`llm-rules.md`). The app has no prompts of its own for page content. Kiro CLI is
the first agent CLI, and others can be added behind the same adapter.

---

## Table of Contents

1. [Architecture Overview](#architecture-overview)
2. [Directory Structure](#directory-structure)
3. [Tech Stack](#tech-stack)
4. [Data Flow](#data-flow)
5. [AI Agents Deep Dive](#ai-agents-deep-dive)
6. [Configuration Files](#configuration-files)
7. [Build Process](#build-process)
8. [Testing](#testing)
9. [Environment Variables & Ports](#environment-variables--ports)
10. [Security Considerations](#security-considerations)
11. [Glossary](#glossary)

---

## Architecture Overview

Wiki Explorer has three layers. In the desktop app, Electron starts them.

- **Frontend** (`src/`): React, React Router and Tailwind with Catppuccin
  themes. It runs in the Electron window, or in a browser tab when you run the
  app from source.
- **Express server** (`server/index.ts`): the REST API and a WebSocket. It
  manages the wiki registry, reads and writes pages, keeps the page history,
  computes stats and the link graph, accepts uploads into the inbox, and
  proxies `/api/ai/*` to the agent service.
- **Python agent service** (`agents/`, FastAPI): runs the agent CLI for ADD,
  ASK, create-wiki and bulk edits. It also makes text copies of non-text sources
  with MarkItDown, moves inbox files into place, and records the agent's changes
  in the page history.

The agent CLI does all the AI work, signed in with the user's own account. Wiki
files stay on the machine. The agent sends the text it reads to its AI model to
do the work, but it has no tools to upload files, browse the web or call other
services, and no shell.

```
┌────────────────────────────────────────────────────────────────────────────┐
│ Electron main process (electron/main.ts)                                   │
│ Splash and readiness dialogs. Starts the agent service, waits until the    │
│ agent CLI is ready, starts the server, then opens the window.              │
└────────────────────────────────────────────────────────────────────────────┘

┌──────────────────────────┐            ┌────────────────────────────┐
│ React frontend (src/)    │  REST /api │ Express server             │
│ Electron window, or a    │◄──────────►│ server/index.ts            │
│ browser tab (Vite :5173) │   WS /ws   │ 127.0.0.1:3001             │
└──────────────────────────┘            └───┬───────────┬───────┬────┘
                            pages, history, │ /api/ai/* │       ▲ ai:* events via
                            raw/ uploads,   │     proxy ▼       │ POST /api/ai/notify
                            graph, search   │     ┌─────────────┴────────────┐
                                            │     │ Agent service            │
                                            │     │ agents/main.py (FastAPI) │
                                            │     │ 127.0.0.1:8000           │
                                            │     └────────────┬─────────────┘
                                            │                  │ kiro-cli chat --no-interactive,
                                            │                  ▼ working folder = the wiki
                                            │     ┌──────────────────────────┐
                                            │     │ Agent CLI (Kiro CLI)     │──► its AI model
                                            │     │ sandbox mode: READ,      │
                                            │     │ WRITE or CREATE          │
                                            │     └────────────┬─────────────┘
                                            │                  │ reads the wiki,
                                            ▼                  ▼ writes only under wiki/
                              ┌─────────────────────────────────────────────────────┐
                              │ Wiki folder: wiki.md, rule files, raw/ (sources),   │
                              │ wiki/ (pages, and .changelog/ for page history)     │
                              └─────────────────────────────────────────────────────┘
```

The agent service also writes to the wiki folder itself: text copies and moves
under `raw/`, history entries under `wiki/.changelog/`, and the sandbox config
under `.kiro/`.

### Communication Flow

1. **Frontend ↔ Express server**
   - REST calls to `/api/*`. `src/utils/api.ts` builds the URLs. In a browser it
     uses `http://localhost:3001`. In Electron it asks the main process for the
     server's URL (`window.electronAPI.getApiUrl()`), because the packaged app
     may use another port.
   - WebSocket `/ws` for live events. The server's chokidar watcher on the
     `wiki/` and `raw/` folders of each registered path sends `file:add`,
     `file:change` and `file:remove`. The server also relays the agent service's `ai:*` events.
     `useWikiSocket` reconnects 2 seconds after the socket closes.
2. **Express server ↔ agent service**
   - The server forwards `/api/ai/*` requests to `AGENT_SERVICE_URL` (default
     `http://127.0.0.1:8000`) with `node:http`. Agent jobs (ASK, create, bulk
     edit preview) get a 20-minute timeout. Other calls get 30 seconds. If the
     agent service answers with a FastAPI `detail` message, the server copies it
     into `error`, which the UI reads. If the service isn't running, the server
     answers 503 `Agent service not running`.
   - When a wiki is added or removed, the server tells the agent service
     (`POST /wikis/{id}/register`, `DELETE /wikis/{id}`). The agent service also
     watches `vaults.json` and keeps its list in sync. Registering starts no AI
     work.
   - Only the wiki the user has open gets AI work. `Layout.tsx` calls
     `useOpenWiki()`, which posts `/api/ai/wikis/:id/open` when a wiki is shown
     and `/close` when the user leaves it or closes the window. Opening one wiki
     closes any other.
   - The agent service posts progress events to `POST /api/ai/notify` at
     `EXPRESS_URL`. The server broadcasts them to every WebSocket client.
3. **Agent service ↔ agent CLI**
   - For each job, the service writes the sandbox config into the wiki and runs
     the CLI as a subprocess, with the wiki folder as the working directory and
     the prompt on stdin. See [Agent backends](#agent-backends-agentsservicesagent_backends).
4. **Electron main process ↔ agent service**
   - Before it opens the window, the main process calls the agent service's
     `GET /health` directly. See [Readiness](#readiness).

The browser never calls the agent service. The agent service has no CORS, so a
web page can't read its responses.

### Wiki folders

A wiki is a folder registered in `vaults.json` as `{id, name, path, color,
createdAt}`. The server, the agent service and Electron find its **content
root** the same way (`findContentRoot()` in TypeScript, `find_content_root()` in
Python): the folder itself if it has `raw/` or `wiki/`, otherwise the first
non-hidden child folder that has one. A wiki with a content root is in **wiki
mode**. Any other folder opens in **folder mode**, as plain markdown pages with
no AI features.

The template (`wiki-template/.prompts/second-prompt.md`) defines this layout:

```
<content root>/
├── wiki.md                            # The operating manual: ADD, ASK, TIDY UP, page format
├── CLAUDE.md                          # llm-rules.md, for Claude Code
├── .github/copilot-instructions.md    # llm-rules.md, for Copilot
├── .cursor/rules/wiki-assistant.mdc   # llm-rules.md, for Cursor
├── .kiro/steering/wiki.md             # llm-rules.md, for Kiro
├── raw/
│   ├── inbox/                         # Landing zone, watched while the wiki is open
│   └── <folder>/                      # Filed sources, with any text copies beside them
└── wiki/
    ├── index.md
    ├── log.md
    ├── summaries/  people/  projects/  concepts/
    └── .changelog/                    # Page history, written by the app
```

The app adds these files to a wiki:

- `.kiro/agents/wiki-explorer-{read,write,create}.json`, rewritten at the start
  of every AI job, and `.kiro/steering/wiki.md` if it's missing.
- Text copies (`<name>.<ext>.md`) beside PDFs, Office files and emails in
  `raw/`.
- `wiki/.changelog/` with the page history.

Page frontmatter, as the template defines it: `title`, `type` (free-form:
person, project, concept, tool, summary, ...), `sources` (a list of `raw/`
paths), `created` and `updated`. The server's page list reports `sources` as a
count and accepts the number older pages carry. `WikiPage.tsx` shows the list.
`GraphView.tsx` builds its type filter from the types the wiki uses.

`wiki/log.md` entries start with `## [YYYY-MM-DD] operation | Title`, where the
operation is add, ask, tidy, edit or init. `LogView.tsx` also knows the older
names ingest, query and lint.

### Express server routes

All routes are in `server/index.ts`. Routes under `/api/wikis/:id/` return 404
if the wiki isn't registered.

| Route | Purpose |
|-------|---------|
| `GET /api/detect-ides`, `POST /api/open-in-ide` | Find installed IDEs; open a folder in one |
| `GET /api/pick-folder` | Native folder picker (osascript, PowerShell, zenity or kdialog) |
| `GET /api/wikis`, `POST /api/wikis`, `DELETE /api/wikis/:id` | List wikis with mode and stats; add an existing folder, or create one from `wiki-template/` (`create: true`); remove a wiki from the list |
| `GET /api/wikis/:id/wiki` | Page list with frontmatter fields, links and word counts |
| `GET /api/wikis/:id/wiki/*` | One page: `{id, frontmatter, content, links, backlinks}` |
| `PUT /api/wikis/:id/pages/*` | Manual edit. Body `{content, reason?}` |
| `GET /api/wikis/:id/pages/*/history` | `{revisions: [{id, timestamp, type, action, reason, instruction, revision, hunks, restorable}]}`, newest first |
| `POST /api/wikis/:id/pages/*/revert` | Body `{revision_id}`. Restores that change's `after_content`. 409 for older entries without it |
| `GET /api/wikis/:id/deleted-pages` | `{pages: [{page, slug, deleted_at, entry_id, instruction}]}`: missing pages whose latest change is a delete that kept their text |
| `POST /api/wikis/:id/pages/*/restore` | Recreates a deleted page from that delete's `before_content`. 409 if the file exists, 404 if there is no such delete |
| `GET /api/wikis/:id/graph` | Nodes and resolved links |
| `GET /api/wikis/:id/search?q=` | Keyword search over titles and page text (not AI) |
| `GET /api/wikis/:id/raw` | `{files, inboxExists}`: every file under `raw/`, without text copies or hidden files |
| `POST /api/wikis/:id/raw/upload` | Upload files into `raw/inbox/` |
| `POST /api/wikis/:id/raw/text` | Save pasted text as a `.md` file in `raw/inbox/` |
| `GET /api/wikis/:id/log` | `wiki/log.md` split into `{header, body}` entries |
| `POST /api/ai/notify` | Called by the agent service; broadcasts `{event, data}` over the WebSocket |
| `GET /api/ai/status` | The agent service's `/health`, or 503 if it isn't running |
| `POST /api/ai/ingest` | Body `{wiki_id, file_name}`: queue a file that is already in that wiki's `raw/inbox/` |
| `GET /api/ai/queue` | Pending and running ADD jobs |
| `POST /api/ai/ask` | ASK |
| `POST /api/ai/wiki/propose-structure`, `POST /api/ai/wiki/setup` | Create a wiki |
| `POST /api/ai/edit/preview`, `POST /api/ai/edit/apply`, `GET /api/ai/edit/history` | Bulk AI edit |
| WebSocket `/ws` | `file:*` and `ai:*` events |

In production (`NODE_ENV=production`) the server also serves the built
frontend from `WIKI_FRONTEND_DIR`. Otherwise it redirects other paths to the
Vite dev server on port 5173.

### Agent service routes

All routes are in `agents/main.py`. The routes marked "gated" return 503 with
the reason until the agent CLI is installed and signed in.

| Route | Purpose |
|-------|---------|
| `GET /health` | Readiness and the number of watchers and wikis |
| `GET /wikis` | Registered wikis, which one is open, and whether it has an inbox watcher |
| `POST /wikis/{id}/register`, `DELETE /wikis/{id}` | Register or unregister a wiki |
| `POST /wikis/{id}/open`, `POST /wikis/{id}/close` | Body `{session}`: start or stop AI work on a wiki (one open at a time) |
| `POST /ingest` (gated) | Body `{wiki_id, file_path}`: queue a file for ADD. 409 if the wiki isn't open |
| `GET /ingest/queue`, `GET /ingest/history` | Pending and running jobs; the last 200 finished jobs (in memory) |
| `POST /ask` (gated) | ASK |
| `POST /wiki/propose-structure` (gated), `POST /wiki/setup` (gated) | Create a wiki |
| `POST /edit/preview` (gated), `POST /edit/apply`, `GET /edit/history` | Bulk AI edit and the history entries |

Errors: `AgentAuthError` becomes 401 and `AgentRunError` becomes 503, each with
a `detail` message.

---

## Directory Structure

```
wiki-explorer/
├── agents/                        # Python agent service
│   ├── main.py                    # FastAPI app: routes, readiness gate, error mapping
│   ├── config.py                  # Settings from env vars (see below)
│   ├── requirements.txt
│   ├── pytest.ini
│   ├── agents/
│   │   ├── ingestion.py           # ADD: inbox watchers, queue, filing, the ADD run
│   │   ├── ask.py                 # ASK
│   │   ├── create_wiki.py         # Create a wiki: propose, build, install rule files
│   │   └── bulk_edit.py           # Bulk AI edit: preview on a scratch copy, apply
│   ├── models/
│   │   └── schemas.py             # Pydantic request and response models
│   ├── services/
│   │   ├── agent_backends/
│   │   │   ├── base.py            # AgentBackend protocol, modes, sandbox contract, errors
│   │   │   ├── registry.py        # BACKENDS and get_backend()
│   │   │   └── kiro.py            # Kiro CLI adapter
│   │   ├── text_copies.py         # <name>.<ext>.md text copies
│   │   ├── markitdown_service.py  # Document conversion (MarkItDown, plus email and MHTML parsers)
│   │   ├── page_history.py        # Snapshot wiki/, diff, record history entries
│   │   ├── changelog_service.py   # Read and write wiki/.changelog/
│   │   └── readiness.py           # ReadinessGate: can AI jobs run yet?
│   ├── tests/                     # pytest unit tests (FakeBackend in fakes.py)
│   └── evals/                     # Live checks against the real agent CLI (--live)
│       └── test_data/add/         # ADD fixtures: seed wiki, two sources, expected results
│
├── build/                         # Electron build resources
│   ├── entitlements.mac.plist
│   ├── icon.png
│   └── splash.html                # Startup splash window
│
├── data/
│   └── vaults.json                # Wiki registry when run from source (gitignored)
│
├── docs/
│
├── electron/
│   ├── main.ts                    # Main process: splash, readiness, child processes, menu, IPC
│   ├── kiroCliInstaller.ts        # Download, verify and install Kiro CLI (Install Kiro CLI button)
│   ├── ports.ts                   # Free ports for the server and the agent service
│   └── preload.ts                 # contextBridge: window.electronAPI
│
├── public/fonts/
│
├── scripts/
│   ├── build-app.sh, .ps1         # Build the desktop app
│   ├── build-agent.sh, .ps1       # Bundle the agent service with PyInstaller
│   ├── start-ai.sh, .ps1          # Run from source with AI
│   └── start.sh, .ps1             # Run from source without AI
├── run                            # Runs scripts/start-ai.sh
│
├── server/
│   ├── index.ts                   # Express server and WebSocket
│   └── index.test.ts              # Server tests (supertest)
│
├── src/                           # React frontend
│   ├── main.tsx                   # Entry: waits for the server, then renders
│   ├── App.tsx                    # Routes, wrapped in ReadinessGate
│   ├── ThemeContext.tsx           # Catppuccin and brand themes
│   ├── components/
│   │   ├── ReadinessGate.tsx      # Keeps the UI closed until the agent CLI is ready
│   │   ├── VaultSelector.tsx      # Home page: wiki list, add or create a wiki
│   │   ├── CreateWikiWizard.tsx   # Create a wiki with the agent
│   │   ├── IDELaunchModal.tsx     # Open a wiki in an IDE
│   │   ├── Layout.tsx             # Wiki layout, resizable sidebar, AI Edit button
│   │   ├── Sidebar.tsx            # Page tree, search, uploads, pasted text, inbox list
│   │   ├── WikiPage.tsx           # Page view
│   │   ├── PageEditor.tsx         # Manual editing
│   │   ├── PageHistory.tsx        # Page history and restore
│   │   ├── AskView.tsx            # Ask
│   │   ├── AIEditPanel.tsx        # Bulk AI edit: preview, reply to the AI, select, apply
│   │   ├── DeletedPagesView.tsx   # Pages AI Edit deleted, with Restore
│   │   ├── IngestStatus.tsx       # AI status and ADD progress in the sidebar
│   │   ├── AIToast.tsx            # ADD notifications
│   │   ├── GraphView.tsx          # D3 link graph
│   │   └── LogView.tsx            # Activity log (wiki/log.md)
│   ├── hooks/useWiki.ts           # Data fetching and the WebSocket hook
│   ├── types/index.ts
│   └── utils/
│       ├── api.ts                 # API and WebSocket URLs (Electron or browser)
│       └── dragDrop.ts            # Drag-and-drop, including drags from Outlook
│
├── wiki-template/                 # Prompts, rule text and IDE skills for new wikis
│   ├── .prompts/                  # initial-prompt.md, second-prompt.md, llm-rules.md
│   └── .claude/, .cursor/, .github/skills/create-wiki/SKILL.md
│
├── package.json, electron-builder.yml, vite.config.ts, vitest.config.ts,
│   tsconfig.json, tsconfig.server.json, tsconfig.electron.json,
│   tailwind.config.js, postcss.config.js
│
└── Build output (gitignored): dist/, dist-server/, dist-agent/, app/, coverage/, .ai-logs/
```

---

## Tech Stack

> See `package.json` and `agents/requirements.txt` for current versions.

### Frontend

| Technology | Purpose |
|------------|---------|
| React | UI framework |
| TypeScript | Type safety |
| Vite | Build tool and dev server |
| React Router | Client-side routing |
| Tailwind CSS | Utility-first styling |
| D3.js | Graph visualization |
| react-markdown, remark-gfm, rehype-highlight, rehype-raw | Markdown rendering |
| react-dropzone | Click-to-browse uploads |
| lucide-react | Icons |

### Backend (Express)

| Technology | Purpose |
|------------|---------|
| Express | HTTP server |
| ws | WebSocket |
| chokidar | File system watching |
| gray-matter | YAML frontmatter parsing |
| multer | File uploads |
| cors | CORS for the app's own origins |

### Desktop (Electron)

| Technology | Purpose |
|------------|---------|
| Electron | Desktop app shell |
| electron-builder | Packaging (DMG and ZIP, NSIS, AppImage and deb) |
| esbuild | Bundles the server and the preload script. It comes in as a dependency of other dev tools and isn't listed in `package.json`. |

### Agent service (Python 3.10+)

| Technology | Purpose |
|------------|---------|
| FastAPI, uvicorn | REST service |
| pydantic, pydantic-settings | Request models and settings |
| MarkItDown (`pdf`, `docx`, `pptx`, `xlsx`, `outlook` extras) | Text copies of PDFs, Office files and emails |
| watchfiles | Inbox and `vaults.json` watching |
| httpx | Progress events to the Express server |
| PyYAML | Reading `revision:` from page frontmatter |
| python-dotenv | `.env` support for settings |
| PyInstaller | Bundles the service for the desktop app (build only) |

### Agent CLI

| Agent CLI | Backend id | Notes |
|-----------|------------|-------|
| Kiro CLI (`kiro-cli`) | `kiro` | The default. Uses the user's own account and its provider's model. |

There are no local models and nothing to download.

---

## Data Flow

### 1. Page Loading and Rendering

```
┌──────────┐     GET /api/wikis/:id/wiki/:pageId     ┌──────────┐
│  React   │ ──────────────────────────────────────► │  Express │
│ WikiPage │                                         │  Server  │
└────┬─────┘                                         └────┬─────┘
     │                                                    │
     │                                                    ▼
     │                                          ┌───────────────────┐
     │                                          │ 1. Sanitize ID    │
     │                                          │ 2. Read .md       │
     │                                          │ 3. Parse YAML     │
     │                                          │ 4. Extract links  │
     │                                          │ 5. Find backlinks │
     │                                          └────────┬──────────┘
     │                                                   │
     │  { frontmatter, content, links, backlinks }       │
     │ ◄─────────────────────────────────────────────────┘
     │
     ▼
┌──────────────────────────────────────────┐
│ 1. processWikiLinks() → convert [[...]]  │
│ 2. ReactMarkdown renders with plugins    │
│ 3. Display frontmatter badges/tags       │
│ 4. Show backlinks section                │
└──────────────────────────────────────────┘
```

### 2. ASK

```
┌────────────────────────────────────────────────────────────────────────────┐
│ AskView (/wiki/:id/ask): POST /api/ai/ask {wiki_id, question}              │
└────────────────────────────────────────────────────────────────────────────┘
                                       │
                                       ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 1. Express server                                                          │
│   • Forwards to the agent service's POST /ask with a 20-minute timeout     │
└────────────────────────────────────────────────────────────────────────────┘
                                       │
                                       ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 2. Agent service (agents/main.py, agents/agents/ask.py)                    │
│   • 503 if the agent CLI isn't ready; 404/400 if the wiki or its content   │
│     root is missing                                                        │
│   • backend.prepare(), then the READ agent in the wiki folder              │
│   • Prompt: "Today's date is <date>. Answer this question from the wiki    │
│     (the ASK operation in wiki.md). Cite the wiki pages you used as        │
│     [[wikilinks]]." followed by the question as typed                      │
│   • cited_pages(): the [[links]] in the answer that exist under wiki/, in  │
│     order of first mention, with their frontmatter titles                  │
└────────────────────────────────────────────────────────────────────────────┘
                                       │
                                       ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 3. Response and rendering                                                  │
│   • {answer, pages: [{page, title}], seconds, usage}                       │
│   • AskView renders the answer as markdown without raw HTML and points     │
│     [[links]] at the cited pages                                           │
└────────────────────────────────────────────────────────────────────────────┘
```

### 3. Inbox Ingestion Pipeline (ADD)

ADD is two steps for the agent, so it never needs a shell or write access to
`raw/`: the READ agent decides where the file goes, the app moves it, then the
WRITE agent adds it to the wiki.

```
┌────────────────────────────────────────────────────────────────────────────┐
│ A FILE LANDS IN raw/inbox/                                                 │
│   • Uploaded, dropped or pasted in the sidebar (POST                       │
│     /api/wikis/:id/raw/upload or /raw/text), or copied into the folder     │
│     outside the app                                                        │
│   • The inbox list's Ingest button queues a file that is already there     │
│     (POST /api/ai/ingest {wiki_id, file_name})                             │
└────────────────────────────────────────────────────────────────────────────┘
                                       │
                                       ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 1. Watch and queue (IngestionAgent, agents/agents/ingestion.py)            │
│   • Only for the open wiki. Opening it starts a watchfiles watcher and a   │
│     catch-up scan for files already in the inbox (dropped on its card, or  │
│     while the app was closed). Leaving it stops the watcher and drops its  │
│     queued jobs; a running job finishes                                    │
│   • The watcher and the catch-up scan queue only SUPPORTED_EXTENSIONS: no  │
│     images, hidden files or text copies                                    │
│   • One queue for all wikis, one file at a time                            │
│   • The job stays pending until ReadinessGate says the agent CLI is ready  │
│   • Event: ai:ingest:start {wikiId, file}                                  │
└────────────────────────────────────────────────────────────────────────────┘
                                       │
                                       ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 2. Text copy (services/text_copies.py)                                     │
│   • PDF, Word, PowerPoint, Excel, ODT, EPUB, RTF and email (EML, MSG, MHT, │
│     MHTML) files are converted with MarkItDown                             │
│   • The text is saved beside the original as <name>.<ext>.md               │
│   • Text formats (.md, .txt, .csv, .html, ...) get no copy                 │
└────────────────────────────────────────────────────────────────────────────┘
                                       │
                                       ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 3. Filing (READ agent, AGENT_FILE_TIMEOUT)                                 │
│   • backend.prepare() writes the sandbox config into the wiki              │
│   • Prompt: the inbox path, the copy's path, the list of raw/ folders, and │
│     "follow wiki.md's rules for raw/"                                      │
│   • Reply: MOVE raw/inbox/<file> -> raw/<folder>/<new name>                │
│   • validate_move(): the right source file, an existing raw/ folder other  │
│     than inbox/, the same extension, and no file already at the target. A  │
│     bad reply is retried once with the reason                              │
│   • If filing fails, the copy is deleted and the file stays in the inbox   │
└────────────────────────────────────────────────────────────────────────────┘
                                       │
                                       ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 4. Move (done by the app, never the agent)                                 │
│   • move_no_overwrite(): hard link to the target, then unlink, so an       │
│     existing file is never replaced                                        │
│   • The text copy moves with the original                                  │
└────────────────────────────────────────────────────────────────────────────┘
                                       │
                                       ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 5. ADD (WRITE agent, AGENT_TIMEOUT)                                        │
│   • Snapshot every page under wiki/                                        │
│   • Prompt: "... Wiki Explorer has already renamed and filed it as         │
│     raw/<...>, so don't change anything in raw/. Please ADD it."           │
│   • The agent follows wiki.md: summary page, people, project and concept   │
│     pages, index.md and log.md                                             │
└────────────────────────────────────────────────────────────────────────────┘
                                       │
                                       ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 6. History and events                                                      │
│   • Snapshot again, diff, and record one agent_add history entry. This     │
│     also runs when the agent fails partway                                 │
│   • ai:ingest:done {wikiId, file, filedAs, pages, wikiPage}                │
│   • ai:wiki:created {wikiId, page, title, pages}: the summaries/ page, or  │
│     else the first changed page                                            │
│   • Any failure: ai:ingest:error {wikiId, file, error}                     │
└────────────────────────────────────────────────────────────────────────────┘
```

If the ADD run fails after the move, the source stays filed in `raw/<folder>/`,
and the pages the agent already changed are in the history.

On the eval fixtures (`agents/evals/test_data/add/`), the plan
`docs/superpowers/plans/2026-10-29-agent-cli-backend.md` recorded 77 to 119
seconds and about 1 to 1.6 Kiro credits per document for the ADD run. The job's
`usage` counts only the ADD run, not the filing call.

### 4. Create a Wiki

The wizard runs the same template prompts as the `/create-wiki` IDE skill, so
both produce the same wiki.

```
┌────────────────────────────────────────────────────────────────────────────┐
│ CreateWikiWizard: parent folder, wiki name, topics, source types           │
└────────────────────────────────────────────────────────────────────────────┘
                                       │
                                       ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 1. Propose: POST /api/ai/wiki/propose-structure                            │
│   • Body {wiki_name, topics, source_types}                                 │
│   • Fills in the three placeholders of                                     │
│     wiki-template/.prompts/initial-prompt.md                               │
│   • Runs the READ agent in an empty scratch folder. Reply: one SUMMARY:    │
│     line and FOLDER: <name> | <description> lines. Retried once if there   │
│     are no FOLDER lines                                                    │
│   • Response {wiki_name, summary, folders: [{name, description}]}          │
└────────────────────────────────────────────────────────────────────────────┘
                                       │
                                       ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 2. Review: the user edits and approves the raw/ folders                    │
└────────────────────────────────────────────────────────────────────────────┘
                                       │
                                       ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 3. Build: POST /api/ai/wiki/setup                                          │
│   • Body {wiki_name, wiki_path (the parent folder), topics, source_types,  │
│     folders, color, summary}                                               │
│   • The app creates <parent>/<slug>/ (409 if it exists and isn't empty),   │
│     raw/inbox/, one raw/<folder>/ per approved folder, and wiki/           │
│   • The CREATE agent runs second-prompt.md, with the filled initial        │
│     prompt, the summary and the folders as context. wiki.md, wiki/index.md │
│     and wiki/log.md must exist afterwards                                  │
│   • The app copies llm-rules.md into CLAUDE.md,                            │
│     .github/copilot-instructions.md, .cursor/rules/wiki-assistant.mdc and  │
│     .kiro/steering/wiki.md                                                 │
│   • On failure, the app removes the folder only if this call created it    │
└────────────────────────────────────────────────────────────────────────────┘
                                       │
                                       ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 4. Register                                                                │
│   • Appends the wiki to vaults.json and registers it; opening it starts    │
│     the inbox watcher                                                      │
│   • Response {ok, wiki_id, wiki_path, files_created}; the wizard opens the │
│     new wiki                                                               │
└────────────────────────────────────────────────────────────────────────────┘
```

The home page's "Add existing folder" dialog has a second way to start a wiki:
`POST /api/wikis` with `create: true` makes `<parent>/<slug>/`, copies
`wiki-template/` into it, and the user then runs `/create-wiki` in an IDE.

### 5. Bulk AI Edit

```
┌────────────────────────────────────────────────────────────────────────────┐
│ AIEditPanel: POST /api/ai/edit/preview {wiki_id, instruction, history?}    │
│   history: earlier [{instruction, reply}] when the user answers a preview  │
│   that changed nothing ("Make these changes" or a typed reply)             │
└────────────────────────────────────────────────────────────────────────────┘
                                       │
                                       ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 1. Preview (BulkEditAgent.preview, agents/agents/bulk_edit.py)             │
│   • Snapshot the real wiki/                                                │
│   • Make a scratch copy in a temp folder: wiki.md, .kiro/steering/ and     │
│     wiki/ (without .changelog/) are copied; raw/ is hard-linked where      │
│     possible                                                               │
│   • backend.prepare() and the WRITE agent in the scratch copy. The prompt  │
│     is the date, how to ask for a page to be deleted                       │
│     (DELETE wiki/<path>.md), any earlier exchanges, then the instruction   │
│   • Snapshot the scratch wiki/, keep the changed pages in memory (the last │
│     20 previews), delete the scratch copy                                  │
│   • parse_deletions(): DELETE lines naming an existing page (not hidden,   │
│     not index.md or log.md) become deletions; the rest are noted in the    │
│     message                                                                │
└────────────────────────────────────────────────────────────────────────────┘
                                       │
                                       ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 2. Preview response                                                        │
│   • {edit_id, instruction, changes: [{page, revision, hunks,               │
│     original_content, edited_content}], deletions: [{page, content}],      │
│     affected_pages, preview_diff, message}                                 │
│   • message is the agent's reply without DELETE lines, for example why it  │
│     changed nothing                                                        │
└────────────────────────────────────────────────────────────────────────────┘
                                       │
                                       ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 3. Apply: POST /api/ai/edit/apply {wiki_id, edit_id, selected_pages}       │
│   • Writes each selected page and deletes each selected deletion, unless   │
│     the real page changed since the preview (returned in skipped_pages)    │
│   • Records one ai_bulk history entry; a deletion is a "delete" change     │
│     that keeps the page's text in before_content                           │
│   • Response {edit_id, applied_pages, revision_count, changelog_recorded,  │
│     skipped_pages, deleted_pages}                                          │
│   • Needs no AI, so it isn't gated on readiness                            │
└────────────────────────────────────────────────────────────────────────────┘
```

Previews live in the agent service's memory. After a restart, apply returns 404
and the user has to preview again.

Deleted pages are restored by the Node server. `GET /api/wikis/:id/deleted-pages`
lists pages that are missing and whose latest history change is a delete with
the page's text; the sidebar shows **Deleted pages** when there are any
(`DeletedPagesView.tsx`), and `WikiPage.tsx` offers **Restore page** on a
deleted page's URL. `POST /api/wikis/:id/pages/*/restore` writes the text back
(never over an existing file) and records a `revert` entry with action `create`.

### 6. Manual Edits and Page History

`PageEditor.tsx` sends the page body (without frontmatter) to
`PUT /api/wikis/:id/pages/*` as `{content, reason?}`. The server keeps the
frontmatter text as it is, apart from setting `updated:` to today's date. It
edits the frontmatter as text, so gray-matter never reformats the YAML. Manual
edits don't write `revision:` or `modified:`.

Both the server (manual edits and restores) and the agent service (`agent_add`
and `ai_bulk`) write history to `wiki/.changelog/YYYY-MM-DD.json`. Each file is
a JSON array of entries, named by the UTC date:

```json
{
  "id": "agent_add_1a2b3c4d",
  "timestamp": "2026-10-30T14:02:11.512345+00:00",
  "type": "agent_add",
  "instruction": "ADD raw/emails/2026-10-20-offsite.eml",
  "changes": [
    {
      "page": "people/dana-kim.md",
      "action": "update",
      "revision": 3,
      "hunks": [{ "line_start": 12, "line_end": 12, "before": "- Role: Engineering Manager", "after": "- Role: Director of Engineering" }],
      "before_content": "<the whole file before>",
      "after_content": "<the whole file after>"
    }
  ],
  "affected_pages": ["people/dana-kim.md"],
  "user": "kiro"
}
```

- `type` is `manual`, `revert`, `agent_add` or `ai_bulk`. Agent entries carry
  `instruction` (the bulk edit instruction, or `ADD <filed path>`), and `user`
  is the backend id. Manual edits (`edit_...` ids) and restores (`revert_...`)
  carry `reason`, and `user` is `user`.
- `action` is `create`, `update` or `delete`.
- `revision` is one more than the highest revision recorded for the page, or
  than a `revision:` in its frontmatter from older versions of the app.
- `hunks` are changed line ranges, numbered from 1 in the old text. The agent
  service computes them with difflib, and the server with an LCS diff.
- `before_content` and `after_content` are the full file text. A restore
  (`POST .../revert {revision_id}`) writes that change's `after_content` back,
  with today's `updated:` date, and records a `revert` entry. Older entries
  without `after_content` can't be restored, and the server answers 409. A
  page AI Edit deleted (`delete`, `after_content` null) is brought back from
  its `before_content` by `POST .../restore`.

The agent service's `ChangelogService` also keeps `wiki/.changelog/index.json`
with edit counts and recent entries. The server skips that file when it reads
the history.

---

## AI Agents Deep Dive

### Agent backends (`agents/services/agent_backends/`)

The app talks to an agent CLI only through the `AgentBackend` protocol in
`base.py`:

```python
class AgentBackend(Protocol):
    id: str              # e.g. "kiro", the AGENT_BACKEND value
    display_name: str    # e.g. "Kiro CLI", shown in dialogs and errors

    async def status(self) -> BackendStatus: ...
        # installed, signed_in, detail, sign_in_hint, version,
        # install_url, sign_in_command; .ready = installed and signed_in
    def prepare(self, wiki_root: Path, rules_text: str) -> None: ...
        # Write the backend's rule file (if missing) and sandbox config. Idempotent.
    async def run(self, wiki_root: Path, prompt: str, mode: AgentMode, timeout: float) -> AgentResult: ...
        # One headless run, working folder = wiki_root.
        # AgentResult: text, seconds, tool_calls, usage, session_id
```

`main.py` calls `get_backend(settings.agent_backend)` from `registry.py` once at
startup. An unknown id raises `ValueError`, so the service doesn't start.

**Sandbox contract.** Each backend must enforce these limits with its CLI's own
permission system, not by asking the model to behave:

| Mode | Used for | Can read | Can write |
|------|----------|----------|-----------|
| `READ` | ADD filing step, ASK, create-wiki proposal | Files inside the wiki folder | Nothing |
| `WRITE` | ADD, bulk edit preview | Files inside the wiki folder | Files under `wiki/` |
| `CREATE` | Create-wiki build | Files inside the wiki folder | `wiki.md` and files under `wiki/` |

In every mode: no shell, no web tools, no MCP servers, and no writes to `raw/`,
`.kiro/`, `.git/` or `wiki/.changelog/`. Moving files is the app's job.

**Errors.** A backend raises `AgentAuthError` when the CLI is missing or signed
out (retrying won't help) and `AgentRunError` when a run fails, times out or
returns nothing usable.

### Kiro CLI adapter (`kiro.py`)

- **Finding the CLI.** `KIRO_CLI_PATH` if set, then `PATH`, then
  `~/.local/bin`, `~/.toolbox/bin`, `/opt/homebrew/bin` and `/usr/local/bin`,
  and on Windows `Kiro-Cli\kiro-cli.exe` (or `Kiro-Cli\bin\kiro-cli.exe`) under
  `%ProgramFiles%` and `%LOCALAPPDATA%\Programs`. Apps started from Finder or
  the Dock get a minimal `PATH`, and a service that was already running when
  the CLI was installed keeps its old `PATH`, so the fixed locations matter.
  The Windows folders are from `install.ps1` and are not verified on Windows.
- **Status.** `kiro-cli whoami --format json` (30-second timeout). Signed in
  means exit code 0 and `"accountType"` in the output. When signed out,
  `sign_in_hint` is `kiro-cli login` and `sign_in_command` is
  `[<path to kiro-cli>, "login"]`. `install_url` is `https://kiro.dev/cli`.
- **Prepare.** Writes `.kiro/steering/wiki.md` (front matter
  `inclusion: always`, then `llm-rules.md`) only if it's missing. Writes one
  custom agent per mode to `.kiro/agents/wiki-explorer-{read,write,create}.json`.
  Each job calls `prepare()` before its first run.
- **Run.** `kiro-cli chat --no-interactive --agent wiki-explorer-<mode>
  --output-format stream-json`, with the prompt on stdin and the wiki as the
  working folder. The adapter parses the JSON event stream, sums
  `meteringUsage` into `usage.credits`, and then deletes the saved chat session
  (`kiro-cli chat --delete-session <id>`), because headless runs are saved with
  their prompt. Error messages that look like sign-in problems become
  `AgentAuthError`; everything else becomes `AgentRunError`.

The write-mode agent for a wiki at `/tmp/team-wiki` (macOS resolves `/tmp` to
`/private/tmp`):

```json
{
  "name": "wiki-explorer-write",
  "description": "Wiki Explorer write agent. Managed by Wiki Explorer; do not edit.",
  "prompt": "You maintain the personal wiki in the current folder. Follow wiki.md and the project rules exactly. Work only on files inside this folder. Never use the web, and never upload or send wiki content anywhere.",
  "tools": ["read", "glob", "grep", "write"],
  "allowedTools": [],
  "toolsSettings": {
    "read": { "allowedPaths": ["**", "/tmp/team-wiki/**", "/private/tmp/team-wiki/**"] },
    "glob": { "allowedPaths": ["**", "/tmp/team-wiki/**", "/private/tmp/team-wiki/**"] },
    "grep": { "allowedPaths": ["**", "/tmp/team-wiki/**", "/private/tmp/team-wiki/**"] },
    "write": {
      "allowedPaths": ["wiki/**", "/tmp/team-wiki/wiki/**", "/private/tmp/team-wiki/wiki/**"],
      "deniedPaths": ["raw/**", ".kiro/**", ".git/**", "wiki/.changelog/**",
                      "/tmp/team-wiki/raw/**", "...the same four for each absolute root..."]
    }
  },
  "mcpServers": {},
  "includeMcpJson": false,
  "resources": ["file://.kiro/steering/**/*.md", "file://wiki.md"]
}
```

The read agent has only `read`, `glob` and `grep`. The create agent also allows
`wiki.md`. Paths are listed relative first, then as given and with symlinks
resolved, because Kiro matches paths literally.

Why this is enough, as verified with Kiro CLI 2.35 (see the comments in
`kiro.py` and the live evals): in `--no-interactive` mode, a tool call that
would need approval is denied rather than prompted, so anything outside the
allowed paths fails closed. `allowedTools` stays empty on purpose, because a
tool listed there is approved for every path.

On Amazon-managed laptops, AIM agent sandboxing rewrites Kiro agent configs at
launch and adds a `creds-agent` MCP server. Our agents have no shell, AWS or web
tool that could use it. `evals/eval_agent_sandbox_injection.py` reports this as
an expected failure. See `agents/evals/README.md`.

### Adding another agent CLI backend

1. Add `agents/services/agent_backends/<name>.py` with a class that has `id`,
   `display_name`, `status()`, `prepare()` and `run()` as `AgentBackend` in
   `base.py` describes. Enforce the sandbox contract with the CLI's own
   permissions. Raise `AgentAuthError` or `AgentRunError` on failure. Fill
   `install_url` and `sign_in_command` in `BackendStatus`, because the Electron
   dialogs and `ReadinessGate.tsx` use them.
2. Register the class in `BACKENDS` in `registry.py`.
3. Select it with `AGENT_BACKEND=<id>`.
4. Add adapter tests like `tests/test_agent_backend_kiro.py`. Run the live
   sandbox evals, which run once per entry in `BACKENDS`, and grade ADD on the
   fixtures in `evals/test_data/add/`. The comments in `registry.py` and
   `base.py` ask for both before a backend is offered to users.

A few places outside the adapter assume Kiro. The bulk edit scratch copy copies
only `.kiro/steering/` of the rule files. Create-wiki installs only the four
rule files in `RULE_FILES`. `build-app.sh` and `start-ai.sh` check only for
`kiro-cli`.

### IngestionAgent (`agents/agents/ingestion.py`)

**Key components:**

| Component | Purpose |
|-----------|---------|
| `_wiki_configs` | wiki_id → WikiConfig |
| `_watchers` | wiki_id → inbox watcher task (only the open wiki has one) |
| `_open_wiki`, `_open_session` | The wiki the user has open, and the view (session) that opened it |
| `_queue` | One `asyncio.Queue` for all wikis |
| `_active` | Pending and processing jobs (`GET /ingest/queue`) |
| `_queue_history` | The last 200 finished jobs (`GET /ingest/history`) |
| `gate` | The `ReadinessGate` the queue waits on |

**Lifecycle.** `start()` loads `vaults.json`, registers every wiki, starts the
queue processor and starts a watcher on `vaults.json`. Registering does no AI
work. `open_wiki(id, session)` closes any other open wiki, then, for a wiki in
wiki mode, creates `raw/inbox/` if it's missing, starts a `watchfiles` watcher
on it, and runs a catch-up scan. `close_wiki(id, session)` does nothing unless
that session opened the wiki; otherwise it stops the watcher and drops the
wiki's pending jobs. The queue processor also skips any job whose wiki isn't
open, so a job dequeued after its wiki closed doesn't run.

**Supported files.** `SUPPORTED_EXTENSIONS`: `.md`, `.txt`, `.pdf`, `.docx`,
`.doc`, `.pptx`, `.ppt`, `.xlsx`, `.xls`, `.csv`, `.json`, `.html`, `.htm`,
`.xml`, `.rst`, `.rtf`, `.odt`, `.epub`, `.eml`, `.msg`, `.mht`, `.mhtml`. The
server also accepts image uploads, but the watcher and the catch-up scan skip
them, and `POST /ingest` (the Ingest button) refuses them with 400.

**Duplicates.** A file the watcher reports several times while it's being
written is queued once, as long as the first entry is still pending.

### AskAgent (`agents/agents/ask.py`)

Runs the READ agent with the question as typed, plus a line asking for the ASK
operation in `wiki.md` and `[[wikilink]]` citations. It returns the answer and
the cited pages that exist under `wiki/`. ASK never writes, so it records no
history. The plan recorded one live ASK at 18 seconds and 0.28 credits.

### CreateWikiAgent (`agents/agents/create_wiki.py`)

All prompts come from `wiki-template/.prompts/` (found through
`WIKI_TEMPLATE_DIR`), never from text in the module, so the app and the IDE
skill stay the same. `fill_initial_prompt()` fills the `**Wiki Name:**`,
`**3-5 topics I care about:**` and `**What I'd drop into it:**` placeholders. If
the template changes shape, it appends the answers instead. Folder names are
slugified, and `inbox` is always added by the app. `RULE_FILES` gives Cursor's
copy `alwaysApply: true` front matter and Kiro's copy `inclusion: always`.

### BulkEditAgent (`agents/agents/bulk_edit.py`)

The agent edits files directly, so the preview runs on a scratch copy and the
app compares it with the real wiki. The preview response gives each page's
`original_content` and `edited_content`, `hunks`, and a unified diff in
`preview_diff`. `revision` is 0 in the preview; the real number is assigned on
apply.

### Services

#### Text copies (`agents/services/text_copies.py`)

`NEEDS_TEXT_COPY`: `.pdf`, `.docx`, `.doc`, `.pptx`, `.ppt`, `.xlsx`, `.xls`,
`.odt`, `.epub`, `.rtf`, `.eml`, `.msg`, `.mht`, `.mhtml`. The copy is
`<name>.<ext>.md` in the same folder and starts with an HTML comment that names
the original and says to cite it. `wiki.md` (from `second-prompt.md`) tells the
agent the same thing. The server hides copies from `GET /raw` and from the
source count. The watcher ignores them. A conversion with no text raises an
error, and the file stays in the inbox.

#### MarkItDownService (`agents/services/markitdown_service.py`)

Converts a file to markdown. `.md` and `.txt` are read as they are. `.eml` uses
a built-in parser (subject, from, to, date, then the plain-text body, or the
HTML body as text) and `.mht`/`.mhtml` a built-in web-archive parser. Both fall
back to MarkItDown if they fail. Everything else goes to MarkItDown.

#### Page history (`agents/services/page_history.py`, `changelog_service.py`)

`snapshot()` reads every `.md` file under `wiki/`, skipping hidden folders.
`record_changes()` diffs two snapshots and writes one entry for all changed
pages through `ChangelogService`, in the format above. It records nothing if
nothing changed.

### Readiness

No AI job runs until the agent CLI is installed and signed in.

**Agent service** (`agents/services/readiness.py`). `ReadinessGate` wraps
`backend.status()`. It caches a ready answer for 30 seconds and re-checks a
not-ready answer on every call. A probe that throws counts as not ready. The
`require_ready` dependency puts the gate on `/ingest`, `/ask`,
`/wiki/propose-structure`, `/wiki/setup` and `/edit/preview`. The ADD queue
calls `wait_until_ready()`, which polls every 2 seconds, so files dropped early
stay pending and run once the CLI is ready.

`GET /health` always checks fresh and returns:

| Field | Meaning |
|-------|---------|
| `status` | `ok` or `unavailable` |
| `ready` | Installed and signed in |
| `backend`, `backend_name` | e.g. `kiro`, `Kiro CLI` |
| `installed`, `signed_in` | The two checks |
| `detail` | Status text, or the reason it isn't ready |
| `sign_in_hint` | The sign-in command as a user would type it |
| `install_url` | Where to get the CLI |
| `sign_in_command` | The argv the desktop app runs in a terminal |
| `watchers`, `wikis` | Inbox watchers and registered wikis |

**Desktop app** (`electron/main.ts`). `ensureAIReady()` polls `/health` before
any window opens and shows a dialog over the splash:

- Not installed: "Wiki Explorer needs Kiro CLI" with **Install Kiro CLI** (only
  when `/health` reports `backend: "kiro"`), **Retry**, **Open download page**
  (opens `install_url`) and **Quit**. See
  [Installing Kiro CLI](#installing-kiro-cli).
- Not signed in: "Sign in to Kiro CLI" with **Sign in**, **Retry** and
  **Quit**. On macOS, Sign in writes `agent-sign-in.command` (running
  `sign_in_command`, that is `kiro-cli login`) to the app's user data folder and
  opens it in Terminal. The app then checks `/health` every 2 seconds for up to
  10 minutes. On other platforms it shows the command to run.
- A `/health` without `ready` and `installed` means an older agent service is
  already on port 8000 (only in development, which reuses one). The app
  reports it instead of using it.

#### Installing Kiro CLI

`electron/kiroCliInstaller.ts` does what Kiro's install scripts
(`https://cli.kiro.dev/install`, `install.ps1`) do, but downloads the package
itself so the splash screen can show progress:

1. Read `https://prod.download.cli.kiro.dev/stable/latest/manifest.json` and
   pick the package the scripts pick: `kirocli-universal-darwin.tar.gz` on
   macOS; `kirocli-<x86_64|aarch64>-linux.tar.gz` on Linux, or the `-musl`
   build when glibc is older than 2.34 or absent
   (`process.report.getReport().header.glibcVersionRuntime`); and
   `kiro-cli-x86_64-pc-windows-msvc.msi` on Windows. The entry's `download`
   path must be plain path segments, and it needs a 64-hex `sha256` and a
   `size`.
2. Download `https://prod.download.cli.kiro.dev/stable/<download>` (the
   versioned path, so file and checksum come from the same release) into a
   new temp folder. It stops if the download grows past `size`, and fails
   unless the size and SHA-256 match.
3. Install:
   - macOS and Linux: `tar -xzf`, then run `kirocli/install.sh` with
     `KIRO_CLI_SKIP_SETUP=1`, as `install.sh` does. It installs to
     `~/.local/bin` and adds that folder to `PATH` in the shell's startup file,
     backing the file up. On macOS the app first requires
     `codesign --verify --strict` with
     `anchor apple generic and certificate leaf[subject.OU] = "94KV3E626L"`
     (Kiro's Developer ID, AMZN Mobile LLC) on `kirocli/bin/kiro-cli`.
   - Windows: `msiexec /i <msi> /passive /norestart`. Exit 0 or 3010 is
     success and 1602 means cancelled. Not tested on Windows.
4. Delete the temp folder, then `ensureAIReady()` checks `/health` again,
   which leads to the sign-in step.

Quitting during the download aborts it. A failure shows a dialog with the
reason, and the user can try again.
- Any other failure shows **Retry** or **Quit**. There is deliberately no
  "continue anyway".

**Browser** (`src/components/ReadinessGate.tsx`). `App.tsx` wraps everything in
`ReadinessGate`, which polls `GET /api/ai/status` every 2 seconds and doesn't
mount the app until `ready` is true. It shows the install link, the sign-in
command (`sign_in_hint`) or the agent's `detail`, and clears on its own. If the
agent service can't be reached at all, it offers **Continue without AI
features**. In Electron the gate passes at once, because the main process
already waited.

`IngestStatus.tsx` polls the same status for the sidebar indicator and shows
the reason when the AI is offline.

---

## Configuration Files

### tsconfig.json (Frontend)

```json
{
  "compilerOptions": {
    "target": "ES2020",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "jsx": "react-jsx",
    "strict": true,
    "noEmit": true,              // Vite handles compilation
    "isolatedModules": true
  },
  "include": ["src"],
  "exclude": ["node_modules", "server", "**/*.test.ts", "**/*.test.tsx", "src/test-setup.ts", "src/test-utils.tsx"]
}
```

`npm run build` runs `tsc -b` on this config, then `vite build`.

### tsconfig.server.json (Express)

```json
{
  "compilerOptions": {
    "target": "ES2020",
    "module": "ESNext",
    "moduleResolution": "node",
    "esModuleInterop": true,
    "strict": true,
    "outDir": "dist-server"
  },
  "include": ["server"]
}
```

No build script uses this config. In development `tsx` runs `server/index.ts`
directly, and the packaged server is bundled by esbuild (`npm run build:server`
→ `dist-server/index.cjs`).

### tsconfig.electron.json

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "node",
    "outDir": "./electron",
    "rootDir": "./electron",
    "sourceMap": true
  },
  "include": ["electron/**/*.ts"]
}
```

The preload script is bundled separately by esbuild (`npm run build:preload` →
`electron/preload.cjs`).

### vite.config.ts

```typescript
export default defineConfig({
  plugins: [react()],
  base: './',
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:3001', changeOrigin: true },
      '/ws':  { target: 'ws://localhost:3001', ws: true },
    },
  },
})
```

The frontend calls the server by absolute URL (`src/utils/api.ts`), so in
development the browser talks to port 3001 directly. The server allows the
Vite origin for that.

### electron-builder.yml

Key configuration:
- **appId:** `com.wiki-explorer.app`, **productName:** Wiki Explorer
- **Output:** `app/`
- **files:** `dist/`, compiled `electron/*.js` and `*.cjs`, `dist-server/*.cjs`,
  `build/splash.html`, `data/`, `wiki-template/`, `package.json`
- **asarUnpack:** `dist/`, `dist-server/` and `wiki-template/`, so the server
  child process can read them
- **extraResources:** `wiki-template/` → `Resources/wiki-template`, and
  `dist-agent/` (the PyInstaller bundle) → `Resources/agent`
- **macOS:** DMG and ZIP for the build machine's architecture only. Universal
  builds are off because the bundled Python agent has architecture-specific
  libraries. Hardened runtime, dark mode support, `build/icon.png`.
- **Windows:** NSIS installer, x64. **Linux:** AppImage and deb, x64.
- **publish:** `null` (no update server)

### vitest.config.ts

```typescript
export default defineConfig({
  test: {
    environment: 'happy-dom',           // DOM APIs for React tests
    environmentMatchGlobs: [
      ['server/**', 'node'],            // Node env for server tests
    ],
    setupFiles: ['./src/test-setup.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}', 'server/index.ts'],
      thresholds: { statements: 100, branches: 100, functions: 100, lines: 100 },
    },
  },
})
```

### agents/pytest.ini

`testpaths = evals tests`, test files `test_*.py` and `eval_*.py`,
`asyncio_mode = auto`. Markers: `live_only` (needs `--live`) and
`real_readiness` (use the real readiness gate instead of the test override).

---

## Build Process

### Development

```bash
# Agent service + Express + Vite, opens nothing (visit http://localhost:5173)
./run                    # same as ./scripts/start-ai.sh

# Express + Vite only, opens the browser; no AI
./scripts/start.sh

# Express + Vite only, without the setup steps
npm run dev

# Express + Vite + an Electron window in dev mode
npm run electron:dev
```

`scripts/start-ai.sh` (`start-ai.ps1` on Windows):

1. Installs Node.js if `npm` is missing (Homebrew on macOS; apt, dnf or pacman
   on Linux).
2. Finds Python 3.10 or newer (trying `python3.13` down to `python3`), and
   stops with a hint if there is none.
3. Checks for `kiro-cli` (`KIRO_CLI_PATH`, `PATH`, `~/.toolbox/bin`,
   `~/.local/bin`) and runs `kiro-cli whoami`. It only warns if the CLI is
   missing or signed out; the UI then stays on its readiness screen.
4. Runs `npm install` if `node_modules/` is missing, creates `agents/.venv` if
   needed, and installs `agents/requirements.txt`.
5. Stops earlier copies of the app on ports 8000, 3001 and 5173. It only stops
   processes whose command line matches the app.
6. Starts uvicorn on `127.0.0.1:8000` with `--reload`, then `npm run dev`
   (Express on 3001, Vite on 5173). Logs go to `.ai-logs/agents.log` and
   `.ai-logs/wiki.log`. Ctrl+C stops everything.

`npm run electron:dev` starts the server, Vite and Electron. Electron starts the
agent service from `agents/.venv/bin/python agents/main.py` on port 8000, unless
an agent service already answers `/health` there. Set `WIKI_SKIP_AI_GATE=1` to open the window
without the agent service or the CLI, for UI work. Electron then starts no agent
service at all.

### Production Build (`scripts/build-app.sh`)

**Step-by-step process:**

1. **Prerequisites.** Installs Node.js and Python if they're missing
   (Homebrew on macOS, installing Homebrew first if needed). Picks Python 3.10
   or newer; on macOS it installs `python@3.12` if there is none. Reports
   whether Kiro CLI is installed. The build doesn't need it; the app asks for it
   on first launch.

2. **Install npm dependencies**
   ```bash
   npm install
   ```

3. **Build frontend (Vite)**
   ```bash
   npm run build
   # Output: dist/
   ```

4. **Compile Electron TypeScript**
   ```bash
   npx tsc -p tsconfig.electron.json
   # Output: electron/*.js
   ```

5. **Set up Python environment.** Recreates `agents/.venv` if it's missing or
   older than Python 3.10.
   ```bash
   "$PYTHON" -m venv agents/.venv
   source agents/.venv/bin/activate
   pip install -q -r agents/requirements.txt
   ```

6. **Bundle the agent service** (`scripts/build-agent.sh`)
   ```bash
   npm run build:agent
   # PyInstaller --onedir: dist-agent/wiki-agent plus dist-agent/_internal/
   ```
   The bundle includes `config.py`, `agents/`, `models/` and `services/`, hidden
   imports for uvicorn and watchfiles, and `--collect-all` for `markitdown`,
   `magika` and `onnxruntime`. MarkItDown uses Magika to detect file types, and
   `--collect-all` bundles Magika's data files along with its code.

7. **Build the macOS app**
   ```bash
   npm run electron:build:mac
   ```
   This is `electron:build:full -- --mac`. It runs `build:agent` again, then
   `electron:build`: `npm run build`, the Electron TypeScript, `build:server`
   (esbuild → `dist-server/index.cjs`), `build:preload` (esbuild →
   `electron/preload.cjs`) and electron-builder.

8. **Clean up.** Removes `.icon-icns`, `mac-universal`, `*.blockmap`,
   `builder-debug.yml` and `builder-effective-config.yaml` from `app/`.

There are no model downloads.

**Output artifacts** (for the build machine's architecture):
```
app/
├── Wiki Explorer-1.0.0-arm64.dmg       # macOS installer
└── Wiki Explorer-1.0.0-arm64-mac.zip   # Portable archive
```

On Windows, `scripts/build-app.ps1` runs `npm run electron:build:win` and
produces `Wiki Explorer-Setup-<version>.exe`. macOS is the tested platform. The
Windows app builds, but the agent flow is untested there.

### Electron Startup Sequence

When the Electron app launches (`electron/main.ts`):

1. **Splash and menu.** Shows `build/splash.html` and registers the IPC
   handlers (`get-api-url`, `get-ai-status`, `open-inbox-folder`,
   `reveal-in-finder`).
2. **Pick the server port** (production only): the first free port from 3001
   (`findFreePort()` in `electron/ports.ts`). It's picked first because the
   agent service needs it for `EXPRESS_URL`. A port is free only if it can be
   bound on both `127.0.0.1` and `::1`: the window loads
   `http://localhost:<port>`, which can reach `::1`. If the 100 ports from the
   default are taken, the OS picks one.
3. **Start the agent service.**
   - Production: always its own `Resources/agent/wiki-agent`, on the first
     free port from 8000 (not the server's), with `AGENT_PORT`, `VAULTS_FILE`
     (`<userData>/data/vaults.json`) and `WIKI_TEMPLATE_DIR`
     (`Resources/wiki-template`). Whatever else is on a port is left alone.
   - Development: port 8000, because `npm run dev:server` expects it there. It
     reuses an agent service already answering `/health` there (for example
     from `start-ai.sh`), else starts `agents/.venv/bin/python agents/main.py`.
     If another program holds 8000, it reports that.
   - Both get `EXPRESS_URL=http://127.0.0.1:<port>` and `PYTHONUNBUFFERED=1`.
   - Waits up to 15 seconds for `/health`, and stops waiting if the process
     exits. A retry kills the old process and picks the port again.
4. **Wait for the agent CLI** with `ensureAIReady()`. See
   [Readiness](#readiness).
5. **Start the Express server** (production only; development expects
   `npm run dev`). It runs `app.asar.unpacked/dist-server/index.cjs` on
   Electron's own Node runtime (`ELECTRON_RUN_AS_NODE=1`), because an app
   started from Finder may not find a system Node. Env: `NODE_ENV=production`,
   `PORT`, `WIKI_DATA_DIR=<userData>/data`, `WIKI_TEMPLATE_DIR` and
   `WIKI_FRONTEND_DIR` (both under `app.asar.unpacked`). Waits up to 60 seconds
   for `GET /api/wikis`, and offers Retry or Quit if it fails.
6. **Create the window.** Loads `http://localhost:<port>` (production) or
   `http://localhost:5173` (development), tries the load up to 3 times, and
   closes the splash when the page is ready. External links open in the
   default browser.
7. **Quit.** `before-quit` stops the agent service and the server.

---

## Testing

### Agent service (Python)

```bash
cd agents
.venv/bin/python -m pytest tests -q -p no:cacheprovider
```

The tests need `pytest` and `pytest-asyncio` in the venv. They aren't in
`requirements.txt`. The tests use `FakeBackend` (`tests/fakes.py`) instead of a
real CLI. `tests/conftest.py` turns off the readiness gate for each test unless
it's marked `@pytest.mark.real_readiness`.

| File | Covers |
|------|--------|
| `test_add_job.py` | The ADD job: filing, text copies, retries, failures, `validate_move()`, moves that never overwrite |
| `test_agent_backend_kiro.py` | Kiro adapter: sandbox configs per mode, `prepare()`, stream parsing, runs, errors, status |
| `test_ask_create_edit.py` | ASK, create-wiki and bulk edit, and their routes |
| `test_ingestion_extensions.py` | Supported file types, catch-up, duplicate events |
| `test_readiness.py` | `ReadinessGate`, `/health`, the 503 gating, the loopback Host check and the missing CORS |
| `test_text_copies_and_history.py` | Text copies and history entries |

### Live evals

```bash
cd agents
.venv/bin/python -m pytest evals --live -q -s
```

These run the real CLI, so they need it installed and signed in, and they spend
credits. Without `--live` they're skipped. See `agents/evals/README.md`.

| File | Checks |
|------|--------|
| `eval_agent_sandbox.py` | For each backend in `BACKENDS`: a write-mode agent can create a page under `wiki/` and change nothing else (not `raw/`, `.kiro/`, `wiki/.changelog/`, outside the wiki, the shell or the web); a read-mode agent changes nothing |
| `eval_agent_sandbox_injection.py` | Nothing adds tools to the agent at launch (the AIM `creds-agent` case is an expected failure) |

ADD quality is graded blind against the expectations in
`evals/test_data/add/README.md`, with an IDE assistant's run on the same
fixtures as the reference.

### Frontend and server

```bash
npx vitest run           # or: npm test
npm run test:watch       # watch mode
npm run test:coverage    # with coverage
npx tsc -b               # type-check src/
```

| Location | Purpose |
|----------|---------|
| `src/**/*.test.tsx` | React component tests |
| `src/**/*.test.ts` | Hook and utility tests |
| `server/index.test.ts` | Server tests, including local-only access, history and revert, and the AI proxies against a fake agent service |
| `electron/kiroCliInstaller.test.ts` | Kiro CLI installer: package choice, manifest checks, verified download, and install with a fake package (real `tar` and `sh`, faked `codesign` and `msiexec`) |
| `electron/ports.test.ts` | Free-port search with real sockets: ports taken on `127.0.0.1` or only on `::1`, skipped ports, and the OS-picked fallback |

### Test Stack

- **vitest:** Test runner
- **@testing-library/react:** Component testing utilities
- **happy-dom:** Fast DOM implementation for React tests
- **supertest:** HTTP assertion library for server tests
- **@vitest/coverage-v8:** Coverage instrumentation

### Coverage Requirements

The project enforces **100% coverage** on:
- Statements
- Branches
- Functions
- Lines

Coverage includes `src/**` and `server/index.ts`. Exclusions: `main.tsx`,
`test-utils.tsx`, test files and type definitions.

### Example Test

```typescript
// Adapted from src/components/WikiPage.test.tsx
import { it, expect, vi } from 'vitest'
import { renderWithRouter } from '../test-utils'
import WikiPage from './WikiPage'

vi.mock('../hooks/useWiki', () => ({
  useWikiPage: vi.fn(),
  useWikiSocket: vi.fn(),
}))
import { useWikiPage } from '../hooks/useWiki'

it('shows loading spinner', () => {
  vi.mocked(useWikiPage).mockReturnValue({ page: null, loading: true, error: null })
  renderWithRouter(<WikiPage />, {
    route: '/wiki/w1/page/index',
    path: '/wiki/:wikiId/page/*',
  })
  expect(document.querySelector('.animate-spin')).toBeInTheDocument()
})
```

---

## Environment Variables & Ports

### Port Assignments

| Port | Service | Purpose |
|------|---------|---------|
| 5173 | Vite dev server | Frontend with hot reload (development only) |
| 3001 | Express server | REST API, WebSocket and, in production, the built frontend. The packaged app uses the first free port from 3001. |
| 8000 | Python agent service | ADD, ASK, create-wiki, bulk edit. The packaged app uses the first free port from 8000 and gives it to the server as `AGENT_SERVICE_URL`. |

The Express server and the agent service listen on `127.0.0.1` only.
Development (`npm run dev`, `start-ai.sh`) uses these ports as they are.

The packaged app holds a single-instance lock (`app.requestSingleInstanceLock()`).
A second copy quits and brings the first to the front, so two copies can't run
two agent services on the same inbox.

### Environment Variables

**Express server** (`server/index.ts`):

| Variable | Default | Purpose |
|----------|---------|---------|
| `PORT` | `3001` | Listen port |
| `NODE_ENV` | | `production` serves the built frontend; `test` skips listening |
| `WIKI_DATA_DIR` | `<repo>/data` | Folder holding `vaults.json` (Electron sets it; tests override it) |
| `WIKI_TEMPLATE_DIR` | `<repo>/wiki-template` | Template copied by `POST /api/wikis` with `create: true` |
| `WIKI_FRONTEND_DIR` | `<repo>/dist` | Built frontend |
| `AGENT_SERVICE_URL` | `http://127.0.0.1:8000` | The agent service |

**Python agent service** (`agents/config.py`). Settings come from the
environment, or from a `.env` file in the folder the service starts from.

| Variable | Default | Purpose |
|----------|---------|---------|
| `AGENT_BACKEND` | `kiro` | Which agent CLI backend to use (`registry.py`) |
| `AGENT_TIMEOUT` | `900` | Seconds for one ADD, ASK, create or bulk edit run |
| `AGENT_FILE_TIMEOUT` | `300` | Seconds for the ADD filing step |
| `WIKI_TEMPLATE_DIR` | `<repo>/wiki-template` | Template prompts and `llm-rules.md` (Electron sets it) |
| `VAULTS_FILE` | `<repo>/data/vaults.json` | Wiki registry (Electron sets it) |
| `AGENT_PORT` | `8000` | Listen port when started as `python main.py` (Electron and the bundle). The packaged app sets it to the free port it picked. `start-ai.sh` passes `--port 8000` to uvicorn instead. |
| `EXPRESS_URL` | `http://127.0.0.1:3001` | Where progress events go (Electron sets it) |
| `KIRO_CLI_PATH` | | Path to `kiro-cli`, read by the Kiro adapter and `start-ai.sh` |

**Electron** (`electron/main.ts`):

| Variable | Purpose |
|----------|---------|
| `WIKI_SKIP_AI_GATE=1` | Open the window without starting or waiting for the agent service |

Electron sets the server's and the agent service's variables itself. See
[Electron Startup Sequence](#electron-startup-sequence).

---

## Security Considerations

### Local-only access

Neither service has a login, so access is limited to the local machine and the
app's own pages.

- **Express server.** Listens on `127.0.0.1`. Every request must name a
  loopback host (`localhost`, `127.0.0.1` or `[::1]`), which blocks DNS
  rebinding. A request with an `Origin` header must come from
  `http://localhost` or `http://127.0.0.1` on the server's own port or on 5173
  (Vite). Requests without `Origin` (curl, the agent service, Electron's main
  process) are allowed. Anything else gets 403. CORS is enabled only for those
  origins, and the WebSocket applies the same checks.
- **Agent service.** Listens on `127.0.0.1` (`main.py`, `start-ai.sh` and
  `start-ai.ps1`). `TrustedHostMiddleware` accepts only `localhost` and
  `127.0.0.1` as the host. There is no CORS, so web pages can't read its
  responses. The browser reaches it only through the server.

### Agent sandbox

The agent runs with the user's account, so its tools are limited by the CLI's
own permission system, per mode. See
[Agent backends](#agent-backends-agentsservicesagent_backends). In short: it
can read the wiki folder, write only under `wiki/` (plus `wiki.md` when
creating a wiki), and has no shell, web or MCP tools. It never writes `raw/`,
`.kiro/`, `.git/` or `wiki/.changelog/`.

### Path Traversal Prevention

The Express server implements multiple security measures:

```typescript
// Validate page IDs
function sanitizePageId(pageId: string): string {
  return pageId
    .split('/')
    .filter(segment => segment !== '..' && segment !== '.' && segment !== '')
    .join('/')
}

// Validate resolved paths stay within base directory
function isPathWithinBase(filePath: string, baseDir: string): boolean {
  const resolvedPath = path.resolve(filePath)
  const resolvedBase = path.resolve(baseDir)
  return resolvedPath.startsWith(resolvedBase + path.sep) || resolvedPath === resolvedBase
}
```

`POST /api/ai/ingest` takes a file name, not a path. The server checks that the
name has no folder part, isn't hidden, and is a file in that wiki's
`raw/inbox/`. Only then does it pass the full path to the agent service.

The agent's `MOVE` reply is checked before the app moves anything: the target
must be a relative path inside an existing `raw/` folder other than `inbox/`,
without `..`. Moves never replace an existing file.

### File Upload Restrictions

```typescript
const ALLOWED_UPLOAD_EXTENSIONS = new Set([
  '.md', '.txt', '.pdf', '.doc', '.docx', '.ppt', '.pptx',
  '.xls', '.xlsx', '.csv', '.json', '.html', '.htm', '.xml',
  '.rst', '.rtf', '.odt', '.epub', '.png', '.jpg', '.jpeg', '.gif', '.webp',
  '.eml', '.msg', '.mht', '.mhtml'
])

const MAX_FILE_SIZE = 50 * 1024 * 1024  // 50MB
const MAX_FILES_PER_REQUEST = 20
```

Uploads go only into `raw/inbox/`. Characters outside `[a-zA-Z0-9._-]` in file
names become `_`.

### IDE Launch Safety

- Uses `execFile` instead of shell execution
- Validates that the folder exists before launching
- Supports only a fixed list of IDEs (Cursor, VS Code, Windsurf, IntelliJ IDEA,
  WebStorm, PyCharm)

---

## Glossary

| Term | Definition |
|------|------------|
| **Wiki** | A folder of markdown pages registered in the app |
| **Content root** | The folder that holds a wiki's `wiki.md`, `raw/` and `wiki/`: the registered folder, or one child folder down |
| **Wiki Mode** | The wiki has a `raw/` or `wiki/` folder. AI features work. |
| **Folder Mode** | A plain markdown folder. Browse and edit only. |
| **Inbox** | `raw/inbox/`, watched for new files to ADD |
| **ADD** | Filing a new source and updating the wiki from it, as `wiki.md` describes |
| **ASK** | Answering a question from the wiki, citing pages |
| **TIDY UP** | `wiki.md`'s health check. IDE assistants run it; the app has no button for it. |
| **Agent CLI** | The command-line agent that does the AI work (Kiro CLI first) |
| **Agent backend** | The adapter for one agent CLI (`agents/services/agent_backends/`) |
| **Mode** | READ, WRITE or CREATE: what the agent may write in one run |
| **Text copy** | `<name>.<ext>.md` beside a PDF, Office file or email, so the agent can read it |
| **Readiness** | Whether the agent CLI is installed and signed in |
| **Backlink** | Page that links TO the current page |
| **WikiLink** | `[[PageName]]` syntax for internal links |
