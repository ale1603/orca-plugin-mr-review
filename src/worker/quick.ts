// Quick actions: open an MR from the clipboard, open the current branch's MR, and the status bar
// item that shows that MR. The pure parts (which workspace gets the tab, what the item says) are
// exported for tests; the rest runs `glab` and the clipboard tools through the worker's Runner.
import type { ChecksSummary } from '../protocol.ts'
import { t } from '../shared/i18n.ts'
import { repoSlug, type RepoRef } from '../shared/keys.ts'
import { CommandError, type Runner } from './exec.ts'
import type { GitLab } from './gitlab.ts'
import { isLocal, normalizeBranch, type WorkspaceRow } from './repos.ts'

/** How long a branch's MR lookup is reused before `glab` is asked again. */
export const BRANCH_MR_TTL_MS = 30_000
/** The id of the status bar item in `contributes.statusBarItems`. */
export const STATUS_ITEM_ID = 'current-mr'

// ------------------------------------------------------------------ clipboard

/** The clipboard tools to try, in order, for a platform: always argv, never a shell. */
export function clipboardCommands(platform: string, env: Record<string, string | undefined> = {}): [string, string[]][] {
  if (platform === 'darwin') return [['pbpaste', []]]
  if (platform === 'win32') return [['powershell', ['-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard']]]
  const wayland: [string, string[]] = ['wl-paste', ['--no-newline']]
  const x11: [string, string[]][] = [
    ['xclip', ['-o', '-selection', 'clipboard']],
    ['xsel', ['-ob']]
  ]
  return env.WAYLAND_DISPLAY ? [wayland, ...x11] : [...x11, wayland]
}

/** The system clipboard as text. Tries each tool for the platform; fails when none works. */
export async function readClipboard(
  run: Runner,
  platform: string,
  env: Record<string, string | undefined> = {}
): Promise<string> {
  const tried: string[] = []
  for (const [file, args] of clipboardCommands(platform, env)) {
    try {
      const { stdout } = await run(file, args, { timeoutMs: 5_000 })
      return stdout
    } catch {
      tried.push(file)
    }
  }
  throw new CommandError(
    platform === 'linux'
      ? t('w.clipboardLinux')
      : t('w.clipboardTried', { tools: tried.join(', ') }),
    { code: 'unavailable' }
  )
}

// ------------------------------------------------------------------ which workspace gets the tab

export type PickReason = 'repo' | 'focused' | 'first'

/**
 * The local workspace whose folder holds the MR's pointer file (and so the tab):
 * - `repo` first: a workspace of the MR's repo (the focused one if it is), then the focused
 *   workspace, then the first local one. Used when an MR comes from outside, such as a link.
 * - `focused` first: the focused workspace, then one of the repo, then the first local one.
 * Only local workspaces count, since the worker writes the file on this machine.
 */
export function pickWorkspace(options: {
  rows: WorkspaceRow[]
  /** Ids of the rows whose Git remote is the MR's repo. */
  repoIds: ReadonlySet<string>
  focusedId: string | null
  prefer: 'repo' | 'focused'
}): { row: WorkspaceRow; reason: PickReason } | null {
  const local = options.rows.filter(isLocal)
  const focused = local.find((r) => r.id === options.focusedId) ?? null
  const ofRepo = local.filter((r) => options.repoIds.has(r.id))
  const repoPick = (focused && options.repoIds.has(focused.id) ? focused : ofRepo[0]) ?? null
  const order: [WorkspaceRow | null, PickReason][] =
    options.prefer === 'repo'
      ? [[repoPick, 'repo'], [focused, 'focused'], [local[0] ?? null, 'first']]
      : [[focused, focused && options.repoIds.has(focused.id) ? 'repo' : 'focused'], [repoPick, 'repo'], [local[0] ?? null, 'first']]
  for (const [row, reason] of order) if (row) return { row, reason }
  return null
}

// ------------------------------------------------------------------ the current branch's MR

export interface BranchMr {
  repo: string
  branch: string
  number: number
  url: string
  title: string
  state: 'OPEN' | 'CLOSED' | 'MERGED'
  isDraft: boolean
  checks: ChecksSummary
}

/** A branch name safe to hand `glab` as a positional argument (never read as a flag). */
export function usableBranch(branch: string | null | undefined): string | null {
  const name = normalizeBranch(branch)?.trim() ?? ''
  if (!name || name === 'HEAD' || name.length > 250) return null
  if (name.startsWith('-') || /[\s~^:?*[\\\u0000-\u001f\u007f]/.test(name) || name.includes('..')) return null
  return name
}

/** Looks up the MR whose head is a branch, reusing answers (and failures) for {@link BRANCH_MR_TTL_MS}. */
export class BranchMrs {
  private cache = new Map<string, { at: number; mr: BranchMr | null }>()
  private failed = new Map<string, { at: number; error: unknown }>()
  private pending = new Map<string, Promise<BranchMr | null>>()
  private readonly deps: { gitlab: Pick<GitLab, 'branchMr'>; now?: () => number }

  constructor(deps: { gitlab: Pick<GitLab, 'branchMr'>; now?: () => number }) {
    this.deps = deps
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  /** The cached answer for a workspace and branch, if still fresh. */
  peek(workspaceId: string, branch: string): BranchMr | null | undefined {
    const hit = this.cache.get(`${workspaceId}\u0000${branch}`)
    return hit && this.now() - hit.at < BRANCH_MR_TTL_MS ? hit.mr : undefined
  }

  /** The branch's open MR, null when it has none. `force` skips the cache. Failures reject, and the
   *  same failure is answered again for the TTL without asking GitLab: workspace events (a terminal
   *  opening, focus moving) must not hammer a host that is rate-limiting or unreachable. */
  async lookup(workspaceId: string, ref: RepoRef, branch: string, force = false): Promise<BranchMr | null> {
    const key = `${workspaceId}\u0000${branch}`
    if (!force) {
      const hit = this.peek(workspaceId, branch)
      if (hit !== undefined) return hit
      const bad = this.failed.get(key)
      if (bad && this.now() - bad.at < BRANCH_MR_TTL_MS) throw bad.error
      const inflight = this.pending.get(key)
      if (inflight) return inflight
    }
    const job = this.fetch(ref, branch).then(
      (mr) => {
        this.failed.delete(key)
        this.cache.set(key, { at: this.now(), mr })
        return mr
      },
      (error) => {
        this.failed.set(key, { at: this.now(), error })
        throw error
      }
    )
    this.pending.set(key, job)
    try {
      return await job
    } finally {
      if (this.pending.get(key) === job) this.pending.delete(key)
    }
  }

  /** Forgets a cached answer, so the next lookup asks `glab` again. */
  forget(workspaceId: string, branch: string): void {
    this.cache.delete(`${workspaceId}\u0000${branch}`)
    this.failed.delete(`${workspaceId}\u0000${branch}`)
  }

  private async fetch(ref: RepoRef, branch: string): Promise<BranchMr | null> {
    const mr = await this.deps.gitlab.branchMr(ref, branch)
    if (!mr) return null
    return { repo: repoSlug(ref), branch, number: mr.number, url: mr.url, title: mr.title, state: mr.state, isDraft: mr.isDraft, checks: mr.checks }
  }
}

// ------------------------------------------------------------------ the status bar item

export type StatusTone = 'neutral' | 'success' | 'warning' | 'danger'

/** Red when a check fails, yellow while checks run or the MR is a draft, green when all pass. */
export function statusTone(mr: Pick<BranchMr, 'isDraft' | 'checks'>): StatusTone {
  if (mr.checks.state === 'failure') return 'danger'
  if (mr.isDraft || mr.checks.state === 'pending') return 'warning'
  if (mr.checks.state === 'success') return 'success'
  return 'neutral'
}

export function checksLine(checks: ChecksSummary): string {
  if (checks.total === 0) return t('w.checksNone')
  if (checks.state === 'success') return t('w.checksGreen', { passed: checks.passed, total: checks.total })
  const parts: string[] = []
  if (checks.failed) parts.push(t('w.checksFailing', { n: checks.failed }))
  if (checks.pending) parts.push(t('w.checksPending', { n: checks.pending }))
  if (checks.passed) parts.push(t('w.checksPassed', { n: checks.passed }))
  // A canceled or skipped pipeline has no count to show.
  if (parts.length === 0) return t('w.checksNone')
  return t('w.checksSummary', { parts: parts.join(', '), total: checks.total })
}

/** What `statusBar.update` gets for a branch's MR, or the hide call when it has no open MR. */
export function statusUpdate(mr: BranchMr | null): {
  id: string
  text?: string
  tone?: StatusTone
  tooltip?: string
  visible: boolean
} {
  if (!mr || mr.state !== 'OPEN') return { id: STATUS_ITEM_ID, visible: false }
  const title = mr.title.length > 120 ? `${mr.title.slice(0, 119)}…` : mr.title
  const lines = [
    `${mr.repo}!${mr.number}: ${title}`,
    `${mr.isDraft ? 'Draft · ' : ''}${checksLine(mr.checks)}`,
    t('w.statusClick')
  ]
  return { id: STATUS_ITEM_ID, text: `MR !${mr.number}`, tone: statusTone(mr), tooltip: lines.join('\n'), visible: true }
}
