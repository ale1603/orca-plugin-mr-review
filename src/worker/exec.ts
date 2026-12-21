// Running `glab`, `git` and `claude` from the worker. Always argv arrays through execFile/spawn,
// never a shell, so nothing an MR, a repo name or a chat message contains is ever interpreted.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { access, constants, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { t } from '../shared/i18n.ts'

export interface RunOptions {
  cwd?: string
  /** Written to the child's stdin, then closed. */
  input?: string
  signal?: AbortSignal
  timeoutMs?: number
}

export interface RunResult {
  stdout: string
  stderr: string
}

/** How the worker runs a program to completion; tests pass a fake. */
export type Runner = (file: string, args: readonly string[], options?: RunOptions) => Promise<RunResult>

/** The streaming side of a child process, all the chat runner needs; tests pass a fake. */
export interface StreamingChild {
  stdout: { on(event: 'data', listener: (chunk: { toString(): string }) => void): unknown } | null
  stderr: { on(event: 'data', listener: (chunk: { toString(): string }) => void): unknown } | null
  stdin: { write(chunk: string): unknown; end(chunk?: string): void; on?(event: 'error', listener: (e: Error) => void): unknown } | null
  kill(signal?: string): boolean
  on(event: 'close', listener: (code: number | null, signal: string | null) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}

export type Spawner = (
  file: string,
  args: readonly string[],
  /** `env` is added to the child's usual environment. */
  options: { cwd?: string; env?: Record<string, string> }
) => StreamingChild

/** A failed command, carrying a host error code so frames get a useful `code`. */
export class CommandError extends Error {
  code: string
  exitCode: number | string | null
  stderr: string
  /** What the program printed before it failed (`glab auth status` lists hosts there while exiting 1). */
  stdout: string

  constructor(message: string, options: { code?: string; exitCode?: number | string | null; stderr?: string; stdout?: string } = {}) {
    super(message)
    this.name = 'CommandError'
    this.code = options.code ?? 'action_failed'
    this.exitCode = options.exitCode ?? null
    this.stderr = options.stderr ?? ''
    this.stdout = options.stdout ?? ''
  }
}

/** Where `glab`, `git` and `claude` usually live when Orca starts from the Dock (or the Start menu)
 *  with a bare PATH. They go after the user's own PATH, never before it. */
export function extraPathDirs(platform: string = process.platform, env: Record<string, string | undefined> = process.env): string[] {
  const home = homedir()
  if (platform === 'win32') {
    const dirs = [path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local')]
    if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'))
    if (env.ProgramFiles) dirs.push(path.join(env.ProgramFiles, 'Git', 'cmd'), path.join(env.ProgramFiles, 'glab'))
    return dirs
  }
  return [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'local'),
    path.join(home, 'bin'),
    '/usr/bin',
    '/bin'
  ]
}

export function childEnv(
  platform: string = process.platform,
  source: Record<string, string | undefined> = process.env
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...source }
  // Windows names it `Path` and ignores case: keep one key, or the child may see another one.
  const pathKeys = Object.keys(env).filter((k) => (platform === 'win32' ? k.toUpperCase() === 'PATH' : k === 'PATH'))
  const merged = pathKeys
    .map((k) => env[k] ?? '')
    .join(path.delimiter)
    .split(path.delimiter)
    .filter(Boolean)
  for (const k of pathKeys) delete env[k]
  for (const dir of extraPathDirs(platform, source)) {
    if (!merged.includes(dir)) merged.push(dir)
  }
  return {
    ...env,
    PATH: merged.join(path.delimiter),
    GLAB_NO_PROMPT: '1',
    GLAB_CHECK_UPDATE: 'false',
    NO_COLOR: '1',
    CLICOLOR: '0',
    PAGER: 'cat'
  }
}

export const runFile: Runner = (file, args, options = {}) =>
  new Promise((resolve, reject) => {
    let child: ChildProcess
    try {
      child = execFile(
        file,
        args,
        {
          cwd: options.cwd,
          env: childEnv(),
          maxBuffer: 256 * 1024 * 1024,
          timeout: options.timeoutMs ?? 90_000,
          signal: options.signal,
          windowsHide: true,
          encoding: 'utf8'
        },
        (error, stdout, stderr) => {
          if (error) {
            const name = path.basename(file)
            const detail = (stderr || error.message || '').toString().trim()
            const code =
              error.name === 'AbortError' ? 'cancelled' : error.killed ? 'timeout' : 'action_failed'
            reject(
              new CommandError(`${name} ${args[0] ?? ''} failed: ${detail.slice(0, 2000)}`, {
                code,
                exitCode: error.code ?? null,
                stderr: String(stderr ?? ''),
                stdout: String(stdout ?? '')
              })
            )
            return
          }
          resolve({ stdout: String(stdout), stderr: String(stderr) })
        }
      )
    } catch (error) {
      reject(new CommandError(`could not start ${file}: ${(error as Error).message}`))
      return
    }
    child.stdin?.on('error', () => {
      // The child may exit before reading stdin; its exit status tells the story.
    })
    if (options.input !== undefined) {
      child.stdin?.end(options.input)
    } else {
      child.stdin?.end()
    }
  })

export const spawnFile: Spawner = (file, args, options) =>
  spawn(file, args, {
    cwd: options.cwd,
    env: { ...childEnv(), ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false
  }) as unknown as StreamingChild

/** Where `resolveBinary` looks; tests pass their own so the Windows rules run on any OS. */
export interface ResolveEnv {
  platform?: string
  /** The folders to search, in order. */
  dirs?: string[]
  /** Whether `file` is a runnable file. */
  isFile?: (file: string) => Promise<boolean>
  /** Windows: where the real `<name>.exe` is when PATH only holds a `.cmd` shim of it. */
  search?: (name: string) => Promise<string | null>
}

async function isExecutable(file: string, platform: string): Promise<boolean> {
  try {
    // Windows reports every existing path as executable, a folder too: look at what it is.
    if (!(await stat(file)).isFile()) return false
    if (platform !== 'win32') await access(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

const resolved = new Map<string, string>()

// `.exe` and `.com` are what `execFile` can start on Windows; `.cmd` and `.bat` need a shell,
// which the plugin never uses.
const WIN_RUNNABLE = ['.exe', '.com']
const WIN_SCRIPTS = ['.cmd', '.bat']

function hasExtension(file: string, extensions: string[]): boolean {
  const lower = file.toLowerCase()
  return extensions.some((e) => lower.endsWith(e))
}

function scriptOnly(name: string, file: string): CommandError {
  return new CommandError(t('w.binScriptOnly', { name, file }), { code: 'unavailable' })
}

/** Finds `name` on PATH or in the usual install folders; `override` (a setting) wins. On Windows
 *  `glab` is `glab.exe`, so `.exe` and `.com` are tried in each folder. */
export async function resolveBinary(name: string, override?: string | null, env: ResolveEnv = {}): Promise<string> {
  const platform = env.platform ?? process.platform
  const win = platform === 'win32'
  const isFile = env.isFile ?? ((file: string) => isExecutable(file, platform))
  const names = win && !hasExtension(name, WIN_RUNNABLE) ? WIN_RUNNABLE.map((e) => `${name}${e}`) : [name]
  const custom = (override ?? '').trim()
  if (custom) {
    const options = win && !hasExtension(custom, [...WIN_RUNNABLE, ...WIN_SCRIPTS]) ? WIN_RUNNABLE.map((e) => `${custom}${e}`) : [custom]
    if (win && hasExtension(custom, WIN_SCRIPTS) && (await isFile(custom))) throw scriptOnly(name, custom)
    for (const option of options) if (await isFile(option)) return option
    throw new CommandError(t('w.binNotAt', { name, file: custom }), { code: 'unavailable' })
  }
  const cached = env.dirs ? undefined : resolved.get(name)
  if (cached) return cached
  const dirs = env.dirs ?? childEnv(platform).PATH?.split(path.delimiter) ?? []
  let script: string | null = null
  for (const dir of dirs) {
    for (const candidate of names) {
      const file = path.join(dir, candidate)
      if (await isFile(file)) {
        if (!env.dirs) resolved.set(name, file)
        return file
      }
    }
    if (win && !script) {
      for (const e of WIN_SCRIPTS) if (await isFile(path.join(dir, `${name}${e}`))) script = path.join(dir, `${name}${e}`)
    }
  }
  if (script) {
    const real = await env.search?.(name)
    if (real) {
      if (!env.dirs) resolved.set(name, real)
      return real
    }
    throw scriptOnly(name, script)
  }
  throw new CommandError(t('w.binNotFound', { name, dirs: extraPathDirs(platform).join(', ') }), { code: 'unavailable' })
}

// ---------------------------------------------------------------------------------------------
// JS tool managers (Volta, npm, pnpm) put a `.cmd` shim on PATH and keep the real program deep
// inside the package. Asked only after PATH had a shim and no `.exe`.

export interface VendorSearch {
  platform?: string
  env?: Record<string, string | undefined>
  /** Folder entries, as `readdir(dir, { withFileTypes: true })` gives them (tests pass their own). */
  list?: (dir: string) => Promise<{ name: string; isDirectory(): boolean; isSymbolicLink(): boolean }[]>
  maxDepth?: number
  maxDirs?: number
}

// Volta's codex.exe sits 11 folders below its packages folder.
const VENDOR_DEPTH = 12
const VENDOR_DIRS = 3000

function vendorRoots(env: Record<string, string | undefined>): string[] {
  const local = env.LOCALAPPDATA
  const volta = env.VOLTA_HOME || (local ? path.join(local, 'Volta') : '')
  return [
    volta && path.join(volta, 'tools', 'image', 'packages'),
    env.APPDATA && path.join(env.APPDATA, 'npm', 'node_modules'),
    local && path.join(local, 'pnpm')
  ].filter(Boolean) as string[]
}

const NOT_X64 = /baseline|(^|[^a-z0-9])(arm|arm64|aarch64)(?![a-z0-9])/

/** 0 best; null: a build for another CPU or without AVX2 (judged on the part below the root). */
function vendorRank(relative: string): number | null {
  const p = relative.toLowerCase()
  if (NOT_X64.test(p)) return null
  if (/win32-x64|windows-x64/.test(p)) return 0
  return /x64|x86_64/.test(p) ? 1 : 2
}

/** Breadth-first search for `<name>.exe` under the tool managers' install folders: bounded in depth
 *  and in folders read, links never followed, `.bin` and pnpm's `store` skipped. The best-ranked match wins, the first
 *  found among equals. Windows only; no shell, nothing is run. */
export async function findVendoredExe(name: string, o: VendorSearch = {}): Promise<string | null> {
  if ((o.platform ?? process.platform) !== 'win32') return null
  const list = o.list ?? ((dir: string) => readdir(dir, { withFileTypes: true }))
  const wanted = `${name}.exe`.toLowerCase()
  const maxDepth = o.maxDepth ?? VENDOR_DEPTH
  let left = o.maxDirs ?? VENDOR_DIRS
  let best: { file: string; rank: number } | null = null
  for (const root of vendorRoots(o.env ?? process.env)) {
    let level = [root]
    for (let depth = 0; level.length > 0 && depth <= maxDepth; depth++) {
      const next: string[] = []
      for (const dir of level) {
        if (left-- <= 0) return best?.file ?? null
        let entries
        try {
          entries = await list(dir)
        } catch {
          continue // not there, or not readable
        }
        for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
          if (entry.isSymbolicLink()) continue
          const file = path.join(dir, entry.name)
          if (entry.isDirectory()) {
            // pnpm's content store holds every file of every package, tens of thousands of folders.
            if (entry.name !== '.bin' && !(dir === root && entry.name === 'store')) next.push(file)
          } else if (entry.name.toLowerCase() === wanted) {
            const rank = vendorRank(path.relative(root, file))
            if (rank === 0) return file
            if (rank !== null && (!best || rank < best.rank)) best = { file, rank }
          }
        }
      }
      level = next
    }
  }
  return best?.file ?? null
}

/** Wraps a search so that one which found nothing is not repeated for `ttlMs`: a miss reads thousands
 *  of folders (seconds), and the chat asks for the binary on every message. */
export function rememberMisses(
  search: (name: string) => Promise<string | null>,
  ttlMs = 5 * 60_000,
  now: () => number = Date.now
): (name: string) => Promise<string | null> {
  const missed = new Map<string, number>()
  return async (name) => {
    const at = missed.get(name)
    if (at !== undefined && now() - at < ttlMs) return null
    const found = await search(name)
    if (found) missed.delete(name)
    else missed.set(name, now())
    return found
  }
}
