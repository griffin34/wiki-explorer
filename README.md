# Wiki Explorer

A desktop app for personal "second-brain" wikis: folders of markdown pages that
an AI assistant keeps up to date from the sources you drop in. Wiki Explorer
gives people who don't use an IDE the same workflow an IDE assistant runs, with
a friendly UI on top.

Each wiki carries its own rules (`wiki.md`, the operating manual). The app's AI
follows those rules, exactly as an assistant in Cursor, VS Code, Claude Code or
Kiro would, so a wiki behaves the same whether you work on it in the app or in
an IDE.

<!-- TODO: Add screenshot of main view -->
![Wiki Explorer Main View](docs/images/main-view.png)

## Features

- **📥 Add sources**: drop files (Markdown, text, PDF, Word, PowerPoint, Excel, emails) or pasted text into a wiki's inbox. The AI files each one into the right `raw/` folder and writes or updates the summary, people, project and concept pages, as `wiki.md` describes.
- **💬 Ask**: ask a question and get an answer from the wiki, with links to the pages it used.
- **🧱 Create a wiki**: a wizard proposes a folder structure from your topics, then builds the wiki and installs the rules for every supported AI assistant. It runs the same prompts as the `/create-wiki` IDE skill.
- **✏️ Edit**: edit pages by hand, or describe a change ("tag every people page platform-team") and review the AI's proposed edits before applying them.
- **🕓 History**: every change, by you or the AI, is recorded per page and can be restored.
- **🕸 Knowledge graph** and **activity log** for browsing the wiki.
- **🧑‍💻 Works with your IDE**: a wiki is a plain folder that carries rules for Claude Code, Cursor, Copilot and Kiro, so you can also work on it in an IDE. When you add a new wiki to build in your IDE, the app opens it in Cursor, VS Code, Windsurf or a JetBrains IDE for you.

## How the AI works

The app runs an agent CLI (Kiro CLI by default) headlessly inside the wiki
folder, signed in with your own account. The CLI is behind an adapter, so other
agent CLIs can be added.

- **Your files stay on your machine.** The agent sends the text it reads to its
  AI model to do the work. It has no tools to upload files, browse the web or
  call other services, and no shell.
- **Limited access.** The agent can read the wiki folder and write only under
  `wiki/` (plus `wiki.md` when creating a wiki). It can't change your sources in
  `raw/`. The app itself moves inbox files into place, never overwriting one.
- **Local only.** The app's services listen on `127.0.0.1` and refuse requests
  from web pages.

There are no AI models to download: the agent uses its provider's model.

## Quick Start

### Prerequisites

- **Kiro CLI**, installed and signed in: [kiro.dev/cli](https://kiro.dev/cli),
  then `kiro-cli login`. The app checks this at startup and helps you sign in.
- **Git**, to clone the repo. The build script installs Node.js and Python 3.10+
  if they're missing.

```bash
# macOS
xcode-select --install

# Windows
winget install Git.Git
```

### Build & Install

```bash
git clone https://github.com/griffin34/wiki-explorer.git
cd wiki-explorer

# Build the desktop app (macOS)
./scripts/build-app.sh

# Or on Windows (PowerShell)
.\scripts\build-app.ps1
```

The built app is in the `app/` folder:
- **macOS**: `Wiki Explorer-x.x.x-arm64.dmg` (or `-x64` on Intel), plus a `.zip`
- **Windows**: `Wiki Explorer-Setup-x.x.x.exe`

### Run from Source (Development)

```bash
# Start the AI agent service and the app, then open http://localhost:5173
./run

# Or without AI (browse and edit only)
./scripts/start.sh
```

## Documentation

| Document | Description |
|----------|-------------|
| [User Guide](docs/USER-GUIDE.md) | How to use Wiki Explorer |
| [Technical Docs](docs/TECHNICAL.md) | Architecture & developer guide |
| [API Reference](docs/API.md) | REST API documentation |
| [AI agent design](docs/ai-agents-design.md) | How the app runs the agent CLI |
| [Contributing](docs/CONTRIBUTING.md) | How to contribute |

## System Requirements

| Component | Requirement |
|-----------|-------------|
| macOS | 11+ (Big Sur). This is the tested platform. |
| Windows | 10 (64-bit) or 11. The app builds, but the agent flow is untested there. |
| AI | Kiro CLI with a signed-in account |
| RAM / storage | No local models, so an ordinary desktop app's needs. The app takes under 1 GB of disk. |

## Tech Stack

- **Frontend**: React, TypeScript, Tailwind CSS, Vite
- **Backend**: Express.js (Node.js), Electron for the desktop app
- **AI agent service**: Python, FastAPI, [MarkItDown](https://github.com/microsoft/markitdown) (turns PDFs, Office files and emails into text the agent can read)
- **AI**: an agent CLI run headlessly (Kiro CLI first)

## License

MIT

## Acknowledgments

- [Catppuccin](https://github.com/catppuccin) for the beautiful color palette
- [MarkItDown](https://github.com/microsoft/markitdown) for document conversion
