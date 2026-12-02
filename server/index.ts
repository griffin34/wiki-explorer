import express from 'express'
import cors from 'cors'
import multer from 'multer'
import http, { createServer } from 'http'
import { WebSocketServer, WebSocket } from 'ws'
import chokidar from 'chokidar'
import matter from 'gray-matter'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { randomUUID } from 'crypto'
import { exec, execFile } from 'child_process'
import { promisify } from 'util'

const execAsync = promisify(exec)
const execFileAsync = promisify(execFile)

// ─── Security Helpers ─────────────────────────────────────────────────────────

/** Validate that a resolved path is within the allowed base directory */
function isPathWithinBase(filePath: string, baseDir: string): boolean {
  const resolvedPath = path.resolve(filePath)
  const resolvedBase = path.resolve(baseDir)
  return resolvedPath.startsWith(resolvedBase + path.sep) || resolvedPath === resolvedBase
}

/** Sanitize a page ID to prevent directory traversal */
function sanitizePageId(pageId: string): string {
  // Remove any ../ sequences and leading slashes
  return pageId
    .split('/')
    .filter(segment => segment !== '..' && segment !== '.' && segment !== '')
    .join('/')
}

/** Allowed file extensions for upload */
const ALLOWED_UPLOAD_EXTENSIONS = new Set([
  '.md', '.txt', '.pdf', '.doc', '.docx', '.ppt', '.pptx',
  '.xls', '.xlsx', '.csv', '.json', '.html', '.htm', '.xml',
  '.rst', '.rtf', '.odt', '.epub', '.png', '.jpg', '.jpeg', '.gif', '.webp',
  // Email formats
  '.eml', '.msg', '.mht', '.mhtml'
])

/** Max file size: 50MB */
const MAX_FILE_SIZE = 50 * 1024 * 1024

/** Max files per upload request */
const MAX_FILES_PER_REQUEST = 20

// Handle both ESM (dev) and CJS (bundled production) modes
const __dirname = typeof import.meta?.url !== 'undefined' 
  ? path.dirname(fileURLToPath(import.meta.url))
  : path.dirname(__filename)

// WIKI_DATA_DIR can be overridden by Electron or in tests
/* v8 ignore next */
const DATA_DIR = process.env.WIKI_DATA_DIR ?? path.resolve(__dirname, '../data')
const VAULTS_FILE = path.join(DATA_DIR, 'vaults.json')
// WIKI_TEMPLATE_DIR can be overridden by Electron for unpacked resources
const WIKI_TEMPLATE_DIR = process.env.WIKI_TEMPLATE_DIR ?? path.resolve(__dirname, '../wiki-template')

// ─── Agent Service Proxy ──────────────────────────────────────────────────────
const AGENT_URL = new URL(process.env.AGENT_SERVICE_URL ?? 'http://127.0.0.1:8000')

/** Quick calls (status, queue, registration). */
const AGENT_SHORT_TIMEOUT_MS = 30_000
/** Agent jobs (ASK, create, bulk edit preview) can run for many minutes; the agent
 * service gives one run up to AGENT_TIMEOUT (15 minutes by default). */
const AGENT_JOB_TIMEOUT_MS = 20 * 60_000

const AGENT_DOWN = 'Agent service not running'

interface AgentReply {
  status: number
  body: unknown
}

/**
 * Call the Python agent service. Uses node:http rather than fetch, whose
 * default 5-minute header timeout is shorter than an agent job.
 */
function callAgent(
  agentPath: string,
  options: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<AgentReply> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
    const req = http.request(
      {
        hostname: AGENT_URL.hostname,
        port: AGENT_URL.port || 80,
        path: agentPath,
        method: options.method ?? 'GET',
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : {},
        timeout: options.timeoutMs ?? AGENT_SHORT_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('error', reject)
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8')
          let body: unknown = {}
          try {
            body = text ? JSON.parse(text) : {}
          } catch {
            body = { error: text }
          }
          resolve({ status: res.statusCode ?? 502, body })
        })
      },
    )
    req.on('timeout', () => req.destroy(new Error('The AI agent took too long to answer.')))
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

/** FastAPI errors carry `detail` (a string, or a list for validation errors).
 * The UI reads `error`, so copy a readable message there. */
function withErrorMessage(status: number, body: unknown): unknown {
  if (status < 400 || !body || typeof body !== 'object' || 'error' in body) return body
  const detail = (body as { detail?: unknown }).detail
  if (typeof detail === 'string') return { ...body, error: detail }
  if (Array.isArray(detail)) {
    const msgs = detail.map((d) => (d && typeof d === 'object' && 'msg' in d ? String(d.msg) : String(d)))
    return { ...body, error: `Invalid request: ${msgs.join('; ')}` }
  }
  return body
}

/** Forward a request to the agent service and relay its answer. */
async function forwardToAgent(
  res: express.Response,
  agentPath: string,
  options: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<void> {
  try {
    const r = await callAgent(agentPath, options)
    res.status(r.status).json(withErrorMessage(r.status, r.body))
  } catch (err) {
    const refused = (err as NodeJS.ErrnoException)?.code === 'ECONNREFUSED'
    res
      .status(refused ? 503 : 504)
      .json({ error: refused ? AGENT_DOWN : err instanceof Error ? err.message : String(err) })
  }
}

// ─── Wiki Config ──────────────────────────────────────────────────────────────

interface WikiConfig {
  id: string
  name: string
  path: string
  color: string
  createdAt: string
}

function loadWikis(): WikiConfig[] {
  try {
    const raw = fs.readFileSync(VAULTS_FILE, 'utf-8')
    /* v8 ignore next */
    return (JSON.parse(raw) as { vaults: WikiConfig[] }).vaults ?? []
  } catch {
    return []
  }
}

function saveWikis(wikis: WikiConfig[]): void {
  fs.mkdirSync(DATA_DIR, { recursive: true })
  fs.writeFileSync(VAULTS_FILE, JSON.stringify({ vaults: wikis }, null, 2))
}

function getWiki(id: string): WikiConfig | undefined {
  return loadWikis().find((v) => v.id === id)
}

const SKIP_COPY = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', 'ehthumbs.db'])

function copyDirRecursive(src: string, dest: string): void {
  const entries = fs.readdirSync(src, { withFileTypes: true })
  for (const entry of entries) {
    /* v8 ignore next */
    if (SKIP_COPY.has(entry.name)) continue
    const srcPath = path.join(src, entry.name)
    const destPath = path.join(dest, entry.name)
    if (entry.isDirectory()) {
      fs.mkdirSync(destPath, { recursive: true })
      copyDirRecursive(srcPath, destPath)
    } else {
      fs.copyFileSync(srcPath, destPath)
    }
  }
}

// ─── Wiki Path Helpers ────────────────────────────────────────────────────────

// The LLM creates a named subfolder inside the registered path, so the real
// content root may be one level down (e.g. <path>/<wiki-name>/raw/inbox).
// These helpers scan up to 1 level deep to find the actual content root.
function findContentRoot(v: WikiConfig): string | null {
  // Direct match: raw/ or wiki/ sit right at v.path
  if (fs.existsSync(path.join(v.path, 'raw')) || fs.existsSync(path.join(v.path, 'wiki'))) {
    return v.path
  }
  // One level down: look for a subdirectory that contains raw/ or wiki/
  try {
    const entries = fs.readdirSync(v.path, { withFileTypes: true })
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue
      const sub = path.join(v.path, e.name)
      if (fs.existsSync(path.join(sub, 'raw')) || fs.existsSync(path.join(sub, 'wiki'))) {
        return sub
      }
    }
  /* v8 ignore next */
  } catch { /* ignore */ }
  return null
}

// Returns true when the folder has a proper wiki/raw directory structure.
// Plain markdown folders (no wiki/ or raw/) use "folder" mode instead.
const isWikiMode = (v: WikiConfig): boolean => findContentRoot(v) !== null

const wikiDir = (v: WikiConfig) => path.join(findContentRoot(v) ?? v.path, 'wiki')
const inboxDir = (v: WikiConfig) => {
  const root = findContentRoot(v)
  return root ? path.join(root, 'raw', 'inbox') : null
}
const rawDir = (v: WikiConfig) => {
  const root = findContentRoot(v)
  return root ? path.join(root, 'raw') : null
}

// Base directory used to compute page IDs for each mode
const pageBaseDir = (v: WikiConfig): string =>
  isWikiMode(v) ? wikiDir(v) : v.path

// ─── File Utilities ───────────────────────────────────────────────────────────

function safeRead(filePath: string): string | null {
  try { return fs.readFileSync(filePath, 'utf-8') } catch { return null }
}

function getAllMdFiles(dir: string): string[] {
  const results: string[] = []
  /* v8 ignore next */
  if (!fs.existsSync(dir)) return results
  function walk(d: string) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(d, entry.name)
      /* v8 ignore start */
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.md')) results.push(full)
      /* v8 ignore stop */
    }
  }
  walk(dir)
  return results
}

/** Formats the agent service saves a readable text copy for, as `<name>.<ext>.md`
 * beside the original (agents/services/text_copies.py). */
const TEXT_COPY_SOURCE_EXTENSIONS = new Set([
  '.pdf', '.docx', '.doc', '.pptx', '.ppt', '.xlsx', '.xls',
  '.odt', '.epub', '.rtf', '.eml', '.msg', '.mht', '.mhtml',
])

/** True for `report.pdf.md` (a text copy), false for `notes.md`. */
function isTextCopy(fileName: string): boolean {
  if (!fileName.toLowerCase().endsWith('.md')) return false
  return TEXT_COPY_SOURCE_EXTENSIONS.has(path.extname(fileName.slice(0, -3)).toLowerCase())
}

/** Every source file under raw/ (inbox and filed folders), without text copies
 * or hidden files. */
function getAllRawFiles(v: WikiConfig): string[] {
  const results: string[] = []
  const root = rawDir(v)
  if (!root || !fs.existsSync(root)) return results
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const p = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(p)
      else if (entry.isFile() && !isTextCopy(entry.name)) results.push(p)
    }
  }
  walk(root)
  return results
}

function extractLinks(content: string): string[] {
  const links: string[] = []
  const re = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g
  let m: RegExpExecArray | null
  while ((m = re.exec(content)) !== null) links.push(m[1].trim())
  return [...new Set(links)]
}

function pageIdFromPath(filePath: string, v: WikiConfig): string {
  return path.relative(pageBaseDir(v), filePath)
    .replace(/\.md$/, '')
    .replace(/\\/g, '/')   // normalize Windows backslashes → forward slashes for URLs
}

// ─── Wiki Stats ───────────────────────────────────────────────────────────────

function wikiStats(v: WikiConfig) {
  const wikiMode = isWikiMode(v)
  const pages = getAllMdFiles(wikiMode ? wikiDir(v) : v.path)
  const sources = wikiMode ? getAllRawFiles(v) : []
  const logPath = path.join(wikiDir(v), 'log.md')
  let lastActivity = v.createdAt
  if (fs.existsSync(logPath)) {
    const stat = fs.statSync(logPath)
    lastActivity = stat.mtime.toISOString().split('T')[0]
  }
  return { pageCount: pages.length, sourceCount: sources.length, lastActivity }
}

// ─── Express App ──────────────────────────────────────────────────────────────

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3001

// ─── Local-only access ────────────────────────────────────────────────────────
// The server listens on loopback only (see httpServer.listen below). Web pages
// open in the user's browser can still reach loopback, so requests must also
// name a loopback host (blocks DNS rebinding) and come from the app's own pages
// (blocks other sites from reading the wikis or starting AI jobs).

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
const VITE_DEV_PORT = 5173

const ALLOWED_ORIGINS = new Set(
  [PORT, VITE_DEV_PORT].flatMap((p) => [`http://localhost:${p}`, `http://127.0.0.1:${p}`])
)

/** True for a Host header naming a loopback address (any port). */
function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]
  return LOOPBACK_HOSTS.has(name.toLowerCase())
}

/** Requests without an Origin header (curl, the agent service, Electron's main
 * process) are allowed; browsers send one on cross-site requests. */
function isAllowedOrigin(origin: string | undefined): boolean {
  return origin === undefined || ALLOWED_ORIGINS.has(origin)
}

const app = express()
app.use((req, res, next) => {
  if (!isLoopbackHost(req.headers.host)) return res.status(403).json({ error: 'Forbidden host' })
  if (!isAllowedOrigin(req.headers.origin)) return res.status(403).json({ error: 'Forbidden origin' })
  next()
})
app.use(cors({ origin: [...ALLOWED_ORIGINS] }))
app.use(express.json())

// ─── IDE Detection & Launch ───────────────────────────────────────────────────

interface IDEInfo {
  id: string
  name: string
}

/* v8 ignore start */
async function commandExists(cmd: string): Promise<boolean> {
  const check = process.platform === 'win32' ? `where "${cmd}"` : `which "${cmd}"`
  try { await execAsync(check); return true } catch { return false }
}

/** Expand common Windows env vars in a path string */
function winExpand(p: string): string {
  return p
    .replace(/%LOCALAPPDATA%/gi, process.env.LOCALAPPDATA ?? '')
    .replace(/%APPDATA%/gi, process.env.APPDATA ?? '')
    .replace(/%PROGRAMFILES%/gi, process.env.PROGRAMFILES ?? 'C:\\Program Files')
    .replace(/%PROGRAMFILES\(X86\)%/gi, process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)')
    .replace(/%USERPROFILE%/gi, process.env.USERPROFILE ?? '')
}

/** Find the first existing file from a list of candidate paths (Windows, supports env vars) */
function findWinExe(candidates: string[]): string | null {
  for (const c of candidates) {
    const expanded = winExpand(c)
    if (fs.existsSync(expanded)) return expanded
  }
  return null
}

/** Search JetBrains Toolbox app dirs for an exe matching a glob-like prefix */
function findJetBrainsExe(appDirPrefix: string, exeName: string): string | null {
  const toolboxApps = winExpand('%LOCALAPPDATA%\\JetBrains\\Toolbox\\apps')
  if (!fs.existsSync(toolboxApps)) return null
  try {
    const entries = fs.readdirSync(toolboxApps)
    const match = entries.find((e) => e.toLowerCase().startsWith(appDirPrefix.toLowerCase()))
    if (!match) return null
    // Toolbox structure: apps/<AppDir>/ch-0/<build>/bin/<exe>
    const appRoot = path.join(toolboxApps, match, 'ch-0')
    if (!fs.existsSync(appRoot)) return null
    const builds = fs.readdirSync(appRoot).sort().reverse() // newest build first
    for (const build of builds) {
      const candidate = path.join(appRoot, build, 'bin', exeName)
      if (fs.existsSync(candidate)) return candidate
    }
  } catch { /* ignore */ }
  return null
}
/* v8 ignore stop */

// IDE definitions — detection candidates + launch strategy per platform
const IDE_DEFS: Array<{
  id: string
  name: string
  mac: { apps: string[]; macAppName: string; cli: string }
  win: { exes: string[]; cli: string; toolboxPrefix?: string; toolboxExe?: string }
  linux: { cli: string }
}> = [
  {
    id: 'cursor',
    name: 'Cursor',
    mac: { apps: ['/Applications/Cursor.app'], macAppName: 'Cursor', cli: 'cursor' },
    win: { exes: ['%LOCALAPPDATA%\\Programs\\cursor\\Cursor.exe', '%USERPROFILE%\\AppData\\Local\\Programs\\cursor\\Cursor.exe'], cli: 'cursor' },
    linux: { cli: 'cursor' },
  },
  {
    id: 'vscode',
    name: 'VS Code',
    mac: { apps: ['/Applications/Visual Studio Code.app'], macAppName: 'Visual Studio Code', cli: 'code' },
    win: { exes: ['%LOCALAPPDATA%\\Programs\\Microsoft VS Code\\Code.exe', '%PROGRAMFILES%\\Microsoft VS Code\\Code.exe'], cli: 'code' },
    linux: { cli: 'code' },
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    mac: { apps: ['/Applications/Windsurf.app'], macAppName: 'Windsurf', cli: 'windsurf' },
    win: { exes: ['%LOCALAPPDATA%\\Programs\\Windsurf\\Windsurf.exe', '%LOCALAPPDATA%\\Programs\\windsurf\\Windsurf.exe'], cli: 'windsurf' },
    linux: { cli: 'windsurf' },
  },
  {
    id: 'intellij',
    name: 'IntelliJ IDEA',
    mac: { apps: ['/Applications/IntelliJ IDEA.app', '/Applications/IntelliJ IDEA CE.app', '/Applications/IntelliJ IDEA Ultimate.app'], macAppName: 'IntelliJ IDEA', cli: 'idea' },
    win: { exes: ['%PROGRAMFILES%\\JetBrains\\IntelliJ IDEA\\bin\\idea64.exe'], cli: 'idea', toolboxPrefix: 'IDEA', toolboxExe: 'idea64.exe' },
    linux: { cli: 'idea' },
  },
  {
    id: 'webstorm',
    name: 'WebStorm',
    mac: { apps: ['/Applications/WebStorm.app'], macAppName: 'WebStorm', cli: 'webstorm' },
    win: { exes: ['%PROGRAMFILES%\\JetBrains\\WebStorm\\bin\\webstorm64.exe'], cli: 'webstorm', toolboxPrefix: 'WebStorm', toolboxExe: 'webstorm64.exe' },
    linux: { cli: 'webstorm' },
  },
  {
    id: 'pycharm',
    name: 'PyCharm',
    mac: { apps: ['/Applications/PyCharm.app', '/Applications/PyCharm CE.app', '/Applications/PyCharm Professional Edition.app'], macAppName: 'PyCharm', cli: 'pycharm' },
    win: { exes: ['%PROGRAMFILES%\\JetBrains\\PyCharm\\bin\\pycharm64.exe', '%PROGRAMFILES%\\JetBrains\\PyCharm Community Edition\\bin\\pycharm64.exe'], cli: 'pycharm', toolboxPrefix: 'PyCharm', toolboxExe: 'pycharm64.exe' },
    linux: { cli: 'pycharm' },
  },
]

/* v8 ignore start */
app.get('/api/detect-ides', async (_req, res) => {
  const detected: IDEInfo[] = []

  for (const def of IDE_DEFS) {
    let found = false

    if (process.platform === 'darwin') {
      found = def.mac.apps.some((p) => fs.existsSync(p)) || await commandExists(def.mac.cli)
    } else if (process.platform === 'win32') {
      const exeFound = findWinExe(def.win.exes) !== null
      const toolboxFound = def.win.toolboxPrefix
        ? findJetBrainsExe(def.win.toolboxPrefix, def.win.toolboxExe!) !== null
        : false
      found = exeFound || toolboxFound || await commandExists(def.win.cli)
    } else {
      found = await commandExists(def.linux.cli)
    }

    if (found) detected.push({ id: def.id, name: def.name })
  }

  res.json(detected)
})

/* v8 ignore stop */

app.post('/api/open-in-ide', async (req, res) => {
  const { ide, path: folderPath } = req.body as { ide?: string; path?: string }
  if (!ide || !folderPath) return res.status(400).json({ error: 'ide and path are required' })

  // Security: validate the path exists and is a directory
  if (!fs.existsSync(folderPath) || !fs.statSync(folderPath).isDirectory()) {
    return res.status(400).json({ error: 'Invalid folder path' })
  }

  const def = IDE_DEFS.find((d) => d.id === ide)
  /* v8 ignore next */
  if (!def) return res.status(400).json({ error: `Unknown IDE: ${ide}` })

  /* v8 ignore start */
  try {
    // Security: use execFile instead of execAsync to avoid shell injection
    if (process.platform === 'darwin') {
      const appExists = def.mac.apps.some((p) => fs.existsSync(p))
      if (appExists) {
        await execFileAsync('open', ['-a', def.mac.macAppName, folderPath])
      } else {
        await execFileAsync(def.mac.cli, [folderPath])
      }
    } else if (process.platform === 'win32') {
      const exePath = findWinExe(def.win.exes)
        ?? (def.win.toolboxPrefix ? findJetBrainsExe(def.win.toolboxPrefix, def.win.toolboxExe!) : null)
      if (exePath) {
        await execFileAsync(exePath, [folderPath])
      } else {
        await execFileAsync(def.win.cli, [folderPath])
      }
    } else {
      await execFileAsync(def.linux.cli, [folderPath])
    }
    res.json({ ok: true })
  } catch (err) {
    res.status(500).json({ error: String(err) })
  }
  /* v8 ignore stop */
})

// ─── Native Folder Picker ─────────────────────────────────────────────────────

/* v8 ignore start */
app.get('/api/pick-folder', async (_req, res) => {
  try {
    let folderPath: string

    if (process.platform === 'darwin') {
      const { stdout } = await execAsync(
        `osascript -e 'POSIX path of (choose folder with prompt "Select a folder for your wiki:")'`
      )
      folderPath = stdout.trim().replace(/\/$/, '')
    } else if (process.platform === 'win32') {
      const psScript = [
        'Add-Type -AssemblyName System.Windows.Forms',
        "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
        "$d.Description = 'Select a folder for your wiki'",
        "if ($d.ShowDialog() -eq 'OK') { Write-Output $d.SelectedPath }",
      ].join('; ')
      const encoded = Buffer.from(psScript, 'utf16le').toString('base64')
      const { stdout } = await execAsync(`powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`)
      folderPath = stdout.trim()
    } else {
      try {
        const { stdout } = await execAsync('zenity --file-selection --directory --title="Select a folder for your wiki"')
        folderPath = stdout.trim()
      } catch {
        const { stdout } = await execAsync('kdialog --getexistingdirectory "$HOME"')
        folderPath = stdout.trim()
      }
    }

    if (!folderPath) return res.status(400).json({ error: 'No folder selected' })
    res.json({ path: folderPath })
  } catch (err: unknown) {
    const msg = String(err)
    if (msg.includes('cancel') || msg.includes('Cancel') || msg.includes('(-128)')) {
      return res.status(400).json({ error: 'cancelled' })
    }
    res.status(500).json({ error: msg })
  }
})
/* v8 ignore stop */

// ─── Wiki Management API ──────────────────────────────────────────────────────

app.get('/api/wikis', (_req, res) => {
  const wikis = loadWikis()
  const result = wikis.map((v) => ({
    ...v,
    mode: isWikiMode(v) ? 'wiki' : 'folder',
    stats: wikiStats(v),
  }))
  res.json(result)
})

app.post('/api/wikis', (req, res) => {
  const { name, wikiPath, color, create } = req.body as {
    name?: string
    wikiPath?: string
    color?: string
    create?: boolean
  }
  if (!name?.trim() || !wikiPath?.trim()) {
    return res.status(400).json({ error: 'name and wikiPath are required' })
  }

  // When creating, treat wikiPath as the *parent* folder and append a slug of the name
  const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  const absPath = create
    ? path.resolve(path.join(wikiPath.trim(), slug))
    : path.resolve(wikiPath.trim())

  if (create) {
    fs.mkdirSync(absPath, { recursive: true })
    // Seed from wiki-template if it exists (failure is non-fatal)
    /* v8 ignore next 3 */
    if (fs.existsSync(WIKI_TEMPLATE_DIR)) {
      try { copyDirRecursive(WIKI_TEMPLATE_DIR, absPath) } catch { /* ignore */ }
    }
  } else {
    // Validate existing path
    if (!fs.existsSync(absPath)) {
      return res.status(400).json({ error: `Path does not exist: ${absPath}` })
    }
  }

  const wiki: WikiConfig = {
    id: randomUUID().split('-')[0],
    name: name.trim(),
    path: absPath,
    /* v8 ignore next */
    color: color ?? '#89b4fa',
    createdAt: new Date().toISOString().split('T')[0],
  }

  const wikis = loadWikis()
  wikis.push(wiki)
  saveWikis(wikis)

  res.json({ ...wiki, stats: wikiStats(wiki) })
  // Register it with the agent service (fire-and-forget; it may not be running).
  // The agent does no AI work on it until the wiki is opened.
  callAgent(`/wikis/${wiki.id}/register`, {
    method: 'POST',
    body: { id: wiki.id, name: wiki.name, path: absPath, color: wiki.color ?? '#89b4fa', createdAt: wiki.createdAt },
  }).catch(() => { /* agent not running */ })
})

app.delete('/api/wikis/:id', (req, res) => {
  const wikis = loadWikis().filter((v) => v.id !== req.params.id)
  saveWikis(wikis)
  callAgent(`/wikis/${req.params.id}`, { method: 'DELETE' }).catch(() => { /* agent not running */ })
  res.json({ ok: true })
})

// ─── Wiki-Scoped Middleware ───────────────────────────────────────────────────

app.use('/api/wikis/:id/*', (req, res, next) => {
  const wiki = getWiki(req.params.id)
  if (!wiki) return res.status(404).json({ error: 'Wiki not found' })
  res.locals.wiki = wiki as WikiConfig
  next()
})

// ─── Wiki Pages ───────────────────────────────────────────────────────────────

app.get('/api/wikis/:id/wiki', (_req, res) => {
  const v = res.locals.wiki as WikiConfig
  const scanDir = isWikiMode(v) ? wikiDir(v) : v.path
  const files = getAllMdFiles(scanDir)
  const pages = files.map((f) => {
    /* v8 ignore next */
    const raw = safeRead(f) ?? ''
    const { data, content } = matter(raw)
    const id = pageIdFromPath(f, v)
    const links = extractLinks(content)
    // Normalize tags: handle both array and comma-separated string
    const rawTags = data.tags
    const tags = Array.isArray(rawTags)
      ? rawTags
      : typeof rawTags === 'string'
      ? rawTags.split(',').map((t: string) => t.trim()).filter(Boolean)
      : []
    return {
      id,
      /* v8 ignore next */
      title: (data.title as string) || id.split('/').pop() || id,
      /* v8 ignore next */
      type: (data.type as string) || 'page',
      tags,
      // The template writes a list of raw/ paths; older pages a number
      sources: Array.isArray(data.sources) ? data.sources.length : Number(data.sources) || 0,
      created: (data.created as string) || '',
      updated: (data.updated as string) || '',
      links,
      wordCount: content.split(/\s+/).filter(Boolean).length,
      excerpt: content.replace(/^#+.*/gm, '').replace(/\s+/g, ' ').trim().slice(0, 160),
    }
  })
  res.json(pages)
})

app.get('/api/wikis/:id/wiki/*', (req, res) => {
  const v = res.locals.wiki as WikiConfig
  const rawPageId = (req.params as Record<string, string>)['0']
  const pageId = sanitizePageId(rawPageId)
  const baseDir = isWikiMode(v) ? wikiDir(v) : v.path
  const filePath = path.join(baseDir, pageId + '.md')

  // Security: verify the resolved path is within the wiki directory
  if (!isPathWithinBase(filePath, baseDir)) {
    return res.status(400).json({ error: 'Invalid page path' })
  }

  const raw = safeRead(filePath)
  if (!raw) return res.status(404).json({ error: 'Page not found' })

  const { data, content } = matter(raw)
  const links = extractLinks(content)

  // Compute backlinks (wiki-mode only; plain folders don't use [[WikiLink]] syntax)
  const backlinks: string[] = []
  if (isWikiMode(v)) {
    for (const f of getAllMdFiles(baseDir)) {
      /* v8 ignore next */
      const fLinks = extractLinks(safeRead(f) ?? '')
      /* v8 ignore next */
      const targetName = pageId.split('/').pop() || pageId
      if (fLinks.some((l) => l === targetName || l === pageId)) {
        backlinks.push(pageIdFromPath(f, v))
      }
    }
  }

  res.json({ id: pageId, frontmatter: data, content, links, backlinks })
})

// ─── Page Editing & History ───────────────────────────────────────────────────

interface DiffHunk {
  line_start: number
  line_end: number
  before: string
  after: string
}

/** One page's change in a history entry. The agent service writes the same
 * format (agents/services/page_history.py). */
interface PageChangeRecord {
  page: string
  action?: 'create' | 'update' | 'delete'
  revision: number
  hunks: DiffHunk[]
  /** The page's full file text before and after the change. Older manual
   * entries don't have them, so they can't be restored. */
  before_content?: string | null
  after_content?: string | null
}

/** A `wiki/.changelog/YYYY-MM-DD.json` entry. `agent_add` entries come from
 * ADD, `ai_bulk` from the bulk AI edit. */
interface ChangelogEntry {
  id: string
  timestamp: string
  type: 'manual' | 'ai_bulk' | 'agent_add' | 'revert'
  instruction?: string
  reason?: string
  changes: PageChangeRecord[]
  affected_pages: string[]
  user: string
}

function getChangelogDir(v: WikiConfig): string {
  const base = isWikiMode(v) ? wikiDir(v) : v.path
  return path.join(base, '.changelog')
}

function ensureChangelogDir(v: WikiConfig): string {
  const dir = getChangelogDir(v)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function getTodayChangelogFile(v: WikiConfig): string {
  const dir = ensureChangelogDir(v)
  const today = new Date().toISOString().split('T')[0]
  return path.join(dir, `${today}.json`)
}

function loadChangelogFile(filePath: string): ChangelogEntry[] {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8')
    return JSON.parse(raw) as ChangelogEntry[]
  } catch {
    return []
  }
}

function saveChangelogFile(filePath: string, entries: ChangelogEntry[]): void {
  fs.writeFileSync(filePath, JSON.stringify(entries, null, 2), 'utf-8')
}

/** Every history entry, newest day first; within a day, in recorded order. */
function loadAllChangelogEntries(v: WikiConfig): ChangelogEntry[][] {
  const dir = getChangelogDir(v)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.json') && f !== 'index.json')
    .sort((a, b) => b.localeCompare(a))
    .map((f) => loadChangelogFile(path.join(dir, f)))
}

/**
 * Changed line ranges between two texts, numbered from 1 in `before`. Matches
 * the agent service's difflib hunks. Uses a longest-common-subsequence table,
 * which is fine for wiki pages; very large pages fall back to one hunk.
 */
function computeDiffHunks(before: string, after: string): DiffHunk[] {
  const a = before === '' ? [] : before.split('\n')
  const b = after === '' ? [] : after.split('\n')
  const hunks: DiffHunk[] = []
  const push = (i1: number, i2: number, j1: number, j2: number) => {
    if (i1 === i2 && j1 === j2) return
    hunks.push({
      line_start: i1 + 1,
      line_end: Math.max(i2, i1 + 1),
      before: a.slice(i1, i2).join('\n'),
      after: b.slice(j1, j2).join('\n'),
    })
  }
  if (a.length * b.length > 4_000_000) {
    if (before !== after) push(0, a.length, 0, b.length)
    return hunks
  }
  // lcs[i][j] = length of the LCS of a[i:] and b[j:]
  const lcs: Uint32Array[] = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
    }
  }
  let i = 0, j = 0, i0 = 0, j0 = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      push(i0, i, j0, j)
      i++; j++
      i0 = i; j0 = j
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      i++
    } else {
      j++
    }
  }
  push(i0, a.length, j0, b.length)
  return hunks
}

// Frontmatter is edited as text, not re-serialized: parsing and writing it back
// with gray-matter turns `created: 2026-10-29` into an ISO timestamp and
// reformats the rest of the YAML the wiki's rules define.
const FRONTMATTER_RE = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[^\S\r\n]*(?:\r?\n|$)/

/** Split a page into its frontmatter block (without the --- lines) and body.
 * The body matches what gray-matter returns as `content`. */
function splitFrontmatter(raw: string): { frontmatter: string | null; body: string } {
  const m = raw.match(FRONTMATTER_RE)
  if (!m) return { frontmatter: null, body: raw }
  return { frontmatter: m[1] ?? '', body: raw.slice(m[0].length) }
}

/** Set the template's `updated:` date, keeping every other line as it is. */
function setUpdatedDate(frontmatter: string, today: string): string {
  if (/^updated:.*$/m.test(frontmatter)) return frontmatter.replace(/^updated:.*$/m, `updated: ${today}`)
  return frontmatter ? `${frontmatter}\nupdated: ${today}` : `updated: ${today}`
}

/** A page file with a new body; a page with frontmatter gets today's `updated:`. */
function withBody(raw: string, body: string, today: string): string {
  const { frontmatter } = splitFrontmatter(raw)
  if (frontmatter === null) return body
  return `---\n${setUpdatedDate(frontmatter, today)}\n---\n${body}`
}

/** The page's next revision number: one more than any recorded for it, or than
 * a `revision:` its frontmatter carries from older versions of the app. */
function nextRevision(v: WikiConfig, pageFile: string, currentRaw: string): number {
  let recorded = 0
  for (const entries of loadAllChangelogEntries(v)) {
    for (const entry of entries) {
      for (const c of entry.changes ?? []) {
        if (c.page === pageFile && typeof c.revision === 'number') recorded = Math.max(recorded, c.revision)
      }
    }
  }
  let fmRevision = 0
  try {
    const value = Number(matter(currentRaw).data.revision)
    if (Number.isInteger(value)) fmRevision = value
  } catch { /* unparseable frontmatter */ }
  return Math.max(recorded, fmRevision) + 1
}

function recordChange(v: WikiConfig, entry: ChangelogEntry): void {
  const changelogFile = getTodayChangelogFile(v)
  const entries = loadChangelogFile(changelogFile)
  entries.push(entry)
  saveChangelogFile(changelogFile, entries)
}

/** Resolve a page id from a route to its file, or null if it escapes the wiki. */
function resolvePageFile(v: WikiConfig, rawPageId: string): { pageId: string; pageFile: string; filePath: string } | null {
  const pageId = sanitizePageId(rawPageId)
  const baseDir = isWikiMode(v) ? wikiDir(v) : v.path
  const filePath = path.join(baseDir, pageId + '.md')
  if (!pageId || !isPathWithinBase(filePath, baseDir)) return null
  return { pageId, pageFile: pageId + '.md', filePath }
}

// Manual page edit. The body replaces the page's body; the frontmatter is kept
// apart from its `updated:` date.
app.put('/api/wikis/:id/pages/*', (req, res) => {
  try {
    const v = res.locals.wiki as WikiConfig
    const page = resolvePageFile(v, (req.params as Record<string, string>)['0'])
    if (!page) return res.status(400).json({ error: 'Invalid page path' })

    const { content: newContent, reason } = req.body as { content?: string; reason?: string }
    if (typeof newContent !== 'string') {
      return res.status(400).json({ error: 'content is required' })
    }

    const currentRaw = safeRead(page.filePath)
    if (currentRaw === null) {
      return res.status(404).json({ error: 'Page not found' })
    }

    const today = new Date().toISOString().split('T')[0]
    const newFile = withBody(currentRaw, newContent, today)
    if (newFile === currentRaw) {
      return res.json({ success: true, unchanged: true, updated: today })
    }
    const revision = nextRevision(v, page.pageFile, currentRaw)
    const entry: ChangelogEntry = {
      id: `edit_${randomUUID().split('-')[0]}`,
      timestamp: new Date().toISOString(),
      type: 'manual',
      reason,
      changes: [{
        page: page.pageFile,
        action: 'update',
        revision,
        hunks: computeDiffHunks(currentRaw, newFile),
        before_content: currentRaw,
        after_content: newFile,
      }],
      affected_pages: [page.pageFile],
      user: 'user',
    }
    recordChange(v, entry)
    fs.writeFileSync(page.filePath, newFile, 'utf-8')

    res.json({ success: true, revision, updated: today, changelogId: entry.id })
  } catch (err) {
    console.error('[page-edit] error:', err)
    res.status(500).json({ error: String(err) })
  }
})

// Page revision history, newest first
app.get('/api/wikis/:id/pages/*/history', (req, res) => {
  try {
    const v = res.locals.wiki as WikiConfig
    const page = resolvePageFile(v, (req.params as Record<string, string>)['0'].replace(/\/history$/, ''))
    if (!page) return res.status(400).json({ error: 'Invalid page path' })
    const limit = parseInt(req.query.limit as string) || 50

    const revisions: Array<{
      id: string
      timestamp: string
      type: string
      action?: string
      reason?: string
      instruction?: string
      revision: number
      hunks: DiffHunk[]
      restorable: boolean
    }> = []

    for (const entries of loadAllChangelogEntries(v)) {
      for (const entry of [...entries].reverse()) {
        if (revisions.length >= limit) break
        const change = (entry.changes ?? []).find((c) => c.page === page.pageFile)
        if (!change) continue
        revisions.push({
          id: entry.id,
          timestamp: entry.timestamp,
          type: entry.type,
          action: change.action,
          reason: entry.reason,
          instruction: entry.instruction,
          revision: change.revision,
          hunks: change.hunks ?? [],
          restorable: typeof change.after_content === 'string',
        })
      }
    }
    // Several entries can share a day file, and timestamps order them exactly.
    revisions.sort((x, y) => Date.parse(y.timestamp) - Date.parse(x.timestamp))

    res.json({ revisions })
  } catch (err) {
    console.error('[page-history] error:', err)
    res.status(500).json({ error: String(err) })
  }
})

// Restore the page to how it was right after a recorded change.
app.post('/api/wikis/:id/pages/*/revert', (req, res) => {
  try {
    const v = res.locals.wiki as WikiConfig
    const page = resolvePageFile(v, (req.params as Record<string, string>)['0'].replace(/\/revert$/, ''))
    if (!page) return res.status(400).json({ error: 'Invalid page path' })

    const { revision_id: revisionId } = req.body as { revision_id?: string }
    if (typeof revisionId !== 'string' || !revisionId) {
      return res.status(400).json({ error: 'revision_id is required' })
    }

    let target: { entry: ChangelogEntry; change: PageChangeRecord } | null = null
    for (const entries of loadAllChangelogEntries(v)) {
      for (const entry of entries) {
        const change = entry.id === revisionId ? (entry.changes ?? []).find((c) => c.page === page.pageFile) : undefined
        if (change) target = { entry, change }
      }
      if (target) break
    }
    if (!target) {
      return res.status(404).json({ error: `Revision ${revisionId} not found for this page` })
    }
    const restored = target.change.after_content
    if (typeof restored !== 'string') {
      return res.status(409).json({
        error: target.change.action === 'delete'
          ? 'That change deleted the page, so there is no version to restore.'
          : 'This version was recorded by an older version of the app and cannot be restored exactly.',
      })
    }

    const currentRaw = safeRead(page.filePath)
    if (currentRaw === null) {
      return res.status(404).json({ error: 'Page not found' })
    }

    const today = new Date().toISOString().split('T')[0]
    const newFile = withBody(restored, splitFrontmatter(restored).body, today)
    const revision = nextRevision(v, page.pageFile, currentRaw)
    const entry: ChangelogEntry = {
      id: `revert_${randomUUID().split('-')[0]}`,
      timestamp: new Date().toISOString(),
      type: 'revert',
      reason: `Restored the version from ${target.entry.timestamp.split('T')[0]} (revision ${target.change.revision})`,
      changes: [{
        page: page.pageFile,
        action: 'update',
        revision,
        hunks: computeDiffHunks(currentRaw, newFile),
        before_content: currentRaw,
        after_content: newFile,
      }],
      affected_pages: [page.pageFile],
      user: 'user',
    }
    recordChange(v, entry)
    fs.writeFileSync(page.filePath, newFile, 'utf-8')

    res.json({ success: true, revision, updated: today, revertedTo: revisionId, changelogId: entry.id })
  } catch (err) {
    console.error('[page-revert] error:', err)
    res.status(500).json({ error: String(err) })
  }
})

/** A page whose latest recorded change deleted it (AI Edit can delete pages). */
interface DeletedPage {
  /** Path relative to wiki/, e.g. "people/dana.md" */
  page: string
  /** The page id the UI routes to, e.g. "people/dana" */
  slug: string
  deleted_at: string
  /** The history entry that deleted it */
  entry_id: string
  /** The AI Edit instruction or edit reason behind the delete */
  instruction?: string
  /** The page's text just before it was deleted */
  content: string
}

/** Pages that are missing now, whose latest history change deleted them and
 * kept their text. Newest deletion first. */
function findDeletedPages(v: WikiConfig): DeletedPage[] {
  const latest = new Map<string, { entry: ChangelogEntry; change: PageChangeRecord }>()
  for (const entries of loadAllChangelogEntries(v)) {
    for (const entry of entries) {
      for (const change of entry.changes ?? []) {
        const seen = latest.get(change.page)
        if (!seen || Date.parse(entry.timestamp) >= Date.parse(seen.entry.timestamp)) {
          latest.set(change.page, { entry, change })
        }
      }
    }
  }
  const deleted: DeletedPage[] = []
  for (const { entry, change } of latest.values()) {
    if (change.action !== 'delete' || typeof change.before_content !== 'string') continue
    const page = resolvePageFile(v, change.page.replace(/\.md$/, ''))
    if (!page || page.pageFile !== change.page || fs.existsSync(page.filePath)) continue
    deleted.push({
      page: change.page,
      slug: page.pageId,
      deleted_at: entry.timestamp,
      entry_id: entry.id,
      instruction: entry.instruction ?? entry.reason,
      content: change.before_content,
    })
  }
  return deleted.sort((x, y) => Date.parse(y.deleted_at) - Date.parse(x.deleted_at))
}

app.get('/api/wikis/:id/deleted-pages', (_req, res) => {
  try {
    const v = res.locals.wiki as WikiConfig
    res.json({ pages: findDeletedPages(v).map(({ content: _content, ...rest }) => rest) })
  } catch (err) {
    console.error('[deleted-pages] error:', err)
    res.status(500).json({ error: String(err) })
  }
})

// Bring back a deleted page with the text it had when it was deleted.
app.post('/api/wikis/:id/pages/*/restore', (req, res) => {
  try {
    const v = res.locals.wiki as WikiConfig
    const page = resolvePageFile(v, (req.params as Record<string, string>)['0'].replace(/\/restore$/, ''))
    if (!page) return res.status(400).json({ error: 'Invalid page path' })
    if (fs.existsSync(page.filePath)) {
      return res.status(409).json({ error: 'A page with this name exists, so there is nothing to restore.' })
    }
    const deleted = findDeletedPages(v).find((d) => d.page === page.pageFile)
    if (!deleted) return res.status(404).json({ error: 'No deleted version of this page was found.' })

    const today = new Date().toISOString().split('T')[0]
    const newFile = withBody(deleted.content, splitFrontmatter(deleted.content).body, today)
    const revision = nextRevision(v, page.pageFile, deleted.content)
    const entry: ChangelogEntry = {
      id: `revert_${randomUUID().split('-')[0]}`,
      timestamp: new Date().toISOString(),
      type: 'revert',
      reason: `Restored the page deleted on ${deleted.deleted_at.split('T')[0]}`,
      changes: [{
        page: page.pageFile,
        action: 'create',
        revision,
        hunks: computeDiffHunks('', newFile),
        before_content: null,
        after_content: newFile,
      }],
      affected_pages: [page.pageFile],
      user: 'user',
    }
    fs.mkdirSync(path.dirname(page.filePath), { recursive: true })
    fs.writeFileSync(page.filePath, newFile, { encoding: 'utf-8', flag: 'wx' }) // never overwrite
    recordChange(v, entry)

    res.json({ success: true, slug: page.pageId, revision, updated: today, changelogId: entry.id })
  } catch (err) {
    console.error('[page-restore] error:', err)
    res.status(500).json({ error: String(err) })
  }
})

// ─── Graph ────────────────────────────────────────────────────────────────────

app.get('/api/wikis/:id/graph', (_req, res) => {
  const v = res.locals.wiki as WikiConfig
  const files = getAllMdFiles(wikiDir(v))

  type N = { id: string; title: string; type: string; tags: string[]; linkCount: number; wordCount: number }
  const nodeMap = new Map<string, N>()
  const rawLinks: Array<{ source: string; target: string }> = []

  for (const f of files) {
    /* v8 ignore next */
    const { data, content } = matter(safeRead(f) ?? '')
    const id = pageIdFromPath(f, v)
    const links = extractLinks(content)
    // Normalize tags: handle both array and comma-separated string
    const rawTags = data.tags
    const tags = Array.isArray(rawTags)
      ? rawTags
      : typeof rawTags === 'string'
      ? rawTags.split(',').map((t: string) => t.trim()).filter(Boolean)
      : []
    nodeMap.set(id, {
      id,
      /* v8 ignore next */
      title: (data.title as string) || id.split('/').pop() || id,
      /* v8 ignore next */
      type: (data.type as string) || 'page',
      tags,
      linkCount: links.length,
      wordCount: content.split(/\s+/).filter(Boolean).length,
    })
    for (const link of links) rawLinks.push({ source: id, target: link })
  }

  const resolved = rawLinks.flatMap(({ source, target }) => {
    if (nodeMap.has(target)) return [{ source, target }]
    for (const [nodeId] of nodeMap) {
      if (nodeId.split('/').pop() === target) return [{ source, target: nodeId }]
    }
    return []
  })

  for (const { target } of resolved) {
    const n = nodeMap.get(target)
    /* v8 ignore next */
    if (n) n.linkCount++
  }

  res.json({ nodes: [...nodeMap.values()], links: resolved })
})

// ─── Search ───────────────────────────────────────────────────────────────────

app.get('/api/wikis/:id/search', (req, res) => {
  const v = res.locals.wiki as WikiConfig
  const q = ((req.query.q as string) || '').toLowerCase().trim()
  if (!q) return res.json([])

  const scanDir = isWikiMode(v) ? wikiDir(v) : v.path
  const results = getAllMdFiles(scanDir).flatMap((f) => {
    /* v8 ignore next */
    const raw = safeRead(f) ?? ''
    const { data, content } = matter(raw)
    const id = pageIdFromPath(f, v)
    const title = ((data.title as string) || id).toLowerCase()
    const body = content.toLowerCase()
    let score = 0
    if (title.includes(q)) score += 10
    if (title === q) score += 20
    score += (body.match(new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length
    if (!score) return []
    const idx = body.indexOf(q)
    const start = Math.max(0, idx - 60)
    /* v8 ignore next */
    return [{ id, title: (data.title as string) || id, type: (data.type as string) || 'page',
      excerpt: `...${content.slice(start, start + 200).replace(/\s+/g, ' ').trim()}...`, score }]
  }).sort((a, b) => b.score - a.score).slice(0, 20)

  res.json(results)
})

// ─── Raw Sources ──────────────────────────────────────────────────────────────

const NO_INBOX_ERROR = 'No raw/inbox/ folder found. Run /create-wiki in your IDE to set up the wiki structure.'

app.get('/api/wikis/:id/raw', (_req, res) => {
  const v = res.locals.wiki as WikiConfig
  const inbox = inboxDir(v)
  const raw = rawDir(v)
  const inboxExists = !!inbox && fs.existsSync(inbox)
  const files = getAllRawFiles(v).map((f) => {
    const stat = fs.statSync(f)
    return {
      /* v8 ignore next */
      path: path.relative(raw ?? v.path, f).replace(/\\/g, '/'),
      name: path.basename(f),
      size: stat.size,
      modified: stat.mtime.toISOString(),
    }
  })
  res.json({ files, inboxExists })
})

const storageFor = (inbox: string) => multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, inbox),
  filename: (_req, file, cb) => cb(null, file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')),
})

/** Security: validate file extension is in allowlist */
const fileFilter: multer.Options['fileFilter'] = (_req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase()
  if (ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
    cb(null, true)
  } else {
    cb(new Error(`File type not allowed: ${ext}`))
  }
}

app.post('/api/wikis/:id/raw/upload', (req, res) => {
  const v = res.locals.wiki as WikiConfig
  const inbox = inboxDir(v)
  if (!inbox || !fs.existsSync(inbox)) {
    return res.status(400).json({ error: NO_INBOX_ERROR })
  }
  const raw = rawDir(v)!
  const upload = multer({
    storage: storageFor(inbox),
    fileFilter,
    limits: {
      fileSize: MAX_FILE_SIZE,
      files: MAX_FILES_PER_REQUEST,
    },
  })
  upload.array('files', MAX_FILES_PER_REQUEST)(req, res, (err) => {
    /* v8 ignore next 2 */
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'File too large (max 50MB)' })
      if (err.code === 'LIMIT_FILE_COUNT') return res.status(400).json({ error: `Too many files (max ${MAX_FILES_PER_REQUEST})` })
      return res.status(400).json({ error: err.message })
    }
    /* v8 ignore next */
    if (err) return res.status(400).json({ error: String(err) })
    /* v8 ignore next */
    const files = (req.files as Express.Multer.File[]) || []
    res.json({ uploaded: files.map((f) => ({ name: f.originalname, path: path.relative(raw, f.path).replace(/\\/g, '/'), size: f.size })) })
  })
})

app.post('/api/wikis/:id/raw/text', (req, res) => {
  try {
    const v = res.locals.wiki as WikiConfig
    const inbox = inboxDir(v)
    if (!inbox || !fs.existsSync(inbox)) {
      return res.status(400).json({ error: NO_INBOX_ERROR })
    }
    const { filename, content } = req.body as { filename?: string; content?: string }
    if (!content?.trim()) return res.status(400).json({ error: 'content is required' })
    const rawName = (filename?.trim() || `note-${Date.now()}`).replace(/[^a-zA-Z0-9._-]/g, '_')
    /* v8 ignore next */
    const finalName = rawName.endsWith('.md') ? rawName : `${rawName}.md`
    const filePath = path.join(inbox, finalName)
    fs.writeFileSync(filePath, content, 'utf-8')
    console.log(`[text] saved ${finalName} → ${filePath}`)
    res.json({ name: finalName, path: finalName, size: Buffer.byteLength(content) })
  } catch (err) { /* v8 ignore start */
    console.error('[text] error:', err)
    res.status(500).json({ error: String(err) })
  } /* v8 ignore stop */
})

// ─── Log ──────────────────────────────────────────────────────────────────────

app.get('/api/wikis/:id/log', (_req, res) => {
  const v = res.locals.wiki as WikiConfig
  const raw = safeRead(path.join(wikiDir(v), 'log.md')) ?? ''
  const { content } = matter(raw)
  const entries = content.split(/(?=^## \[)/m)
    .map((p) => p.trim()).filter(Boolean)
    .map((p) => { const lines = p.split('\n'); return { header: lines[0].replace(/^## /, ''), body: lines.slice(1).join('\n').trim() } })
  res.json(entries)
})

// ─── AI Agent Routes ──────────────────────────────────────────────────────────

// Incoming from agent service → broadcast to all WebSocket clients
app.post('/api/ai/notify', (req, res) => {
  const { event, data } = req.body as { event?: string; data?: unknown }
  if (typeof event === 'string') broadcast(event, data ?? {})
  res.json({ ok: true })
})

app.get('/api/ai/status', async (_req, res) => {
  try {
    const r = await callAgent('/health')
    res.status(r.status).json(r.body)
  } catch {
    res.status(503).json({ status: 'unavailable', error: AGENT_DOWN })
  }
})

// Queue an inbox file for ADD. Takes the file's name, not a path, so a request
// can only point at a file already in this wiki's raw/inbox/.
app.post('/api/ai/ingest', async (req, res) => {
  const { wiki_id: wikiId, file_name: fileName } = req.body as { wiki_id?: string; file_name?: string }
  const v = wikiId ? getWiki(wikiId) : undefined
  if (!v) return res.status(404).json({ error: 'Wiki not found' })
  const inbox = inboxDir(v)
  if (!inbox || !fs.existsSync(inbox)) return res.status(400).json({ error: NO_INBOX_ERROR })
  if (!fileName || fileName !== path.basename(fileName) || fileName.startsWith('.')) {
    return res.status(400).json({ error: 'file_name must be the name of a file in raw/inbox/' })
  }
  const filePath = path.join(inbox, fileName)
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return res.status(404).json({ error: `${fileName} is not in raw/inbox/` })
  }
  await forwardToAgent(res, '/ingest', { method: 'POST', body: { wiki_id: v.id, file_path: filePath } })
})

app.get('/api/ai/queue', async (_req, res) => {
  await forwardToAgent(res, '/ingest/queue')
})

// Only the wiki the user has open gets AI work. The UI opens a wiki when it
// shows it and closes it when it leaves; `session` names that view, so a late
// close from an earlier view doesn't close a wiki that was opened again.
for (const action of ['open', 'close'] as const) {
  app.post(`/api/ai/wikis/:id/${action}`, async (req, res) => {
    const v = getWiki(req.params.id)
    if (!v) return res.status(404).json({ error: 'Wiki not found' })
    const { session } = req.body as { session?: unknown }
    if (typeof session !== 'string' || !session || session.length > 100) {
      return res.status(400).json({ error: 'session is required' })
    }
    await forwardToAgent(res, `/wikis/${encodeURIComponent(v.id)}/${action}`, { method: 'POST', body: { session } })
  })
}

// ASK: the agent answers from the wiki, citing pages.
app.post('/api/ai/ask', async (req, res) => {
  await forwardToAgent(res, '/ask', { method: 'POST', body: req.body, timeoutMs: AGENT_JOB_TIMEOUT_MS })
})

// Create a wiki: propose folders, then build it (the /create-wiki skill's steps).
app.post('/api/ai/wiki/propose-structure', async (req, res) => {
  await forwardToAgent(res, '/wiki/propose-structure', { method: 'POST', body: req.body, timeoutMs: AGENT_JOB_TIMEOUT_MS })
})

app.post('/api/ai/wiki/setup', async (req, res) => {
  await forwardToAgent(res, '/wiki/setup', { method: 'POST', body: req.body, timeoutMs: AGENT_JOB_TIMEOUT_MS })
})

// Bulk AI edit: preview on a scratch copy, then apply the selected pages.
app.post('/api/ai/edit/preview', async (req, res) => {
  await forwardToAgent(res, '/edit/preview', { method: 'POST', body: req.body, timeoutMs: AGENT_JOB_TIMEOUT_MS })
})

app.post('/api/ai/edit/apply', async (req, res) => {
  await forwardToAgent(res, '/edit/apply', { method: 'POST', body: req.body })
})

app.get('/api/ai/edit/history', async (req, res) => {
  const query = new URLSearchParams(req.query as Record<string, string>).toString()
  await forwardToAgent(res, `/edit/history${query ? '?' + query : ''}`)
})

// ─── HTTP + WebSocket ─────────────────────────────────────────────────────────

const httpServer = createServer(app)
const wss = new WebSocketServer({
  server: httpServer,
  path: '/ws',
  // Same local-only rule as the HTTP routes: browsers always send Origin on a WebSocket.
  verifyClient: ({ origin, req }: { origin: string; req: http.IncomingMessage }) =>
    isLoopbackHost(req.headers.host) && isAllowedOrigin(origin || undefined),
})
const clients = new Set<WebSocket>()

/* v8 ignore next 4 */
wss.on('connection', (ws) => {
  clients.add(ws)
  ws.on('close', () => clients.delete(ws))
})

/* v8 ignore start */
function broadcast(event: string, data: unknown) {
  const msg = JSON.stringify({ event, data })
  for (const ws of clients) if (ws.readyState === WebSocket.OPEN) ws.send(msg)
}

// Watch all wiki paths
function watchVaults() {
  const wikis = loadWikis()
  const paths = wikis.flatMap((v) => [path.join(v.path, 'wiki'), path.join(v.path, 'raw')])
    .filter((p) => fs.existsSync(p))

  if (!paths.length) return

  // Normalise to forward slashes so matching works on Windows (chokidar
  // emits forward-slash paths even on Windows, but stored paths may not).
  const normFwd = (p: string) => p.replace(/\\/g, '/')
  const findWiki = (f: string) =>
    wikis.find((v) => normFwd(f).startsWith(normFwd(v.path)))

  chokidar.watch(paths, { ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 300 } })
    .on('add',    (f) => broadcast('file:add',    { path: f, wikiId: findWiki(f)?.id }))
    .on('change', (f) => broadcast('file:change', { path: f, wikiId: findWiki(f)?.id }))
    .on('unlink', (f) => broadcast('file:remove', { path: f, wikiId: findWiki(f)?.id }))
}
/* v8 ignore stop */

/* v8 ignore start */
watchVaults()
/* v8 ignore stop */

// ─── Serve Frontend ───────────────────────────────────────────────────────────

// In bundled app, WIKI_FRONTEND_DIR points to the dist folder
// In dev, it's relative to the server directory
const DIST_DIR = process.env.WIKI_FRONTEND_DIR || path.resolve(__dirname, '../dist')
const isProd = process.env.NODE_ENV === 'production'

/* v8 ignore start */
if (isProd && fs.existsSync(DIST_DIR)) {
  console.log('[Server] Serving frontend from:', DIST_DIR)
  app.use(express.static(DIST_DIR))
  app.get('*', (_req, res) => {
    res.sendFile(path.join(DIST_DIR, 'index.html'))
  })
} else {
  app.get('*', (_req, res) => {
    res.redirect('http://localhost:5173')
  })
}
/* v8 ignore stop */

// Export for integration tests (supertest uses app directly without binding a port)
export { app }

/* v8 ignore start */
if (process.env.NODE_ENV !== 'test') {
  // Loopback only: the API reads and writes the user's files and has no login.
  httpServer.listen(PORT, '127.0.0.1', () => {
    const hasBuilt = fs.existsSync(DIST_DIR)
    console.log(`\n  Wiki server →  http://localhost:${PORT}`)
    if (!isProd && !hasBuilt) {
      console.log(`  UI dev server → http://localhost:5173  (open this one)`)
    }
    console.log()
  })
}
/* v8 ignore stop */
