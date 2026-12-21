// The small `.mr-review.json` file the custom editor opens: it names the MR, nothing else. It
// lives in `.orca-mr-review/` of the workspace, which is added to `.git/info/exclude`.
import { appendFile, lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { batchFileName, POINTER_DIR, pointerFileName, repoSlug, type BatchPointerFile, type BatchMr, type PointerFile, type RepoRef } from '../shared/keys.ts'
import { t } from '../shared/i18n.ts'
import { CommandError, type Runner } from './exec.ts'

export const EXCLUDE_LINE = `${POINTER_DIR}/`

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8')
  } catch {
    return null
  }
}

async function isLink(file: string): Promise<boolean> {
  try {
    return (await lstat(file)).isSymbolicLink()
  } catch {
    return false
  }
}

/** Creates the pointer folder, refusing a link: a repo can contain `.orca-mr-review` as a symlink,
 *  and writing through it would put files wherever it points. */
async function ensureDir(dir: string): Promise<void> {
  if (await isLink(dir)) throw new CommandError(t('w.pointerLink', { path: dir }), { code: 'not_permitted' })
  await mkdir(dir, { recursive: true })
}

async function writeUnlinked(file: string, content: string): Promise<void> {
  if (await isLink(file)) throw new CommandError(t('w.pointerLink', { path: file }), { code: 'not_permitted' })
  await writeFile(file, content, 'utf8')
}

/** Adds `.orca-mr-review/` to the repo's `info/exclude` (the common dir for worktrees). Answers
 *  false when the folder is not a Git checkout. */
export async function ensureExcluded(run: Runner, git: string, cwd: string): Promise<boolean> {
  let target: string
  try {
    const { stdout } = await run(git, ['rev-parse', '--git-path', 'info/exclude'], { cwd, timeoutMs: 10_000 })
    target = stdout.trim()
  } catch {
    return false
  }
  if (!target) return false
  if (!path.isAbsolute(target)) target = path.resolve(cwd, target)
  const current = (await readText(target)) ?? ''
  const present = current
    .split('\n')
    .map((l) => l.trim())
    .some((l) => l === EXCLUDE_LINE || l === `/${EXCLUDE_LINE}` || l === POINTER_DIR || l === `/${POINTER_DIR}`)
  if (present) return true
  await mkdir(path.dirname(target), { recursive: true })
  const prefix = current.length > 0 && !current.endsWith('\n') ? '\n' : ''
  await appendFile(target, `${prefix}# Orca MR Review pointer files\n${EXCLUDE_LINE}\n`, 'utf8')
  return true
}

export function pointerContent(ref: RepoRef, number: number, extra: { title?: string; url?: string }): string {
  const pointer: PointerFile = {
    kind: 'orca-mr-review',
    version: 1,
    repo: repoSlug(ref),
    number,
    ...(extra.title ? { title: extra.title } : {}),
    ...(extra.url ? { url: extra.url } : {})
  }
  return `${JSON.stringify(pointer, null, 2)}\n`
}

/** Writes (or keeps, when unchanged) the pointer file; answers its absolute and relative path. */
export async function writePointer(options: {
  run: Runner
  git: string | null
  workspacePath: string
  ref: RepoRef
  number: number
  title?: string
  url?: string
}): Promise<{ absPath: string; relPath: string }> {
  const dir = path.join(options.workspacePath, POINTER_DIR)
  const name = pointerFileName(options.ref, options.number)
  const absPath = path.join(dir, name)
  const content = pointerContent(options.ref, options.number, options)
  await ensureDir(dir)
  const existing = await readText(absPath)
  // An unchanged file is left alone so an open editor tab is not told it changed.
  const same = existing !== null && existing.replace(/"title":.*\n/, '') === content.replace(/"title":.*\n/, '')
  if (!same) await writeUnlinked(absPath, content)
  if (options.git) await ensureExcluded(options.run, options.git, options.workspacePath).catch(() => false)
  return { absPath, relPath: `${POINTER_DIR}/${name}` }
}

export function batchPointerContent(id: string, mrs: BatchMr[], title?: string): string {
  const pointer: BatchPointerFile = { version: 1, kind: 'batch', id, ...(title ? { title } : {}), mrs }
  return `${JSON.stringify(pointer, null, 2)}\n`
}

/** Writes a group's pointer file (`.orca-mr-review/batch-<id>.mr-review.json`), the Batch Hub. */
export async function writeBatchPointer(options: {
  run: Runner
  git: string | null
  workspacePath: string
  id: string
  mrs: BatchMr[]
  title?: string
}): Promise<{ absPath: string; relPath: string }> {
  const dir = path.join(options.workspacePath, POINTER_DIR)
  const name = batchFileName(options.id)
  const absPath = path.join(dir, name)
  const content = batchPointerContent(options.id, options.mrs, options.title)
  await ensureDir(dir)
  if ((await readText(absPath)) !== content) await writeUnlinked(absPath, content)
  if (options.git) await ensureExcluded(options.run, options.git, options.workspacePath).catch(() => false)
  return { absPath, relPath: `${POINTER_DIR}/${name}` }
}
