// Running `glab`, `git` and `claude` from the worker. Always argv arrays through execFile/spawn,
// never a shell, so nothing an MR, a repo name or a chat message contains is ever interpreted.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { access, constants, stat } from 'node:fs/promises'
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
  options: { cwd?: string }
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
    env: childEnv(),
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
  if (script) throw scriptOnly(name, script)
  throw new CommandError(t('w.binNotFound', { name, dirs: extraPathDirs(platform).join(', ') }), { code: 'unavailable' })
}
