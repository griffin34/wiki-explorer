# Wiki Explorer User Guide

How to build, install and use Wiki Explorer.

Wiki Explorer is a desktop app for personal wikis: folders of markdown pages that
an AI assistant keeps up to date from the sources you add. Each wiki has its own
rules in a file called `wiki.md`. The app's AI follows those rules, the same way
an AI assistant in an IDE would, so a wiki behaves the same in the app and in an
IDE.

## Table of Contents

1. [Prerequisites](#prerequisites)
2. [Building the App](#building-the-app)
3. [Installing](#installing)
4. [First Run](#first-run)
5. [Adding Wikis](#adding-wikis)
6. [Navigation](#navigation)
7. [AI Features](#ai-features)
8. [Editing and History](#editing-and-history)
9. [Privacy](#privacy)
10. [Folder Mode](#folder-mode)
11. [Keyboard Shortcuts](#keyboard-shortcuts)
12. [Running from Source](#running-from-source)
13. [Updating](#updating)
14. [Troubleshooting](#troubleshooting)
15. [Uninstalling](#uninstalling)

---

## Prerequisites

### To Run the App: Kiro CLI

Wiki Explorer does its AI work with **Kiro CLI**, signed in with your own
account. Set it up before you first open the app:

1. Install Kiro CLI from [kiro.dev/cli](https://kiro.dev/cli).
2. Sign in by running this in Terminal:

   ```bash
   kiro-cli login
   ```

If you skip this, the desktop app can install Kiro CLI for you and helps you sign
in on first launch (see [First Run](#first-run)).
There are no AI models to download. AI work runs on your Kiro account and counts
toward that account's usage.

### To Build the App

The build script installs these if they're missing:

- **Node.js**
- **Python** 3.10 or newer

| Platform | Requirements |
|----------|-------------|
| **macOS** | Run the script. It uses Homebrew, and installs Homebrew if needed. |
| **Windows** | Run the script. It uses winget or Chocolatey. |

The script also tells you whether it found Kiro CLI. You need Kiro CLI to run the
app, not to build it.

### Manual Installation (Optional)

If you prefer to install the prerequisites yourself:

**macOS:**
```bash
brew install node python@3.12
```

**Windows:**
```powershell
winget install OpenJS.NodeJS.LTS Python.Python.3.12
```

### Git

You need Git to clone the repository:

**macOS:**
```bash
xcode-select --install  # Includes Git
```

**Windows:**
```powershell
winget install Git.Git
```

---

## Building the App

### 1. Clone the Repository

```bash
git clone https://github.com/griffin34/wiki-explorer.git
cd wiki-explorer
```

### 2. Run the Build Script

**macOS:**
```bash
./scripts/build-app.sh
```

**Windows (PowerShell):**
```powershell
.\scripts\build-app.ps1
```

The build script:
1. Installs Node.js and Python 3.10+ if they're missing
2. Checks whether Kiro CLI is installed
3. Installs npm dependencies
4. Builds the React frontend
5. Compiles the Electron code
6. Sets up the Python virtual environment and installs the Python dependencies
7. Bundles the Python AI agent service
8. Packages the Electron app

### 3. Build Output

After a successful build, find your installer in the `app/` folder:

| Platform | File |
|----------|------|
| macOS | `Wiki Explorer-1.0.0-arm64.dmg` on Apple silicon, `Wiki Explorer-1.0.0-x64.dmg` on Intel, plus a `.zip` of the app |
| Windows | `Wiki Explorer-Setup-1.0.0.exe` |

The Mac app is built for the type of processor in the Mac you build it on.

---

## Installing

### macOS

1. Open the `.dmg` file in `app/` (for example `Wiki Explorer-1.0.0-arm64.dmg`).
2. Drag **Wiki Explorer** to the **Applications** folder.

<!-- TODO: Add screenshot of DMG installer -->
![DMG Installer](./images/install-dmg.png)

3. **First launch only**: Right-click the app → **Open** → Click **Open** in the dialog

   > This is required because the app isn't signed with an Apple Developer certificate. macOS Gatekeeper blocks unsigned apps by default. You only need to do this once.

### Windows

1. Run `app/Wiki Explorer-Setup-1.0.0.exe`.
2. Follow the installation wizard.
3. Choose an installation folder, or keep the default.

> macOS is the tested platform. The Windows app builds, but its AI features have not been tested there.

---

## First Run

<!-- TODO: Add screenshot of first run / empty state -->
![First Run](./images/first-run.png)

### Startup Checks

When the app starts, a small splash screen appears while it starts its AI agent
service and checks Kiro CLI. The main window stays closed until Kiro CLI is
installed and signed in, so nothing runs half set up.

**If Kiro CLI isn't installed**, you see **Wiki Explorer needs Kiro CLI**:

- **Install Kiro CLI** downloads the latest Kiro CLI from Kiro and installs it
  for you. The splash screen shows the download's progress (about 270 MB on a
  Mac, 140 MB on Linux, 360 MB on Windows). Then the app continues with signing
  in.
- **Retry** checks again, for example after you installed it yourself.
- **Open download page** opens [kiro.dev/cli](https://kiro.dev/cli).
- **Quit** closes the app.

What **Install Kiro CLI** does is what Kiro's own install command does:

- It checks the download against the checksum Kiro publishes for it, and on a
  Mac also checks that the program is signed by Kiro. If either check fails,
  nothing is installed.
- **macOS and Linux:** Kiro CLI goes in `~/.local/bin`, with no administrator
  password. If that folder isn't on your PATH, Kiro's installer adds it in your
  shell's startup file (for example `~/.zshrc`), after saving a backup, so
  `kiro-cli` also works in Terminal.
- **Windows:** the Kiro CLI installer runs with a progress bar and may ask you
  to approve it. This hasn't been tested on Windows yet.
- Kiro CLI keeps itself up to date afterwards.

If the install fails, the app says why. Click **OK**, then try again or install
it yourself.

**If Kiro CLI isn't signed in**, you see **Sign in to Kiro CLI**:

- **Sign in** opens a Terminal window that runs `kiro-cli login`. Follow the
  steps there. A browser window may open. The splash screen shows "Waiting for
  you to sign in to Kiro CLI..." and the app continues on its own once you're
  signed in. You can then close the Terminal window.
- **Retry** checks again, for example after you signed in yourself.
- **Quit** closes the app.

The app waits up to 10 minutes for you to sign in, then asks again. On Windows,
**Sign in** shows the command to run in a terminal instead. Run it, then click
**OK**.

If the AI agent service itself can't start, you see **Wiki Explorer could not
start its AI services.** with the reason, and **Retry** or **Quit**. See
[Troubleshooting](#troubleshooting).

Once the checks pass, the app opens on the wiki list. With no wikis yet, it says
**No wikis yet** and offers **Add your first wiki**.

### Background Services

The app runs two services in the background:

| Service | Port | Purpose |
|---------|------|---------|
| Local server | 3001, or the next free port | Shows the app and reads and writes your wiki files |
| AI agent service | 8000, or the next free port | Runs Kiro CLI for AI jobs and watches the open wiki's inbox |

If another program already uses a port, the app takes the next free one and
leaves that program alone. Both services accept connections only from this
computer. The app stops them when you quit.

Only one copy of the app runs at a time. Opening it again brings the running
copy to the front.

### AI Status

Inside a wiki, the sidebar's **AI Processing** section shows whether the AI is
available:

- A green lightning icon means the AI is ready.
- **offline** means it isn't. Hover over it to see why, for example "Kiro CLI is
  not signed in." New files wait in the inbox until the AI is back.

The app checks the status every 30 seconds.

---

## Adding Wikis

Click **Add wiki** on the wiki list. The **Add a wiki** dialog has two choices:

- **Create with AI**: the AI proposes a folder structure from your topics. Use
  this for a new wiki.
- **Add existing folder**: connect a folder you already have, or set up a new
  wiki that you build in your IDE.

<!-- TODO: Add screenshot of add wiki modal -->
![Add Wiki](./images/add-wiki.png)

### Option 1: Create with AI

1. Click **Add wiki**, then **Create with AI**.
2. Choose the parent folder. The new wiki gets its own folder inside it, named
   after the wiki. For example, "Work Notes" becomes `work-notes/`.
3. In **Create Wiki — Configure**, fill in:
   - **Wiki name**
   - **Topics you care about**. Click **Add topic** for more.
   - **What you'll drop into it**: the kinds of sources you'll add, such as
     meeting notes or articles. Click **Add source type** for more.
   - **Accent color**
4. Click **Propose Structure**. The AI suggests `raw/` folders for your sources
   and writes a short summary of the wiki.
5. In **Create Wiki — Review Structure**, check the proposed folders. You can
   rename them, change their descriptions, delete them, or click **Add folder**.
   `raw/inbox/` is always included.
6. Click **Create Wiki**. The app creates the folders, and the AI writes
   `wiki.md` (the wiki's operating manual), `wiki/index.md` and `wiki/log.md`.
   The app then installs rule files for Claude Code, Cursor, GitHub Copilot and
   Kiro, and opens the new wiki.

The wizard runs the same prompts as the `/create-wiki` IDE skill, so you get the
same wiki either way.

<!-- TODO: Add screenshot of create wiki wizard -->
![Create Wiki Wizard](./images/create-wiki.png)

The wizard creates:
```
work-notes/
├── wiki.md                            # The operating manual the AI follows
├── CLAUDE.md                          # Rules for Claude Code
├── .cursor/rules/wiki-assistant.mdc   # Rules for Cursor
├── .github/copilot-instructions.md    # Rules for GitHub Copilot
├── .kiro/steering/wiki.md             # Rules for Kiro
├── raw/
│   ├── inbox/                         # Drop new sources here
│   └── [your folders]/                # Where the AI files each source
└── wiki/
    ├── index.md                       # List of all pages
    ├── log.md                         # Record of what the AI did
    └── summaries/, people/, projects/, concepts/
```

### Option 2: Add an Existing Folder

1. Click **Add wiki**, then **Add existing folder**.
2. At the top of the dialog, click **Open existing folder**. The dialog opens on
   **Create new wiki**, which is Option 3.
3. Enter a **Wiki name**, then type the **Folder path** or click **Browse**.
4. Pick a **Color** and click **Add wiki**.

The app picks the mode itself. If the folder, or a folder directly inside it,
has a `raw/` or `wiki/` folder, it opens as a wiki. Otherwise it opens in
[Folder Mode](#folder-mode).

### Option 3: Build a Wiki in Your IDE

Use this if you'd rather run the setup in Cursor, VS Code, Windsurf or a
JetBrains IDE (IntelliJ IDEA, WebStorm, PyCharm).

1. Click **Add wiki**, then **Add existing folder**, and stay on **Create new
   wiki**.
2. Enter a **Wiki name**, a **Parent folder** and a **Color**, then click
   **Create wiki**. The dialog shows the folder it will create.
3. On the **Wiki created** screen, click your editor. The app copies the setup
   command to the clipboard and opens the folder in that editor. Only editors
   installed on your computer are listed.
4. Paste the command into the editor's AI chat (`/create-wiki`, or
   `create my wiki` in Cursor) and follow the steps.

Until the IDE has built the wiki, the folder opens in Folder Mode.

### Removing a Wiki

Hover over a wiki's card and click the trash icon, then click **Remove**. This
only takes the wiki off the list. Its files stay on disk.

---

## Navigation

### Wiki List

Each card shows the wiki's page count, source count and last activity date.
Click a card to open the wiki. Drop files on a card to add them to that wiki's
inbox. The AI only works on the wiki you have open, so files dropped on a card
wait in its inbox until you open that wiki.

### Sidebar

<!-- TODO: Add screenshot of sidebar -->
![Sidebar](./images/sidebar.png)

| Element | Description |
|---------|-------------|
| **Search…** | Finds pages whose title or text contains what you type |
| **Ask** | Ask the AI a question about the wiki |
| **Graph view** | Map of the pages and the links between them |
| **Activity log** | The wiki's record of what the AI has done |
| **Deleted pages** | Pages AI Edit deleted, which you can restore. Shown only when there are some. |
| Page list | Pages grouped by folder. Click a folder name to collapse it. |
| **Inbox** | Files waiting in `raw/inbox/` |
| **Add Source** | Upload files or paste text |
| **AI Processing** | Sources being added, and whether the AI is available |

Drag the sidebar's right edge to make it wider or narrower.

### Top Bar

- The sidebar button hides or shows the sidebar.
- **Wikis** goes back to the wiki list.
- **AI Edit** opens [AI Bulk Edit](#ai-bulk-edit).
- The theme button switches between the dark and brand themes.

### Page View

<!-- TODO: Add screenshot of page view -->
![Page View](./images/page-view.png)

- **Header**: the page's type, how many sources it cites (hover to see their
  paths), the date it was last updated, and its tags.
- **Tabs**: **View**, **Edit** and **History**. See
  [Editing and History](#editing-and-history).
- **Links**: click a wiki link to open that page.
- **Right panel**: **Backlinks** lists the pages that link to this one. **Links**
  lists the pages this one links to.

### Graph View

The graph view shows how your pages connect:

<!-- TODO: Add screenshot of graph view -->
![Graph View](./images/graph-view.png)

- **Dots**: each page is a dot, colored by its page type. Pages with more links
  have bigger dots.
- **Lines**: links between pages.
- **Interaction**: drag the background to pan, scroll to zoom, drag a dot to
  move it, and click a dot to open its page. Hover over a dot to see its type,
  link count and word count.
- **Controls**: zoom in, zoom out and reset buttons sit at the bottom right.
  **Filter**, at the top right, hides page types.

### Activity Log

Click **Activity log** to read the wiki's `wiki/log.md`. The AI adds an entry
when it works on the wiki, as `wiki.md` tells it to. Each entry shows a date, an
operation and a title:

| Operation | Meaning |
|-----------|---------|
| `init` | The wiki was created |
| `add` | A source was added |
| `ask` | A question was answered |
| `tidy` | A TIDY UP health check ran |
| `edit` | Pages were changed |

Older wikis may use `ingest`, `query` and `lint` instead of `add`, `ask` and
`tidy`.

The log only has what the AI wrote. Ask in the app only reads the wiki, so it
adds no entries. Edits you save in the app don't add entries either; they show
in the page's history.

`wiki.md` also describes a TIDY UP operation, which looks for contradictions,
orphan pages and broken links. The app has no button for it. Open the wiki in
your IDE and ask the assistant to "tidy up".

---

## AI Features

The app does its AI work by running Kiro CLI inside the wiki folder, signed in
with your account. The AI reads the wiki's own rules (`wiki.md` and the rule
files) and follows them, as an assistant in an IDE would. See [Privacy](#privacy)
for what the AI can and can't do.

The first time the AI works on a wiki, the app adds Kiro settings to the wiki's
`.kiro/` folder: `.kiro/agents/wiki-explorer-read.json`, `wiki-explorer-write.json`
and `wiki-explorer-create.json`, plus `.kiro/steering/wiki.md` if the wiki doesn't
have one.

### Ask

<!-- TODO: Add screenshot of Ask -->
![Ask](./images/ask.png)

Click **Ask** in the sidebar, type a question in **Ask a question about this
wiki…**, and press Enter.

The AI reads the wiki and answers from it, following the ASK steps in `wiki.md`.
Links in the answer open the pages it used, and **Pages used** lists them. An
answer can take a minute.

**Example questions:**
- "What are the main topics?"
- "Summarise my notes on X"
- "What changed this month?"

**Good to know:**
- Ask only reads. It never changes pages.
- Each question is answered on its own. The AI doesn't see your earlier questions.
- The conversation clears when you leave the Ask page.

### Adding Sources

A source is anything you want the wiki to learn from: a document, an email, a
note. You add it to the wiki's inbox, `raw/inbox/`, and the AI does the rest.

**Ways to add a source:**
- In the sidebar's **Add Source** section, drop files on **Drop files or click to
  upload**, or click it to pick files.
- Drop files on the wiki's card on the wiki list. They wait in the inbox until
  you open the wiki.
- Paste text: click **Paste text**, optionally enter a filename (`.md` is added
  for you), paste the text and click **Save to raw/**. The text is saved as a
  markdown file in the inbox. Without a filename, the app names it `note-`
  followed by a number.
- Put files straight into the wiki's `raw/inbox/` folder. In the desktop app,
  **Open inbox folder** opens it in Finder (File Explorer on Windows).

**Supported formats:**
- Markdown and plain text (`.md`, `.txt`, `.rst`)
- PDF documents
- Word documents (`.docx`)
- PowerPoint presentations (`.pptx`)
- Excel spreadsheets (`.xlsx`)
- Emails (`.eml`, `.msg`) and web archives (`.mht`, `.mhtml`)
- CSV, JSON, HTML and XML files
- EPUB books

The app also accepts older Office files (`.doc`, `.ppt`, `.xls`), `.rtf` and
`.odt`, but it may not be able to read the text in them. If one fails, save it as
a newer Office file or a PDF and add it again. You can upload images (`.png`,
`.jpg`, `.gif`, `.webp`), but the AI doesn't process them. Each file can be up to
50 MB, and you can upload up to 20 files at a time.

**What happens:**
1. The app sees the new file in the inbox and queues it. The AI only works on the
   wiki you have open: when you open a wiki, the files already waiting in its
   inbox are queued too. Sources are added one at a time.
2. Files that aren't plain text (PDFs, Office files, EPUB and RTF files, emails
   and web archives) get a readable text copy beside the original, named like
   `report.pdf.md`. The AI reads the copy and cites the original. Text copies
   don't appear in the Inbox list and don't count as sources.
3. The AI decides which `raw/` folder the file belongs in and gives it a dated
   name, following the wiki's `wiki.md`. The app moves the file (and its text
   copy) there. It never overwrites an existing file.
4. The AI adds the source as `wiki.md` describes. With the standard rules, it
   writes a summary page in `wiki/summaries/`, creates or updates people, project
   and concept pages, links them together, and updates `index.md` and `log.md`.
5. The app records every page the AI changed in that page's history, as
   **Added by AI**.

A document takes one to two minutes.

**Example:** you drop a meeting email into the inbox. The AI might file it as
`raw/emails/2026-10-20-offsite.eml`, with its text copy
`raw/emails/2026-10-20-offsite.eml.md` beside it. It then writes a summary page
and creates or updates a page for each person in the meeting.

<!-- TODO: Add screenshot of inbox processing -->
![Inbox Processing](./images/inbox-processing.png)

**Following progress:** the **AI Processing** section shows **Processing…**,
then where the file was filed and a **→ wiki page** link to its summary. A notice
also appears at the top right. It says **Processing file...**, then **Added to
the wiki** with where the file went and how many pages were updated. If something
goes wrong, it says **Processing failed** with the reason.

**When the AI isn't available:** files wait in the inbox. The app processes them
once Kiro CLI is ready again. Files you drop into the inbox while the app is
closed, or while the wiki isn't open, are picked up the next time you open the
wiki.

**When you leave a wiki** (back to the wiki list, or into another wiki), the AI
stops working on it. A source it's already adding is finished. Files still
waiting stay in the inbox and are added the next time you open the wiki.

**Trying again:** hover over a file in the sidebar's **Inbox** list and click
**Ingest** to queue it again, for example after a failure.

### AI Bulk Edit

Describe a change in plain words and the AI makes it across the wiki. You review
the changes before anything is saved.

1. Click **AI Edit** in the top bar.
2. Under **Describe the changes you want to make**, type an instruction, for
   example "Replace all mentions of Jessica with Amanda". Click **Preview** or
   press Enter.
3. The AI follows the wiki's rules on a copy of the wiki and shows you the
   changes. Nothing changes in your wiki until you apply them. This can take a
   few minutes.
4. Review the results. The AI's own note about what it did appears above the
   list. Each changed page has a card with the number of changes and a **Diff**
   button. A page the AI wants to delete has a red **Delete page** card; click
   **Page** to see the text that would be removed. All pages start selected.
   Click a page's checkbox to leave it out.
5. Click **Apply Selected** or **Apply All**. **Cancel** discards the preview.

If the AI changed nothing, you see **No pages changed** with its reply. That
happens when it only reports what it found, for example after "identify
duplicates", or when it explains why it made no change. To act on the reply:

- Click **Make these changes** to have the AI make the changes it suggested.
- Or type your own answer in the reply box, for example "Merge 1 and 3, leave
  2", and click **Send**.

The AI then works on a fresh copy of the wiki with your earlier instruction and
its reply in mind, and you review the changes as usual. Each reply is another AI
run, so it takes as long as the first. Typing a new instruction at the top and
clicking **Preview** starts over.

The AI can't delete files itself. When a page should go, for example a
duplicate it merged into another page, it asks the app to delete it, and the
page is deleted only if you apply that card. It can't delete the wiki's
`index.md` or `log.md`. See [Deleted Pages](#deleted-pages) to bring one back.

If a page changed after the preview, by you or by the AI adding a source, Apply
skips it rather than overwrite it. The message lists the skipped pages. Click
**Preview** again to include them.

Applied changes show in each page's history as **AI bulk edit**, with your
instruction.

---

## Editing and History

### Editing a Page

1. Open a page and click **Edit**.
2. The editor opens side by side: the **Markdown** text on the left and a
   **Preview** on the right. Use **View**, **Edit** and **Split** to change the
   layout.
3. Optionally, type an **Edit reason**. It shows in the page's history.
4. Click **Save** (Cmd+S or Ctrl+S), or **Cancel** (Esc).

If you cancel with unsaved changes, the app asks you to **Keep editing** or
**Discard changes**.

The editor shows the page text without its frontmatter, the block at the top
with the title, type, sources and dates. Saving keeps that block as it is and
sets its `updated:` date to today.

### Page History

Click **History** on a page to see every change the app recorded, newest first.

| Label | What it means |
|-------|---------------|
| **Manual edit** | You saved the page in the app's editor |
| **Added by AI** | The AI created or updated the page while adding a source, for example "Updated from raw/emails/2026-10-20-offsite.eml" |
| **AI bulk edit** | You applied a change from AI Edit. Shows your instruction. |
| **Restored** | You restored an earlier version |

- **All**, **Manual** and **AI** filter the list.
- **Diff** shows what changed: removed lines in red with `-`, added lines in
  green with `+`.
- **Restore** returns the page to how it was right after that change. Only the
  `updated:` date differs: it's set to today. The restore is itself recorded as a
  **Restored** entry, so you can undo it.

The newest entry, marked **Latest**, has no **Restore** button. Very old entries,
recorded by earlier versions of the app, don't hold the full page text, so they
can't be restored and have no **Restore** button either.

History covers changes made through the app. Edits made in an IDE or another
editor don't appear. The history is stored in the wiki's `wiki/.changelog/`
folder, one file per day, and the History tab shows the 50 most recent changes.

### Deleted Pages

When AI Edit has deleted pages, the sidebar shows **Deleted pages** with how
many there are. It lists each page, when it was deleted and the instruction
behind it. **Restore page** brings the page back with the text it had when it
was deleted (its `updated:` date is set to today) and opens it. The restore
shows in the page's history as **Restored**.

Opening a link to a deleted page shows **This page was deleted** with the same
**Restore page** button.

A page can't be restored while another page with the same name exists.

---

## Privacy

- **Your files stay on your computer.** The app reads and writes your wiki
  folders where they are. It doesn't upload them anywhere.
- **The AI model runs online.** To do its work, Kiro CLI sends the text the AI
  reads to its AI model, using your Kiro account. That text includes your
  question or instruction and the pages and sources the AI opens.
- **The AI has no other way out.** It has no tools to upload files, browse the
  web or call other services, and it can't run commands. It can only read,
  search and, for some jobs, write files inside the wiki folder.
- **Limited write access:**
  - Ask can only read.
  - Adding a source and AI Edit can write only under `wiki/`. AI Edit works on a
    copy of the wiki, and nothing changes until you apply.
  - Creating a wiki can also write `wiki.md`.
  - The AI can never change your sources in `raw/`, or the `.kiro/` and `.git/`
    folders. The app itself moves files from the inbox into `raw/`, and never
    overwrites a file.
- **Local only.** The app's services accept connections only from this
  computer. They refuse requests from other computers and from other websites
  open in your browser.

---

## Folder Mode

For plain markdown folders without the wiki structure:

<!-- TODO: Add screenshot of folder mode -->
![Folder Mode](./images/folder-mode.png)

A folder opens in Folder Mode when neither it nor a folder directly inside it has
a `raw/` or `wiki/` folder. The sidebar header says **Folder** instead of
**Wiki**, and the page list shows every markdown file in the folder.

**Differences from Wiki Mode:**

| Feature | Wiki Mode | Folder Mode |
|---------|-----------|-------------|
| Structure | `wiki/` + `raw/` folders | Any folder of markdown files |
| Inbox and Add Source | ✅ Available | ❌ Hidden |
| Graph view | ✅ Full graph | ❌ Hidden |
| Activity log | ✅ Available | ❌ Hidden |
| Edit and History tabs | ✅ Available | ✅ Available |
| Ask and AI Edit | ✅ Available | ❌ Shown, but they report "This wiki has no raw/ or wiki/ folder." |

In Folder Mode, page history is stored in a `.changelog/` folder at the top of
the folder.

**When to use Folder Mode:**
- Existing note collections, such as Obsidian folders
- Simple documentation folders
- When you only want to read and edit pages, without AI features

---

## Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| `Enter` | Send a question in Ask, or preview in AI Edit |
| `Cmd+S` / `Ctrl+S` | Save in the page editor |
| `Esc` | Cancel editing a page |

---

## Running from Source

For development, or if you prefer not to build an installer.

### Start with AI

```bash
./run
```

On Windows:
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\start-ai.ps1
```

This installs the dependencies, then starts these on `127.0.0.1`:
- the Python AI agent service (port 8000)
- the Express API server (port 3001)
- the Vite dev server, with hot reload (port 5173)

Open http://localhost:5173 in your browser. Press Ctrl+C to stop everything. Logs
go to the `.ai-logs/` folder in the project. The AI agent service writes
`.ai-logs/agents.log`.

Kiro CLI must be installed and signed in, and the script warns you if it isn't.
In the browser, the app shows a full-page screen until Kiro CLI is ready:
**Wiki Explorer needs Kiro CLI** with the download link, or **Sign in to Kiro
CLI** with the command to run (`kiro-cli login`). The screen clears on its own.

### Start without AI

```bash
./scripts/start.sh      # macOS/Linux
.\scripts\start.ps1     # Windows
```

This starts only the app, for browsing and editing. `start.sh` also opens it in
your browser. The app shows **AI services are not running**. Click **Continue
without AI features** to go on.

---

## Updating

### Update the App

```bash
cd wiki-explorer
git pull
./scripts/build-app.sh
```

Then reinstall from the new `app/` output. Your wikis and your list of wikis
stay as they are.

---

## Troubleshooting

### Startup

**"Wiki Explorer needs Kiro CLI", but Kiro CLI is installed**

An app opened from Finder or the Dock doesn't get your Terminal's `PATH`. The app
looks for `kiro-cli` on the `PATH` it has, and in `~/.local/bin`,
`~/.toolbox/bin`, `/opt/homebrew/bin` and `/usr/local/bin`. Run `which kiro-cli`
in Terminal to see where yours is. If it's somewhere else, start the app from
Terminal and tell it where Kiro CLI is:

```bash
KIRO_CLI_PATH="$(which kiro-cli)" "/Applications/Wiki Explorer.app/Contents/MacOS/Wiki Explorer"
```

**"Sign in to Kiro CLI" keeps coming back**

Run `kiro-cli login` in Terminal yourself and finish the steps, then click
**Retry**. `kiro-cli whoami` shows whether you're signed in.

**"An older AI agent service is already running on port 8000"**

This only happens when running the app from source (`npm run electron:dev`),
which uses port 8000 and reuses an AI agent service already running there. An
older one is running, for example from `./run`. Stop it with Ctrl+C, or find it
with `lsof -i :8000`, then click **Retry**.

**"Another program is using port 8000, which the AI agent service needs in development."**

Also only when running from source. Stop that program (`lsof -i :8000` shows
it), or use the packaged app, which picks a free port.

**"Wiki Explorer could not start its AI services." with "The AI agent service is not responding."**

The AI agent service started but stopped answering. Click **Retry**, which starts
it again.

**"Wiki Explorer could not start its local server."**

The window can't open without it. Quit any other copy of Wiki Explorer and click
**Retry**.

### AI Features

**AI Processing says "offline", or Ask says "Kiro CLI is not signed in"**

Kiro CLI signed out while the app was running. Run `kiro-cli login` in Terminal.
New files wait in the inbox meanwhile, and the app processes them once you're
signed in.

**"The AI agent service is not running."**

Quit and reopen the app. If you run it from source, check that `./run` is still
running and look at `.ai-logs/agents.log`.

**Adding a source failed**

The notice says **Processing failed** with the reason, and the **AI Processing**
section shows it too.

- If it failed before the file was filed, the file stays in the inbox. This
  happens, for example, when the AI can't decide where the file goes, or when
  the app can't read a document's text ("No text could be extracted from
  report.pdf"). Fix the cause if you can, then hover over the file in the
  **Inbox** list and click **Ingest** to try again. Files left in the inbox are
  also queued again the next time the app starts.
- If it failed after the file was filed, the file is already in its `raw/`
  folder and no longer in the Inbox list. Any pages the AI changed before it
  stopped are in their history. To finish, open the wiki in your IDE and ask the
  assistant to ADD that file.
- One AI run stops after 15 minutes ("Kiro CLI timed out after 900s").

**Files sit in the inbox and nothing happens**

Check the **AI Processing** section. If it says **offline**, see above. The AI
only works on the wiki you have open, so open the wiki whose inbox has the
files. Sources are added one at a time, so a file may be waiting its turn.
Images are never processed.

**Ask or AI Edit says "This wiki has no raw/ or wiki/ folder."**

The wiki is in [Folder Mode](#folder-mode). Ask and AI Edit need a wiki's
`raw/` or `wiki/` folder.

**AI Edit skipped some pages**

Those pages changed after the preview. Click **Preview** again to include them.

**AI Edit says "No preview … Preview the edit again."**

Previews are lost when the app restarts. Click **Preview** again.

**Creating a wiki fails**

- "already exists and isn't empty": a folder with the wiki's name already exists
  in the parent folder. Choose another name or parent folder.
- "The AI agent did not propose any folders.": click **Propose Structure** again.

**"No raw/inbox/ folder" in the sidebar**

Run `/create-wiki` in your IDE to set up the folder structure, as the message
says.

**"Outlook emails not captured"**

Outlook for Mac drags emails in a format the app can't read. Click **Open Inbox in
Finder** and drag the emails into that folder instead.

### Build Errors

**"Node.js not found"**
```bash
# Verify Node is installed
node --version

# If not installed, see Prerequisites section
```

**"Python 3.10 or newer is required"**
```bash
# Verify Python is installed
python3 --version

# On Windows, try:
python --version
```

macOS includes Python 3.9, which is too old. Install a newer one with
`brew install python@3.12`.

**TypeScript errors**
```bash
# Clean and rebuild
rm -rf node_modules dist
npm install
npm run build
```

### Check the AI Agent Service

```bash
curl http://127.0.0.1:8000/health
```

The reply shows `"ready"`, whether Kiro CLI is `"installed"` and `"signed_in"`,
and a `"detail"` message.

### Port Conflicts

The desktop app picks free ports itself: the first free one from 3001 for its
server and from 8000 for its AI agent service. A port counts as taken if
another program listens on it at `127.0.0.1` or `::1`.

Running from source uses fixed ports. If they're already in use:

| Port | Service | Fix |
|------|---------|-----|
| 5173 | Vite (running from source) | `lsof -i :5173`, then stop that process |
| 3001 | Express (running from source) | `lsof -i :3001`, then stop that process |
| 8000 | AI agent service (running from source) | `lsof -i :8000`, then stop that process |

`./run` stops earlier copies of its own services on these ports before it
starts.

---

## Uninstalling

### macOS

1. Drag **Wiki Explorer** from Applications to Trash
2. Optionally remove the app's data, which holds your list of wikis and the
   app's settings:
   ```bash
   rm -rf ~/Library/Application\ Support/wiki-explorer-ui
   ```

### Windows

1. Settings → Apps → Wiki Explorer → Uninstall
2. Optionally remove the app's data:
   ```powershell
   Remove-Item -Recurse "$env:APPDATA\wiki-explorer-ui"
   ```

Kiro CLI is a separate program. Uninstalling Wiki Explorer leaves it installed.

### Your Wiki Data

Your wiki folders are **not** deleted when uninstalling. They remain wherever you
created them. Each wiki keeps its rule files and the
`.kiro/agents/wiki-explorer-*.json` files the app added. You can delete those
three files if you no longer use the app.
