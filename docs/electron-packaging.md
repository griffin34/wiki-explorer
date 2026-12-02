# Wiki Explorer — Electron Packaging Plan

## Overview

Package wiki-explorer as a distributable desktop application while keeping the ability to run it from source in a browser for development.

Status: implemented. The sections below describe the app as it is built now. Unchecked items in the phase lists and the checklist are not done yet. For the startup sequence and the readiness checks in detail, see [TECHNICAL.md](TECHNICAL.md).

## Goals

1. **Desktop Distribution**: Create native installers for macOS (.app/.dmg) and Windows (.exe)
2. **Dual-Mode Operation**: Support both Electron app mode and running from source in a browser
3. **One-Click Launch**: The app starts its own server and agent service
4. **Dev Workflow Preserved**: `npm run dev` continues to work as before

---

## Architecture

### Browser Mode (run from source)
```
┌─────────────────┐     HTTP/WS      ┌─────────────────┐   /api/ai/*   ┌─────────────────┐
│   Browser Tab   │ ◄──────────────► │  Express Server │ ◄───────────► │  Agent Service  │
│   (Vite dev)    │                  │   (port 3001)   │               │   (port 8000)   │
└─────────────────┘                  └─────────────────┘               └─────────────────┘
```

### Electron Architecture
```
┌────────────────────────────────────────────────────────────────┐
│                         Electron App                           │
│  ┌──────────────────────┐        ┌──────────────────────────┐  │
│  │    Main Process      │        │    Renderer Process      │  │
│  │    (Node.js)         │        │    (Chromium)            │  │
│  │                      │        │                          │  │
│  │  • Splash, menus     │        │  • React UI              │  │
│  │  • Readiness dialogs │        │  • Loads localhost:PORT  │  │
│  │  • Starts and stops  │        │                          │  │
│  │    the child         │        │                          │  │
│  │    processes         │        │                          │  │
│  └──────────┬───────────┘        └────────────┬─────────────┘  │
│             │ spawns                          │ HTTP/WS        │
│  ┌──────────▼───────────┐        ┌────────────▼─────────────┐  │
│  │  Agent service       │◄──────►│  Express server          │  │
│  │  (PyInstaller,       │        │  (Electron's Node,       │  │
│  │   127.0.0.1:8000)    │        │   127.0.0.1:PORT)        │  │
│  └──────────┬───────────┘        └──────────────────────────┘  │
└─────────────┼──────────────────────────────────────────────────┘
              │ runs headless in the wiki folder
              ▼
      Agent CLI (Kiro CLI), installed separately
```

The main process spawns both children: the agent service first, then the Express server, which runs on Electron's own Node runtime (`ELECTRON_RUN_AS_NODE=1`).

### Dual-Mode Support
```
npm run dev            → Express + Vite in a browser, no agent service
./run                  → Agent service + Express + Vite (scripts/start-ai.sh)
npm run electron:dev   → Express + Vite + an Electron window in dev mode (Electron starts the agent service)
npm run electron:build → Packaged Electron app (see Build Commands)
```

---

## File Structure

```
wiki-explorer/
├── electron/
│   ├── main.ts           # Electron main process: splash, readiness, child processes, menu, IPC
│   └── preload.ts        # Secure bridge for renderer (window.electronAPI)
├── build/
│   ├── splash.html       # Startup splash window
│   ├── icon.png
│   └── entitlements.mac.plist
├── server/
│   └── index.ts          # Express server, bundled by esbuild for the app
├── agents/               # Python agent service, bundled by PyInstaller for the app
├── scripts/
│   ├── build-agent.sh    # PyInstaller bundle → dist-agent/
│   └── build-app.sh      # Full macOS build
├── src/                  # React app
├── electron-builder.yml  # Build configuration
└── package.json          # Scripts
```

---

## Implementation Phases

### Phase 1: Electron Setup (Foundation)
- [x] Install Electron and electron-builder dependencies
- [x] Create `electron/main.ts` with BrowserWindow setup
- [x] Create `electron/preload.ts` for context isolation
- [x] Add npm scripts for electron dev mode
- [x] Server runs on Electron's own Node runtime, as a child process (`ELECTRON_RUN_AS_NODE=1`) rather than inside the main process

### Phase 2: Server Integration
- [x] Start the Express server from the Electron main process (as a child process)
- [x] Wait for server ready before showing window
- [x] Handle graceful shutdown on app quit (`before-quit` stops the server and the agent service)
- [x] Pass dynamic port to renderer (`get-api-url` IPC)
- [x] Ensure WebSocket reconnection works (`useWikiSocket` reconnects after 2 seconds)

### Phase 3: Production Build
- [x] Configure electron-builder for macOS and Windows
- [x] Bundle frontend assets (Vite build output)
- [x] Bundle server code (esbuild → `dist-server/index.cjs`)
- [ ] Test notarization for macOS (code signing)
- [x] Create Windows installer configuration (NSIS)

### Phase 4: Polish & UX
- [x] Add native menu bar (app menu, File, Edit, View, Window)
- [ ] Add "Open Wiki Folder" native dialog. The File menu's **Add Wiki…** item (Cmd/Ctrl+O) clicks a `[data-add-wiki]` element that no component has yet. Folder picking goes through the server's `GET /api/pick-folder`.
- [x] Add app icon (`build/icon.png`)
- [ ] Add auto-updater support (optional)
- [ ] Add dock/taskbar badge for notifications (optional)

---

## Technical Specifications

### Dependencies
```json
{
  "devDependencies": {
    "electron": "^43.1.1",
    "electron-builder": "^26.15.3",
    "concurrently": "^8.2.2",
    "cross-env": "^10.1.0"
  }
}
```

esbuild bundles the server and the preload script. It comes in as a dependency of other dev tools and isn't listed in `package.json`. The agent bundle needs PyInstaller, which `scripts/build-agent.sh` installs into `agents/.venv`.

### electron/main.ts

What the main process does, in order:

1. Shows the splash (`build/splash.html`), builds the menu and registers the IPC handlers (`get-api-url`, `get-ai-status`, `open-inbox-folder`, `reveal-in-finder`).
2. Picks the server port in production: the first free port from 3001.
3. Starts the agent service unless something already answers on port 8000: `agents/.venv/bin/python agents/main.py` in development, `Resources/agent/wiki-agent` when packaged.
4. Waits until the agent CLI is installed and signed in, with dialogs to install it or sign in. There is no "continue anyway"; the user can retry or quit.
5. Starts the Express server in production (`app.asar.unpacked/dist-server/index.cjs` on Electron's Node). In development it expects `npm run dev`.
6. Opens the window on `http://localhost:<port>` (production) or `http://localhost:5173` (development), with `contextIsolation`, `sandbox` and no `nodeIntegration`. External links open in the default browser.
7. On quit, stops the agent service and the server.

### electron-builder.yml
```yaml
appId: com.wiki-explorer.app
productName: Wiki Explorer

directories:
  output: app
  buildResources: build

files:
  - dist/**/*             # Vite build output
  - electron/**/*.js      # Compiled Electron main
  - electron/**/*.cjs     # Bundled preload
  - dist-server/**/*.cjs  # Bundled server
  - build/splash.html
  - data/**/*
  - wiki-template/**/*
  - package.json

asarUnpack:               # The server child process reads these from disk
  - dist/**/*
  - dist-server/**/*
  - wiki-template/**/*

mac:
  category: public.app-category.productivity
  target: [dmg, zip]      # Current architecture only (no universal build)
  icon: build/icon.png
  darkModeSupport: true
  hardenedRuntime: true
  gatekeeperAssess: false
  entitlements: build/entitlements.mac.plist
  entitlementsInherit: build/entitlements.mac.plist

win:
  target:
    - target: nsis
      arch: [x64]

linux:
  target:
    - target: AppImage
      arch: [x64]
    - target: deb
      arch: [x64]

publish: null

extraResources:
  - from: wiki-template   # Used by the agent service
    to: wiki-template
  - from: dist-agent      # Bundled Python agent (scripts/build-agent.sh)
    to: agent
```

This is an excerpt; see the file for the DMG layout, artifact names and file filters. Universal macOS builds are off because the bundled Python agent has architecture-specific libraries.

### Package.json Scripts
```json
{
  "scripts": {
    "dev": "concurrently -n server,ui -c cyan,magenta \"npm run dev:server\" \"npm run dev:ui\"",
    "dev:server": "cross-env NODE_ENV=development node --import tsx server/index.ts",
    "dev:ui": "vite",
    "build": "tsc -b && vite build",
    "electron:dev": "concurrently -n server,ui,electron -c cyan,magenta,yellow \"npm run dev:server\" \"npm run dev:ui\" \"npm run electron:start\"",
    "electron:start": "tsc -p tsconfig.electron.json && npm run build:preload && electron .",
    "electron:build": "npm run build && tsc -p tsconfig.electron.json && npm run build:server && npm run build:preload && electron-builder",
    "electron:build:full": "npm run build:agent && npm run electron:build",
    "electron:build:mac": "npm run electron:build:full -- --mac",
    "electron:build:win": "npm run build:agent:win && npm run electron:build -- --win",
    "build:agent": "bash scripts/build-agent.sh",
    "build:agent:win": "powershell -ExecutionPolicy Bypass -File scripts/build-agent.ps1",
    "build:server": "esbuild server/index.ts --bundle --platform=node --format=cjs --outfile=dist-server/index.cjs --external:fsevents",
    "build:preload": "esbuild electron/preload.ts --bundle --platform=node --format=cjs --outfile=electron/preload.cjs --external:electron"
  }
}
```

---

## Server Mode Preservation

The server can still run on its own:

| Command | Description |
|---------|-------------|
| `npm run dev` | Development mode (Vite + Express, hot reload) |
| `./run` | Development mode with the agent service |
| `npm run build && NODE_ENV=production node --import tsx server/index.ts` | Production server (serves the built assets) |
| `npm run electron:dev` | Electron with hot reload |
| `npm run electron:build:mac` | Build the distributable macOS app |

### Headless/Server Deployment
The server serves only the local machine. It listens on `127.0.0.1`, rejects requests that don't name a loopback host, and rejects browser origins other than its own port and the Vite dev server. To serve a production build in a local browser:
```bash
npm run build
NODE_ENV=production node --import tsx server/index.ts
# Accessible at http://localhost:3001
```

Without the agent service, the app shows "AI services are not running" and offers to continue without AI features.

---

## Data & Paths

### Development
- Data directory: `./data/` (`vaults.json`)
- Wiki template: `./wiki-template/`

### Packaged App
- Data directory: `app.getPath('userData')/data/`
- First run: Electron creates `data/vaults.json` with `{ "vaults": [] }` if it doesn't exist. Nothing is copied from `./data/`.
- Wiki template: bundled twice. The server reads `app.asar.unpacked/wiki-template/`; the agent service reads `Resources/wiki-template/`.

### Path Resolution Logic
Electron passes the paths to its child processes as environment variables:

```typescript
// server/index.ts
const DATA_DIR = process.env.WIKI_DATA_DIR ?? path.resolve(__dirname, '../data')
const WIKI_TEMPLATE_DIR = process.env.WIKI_TEMPLATE_DIR ?? path.resolve(__dirname, '../wiki-template')
const DIST_DIR = process.env.WIKI_FRONTEND_DIR || path.resolve(__dirname, '../dist')
```

```python
# agents/config.py (pydantic-settings reads VAULTS_FILE and WIKI_TEMPLATE_DIR)
wiki_template_dir: Path = _ROOT / "wiki-template"
vaults_file: Path = _ROOT / "data" / "vaults.json"
```

| Child process | Variables Electron sets (packaged app) |
|---------------|----------------------------------------|
| Express server | `NODE_ENV=production`, `PORT`, `WIKI_DATA_DIR=<userData>/data`, `WIKI_TEMPLATE_DIR`, `WIKI_FRONTEND_DIR`, `ELECTRON_RUN_AS_NODE=1` |
| Agent service | `VAULTS_FILE=<userData>/data/vaults.json`, `WIKI_TEMPLATE_DIR=Resources/wiki-template`, `EXPRESS_URL=http://127.0.0.1:<port>`, `PYTHONUNBUFFERED=1` |

In development Electron sets only `EXPRESS_URL` and `PYTHONUNBUFFERED` for the agent service, so both services use the repo's `data/` and `wiki-template/`.

---

## Open Questions

1. **Python Agents**: Resolved. The agent service is bundled as a sidecar with PyInstaller and started by Electron (see [Bundled Python Agent](#4-bundled-python-agent)). The AI work is done by an agent CLI (Kiro CLI) that the user installs and signs in to separately.

2. **Auto-updates**: Include electron-updater for automatic updates? Not done; `publish` is `null`.

3. **Code Signing**: 
   - macOS: Requires Apple Developer account ($99/year)
   - Windows: Requires EV code signing certificate (~$300+/year)
   - Skip signing for personal use?

4. **First-Run Experience**: 
   - The home page offers "Add your first wiki" when the list is empty, then a choice between creating a wiki with AI and adding an existing folder.
   - Migration path for an existing `data/vaults.json` from running from source: none yet. The packaged app starts with an empty list.

---

## TODO Checklist

### Setup
- [x] Install Electron dependencies
- [x] Create `electron/` directory structure
- [x] Add `tsconfig.electron.json` for Electron TypeScript
- [x] Create basic `electron/main.ts`
- [x] Create `electron/preload.ts`
- [x] Add electron scripts to `package.json`

### Server Integration
- [x] Run the server from Electron (a child process on Electron's Node runtime; the server also exports `app` for tests)
- [x] Detect when the server is ready (Electron polls `GET /api/wikis`)
- [x] Handle dynamic data directory in packaged app (`WIKI_DATA_DIR`)
- [ ] Test WebSocket connection in Electron

### Build Configuration
- [x] Create `electron-builder.yml`
- [x] Add build resources folder (`build/`)
- [x] Create app icon (`build/icon.png`; electron-builder converts it for each platform)
- [x] Test macOS build locally (arm64)
- [ ] Test Windows build (cross-compile or VM)

### Polish
- [x] Add native menu bar
- [x] Add "About" dialog (the app menu's `about` role)
- [x] Handle external link clicks
- [ ] Window state persistence (size/position)
- [x] Error handling for server startup failures (Retry or Quit dialog)

### Documentation
- [x] Update README with Electron usage
- [x] Document build requirements
- [ ] Add release workflow instructions

---

## Self-Contained App Architecture (Implemented)

The DMG contains the frontend, the server and the Python agent service. The only thing the user installs separately is the agent CLI (Kiro CLI), which does the AI work with the user's own account.

### Architecture Changes

#### 1. AI Service Status Tracking
The Electron main process tracks the status of the AI services:
- `agent`: starting | ready | unavailable (the Python agent service)
- `backend`: starting | ready | unavailable (the agent CLI: installed and signed in)
- `backendName`: the agent CLI's display name, e.g. "Kiro CLI"
- `overall`: starting | ready | unavailable

The frontend can query this via `window.electronAPI.getAIStatus()`.

#### 2. Readiness Gate
The window doesn't open until the agent service runs and the agent CLI is installed and signed in:
- Not installed: a dialog with Retry, Open download page and Quit.
- Not signed in: a dialog with Sign in, Retry and Quit. On macOS, Sign in opens Terminal running `kiro-cli login`, and the app waits up to 10 minutes for the sign-in to finish.
- Any other failure: Retry or Quit. There is no "continue anyway".

`WIKI_SKIP_AI_GATE=1` skips the agent service and the gate, for UI work on a machine without the CLI.

#### 3. Inbox Catch-up When a Wiki Opens
The AI only works on the wiki the user has open. When a wiki is opened, the ingestion agent watches its inbox and scans it for files that were dropped while the app was closed or the wiki wasn't open. Files are processed one at a time, once the agent CLI is ready, so no documents are missed. Leaving the wiki stops its watcher; a job already running finishes.

#### 4. Bundled Python Agent
The Python agent service is bundled using PyInstaller:

```bash
# Build the agent bundle
npm run build:agent

# Full build including agent
npm run electron:build:full
```

`scripts/build-agent.sh` makes a `--onedir` bundle in `dist-agent/`: the `wiki-agent` executable and its `_internal/` folder. It collects all of `markitdown`, `magika` and `onnxruntime`. electron-builder copies `dist-agent/` to `Resources/agent/` via `extraResources`, and Electron runs `Resources/agent/wiki-agent`. The service listens on `127.0.0.1:8000`.

Environment variables for production:
- `VAULTS_FILE=/path/to/userData/data/vaults.json`
- `WIKI_TEMPLATE_DIR=/path/to/Resources/wiki-template`
- `EXPRESS_URL=http://127.0.0.1:<server port>`

### Build Commands

| Command | Description |
|---------|-------------|
| `npm run build:agent` | Build Python agent with PyInstaller |
| `npm run electron:build:full` | Full build (agent + app) |
| `npm run electron:build:mac` | macOS DMG and ZIP with bundled agent |
| `npm run electron:build:win` | Windows installer with bundled agent |
| `./scripts/build-app.sh` | Installs prerequisites, then runs the macOS build |

### Remaining Dependencies

**Kiro CLI** is not bundled. The user installs it from [kiro.dev/cli](https://kiro.dev/cli) and signs in with `kiro-cli login`. At startup the app finds it on `PATH` or in `~/.local/bin`, `~/.toolbox/bin`, `/opt/homebrew/bin` or `/usr/local/bin` (or at `KIRO_CLI_PATH`), and shows the dialogs above if it's missing or signed out.

There are no AI models to download.

### File Structure After Build

```
Wiki Explorer.app/
├── Contents/
│   ├── MacOS/
│   │   └── Wiki Explorer
│   └── Resources/
│       ├── app.asar               # electron/*.js, preload.cjs, splash.html, package.json
│       ├── app.asar.unpacked/
│       │   ├── dist/              # React frontend
│       │   ├── dist-server/       # Express server (index.cjs)
│       │   └── wiki-template/     # Template, for the server
│       ├── agent/                 # Bundled Python agent
│       │   ├── wiki-agent         # (executable)
│       │   └── _internal/
│       └── wiki-template/         # Template, for the agent service
```

### User Data Location

User data is stored in Electron's `userData` folder. Electron names it after the `name` in `package.json` (`wiki-explorer-ui`), because `package.json` has no `productName`:
- macOS: `~/Library/Application Support/wiki-explorer-ui/`
- Windows: `%APPDATA%/wiki-explorer-ui/`
- Linux: `~/.config/wiki-explorer-ui/`

Contents:
- `data/vaults.json` - Wiki registry
- `agent-sign-in.command` - The sign-in script the app opens in Terminal (macOS)
