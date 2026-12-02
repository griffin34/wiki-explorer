# Wiki Explorer API Reference

This document describes the REST API and WebSocket events of Wiki Explorer.

## Architecture Overview

Wiki Explorer runs two backend services:

| Service | Port | Technology | Purpose |
|---------|------|------------|---------|
| **Express Server** | 3001 | Node.js/Express | Wikis, pages, history, sources, WebSocket events. The UI calls only this service. |
| **Agent Service** | 8000 | Python/FastAPI | Runs the agent CLI (Kiro CLI) headlessly in the wiki folder for ADD, ASK, create-wiki and bulk edit. |

The Express server forwards the `/api/ai/*` routes to the agent service. Both services listen on `127.0.0.1` only (see [Access Rules](#access-rules)).

Request and response bodies are JSON unless noted. JSON request bodies to the Express server are limited to 100 kB (the `express.json()` default); larger ones get `413`.

---

## Express Server (Port 3001)

Base URL: `http://localhost:3001`

The port comes from the `PORT` environment variable (default `3001`). The packaged Electron app uses the first free port from 3001 up.

### Endpoint Summary

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/wikis` | List registered wikis |
| POST | `/api/wikis` | Add a folder, or create a folder from the wiki template |
| DELETE | `/api/wikis/:id` | Remove a wiki from the registry |
| GET | `/api/wikis/:id/wiki` | List pages |
| GET | `/api/wikis/:id/wiki/*` | Get one page |
| PUT | `/api/wikis/:id/pages/*` | Save a manual page edit |
| GET | `/api/wikis/:id/pages/*/history` | Page revision history |
| POST | `/api/wikis/:id/pages/*/revert` | Restore a page version |
| GET | `/api/wikis/:id/deleted-pages` | Deleted pages that can be restored |
| POST | `/api/wikis/:id/pages/*/restore` | Restore a deleted page |
| GET | `/api/wikis/:id/graph` | Graph nodes and links |
| GET | `/api/wikis/:id/search` | Keyword search (no AI) |
| GET | `/api/wikis/:id/raw` | List source files under `raw/` |
| POST | `/api/wikis/:id/raw/upload` | Upload files to `raw/inbox/` |
| POST | `/api/wikis/:id/raw/text` | Save pasted text to `raw/inbox/` |
| GET | `/api/wikis/:id/log` | Activity log entries |
| GET | `/api/detect-ides` | Detect installed IDEs |
| POST | `/api/open-in-ide` | Open a folder in an IDE |
| GET | `/api/pick-folder` | Native folder picker |
| GET | `/api/ai/status` | Agent service readiness |
| POST | `/api/ai/ingest` | Queue an inbox file for ADD |
| GET | `/api/ai/queue` | ADD queue |
| POST | `/api/ai/ask` | Ask the wiki a question |
| POST | `/api/ai/wiki/propose-structure` | Create a wiki, step 1: propose `raw/` folders |
| POST | `/api/ai/wiki/setup` | Create a wiki, step 2: build and register it |
| POST | `/api/ai/edit/preview` | Preview a bulk AI edit |
| POST | `/api/ai/edit/apply` | Apply a previewed bulk AI edit |
| GET | `/api/ai/edit/history` | History entries for a wiki |
| POST | `/api/ai/notify` | Broadcast an event to WebSocket clients (used by the agent service) |
| WS | `/ws` | File and AI events |

Every `/api/wikis/:id/...` route returns `404 {"error": "Wiki not found"}` when `id` isn't registered.

---

### Wiki Management

#### GET /api/wikis

List all registered wikis with stats. The registry is `vaults.json` in the data folder (`data/` when run from source, `WIKI_DATA_DIR` if set).

**Response:**
```json
[
  {
    "id": "a1b2c3d4",
    "name": "My Research Wiki",
    "path": "/Users/me/wikis/research",
    "color": "#89b4fa",
    "createdAt": "2026-10-01",
    "mode": "wiki",
    "stats": {
      "pageCount": 42,
      "sourceCount": 15,
      "lastActivity": "2026-10-29"
    }
  }
]
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Wiki identifier |
| `name` | string | Display name |
| `path` | string | Absolute path of the registered folder |
| `color` | string | Hex color for the UI |
| `createdAt` | string | Date the wiki was added (YYYY-MM-DD) |
| `mode` | string | `"wiki"` when the folder, or a subfolder one level down, has `raw/` or `wiki/`. Otherwise `"folder"` (a plain markdown folder). |
| `stats.pageCount` | number | Markdown files under `wiki/` (wiki mode) or in the folder (folder mode) |
| `stats.sourceCount` | number | Files under `raw/`, counting `raw/inbox/` and the filed folders, without text copies or hidden files. `0` in folder mode. |
| `stats.lastActivity` | string | Modification date of `wiki/log.md`, or `createdAt` if there is no log |

**curl:**
```bash
curl http://localhost:3001/api/wikis
```

---

#### POST /api/wikis

Register an existing folder, or create a new folder and copy the wiki template into it.

**Request Body:**
```json
{
  "name": "My Wiki",
  "wikiPath": "/Users/me/wikis",
  "color": "#89b4fa",
  "create": true
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | ✓ | Display name |
| `wikiPath` | string | ✓ | Folder to register, or the parent folder if `create: true` |
| `color` | string | | Hex color (default `#89b4fa`) |
| `create` | boolean | | If `true`, creates `{wikiPath}/{slug}` and copies the wiki template (`wiki-template/`, or `WIKI_TEMPLATE_DIR`) into it |

`slug` is the name in lowercase, with each run of characters other than `a-z` and `0-9` replaced by `-` and any leading or trailing `-` removed. Creating the folder does not build the wiki: that is done by the `/create-wiki` IDE skill or by [`POST /api/ai/wiki/setup`](#post-apiaiwikisetup), which also registers the wiki.

After saving, the server registers the wiki with the agent service (`POST /wikis/{id}/register`). It doesn't wait for or report the result. The agent does no AI work on the wiki until it's [opened](#post-apiaiwikisidopen-and-close).

**Response:**
```json
{
  "id": "a1b2c3d4",
  "name": "My Wiki",
  "path": "/Users/me/wikis/my-wiki",
  "color": "#89b4fa",
  "createdAt": "2026-10-29",
  "stats": {
    "pageCount": 0,
    "sourceCount": 0,
    "lastActivity": "2026-10-29"
  }
}
```

**Error Responses:**
- `400` `name and wikiPath are required`
- `400` `Path does not exist: <path>` (when `create` isn't `true`)

**curl:**
```bash
# Add an existing folder
curl -X POST http://localhost:3001/api/wikis \
  -H "Content-Type: application/json" \
  -d '{"name": "My Wiki", "wikiPath": "/path/to/existing/wiki"}'

# Create a folder from the template
curl -X POST http://localhost:3001/api/wikis \
  -H "Content-Type: application/json" \
  -d '{"name": "New Wiki", "wikiPath": "/path/to/parent", "create": true}'
```

---

#### DELETE /api/wikis/:id

Remove a wiki from the registry. Files are not deleted. The server also tells the agent service to unregister the wiki (`DELETE /wikis/{id}`).

**Parameters:**
| Name | In | Description |
|------|-----|-------------|
| `id` | path | Wiki ID |

**Response** (also for an unknown ID):
```json
{ "ok": true }
```

**curl:**
```bash
curl -X DELETE http://localhost:3001/api/wikis/a1b2c3d4
```

---

### Wiki Pages

#### GET /api/wikis/:id/wiki

List all markdown pages: every `.md` file under `wiki/` in wiki mode, or in the folder in folder mode. Files and folders whose names start with `.` are skipped.

**Parameters:**
| Name | In | Description |
|------|-----|-------------|
| `id` | path | Wiki ID |

**Response:**
```json
[
  {
    "id": "people/dana-reyes",
    "title": "Dana Reyes",
    "type": "person",
    "tags": [],
    "sources": 1,
    "created": "2026-10-20T00:00:00.000Z",
    "updated": "2026-10-20T00:00:00.000Z",
    "links": ["projects/platform-migration"],
    "wordCount": 8,
    "excerpt": "Director of Platform. Leads [[projects/platform-migration]]."
  }
]
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Page path relative to `wiki/` (or the folder), without `.md` |
| `title` | string | Frontmatter `title`, or the file name |
| `type` | string | Frontmatter `type` (free-form), or `"page"` |
| `tags` | string[] | Frontmatter `tags`, as a list or a comma-separated string |
| `sources` | number | Length of the frontmatter `sources` list. Older pages that store a number return that number. |
| `created` | string | Frontmatter `created`, or `""` |
| `updated` | string | Frontmatter `updated`, or `""` |
| `links` | string[] | Outgoing `[[wikilinks]]`, without duplicates |
| `wordCount` | number | Words in the body |
| `excerpt` | string | First 160 characters of the body, with heading lines removed |

Frontmatter is parsed as YAML, so an unquoted date such as `created: 2026-10-20` comes back as an ISO timestamp (`"2026-10-20T00:00:00.000Z"`). A quoted date comes back as written.

**curl:**
```bash
curl http://localhost:3001/api/wikis/a1b2c3d4/wiki
```

---

#### GET /api/wikis/:id/wiki/:pageId

Get one page.

**Parameters:**
| Name | In | Description |
|------|-----|-------------|
| `id` | path | Wiki ID |
| `pageId` | path | Page path without `.md` (e.g. `people/dana-reyes`) |

**Response:**
```json
{
  "id": "people/dana-reyes",
  "frontmatter": {
    "title": "Dana Reyes",
    "type": "person",
    "sources": ["raw/emails/2026-10-20-offsite.eml"],
    "created": "2026-10-20T00:00:00.000Z",
    "updated": "2026-10-20T00:00:00.000Z"
  },
  "content": "# Dana Reyes\n\nDirector of Platform. Leads [[projects/platform-migration]].\n",
  "links": ["projects/platform-migration"],
  "backlinks": ["index", "summaries/2026-10-20-offsite"]
}
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Page path |
| `frontmatter` | object | YAML frontmatter as an object (dates as above) |
| `content` | string | Page body without the frontmatter |
| `links` | string[] | Outgoing wikilinks |
| `backlinks` | string[] | Pages that link to this page by its full path or its file name. Always `[]` in folder mode. |

**Error Responses:**
- `400` `Invalid page path`
- `404` `Page not found`

**curl:**
```bash
curl http://localhost:3001/api/wikis/a1b2c3d4/wiki/people/dana-reyes
```

---

### Page Editing and History

The history of every page is kept in `wiki/.changelog/YYYY-MM-DD.json`, one file per day (UTC), each an array of entries. The server writes `manual` and `revert` entries. The agent service writes `agent_add` entries (ADD) and `ai_bulk` entries (bulk AI edit). Each change stores the page's full text before and after, so a version can be restored exactly. Entries written by older versions of the app don't have the full text.

In these routes `:pageId` (the `*` in the route) is the page ID without `.md`, for example `people/dana-reyes`. The UI URL-encodes it (`people%2Fdana-reyes`).

#### PUT /api/wikis/:id/pages/:pageId

Save a manual edit. The new body replaces the page's body. The frontmatter is kept exactly as written, except that `updated:` is set to today's date (UTC), or added if missing. A page without frontmatter is replaced by `content` and gets no frontmatter.

**Request Body:**
```json
{
  "content": "# Dana Reyes\n\nVP of Platform.\n",
  "reason": "promotion"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `content` | string | ✓ | New page body, without frontmatter |
| `reason` | string | | Note stored in the history entry |

The server records a `manual` history entry, then writes the file.

**Response:**
```json
{
  "success": true,
  "revision": 2,
  "updated": "2026-10-29",
  "changelogId": "edit_3f9a1c2b"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `revision` | number | The page's new revision number: one more than the highest recorded for it (or than an old `revision:` frontmatter value) |
| `updated` | string | The date written to `updated:` |
| `changelogId` | string | ID of the new history entry |

If the resulting file is identical to the current one, nothing is written or recorded and the response is:
```json
{ "success": true, "unchanged": true, "updated": "2026-10-29" }
```

**Error Responses:**
- `400` `Invalid page path`
- `400` `content is required`
- `404` `Page not found`
- `500` unexpected error

**curl:**
```bash
curl -X PUT http://localhost:3001/api/wikis/a1b2c3d4/pages/people%2Fdana-reyes \
  -H "Content-Type: application/json" \
  -d '{"content": "# Dana Reyes\n\nVP of Platform.\n", "reason": "promotion"}'
```

---

#### GET /api/wikis/:id/pages/:pageId/history

The page's revisions from all history files, newest first.

**Parameters:**
| Name | In | Description |
|------|-----|-------------|
| `id` | path | Wiki ID |
| `pageId` | path | Page path without `.md` |
| `limit` | query | Maximum revisions (default `50`) |

**Response:**
```json
{
  "revisions": [
    {
      "id": "edit_3f9a1c2b",
      "timestamp": "2026-10-29T15:04:12.345Z",
      "type": "manual",
      "action": "update",
      "reason": "promotion",
      "revision": 2,
      "hunks": [
        { "line_start": 7, "line_end": 7, "before": "updated: 2026-10-20", "after": "updated: 2026-10-29" },
        { "line_start": 11, "line_end": 11, "before": "Director of Platform.", "after": "VP of Platform." }
      ],
      "restorable": true
    },
    {
      "id": "agent_add_5d2e8f10",
      "timestamp": "2026-10-21T10:00:00.412093+00:00",
      "type": "agent_add",
      "action": "create",
      "instruction": "ADD raw/emails/2026-10-20-offsite.eml",
      "revision": 1,
      "hunks": [
        { "line_start": 1, "line_end": 1, "before": "", "after": "---\ntitle: Dana Reyes\ntype: person\nsources:\n  - raw/emails/2026-10-20-offsite.eml\ncreated: 2026-10-20\nupdated: 2026-10-20\n---\n# Dana Reyes\n\nDirector of Platform." }
      ],
      "restorable": true
    }
  ]
}
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | History entry ID. Pass it to `revert` as `revision_id`. |
| `timestamp` | string | ISO 8601 time of the change |
| `type` | string | `manual`, `revert`, `agent_add` or `ai_bulk` |
| `action` | string | `create`, `update` or `delete`. Missing in some older entries. |
| `reason` | string | Set on `manual` (if given) and `revert` entries |
| `instruction` | string | Set on `agent_add` (`ADD <filed source>`) and `ai_bulk` (the user's instruction) entries |
| `revision` | number | The page's revision number after this change |
| `hunks` | array | Changed line ranges, numbered from 1 in the text before the change: `{line_start, line_end, before, after}` |
| `restorable` | boolean | `true` when the entry stored the page's full text after the change. `false` for older entries and for changes that deleted the page. |

Fields with no value are left out.

**Error Responses:**
- `400` `Invalid page path`
- `500` unexpected error

**curl:**
```bash
curl http://localhost:3001/api/wikis/a1b2c3d4/pages/people%2Fdana-reyes/history
```

---

#### POST /api/wikis/:id/pages/:pageId/revert

Restore the page to its full text right after a recorded change (`after_content`). If that text has frontmatter, `updated:` is set to today. The server records a `revert` entry with the reason `Restored the version from <date> (revision <n>)`.

**Request Body:**
```json
{ "revision_id": "agent_add_5d2e8f10" }
```

**Response:**
```json
{
  "success": true,
  "revision": 3,
  "updated": "2026-10-29",
  "revertedTo": "agent_add_5d2e8f10",
  "changelogId": "revert_8b7c6d5e"
}
```

**Error Responses:**
- `400` `Invalid page path`
- `400` `revision_id is required`
- `404` `Revision <id> not found for this page`
- `409` `This version was recorded by an older version of the app and cannot be restored exactly.` (the entry has no `after_content`, so `restorable` is `false`)
- `404` `Page not found` (the page file no longer exists)
- `500` unexpected error

**curl:**
```bash
curl -X POST http://localhost:3001/api/wikis/a1b2c3d4/pages/people%2Fdana-reyes/revert \
  -H "Content-Type: application/json" \
  -d '{"revision_id": "agent_add_5d2e8f10"}'
```

---

#### GET /api/wikis/:id/deleted-pages

Pages that can be restored: the page file is missing, the page's latest history change is a `delete`, and that change kept the page's text (`before_content`). AI Edit is the only part of the app that deletes pages. Newest deletion first.

**Response:**
```json
{
  "pages": [
    {
      "page": "people/marcus.md",
      "slug": "people/marcus",
      "deleted_at": "2026-11-02T10:00:00.000000+00:00",
      "entry_id": "ai_bulk_3f9a2c1b",
      "instruction": "identify duplicates → Make the changes you suggested."
    }
  ]
}
```

| Field | Type | Description |
|-------|------|-------------|
| `page` | string | Page file relative to `wiki/` |
| `slug` | string | Page ID for page routes |
| `deleted_at` | string | Timestamp of the history entry that deleted it |
| `entry_id` | string | That history entry |
| `instruction` | string | The entry's instruction (or edit reason), if any |

---

#### POST /api/wikis/:id/pages/:pageId/restore

Recreate a deleted page with the text it had when it was deleted. If that text has frontmatter, `updated:` is set to today. The server records a `revert` entry with `action: "create"` and the reason `Restored the page deleted on <date>`. It never overwrites a file.

**Response:**
```json
{
  "success": true,
  "slug": "people/marcus",
  "revision": 3,
  "updated": "2026-11-02",
  "changelogId": "revert_1a2b3c4d"
}
```

**Error Responses:**
- `400` `Invalid page path`
- `404` `No deleted version of this page was found.`
- `409` `A page with this name exists, so there is nothing to restore.`
- `500` unexpected error

**curl:**
```bash
curl -X POST http://localhost:3001/api/wikis/a1b2c3d4/pages/people%2Fmarcus/restore
```

---

### Graph

#### GET /api/wikis/:id/graph

Nodes and links for the graph view, built from the pages under `wiki/`. Empty in folder mode.

**Parameters:**
| Name | In | Description |
|------|-----|-------------|
| `id` | path | Wiki ID |

**Response:**
```json
{
  "nodes": [
    {
      "id": "index",
      "title": "Index",
      "type": "index",
      "tags": [],
      "linkCount": 15,
      "wordCount": 120
    },
    {
      "id": "people/dana-reyes",
      "title": "Dana Reyes",
      "type": "person",
      "tags": [],
      "linkCount": 6,
      "wordCount": 87
    }
  ],
  "links": [
    { "source": "index", "target": "people/dana-reyes" },
    { "source": "projects/platform-migration", "target": "people/dana-reyes" }
  ]
}
```

| Field | Type | Description |
|-------|------|-------------|
| `nodes[].id` | string | Page path |
| `nodes[].title` | string | Display title |
| `nodes[].type` | string | Frontmatter `type` (free-form), or `"page"` |
| `nodes[].tags` | string[] | Tags |
| `nodes[].linkCount` | number | Outgoing wikilinks plus resolved incoming links |
| `nodes[].wordCount` | number | Word count |
| `links[].source` | string | Source page ID |
| `links[].target` | string | Target page ID |

A link resolves to the page with that exact ID, or else to a page whose file name matches (`[[dana-reyes]]` finds `people/dana-reyes`). Links that don't resolve are left out.

**curl:**
```bash
curl http://localhost:3001/api/wikis/a1b2c3d4/graph
```

---

### Search

#### GET /api/wikis/:id/search

Case-insensitive keyword search across page titles and bodies. No AI is involved; for questions, use [`POST /api/ai/ask`](#post-apiaiask).

**Parameters:**
| Name | In | Description |
|------|-----|-------------|
| `id` | path | Wiki ID |
| `q` | query | Search text. An empty `q` returns `[]`. |

**Response:**
```json
[
  {
    "id": "summaries/2026-10-20-offsite",
    "title": "Q3 Offsite",
    "type": "summary",
    "excerpt": "...agreed the budget for the platform migration and moved the launch to...",
    "score": 3
  }
]
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Page path |
| `title` | string | Page title |
| `type` | string | Page type |
| `excerpt` | string | About 200 characters of the body, starting 60 characters before the first match (or at the start if only the title matches), between `...` |
| `score` | number | 10 if the title contains `q`, 20 more if it equals `q`, plus 1 per match in the body |

Results are sorted by score, highest first, and limited to 20.

**curl:**
```bash
curl "http://localhost:3001/api/wikis/a1b2c3d4/search?q=budget"
```

---

### Raw Sources

#### GET /api/wikis/:id/raw

List the source files under `raw/`: the inbox and every filed folder, walked recursively. Hidden files and the text copies the agent service makes (`<name>.<ext>.md` beside a `.pdf`, `.docx`, `.doc`, `.pptx`, `.ppt`, `.xlsx`, `.xls`, `.odt`, `.epub`, `.rtf`, `.eml`, `.msg`, `.mht` or `.mhtml` file) are left out. A plain `.md` source is listed.

**Parameters:**
| Name | In | Description |
|------|-----|-------------|
| `id` | path | Wiki ID |

**Response:**
```json
{
  "files": [
    {
      "path": "emails/2026-10-20-offsite.eml",
      "name": "2026-10-20-offsite.eml",
      "size": 18342,
      "modified": "2026-10-21T10:00:00.000Z"
    },
    {
      "path": "inbox/q3-plan.pdf",
      "name": "q3-plan.pdf",
      "size": 245760,
      "modified": "2026-10-29T14:30:00.000Z"
    }
  ],
  "inboxExists": true
}
```

| Field | Type | Description |
|-------|------|-------------|
| `files[].path` | string | Path relative to `raw/` |
| `files[].name` | string | File name |
| `files[].size` | number | Size in bytes |
| `files[].modified` | string | ISO 8601 modification time |
| `inboxExists` | boolean | Whether `raw/inbox/` exists. `false` in folder mode, where `files` is `[]`. |

**curl:**
```bash
curl http://localhost:3001/api/wikis/a1b2c3d4/raw
```

---

#### POST /api/wikis/:id/raw/upload

Upload files to `raw/inbox/`. If the wiki is open, the agent service sees each new file and queues it for ADD. Otherwise the files wait in the inbox until the wiki is opened.

**Parameters:**
| Name | In | Description |
|------|-----|-------------|
| `id` | path | Wiki ID |

**Request:** `multipart/form-data` with field `files`

**Limits:**
- Max file size: 50 MB
- Max files per request: 20
- Allowed extensions: `.md`, `.txt`, `.pdf`, `.doc`, `.docx`, `.ppt`, `.pptx`, `.xls`, `.xlsx`, `.csv`, `.json`, `.html`, `.htm`, `.xml`, `.rst`, `.rtf`, `.odt`, `.epub`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.eml`, `.msg`, `.mht`, `.mhtml`

Images (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`) are accepted, but the agent service doesn't queue them for ADD.

Each file is saved under its original name, with characters other than letters, digits, `.`, `_` and `-` replaced by `_`.

**Response:**
```json
{
  "uploaded": [
    {
      "name": "q3-plan.pdf",
      "path": "inbox/q3-plan.pdf",
      "size": 245760
    }
  ]
}
```

`name` is the original file name and `path` is the saved path relative to `raw/`.

**Error Responses:**
- `400` `No raw/inbox/ folder found. Run /create-wiki in your IDE to set up the wiki structure.`
- `400` `Error: File type not allowed: <ext>`
- `400` `File too large (max 50MB)` or `Too many files (max 20)`

**curl:**
```bash
curl -X POST http://localhost:3001/api/wikis/a1b2c3d4/raw/upload \
  -F "files=@q3-plan.pdf" \
  -F "files=@notes.md"
```

---

#### POST /api/wikis/:id/raw/text

Save text as a markdown file in `raw/inbox/`. A file with the same name is overwritten.

**Parameters:**
| Name | In | Description |
|------|-----|-------------|
| `id` | path | Wiki ID |

**Request Body:**
```json
{
  "filename": "my-notes",
  "content": "# My Notes\n\nSome content here..."
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `filename` | string | | File name. Characters other than letters, digits, `.`, `_` and `-` become `_`, and `.md` is added if missing. Default `note-<milliseconds since epoch>.md`. |
| `content` | string | ✓ | Text to save. Must not be blank. |

**Response:**
```json
{
  "name": "my-notes.md",
  "path": "my-notes.md",
  "size": 32
}
```

`path` is the file name only. `size` is in bytes.

**Error Responses:**
- `400` `No raw/inbox/ folder found. Run /create-wiki in your IDE to set up the wiki structure.`
- `400` `content is required`

**curl:**
```bash
curl -X POST http://localhost:3001/api/wikis/a1b2c3d4/raw/text \
  -H "Content-Type: application/json" \
  -d '{"filename": "quick-note", "content": "# Quick Note\n\nRemember this."}'
```

---

### Activity Log

#### GET /api/wikis/:id/log

Entries from `wiki/log.md`, in file order. Each entry starts at a line beginning with `## [`. The template writes headers as `## [YYYY-MM-DD] operation | Title`, where operation is `init`, `add`, `ask`, `tidy` or `edit`. The server returns the header text as written and doesn't check the operation. Text before the first `## [` line, if any, comes back as an entry too. Returns `[]` if there is no log.

**Parameters:**
| Name | In | Description |
|------|-----|-------------|
| `id` | path | Wiki ID |

**Response:**
```json
[
  {
    "header": "[2026-10-01] init | Wiki created",
    "body": "Created [[index]] and this log."
  },
  {
    "header": "[2026-10-21] add | Q3 offsite email",
    "body": "- Filed raw/emails/2026-10-20-offsite.eml\n- Created [[summaries/2026-10-20-offsite]] and [[people/dana-reyes]]"
  }
]
```

**curl:**
```bash
curl http://localhost:3001/api/wikis/a1b2c3d4/log
```

---

### IDE Integration

#### GET /api/detect-ides

Detect installed IDEs and editors.

**Response:**
```json
[
  { "id": "cursor", "name": "Cursor" },
  { "id": "vscode", "name": "VS Code" },
  { "id": "webstorm", "name": "WebStorm" }
]
```

Supported IDs: `cursor`, `vscode`, `windsurf`, `intellij`, `webstorm`, `pycharm`

**curl:**
```bash
curl http://localhost:3001/api/detect-ides
```

---

#### POST /api/open-in-ide

Open a folder in an IDE.

**Request Body:**
```json
{
  "ide": "cursor",
  "path": "/Users/me/wikis/research"
}
```

**Response:**
```json
{ "ok": true }
```

**Error Responses:**
- `400` `ide and path are required`
- `400` `Invalid folder path`
- `400` `Unknown IDE: <ide>`
- `500` the IDE failed to launch

**curl:**
```bash
curl -X POST http://localhost:3001/api/open-in-ide \
  -H "Content-Type: application/json" \
  -d '{"ide": "cursor", "path": "/Users/me/wikis/research"}'
```

---

#### GET /api/pick-folder

Open the operating system's folder picker on the machine running the server.

**Response:**
```json
{ "path": "/Users/me/Documents/selected-folder" }
```

**Error Responses:**
- `400` `cancelled` (the user cancelled) or `No folder selected`
- `500` the picker failed

**curl:**
```bash
curl http://localhost:3001/api/pick-folder
```

---

### AI Routes

These routes forward to the [agent service](#python-agent-service-port-8000) at `AGENT_SERVICE_URL` (default `http://127.0.0.1:8000`) and relay its status code and JSON body. When an error body has a `detail` but no `error`, the server copies the message into `error` (see [Error Handling](#error-handling)).

The server waits up to 20 minutes for `ask`, `wiki/propose-structure`, `wiki/setup` and `edit/preview`, and up to 30 seconds for the other routes. Inside the agent service, one agent run is limited to `AGENT_TIMEOUT` (900 seconds by default).

Routes that run the agent return `503` until the agent CLI is installed and signed in (see [Readiness gating](#readiness-gating)).

#### GET /api/ai/status

The agent service's `/health`, relayed unchanged. The UI's readiness gate and the ADD status indicator use it.

**Response** (signed in):
```json
{
  "status": "ok",
  "ready": true,
  "backend": "kiro",
  "backend_name": "Kiro CLI",
  "installed": true,
  "signed_in": true,
  "detail": "Signed in to Kiro.",
  "sign_in_hint": null,
  "install_url": "https://kiro.dev/cli",
  "sign_in_command": null,
  "watchers": 2,
  "wikis": 3
}
```

**Response** (installed, not signed in):
```json
{
  "status": "unavailable",
  "ready": false,
  "backend": "kiro",
  "backend_name": "Kiro CLI",
  "installed": true,
  "signed_in": false,
  "detail": "Kiro CLI is not signed in. Sign in with `kiro-cli login`.",
  "sign_in_hint": "kiro-cli login",
  "install_url": "https://kiro.dev/cli",
  "sign_in_command": ["/Users/me/.local/bin/kiro-cli", "login"],
  "watchers": 2,
  "wikis": 3
}
```

| Field | Type | Description |
|-------|------|-------------|
| `status` | string | `"ok"` when ready, otherwise `"unavailable"` |
| `ready` | boolean | `true` when the agent CLI is installed and signed in. The UI and Electron wait for this. |
| `backend` | string | Agent backend ID (`"kiro"`; set with `AGENT_BACKEND`) |
| `backend_name` | string | Display name (`"Kiro CLI"`) |
| `installed` | boolean | Whether the CLI was found |
| `signed_in` | boolean | Whether the CLI is signed in |
| `detail` | string | When ready, the backend's status. Otherwise the reason it isn't ready, e.g. `"Kiro CLI is not installed. Install Kiro CLI from https://kiro.dev/cli, then sign in."` |
| `sign_in_hint` | string \| null | What the user should do next, e.g. `"kiro-cli login"`. `null` when signed in. |
| `install_url` | string \| null | Where to get the CLI |
| `sign_in_command` | string[] \| null | Command line (argv) the desktop app runs in a terminal to sign in. `null` when signed in or not installed. |
| `watchers` | number | Wikis whose `raw/inbox/` the agent service is watching |
| `wikis` | number | Wikis registered with the agent service |

If the agent service isn't running or doesn't answer within 30 seconds, the server returns:
```json
{ "status": "unavailable", "error": "Agent service not running" }
```
with status `503`. This route never returns `504`.

**curl:**
```bash
curl http://localhost:3001/api/ai/status
```

---

#### POST /api/ai/ingest

Queue a file that is already in the wiki's `raw/inbox/` for ADD. The wiki must be open (`409` otherwise). The agent service also queues new inbox files on its own, because it watches the open wiki's inbox.

**Request Body:**
```json
{
  "wiki_id": "a1b2c3d4",
  "file_name": "q3-plan.pdf"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `wiki_id` | string | ✓ | Wiki ID |
| `file_name` | string | ✓ | Name of a file in that wiki's `raw/inbox/`. No path separators, and it can't start with `.`. |

The server checks the file, then calls the agent service's `POST /ingest` with the file's full path. A file that is already pending isn't queued twice.

**Response:**
```json
{
  "ok": true,
  "queued": "/Users/me/wikis/research/raw/inbox/q3-plan.pdf"
}
```

ADD runs in the background, one file at a time across all wikis. Progress arrives as [WebSocket events](#agent-events).

**Error Responses:**
- `404` `Wiki not found`
- `400` `No raw/inbox/ folder found. Run /create-wiki in your IDE to set up the wiki structure.`
- `400` `file_name must be the name of a file in raw/inbox/`
- `404` `<file_name> is not in raw/inbox/`
- `503` the agent CLI isn't ready, or the agent service isn't running

**curl:**
```bash
curl -X POST http://localhost:3001/api/ai/ingest \
  -H "Content-Type: application/json" \
  -d '{"wiki_id": "a1b2c3d4", "file_name": "q3-plan.pdf"}'
```

---

#### GET /api/ai/queue

Files waiting for ADD or being processed, across all wikis. Finished files leave the list.

**Response:**
```json
[
  {
    "wiki_id": "a1b2c3d4",
    "file": "/Users/me/wikis/research/raw/inbox/q3-plan.pdf",
    "status": "processing",
    "created_at": "2026-10-29T14:30:00.512344"
  }
]
```

| Field | Type | Description |
|-------|------|-------------|
| `wiki_id` | string | Wiki ID |
| `file` | string | Full path of the file in the inbox |
| `status` | string | `"pending"` (waiting, including while the agent CLI isn't ready) or `"processing"` |
| `created_at` | string | When it was queued (UTC, no time zone suffix) |

**curl:**
```bash
curl http://localhost:3001/api/ai/queue
```

---

#### POST /api/ai/wikis/:id/open and close

Start or stop AI work on a wiki. Only the wiki the user has open gets AI work: its inbox is watched and new sources are added. The UI opens a wiki when it shows it (`src/hooks/useOpenWiki.ts`) and closes it when the user goes back to the wiki list, opens another wiki, or closes the window. Opening a wiki closes any other. A job already running finishes; the closed wiki's queued files stay in its inbox until it's opened again.

**Request Body:**
```json
{ "session": "6f1c2b9e-3d4a-4e0f-9a51-2c7d8b0e1f3a" }
```

`session` identifies the view that opened the wiki (the UI makes a new one each time). A close whose `session` doesn't match the one that opened the wiki is ignored, so a close that arrives late doesn't undo a newer open.

**Response:**
```json
{ "ok": true, "open": "a1b2c3d4" }
```

`open` is the id of the open wiki after the call, or `null`.

**Error Responses:**
- `404` `Wiki not found`
- `400` `session is required`
- `503` the agent service isn't running

Neither route is gated on readiness: files queued while the agent CLI isn't ready wait as `pending`.

---

#### POST /api/ai/ask

Ask a question. The read-only agent answers from the wiki, following the ASK steps in the wiki's `wiki.md`, and cites pages as `[[wikilinks]]`.

**Request Body:**
```json
{
  "wiki_id": "a1b2c3d4",
  "question": "Who leads the platform migration?"
}
```

**Response:**
```json
{
  "answer": "Dana Reyes leads it ([[people/dana-reyes]]). The plan was agreed at the October offsite ([[summaries/2026-10-20-offsite]]).",
  "pages": [
    { "page": "people/dana-reyes", "title": "Dana Reyes" },
    { "page": "summaries/2026-10-20-offsite", "title": "Q3 Offsite" }
  ],
  "seconds": 18.4,
  "usage": { "credits": 0.31 }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `answer` | string | Markdown answer citing pages as `[[wikilinks]]` |
| `pages` | array | Cited pages that exist, in order of first mention: `{page, title}`. `page` is relative to `wiki/`, without `.md`. |
| `seconds` | number | Run time, to one decimal |
| `usage` | object | Backend-specific usage. Kiro reports `{"credits": <number>}`. |

**Error Responses:**
- `400` `The question is empty.`
- `400` `This wiki has no raw/ or wiki/ folder.`
- `404` `Wiki '<id>' not found`
- `401`, `503`, `504`: see [Error Handling](#error-handling)

**curl:**
```bash
curl -X POST http://localhost:3001/api/ai/ask \
  -H "Content-Type: application/json" \
  -d '{"wiki_id": "a1b2c3d4", "question": "Who leads the platform migration?"}'
```

---

#### POST /api/ai/wiki/propose-structure

Create a wiki, step 1. The agent service fills in the template's `initial-prompt.md` with these answers and runs it in a temporary scratch folder. The agent proposes a summary and the `raw/` folders. No wiki files are created yet.

**Request Body:**
```json
{
  "wiki_name": "AI Research",
  "topics": ["machine learning", "NLP", "computer vision"],
  "source_types": ["papers", "blog posts", "meeting notes"]
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `wiki_name` | string | ✓ | Name of the new wiki |
| `topics` | string[] | ✓ | At least one non-blank topic |
| `source_types` | string[] | ✓ | At least one non-blank source type |

**Response:**
```json
{
  "wiki_name": "AI Research",
  "summary": "A personal wiki for tracking machine learning, NLP and computer vision research. It collects papers, blog posts and meeting notes and links them by topic.",
  "folders": [
    { "name": "papers", "description": "Academic papers and preprints" },
    { "name": "articles", "description": "Blog posts and tutorials" },
    { "name": "meetings", "description": "Meeting notes and discussions" }
  ]
}
```

Folder names are lowercase slugs. `inbox` is never proposed because every wiki gets `raw/inbox/`.

**Error Responses:**
- `400` `A name, at least one topic and at least one source type are needed.`
- `502` `The AI agent did not propose any folders.`
- `401`, `503`, `504`: see [Error Handling](#error-handling)

**curl:**
```bash
curl -X POST http://localhost:3001/api/ai/wiki/propose-structure \
  -H "Content-Type: application/json" \
  -d '{"wiki_name": "AI Research", "topics": ["machine learning"], "source_types": ["papers"]}'
```

---

#### POST /api/ai/wiki/setup

Create a wiki, step 2, after the user approves the folders. This gives the same result as the `/create-wiki` IDE skill:

1. The app creates `{wiki_path}/{slug}/`, `raw/inbox/`, each approved `raw/` folder and `wiki/`.
2. The agent runs the template's `second-prompt.md` and writes `wiki.md`, `wiki/index.md` and `wiki/log.md`.
3. The app copies the template's `llm-rules.md` into `CLAUDE.md`, `.github/copilot-instructions.md`, `.cursor/rules/wiki-assistant.mdc` and `.kiro/steering/wiki.md` (the last two with a short frontmatter header).
4. The app adds the wiki to `vaults.json` and registers it. Its inbox is watched once the UI opens the new wiki.

If steps 1 to 3 fail and this request created the wiki folder, the app deletes it.

**Request Body:**
```json
{
  "wiki_name": "AI Research",
  "wiki_path": "/Users/me/wikis",
  "topics": ["machine learning", "NLP"],
  "source_types": ["papers", "blog posts"],
  "folders": [
    { "name": "papers", "description": "Academic papers and preprints" },
    { "name": "articles", "description": "Blog posts and tutorials" }
  ],
  "summary": "A personal wiki for tracking machine learning and NLP research. It collects papers and blog posts and links them by topic.",
  "color": "#89b4fa"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `wiki_name` | string | ✓ | Name of the new wiki. The folder name is its slug. |
| `wiki_path` | string | ✓ | Existing parent folder (`~` is expanded) |
| `topics` | string[] | ✓ | Same as in step 1 |
| `source_types` | string[] | ✓ | Same as in step 1 |
| `folders` | array | ✓ | Approved folders, `{name, description}`. At least one. |
| `summary` | string | | The summary from step 1 (default `""`) |
| `color` | string | | Hex color (default `#89b4fa`) |

**Response:**
```json
{
  "ok": true,
  "wiki_id": "3e7b1f0a",
  "wiki_path": "/Users/me/wikis/ai-research",
  "files_created": [
    "raw/inbox/",
    "raw/papers/",
    "raw/articles/",
    "wiki.md",
    "wiki/index.md",
    "wiki/log.md",
    "CLAUDE.md",
    ".github/copilot-instructions.md",
    ".cursor/rules/wiki-assistant.mdc",
    ".kiro/steering/wiki.md"
  ]
}
```

`files_created` lists the `raw/` folders, `wiki.md`, every file under `wiki/` and the four rule files.

**Error Responses:**
- `400` `Approve at least one raw/ folder.`
- `400` `The wiki name needs at least one letter or digit.` or `<wiki_path> is not a folder.`
- `409` `<folder> already exists and isn't empty.`
- `502` the agent didn't create `wiki.md`, `wiki/index.md` or `wiki/log.md`
- `401`, `503`, `504`: see [Error Handling](#error-handling)

**curl:**
```bash
curl -X POST http://localhost:3001/api/ai/wiki/setup \
  -H "Content-Type: application/json" \
  -d '{
    "wiki_name": "AI Research",
    "wiki_path": "/Users/me/wikis",
    "topics": ["machine learning"],
    "source_types": ["papers"],
    "folders": [{"name": "papers", "description": "Academic papers"}],
    "color": "#89b4fa"
  }'
```

---

#### POST /api/ai/edit/preview

Preview a bulk AI edit. The agent service copies the wiki to a scratch folder (`wiki.md`, `.kiro/steering/`, `wiki/` without `.changelog/`, and `raw/` as hard links where possible), runs the WRITE agent there with the instruction, and compares the result with the real wiki. The real wiki is not changed.

**Request Body:**
```json
{
  "wiki_id": "a1b2c3d4",
  "instruction": "Dana Reyes is now VP of Platform. Update her page."
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `wiki_id` | string | ✓ | Wiki ID |
| `instruction` | string | ✓ | What to change, or the user's reply to the agent's last answer |
| `history` | array | | Earlier exchanges in the same edit, oldest first: `[{"instruction": "identify duplicates", "reply": "<the agent's message>"}]`. Sent when the user replies to a preview that changed nothing. The agent gets them before the new instruction, because each run starts without memory. Only the last 10 are used. |

The prompt also tells the agent how to ask for a page to be deleted, because its file tools can't delete files: one line per page, `DELETE wiki/<path>.md`, in its reply.

**Response:**
```json
{
  "edit_id": "edit_4c1d9e7a",
  "instruction": "Dana Reyes is now VP of Platform. Update her page.",
  "changes": [
    {
      "page": "people/dana-reyes.md",
      "revision": 0,
      "hunks": [
        { "line_start": 7, "line_end": 7, "before": "updated: 2026-10-20", "after": "updated: 2026-10-29" },
        { "line_start": 11, "line_end": 11, "before": "Director of Platform.", "after": "VP of Platform." }
      ],
      "original_content": "---\ntitle: Dana Reyes\ntype: person\nsources:\n  - raw/emails/2026-10-20-offsite.eml\ncreated: 2026-10-20\nupdated: 2026-10-20\n---\n# Dana Reyes\n\nDirector of Platform.\n",
      "edited_content": "---\ntitle: Dana Reyes\ntype: person\nsources:\n  - raw/emails/2026-10-20-offsite.eml\ncreated: 2026-10-20\nupdated: 2026-10-29\n---\n# Dana Reyes\n\nVP of Platform.\n"
    }
  ],
  "affected_pages": ["people/dana-reyes.md"],
  "preview_diff": "--- a/people/dana-reyes.md\n+++ b/people/dana-reyes.md\n@@ -4,8 +4,8 @@\n sources:\n   - raw/emails/2026-10-20-offsite.eml\n created: 2026-10-20\n-updated: 2026-10-20\n+updated: 2026-10-29\n ---\n # Dana Reyes\n \n-Director of Platform.\n+VP of Platform.\n",
  "message": "Updated [[people/dana-reyes]] with her new title."
}
```

| Field | Type | Description |
|-------|------|-------------|
| `edit_id` | string | Pass to `edit/apply` |
| `instruction` | string | The instruction as sent. With `history`, every instruction joined by ` → `, e.g. `identify duplicates → Make the changes you suggested.`; this is what the history entry records. |
| `changes[].page` | string | Page file relative to `wiki/`, with `.md` |
| `changes[].revision` | number | Always `0`; the number is assigned when applied |
| `changes[].hunks` | array | Changed line ranges, as in page history |
| `changes[].original_content` | string | Page text in the real wiki (`""` for a new page) |
| `changes[].edited_content` | string | Page text the agent produced |
| `affected_pages` | string[] | Pages that would change or be deleted |
| `preview_diff` | string | Unified diff of all changes and deletions |
| `message` | string | The agent's reply without its `DELETE` lines, for example why it changed nothing. If it asked to delete a page that can't be deleted, a note at the end says which and why. |
| `deletions[].page` | string | A page the agent asked to delete, relative to `wiki/` |
| `deletions[].content` | string | That page's text in the real wiki |

The agent service accepts a `DELETE` line only for an existing page under `wiki/`, not hidden, and not `index.md` or `log.md`. If the agent also edited a page it asked to delete, only the deletion is listed. A file the agent removed from the copy some other way is ignored.

The agent service keeps up to 20 previews in memory and drops the oldest. Applying a preview removes it.

**Error Responses:**
- `400` `The instruction is empty.`
- `400` `This wiki has no raw/ or wiki/ folder.`
- `404` `Wiki '<id>' not found`
- `401`, `503`, `504`: see [Error Handling](#error-handling)

**curl:**
```bash
curl -X POST http://localhost:3001/api/ai/edit/preview \
  -H "Content-Type: application/json" \
  -d '{"wiki_id": "a1b2c3d4", "instruction": "Dana Reyes is now VP of Platform. Update her page."}'
```

---

#### POST /api/ai/edit/apply

Write the selected pages from a preview into the real wiki, delete the selected `deletions`, and record one `ai_bulk` history entry. A deleted page is recorded with `action: "delete"` and its full text in `before_content`, which [restore](#post-apiwikisidpagespagerestore) uses. A page that changed in the real wiki since the preview is skipped, not overwritten or deleted. This route needs no AI, so it works while the agent CLI isn't ready.

**Request Body:**
```json
{
  "wiki_id": "a1b2c3d4",
  "edit_id": "edit_4c1d9e7a",
  "selected_pages": ["people/dana-reyes.md"]
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `wiki_id` | string | ✓ | Wiki ID used for the preview |
| `edit_id` | string | ✓ | From `edit/preview` |
| `selected_pages` | string[] | | Pages to apply. Omit or send `null` to apply all. Pages not in the preview are ignored. |

**Response:**
```json
{
  "edit_id": "edit_4c1d9e7a",
  "applied_pages": ["people/dana-reyes.md"],
  "revision_count": 1,
  "changelog_recorded": true,
  "skipped_pages": [],
  "deleted_pages": []
}
```

| Field | Type | Description |
|-------|------|-------------|
| `applied_pages` | string[] | Pages written or deleted |
| `revision_count` | number | Number of pages written or deleted |
| `changelog_recorded` | boolean | Whether a history entry was recorded |
| `skipped_pages` | string[] | Pages that changed since the preview and were left alone |
| `deleted_pages` | string[] | The applied pages that were deletions |

**Error Responses:**
- `404` `No preview <edit_id> for this wiki. Preview the edit again.`

**curl:**
```bash
curl -X POST http://localhost:3001/api/ai/edit/apply \
  -H "Content-Type: application/json" \
  -d '{"wiki_id": "a1b2c3d4", "edit_id": "edit_4c1d9e7a"}'
```

---

#### GET /api/ai/edit/history

Raw history entries for a wiki from `wiki/.changelog/`, newest first. This includes every entry type: `manual`, `revert`, `agent_add` and `ai_bulk`.

**Parameters:**
| Name | In | Description |
|------|-----|-------------|
| `wiki_id` | query | Wiki ID (required) |
| `page` | query | Only entries whose `affected_pages` contain this page file, e.g. `people/dana-reyes.md` |
| `limit` | query | Maximum entries (default `50`) |

**Response:**
```json
[
  {
    "id": "ai_bulk_7f3e2a91",
    "timestamp": "2026-10-29T15:20:31.402118+00:00",
    "type": "ai_bulk",
    "instruction": "Dana Reyes is now VP of Platform. Update her page.",
    "changes": [
      {
        "page": "people/dana-reyes.md",
        "action": "update",
        "revision": 2,
        "hunks": [
          { "line_start": 7, "line_end": 7, "before": "updated: 2026-10-20", "after": "updated: 2026-10-29" },
          { "line_start": 11, "line_end": 11, "before": "Director of Platform.", "after": "VP of Platform." }
        ],
        "before_content": "---\ntitle: Dana Reyes\ntype: person\nsources:\n  - raw/emails/2026-10-20-offsite.eml\ncreated: 2026-10-20\nupdated: 2026-10-20\n---\n# Dana Reyes\n\nDirector of Platform.\n",
        "after_content": "---\ntitle: Dana Reyes\ntype: person\nsources:\n  - raw/emails/2026-10-20-offsite.eml\ncreated: 2026-10-20\nupdated: 2026-10-29\n---\n# Dana Reyes\n\nVP of Platform.\n"
      }
    ],
    "affected_pages": ["people/dana-reyes.md"],
    "user": "kiro"
  }
]
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Entry ID (`edit_…`, `revert_…`, `agent_add_…` or `ai_bulk_…`) |
| `timestamp` | string | ISO 8601 time |
| `type` | string | `manual`, `revert`, `agent_add` or `ai_bulk` |
| `instruction` | string | `agent_add` and `ai_bulk` entries |
| `reason` | string | `manual` and `revert` entries |
| `changes[]` | array | `{page, action, revision, hunks, before_content, after_content}` per page. `before_content` is `null` for a new page and `after_content` is `null` for a deleted one. |
| `affected_pages` | string[] | Page files changed |
| `user` | string | `user` for manual edits and reverts, the backend ID (`kiro`) for agent entries |

**Error Responses:**
- `404` `Wiki '<id>' not found`
- `422` `wiki_id` is missing (`error`: `Invalid request: Field required`)

**curl:**
```bash
curl "http://localhost:3001/api/ai/edit/history?wiki_id=a1b2c3d4&page=people/dana-reyes.md"
```

---

#### POST /api/ai/notify

The agent service posts ADD progress here. The server broadcasts `{event, data}` to every WebSocket client if `event` is a string. `data` defaults to `{}`.

**Request Body:**
```json
{
  "event": "ai:ingest:start",
  "data": {
    "wikiId": "a1b2c3d4",
    "file": "/Users/me/wikis/research/raw/inbox/q3-plan.pdf"
  }
}
```

**Response:**
```json
{ "ok": true }
```

---

## Python Agent Service (Port 8000)

Base URL: `http://127.0.0.1:8000` (set with `AGENT_PORT`)

The agent service runs the agent CLI headlessly inside the wiki folder with the user's own account. Kiro CLI is the only backend (`AGENT_BACKEND=kiro`). Only two programs call this service: the Express server (the `/api/ai/*` routes and wiki registration) and Electron, which reads `/health` at startup. The browser never calls it directly. It listens on `127.0.0.1` only and sends no CORS headers (see [Access Rules](#access-rules)).

At startup it registers every wiki in `vaults.json`, but does no AI work on any of them. Only the wiki the user has open gets AI work: when the UI opens a wiki, the service watches its `raw/inbox/` and queues the files already there. Opening another wiki, or leaving it, closes it: its watcher stops and its queued jobs are dropped (the files stay in the inbox), while a job already running finishes. It re-reads `vaults.json` when the file changes. It sends ADD progress to `EXPRESS_URL` (default `http://127.0.0.1:3001`) at `/api/ai/notify`.

### Readiness gating

Routes marked "gated" below check that the agent CLI is installed and signed in. Until it is, they return `503` with the reason in `detail`:

```json
{ "detail": "Kiro CLI is not signed in. Sign in with `kiro-cli login`." }
```

A ready result is cached for 30 seconds. `/health` always checks again.

Files queued for the open wiki while the CLI isn't ready stay `pending` and run once it is ready. `/edit/apply` needs no AI and isn't gated.

### Endpoint Summary

| Method | Endpoint | Gated | Called through | Description |
|--------|----------|-------|----------------|-------------|
| GET | `/health` | no | `GET /api/ai/status`, Electron | Readiness and counts |
| GET | `/wikis` | no | not used by the app | Registered wikis |
| POST | `/wikis/{wiki_id}/register` | no | `POST /api/wikis` | Register a wiki (no AI work until it's opened) |
| POST | `/wikis/{wiki_id}/open` | no | `POST /api/ai/wikis/:id/open` | Start AI work on this wiki; closes any other |
| POST | `/wikis/{wiki_id}/close` | no | `POST /api/ai/wikis/:id/close` | Stop AI work on this wiki |
| DELETE | `/wikis/{wiki_id}` | no | `DELETE /api/wikis/:id` | Unregister a wiki |
| POST | `/ingest` | yes | `POST /api/ai/ingest` | Queue a file for ADD |
| GET | `/ingest/queue` | no | `GET /api/ai/queue` | Pending and processing files |
| GET | `/ingest/history` | no | not proxied | Finished ADD jobs |
| POST | `/ask` | yes | `POST /api/ai/ask` | ASK |
| POST | `/wiki/propose-structure` | yes | `POST /api/ai/wiki/propose-structure` | Create a wiki, step 1 |
| POST | `/wiki/setup` | yes | `POST /api/ai/wiki/setup` | Create a wiki, step 2 |
| POST | `/edit/preview` | yes | `POST /api/ai/edit/preview` | Bulk edit preview |
| POST | `/edit/apply` | no | `POST /api/ai/edit/apply` | Apply a bulk edit |
| GET | `/edit/history` | no | `GET /api/ai/edit/history` | History entries |

Request and response bodies of the forwarded routes are the same as the server routes above. The differences:

- **`GET /health`** always returns `200` with the fields described under [`GET /api/ai/status`](#get-apiaistatus).
- **`GET /wikis`** returns `[{id, name, open, watcher_active}]`. `open` is `true` for the wiki the user has open; `watcher_active` when its inbox is being watched (a plain folder has none).
- **`POST /wikis/{wiki_id}/register`** takes `{id, name, path, color, createdAt}` (`color` and `createdAt` optional) and returns `{"ok": true}`. It only remembers the wiki. Returns `422` if `id` doesn't match the path.
- **`POST /wikis/{wiki_id}/open`** and **`/close`** take `{session}` and return `{"ok": true, "open": <open wiki id or null>}`. Opening a wiki with the wiki layout creates `raw/inbox/` if needed, watches it and queues the files already in it; any other open wiki is closed first. Opening an unregistered wiki registers it from `vaults.json` (`404` if it isn't there). A close is ignored unless its `session` matches the one that opened the wiki, so a late close from an earlier view doesn't close a wiki that was opened again.
- **`DELETE /wikis/{wiki_id}`** closes the wiki if it's open and forgets it. Returns `{"ok": true}`.
- **`POST /ingest`** takes `{wiki_id, file_path}` with a full path and returns `{"ok": true, "queued": "<file_path>"}`. It returns `409` if the wiki isn't open, `404` `File not found: <path>`, or `400` for a file type ADD can't process. It only checks that the file exists. The server's route is what limits requests to the wiki's `raw/inbox/`.
- **`GET /ingest/history`** returns up to 200 finished jobs, oldest first:

```json
[
  {
    "wiki_id": "a1b2c3d4",
    "file": "/Users/me/wikis/research/raw/inbox/offsite.eml",
    "status": "done",
    "created_at": "2026-10-21T09:58:12.104221",
    "finished_at": "2026-10-21T10:00:01.733902",
    "filed_as": "raw/emails/2026-10-20-offsite.eml",
    "pages": ["index.md", "log.md", "people/dana-reyes.md", "summaries/2026-10-20-offsite.md"],
    "usage": { "credits": 1.2 }
  }
]
```

`status` is `done`, `error` (with an `error` field) or `skipped` (the file had left the inbox before its turn).

---

## WebSocket Events

Connect to: `ws://localhost:3001/ws`

Each message is JSON: `{"event": "<name>", "data": {...}}`. The connection gets the same Host and Origin checks as HTTP requests (see [Access Rules](#access-rules)).

### Connection Example

```javascript
const ws = new WebSocket('ws://localhost:3001/ws');

ws.onmessage = (message) => {
  const { event, data } = JSON.parse(message.data);
  console.log(event, data);
};
```

### File Events

When it starts, the server watches `<path>/wiki/` and `<path>/raw/` for each registered wiki, where those folders exist. Wikis added later aren't watched until the server restarts.

| Event | When |
|-------|------|
| `file:add` | A file was created |
| `file:change` | A file was modified |
| `file:remove` | A file was deleted |

```json
{
  "event": "file:add",
  "data": {
    "path": "/Users/me/wikis/research/raw/inbox/q3-plan.pdf",
    "wikiId": "a1b2c3d4"
  }
}
```

`path` is absolute.

### Agent Events

The agent service sends these through `POST /api/ai/notify` while it runs ADD on a file.

#### ai:ingest:start

ADD started on a file. `file` is the file's full path in the inbox.

```json
{
  "event": "ai:ingest:start",
  "data": {
    "wikiId": "a1b2c3d4",
    "file": "/Users/me/wikis/research/raw/inbox/offsite.eml"
  }
}
```

#### ai:ingest:done

ADD finished.

```json
{
  "event": "ai:ingest:done",
  "data": {
    "wikiId": "a1b2c3d4",
    "file": "/Users/me/wikis/research/raw/inbox/offsite.eml",
    "filedAs": "raw/emails/2026-10-20-offsite.eml",
    "pages": ["index.md", "log.md", "people/dana-reyes.md", "summaries/2026-10-20-offsite.md"],
    "wikiPage": "summaries/2026-10-20-offsite"
  }
}
```

| Field | Description |
|-------|-------------|
| `file` | Where the file was in the inbox |
| `filedAs` | Where the app moved it, relative to the wiki folder |
| `pages` | Page files the agent created, changed or deleted, relative to `wiki/` |
| `wikiPage` | The first changed page under `summaries/`, or else the first changed page, without `.md`. `null` if no page changed. |

#### ai:wiki:created

Sent right after `ai:ingest:done` when `wikiPage` isn't `null`. `title` is the page's frontmatter `title`, or its file name.

```json
{
  "event": "ai:wiki:created",
  "data": {
    "wikiId": "a1b2c3d4",
    "page": "summaries/2026-10-20-offsite",
    "title": "Q3 Offsite",
    "pages": ["index.md", "log.md", "people/dana-reyes.md", "summaries/2026-10-20-offsite.md"]
  }
}
```

#### ai:ingest:error

ADD failed. If it failed before the file was filed, the file stays in the inbox and its text copy is removed. If it failed later, the file stays where it was filed.

```json
{
  "event": "ai:ingest:error",
  "data": {
    "wikiId": "a1b2c3d4",
    "file": "/Users/me/wikis/research/raw/inbox/offsite.eml",
    "error": "Could not decide where to file offsite.eml: raw/mail/ does not exist. Use one of: raw/emails/, raw/inbox/, raw/notes/"
  }
}
```

---

## Error Handling

### Error Response Format

Express server routes return:

```json
{ "error": "Human-readable error message" }
```

For the forwarded `/api/ai/*` routes, the agent service answers in FastAPI's format, `{"detail": ...}`. The server keeps the body and adds `error`:

- If `detail` is a string, it is copied: `{"detail": "Kiro CLI: not signed in", "error": "Kiro CLI: not signed in"}`.
- If `detail` is a validation error list (status `422`), `error` is `Invalid request: ` followed by the messages joined with `; `, for example `Invalid request: Field required`.
- If the reply isn't JSON, the body becomes `{"error": "<reply text>"}`.

`GET /api/ai/status` is the exception: it relays the `/health` body unchanged.

### HTTP Status Codes

| Code | Meaning |
|------|---------|
| 200 | Success |
| 400 | Missing or invalid input |
| 401 | An agent run failed because the agent CLI is missing or not signed in (`AgentAuthError`). The message starts with the backend name, e.g. `Kiro CLI: ...`. |
| 403 | `Forbidden host` or `Forbidden origin` (see [Access Rules](#access-rules)) |
| 404 | Unknown wiki, page, revision, inbox file or bulk edit preview |
| 409 | A revision that can't be restored exactly, or a new wiki folder that already exists and isn't empty |
| 422 | The agent service rejected the request body or query |
| 500 | Unexpected server error |
| 502 | Create wiki only: the agent's reply couldn't be used |
| 503 | The agent CLI isn't ready (`detail` says why), an agent run failed or hit `AGENT_TIMEOUT` (`The AI agent failed: ...`), or the agent service isn't running (`Agent service not running`) |
| 504 | The server's request to the agent service timed out (`The AI agent took too long to answer.`) or failed for another network reason. Not returned by `/api/ai/status`. |

A `GET` that matches no API route falls through to the frontend: `index.html` when the server runs in production with a built frontend, otherwise a redirect to the Vite dev server (`http://localhost:5173`). Other methods get Express's default 404 page, which is HTML, not JSON.

---

## Access Rules

Wiki Explorer has no login. Both services read and write the user's files, so they accept only local requests from the app itself.

### Express server

- Listens on `127.0.0.1` only.
- The `Host` header must name a loopback address (`localhost`, `127.0.0.1` or `[::1]`, any port). Otherwise the server returns `403 {"error": "Forbidden host"}`. This blocks DNS rebinding.
- If the request has an `Origin` header, it must be the server's own origin or the Vite dev server's: `http://localhost:<PORT>`, `http://127.0.0.1:<PORT>`, `http://localhost:5173` or `http://127.0.0.1:5173`. Otherwise the server returns `403 {"error": "Forbidden origin"}`. This stops other web sites open in the browser from reading wikis or starting AI jobs. Requests without an `Origin` header (curl, the agent service, Electron's main process) are allowed.
- CORS headers are sent only for those origins.
- WebSocket connections to `/ws` get the same Host and Origin checks. A rejected connection gets HTTP `401`.

### Agent service

- Listens on `127.0.0.1` only.
- Accepts only `Host: localhost` or `Host: 127.0.0.1` (any port). Other hosts get `400 Invalid host header` as plain text.
- Sends no CORS headers, so web pages can't call it. The UI reaches it only through the server's `/api/ai/*` routes.
