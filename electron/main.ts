import { app, BrowserWindow, shell, Menu, dialog, ipcMain, safeStorage } from 'electron'
import path from 'path'
import { fileURLToPath } from 'url'
import { spawn, ChildProcess, execSync } from 'child_process'
import fs from 'fs'
import net from 'net'

// ESM doesn't have __dirname, so we define it
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const isDev = !app.isPackaged

let mainWindow: BrowserWindow | null = null
let splashWindow: BrowserWindow | null = null
let serverProcess: ChildProcess | null = null
let chromaProcess: ChildProcess | null = null
let ollamaProcess: ChildProcess | null = null
let agentProcess: ChildProcess | null = null

// Ports - apiPort is dynamic in production to avoid conflicts
let apiPort = 3001
const VITE_PORT = 5173
const AGENT_PORT = 8000
const CHROMA_PORT = 8001
const OLLAMA_PORT = 11434

// AI service status tracking
interface AIServiceStatus {
  ollama: 'starting' | 'ready' | 'unavailable'
  chroma: 'starting' | 'ready' | 'unavailable'
  agent: 'starting' | 'ready' | 'unavailable'
  /** Required Ollama models downloaded and the agent reporting ready */
  models: 'starting' | 'ready' | 'unavailable'
  overall: 'starting' | 'ready' | 'degraded' | 'unavailable'
  activeProvider: string
  providerConfigured: boolean
}
let aiStatus: AIServiceStatus = {
  ollama: 'starting',
  chroma: 'starting',
  agent: 'starting',
  models: 'starting',
  overall: 'starting',
  activeProvider: 'ollama',
  providerConfigured: true,
}

/**
 * Update splash screen status message
 */
function updateSplashStatus(status: string): void {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.webContents.executeJavaScript(
      `document.getElementById('status').textContent = ${JSON.stringify(status)}`
    ).catch(() => { /* ignore */ })
  }
}

/**
 * Show a progress bar on the splash (0-100), or hide it with null.
 */
function updateSplashProgress(percent: number | null): void {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.webContents.executeJavaScript(
      `(function (p) {
        var wrap = document.getElementById('progress');
        var bar = document.getElementById('bar');
        if (!wrap || !bar) return;
        if (p === null) { wrap.hidden = true; return; }
        wrap.hidden = false;
        bar.style.width = p + '%';
      })(${JSON.stringify(percent)})`
    ).catch(() => { /* ignore */ })
  }
}

/**
 * Create the splash screen window
 */
function createSplashWindow(): void {
  splashWindow = new BrowserWindow({
    width: 300,
    height: 350,
    frame: false,
    transparent: true,
    resizable: false,
    center: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  const splashPath = isDev
    ? path.join(__dirname, '..', 'build', 'splash.html')
    : path.join(app.getAppPath(), 'build', 'splash.html')
  
  splashWindow.loadFile(splashPath)
}

/**
 * Close the splash screen
 */
function closeSplash(): void {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.close()
    splashWindow = null
  }
}

/**
 * Find an available port starting from the preferred port
 */
async function findAvailablePort(startPort: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(startPort, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port
      server.close(() => resolve(port))
    })
    server.on('error', () => {
      if (startPort < 65535) {
        resolve(findAvailablePort(startPort + 1))
      } else {
        reject(new Error('No available ports'))
      }
    })
  })
}

/**
 * Get the user data directory for persistent storage
 */
function getUserDataDir(): string {
  return path.join(app.getPath('userData'), 'data')
}

/**
 * Ensure user data directory exists with initial data
 */
function ensureUserData(): void {
  const userDataDir = getUserDataDir()
  const vaultsFile = path.join(userDataDir, 'vaults.json')
  
  if (!fs.existsSync(userDataDir)) {
    fs.mkdirSync(userDataDir, { recursive: true })
  }
  
  if (!fs.existsSync(vaultsFile)) {
    fs.writeFileSync(vaultsFile, JSON.stringify({ vaults: [] }, null, 2))
  }
}

/**
 * Path to the encrypted provider-API-key store. Lives in Electron's own
 * userData dir regardless of dev/prod — this is Electron-only bookkeeping,
 * never read directly by the Python agent (which only ever sees a decrypted
 * key via env var or POST /settings).
 */
function getSecretsFilePath(): string {
  return path.join(app.getPath('userData'), 'data', '.secrets.enc')
}

/** provider id -> base64-encoded encrypted API key */
function loadEncryptedKeys(): Record<string, string> {
  const filePath = getSecretsFilePath()
  if (!fs.existsSync(filePath)) return {}
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'))
  } catch {
    return {}
  }
}

function saveProviderKeyEncrypted(providerId: string, apiKey: string): void {
  const filePath = getSecretsFilePath()
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const keys = loadEncryptedKeys()
  keys[providerId] = safeStorage.encryptString(apiKey).toString('base64')
  fs.writeFileSync(filePath, JSON.stringify(keys, null, 2))
}

function decryptProviderKey(providerId: string): string | null {
  const keys = loadEncryptedKeys()
  const encoded = keys[providerId]
  if (!encoded) return null
  try {
    return safeStorage.decryptString(Buffer.from(encoded, 'base64'))
  } catch (err) {
    console.error(`[Electron] Failed to decrypt key for ${providerId}:`, err)
    return null
  }
}

/** Provider ids that currently have a decryptable key stored. */
function getConfiguredProviderIds(): string[] {
  return Object.keys(loadEncryptedKeys()).filter((id) => decryptProviderKey(id) !== null)
}

const AGENT_ENV_VAR_BY_PROVIDER: Record<string, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  xai: 'XAI_API_KEY',
}

/** Push a freshly-saved key into the already-running agent process without a restart. */
async function pushProviderKeyToAgent(providerId: string, apiKey: string): Promise<void> {
  try {
    await fetch(`http://localhost:${AGENT_PORT}/providers/${providerId}/key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: apiKey }),
    })
  } catch (err) {
    console.warn('[Electron] Could not push provider key to agent (it may not be running yet):', err)
  }
}

/**
 * Find the content root for a wiki (where raw/ and wiki/ directories are).
 * Matches the logic in server/index.ts and agents/ingestion.py
 */
function findContentRoot(wikiPath: string): string | null {
  // Check if raw/ or wiki/ exists directly in wikiPath
  if (fs.existsSync(path.join(wikiPath, 'raw')) || fs.existsSync(path.join(wikiPath, 'wiki'))) {
    return wikiPath
  }
  
  // Check immediate subdirectories
  try {
    const entries = fs.readdirSync(wikiPath, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        const subPath = path.join(wikiPath, entry.name)
        if (fs.existsSync(path.join(subPath, 'raw')) || fs.existsSync(path.join(subPath, 'wiki'))) {
          return subPath
        }
      }
    }
  } catch {
    // Ignore errors (permission issues, etc.)
  }
  
  return null
}

/**
 * Get the project root directory
 */
function getProjectRoot(): string {
  if (isDev) {
    return path.resolve(__dirname, '..')
  }
  // In production, resources are in app.asar or extraResources
  return path.resolve(app.getAppPath(), '..')
}

/**
 * Check if a command exists on the system.
 * For GUI apps on macOS, `which` may not find commands in /usr/local/bin,
 * so we also check common installation paths directly.
 */
function commandExists(cmd: string): boolean {
  // Common paths where commands might be installed (especially on macOS)
  const commonPaths = [
    `/usr/local/bin/${cmd}`,
    `/opt/homebrew/bin/${cmd}`,
    `/usr/bin/${cmd}`,
    `${process.env.HOME}/.local/bin/${cmd}`,
  ]
  
  // Check common paths first (more reliable for GUI apps)
  for (const cmdPath of commonPaths) {
    if (fs.existsSync(cmdPath)) {
      return true
    }
  }
  
  // Fall back to which
  try {
    execSync(`which ${cmd}`, { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/**
 * Check if a port is in use
 */
async function isPortInUse(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://localhost:${port}`)
    return response.ok || response.status < 500
  } catch {
    return false
  }
}

/**
 * Start ChromaDB service
 * In production: uses embedded mode (no server needed, handled by agent)
 * In development: starts a separate ChromaDB server
 */
async function startChroma(): Promise<void> {
  if (!isDev) {
    // Production: embedded mode - ChromaDB runs inside the agent process
    console.log('[Electron] Production mode: ChromaDB will run embedded in agent')
    aiStatus.chroma = 'ready'  // Will be verified when agent starts
    return
  }
  
  // Development: start separate ChromaDB server
  if (await isPortInUse(CHROMA_PORT)) {
    console.log('[Electron] ChromaDB already running on port', CHROMA_PORT)
    aiStatus.chroma = 'ready'
    return
  }

  const projectRoot = getProjectRoot()
  const isWindows = process.platform === 'win32'
  const venvPython = isWindows
    ? path.join(projectRoot, 'agents', '.venv', 'Scripts', 'python.exe')
    : path.join(projectRoot, 'agents', '.venv', 'bin', 'python')
  
  if (!fs.existsSync(venvPython)) {
    console.warn('[Electron] Python venv not found, skipping ChromaDB')
    aiStatus.chroma = 'unavailable'
    return
  }

  console.log('[Electron] Starting ChromaDB server...')
  chromaProcess = spawn(venvPython, ['-m', 'chromadb.cli.cli', 'run', '--port', String(CHROMA_PORT), '--path', path.join(projectRoot, '.chroma-data')], {
    cwd: projectRoot,
    stdio: 'pipe',
    env: { ...process.env },
  })

  chromaProcess.stdout?.on('data', (data) => console.log('[ChromaDB]', data.toString().trim()))
  chromaProcess.stderr?.on('data', (data) => console.log('[ChromaDB]', data.toString().trim()))
  chromaProcess.on('error', (err) => {
    console.error('[ChromaDB] Error:', err)
    aiStatus.chroma = 'unavailable'
  })

  // Wait for ChromaDB to be ready (with graceful timeout)
  const ready = await waitForServerWithStatus(`http://localhost:${CHROMA_PORT}/api/v1/heartbeat`, 30)
  if (ready) {
    aiStatus.chroma = 'ready'
    console.log('[Electron] ChromaDB ready')
  } else {
    aiStatus.chroma = 'unavailable'
    console.warn('[Electron] ChromaDB failed to start')
  }
}

/**
 * Find the Ollama binary path
 */
function findOllamaPath(): string | null {
  const isWindows = process.platform === 'win32'
  
  if (isWindows) {
    // Windows paths
    const windowsPaths = [
      `${process.env.LOCALAPPDATA}\\Programs\\Ollama\\ollama.exe`,
      `${process.env.PROGRAMFILES}\\Ollama\\ollama.exe`,
      `${process.env['PROGRAMFILES(X86)']}\\Ollama\\ollama.exe`,
    ]
    
    for (const cmdPath of windowsPaths) {
      if (cmdPath && fs.existsSync(cmdPath)) {
        return cmdPath
      }
    }
    
    // Try where as fallback (Windows equivalent of which)
    try {
      return execSync('where ollama', { encoding: 'utf-8' }).trim().split('\n')[0]
    } catch {
      return null
    }
  }
  
  // macOS/Linux paths
  const commonPaths = [
    '/usr/local/bin/ollama',
    '/opt/homebrew/bin/ollama',
    '/usr/bin/ollama',
    `${process.env.HOME}/.local/bin/ollama`,
    // macOS Ollama.app internal binary (fallback if CLI symlink not created)
    '/Applications/Ollama.app/Contents/Resources/ollama',
  ]
  
  for (const cmdPath of commonPaths) {
    if (fs.existsSync(cmdPath)) {
      return cmdPath
    }
  }
  
  // Try which as fallback
  try {
    return execSync('which ollama', { encoding: 'utf-8' }).trim()
  } catch {
    return null
  }
}

/**
 * Check if Homebrew is installed (macOS)
 */
function findBrewPath(): string | null {
  const brewPaths = ['/opt/homebrew/bin/brew', '/usr/local/bin/brew']
  for (const p of brewPaths) {
    if (fs.existsSync(p)) return p
  }
  return null
}

/**
 * Install Ollama automatically
 * - macOS: Uses Homebrew if available, otherwise downloads official installer
 * - Linux: Uses official install script
 * - Windows: Uses winget if available
 */
async function installOllama(): Promise<boolean> {
  const platform = process.platform
  
  console.log('[Electron] Attempting to install Ollama...')
  updateSplashStatus('Installing Ollama...')
  
  try {
    if (platform === 'darwin') {
      // macOS: prefer Homebrew
      const brewPath = findBrewPath()
      if (brewPath) {
        console.log('[Electron] Installing Ollama via Homebrew...')
        execSync(`${brewPath} install ollama`, { 
          stdio: 'inherit',
          timeout: 300000, // 5 minute timeout
        })
        return true
      } else {
        // Download and open the official DMG
        console.log('[Electron] Homebrew not found, downloading Ollama installer...')
        const downloadUrl = 'https://ollama.com/download/Ollama-darwin.zip'
        const downloadPath = path.join(app.getPath('temp'), 'Ollama-darwin.zip')
        const installPath = '/Applications/Ollama.app'
        
        // Download using curl (available on all macOS)
        execSync(`curl -fsSL -o "${downloadPath}" "${downloadUrl}"`, {
          stdio: 'inherit',
          timeout: 120000, // 2 minute timeout
        })
        
        // Unzip to Applications
        execSync(`unzip -o -q "${downloadPath}" -d /Applications`, {
          stdio: 'inherit',
        })
        
        // Clean up
        fs.unlinkSync(downloadPath)
        
        // Start Ollama app (it installs the CLI and starts the service)
        if (fs.existsSync(installPath)) {
          execSync(`open "${installPath}"`)
          // Wait for Ollama to set up
          await new Promise(r => setTimeout(r, 5000))
          return true
        }
      }
    } else if (platform === 'win32') {
      // Windows: use winget if available
      console.log('[Electron] Installing Ollama via winget...')
      try {
        execSync('winget install --id Ollama.Ollama --accept-package-agreements --accept-source-agreements --silent', {
          stdio: 'inherit',
          shell: 'cmd.exe',
          timeout: 300000, // 5 minute timeout
        })
        // Refresh PATH to find newly installed ollama
        const newPath = execSync('powershell -Command "[Environment]::GetEnvironmentVariable(\'Path\',\'Machine\') + \';\' + [Environment]::GetEnvironmentVariable(\'Path\',\'User\')"', {
          encoding: 'utf-8',
          shell: 'cmd.exe',
        }).trim()
        process.env.PATH = newPath
        return true
      } catch {
        console.warn('[Electron] winget not available or failed')
      }
    } else if (platform === 'linux') {
      // Linux: use official install script
      console.log('[Electron] Installing Ollama via official script...')
      execSync('curl -fsSL https://ollama.com/install.sh | sh', {
        stdio: 'inherit',
        shell: '/bin/bash',
        timeout: 300000, // 5 minute timeout
      })
      return true
    }
  } catch (err) {
    console.error('[Electron] Failed to install Ollama:', err)
  }
  
  return false
}

/**
 * Start Ollama service
 */
async function startOllama(): Promise<void> {
  if (await isPortInUse(OLLAMA_PORT)) {
    console.log('[Electron] Ollama already running on port', OLLAMA_PORT)
    aiStatus.ollama = 'ready'
    return
  }

  let ollamaPath = findOllamaPath()
  
  // Auto-install if not found
  if (!ollamaPath) {
    console.log('[Electron] Ollama not found, attempting installation...')
    const installed = await installOllama()
    if (installed) {
      // Re-check for Ollama after installation
      ollamaPath = findOllamaPath()
    }
  }
  
  if (!ollamaPath) {
    console.warn('[Electron] Ollama installation failed or not available.')
    aiStatus.ollama = 'unavailable'
    return
  }

  console.log('[Electron] Starting Ollama from:', ollamaPath)
  ollamaProcess = spawn(ollamaPath, ['serve'], {
    stdio: 'pipe',
    env: { ...process.env },
  })

  ollamaProcess.stdout?.on('data', (data) => console.log('[Ollama]', data.toString().trim()))
  ollamaProcess.stderr?.on('data', (data) => console.log('[Ollama]', data.toString().trim()))
  ollamaProcess.on('error', (err) => {
    console.error('[Ollama] Error:', err)
    aiStatus.ollama = 'unavailable'
  })

  // Wait for Ollama to be ready (with graceful timeout)
  const ready = await waitForServerWithStatus(`http://localhost:${OLLAMA_PORT}`, 30)
  if (ready) {
    aiStatus.ollama = 'ready'
    console.log('[Electron] Ollama ready')
    // Models are checked and downloaded by ensureAIReady() once the agent is
    // up, which blocks the window from opening until everything is available.
  } else {
    aiStatus.ollama = 'unavailable'
    console.warn('[Electron] Ollama failed to start')
  }
}

/** The fields of the agent's GET /health that startup cares about. */
interface AgentHealth {
  status: string
  ollama: string
  ready: boolean
  missing_models: string[]
}

let isQuitting = false
let setupAbort: AbortController | null = null

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function fetchAgentHealth(): Promise<AgentHealth | null> {
  try {
    const res = await fetch(`http://localhost:${AGENT_PORT}/health`)
    return res.ok ? ((await res.json()) as AgentHealth) : null
  } catch {
    return null
  }
}

function formatBytes(n: number): string {
  return n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`
}

/**
 * Download one model through Ollama's streaming pull API, showing real
 * progress on the splash. Resolves only when Ollama reports success.
 */
async function pullOllamaModel(model: string, signal: AbortSignal): Promise<void> {
  console.log(`[Electron] Pulling Ollama model: ${model}`)
  updateSplashStatus(`Downloading ${model}...`)
  updateSplashProgress(0)

  const res = await fetch(`http://localhost:${OLLAMA_PORT}/api/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, stream: true }),
    signal,
  })
  if (!res.ok || !res.body) {
    throw new Error(`Ollama would not download ${model} (HTTP ${res.status}).`)
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let succeeded = false

  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let newline: number
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      const msg = JSON.parse(line) as {
        status?: string
        error?: string
        total?: number
        completed?: number
      }
      if (msg.error) throw new Error(`Downloading ${model} failed: ${msg.error}`)
      if (msg.status === 'success') succeeded = true
      if (msg.total && msg.completed !== undefined) {
        const pct = Math.min(100, Math.floor((msg.completed / msg.total) * 100))
        updateSplashProgress(pct)
        updateSplashStatus(
          `Downloading ${model}... ${pct}% (${formatBytes(msg.completed)} of ${formatBytes(msg.total)})`
        )
      } else if (msg.status) {
        updateSplashStatus(`${model}: ${msg.status}`)
      }
    }
  }
  if (!succeeded) throw new Error(`The download of ${model} stopped before it finished.`)
  updateSplashProgress(null)
}

/**
 * Block until the AI stack is fully usable: Ollama is up, every model the
 * agent says it needs is downloaded, and the agent itself reports ready.
 * The agent is the single source of truth for which models are required.
 * Throws a user-facing message if that can't be achieved.
 */
async function ensureAIReady(): Promise<void> {
  aiStatus.models = 'starting'
  setupAbort = new AbortController()
  const { signal } = setupAbort

  if (aiStatus.ollama !== 'ready') throw new Error('Ollama could not be started or installed.')
  if (aiStatus.agent !== 'ready') throw new Error('The AI agent service could not be started.')

  updateSplashStatus('Checking AI models...')
  const waitDeadline = Date.now() + 60_000
  let pullRounds = 0

  for (;;) {
    const health = await fetchAgentHealth()
    if (!health) throw new Error('The AI agent service is not responding.')
    if (typeof health.ready !== 'boolean') {
      // An agent from before readiness reporting (e.g. one left running from
      // an older build) can't tell us whether the models are available.
      throw new Error(
        `An older AI agent service is already running on port ${AGENT_PORT}. ` +
          'Quit it (or the other Wiki Explorer) and try again.'
      )
    }
    if (health.ready) {
      aiStatus.models = 'ready'
      updateSplashProgress(null)
      return
    }
    if (health.ollama !== 'ok') throw new Error('Ollama stopped responding.')

    const missing = health.missing_models ?? []
    if (missing.length > 0) {
      // Each round downloads everything still missing; if the agent still
      // reports missing models after several rounds, something is wrong.
      if (++pullRounds > 3) {
        throw new Error(`Still missing after downloading: ${missing.join(', ')}.`)
      }
      for (const model of missing) {
        await pullOllamaModel(model, signal)
      }
      continue
    }

    // Not ready, but nothing to download (e.g. the search index is starting).
    if (Date.now() > waitDeadline) {
      throw new Error('The AI services did not become ready in time.')
    }
    updateSplashStatus('Waiting for AI services...')
    await sleep(1000)
  }
}

/**
 * Start Python agent service
 * In dev: uses Python venv
 * In production: uses bundled PyInstaller executable
 */
async function startAgentService(): Promise<void> {
  if (await isPortInUse(AGENT_PORT)) {
    console.log('[Electron] Agent service already running on port', AGENT_PORT)
    aiStatus.agent = 'ready'
    return
  }

  let agentCommand: string
  let agentArgs: string[]
  let agentCwd: string
  
  if (isDev) {
    // Development: use Python venv
    const projectRoot = getProjectRoot()
    const isWindows = process.platform === 'win32'
    const venvPython = isWindows
      ? path.join(projectRoot, 'agents', '.venv', 'Scripts', 'python.exe')
      : path.join(projectRoot, 'agents', '.venv', 'bin', 'python')
    const mainPy = path.join(projectRoot, 'agents', 'main.py')
    
    if (!fs.existsSync(venvPython)) {
      console.warn('[Electron] Python venv not found, skipping agent service')
      aiStatus.agent = 'unavailable'
      return
    }
    
    agentCommand = venvPython
    agentArgs = [mainPy]
    agentCwd = path.join(projectRoot, 'agents')
  } else {
    // Production: use bundled PyInstaller executable
    const resourcesPath = process.resourcesPath || path.join(app.getAppPath(), '..')
    const isWindows = process.platform === 'win32'
    const execName = isWindows ? 'wiki-agent.exe' : 'wiki-agent'
    const agentExecutable = path.join(resourcesPath, 'agent', execName)
    
    if (!fs.existsSync(agentExecutable)) {
      console.warn('[Electron] Bundled agent not found at:', agentExecutable)
      aiStatus.agent = 'unavailable'
      return
    }
    
    agentCommand = agentExecutable
    agentArgs = []
    agentCwd = path.join(resourcesPath, 'agent')
  }

  // Set up environment variables
  const agentEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONUNBUFFERED: '1',
  }

  // Restore any previously-saved provider keys (decrypted in-memory only,
  // never written back to a plaintext file by this process).
  for (const providerId of getConfiguredProviderIds()) {
    const key = decryptProviderKey(providerId)
    const envVar = AGENT_ENV_VAR_BY_PROVIDER[providerId]
    if (key && envVar) agentEnv[envVar] = key
  }

  // Production: use embedded ChromaDB mode
  if (!isDev) {
    const userDataDir = getUserDataDir()
    agentEnv.CHROMA_EMBEDDED = 'true'
    agentEnv.CHROMA_PATH = path.join(userDataDir, 'chroma')
    agentEnv.VAULTS_FILE = path.join(userDataDir, 'vaults.json')
    agentEnv.AI_SETTINGS_FILE = path.join(userDataDir, 'ai-settings.json')
  }

  console.log('[Electron] Starting agent service:', agentCommand)
  agentProcess = spawn(agentCommand, agentArgs, {
    cwd: agentCwd,
    stdio: 'pipe',
    env: agentEnv,
  })

  agentProcess.stdout?.on('data', (data) => console.log('[Agent]', data.toString().trim()))
  agentProcess.stderr?.on('data', (data) => console.log('[Agent]', data.toString().trim()))
  agentProcess.on('error', (err) => {
    console.error('[Agent] Error:', err)
    aiStatus.agent = 'unavailable'
  })

  // Wait for agent to be ready (with graceful timeout)
  const ready = await waitForServerWithStatus(`http://localhost:${AGENT_PORT}/health`, 30)
  if (ready) {
    aiStatus.agent = 'ready'
    console.log('[Electron] Agent service ready')
    try {
      const settingsRes = await fetch(`http://localhost:${AGENT_PORT}/settings`)
      if (settingsRes.ok) {
        const data = await settingsRes.json() as {
          active_provider: string
          keys_configured: Record<string, boolean>
        }
        aiStatus.activeProvider = data.active_provider
        aiStatus.providerConfigured =
          data.active_provider === 'ollama' || !!data.keys_configured[data.active_provider]
      }
    } catch {
      // Non-fatal — status just won't reflect the active provider this run.
    }
  } else {
    aiStatus.agent = 'unavailable'
    console.warn('[Electron] Agent service failed to start')
  }
}

/**
 * Update the overall AI status based on individual service states
 */
function updateOverallAIStatus(): void {
  const services = [aiStatus.ollama, aiStatus.chroma, aiStatus.agent, aiStatus.models]
  
  if (services.every(s => s === 'ready')) {
    aiStatus.overall = 'ready'
  } else if (services.every(s => s === 'unavailable')) {
    aiStatus.overall = 'unavailable'
  } else if (services.some(s => s === 'starting')) {
    aiStatus.overall = 'starting'
  } else {
    aiStatus.overall = 'degraded'
  }
}

/**
 * Tell the user setup failed and let them retry or quit. There is deliberately
 * no "continue anyway": opening the app half-working is worse than not opening.
 * Returns true to retry, false if they chose to quit (the app is quitting).
 */
async function askRetryOrQuit(message: string, detail: string): Promise<boolean> {
  updateSplashProgress(null)
  splashWindow?.hide() // the always-on-top splash would cover the dialog
  const { response } = await dialog.showMessageBox({
    type: 'error',
    title: 'Wiki Explorer',
    message,
    detail,
    buttons: ['Retry', 'Quit'],
    defaultId: 0,
    cancelId: 1,
  })
  if (response === 1) {
    app.quit()
    return false
  }
  splashWindow?.show()
  return true
}

/**
 * Start all AI services
 */
async function startAIServices(): Promise<boolean> {
  console.log('[Electron] Starting AI services...')

  if (process.env.WIKI_SKIP_AI_GATE === '1') {
    // Escape hatch for UI work on a machine without Ollama or the Python venv.
    console.warn('[Electron] WIKI_SKIP_AI_GATE=1: not waiting for AI services')
    return true
  }
  
  updateSplashStatus('Checking ChromaDB...')
  await startChroma()
  updateSplashStatus('Starting Ollama...')
  await startOllama()
  updateSplashStatus('Starting agent service...')
  await startAgentService()

  // Do not open the app until the AI stack is fully available. On failure the
  // user can retry or quit; there is deliberately no "continue anyway".
  for (;;) {
    try {
      await ensureAIReady()
      break
    } catch (err) {
      if (isQuitting) return false
      const message = err instanceof Error ? err.message : String(err)
      console.error('[Electron] AI setup failed:', message)
      aiStatus.models = 'unavailable'
      updateSplashProgress(null)

      const retry = await askRetryOrQuit(
        'Wiki Explorer could not finish setting up its AI services.',
        `${message}\n\nThe app stays closed until setup completes, so nothing runs ` +
          'against missing models. Retry once the problem is fixed (for example, after ' +
          'reconnecting to the internet).'
      )
      if (!retry) return false
      updateSplashStatus('Retrying...')
      if (!(await isPortInUse(OLLAMA_PORT))) await startOllama()
      if (!(await isPortInUse(AGENT_PORT))) await startAgentService()
    }
  }
  
  // Update overall status
  updateOverallAIStatus()
  console.log('[Electron] AI services status:', aiStatus.overall)
  
  // Log individual statuses
  console.log(`[Electron] - Ollama: ${aiStatus.ollama}`)
  console.log(`[Electron] - ChromaDB: ${aiStatus.chroma}`)
  console.log(`[Electron] - Agent: ${aiStatus.agent}`)
  console.log(`[Electron] - Models: ${aiStatus.models}`)
  return true
}

/**
 * Start the Express server as a child process. Resolves true once it answers
 * requests, false if it exits early or never becomes reachable.
 * In dev mode, we assume the server is already running via `npm run dev`.
 *
 * The server runs on Electron's own bundled Node runtime (ELECTRON_RUN_AS_NODE),
 * not a system Node: a GUI app launched from Finder or the Dock gets a minimal
 * PATH, and many Macs keep Node only under nvm or similar, where it can't be found.
 */
async function startServer(): Promise<boolean> {
  if (isDev) {
    // In dev mode, server should already be running via `npm run dev`
    console.log('[Electron] Dev mode: expecting server at http://localhost:' + apiPort)
    return true
  }

  // A retry must not leave the previous attempt running
  if (serverProcess) {
    serverProcess.kill()
    serverProcess = null
  }

  // Find an available port for the API server
  try {
    apiPort = await findAvailablePort(3001)
    console.log(`[Electron] Using port ${apiPort} for API server`)
  } catch (err) {
    console.error('[Electron] Failed to find available port:', err)
  }

  // Ensure user data directory exists
  ensureUserData()
  const userDataDir = getUserDataDir()

  // Production: spawn the bundled server
  const appPath = app.getAppPath()
  const unpackedPath = appPath.endsWith('.asar')
    ? appPath.replace('.asar', '.asar.unpacked')
    : appPath
  const serverPath = path.join(unpackedPath, 'dist-server', 'index.cjs')
  const wikiTemplatePath = path.join(unpackedPath, 'wiki-template')
  const frontendPath = path.join(unpackedPath, 'dist')

  if (!fs.existsSync(serverPath)) {
    console.error('[Electron] Bundled server not found at:', serverPath)
    return false
  }

  console.log('[Electron] Starting server:', serverPath)
  console.log('[Electron] Runtime:', process.execPath, '(ELECTRON_RUN_AS_NODE)')
  console.log('[Electron] Data directory:', userDataDir)
  console.log('[Electron] Frontend directory:', frontendPath)

  let exitedEarly = false
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      NODE_ENV: 'production',
      PORT: String(apiPort),
      WIKI_DATA_DIR: userDataDir,
      WIKI_TEMPLATE_DIR: wikiTemplatePath,
      WIKI_FRONTEND_DIR: frontendPath,
    },
    stdio: 'pipe',
    cwd: unpackedPath,
  })
  serverProcess = child

  child.stdout?.on('data', (data) => console.log('[Server]', data.toString().trim()))
  child.stderr?.on('data', (data) => console.error('[Server]', data.toString().trim()))
  child.on('error', (err) => {
    exitedEarly = true
    console.error('[Electron] Server error:', err)
  })
  child.on('exit', (code) => {
    exitedEarly = true
    console.error('[Electron] Server exited with code:', code)
  })

  // Wait for the API to answer; give up immediately if the process died.
  console.log('[Electron] Waiting for server to be ready...')
  const url = `http://localhost:${apiPort}/api/wikis`
  for (let attempt = 0; attempt < 120; attempt++) {
    if (exitedEarly) return false
    try {
      const response = await fetch(url)
      if (response.ok) {
        console.log(`[Electron] Server ready at ${url} (attempt ${attempt + 1})`)
        await sleep(500) // let it settle
        return true
      }
    } catch {
      // not listening yet
    }
    await sleep(500)
  }
  console.error('[Electron] Server did not respond in time')
  return false
}

/**
 * Poll until the server responds or timeout. Returns success status.
 */
async function waitForServerWithStatus(url: string, maxAttempts: number): Promise<boolean> {
  console.log(`[Electron] Polling ${url} (max ${maxAttempts} attempts)...`)
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const response = await fetch(url)
      if (response.ok) {
        console.log(`[Electron] Server ready at ${url} (attempt ${i + 1})`)
        return true
      }
    } catch {
      // Service not ready yet
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

/**
 * Create the main application window.
 */
function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 600,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
    titleBarStyle: 'hiddenInset', // macOS native feel
    trafficLightPosition: { x: 16, y: 16 },
    show: false, // Show when ready to avoid flash
    backgroundColor: '#1e1e2e', // Catppuccin base
  })

  // Load the app from the API server (serves static files)
  const loadUrl = isDev 
    ? `http://localhost:${VITE_PORT}` 
    : `http://localhost:${apiPort}`
  console.log('[Electron] Loading:', loadUrl)
  
  // Track load attempts for retry logic
  let loadAttempts = 0
  const maxLoadAttempts = 3
  
  const tryLoad = () => {
    loadAttempts++
    console.log(`[Electron] Load attempt ${loadAttempts}/${maxLoadAttempts}`)
    mainWindow?.loadURL(loadUrl)
  }
  
  // Handle load failures - retry a few times
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    console.error(`[Electron] Failed to load: ${errorCode} - ${errorDescription}`)
    if (loadAttempts < maxLoadAttempts) {
      console.log('[Electron] Retrying in 2 seconds...')
      setTimeout(tryLoad, 2000)
    }
  })
  
  // Verify server is reachable before first load
  console.log('[Electron] Verifying server before load...')
  fetch(loadUrl).then(() => {
    console.log('[Electron] Server verified, starting load')
    tryLoad()
  }).catch(() => {
    console.log('[Electron] Server not ready, waiting 2 seconds...')
    setTimeout(tryLoad, 2000)
  })

  // Show window when ready
  mainWindow.once('ready-to-show', () => {
    // Close splash and show main window
    closeSplash()
    mainWindow?.show()
  })
  
  // Log renderer console messages to main process
  mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    const levelName = ['verbose', 'info', 'warning', 'error'][level] || 'log'
    console.log(`[Renderer ${levelName}] ${message}`)
  })

  // Open external links in default browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http')) {
      shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

/**
 * Create application menu.
 */
function createMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [
        {
          label: 'Add Wiki…',
          accelerator: 'CmdOrCtrl+O',
          click: () => {
            mainWindow?.webContents.executeJavaScript(
              'document.querySelector("[data-add-wiki]")?.click()'
            )
          },
        },
        { type: 'separator' },
        { role: 'close' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        { role: 'front' },
      ],
    },
  ]

  const menu = Menu.buildFromTemplate(template)
  Menu.setApplicationMenu(menu)
}

// App lifecycle
app.whenReady().then(async () => {
  // Show splash screen immediately
  createSplashWindow()
  
  createMenu()
  
  // IPC handler for frontend to get API URL
  ipcMain.handle('get-api-url', () => `http://localhost:${apiPort}`)
  
  // IPC handler for frontend to get AI service status
  ipcMain.handle('get-ai-status', () => aiStatus)

  // IPC handler to save a provider's API key (encrypted at rest) and push it
  // live to the running agent process
  ipcMain.handle('save-provider-key', async (_event, providerId: string, apiKey: string) => {
    saveProviderKeyEncrypted(providerId, apiKey)
    await pushProviderKeyToAgent(providerId, apiKey)
  })

  // IPC handler to list which providers currently have a key configured
  ipcMain.handle('get-configured-providers', () => getConfiguredProviderIds())

  // IPC handler to open inbox folder in Finder (for Outlook drag workaround)
  ipcMain.handle('open-inbox-folder', async (_event, wikiPath: string) => {
    // Try to find the content root and inbox
    const contentRoot = findContentRoot(wikiPath)
    const inboxPath = contentRoot 
      ? path.join(contentRoot, 'raw', 'inbox')
      : path.join(wikiPath, 'raw', 'inbox')
    
    // Ensure inbox exists
    if (!fs.existsSync(inboxPath)) {
      fs.mkdirSync(inboxPath, { recursive: true })
    }
    
    shell.openPath(inboxPath)
  })
  
  // IPC handler to reveal a file/folder in Finder
  ipcMain.handle('reveal-in-finder', async (_event, filePath: string) => {
    if (fs.existsSync(filePath)) {
      shell.showItemInFolder(filePath)
    }
  })
  
  // Start all services with status updates
  updateSplashStatus('Starting AI services...')
  // Nothing below runs, and no window opens, until the AI stack is fully ready.
  if (!(await startAIServices())) return
  
  for (;;) {
    updateSplashStatus('Starting server...')
    if (await startServer()) break
    if (isQuitting) return
    const retry = await askRetryOrQuit(
      'Wiki Explorer could not start its local server.',
      'The window cannot open without it. Check that nothing else is using the app\'s ' +
        'ports, then retry.'
    )
    if (!retry) return
  }
  
  updateSplashStatus('Loading interface...')
  createWindow()

  app.on('activate', () => {
    // macOS: re-create window when dock icon clicked
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  // macOS: apps stay active until Cmd+Q
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', () => {
  console.log('[Electron] Shutting down services...')
  isQuitting = true
  setupAbort?.abort() // stop any model download that is still streaming
  
  // Clean up all processes
  if (agentProcess) {
    console.log('[Electron] Stopping agent service...')
    agentProcess.kill()
    agentProcess = null
  }
  
  if (chromaProcess) {
    console.log('[Electron] Stopping ChromaDB...')
    chromaProcess.kill()
    chromaProcess = null
  }
  
  // Stop Ollama only if this app started it. ollamaProcess is only set when we
  // spawn it ourselves; an Ollama that was already running (a service, the
  // Ollama app, another tool) is reused and left alone. Without this, our own
  // Ollama is orphaned and dies later at an arbitrary moment, when it next
  // writes to the pipe we closed.
  if (ollamaProcess) {
    console.log('[Electron] Stopping Ollama (started by this app)...')
    ollamaProcess.kill()
    ollamaProcess = null
  }
  
  if (serverProcess) {
    console.log('[Electron] Stopping server...')
    serverProcess.kill()
    serverProcess = null
  }
  
  console.log('[Electron] All services stopped')
})
