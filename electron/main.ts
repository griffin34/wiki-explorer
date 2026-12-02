import { app, BrowserWindow, shell, Menu, dialog, ipcMain } from 'electron'
import path from 'path'
import { fileURLToPath } from 'url'
import { spawn, ChildProcess } from 'child_process'
import fs from 'fs'
import { describeProgress, installKiroCli, InstallError } from './kiroCliInstaller.js'
import { findFreePort, isPortFree } from './ports.js'

// ESM doesn't have __dirname, so we define it
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const isDev = !app.isPackaged

let mainWindow: BrowserWindow | null = null
let splashWindow: BrowserWindow | null = null
let serverProcess: ChildProcess | null = null
let agentProcess: ChildProcess | null = null

// Ports. The packaged app uses the first free port from each default, so other
// programs on these ports don't stop it. Development uses the defaults as they
// are: `npm run dev` starts the server on 3001 and expects the agent on 8000.
const DEFAULT_API_PORT = 3001
const DEFAULT_AGENT_PORT = 8000
let apiPort = DEFAULT_API_PORT
const VITE_PORT = 5173
let agentPort = DEFAULT_AGENT_PORT
/** Why the agent service couldn't start, when there is a specific reason. */
let agentStartError: string | null = null

// AI service status tracking
interface AIServiceStatus {
  /** The Python agent service (runs the agent CLI jobs) */
  agent: 'starting' | 'ready' | 'unavailable'
  /** The agent CLI it uses (e.g. Kiro CLI): installed and signed in */
  backend: 'starting' | 'ready' | 'unavailable'
  backendName: string
  overall: 'starting' | 'ready' | 'unavailable'
}
let aiStatus: AIServiceStatus = {
  agent: 'starting',
  backend: 'starting',
  backendName: '',
  overall: 'starting',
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


/** The fields of the agent service's GET /health that startup uses. */
interface AgentHealth {
  ready: boolean
  /** The backend id, e.g. "kiro" */
  backend?: string
  backend_name?: string
  installed?: boolean
  signed_in?: boolean
  detail?: string
  install_url?: string | null
  sign_in_command?: string[] | null
}

let isQuitting = false

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function fetchAgentHealth(): Promise<AgentHealth | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${agentPort}/health`)
    return res.ok ? ((await res.json()) as AgentHealth) : null
  } catch {
    return null
  }
}

/** Quote one argument for a POSIX shell script. */
function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

/**
 * Open a Terminal window that runs the agent CLI's sign-in command. Sign-in can
 * ask questions and opens the browser, so it needs a real terminal. A
 * `.command` file opens in Terminal without extra macOS permissions.
 * Returns false where this isn't supported, so the caller shows the command.
 */
async function openSignInTerminal(command: string[]): Promise<boolean> {
  if (process.platform !== 'darwin') return false
  const script = path.join(app.getPath('userData'), 'agent-sign-in.command')
  fs.writeFileSync(
    script,
    [
      '#!/bin/bash',
      'clear',
      'echo "Signing in for Wiki Explorer. Follow the steps below; a browser window may open."',
      'echo',
      command.map(shellQuote).join(' '),
      'echo',
      'echo "You can close this window and go back to Wiki Explorer."',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const error = await shell.openPath(script)
  return error === ''
}

/**
 * Show a startup dialog over the splash. Returns the index of the button clicked.
 */
async function startupDialog(message: string, detail: string, buttons: string[]): Promise<number> {
  splashWindow?.hide() // the always-on-top splash would cover the dialog
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    title: 'Wiki Explorer',
    message,
    detail,
    buttons,
    defaultId: 0,
    cancelId: buttons.length - 1,
  })
  splashWindow?.show()
  return response
}

/** Set while Kiro CLI is downloading or installing, so quitting can stop it. */
let cliInstall: AbortController | null = null

/**
 * Download and install Kiro CLI, showing progress on the splash screen. On
 * failure, tell the user why; the caller then checks again either way.
 */
async function installAgentCli(name: string, installUrl?: string | null): Promise<void> {
  cliInstall = new AbortController()
  try {
    const { version } = await installKiroCli({
      signal: cliInstall.signal,
      onProgress: (progress) => updateSplashStatus(describeProgress(progress)),
    })
    console.log(`[Electron] Installed Kiro CLI ${version}`)
    updateSplashStatus('Checking the AI agent...')
  } catch (err) {
    if (isQuitting) return
    console.error('[Electron] Kiro CLI install failed:', err)
    const reason = err instanceof InstallError ? err.message : `Something went wrong: ${String(err)}`
    await startupDialog(
      `${name} could not be installed`,
      `${reason}\n\nYou can try again, or install it yourself${installUrl ? ` from ${installUrl}` : ''} and click Retry.`,
      ['OK'],
    )
  } finally {
    cliInstall = null
  }
}

/**
 * Block until the agent CLI is installed and signed in, helping the user get
 * there. Resolves true when ready, false if the user chose to quit. Throws a
 * user-facing message if the agent service itself isn't working.
 */
async function ensureAIReady(): Promise<boolean> {
  if (aiStatus.agent !== 'ready') throw new Error(agentStartError ?? 'The AI agent service could not be started.')
  updateSplashStatus('Checking the AI agent...')

  for (;;) {
    const health = await fetchAgentHealth()
    if (!health) throw new Error('The AI agent service is not responding.')
    if (typeof health.ready !== 'boolean' || health.installed === undefined) {
      // Only in development, which reuses a service already on the port: one
      // from an older build can't report on the agent CLI.
      throw new Error(
        `An older AI agent service is already running on port ${agentPort}. ` +
          'Quit it and try again.'
      )
    }
    aiStatus.backendName = health.backend_name || 'the AI agent'
    if (health.ready) {
      aiStatus.backend = 'ready'
      return true
    }
    aiStatus.backend = 'unavailable'
    const name = health.backend_name || 'The AI agent'

    if (!health.installed) {
      // The app can install Kiro CLI itself; other agent CLIs are installed by the user.
      const canInstall = health.backend === 'kiro'
      const install = `Install ${name}`
      const buttons = canInstall ? [install, 'Retry', 'Open download page', 'Quit'] : ['Retry', 'Open download page', 'Quit']
      const choice = await startupDialog(
        `Wiki Explorer needs ${name}`,
        canInstall
          ? `Wiki Explorer does its AI work with ${name}, using your account. Click "${install}" to download ` +
              `it from Kiro (a few hundred MB) and install it for you. Or install it yourself and click Retry.`
          : `Wiki Explorer does its AI work with ${name}, using your account. Install it, then click Retry.`,
        buttons,
      )
      const action = buttons[choice]
      if (action === 'Quit') return false
      if (action === 'Open download page' && health.install_url) await shell.openExternal(health.install_url)
      if (action === install) {
        await installAgentCli(name, health.install_url)
        if (isQuitting) return false
      }
      continue
    }

    if (!health.signed_in) {
      const command = health.sign_in_command ?? []
      const choice = await startupDialog(
        `Sign in to ${name}`,
        `Wiki Explorer uses your ${name} account for its AI work. Click "Sign in" to open a ` +
          'sign-in window. Finish signing in there, and Wiki Explorer continues on its own.',
        ['Sign in', 'Retry', 'Quit'],
      )
      if (choice === 2) return false
      if (choice === 0) {
        const opened = command.length > 0 && (await openSignInTerminal(command))
        if (!opened) {
          await startupDialog(
            `Sign in to ${name}`,
            `Run this in a terminal, then click OK:\n\n${command.join(' ') || 'the sign-in command'}`,
            ['OK'],
          )
          continue
        }
        // Wait for sign-in to finish (up to 10 minutes), then check again.
        updateSplashStatus(`Waiting for you to sign in to ${name}...`)
        for (let i = 0; i < 300 && !isQuitting; i++) {
          await sleep(2000)
          if ((await fetchAgentHealth())?.ready) break
        }
        if (isQuitting) return false
      }
      continue
    }

    throw new Error(health.detail || `${name} is not ready.`)
  }
}

/**
 * Start Python agent service
 * In dev: uses Python venv
 * In production: uses bundled PyInstaller executable
 */
async function startAgentService(): Promise<void> {
  agentStartError = null
  if (isDev) {
    // Development keeps port 8000, because `npm run dev:server` expects the
    // agent there, and reuses a service already running (scripts/start-ai.sh).
    agentPort = DEFAULT_AGENT_PORT
    if (await fetchAgentHealth()) {
      console.log('[Electron] Dev mode: using the agent service already on port', agentPort)
      aiStatus.agent = 'ready'
      return
    }
    if (!(await isPortFree(agentPort))) {
      agentStartError =
        `Another program is using port ${agentPort}, which the AI agent service needs in development. ` +
        'Stop that program, or run the packaged app, which picks a free port.'
      aiStatus.agent = 'unavailable'
      return
    }
  } else {
    // The packaged app always runs its own agent service, on the first free
    // port from 8000, and leaves whatever else is on a port alone.
    if (agentProcess) {
      agentProcess.kill() // a retry must not leave the previous attempt running
      agentProcess = null
    }
    try {
      agentPort = await findFreePort(DEFAULT_AGENT_PORT, { avoid: [apiPort] })
    } catch (err) {
      agentStartError = err instanceof Error ? err.message : String(err)
      aiStatus.agent = 'unavailable'
      return
    }
    console.log(`[Electron] Using port ${agentPort} for the agent service`)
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
    AGENT_PORT: String(agentPort),
    // Where the agent posts progress events (the server's port is picked first).
    EXPRESS_URL: `http://127.0.0.1:${apiPort}`,
  }

  if (!isDev) {
    const userDataDir = getUserDataDir()
    agentEnv.VAULTS_FILE = path.join(userDataDir, 'vaults.json')
    // The wiki template (prompts and rule files) ships as an extra resource.
    agentEnv.WIKI_TEMPLATE_DIR = path.join(process.resourcesPath, 'wiki-template')
  }

  console.log('[Electron] Starting agent service:', agentCommand)
  const child = spawn(agentCommand, agentArgs, {
    cwd: agentCwd,
    stdio: 'pipe',
    env: agentEnv,
  })
  agentProcess = child
  let exited = false

  child.stdout?.on('data', (data) => console.log('[Agent]', data.toString().trim()))
  child.stderr?.on('data', (data) => console.log('[Agent]', data.toString().trim()))
  child.on('error', (err) => {
    exited = true
    console.error('[Agent] Error:', err)
    aiStatus.agent = 'unavailable'
  })
  child.on('exit', (code) => {
    exited = true
    if (agentProcess === child) agentProcess = null
    console.warn('[Agent] Exited with code', code)
  })

  // Wait up to 15 seconds for its /health; stop waiting if it exits (for
  // example because another program took the port in the meantime).
  let ready = false
  for (let attempt = 0; attempt < 30 && !exited && !ready; attempt++) {
    const health = await fetchAgentHealth()
    ready = health !== null && typeof health.ready === 'boolean'
    if (!ready) await sleep(500)
  }
  if (ready) {
    aiStatus.agent = 'ready'
    console.log(`[Electron] Agent service ready on port ${agentPort}`)
  } else {
    aiStatus.agent = 'unavailable'
    console.warn('[Electron] Agent service failed to start')
  }
}


/**
 * Update the overall AI status from the agent service and its CLI.
 */
function updateOverallAIStatus(): void {
  const parts = [aiStatus.agent, aiStatus.backend]
  aiStatus.overall = parts.every((p) => p === 'ready') ? 'ready' : parts.some((p) => p === 'starting') ? 'starting' : 'unavailable'
}

/**
 * Tell the user setup failed and let them retry or quit. There is deliberately
 * no "continue anyway": opening the app half-working is worse than not opening.
 * Returns true to retry, false if they chose to quit (the app is quitting).
 */
async function askRetryOrQuit(message: string, detail: string): Promise<boolean> {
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
    // Escape hatch for UI work on a machine without the agent CLI or the Python venv.
    console.warn('[Electron] WIKI_SKIP_AI_GATE=1: not waiting for AI services')
    return true
  }

  updateSplashStatus('Starting the AI agent service...')
  await startAgentService()

  // Don't open the app until the agent CLI is usable. On failure the user can
  // retry or quit; there is deliberately no "continue anyway".
  for (;;) {
    try {
      if (!(await ensureAIReady())) {
        app.quit()
        return false
      }
      break
    } catch (err) {
      if (isQuitting) return false
      const message = err instanceof Error ? err.message : String(err)
      console.error('[Electron] AI setup failed:', message)
      aiStatus.backend = 'unavailable'
      const retry = await askRetryOrQuit(
        'Wiki Explorer could not start its AI services.',
        `${message}\n\nThe app stays closed until they work, so nothing runs half set up.`
      )
      if (!retry) return false
      updateSplashStatus('Retrying...')
      if (!(await fetchAgentHealth())) await startAgentService()
    }
  }

  updateOverallAIStatus()
  console.log(`[Electron] AI services: ${aiStatus.overall} (agent ${aiStatus.agent}, ${aiStatus.backendName} ${aiStatus.backend})`)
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
      // The agent service's port, picked before the server starts.
      AGENT_SERVICE_URL: `http://127.0.0.1:${agentPort}`,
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
  const url = `http://127.0.0.1:${apiPort}/api/wikis`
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

// One copy of the app at a time. A second copy would start its own services on
// other ports and could process the same inbox files twice; opening the app
// again brings the running copy forward instead.
const isPrimaryInstance = app.requestSingleInstanceLock()
if (!isPrimaryInstance) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : splashWindow
    if (!win || win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  })
}

// App lifecycle
app.whenReady().then(async () => {
  if (!isPrimaryInstance) return
  // Show splash screen immediately
  createSplashWindow()
  
  createMenu()
  
  // IPC handler for frontend to get API URL
  ipcMain.handle('get-api-url', () => `http://localhost:${apiPort}`)
  
  // IPC handler for frontend to get AI service status
  ipcMain.handle('get-ai-status', () => aiStatus)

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
  
  // Pick the server's port first: the agent service is told where to send
  // events. The agent's port is picked when it starts, and the server is told
  // that one.
  if (!isDev) {
    try {
      apiPort = await findFreePort(DEFAULT_API_PORT)
      console.log(`[Electron] Using port ${apiPort} for API server`)
    } catch (err) {
      console.error('[Electron] Failed to find available port:', err)
    }
  }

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
  cliInstall?.abort() // stop a Kiro CLI download in progress
  
  // Clean up all processes
  if (agentProcess) {
    console.log('[Electron] Stopping agent service...')
    agentProcess.kill()
    agentProcess = null
  }
  
  if (serverProcess) {
    console.log('[Electron] Stopping server...')
    serverProcess.kill()
    serverProcess = null
  }
  
  console.log('[Electron] All services stopped')
})
