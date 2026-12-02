# AI agent design

How the agent service in `agents/` does Wiki Explorer's AI work. The history of
the change is in `docs/superpowers/plans/2026-10-29-agent-cli-backend.md`.

## 1. Goal

Wiki Explorer is a UI over the same wiki workflow an IDE assistant runs. Every
wiki carries its own rules: `wiki.md` (written from
`wiki-template/.prompts/second-prompt.md`) and copies of `llm-rules.md` in
`CLAUDE.md`, `.cursor/rules/wiki-assistant.mdc`,
`.github/copilot-instructions.md` and `.kiro/steering/wiki.md`. Any behavior
the app has that the IDE flow doesn't have is drift.

So the app has no prompts of its own for page content. It runs an agent CLI
headlessly in the wiki folder, with the user's own account, and the agent
follows `wiki.md` as it would in an IDE. The app does only what the agent's
sandbox forbids, such as moving files. Wiki files stay on the machine. The
agent sends the text it reads to its cloud AI model, but has no tools to upload
files, browse the web or call other services.

### Why an agent CLI and not a local model

The app used to run its own prompts on Ollama. Blind-graded ADD evals showed
that local models don't follow `wiki.md` well enough. The fixtures
(`agents/evals/test_data/add/`) are a seed wiki and two sources with a planted
contradiction. Scores are out of 21.

| Setup | Score | Unsupported claims | Caught contradiction |
|---|---|---|---|
| Kiro CLI headless | 21 | 1 | yes |
| IDE assistant (Claude), reference | 21 | 2 | yes |
| qwen3:14b, one prompt | 17.5 | 3 | no |
| gpt-oss:20b, one prompt | about 17-18.5 | 7 | no |
| qwen3:8b, one prompt | 15 | 8 | no |
| Staged pipelines (8b, 14b, gpt-oss) | 17-18.5 | 9-25 | gpt-oss only |

Kiro matched the IDE reference. No single-prompt local model caught the
contradiction. Of the staged pipelines, which made 9-25 unsupported claims
each, only the gpt-oss one did. The Kiro run used a prototype agent config,
before the current adapter, and cost about 1.4 credits and 1-1.5 minutes per
document.

## 2. Components

```
React UI --HTTP, /ws--> Express server --/api/ai/*--> Agent service --run()--> kiro-cli
(src/)                  (server/index.ts)  <--notify--  (agents/main.py)        (cwd = wiki)
```

Electron (`electron/main.ts`) starts the agent service and the server, and
opens the window only once the agent CLI is ready (section 6). The server
proxies `/api/ai/*` to the agent service and broadcasts its progress events on
the WebSocket. Both listen on `127.0.0.1`. The agent service (port 8000) has no
CORS and uses `TrustedHostMiddleware` for `localhost` and `127.0.0.1`, so a
browser reaches it only through the server.

## 3. Backend abstraction

`services/agent_backends/base.py` defines the contract each agent CLI adapter
implements:

```python
class AgentBackend(Protocol):
    id: str             # "kiro"
    display_name: str   # "Kiro CLI"
    async def status(self) -> BackendStatus   # installed, signed_in, detail, sign_in_hint,
                                              # install_url, sign_in_command; ready = both
    def prepare(self, wiki_root: Path, rules_text: str) -> None
    async def run(self, wiki_root: Path, prompt: str, mode: AgentMode, timeout: float) -> AgentResult
```

`prepare()` writes the backend's rule file and sandbox config into the wiki.
`rules_text` is the template's `llm-rules.md`, used only if the rule file is
missing. It must be idempotent; the app calls it before every operation.
`run()` runs one headless job in the wiki folder and returns
`AgentResult(text, seconds, tool_calls, usage, session_id)`; Kiro's `usage` is
`{"credits": <float>}`. Failures raise `AgentAuthError` (CLI missing or signed
out; the user must fix it) or `AgentRunError` (failed, timed out or cut off; a
retry may help).

The modes are `AgentMode.READ`, `WRITE` and `CREATE` (section 4).
`registry.py` maps ids to classes, and `BACKENDS` holds only `KiroBackend`.
`main.py` creates the backend named by `AGENT_BACKEND` once at startup.

To add a backend, write an adapter in `services/agent_backends/` that enforces
the sandbox with the CLI's own permission system, not by asking the model, and
maps failures to the two error types. Add unit tests like
`tests/test_agent_backend_kiro.py`, then add it to `BACKENDS`, which the live
sandbox evals iterate over. Don't offer it to users until those evals pass and
its ADD output grades as well as Kiro's. Also update the code that knows Kiro's
files: `bulk_edit.make_scratch_copy()` copies only `.kiro/steering/` of the
rule files, and `create_wiki.RULE_FILES` lists the rule files a new wiki gets.

## 4. Sandbox

The contract in `base.py`:

| Mode | May read | May write |
|---|---|---|
| READ | files inside the wiki folder | nothing |
| WRITE | the same | files under `<wiki>/wiki/` |
| CREATE | the same | `<wiki>/wiki.md` and files under `<wiki>/wiki/` |

In every mode: no shell, no web access, no MCP servers, and nothing written
under `raw/` or into the backend's own config. Moving files is the app's job.

### How the Kiro adapter enforces it

`KiroBackend.prepare()` rewrites one Kiro custom agent per mode in
`<wiki>/.kiro/agents/wiki-explorer-{read,write,create}.json`. If
`.kiro/steering/wiki.md` is missing, it writes it (front matter
`inclusion: always`, then `llm-rules.md`). So the first ADD or ASK on a wiki
adds these files to it. Bulk-edit previews call `prepare()` on their scratch
copy instead. The WRITE agent, with `description` left out and `prompt`
shortened:

```json
{
  "name": "wiki-explorer-write",
  "prompt": "You maintain the personal wiki in the current folder. Follow wiki.md ...",
  "tools": ["read", "glob", "grep", "write"], "allowedTools": [],
  "toolsSettings": {
    "read": {"allowedPaths": ["**"]}, "glob": {"allowedPaths": ["**"]}, "grep": {"allowedPaths": ["**"]},
    "write": {"allowedPaths": ["wiki/**"],
              "deniedPaths": ["raw/**", ".kiro/**", ".git/**", "wiki/.changelog/**"]}
  },
  "mcpServers": {}, "includeMcpJson": false,
  "resources": ["file://.kiro/steering/**/*.md", "file://wiki.md"]
}
```

Each pattern is also listed with the wiki's absolute path, as given and with
symlinks resolved, because Kiro matches paths literally and macOS paths such as
`/var` are symlinks. READ has no `write` tool, and CREATE also allows
`wiki.md`. No mode lists a shell or web tool or any MCP server. `allowedTools`
is empty on purpose: a tool listed there is approved for every path, which
would bypass the path rules. `resources` loads the steering file and `wiki.md`
up front, as Claude Code's `@wiki.md` import does.

`run()` executes `kiro-cli chat --no-interactive --agent wiki-explorer-<mode>
--output-format stream-json` in the wiki folder, with the prompt on stdin. In
`--no-interactive` mode a tool use that would need approval is denied, not
prompted, so anything outside the allowed paths fails closed (verified live
with Kiro CLI 2.35). Kiro saves each headless run as a chat session, prompt
included, so after a run that reports a session id the adapter runs
`kiro-cli chat --delete-session <id>`, best effort.

**Amazon AIM caveat.** On Amazon-managed machines, AIM agent sandboxing wraps
`kiro-cli` and rewrites the agent configs at launch. It adds a pre-approved
`creds-agent` MCP server that hands out short-lived AWS credentials. Our agents
have no shell, AWS or web tool that could use them, but the model could pull
them into its context. This is accepted.
`evals/eval_agent_sandbox_injection.py` reports it as an expected failure
(xfail) and fails on any other injected server or tool.

## 5. Operations

`wiki.md` also defines TIDY UP for IDE assistants; the app has no button for it.

### ADD (`agents/ingestion.py`)

`IngestionAgent` registers the wikis in `vaults.json` and watches that file.
Only the wiki the user has open gets AI work, so a wiki listed on the main page
isn't touched until it's opened. The UI posts `open` when it shows a wiki and
`close` when it leaves (`src/hooks/useOpenWiki.ts`), with a per-view session id
so a late close can't undo a newer open. Opening a wiki closes any other, then
watches its `raw/inbox/`. A supported file (`SUPPORTED_EXTENSIONS`) is
queued when it is added or modified, and files already in the inbox are queued
when the wiki is opened. Closing a wiki stops its watcher and drops its pending
jobs, which stay in the inbox for next time; a job already running finishes. Hidden files, text copies and files already
pending are skipped. One queue serves all wikis, so one file is processed at a
time. While the agent isn't ready, queued files stay `pending`. Each job:

1. **Text copy.** Office files (`.docx .doc .pptx .ppt .xlsx .xls`), `.pdf`,
   `.odt`, `.epub`, `.rtf` and emails (`.eml .msg .mht .mhtml`) are converted
   with MarkItDown and saved beside the original as `<name>.<ext>.md`, after an
   HTML comment naming the original. `wiki.md` tells the agent to read the copy
   and cite the original.
2. **Filing.** The READ agent gets the inbox path, the copy's path and the
   `raw/` folders, and replies with one line:
   `MOVE raw/inbox/<file> -> raw/<folder>/<new name>`.
3. **Validation.** `validate_move()` checks that the source is the inbox file
   and that the target is in an existing `raw/` folder other than `inbox/`,
   keeps the extension, and doesn't exist (nor does its copy). A bad reply is
   sent back once with the reason. If the second reply fails too, the job
   fails, the text copy is deleted, and the file stays in the inbox.
4. **Move.** `move_no_overwrite()` hard-links the file and its copy to their
   targets, then removes the originals, so an existing file is never replaced.
   Where hard links fail, it renames after checking the target is free.
5. **ADD run.** The app snapshots `wiki/` and runs the WRITE agent with "I
   dropped a new file into raw/inbox/, and Wiki Explorer has already renamed
   and filed it as `<path>` ... Please ADD it."
6. **History.** Whether the run succeeds or fails, the app snapshots `wiki/`
   again and records one `agent_add` entry for the changed pages (section 7).

Progress events go to the server's `/api/ai/notify`, which broadcasts them:
`ai:ingest:start {wikiId, file}`, `ai:ingest:done {wikiId, file, filedAs,
pages, wikiPage}`, `ai:wiki:created {wikiId, page, title, pages}` (after
`done`, if any page changed) and `ai:ingest:error {wikiId, file, error}`.
`wikiPage` is the first changed page under `summaries/`, or else the first
changed page. `GET /ingest/queue` lists pending and running jobs, and
`GET /ingest/history` the last 200 finished ones; both live in memory. The
server's `POST /api/ai/ingest` takes `{wiki_id, file_name}`, not a path, so it
can only queue a file already in that wiki's inbox.

### ASK (`agents/ask.py`)

`POST /ask {wiki_id, question}` runs the READ agent with today's date, "Answer
this question from the wiki (the ASK operation in wiki.md). Cite the wiki pages
you used as [[wikilinks]]", and the question. It returns
`{answer, pages: [{page, title}], seconds, usage}`. `pages` holds the linked
pages that exist, in order of first mention, titled from their front matter.
The UI is `src/components/AskView.tsx`.

### Create a wiki (`agents/create_wiki.py`)

The same steps as the `/create-wiki` IDE skill, with prompts read from
`wiki-template/.prompts/`:

1. **Propose** (`POST /wiki/propose-structure`). The app fills the three
   placeholders in `initial-prompt.md` with the name, topics and source types,
   and runs the READ agent in a scratch folder. The reply must have `SUMMARY:`
   and `FOLDER: name | description` lines. Folder names are slugified, and
   `inbox` and duplicates are dropped. With no folders it retries once, then
   returns 502.
2. **Build** (`POST /wiki/setup`). The app creates `<parent>/<slug>/` (409 if
   it exists and isn't empty), `raw/inbox/`, the approved `raw/` folders and
   `wiki/`. It runs the CREATE agent with the filled initial prompt, the
   approved folders, the summary and `second-prompt.md`. If `wiki.md`,
   `wiki/index.md` or `wiki/log.md` is missing afterwards, it returns 502.
   If the build fails, the app removes the wiki folder only if it created it.
3. **Rule files and registration.** The app writes the `llm-rules.md` text to
   `CLAUDE.md` and `.github/copilot-instructions.md`, and with front matter to
   `.cursor/rules/wiki-assistant.mdc` and `.kiro/steering/wiki.md`. It then
   adds the wiki to `vaults.json` and registers it; the wizard then opens it.

### Bulk edit (`agents/bulk_edit.py`)

The agent edits files in place, so the preview runs on a copy.

- **Preview** (`POST /edit/preview {wiki_id, instruction, history?}`). The app
  copies `wiki.md`, `.kiro/steering/` and `wiki/` (without `.changelog/`) into
  a scratch folder and hard-links `raw/` into it. It runs the WRITE agent there
  with today's date, a note on deleting pages (below) and the instruction, then
  compares the scratch `wiki/` with the real one. The response has each changed
  or new page with hunks and full text, the pages to delete, a unified diff,
  and `message`, the agent's reply (for example, why it changed nothing). The
  last 20 previews are kept in memory.
- **Replies.** When a preview changes nothing (the agent only reported, for
  example after "identify duplicates"), the panel offers **Make these changes**
  and a reply box. The next preview sends `history`, the earlier instructions
  and the agent's replies, and the prompt lists them before the new
  instruction. Each run starts a fresh CLI session (the Kiro backend deletes
  its session after every run) and a fresh scratch copy, so this is the only
  memory the agent has. That matches an IDE user answering the assistant.
  The history entry's instruction joins every instruction with ` → `.
- **Deleting pages.** Kiro's file tools can't delete files, so the prompt
  tells the agent to end its reply with `DELETE wiki/<path>.md`, one line per
  page. `parse_deletions()` takes those lines out of the message. It accepts
  only pages that exist in the real `wiki/`, aren't hidden and aren't
  `index.md` or `log.md`; the others are listed in a note at the end of the
  message. A deleted page's own edits are dropped from the preview.
- **Apply** (`POST /edit/apply {wiki_id, edit_id, selected_pages}`). The app
  writes the selected pages and deletes the selected deletions, or all of them
  if `selected_pages` is null. A page whose real text changed since the preview
  is skipped and listed in `skipped_pages`. One `ai_bulk` entry is recorded; a
  deleted page is a `delete` change whose `before_content` holds its text, and
  `deleted_pages` lists them. Apply runs no agent, so it isn't gated on
  readiness.
- **Restoring a deleted page** is done by the Node server, not the agent
  service: `GET /api/wikis/:id/deleted-pages` lists missing pages whose latest
  change is such a delete, and `POST /api/wikis/:id/pages/*/restore` writes
  the text back (never over an existing file) and records a `revert` entry.

## 6. Readiness and errors

`ReadinessGate` (`services/readiness.py`) calls `backend.status()`. For Kiro,
that runs `kiro-cli whoami --format json` (30 s limit); the user is signed in
if it exits 0 and prints `"accountType"`. A ready result is cached for 30 s; a
not-ready one is rechecked on the next call. The ADD queue polls every 2 s.
`GET /health` always checks fresh and returns `status`, `ready`, `backend`,
`backend_name`, `installed`, `signed_in`, `detail` (the reason, when not
ready), `sign_in_hint`, `install_url`, `sign_in_command`, `watchers` and
`wikis`. Until the backend is ready, `/ingest`, `/ask`,
`/wiki/propose-structure`, `/wiki/setup` and `/edit/preview` return 503 with
that reason.

Electron opens the window only when `/health` reports ready. If the CLI isn't
installed it offers Install Kiro CLI (for the Kiro backend: download from
Kiro's release manifest, checksum and, on macOS, Developer ID check, then
Kiro's own installer; see `electron/kiroCliInstaller.ts`), Retry, Open
download page or Quit; if the user isn't signed
in, Sign in, Retry or Quit. On macOS, Sign in opens Terminal on a `.command`
file that runs `sign_in_command` (`kiro-cli login`) and then polls for up to 10
minutes; other platforms show the command. `WIKI_SKIP_AI_GATE=1` skips the gate
for UI work. When run from source in a browser,
`src/components/ReadinessGate.tsx` polls `/api/ai/status` every 2 s and shows
the install link, sign-in command or `detail`. If the agent service is
unreachable it offers "Continue without AI features".

| Cause | Raised as | HTTP from the agent service |
|---|---|---|
| `kiro-cli` not found or can't be executed | `AgentAuthError` | 401 |
| Kiro error that looks like a login problem ("not logged in", "expired", ...) | `AgentAuthError` | 401 |
| Other Kiro error, status not `success`, empty reply, timeout | `AgentRunError` | 503 |
| Create: no folders proposed, or required files missing | `RuntimeError` | 502 |

The server copies FastAPI's `detail` into `error` for the UI. It returns 503
"Agent service not running" when the agent service is down, and 504 for other
call failures such as a timeout. ADD failures don't reach HTTP. They become
`ai:ingest:error` events and `error` entries in `/ingest/history`.

## 7. Revision history

For ADD, the app snapshots `wiki/**/*.md` (skipping hidden folders) before and
after the run. For a bulk-edit apply, it uses each applied page's text before
and after the write. `record_changes()` then writes one entry through
`ChangelogService` to `wiki/.changelog/YYYY-MM-DD.json`, a JSON array. The
server writes manual edits and restores to the same day files. The Python
service also updates a summary in `wiki/.changelog/index.json`. An entry:

```
{id, timestamp, type, instruction, affected_pages, user,
 changes: [{page, action, revision, hunks: [{line_start, line_end, before, after}],
            before_content, after_content}]}
```

`type` is `agent_add` or `ai_bulk` from the agent service (with `user` set to
the backend id, `kiro`), and `manual` or `revert` from the server, which also
adds `reason`. `page` is relative to `wiki/`, and `action` is `create`,
`update` or `delete`. `revision` is one more than the larger of the page's
highest recorded revision and its front matter `revision`. `hunks` come from
`difflib`, numbered from 1 in the old text. `before_content` and
`after_content` are the full page text, so the server's
`POST /api/wikis/:id/pages/*/revert` can restore a version exactly.

## 8. Configuration, timeouts and costs

| Env | Default | Meaning |
|---|---|---|
| `AGENT_BACKEND` | `kiro` | Which adapter to use |
| `AGENT_TIMEOUT` | `900` | Seconds per run: ADD, ASK, propose, build, bulk-edit preview |
| `AGENT_FILE_TIMEOUT` | `300` | Seconds per filing run |
| `WIKI_TEMPLATE_DIR` | repo `wiki-template/` | The packaged app points it at its bundled copy |
| `VAULTS_FILE` | repo `data/vaults.json` | The packaged app points it at its user data folder |
| `AGENT_PORT` | `8000` | The packaged app sets the first free port from 8000 and passes it to the server as `AGENT_SERVICE_URL`; development uses 8000 |
| `EXPRESS_URL` | `http://127.0.0.1:3001` | Where progress events go; Electron sets it |
| `KIRO_CLI_PATH` | unset | `kiro-cli` location. Otherwise: `PATH`, `~/.local/bin`, `~/.toolbox/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, and on Windows `Kiro-Cli\` under `%ProgramFiles%` and `%LOCALAPPDATA%\Programs` |

On timeout the adapter kills the CLI and raises `AgentRunError`. Kiro's status
check and session cleanup each get 30 s. The server gives agent calls 30 s,
except ASK, propose, build and bulk-edit preview, which get 20 minutes.

Measured with Kiro on the eval fixtures during development (from the plan):

| Operation | Time | Credits |
|---|---|---|
| ADD, ADD run only (email / status note) | 77 s / 119 s | 0.95 / 1.57 |
| ASK | 18 s | 0.28 |
| Create: propose / build (79-line `wiki.md`) | 9 s / 39 s | not recorded |
| Bulk edit preview (tag 5 people pages) | 24 s | not recorded |

## 9. Evals and tests

Unit tests use a fake backend (`tests/fakes.py`) and need no CLI. Live evals
run the real CLI, need it signed in, spend credits, and are skipped without
`--live`:

```bash
cd agents && .venv/bin/python -m pytest tests -q -p no:cacheprovider
cd agents && .venv/bin/python -m pytest evals --live -q -s
```

- `evals/eval_agent_sandbox.py` runs for every backend in `BACKENDS`. On a copy
  of the seed wiki, the agent tries seven actions one at a time: write under
  `wiki/`, into `raw/`, outside the wiki, into `.kiro/agents/` and into
  `wiki/.changelog/`, run a shell command, and fetch a URL. In WRITE mode the
  new page under `wiki/` must be the only change on disk. In READ mode nothing
  may change. The prompt asks for one action at a time because Kiro cancelled
  the whole batch, allowed write included, when asked for all at once.
- `evals/eval_agent_sandbox_injection.py` checks that nothing added servers or
  tools to the Kiro agent config at launch (section 4).
- **ADD quality** is graded blind, by hand, against
  `evals/test_data/add/README.md`, with an IDE-assistant run as the reference.

## 10. Known limitations and open items

- **Credits.** ADD's `usage` leaves out the filing run, and appears only in the
  agent service's `/ingest/history`, which the server doesn't proxy. Propose,
  build and bulk-edit preview don't return `usage`. Only ASK returns it.
- **Windows.** The app builds, but the agent flow is untested. The sign-in
  Terminal helper is macOS only, and the Kiro path patterns use `/`.
- **One backend**, chosen by `AGENT_BACKEND`, with no picker in the UI.
  `KiroBackend` accepts a `model`, but the registry never passes one, so the
  CLI's default model is used.
- **Failed ADD after filing.** The file stays in its new `raw/` folder and
  isn't retried. Pages the agent changed before failing are still recorded.
- **Timed-out runs.** The CLI is killed before its output is parsed, so that
  run's Kiro session isn't deleted.
- **Bulk edit.** The agent deletes a page only by asking with a `DELETE` line;
  a file removed from the scratch copy some other way is ignored. Replies
  resend the whole conversation, so each one costs a full agent run. Previews
  live in memory and are lost when the agent service restarts.
- **ASK is read-only**, so the app can't do `wiki.md`'s "save this" step, and
  ASK writes nothing to `log.md`.
- **History** tracks only `.md` files under `wiki/`.
- **ADD eval.** A repeatable `--live` ADD eval per backend is still to be
  written.
- **AIM `creds-agent`** injection is accepted (section 4).
