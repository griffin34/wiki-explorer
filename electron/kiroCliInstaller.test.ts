import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createHash } from 'crypto'
import { execFileSync } from 'child_process'
import { Writable } from 'stream'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  choosePackage,
  describeProgress,
  downloadVerified,
  installArchive,
  installKiroCli,
  installMsi,
  InstallError,
  MANIFEST_URL,
  packageFilename,
  runProgram,
  type HostInfo,
  type InstallProgress,
  type ReleasePackage,
  type Runner,
} from './kiroCliInstaller'

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')

/** Entries in the shape of https://prod.download.cli.kiro.dev/stable/latest/manifest.json */
const manifest = (overrides: Record<string, unknown> = {}) => ({
  version: '3.5.0',
  packages: [
    { os: 'macos', architecture: 'universal', download: '3.5.0/kirocli-universal-darwin.zip', sha256: 'a'.repeat(64), size: 10 },
    { os: 'macos', architecture: 'universal', download: '3.5.0/kirocli-universal-darwin.tar.gz', sha256: 'B'.repeat(64), size: 20 },
    { os: 'linux', architecture: 'x86_64', download: '3.5.0/kirocli-x86_64-linux.tar.gz', sha256: 'c'.repeat(64), size: 30 },
    { os: 'linux', architecture: 'x86_64', download: '3.5.0/kirocli-x86_64-linux-musl.tar.gz', sha256: 'd'.repeat(64), size: 40 },
    { os: 'windows', architecture: 'x86_64', kind: 'msi', download: '3.5.0/kiro-cli-x86_64-pc-windows-msvc.msi', sha256: 'e'.repeat(64), size: 50 },
  ],
  ...overrides,
})

/** A fetch that serves fixed bodies by URL. */
function fakeFetch(routes: Record<string, { status?: number; body: Buffer | string } | Error>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const route = routes[String(input)]
    if (!route) return new Response('not found', { status: 404 })
    if (route instanceof Error) throw route
    return new Response(route.body, { status: route.status ?? 200 })
  }) as typeof fetch
}

describe('packageFilename', () => {
  it('picks the package install.sh and install.ps1 pick', () => {
    expect(packageFilename({ platform: 'darwin', arch: 'arm64' })).toEqual({ filename: 'kirocli-universal-darwin.tar.gz', kind: 'archive' })
    expect(packageFilename({ platform: 'win32', arch: 'arm64' })).toEqual({ filename: 'kiro-cli-x86_64-pc-windows-msvc.msi', kind: 'msi' })
    expect(packageFilename({ platform: 'linux', arch: 'x64', glibc: '2.35' }).filename).toBe('kirocli-x86_64-linux.tar.gz')
    expect(packageFilename({ platform: 'linux', arch: 'arm64', glibc: '2.34' }).filename).toBe('kirocli-aarch64-linux.tar.gz')
    expect(packageFilename({ platform: 'linux', arch: 'x64', glibc: '2.31' }).filename).toBe('kirocli-x86_64-linux-musl.tar.gz')
    expect(packageFilename({ platform: 'linux', arch: 'x64' }).filename).toBe('kirocli-x86_64-linux-musl.tar.gz') // musl
  })

  it('refuses platforms Kiro CLI does not support', () => {
    expect(() => packageFilename({ platform: 'linux', arch: 'ia32', glibc: '2.35' })).toThrow(InstallError)
    expect(() => packageFilename({ platform: 'freebsd', arch: 'x64' })).toThrow("isn't available for freebsd")
  })
})

describe('choosePackage', () => {
  const mac = { platform: 'darwin' as const, arch: 'arm64' }

  it('returns the versioned URL, checksum and size of this platform', () => {
    expect(choosePackage(manifest(), mac)).toEqual({
      version: '3.5.0',
      filename: 'kirocli-universal-darwin.tar.gz',
      url: 'https://prod.download.cli.kiro.dev/stable/3.5.0/kirocli-universal-darwin.tar.gz',
      sha256: 'b'.repeat(64),
      size: 20,
      kind: 'archive',
    })
    expect(choosePackage(manifest(), { platform: 'linux', arch: 'x64', glibc: '2.39' }).sha256).toBe('c'.repeat(64))
  })

  it('refuses a manifest it cannot trust', () => {
    const withMac = (entry: Record<string, unknown>) =>
      manifest({ packages: [{ download: '3.5.0/kirocli-universal-darwin.tar.gz', sha256: 'b'.repeat(64), size: 20, ...entry }] })
    expect(() => choosePackage(null, mac)).toThrow('could not be read')
    expect(() => choosePackage({ packages: [] }, mac)).toThrow('could not be read')
    expect(() => choosePackage(manifest({ packages: [] }), mac)).toThrow('has no kirocli-universal-darwin.tar.gz')
    expect(() => choosePackage(withMac({ download: '../kirocli-universal-darwin.tar.gz' }), mac)).toThrow('unexpected download path')
    expect(() => choosePackage(withMac({ download: 'https://evil.example/kirocli-universal-darwin.tar.gz' }), mac)).toThrow('unexpected download path')
    expect(() => choosePackage(withMac({ sha256: 'xyz' }), mac)).toThrow('no valid checksum')
    expect(() => choosePackage(withMac({ sha256: undefined }), mac)).toThrow('no valid checksum')
    expect(() => choosePackage(withMac({ size: -1 }), mac)).toThrow('no valid size')
    expect(() => choosePackage(withMac({ size: '20' }), mac)).toThrow('no valid size')
  })
})

describe('downloadVerified', () => {
  let dir: string
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-dl-test-')) })
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

  const body = Buffer.from('kiro-cli package bytes')
  const pkg = (overrides: Partial<ReleasePackage> = {}): ReleasePackage => ({
    version: '3.5.0', filename: 'p.tar.gz', url: 'https://x/p.tar.gz', sha256: sha256(body), size: body.length, kind: 'archive', ...overrides,
  })

  it('writes the file and reports progress when size and checksum match', async () => {
    const progress: InstallProgress[] = []
    const dest = path.join(dir, 'p.tar.gz')
    await downloadVerified(pkg(), dest, { fetch: fakeFetch({ 'https://x/p.tar.gz': { body } }), onProgress: (p) => progress.push(p) })
    expect(fs.readFileSync(dest)).toEqual(body)
    expect(progress.at(-1)).toEqual({ step: 'download', version: '3.5.0', received: body.length, total: body.length })
  })

  it('refuses a download that does not match the manifest', async () => {
    const serve = fakeFetch({ 'https://x/p.tar.gz': { body } })
    await expect(downloadVerified(pkg({ sha256: 'f'.repeat(64) }), path.join(dir, 'a'), { fetch: serve })).rejects.toThrow("didn't match its checksum")
    await expect(downloadVerified(pkg({ size: body.length - 1 }), path.join(dir, 'b'), { fetch: serve })).rejects.toThrow('larger than the release says')
    await expect(downloadVerified(pkg({ size: body.length + 1 }), path.join(dir, 'c'), { fetch: serve })).rejects.toThrow('incomplete')
  })

  it('reports HTTP and network failures in words', async () => {
    await expect(
      downloadVerified(pkg(), path.join(dir, 'a'), { fetch: fakeFetch({ 'https://x/p.tar.gz': { status: 503, body: 'busy' } }) }),
    ).rejects.toThrow('HTTP 503')
    await expect(
      downloadVerified(pkg(), path.join(dir, 'b'), { fetch: fakeFetch({ 'https://x/p.tar.gz': new TypeError('fetch failed') }) }),
    ).rejects.toThrow('Check your internet connection')
  })

  it('never overwrites an existing file', async () => {
    const dest = path.join(dir, 'p.tar.gz')
    fs.writeFileSync(dest, 'keep')
    await expect(downloadVerified(pkg(), dest, { fetch: fakeFetch({ 'https://x/p.tar.gz': { body } }) })).rejects.toThrow('EEXIST')
    expect(fs.readFileSync(dest, 'utf-8')).toBe('keep')
  })

  it('reports a download it could not save', async () => {
    const failing = new Writable({ write: (_chunk, _encoding, done) => done(new Error('ENOSPC: no space left on device')) })
    const spy = vi.spyOn(fs, 'createWriteStream').mockReturnValue(failing as unknown as fs.WriteStream)
    try {
      await expect(
        downloadVerified(pkg(), path.join(dir, 'p.tar.gz'), { fetch: fakeFetch({ 'https://x/p.tar.gz': { body } }) }),
      ).rejects.toThrow('could not be saved (ENOSPC: no space left on device)')
    } finally {
      spy.mockRestore()
    }
  })
})

/** A package like Kiro's: kirocli/install.sh copies kirocli/bin/kiro-cli to $HOME/.local/bin. */
function makePackage(dir: string, installScript?: string): Buffer {
  const root = path.join(dir, 'src', 'kirocli')
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true })
  fs.writeFileSync(path.join(root, 'bin', 'kiro-cli'), '#!/bin/sh\necho kiro-cli 3.5.0\n', { mode: 0o755 })
  fs.writeFileSync(
    path.join(root, 'install.sh'),
    installScript ??
      '#!/bin/sh\nset -e\nmkdir -p "$HOME/.local/bin"\ninstall -m 755 "$(dirname "$0")/bin/kiro-cli" "$HOME/.local/bin/"\necho "skip=$KIRO_CLI_SKIP_SETUP" > "$HOME/env.txt"\n',
  )
  const archive = path.join(dir, 'pkg.tar.gz')
  execFileSync('tar', ['-czf', archive, '-C', path.join(dir, 'src'), 'kirocli'])
  return fs.readFileSync(archive)
}

/** Runs real programs, but answers codesign with `codesignCode`. */
function runner(codesignCode = 0): Runner & { calls: string[][] } {
  const calls: string[][] = []
  const run = (async (command, args, options) => {
    calls.push([command, ...args])
    if (command === 'codesign') return { code: codesignCode, output: '' }
    return runProgram(command, args, options)
  }) as Runner & { calls: string[][] }
  run.calls = calls
  return run
}

describe.skipIf(process.platform === 'win32')('installArchive', () => {
  let dir: string
  let host: HostInfo
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-install-test-'))
    host = { platform: 'darwin', arch: 'arm64', homeDir: path.join(dir, 'home'), tempDir: dir }
    fs.mkdirSync(host.homeDir)
  })
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

  const archiveIn = (script?: string) => {
    const file = path.join(dir, 'kirocli.tar.gz')
    fs.writeFileSync(file, makePackage(dir, script))
    const work = path.join(dir, 'work')
    fs.mkdirSync(work)
    return { file, work }
  }

  it("checks Kiro's signature on macOS, then runs the package's installer", async () => {
    const { file, work } = archiveIn()
    const run = runner()
    await installArchive(file, work, host, run)
    expect(fs.existsSync(path.join(host.homeDir, '.local', 'bin', 'kiro-cli'))).toBe(true)
    expect(fs.readFileSync(path.join(host.homeDir, 'env.txt'), 'utf-8')).toBe('skip=1\n')
    const codesign = run.calls.find((c) => c[0] === 'codesign')
    expect(codesign).toContain('-R=anchor apple generic and certificate leaf[subject.OU] = "94KV3E626L"')
    expect(run.calls.findIndex((c) => c[0] === 'codesign')).toBeLessThan(run.calls.findIndex((c) => c[0] === '/bin/sh'))
  })

  it('does not run the installer when the signature check fails', async () => {
    const { file, work } = archiveIn()
    await expect(installArchive(file, work, host, runner(1))).rejects.toThrow("isn't signed by Kiro")
    expect(fs.existsSync(path.join(host.homeDir, '.local'))).toBe(false)
  })

  it('skips the Apple signature check on Linux', async () => {
    const { file, work } = archiveIn()
    const run = runner(1)
    await installArchive(file, work, { ...host, platform: 'linux' }, run)
    expect(run.calls.some((c) => c[0] === 'codesign')).toBe(false)
  })

  it("reports the installer's error output", async () => {
    const { file, work } = archiveIn('#!/bin/sh\necho "[ERROR] glibc too old" >&2\nexit 1\n')
    await expect(installArchive(file, work, host, runner())).rejects.toThrow('Installing Kiro CLI failed.\n[ERROR] glibc too old')
  })

  it('refuses an archive without the expected files', async () => {
    fs.mkdirSync(path.join(dir, 'other'))
    fs.writeFileSync(path.join(dir, 'other', 'x'), 'x')
    const file = path.join(dir, 'other.tar.gz')
    execFileSync('tar', ['-czf', file, '-C', dir, 'other'])
    fs.mkdirSync(path.join(dir, 'work'))
    await expect(installArchive(file, path.join(dir, 'work'), host, runner())).rejects.toThrow("doesn't have the expected files")
  })

  it('reports an archive that cannot be unpacked', async () => {
    const file = path.join(dir, 'broken.tar.gz')
    fs.writeFileSync(file, 'not a tarball')
    fs.mkdirSync(path.join(dir, 'work'))
    await expect(installArchive(file, path.join(dir, 'work'), host, runner())).rejects.toThrow('could not be unpacked')
  })
})

describe('installMsi', () => {
  const answering = (code: number | null): Runner & { args?: string[] } => {
    const run = (async (_command: string, args: string[]) => {
      run.args = args
      return { code, output: '' }
    }) as Runner & { args?: string[] }
    return run
  }

  it('runs msiexec with a visible progress bar and no restart', async () => {
    const run = answering(0)
    await installMsi('C:\\Temp\\kiro.msi', run)
    expect(run.args).toEqual(['/i', 'C:\\Temp\\kiro.msi', '/passive', '/norestart'])
    await expect(installMsi('k.msi', answering(3010))).resolves.toBeUndefined()
  })

  it('reports a cancelled or failed install', async () => {
    await expect(installMsi('k.msi', answering(1602))).rejects.toThrow('was cancelled')
    await expect(installMsi('k.msi', answering(1603))).rejects.toThrow('Windows Installer error 1603')
  })
})

describe.skipIf(process.platform === 'win32')('installKiroCli', () => {
  let dir: string
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-e2e-test-')) })
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

  it('downloads, verifies and installs the latest release', async () => {
    const pkgBytes = makePackage(dir)
    const host: HostInfo = { platform: 'darwin', arch: 'arm64', homeDir: path.join(dir, 'home'), tempDir: path.join(dir, 'tmp') }
    fs.mkdirSync(host.homeDir)
    fs.mkdirSync(host.tempDir)
    const release = {
      version: '3.5.0',
      packages: [{ download: '3.5.0/kirocli-universal-darwin.tar.gz', sha256: sha256(pkgBytes), size: pkgBytes.length }],
    }
    const progress: string[] = []

    const result = await installKiroCli({
      host,
      run: runner(),
      fetch: fakeFetch({
        [MANIFEST_URL]: { body: JSON.stringify(release) },
        'https://prod.download.cli.kiro.dev/stable/3.5.0/kirocli-universal-darwin.tar.gz': { body: pkgBytes },
      }),
      onProgress: (p) => progress.push(p.step),
    })

    expect(result).toEqual({ version: '3.5.0' })
    expect(fs.existsSync(path.join(host.homeDir, '.local', 'bin', 'kiro-cli'))).toBe(true)
    expect(progress[0]).toBe('manifest')
    expect(progress).toContain('download')
    expect(progress.at(-1)).toBe('install')
    expect(fs.readdirSync(host.tempDir)).toEqual([]) // download and unpacked files removed
  })

  it('stops before downloading when the release information is unavailable', async () => {
    const host: HostInfo = { platform: 'darwin', arch: 'arm64', homeDir: dir, tempDir: dir }
    await expect(installKiroCli({ host, fetch: fakeFetch({ [MANIFEST_URL]: { status: 500, body: '' } }) })).rejects.toThrow('HTTP 500')
    await expect(installKiroCli({ host, fetch: fakeFetch({ [MANIFEST_URL]: new TypeError('fetch failed') }) })).rejects.toThrow(
      'Check your internet connection',
    )
    expect(fs.readdirSync(dir)).toEqual([])
  })
})

describe('describeProgress', () => {
  it('writes a status line for each step', () => {
    expect(describeProgress({ step: 'manifest' })).toBe('Finding the latest Kiro CLI...')
    expect(describeProgress({ step: 'download', version: '3.5.0', received: 133_000_000, total: 266_486_360 })).toBe(
      'Downloading Kiro CLI 3.5.0: 133 of 266 MB (49%)',
    )
    expect(describeProgress({ step: 'install', platform: 'darwin' })).toBe('Installing Kiro CLI...')
    expect(describeProgress({ step: 'install', platform: 'win32' })).toContain('Windows may ask you to approve')
  })
})
