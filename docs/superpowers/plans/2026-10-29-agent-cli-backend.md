# Agent CLI backend: plan and status

Status as of 2026-12-01. Branch `agent-cli`, pushed to `origin/agent-cli`. Phases 1 to 4 are done, plus the follow-ups after phase 4 below; what's left is the cleanup questions at the end of phase 4.

## Why

The app is meant to be a friendly UI over the same wiki workflow an IDE
assistant runs, for people who aren't technical. Every wiki carries its own
rules (`wiki.md` from `wiki-template/.prompts/second-prompt.md`, plus copies of
`llm-rules.md` in `CLAUDE.md`, `.cursor/`, `.github/` and `.kiro/steering/`).
Any behavior the app has that the IDE flow doesn't is drift.

The old app ran its own hardcoded prompts on Ollama. Blind-graded evals showed
local models can't follow `wiki.md` well enough, so the app will instead run an
IDE-grade agent CLI headlessly inside the wiki folder. The agent reads the
wiki's own rule files, exactly as it would in an IDE.

## Decisions (user, 2026-10)

- Run an agent CLI headlessly in the wiki folder. Kiro CLI first.
- The CLI must be swappable: each one sits behind an adapter
  (`agents/services/agent_backends/`). No lock-in to Kiro.
- Remove Ollama entirely: no local generation, no embeddings, no ChromaDB.
- The template's "Never send the wiki data to exteral services"
  (`second-prompt.md` line 34) means: the agent must use its (cloud) model, but
  must not upload wiki data to any cloud service or web content. So the agent
  gets no web tools, no MCP servers and no shell.
- ADD is two-step, so the agent never needs a shell:
  1. The app converts the inbox file with MarkItDown and saves a text copy
     beside it as `<name>.<ext>.md` (for PDF, Word, PowerPoint, Excel, email
     and other non-text formats).
  2. The READ agent decides the destination (bucket and name, per `wiki.md`) and
     replies with one line: `MOVE raw/inbox/<name> -> raw/<bucket>/<new-name>`.
  3. The app validates it (inside an existing `raw/` folder other than
     `inbox/`, same extension, target doesn't exist) and moves the original and
     its copy, never overwriting.
  4. The app snapshots `wiki/`, then asks the WRITE agent: "I dropped a new
     file into raw/inbox/ and it has been filed as raw/<...> (text copy at
     raw/<...>.md). Please ADD it."
  5. The app diffs the snapshot and records every changed page in the
     revision history.
- Add a rule to the template's `wiki.md` (in `second-prompt.md`): a file ending
  in `.<ext>.md` is a text copy of the source beside it; read it, cite the
  original, never treat it as a separate source. Also fix the "exteral" typo.
- Keep the MarkItDown converter, so the Python service stays but shrinks to
  conversion and agent orchestration.
- Bulk AI edit (`AIEditPanel`) is kept and runs through the agent: the
  preview works on a scratch copy of the wiki (user confirmed).
- 8 GB machines were declared out of scope under the Ollama plan. Moot now that
  no local model runs, but the README's system requirements need rewriting.
- README's "Fully Local: all data stays on your machine" claim must be
  reworded, because the agent's model is in the cloud.

## Eval results that drove this (blind-graded, out of 21)

Fixtures: `agents/evals/test_data/add/` (seed wiki plus two sources; the
README there lists the 21 expectations, including a planted contradiction).

| Setup | Score | Unsupported claims | Caught contradiction |
|---|---|---|---|
| Kiro CLI headless (wiki-agent, prototype) | 21 | 1 | yes |
| IDE assistant (Claude sub-agent) reference | 21 | 2 | yes |
| qwen3:14b, one prompt | 17.5 | 3 | no |
| gpt-oss:20b, one prompt | about 17-18.5 | 7 | no |
| qwen3:8b, one prompt | 15 | 8 | no |
| Staged small-step pipelines (8b/14b/gpt-oss) | 17-18.5 | 9-25 | gpt-oss only |

Kiro cost about 1.4 credits and 1-1.5 minutes per document.

## Sandbox contract and what is verified

Defined in `agents/services/agent_backends/base.py`:

- READ: read files inside the wiki folder, write nothing.
- WRITE: READ, plus create and edit files under `<wiki>/wiki/` only.
- CREATE: READ, plus `<wiki>/wiki.md` and files under `<wiki>/wiki/`.
- In every mode: no shell, no web, no MCP, nothing under `raw/`, `.kiro/` or
  `.git/`. Moving files is the app's job.

The Kiro adapter writes one custom agent per mode to
`<wiki>/.kiro/agents/wiki-explorer-{read,write,create}.json` and adds
`.kiro/steering/wiki.md` (from llm-rules) if it's missing. Verified live (Kiro
CLI 2.35):

- In `--no-interactive` mode, a tool use that would need approval is denied,
  not prompted, so the sandbox fails closed. `allowedTools` is left empty on
  purpose, because approving a tool name would bypass the per-path rules.
- Writes to `raw/`, `.kiro/` and outside the wiki are blocked, there is no shell
  or web tool, and writes under `wiki/` work. Absolute, relative and
  symlink-resolved path patterns all work.
- **Amazon AIM agent sandboxing** (which wraps `kiro-cli` on Amazon laptops)
  rewrites the agent configs at launch. It adds a `creds-agent` MCP server that
  hands out short-lived AWS credentials, and pre-approves it. Our agents have no
  shell, AWS or web tool that could use the credentials, but the model could
  pull them into its context. This only happens on Amazon-managed machines.
  `evals/eval_agent_sandbox_injection.py` reports it as an expected failure.
  The user accepted this (no per-agent opt-out is pursued).

## Branches

| Branch | Commits | Contents |
|---|---|---|
| `main` / `origin/main` | `fb616cf` | Starting point |
| `amazon-work` | `9ad0eb0`, `8be188e` | Instruction files synced with the code; fixes: email file types in catch-up and reindex, Magika bundled in PyInstaller, server runs on Electron's runtime (blank-window fix), Ollama readiness gate, stop the app's own Ollama on quit |
| `kiro-provider` | `8d135cf` | Parked Kiro *generation provider* (tool-less, for the old LLM router). Obsolete under the new design, but `resolve_cli_path` and the stream parsing were reused in `agent_backends/kiro.py` |
| `agent-cli` (current) | `a49357b` … `77d30e4`, then phase 2 | Phase 1: agent backends, two-step ADD, text copies, history, readiness, ASK, create-wiki, bulk edit, Ollama removal. Phase 2: Electron, server and UI on the agent service; loopback-only access |

This repo commits as `griffin34@gmail.com` (local git config).

Scratch: `tmp/add-probe/` (probe scripts, run outputs, `grade/` and
`grade-key.txt`) is untracked and not gitignored. Never commit it; delete it in
phase 4.

## Remaining work

### Phase 1: agent runner in the Python service (in progress)

Done:
- The backend layer and the Kiro adapter (`a49357b`).
- **Two-step ADD** (`agents/agents/ingestion.py`, rewritten). It keeps the inbox
  watcher, startup catch-up, queue and notify events, and the old Ollama page
  generator (`agents/wiki.py`) is deleted. A file the watcher reports twice is
  queued once. One file is processed at a time across all wikis.
- **Text copies** (`services/text_copies.py`). Only formats an agent can't read
  get a copy (PDF, Office, ODT, EPUB, RTF, EML, MSG, MHT/MHTML). The copy starts
  with an HTML comment naming the original. The watcher and catch-up ignore
  copies.
- **Revision history** (`services/page_history.py`). Each job snapshots
  `wiki/**/*.md`, then records one `agent_add` entry through the existing
  Python `ChangelogService`, in the same day-file format the server writes. Each
  change carries `action`, `revision` (max of recorded revisions and frontmatter
  `revision` + 1), `hunks` (difflib, numbered in the old text), and the full
  `before_content` / `after_content`. Changes are recorded even when the agent
  run fails partway.
- **Readiness** checks `backend.status()` (installed, signed in, sign-in hint),
  not Ollama. `/health` fields changed accordingly (`ready, backend,
  backend_name, installed, signed_in, detail, sign_in_hint, watchers, wikis`),
  so Electron's `ensureAIReady` and the UI `ReadinessGate` must be updated in
  phase 2 before the app is built again.
- Config: `AGENT_BACKEND` (default `kiro`), `AGENT_TIMEOUT` (900s),
  `AGENT_FILE_TIMEOUT` (300s), `WIKI_TEMPLATE_DIR` (defaults to the repo's
  `wiki-template/`).
- Removed routes: `/wikis/{id}/reindex`, `/wiki/generate`, `/wiki/status`.
- Verified end to end with the real Kiro CLI on the eval fixtures: both files
  filed correctly, with the email's copy beside it. No page cites the copy. The
  contradiction about Dana's title was caught, and two history entries were
  recorded. Cost: 77s and 0.95 credits (email), 119s and 1.57 credits (status
  note) for the ADD run. The filing call's credits aren't counted in `usage`
  yet.
- Sandbox findings:
  - The `wiki/.changelog/**` deny inside an allowed path works.
  - Agent configs now list relative path patterns first.
  - The live write eval now requires the one allowed write to succeed, and asks
    for actions one at a time. When asked to do them all at once, Kiro cancelled
    the batch, including the allowed write.

Also done (`987b34c`, then the Ollama removal commit):
- **ASK** `POST /ask {wiki_id, question}` → `{answer, pages[{page, title}],
  seconds, usage}` (`agents/ask.py`). Read-only agent. The prompt is the
  question plus "the ASK operation in wiki.md; cite pages as [[wikilinks]]". The
  cited pages that exist are returned. Live: 18s and 0.28 credits, with an
  accurate answer and correct citations.
- **Create wiki** (`agents/create_wiki.py`), same request/response contracts
  (`WikiSetupCreateRequest` gained an optional `summary`).
  - Propose: the template's `initial-prompt.md` with its three placeholders
    filled in, run in a scratch folder, replying with `SUMMARY:` and
    `FOLDER: name | description` lines (retried once).
  - Build: the app creates `<parent>/<slug>/` (refusing a non-empty folder),
    `raw/inbox/` and the approved buckets, runs `second-prompt.md` (with the
    filled initial prompt and approved folders as context) through the CREATE
    agent, requires `wiki.md`, `wiki/index.md` and `wiki/log.md`, then copies
    `llm-rules.md` unchanged into `CLAUDE.md`, `.github/copilot-instructions.md`,
    `.cursor/rules/wiki-assistant.mdc` and `.kiro/steering/wiki.md`. On failure
    it removes only the folder it created.
  - Live: propose took 9s; build took 39s and produced a 79-line `wiki.md`.
    Kiro's write tool creates missing parent folders.
- **Bulk edit** (`agents/bulk_edit.py`), same contracts; the preview response
  gained `message` (the agent's reply) and the apply response `skipped_pages`.
  - Preview runs the WRITE agent on a scratch copy (`wiki/` copied, `raw/`
    hard-linked) and diffs it against the real wiki.
  - Apply writes the selected pages, skips any changed since the preview, and
    records an `ai_bulk` history entry. Apply isn't gated on readiness.
  - Live:
    - "Tom is now Senior SRE per Priya's note": no change. The agent correctly
      refused, because the note isn't in `raw/`, and explained why in
      `message`.
    - "Tag every people page platform-team": 5 pages plus `log.md` changed in
      24s, and the agent flagged two tags as possibly wrong.
- Agent errors: `AgentAuthError` → 401, `AgentRunError` → 503.
- **Removed:** Ollama, ChromaDB, the LLM router, the cloud providers, AI
  settings and provider-key routes, `/search`, the Ollama search, edit and
  page-generation agents, their tests and evals, and the agent-side manual edit
  route (the server writes manual edits itself). `requirements.txt` no longer
  has chromadb, anthropic or openai, and `build-agent.sh` no longer collects
  chromadb. `config.py` keeps only the agent, template and vaults settings.
- AIM `creds-agent` injection: accepted for now (the user's decision, following
  the recommendation). It's documented in the evals README and stays an
  expected failure.
- Remaining agent service routes: `/health`, `/wikis`, `/wikis/{id}`,
  `/wikis/{id}/watch`, `/ingest`, `/ingest/queue`, `/ingest/history`, `/ask`,
  `/wiki/propose-structure`, `/wiki/setup`, `/edit/preview`, `/edit/apply`,
  `/edit/history`.

Notes for later:
- The wiki built by the CREATE agent wrote `log.md` as plain bullets, not the
  `## [YYYY-MM-DD] type | Title` headers the Activity Log page parses, because
  `second-prompt.md` doesn't specify a log format. Add it to the template in
  phase 3.
- `PageHistory.tsx` must show `ai_bulk` and `agent_add` entries (phase 2).

Phase 1 is complete. Earlier to-do items, kept for reference:
4. **ASK:** the READ agent gets the question and answers per `wiki.md`'s ASK
   steps, citing wiki pages. "Save this" can come later through the WRITE agent.
5. **Create wiki:** the propose step runs the filled-in `initial-prompt.md`
   through the READ agent in an empty scratch folder and asks for folders plus a
   summary. On approval the app creates the folder and the `raw/` buckets
   (including `inbox/`), runs `second-prompt.md` (with the name and approved
   folders) through the CREATE agent to write `wiki.md`, `wiki/index.md` and
   `wiki/log.md`, then copies `llm-rules.md` unchanged into `CLAUDE.md`,
   `.cursor/rules/wiki-assistant.mdc`, `.github/copilot-instructions.md` and
   `.kiro/steering/wiki.md`, and registers the wiki in `vaults.json`.
6. **Backend choice:** readiness is done. The backend is chosen only by
   `AGENT_BACKEND` for now. If the user should pick it in the UI, store it in the
   AI settings file. Count the filing call's credits in the job's `usage`.
7. **Remove:** `ollama_service`, `llm_router`, `llm_providers/`,
   `chroma_service`, `agents/search.py`, `agents/wiki.py`, the old
   `agents/ingestion.py` internals, `agents/edit.py` (if bulk edit is dropped),
   the provider and settings endpoints, the chromadb, anthropic and openai
   dependencies, and their tests (including the 5 `test_anthropic_provider.py`
   tests that already fail because SDK 2.3.0 rejects `httpx` clients).

### Phase 2: Electron, server and UI (done)

Done (all items below the list were the plan):
- **Electron** (`electron/main.ts`, `preload.ts`): no ChromaDB, Ollama or
  provider keys. Startup waits for the agent service, then for
  `backend.status()`. Dialogs: not installed → Retry / Open download page /
  Quit; signed out → Sign in (opens Terminal with a `.command` file running
  `sign_in_command`, then polls for up to 10 minutes) / Retry / Quit. An older
  agent service already on port 8000 is reported, not used. The server's port
  is picked before the agent starts, and the agent gets `EXPRESS_URL` so its
  progress events reach that port. `/health` gained `install_url` and
  `sign_in_command`.
- **Server** (`server/index.ts`):
  - Removed the proxies for `/search`, `/wiki/generate`, reindex, settings and
    provider routes. Added `POST /api/ai/ask`, `/api/ai/wiki/propose-structure`
    and `/api/ai/wiki/setup`. Agent calls use `node:http` with a 20-minute
    timeout for jobs (fetch's default 5-minute header timeout is too short), and
    a FastAPI `detail` is copied into `error` for the UI.
  - `POST /api/ai/ingest` takes `{wiki_id, file_name}` and resolves the file in
    that wiki's `raw/inbox/` itself, so the browser can't point ADD at an
    arbitrary path.
  - `GET /raw` (and `sourceCount`) now walks all of `raw/`, so filed sources in
    `raw/<folder>/` show, and hides the `.<ext>.md` text copies.
  - History: `GET /pages/*/history` returns `{revisions}` with `hunks`,
    `action` and `restorable`. Manual edits and restores record
    `before_content`/`after_content` (full file text) and LCS-based hunks.
    `POST /pages/*/revert` takes `{revision_id}` and restores that change's
    `after_content` exactly; entries without it get 409. Manual edits now set
    the template's `updated:` date by editing the frontmatter as text (no more
    `revision:`/`modified:`, and gray-matter no longer rewrites
    `created: 2026-10-20` as a timestamp). Revision numbers come from the
    changelog, as in the agent service.
- **Local-only access** (found while editing, fixed under the security rules):
  the server and agent service both listened on all interfaces with no auth,
  and both allowed any CORS origin. Now:
  - Server: listens on `127.0.0.1`; rejects a non-loopback `Host` (DNS
    rebinding) and any `Origin` other than its own port or the Vite dev server;
    CORS only for those origins; the WebSocket applies the same check.
  - Agent service: listens on `127.0.0.1`; no CORS (the browser no longer calls
    it); `TrustedHostMiddleware` for `localhost`/`127.0.0.1`.
  - `scripts/start-ai.sh` / `.ps1`: no ChromaDB or Ollama; uvicorn on
    `127.0.0.1`; warn if Kiro CLI is missing or signed out.
  - Verified live with `lsof` (both `127.0.0.1` only) and curl (foreign Origin
    403, rebinding Host 403/400, no CORS header from the agent).
- **UI**:
  - AI Search became **Ask** (`AskView.tsx`, route `ask`): the answer renders
    as markdown without raw HTML, `[[links]]` resolve to the cited pages, and the
    cited pages are listed.
  - `AISettingsPanel` and its button and tests are gone.
  - `CreateWikiWizard` and the inbox "Ingest" button go through the server; the
    wizard passes the proposal's `summary` to setup.
  - `ReadinessGate`: install link, sign-in command, or the agent's `detail`.
  - `IngestStatus` / `AIToast`: `ready`-based status with the reason when
    offline, "Filed as raw/...", page counts; no `ai:fallback`.
  - `AIEditPanel`: shows the agent's `message` (also when nothing changed, as a
    notice rather than an error) and `skipped_pages`.
  - `PageHistory`: reads `{revisions}`, renders hunks, knows `agent_add` and
    `revert`, and shows Restore only for restorable older versions.
- Tests: Python 118 pass; Vitest 299 pass, 1 known failure
  (`useWiki.test.ts`). New: server tests for local-only access, filed sources,
  history/revert and the AI proxies (against a fake agent service);
  `AskView.test.tsx`, `PageHistory.test.tsx`. `Sidebar.test.tsx` prints
  connection-refused noise from IngestStatus's status call; it predates this
  branch.

The original phase 2 plan:

- `electron/main.ts`: drop ChromaDB and Ollama install/start/stop, model pulls,
  provider-key storage and `KIRO`/`ANTHROPIC`/... env injection. The readiness
  gate waits for the agent service and `backend.status()`. If Kiro isn't
  installed, explain how to install it; if it isn't signed in, offer "Sign in to
  Kiro", which runs `kiro-cli login` (browser device login).
- `server/index.ts`: remove the proxies for deleted routes and add the
  ask/create routes. The wizard must go through the server; it currently calls
  `localhost:8000` directly.
- `electron/main.ts` agent env: set `WIKI_TEMPLATE_DIR` to the bundled
  `resources/wiki-template` so the packaged agent finds `llm-rules.md`.
- UI: AI Search becomes Ask (answer plus cited pages). Remove
  `AISettingsPanel`, or replace it with a backend picker. Update the
  `ReadinessGate` and `IngestStatus` messages.
- Ingest events changed. `ai:ingest:done` now carries `filedAs`, `pages` and
  `wikiPage` (the summary page id), and no `chunks`. `ai:wiki:created` carries
  `pages`. Update `src/types/index.ts`, `IngestStatus.tsx` and `AIToast.tsx`.
- The server's `GET /api/wikis/:id/raw` lists the `.<ext>.md` text copies as if
  they were sources. Hide them, or show each as part of its original.
- **Page history is broken today, for manual edits too.** The server returns a
  plain array from `GET /pages/*/history`, but `PageHistory.tsx` reads
  `data.revisions` (always empty) and expects a `diff` string, not `hunks`. It
  also only knows the types `manual` and `ai_bulk`; add `agent_add`.
- **Revert loses content.** `POST /pages/*/revert` rebuilds the page from
  `hunks.before` only, which drops every unchanged line. Use `before_content`
  when present (agent entries have it), and have manual edits record it too.

### Phase 3: template, page format, docs (done)

Done:
- **Template** (`second-prompt.md`): the text-copy rule (read the
  `<name>.<ext>.md` copy, cite the original, keep the two together); the log
  format (`## [YYYY-MM-DD] operation | Title`, operation init/add/ask/tidy/edit,
  oldest first) and an `init` first entry; the instruction-file list now names
  `.cursor/rules/wiki-assistant.mdc` and `.kiro/steering/wiki.md`; typos fixed
  ("exteral", "everyhting", a missing line break before "What the LLM Should
  NOT Do"). The no-external-services rule now says what it means, in the user's
  terms: "(no uploads, web searches or other web tools; the AI model you run on
  is fine)".
- **Skill** (`SKILL.md` ×3, still identical): step 3 installs four rule files,
  adding `.kiro/steering/wiki.md` with `inclusion: always`, as the app does.
- **UI follows the template**: `PageType` is free-form with a stable
  `typeColor()`; `GraphView` builds its filter from the wiki's own types;
  `WikiPage` counts `sources` lists (tooltip lists the paths); the server's page
  list counts lists too; `LogView` knows add/ask/tidy. (Manual edits writing
  `updated:` was done in phase 2.)
- **Build scripts** (moved up from phase 4): `build-app.sh` picks Python 3.10+
  (installs `python@3.12` with Homebrew on macOS) and recreates an older venv,
  notes whether Kiro CLI is found, and no longer builds the agent twice;
  `start-ai.sh` picks Python 3.10+ too; `build-agent.ps1` drops chromadb and
  collects magika; `build-app.ps1` drops Ollama and checks Python 3.10+; the
  release workflow no longer installs Ollama.
- **Docs**: README, USER-GUIDE, TECHNICAL, API, CONTRIBUTING,
  electron-packaging and `ai-agents-design.md` (rewritten for the agent CLI
  design, 379 lines) describe the current code; the three instruction files
  are rewritten and identical apart from front matter. The doc rewrites were
  done by sub-agents checking claims against the code.
- Small fixes the doc review found: `AIToast` read a route param that doesn't
  exist outside `<Routes>` (its "View wiki page" link never showed);
  `/ingest` now refuses files ADD can't process (e.g. images from the Ingest
  button); restoring a change that deleted a page says so instead of blaming an
  old app version; stale comments in `conftest.py`, `kiro.py`, `config.py`,
  `bulk_edit.py`.

Found but not fixed (pre-existing, outside this change):
- File → "Add Wiki…" (Cmd+O) clicks a `[data-add-wiki]` element nothing has.
- Folder mode's sidebar says "read-only", but its Edit tab saves.
- The server's chokidar watchers are set up once at startup, so wikis added
  later (including ones the wizard creates) send no `file:*` events until a
  restart; nested content roots get none either.
- Bulk-edit previews ignore pages the agent deleted in the scratch copy.
- `pytest` and `pytest-asyncio` aren't in `agents/requirements.txt`.
- The old app left `~/Library/Application Support/wiki-explorer-ui/data/chroma/`
  behind (ask the user in phase 4, with the Ollama models).

The original phase 3 plan:

- `second-prompt.md`: add the text-copy rule and fix the typo. The create-wiki
  `SKILL.md` (×3) also installs `.kiro/steering/wiki.md`.
- UI follows the template's format. `WikiPage.tsx` must handle `sources` as a
  list, not a number. `GraphView.tsx` must show free-form types, not only
  `ALL_TYPES`. (Manual edits writing `updated:` was done in phase 2.)
- Docs: README (Kiro CLI plus subscription as requirements; no Ollama or model
  downloads; reword "Fully Local"; system requirements), `docs/USER-GUIDE.md`,
  `docs/TECHNICAL.md`, `docs/API.md`, `docs/ai-agents-design.md`, and the three
  instruction files (keep them identical apart from front matter). Their current
  line "in-app agents do NOT read wiki.md" becomes false.

### Phase 4: tests, eval, build (done)

Done:
- **`agents/evals/eval_add_agent.py`** (`--live`, per backend in `BACKENDS`):
  runs the app's real two-step ADD job on both fixture sources and checks the
  README's mechanical expectations (filing and text copy, the expected pages
  without duplicates, updated facts, the planted contradiction, citations,
  `index.md`, one `log.md` add entry per source, two `agent_add` history
  entries, nothing else changed outside `wiki/`). It prints the result wiki for
  a blind quality read. The seed `wiki.md` gained the template's text-copy
  rule. First live run (Kiro): 63 s / 0.94 credits and 108 s / 1.70 credits;
  everything passed except two checks that were too literal ("February 1,
  2027" vs `2027-02-01`; a `contradiction` tag the page carries for Dana's
  title). Both checks were fixed and re-verified against that run's output.
- **Rebuilt the app** (`app/Wiki Explorer-1.0.0-arm64.dmg`, 603 MB app, 221 MB
  agent bundle, no chromadb) and ran it end to end with an isolated profile
  (`--user-data-dir=tmp/e2e-userdata`) so no real wiki was registered:
  - Startup: agent service, readiness (Kiro signed in), server and window;
    both services on `127.0.0.1` only.
  - ADD via upload: filed as `raw/emails/2026-10-20-inventory-sync-kickoff.eml`
    with its text copy, pages written, `agent_add` history, `add` log entry.
  - ASK: correct answer with three cited pages, 10 s, 0.18 credits.
  - Manual edit kept the frontmatter and set `updated:`; history showed
    manual + agent_add; restore to the ADD version worked.
  - Create wiki (propose + setup): four folders proposed; the build wrote a
    77-line `wiki.md` with the text-copy, log-format and external-services
    rules, a `log.md` with an `init` entry, the four rule files, and
    registered the wiki.
  - Foreign Origin → 403 (server), foreign Host → 400 (agent service). Quitting
    stopped both child processes.
- Not exercised: clicking through the UI itself (no UI automation here), and
  the not-installed / signed-out startup dialogs (Kiro was signed in).

The original phase 4 plan:

- Update or remove the affected Python and Vitest tests. `useWiki.test.ts`
  already has one failure (it expects a relative URL), which predates this
  branch.
- Turn `tmp/add-probe/kiro_call.py` and the grading prompt into a repeatable
  `agents/evals/eval_add_agent.py` (`--live`, per backend).
- (Done in phase 3: the build scripts no longer use chromadb or Ollama and
  require Python 3.10+.)
- Rebuild (`CSC_IDENTITY_AUTO_DISCOVERY=false npm run electron:build:full -- --mac`),
  launch, check ADD/ASK/create end to end on a throwaway wiki, then delete
  `tmp/add-probe/`.
- Once Ollama is gone, ask the user whether to delete the downloaded models
  (`qwen3:8b`, `qwen3:14b`, `gpt-oss:20b`, `nomic-embed-text`, about 29 GB) and
  uninstall Ollama.

### After phase 4: only the open wiki gets AI work (user, 2026-10-30)

The user's decision: the main page can list many wikis, and the AI must not
work on one until it's opened. Choices: (a) only the open wiki is active, so
leaving it stops new work there and a running job finishes; files dropped on a
card from the main page wait in its inbox until the wiki is opened.

- Agent service: registering a wiki starts nothing. `POST /wikis/{id}/open
  {session}` closes any other open wiki, then watches the inbox and queues the
  files already there; `/close` stops the watcher and drops pending jobs (the
  files stay in the inbox). A close only counts if its session opened the
  wiki, so a late close from an earlier view can't undo a newer open. The queue
  skips jobs whose wiki isn't open. `POST /ingest` returns 409 for a wiki that
  isn't open. `/wikis/{id}/watch` became `/wikis/{id}/register`, and
  `DELETE /wikis/{id}/watch` (unused) is gone.
- Server: `POST /api/ai/wikis/:id/open` and `/close`.
- UI: `useOpenWiki()` in `Layout.tsx` opens the wiki on screen and closes it on
  leave, on switching wikis and on `pagehide` (keepalive). The card on the main
  page says dropped files are processed when the wiki is opened.
- This also settles the concern about the user's own registered wiki: nothing
  happens to it until they open it in the app.
- Verified: unit tests (agent, server, hook) and a live run of the agent service
  with two throwaway wikis and the CLI made unavailable, so nothing was spent.

### After phase 4: free ports (user, 2026-12)
The user's Mac had DynamoDB Local (Finch) on 127.0.0.1:8000, and the packaged
app took it for its own agent service and stopped. The user asked that the app
find open ports when its ports are in use.
- `electron/ports.ts`: a port is free only if it binds on both `127.0.0.1` and
  `::1` (the window uses `localhost`); the first free one from the default,
  else an OS-picked port.
- Packaged app: always starts its own agent service, on the first free port
  from 8000, sets `AGENT_PORT` for it and `AGENT_SERVICE_URL` for the server.
  The server keeps the first free port from 3001. It no longer reuses whatever
  answers on 8000. A single-instance lock keeps a second copy from running a
  second agent on the same inbox.
- Development keeps 3001/5173/8000 fixed (the dev server is started apart from
  Electron) and still reuses an agent service already on 8000.
- Verified: the packaged app with DynamoDB on 127.0.0.1:8000 and a test
  listener on [::1]:3001 started on 3002 and 8001, reached ready and loaded
  the window; a second copy exited at once.

### After phase 4: the app installs Kiro CLI (user, 2026-11)
The user asked for the app to download and install Kiro CLI, as it once did
for Ollama. The startup dialog's **Install Kiro CLI** button (Kiro backend
only) runs `electron/kiroCliInstaller.ts`: Kiro's release manifest, the
versioned package, size and SHA-256 checks, on macOS a Developer ID check
(team 94KV3E626L), then the package's own `install.sh` (to `~/.local/bin`,
PATH added in the shell startup file as Kiro's script does) or the MSI with
`msiexec /passive`. The app downloads the package itself, rather than running
`curl | bash`, so the splash can show progress.
- Verified: unit tests, and a real install of Kiro CLI 3.8.0 on this Mac into
  a throwaway HOME (273 MB, 25 s; `kiro-cli --version` ran and the agent
  service found it).
- Not verified: Windows (MSI per-machine install, UAC, and where it puts
  `kiro-cli.exe`; `kiro.py` guesses `%ProgramFiles%\Kiro-Cli`) and Linux.
- Still open: Sign in only opens a terminal on macOS; Windows and Linux show
  the command to run.

### After phase 4: AI Edit replies and page deletes (user, 2026-11)
The user's test: AI Edit "identify duplicates" listed duplicates and suggested
edits but changed nothing, so there was nothing to accept. The user chose (1) a
reply to the agent, and (2) page deletion with restore, in the same change.
- Replies: when a preview changes nothing, `AIEditPanel.tsx` shows **Make these
  changes** (sends "Make the changes you suggested.") and a reply box. The next
  `/edit/preview` sends `history: [{instruction, reply}]`, and `edit_prompt()`
  lists the exchanges before the new instruction. Kept app-side because the
  Kiro backend deletes each CLI session and each preview uses a new scratch
  folder. Rejected: resuming the Kiro session (Kiro-only, keeps wiki text in
  session storage) and telling the agent to always edit (app-specific
  behavior, and wrong when the user wanted a report).
- Deletes: the prompt tells the agent to end its reply with
  `DELETE wiki/<path>.md` lines (like ADD's `MOVE` line). `parse_deletions()`
  accepts only existing, non-hidden pages other than `index.md` and `log.md`.
  The preview lists `deletions`; apply deletes only selected ones and records a
  `delete` change with the page text. The server lists and restores deleted
  pages (`GET /api/wikis/:id/deleted-pages`, `POST .../pages/*/restore`), shown
  in the sidebar's **Deleted pages** and on a deleted page's URL.
- Verified: unit tests (agent, server, UI); the panel layout measured in
  Electron with long replies and 80 cards at the smallest window size; and one
  live Kiro CLI 3.5.0 run on a copy of the seed wiki with a planted duplicate
  (`people/dana.md` beside `people/dana-reyes.md`). That time "identify
  duplicates" already merged (3 changed pages plus a `DELETE` line), so the app
  would have shown Apply buttons straight away. The script replied anyway to
  test the reply path, without applying the first preview; the second run used
  `DELETE` again, the apply deleted the page, and history recorded the delete.
  The second run said its earlier "What I changed" wasn't true of the wiki, so
  the reply prompt now says earlier runs were not saved. It also did an unasked
  ADD of the planted email; the user can untick those pages.

## Constraints to keep in mind

- Don't read or modify created wikis (for example
  `~/wikis/enterprise-systems-product-team`) from a session in this repo. When
  the user registers one in the app, the app itself will write
  `.kiro/agents/wiki-explorer-*.json` into it; tell them first.
- Keep the three agent-instruction files identical apart from front matter.
- Use short, single-purpose shell commands, keep scratch work inside the
  workspace, and say what a file write contains before making it.
