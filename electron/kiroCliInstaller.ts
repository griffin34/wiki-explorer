/**
 * Installs Kiro CLI for the user, the way Kiro's own install scripts do
 * (https://cli.kiro.dev/install for macOS and Linux, https://cli.kiro.dev/install.ps1
 * for Windows): read the release manifest, download this platform's package,
 * check its size and SHA-256 against the manifest, then run the package's own
 * installer.
 *
 * - macOS and Linux: the .tar.gz holds kirocli/install.sh, which copies
 *   kiro-cli to ~/.local/bin (no administrator rights) and, if that folder
 *   isn't on PATH, adds it in the shell's startup file after backing the file
 *   up. On macOS the app also checks that the binary is signed with Kiro's
 *   Apple Developer ID before running the installer.
 * - Windows: the .msi, run with msiexec. install.ps1 says it installs to
 *   C:\Program Files\Kiro-Cli\, so Windows may ask for administrator approval.
 *
 * The app downloads the package itself, instead of running the install
 * script, so it can show progress: the packages are a few hundred MB.
 */
import { createHash } from 'crypto'
import { spawn } from 'child_process'
import { once } from 'events'
import { finished } from 'stream/promises'
import fs from 'fs'
import os from 'os'
import path from 'path'

export const RELEASE_BASE_URL = 'https://prod.download.cli.kiro.dev/stable'
export const MANIFEST_URL = `${RELEASE_BASE_URL}/latest/manifest.json`
/** The Apple Developer ID team that signs kiro-cli (AMZN Mobile LLC). */
export const KIRO_APPLE_TEAM_ID = '94KV3E626L'

/** An install failure with a message for the user. */
export class InstallError extends Error {}

export interface HostInfo {
  platform: NodeJS.Platform
  arch: string
  /** glibc version on Linux, e.g. "2.35"; undefined with musl or elsewhere */
  glibc?: string
  homeDir: string
  tempDir: string
}

export interface ReleasePackage {
  version: string
  filename: string
  url: string
  sha256: string
  size: number
  kind: 'archive' | 'msi'
}

export type InstallProgress =
  | { step: 'manifest' }
  | { step: 'download'; version: string; received: number; total: number }
  | { step: 'install'; platform: NodeJS.Platform }

export interface RunResult {
  code: number | null
  output: string
}

/** Runs a program to completion. Injectable for tests. */
export type Runner = (command: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }) => Promise<RunResult>

export interface InstallOptions {
  host?: HostInfo
  fetch?: typeof fetch
  run?: Runner
  onProgress?: (progress: InstallProgress) => void
  signal?: AbortSignal
}

export function currentHost(): HostInfo {
  let glibc: string | undefined
  if (process.platform === 'linux') {
    const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined
    glibc = report?.header?.glibcVersionRuntime
  }
  return { platform: process.platform, arch: process.arch, glibc, homeDir: os.homedir(), tempDir: os.tmpdir() }
}

function glibcAtLeast(version: string | undefined, major: number, minor: number): boolean {
  const match = version?.match(/^(\d+)\.(\d+)/)
  if (!match) return false
  const [maj, min] = [Number(match[1]), Number(match[2])]
  return maj > major || (maj === major && min >= minor)
}

/** The package Kiro's install scripts pick for this machine. */
export function packageFilename(host: Pick<HostInfo, 'platform' | 'arch' | 'glibc'>): { filename: string; kind: ReleasePackage['kind'] } {
  switch (host.platform) {
    case 'darwin':
      return { filename: 'kirocli-universal-darwin.tar.gz', kind: 'archive' }
    case 'win32':
      // install.ps1 uses the x64 installer on every Windows PC; Windows on Arm runs it under emulation.
      return { filename: 'kiro-cli-x86_64-pc-windows-msvc.msi', kind: 'msi' }
    case 'linux': {
      const arch = host.arch === 'x64' ? 'x86_64' : host.arch === 'arm64' ? 'aarch64' : null
      if (!arch) throw new InstallError(`Kiro CLI isn't available for ${host.arch} Linux.`)
      // The standard build needs glibc 2.34 or later; otherwise the musl build.
      const musl = !glibcAtLeast(host.glibc, 2, 34)
      return { filename: `kirocli-${arch}-linux${musl ? '-musl' : ''}.tar.gz`, kind: 'archive' }
    }
    default:
      throw new InstallError(`Kiro CLI isn't available for ${host.platform}.`)
  }
}

const DOWNLOAD_PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/

/** Pick and check this platform's package in the release manifest. */
export function choosePackage(manifest: unknown, host: Pick<HostInfo, 'platform' | 'arch' | 'glibc'>): ReleasePackage {
  const { filename, kind } = packageFilename(host)
  const data = manifest as { version?: unknown; packages?: unknown } | null
  if (!data || typeof data.version !== 'string' || !Array.isArray(data.packages)) {
    throw new InstallError('The Kiro CLI release information could not be read.')
  }
  // Matched like install.sh's get_checksum: the whole path, or its last part.
  const entry = (data.packages as Array<Record<string, unknown>>).find(
    (p) => typeof p?.download === 'string' && (p.download === filename || p.download.endsWith(`/${filename}`)),
  )
  if (!entry) throw new InstallError(`The latest Kiro CLI release has no ${filename}.`)
  const download = entry.download as string
  if (!DOWNLOAD_PATH_RE.test(download) || download.split('/').some((part) => part === '.' || part === '..')) {
    throw new InstallError('The Kiro CLI release information has an unexpected download path.')
  }
  const sha256 = typeof entry.sha256 === 'string' ? entry.sha256.toLowerCase() : ''
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new InstallError(`The Kiro CLI release has no valid checksum for ${filename}.`)
  const size = entry.size
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
    throw new InstallError(`The Kiro CLI release has no valid size for ${filename}.`)
  }
  return { version: data.version, filename, url: `${RELEASE_BASE_URL}/${download}`, sha256, size, kind }
}

function networkError(err: unknown, what: string): Error {
  if (err instanceof InstallError) return err
  if ((err as Error)?.name === 'AbortError') return err as Error
  return new InstallError(`Could not ${what}. Check your internet connection and try again.`)
}

/** Download a package to `dest`, failing unless its size and SHA-256 match. */
export async function downloadVerified(
  pkg: ReleasePackage,
  dest: string,
  options: Pick<InstallOptions, 'fetch' | 'onProgress' | 'signal'> = {},
): Promise<void> {
  const fetchImpl = options.fetch ?? fetch
  let response: Response
  try {
    response = await fetchImpl(pkg.url, { signal: options.signal })
  } catch (err) {
    throw networkError(err, 'download Kiro CLI')
  }
  if (!response.ok || !response.body) throw new InstallError(`Downloading Kiro CLI failed (HTTP ${response.status}).`)

  const hash = createHash('sha256')
  // Opened up front so an existing file is an error, never overwritten.
  const out = fs.createWriteStream('', { fd: fs.openSync(dest, 'wx', 0o600) })
  let writeError: Error | null = null
  out.on('error', (err) => {
    writeError = err
  })
  const saveError = () =>
    new InstallError(`The Kiro CLI download could not be saved (${(writeError as Error).message}). Check that the disk has space.`)
  let received = 0
  let lastPercent = -1
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      received += chunk.length
      if (received > pkg.size) throw new InstallError('The Kiro CLI download is larger than the release says, so it was not installed.')
      hash.update(chunk)
      if (!out.write(chunk)) await once(out, 'drain')
      if (writeError) throw saveError()
      const percent = Math.floor((received / pkg.size) * 100)
      if (percent !== lastPercent) {
        lastPercent = percent
        options.onProgress?.({ step: 'download', version: pkg.version, received, total: pkg.size })
      }
    }
  } catch (err) {
    throw writeError ? saveError() : networkError(err, 'download Kiro CLI')
  } finally {
    out.end()
    await finished(out).catch(() => undefined)
    // Wait for the file to be closed (Windows can't open it for msiexec before),
    // unless it already is, as after a write error.
    if (!out.closed) await once(out, 'close').catch(() => undefined)
  }
  if (writeError) throw saveError()
  if (received !== pkg.size) throw new InstallError('The Kiro CLI download was incomplete, so it was not installed.')
  if (hash.digest('hex') !== pkg.sha256) {
    throw new InstallError("The Kiro CLI download didn't match its checksum, so it was not installed.")
  }
}

/** Run a program and collect its output (the last 4000 characters). */
export const runProgram: Runner = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let output = ''
    const collect = (data: Buffer) => {
      output = (output + data.toString('utf-8')).slice(-4000)
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, output }))
  })

function isRegularFile(file: string): boolean {
  try {
    return fs.lstatSync(file).isFile()
  } catch {
    return false
  }
}

function lastLines(output: string): string {
  return output.trim().split('\n').slice(-5).join('\n')
}

/** Unpack a macOS or Linux package and run its install.sh. */
export async function installArchive(archive: string, workDir: string, host: HostInfo, run: Runner = runProgram): Promise<void> {
  const extractDir = path.join(workDir, 'extract')
  fs.mkdirSync(extractDir)
  const untar = await run('tar', ['-xzf', archive, '-C', extractDir])
  if (untar.code !== 0) throw new InstallError(`The Kiro CLI package could not be unpacked.\n${lastLines(untar.output)}`)

  const root = path.join(extractDir, 'kirocli')
  const installer = path.join(root, 'install.sh')
  const binary = path.join(root, 'bin', 'kiro-cli')
  if (!isRegularFile(installer) || !isRegularFile(binary)) {
    throw new InstallError("The Kiro CLI package doesn't have the expected files.")
  }

  if (host.platform === 'darwin') {
    const requirement = `anchor apple generic and certificate leaf[subject.OU] = "${KIRO_APPLE_TEAM_ID}"`
    const check = await run('codesign', ['--verify', '--strict', `-R=${requirement}`, binary])
    if (check.code !== 0) throw new InstallError("The downloaded Kiro CLI isn't signed by Kiro, so it was not installed.")
  }

  // The same environment install.sh gives the package's installer.
  const result = await run('/bin/sh', [installer], {
    cwd: root,
    env: { ...process.env, HOME: host.homeDir, KIRO_CLI_SKIP_SETUP: '1' },
  })
  if (result.code !== 0) throw new InstallError(`Installing Kiro CLI failed.\n${lastLines(result.output)}`)
}

/** Run the Windows installer. /passive shows its progress and lets Windows ask for approval. */
export async function installMsi(msi: string, run: Runner = runProgram): Promise<void> {
  const msiexec = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'msiexec.exe')
  const { code, output } = await run(msiexec, ['/i', msi, '/passive', '/norestart'])
  if (code === 0 || code === 3010) return // 3010: installed, a restart is needed later
  if (code === 1602) throw new InstallError('The Kiro CLI installation was cancelled.')
  throw new InstallError(`Installing Kiro CLI failed (Windows Installer error ${code}).${output ? `\n${lastLines(output)}` : ''}`)
}

/** Download and install the latest Kiro CLI. Returns the version installed. */
export async function installKiroCli(options: InstallOptions = {}): Promise<{ version: string }> {
  const host = options.host ?? currentHost()
  const fetchImpl = options.fetch ?? fetch
  const run = options.run ?? runProgram
  const packageInfo = packageFilename(host) // fails early on an unsupported platform

  options.onProgress?.({ step: 'manifest' })
  let manifest: unknown
  try {
    const response = await fetchImpl(MANIFEST_URL, { signal: options.signal })
    if (!response.ok) throw new InstallError(`Could not get the Kiro CLI release information (HTTP ${response.status}).`)
    manifest = await response.json()
  } catch (err) {
    throw networkError(err, 'get the Kiro CLI release information')
  }
  const pkg = choosePackage(manifest, host)
  if (pkg.kind !== packageInfo.kind) throw new InstallError('Unexpected Kiro CLI package type.')

  const workDir = fs.mkdtempSync(path.join(host.tempDir, 'wiki-explorer-kiro-cli-'))
  try {
    const file = path.join(workDir, pkg.filename)
    await downloadVerified(pkg, file, { fetch: fetchImpl, onProgress: options.onProgress, signal: options.signal })
    options.signal?.throwIfAborted()
    options.onProgress?.({ step: 'install', platform: host.platform })
    if (pkg.kind === 'msi') await installMsi(file, run)
    else await installArchive(file, workDir, host, run)
    return { version: pkg.version }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true })
  }
}

/** A status line for the splash screen. */
export function describeProgress(progress: InstallProgress): string {
  switch (progress.step) {
    case 'manifest':
      return 'Finding the latest Kiro CLI...'
    case 'download': {
      const mb = (bytes: number) => Math.round(bytes / 1_000_000)
      const percent = Math.floor((progress.received / progress.total) * 100)
      return `Downloading Kiro CLI ${progress.version}: ${mb(progress.received)} of ${mb(progress.total)} MB (${percent}%)`
    }
    case 'install':
      return progress.platform === 'win32'
        ? 'Installing Kiro CLI. Windows may ask you to approve the installation...'
        : 'Installing Kiro CLI...'
  }
}
