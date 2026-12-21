// GitLab through the authenticated `glab` CLI: every call is `glab api --hostname <host> ...`.
// Request bodies go to `--input -` on stdin and query strings are encoded here, so no text is ever
// parsed as a flag. `number` everywhere is the MR's `iid`; the project id in a URL is the
// URL-encoded namespace path.
import { createHash } from 'node:crypto'
import type {
  CheckItem,
  CheckStatus,
  ChecksSummary,
  DiffFileWire,
  DiffSide,
  InlineCommentInput,
  IssueComment,
  ListState,
  MergeSettings,
  MrCommit,
  MrDetail,
  MrState,
  MrSummary,
  ReviewEvent,
  ReviewItem,
  ReviewThread,
  Reviewer,
  ReviewerState,
  ThreadComment
} from '../protocol.ts'
import { findLine, isOutdated, parseDiff, parsePatch, type DiffFile, type DiffHunk, type DiffLine, type Side } from '../shared/diff.ts'
import { t, type MessageKey } from '../shared/i18n.ts'
import type { RepoRef } from '../shared/keys.ts'
import { CommandError, type RunOptions, type Runner } from './exec.ts'

const PAGE_SIZE = 100
// shortcut: 3,000 items per list at most, a guard against a host that ignores `page`; raise it if
// an MR with more commits or files than that turns up.
const MAX_PAGES = 30
const SHA_RE = /^[0-9a-f]{7,64}$/i

type Author = { username?: string; bot?: boolean } | null | undefined

function username(author: Author): string {
  return author?.username ?? 'ghost'
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function mrState(value: unknown): MrState {
  const s = String(value ?? '').toLowerCase()
  return s === 'merged' ? 'MERGED' : s === 'closed' || s === 'locked' ? 'CLOSED' : 'OPEN'
}

// ---------------------------------------------------------------- pure mappings

const PIPELINE_PENDING = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled'])

/** A pipeline's status as the row summary: one item (total 1) when the MR has a pipeline, none
 *  otherwise. Canceled, skipped and manual pipelines count as skipped and leave the state `none`,
 *  so they never read as green. Per-job items come from the pipeline's jobs (the checks task). */
export function pipelineChecks(status: unknown): ChecksSummary {
  const s = typeof status === 'string' ? status : ''
  const out: ChecksSummary = { state: 'none', total: s ? 1 : 0, passed: 0, failed: 0, pending: 0, skipped: 0 }
  if (s === 'success') {
    out.state = 'success'
    out.passed = 1
  } else if (s === 'failed') {
    out.state = 'failure'
    out.failed = 1
  } else if (PIPELINE_PENDING.has(s)) {
    out.state = 'pending'
    out.pending = 1
  } else if (s) {
    out.skipped = 1
  }
  return out
}

/** MERGEABLE, CONFLICTING or UNKNOWN. */
export function mergeable(raw: { has_conflicts?: unknown; detailed_merge_status?: unknown }): string {
  if (raw.has_conflicts === true || raw.detailed_merge_status === 'conflict') return 'CONFLICTING'
  return raw.detailed_merge_status === 'mergeable' ? 'MERGEABLE' : 'UNKNOWN'
}

type RawMr = Record<string, unknown>

// shortcut: the REST list and detail carry no line counts or approval state, so `additions`,
// `deletions` and `reviewDecision` stay empty in rows until the per-project GraphQL rows (Batch
// Hub task) fill them; `getMr` fills `reviewDecision` from its own GraphQL call.
export function toSummary(raw: RawMr): MrSummary {
  const author = raw.author as Author
  const who = username(author)
  return {
    number: num(raw.iid),
    title: str(raw.title),
    author: who,
    authorIsBot: Boolean(author?.bot) || /(^|[-_])bot([-_]|$)/i.test(who),
    headRefName: str(raw.source_branch),
    baseRefName: str(raw.target_branch),
    isDraft: Boolean(raw.draft),
    state: mrState(raw.state),
    reviewDecision: '',
    checks: pipelineChecks((raw.head_pipeline as { status?: unknown } | null | undefined)?.status),
    additions: 0,
    deletions: 0,
    updatedAt: str(raw.updated_at),
    url: str(raw.web_url)
  }
}

/** Requested reviewers as plain users, still pending: the fallback when GraphQL does not answer. */
export function toReviewers(raw: unknown): Reviewer[] {
  return ((Array.isArray(raw) ? raw : []) as Author[])
    .map((r) => ({ login: str(r?.username), state: 'PENDING' as const }))
    .filter((r) => r.login)
}

/** GitLab lists commits newest first; the MR view reads oldest first. Never the email. */
export function toCommits(raw: unknown): MrCommit[] {
  return ((Array.isArray(raw) ? raw : []) as Record<string, unknown>[])
    .map((c) => {
      const title = str(c.title)
      const message = str(c.message)
      return {
        oid: str(c.id),
        headline: title,
        body: (message.startsWith(title) ? message.slice(title.length) : message).trim(),
        author: str(c.author_name) || 'unknown',
        date: str(c.committed_date) || str(c.authored_date)
      }
    })
    .reverse()
}

// ---------------------------------------------------------------- jobs, merge settings, merge errors

const JOB_PENDING = new Set(['running', 'pending', 'created', 'preparing', 'waiting_for_resource', 'scheduled'])

/** A job as a check: failed is a failure unless the job may fail; manual jobs wait for a click
 *  and canceled or skipped ones did not run. */
export function jobStatus(job: { status?: unknown; allow_failure?: unknown }): CheckStatus {
  const status = str(job.status)
  if (status === 'success') return 'success'
  if (status === 'failed') return job.allow_failure === true ? 'neutral' : 'failure'
  if (JOB_PENDING.has(status)) return 'pending'
  return status === 'canceled' || status === 'skipped' ? 'skipped' : 'neutral'
}

/** The checks of a pipeline's jobs: each job is an item (its stage is the `workflow`), and the
 *  summary counts neutral ones as skipped. */
export function jobChecks(jobs: unknown): ChecksSummary {
  const items: CheckItem[] = ((Array.isArray(jobs) ? jobs : []) as Record<string, unknown>[]).map((job) => ({
    name: str(job.name),
    ...(str(job.stage) ? { workflow: str(job.stage) } : {}),
    status: jobStatus(job),
    ...(str(job.web_url) ? { url: str(job.web_url) } : {})
  }))
  const count = (status: CheckStatus) => items.filter((i) => i.status === status).length
  const [passed, failed, pending] = [count('success'), count('failure'), count('pending')]
  return {
    state: failed ? 'failure' : pending ? 'pending' : passed ? 'success' : 'none',
    total: items.length,
    passed,
    failed,
    pending,
    skipped: items.length - passed - failed - pending,
    items
  }
}

const STRATEGIES: MergeSettings['strategy'][] = ['merge', 'rebase_merge', 'ff']
const SQUASH_OPTIONS: MergeSettings['squashOption'][] = ['never', 'always', 'default_on', 'default_off']

/** `merge_method`, `squash_option` and `remove_source_branch_after_merge` of a project; anything
 *  GitLab does not say is the plain default: a merge commit, no squash unless asked. */
export function toMergeSettings(raw: unknown): MergeSettings {
  const p = (raw ?? {}) as Record<string, unknown>
  return {
    strategy: STRATEGIES.find((s) => s === p.merge_method) ?? 'merge',
    squashOption: SQUASH_OPTIONS.find((s) => s === p.squash_option) ?? 'default_off',
    removeSourceBranch: p.remove_source_branch_after_merge === true
  }
}

const MERGE_ERRORS: Record<string, MessageKey> = {
  '405': 'w.mergeNotAllowed',
  '406': 'w.mergeConflict',
  '409': 'w.mergeHeadMoved',
  '422': 'w.mergeRefused'
}

/** What GitLab's merge refusals (the status in `glab`'s error text) mean for the user; any other
 *  error comes back as it was. */
export function mergeError(error: unknown): unknown {
  const message = error instanceof Error ? error.message : ''
  // Anything with a slash out first (URLs, the endpoint in "Command failed: ..."): an MR number such as 409 is not a status.
  const key = MERGE_ERRORS[/\b(405|406|409|422)\b/.exec(message.replace(/\S*\/\S*/g, ''))?.[1] ?? '']
  if (!key || (error as CommandError).code !== 'action_failed') return error
  return new CommandError(t(key), { code: 'action_failed', stderr: message })
}

export type GitLabErrorKind = 'rate_limit' | 'timeout' | 'unreachable' | 'unauthorized' | 'forbidden' | 'not_found' | 'unknown'

const ERROR_KINDS: [Exclude<GitLabErrorKind, 'unknown'>, RegExp, MessageKey][] = [
  ['rate_limit', /\b429\b|too many requests|retry later|rate.?limit/i, 'w.err.rateLimit'],
  ['timeout', /timed? ?out|timeout|deadline exceeded/i, 'w.err.timeout'],
  ['unreachable', /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|connection (refused|reset)|no such host|could not resolve|dial tcp|network is unreachable|no route to host|getaddrinfo/i, 'w.err.unreachable'],
  ['unauthorized', /\b401\b|unauthorized|auth login|invalid[_ ]token/i, 'w.err.unauthorized'],
  ['forbidden', /\b403\b|forbidden/i, 'w.err.forbidden'],
  // The reason phrase is matched with its capitals: "glab was not found on PATH" is not a 404.
  ['not_found', /\b404\b|\bNot Found\b/, 'w.err.notFound']
]

/** What a failed `glab` call means for the user, in the worker's language. `code` is the host
 *  error code when the runner knows one (`timeout` for a killed process, which has no text of its
 *  own). `write` is a call that changes something: GitLab answers 401 there when the action is not
 *  allowed (closed MR, already approved, no permission), which is not a bad login. A message that
 *  matches nothing is `unknown` and comes back as it is. */
export function explainGitLabError(message: string, code?: string, write = false): { kind: GitLabErrorKind; message: string } {
  // Anything with a slash out first (URLs, the endpoint in "Command failed: ..."): an MR numbered 404 is not a status.
  const text = message.replace(/\S*\/\S*/g, ' ')
  const found = code === 'timeout' ? ERROR_KINDS[1] : ERROR_KINDS.find(([, re]) => re.test(text))
  if (!found) return { kind: 'unknown', message }
  return { kind: found[0], message: t(write && found[0] === 'unauthorized' ? 'w.err.notAllowed' : found[2]) }
}

/** The hosts `glab auth status` is logged in to: one `Logged in to <host> as <user>` line each. A
 *  host whose check failed has no such line, so it is not in the list. */
export function parseLoggedInHosts(output: string): string[] {
  const hosts = new Set<string>()
  const re = /Logged in to (\S+) as /gi
  for (let m = re.exec(output); m; m = re.exec(output)) hosts.add(m[1].toLowerCase())
  return [...hosts]
}

/** A host the user is not logged in to with `glab`: nothing was sent to it and no token was read. */
export class HostRefusedError extends CommandError {
  host: string

  constructor(host: string, allowed: string[]) {
    super(t('w.hostRefused', { host, hosts: allowed.length ? allowed.join(', ') : t('w.hostsNone') }), { code: 'not_permitted' })
    this.name = 'HostRefusedError'
    this.host = host
  }
}

/** A `glab` failure the user can act on: its message is the explained sentence; the raw text stays in `stderr`. */
export class GitLabError extends CommandError {
  kind: GitLabErrorKind

  constructor(kind: GitLabErrorKind, message: string, raw: CommandError) {
    // The frame swaps the message of a `timeout` for a generic one; this one says what to check.
    super(message, { code: raw.code === 'timeout' ? 'action_failed' : raw.code, exitCode: raw.exitCode, stderr: raw.stderr || raw.message })
    this.kind = kind
  }
}

function explained(error: unknown, write: boolean): unknown {
  if (!(error instanceof Error)) return error
  const raw = error as Partial<CommandError>
  if (raw.code === 'cancelled' || raw.code === 'unavailable') return error
  const { kind, message } = explainGitLabError(error.message, raw.code, write)
  if (kind === 'unknown') return error
  return new GitLabError(kind, message, error instanceof CommandError ? error : new CommandError(error.message, { code: raw.code }))
}

// ---------------------------------------------------------------- discussions, reviewers, positions

/** The MR's page on the host (https; a host served over http gets https links, which it redirects). */
export function mrUrl(ref: RepoRef, number: number): string {
  return `https://${ref.host}/${ref.path}/-/merge_requests/${number}`
}

type RawNote = Record<string, unknown>

function lineNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null
}

function noteLink(note: RawNote, webUrl: string): { url?: string } {
  const id = num(note.id)
  return webUrl && id ? { url: `${webUrl}#note_${id}` } : {}
}

function toThreadComment(note: RawNote, webUrl: string): ThreadComment {
  const id = num(note.id)
  return {
    id: String(id),
    databaseId: id || null,
    author: username(note.author as Author),
    body: str(note.body),
    createdAt: str(note.created_at),
    ...noteLink(note, webUrl)
  }
}

function toIssueComment(note: RawNote, webUrl: string): IssueComment {
  const c = toThreadComment(note, webUrl)
  return { id: c.id, author: c.author, body: c.body, createdAt: c.createdAt, ...(c.url ? { url: c.url } : {}) }
}

function toThread(id: string, notes: RawNote[], webUrl: string): ReviewThread {
  const position = notes[0].position as Record<string, unknown>
  const newLine = lineNumber(position.new_line)
  const oldLine = lineNumber(position.old_line)
  const side: DiffSide = newLine === null && oldLine !== null ? 'LEFT' : 'RIGHT'
  const line = side === 'RIGHT' ? newLine : oldLine
  const range = position.line_range as { start?: Record<string, unknown> } | null | undefined
  const start = lineNumber(range?.start?.[side === 'RIGHT' ? 'new_line' : 'old_line'])
  return {
    id,
    isResolved: notes[0].resolved === true,
    // The diff decides this (`markOutdated`); GitLab's own position data cannot.
    isOutdated: false,
    path: str(position.new_path) || str(position.old_path),
    line,
    originalLine: line,
    startLine: start !== null && start !== line ? start : null,
    diffSide: side,
    comments: notes.map((n) => toThreadComment(n, webUrl))
  }
}

/** GitLab's English approval system notes; there are no review events to read instead. */
function approvalState(body: string): 'APPROVED' | 'DISMISSED' | null {
  if (/^approved this merge request/i.test(body)) return 'APPROVED'
  if (/^unapproved this merge request/i.test(body)) return 'DISMISSED'
  return null
}

export interface Conversation {
  threads: ReviewThread[]
  comments: IssueComment[]
  reviews: ReviewItem[]
}

// shortcut: a discussion without a position (a general thread with replies) is flattened into
// plain comments, so its reply structure is lost; approval notes are matched by their English
// text, so on a host in another language the review list stays empty. Upgrade both when the
// overview needs them.
/** Discussions as the MR view reads them: diff threads, conversation comments, and the approval
 *  events as reviews. System notes are dropped. */
export function toConversation(raw: unknown, webUrl: string): Conversation {
  const out: Conversation = { threads: [], comments: [], reviews: [] }
  for (const discussion of (Array.isArray(raw) ? raw : []) as { id?: unknown; notes?: unknown }[]) {
    const all = (Array.isArray(discussion?.notes) ? discussion.notes : []) as RawNote[]
    for (const note of all) {
      const state = note.system === true ? approvalState(str(note.body)) : null
      if (state) out.reviews.push({ id: String(num(note.id)), author: username(note.author as Author), state, body: '', submittedAt: str(note.created_at) })
    }
    const notes = all.filter((n) => n.system !== true)
    if (notes.length === 0) continue
    if (notes[0].position && typeof notes[0].position === 'object') out.threads.push(toThread(str(discussion.id), notes, webUrl))
    else out.comments.push(...notes.map((n) => toIssueComment(n, webUrl)))
  }
  return out
}

/** Sets `isOutdated` on each thread from the diff the frame shows (see `isOutdated` in
 *  shared/diff.ts); a file GitLab sent without hunks cannot say, so its threads stay current. */
export function markOutdated(threads: ReviewThread[], files: DiffFileWire[]): void {
  const paths = new Set(threads.map((th) => th.path))
  const parsed = files
    .filter((f) => paths.has(f.path) || paths.has(f.oldPath))
    .map((f) => ({ path: f.path, oldPath: f.oldPath, truncated: f.truncated === true, hunks: parsePatch(f.patch).hunks }))
  for (const thread of threads) {
    const file = parsed.find((f) => f.path === thread.path || f.oldPath === thread.path)
    thread.isOutdated = !file?.truncated && isOutdated(parsed, { path: thread.path, side: thread.diffSide, line: thread.line })
  }
}

const REVIEW_STATES: Record<string, ReviewerState> = {
  APPROVED: 'APPROVED',
  REQUESTED_CHANGES: 'CHANGES_REQUESTED',
  REVIEWED: 'COMMENTED',
  UNAPPROVED: 'PENDING',
  UNREVIEWED: 'PENDING'
}

const REVIEW_QUERY = `query($fullPath: ID!, $iid: String!) {
  project(fullPath: $fullPath) {
    mergeRequest(iid: $iid) {
      approved
      approvedBy { nodes { username } }
      reviewers { nodes { username mergeRequestInteraction { reviewState } } }
    }
  }
}`

export interface ReviewSummary {
  reviewers: Reviewer[]
  /** `APPROVED`, `CHANGES_REQUESTED` or ''. */
  reviewDecision: string
}

function nodes(value: unknown): Record<string, unknown>[] {
  const list = (value as { nodes?: unknown } | null | undefined)?.nodes
  return Array.isArray(list) ? list : []
}

/** Reviewers with their state and the MR's decision from the GraphQL answer, or null when it holds
 *  no MR (an error, or a host without these fields). The author is left out of the reviewers. */
export function toReviewSummary(raw: unknown, author: string): ReviewSummary | null {
  const mr = (raw as { data?: { project?: { mergeRequest?: Record<string, unknown> | null } | null } } | null | undefined)?.data?.project?.mergeRequest
  return mr ? reviewSummary(mr, author) : null
}

function reviewSummary(mr: Record<string, unknown>, author: string): ReviewSummary {
  const approvedBy = nodes(mr.approvedBy).map((u) => str(u.username))
  const reviewers: Reviewer[] = nodes(mr.reviewers).map((u) => {
    const login = str(u.username)
    const given = REVIEW_STATES[str((u.mergeRequestInteraction as { reviewState?: unknown } | null)?.reviewState)] ?? 'PENDING'
    return { login, state: given === 'PENDING' && approvedBy.includes(login) ? 'APPROVED' : given }
  })
  for (const login of approvedBy) if (login && !reviewers.some((r) => r.login === login)) reviewers.push({ login, state: 'APPROVED' })
  const others = reviewers.filter((r) => r.login && r.login.toLowerCase() !== author.toLowerCase())
  // `approved` alone can be true when the project requires no approvals, so someone must have approved.
  const reviewDecision = mr.approved === true && approvedBy.length > 0 ? 'APPROVED' : others.some((r) => r.state === 'CHANGES_REQUESTED') ? 'CHANGES_REQUESTED' : ''
  return { reviewers: others, reviewDecision }
}

/** One project's MR rows in a single call; `$iids` takes at most `ROW_IIDS_MAX` of them. */
const ROWS_QUERY = `query($fullPath: ID!, $iids: [String!]) {
  project(fullPath: $fullPath) {
    mergeRequests(iids: $iids) {
      nodes {
        iid title author { username bot } sourceBranch targetBranch draft state webUrl updatedAt
        diffStatsSummary { additions deletions fileCount }
        headPipeline { status }
        approved approvedBy { nodes { username } }
        reviewers { nodes { username mergeRequestInteraction { reviewState } } }
      }
    }
  }
}`

export const ROW_IIDS_MAX = 20

/** A GraphQL row (`ROWS_QUERY`) as the REST row mapping reads it, plus the fields only GraphQL has:
 *  line counts and the review decision (same rule as `getMr`). A change-less MR has zero counts. */
export function rowSummary(node: RawMr): MrSummary {
  const pipeline = str((node.headPipeline as { status?: unknown } | null | undefined)?.status).toLowerCase()
  const stats = node.diffStatsSummary as { additions?: unknown; deletions?: unknown } | null | undefined
  const row = toSummary({
    iid: parseInt(str(node.iid), 10),
    title: node.title,
    author: node.author,
    source_branch: node.sourceBranch,
    target_branch: node.targetBranch,
    draft: node.draft,
    state: node.state,
    updated_at: node.updatedAt,
    web_url: node.webUrl,
    head_pipeline: { status: pipeline }
  })
  return { ...row, additions: num(stats?.additions), deletions: num(stats?.deletions), reviewDecision: reviewSummary(node, row.author).reviewDecision }
}

// A host that cannot run `ROWS_QUERY` (older, a field it lacks, a query it finds too big) says so in the answer.
const GRAPHQL_UNSUPPORTED = /doesn't exist on type|undefinedField|argumentNotAccepted|Unknown (type|field|argument)|exceeds max (complexity|depth)|Parse error/i

/** `diff_refs` as a position carries them. */
export interface DiffRefs {
  base_sha: string
  head_sha: string
  start_sha: string
}

export interface LineRef {
  line_code: string
  type?: 'new' | 'old'
  old_line?: number
  new_line?: number
}

/** GitLab's `line_code`: the file path's SHA-1 and an old and a new counter. */
export function lineCode(path: string, oldLine: number, newLine: number): string {
  return `${createHash('sha1').update(path).digest('hex')}_${oldLine}_${newLine}`
}

/** The counters GitLab puts in a line's code (its own diff parser): they start at the hunk header's
 *  numbers and a line takes them as they are *before* it advances them, so an added line carries the
 *  next old line nobody consumed yet (0 only in a new file), and a deleted one the current new line. */
function counters(hunks: DiffHunk[], target: DiffLine): { old: number; new: number } {
  for (const hunk of hunks) {
    let old = hunk.oldStart
    let next = hunk.newStart
    for (const l of hunk.lines) {
      if (l === target) return { old, new: next }
      if (l.type !== 'add') old++
      if (l.type !== 'del') next++
    }
  }
  return { old: 0, new: 0 }
}

/** One end of a comment: its line numbers as GitLab shows them and its `line_code`. */
export function lineRef(file: Pick<DiffFile, 'path' | 'hunks'>, side: Side, line: number): LineRef {
  const found = findLine(file.hunks, side, line)
  if (!found) throw new CommandError(t('w.lineNotInDiff', { path: file.path, line }), { code: 'invalid_params' })
  const old = found.type === 'add' ? undefined : (found.oldLine ?? undefined)
  const next = found.type === 'del' ? undefined : (found.newLine ?? undefined)
  const code = counters(file.hunks, found)
  return {
    line_code: lineCode(file.path, code.old, code.new),
    // Unchanged lines carry both numbers and no type, as GitLab's own page sends them.
    ...(found.type === 'add' ? { type: 'new' as const } : found.type === 'del' ? { type: 'old' as const } : {}),
    ...(old !== undefined ? { old_line: old } : {}),
    ...(next !== undefined ? { new_line: next } : {})
  }
}

/** The `position` of a comment on a diff line (or a range) of the MR's current diff. A line the
 *  diff no longer shows is an error: nothing is written for it. */
export function toPosition(refs: DiffRefs, files: DiffFile[], c: InlineCommentInput): Record<string, unknown> {
  const file = files.find((f) => f.path === c.path)
  if (!file) throw new CommandError(t('w.fileNotInDiff', { path: c.path }), { code: 'invalid_params' })
  const end = lineRef(file, c.side, c.line)
  const startSide = c.startSide ?? c.side
  const isRange = c.startLine !== undefined && (c.startLine !== c.line || startSide !== c.side)
  return {
    position_type: 'text',
    ...refs,
    old_path: file.oldPath,
    new_path: file.path,
    ...(end.old_line !== undefined ? { old_line: end.old_line } : {}),
    ...(end.new_line !== undefined ? { new_line: end.new_line } : {}),
    ...(isRange ? { line_range: { start: lineRef(file, startSide, c.startLine as number), end } } : {})
  }
}

interface RawDiffFile {
  old_path?: string
  new_path?: string
  a_mode?: string
  b_mode?: string
  diff?: string
  new_file?: boolean
  renamed_file?: boolean
  deleted_file?: boolean
  too_large?: boolean
  collapsed?: boolean
  generated_file?: boolean | null
}

/** A diff as `git diff` text, plus the files GitLab did not send in full. */
export interface DiffText {
  text: string
  /** Paths whose hunks are missing (`too_large`, `collapsed`, `generated_file`). */
  cut: string[]
}

/** GitLab's per-file `diff` holds hunks only: put a `diff --git` header in front of each, so
 *  `shared/diff.ts` reads it like any `git diff`. */
export function toDiffText(files: RawDiffFile[]): DiffText {
  const cut: string[] = []
  const parts = files.map((f) => {
    const oldPath = str(f.old_path) || str(f.new_path)
    const newPath = str(f.new_path) || oldPath
    const flagged = Boolean(f.too_large || f.collapsed || f.generated_file)
    const modeChange = Boolean(f.a_mode && f.b_mode && f.a_mode !== f.b_mode && !f.new_file && !f.deleted_file)
    const lines = [`diff --git a/${oldPath} b/${newPath}`]
    if (f.new_file) lines.push(`new file mode ${f.b_mode || '100644'}`)
    else if (f.deleted_file) lines.push(`deleted file mode ${f.a_mode || '100644'}`)
    else if (modeChange) lines.push(`old mode ${f.a_mode}`, `new mode ${f.b_mode}`)
    if (f.renamed_file) lines.push(`rename from ${oldPath}`, `rename to ${newPath}`)
    const hunks = str(f.diff)
    if (flagged) cut.push(f.deleted_file ? oldPath : newPath)
    else if (hunks) lines.push(`--- ${f.new_file ? '/dev/null' : `a/${oldPath}`}`, `+++ ${f.deleted_file ? '/dev/null' : `b/${newPath}`}`)
    // shortcut: REST has no binary flag; an unflagged, empty diff of a file that was neither
    // renamed nor chmod-ed is read as binary. An empty new text file shows as binary too.
    else if (!f.renamed_file && !modeChange) {
      lines.push(`Binary files ${f.new_file ? '/dev/null' : `a/${oldPath}`} and ${f.deleted_file ? '/dev/null' : `b/${newPath}`} differ`)
    }
    return `${lines.join('\n')}\n${!flagged && hunks ? hunks.replace(/\n*$/, '\n') : ''}`
  })
  return { text: parts.join(''), cut }
}

/** The path as one URL segment for the repository files API (`/` becomes `%2F`); refuses
 *  absolute or `..` paths. */
export function contentsPath(path: string): string | null {
  if (!path || path.startsWith('/') || path.length > 1000) return null
  const parts = path.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) return null
  return encodeURIComponent(path)
}

function query(params: Record<string, string | number | undefined>): string {
  const pairs = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
  return pairs.length ? `?${pairs.join('&')}` : ''
}

// ---------------------------------------------------------------- the client

/** What a frame sends to submit a review. */
export interface ReviewRequest {
  commitId: string
  event: ReviewEvent
  body: string
  comments: InlineCommentInput[]
  /** How many drafts of their own the user saw on the MR (and agreed to publish with this review).
   *  The review goes out only if there are exactly that many now. */
  expectedExistingDrafts: number
}

export type ReviewOutcome = { ok: true; url: string; state: string } | { ok: false; existingDrafts: number; changed?: true }

/** A discussion id as one URL segment; refuses anything that is not GitLab's hex id. */
function discussionId(id: string): string {
  if (!/^[0-9a-f]{6,64}$/i.test(id)) throw new CommandError(t('w.badThread'), { code: 'invalid_params' })
  return id
}

export interface GitLabDeps {
  run: Runner
  glab: () => Promise<string>
  /** The `defaultHost` setting: allowed even when `glab auth status` does not list it. */
  defaultHost?: () => Promise<string | null | undefined>
  now?: () => number
  /** Waits `ms` (the rebase poll); tests pass one that does not wait. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

/** How long the list of hosts `glab` is logged in to is kept. */
export const HOSTS_TTL_MS = 60_000
/** How long a host that failed the viewer lookup is not asked again, unless the user retries. */
export const FAILED_HOST_TTL_MS = 30_000
const REBASE_POLL_MS = 2_000
const REBASE_POLLS = 30

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CommandError('cancelled', { code: 'cancelled' }))
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop)
      resolve()
    }, ms)
    const stop = () => {
      clearTimeout(timer)
      reject(new CommandError('cancelled', { code: 'cancelled' }))
    }
    signal?.addEventListener('abort', stop, { once: true })
  })
}

/** What a frame asks of a merge. `message` is the squash commit's when `squash` is set, else the
 *  merge commit's; without it GitLab uses the project's template. */
export interface MergeRequest {
  squash: boolean
  deleteBranch: boolean
  message?: string
  /** The head the user saw; GitLab refuses (409) if it moved. */
  headOid: string
}

type ApiOptions = RunOptions & { method?: string; body?: unknown }

export class GitLab {
  private viewers = new Map<string, Promise<string | null>>()
  private viewerFailed = new Map<string, number>()
  private settings = new Map<string, Promise<MergeSettings>>()
  private loggedIn: { at: number; hosts: Promise<string[]>; list?: string[] } | null = null
  private submitting = new Set<string>()

  private readonly deps: GitLabDeps

  constructor(deps: GitLabDeps) {
    this.deps = deps
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  /** The hosts `glab auth status` is logged in to. Both streams are read and the exit code is
   *  ignored: it is 1 when any listed host fails, while the others still print their login. */
  private hostList(bin: string): Promise<string[]> {
    if (this.loggedIn && this.now() - this.loggedIn.at < HOSTS_TTL_MS) return this.loggedIn.hosts
    const read = (out: { stdout?: string; stderr?: string }) => parseLoggedInHosts(`${out.stdout ?? ''}\n${out.stderr ?? ''}`)
    const entry: NonNullable<GitLab['loggedIn']> = {
      at: this.now(),
      hosts: this.deps.run(bin, ['auth', 'status'], { timeoutMs: 15_000 }).then(read, (error) => read(error as CommandError)).then((list) => (entry.list = list))
    }
    this.loggedIn = entry
    return entry.hosts
  }

  /** The one gate before anything is sent to a host or a token is read for it: `glab` applies an
   *  environment token (`GITLAB_TOKEN`) to any `--hostname`, so a host from a pasted link or a
   *  repo's remote must be one the user is logged in to, or the `defaultHost` setting. Throws
   *  `HostRefusedError` otherwise. */
  async assertHost(host: string, bin?: string): Promise<void> {
    const want = host.toLowerCase()
    const hosts = await this.hostList(bin ?? (await this.deps.glab()))
    if (hosts.includes(want)) return
    const fallback = ((await this.deps.defaultHost?.()) ?? '').trim().toLowerCase()
    if (fallback && fallback === want) return
    throw new HostRefusedError(host, [...hosts, ...(fallback && !hosts.includes(fallback) ? [fallback] : [])])
  }

  /** An explicit user action on a host: forget that it failed lately (and that it was refused), so
   *  the next call asks again. */
  forget(host: string): void {
    const want = host.toLowerCase()
    this.viewerFailed.delete(want)
    // A host already known to be logged in does not need `glab auth status` again.
    if (!this.loggedIn?.list?.includes(want)) this.loggedIn = null
  }

  private project(ref: RepoRef): string {
    return `projects/${encodeURIComponent(ref.path)}`
  }

  private mr(ref: RepoRef, number: number): string {
    return `${this.project(ref)}/merge_requests/${number}`
  }

  private async api(ref: Pick<RepoRef, 'host'>, endpoint: string, options: ApiOptions = {}): Promise<string> {
    const { method, body, ...run } = options
    const bin = await this.deps.glab()
    await this.assertHost(ref.host, bin)
    const args = ['api', '--hostname', ref.host]
    if (method) args.push('--method', method)
    args.push(endpoint)
    // `--input` sends the bytes as they are and no content type: without this header GitLab cannot
    // read the body ("Unexpected end of document" on GraphQL), so every call with a body needs it.
    if (body !== undefined) args.push('--header', 'Content-Type: application/json', '--input', '-')
    try {
      const { stdout } = await this.deps.run(bin, args, { ...run, ...(body !== undefined ? { input: JSON.stringify(body) } : {}) })
      return stdout
    } catch (error) {
      // The one place a `glab` failure becomes text for the user. Nothing here retries: a rate limit
      // or a dead VPN is for the user to read and retry by hand.
      // GraphQL goes over POST but only reads.
      throw explained(error, Boolean(method) && method !== 'GET' && endpoint !== 'graphql')
    }
  }

  private async json<T>(ref: Pick<RepoRef, 'host'>, endpoint: string, options?: ApiOptions): Promise<T> {
    const out = await this.api(ref, endpoint, options)
    try {
      return JSON.parse(out) as T
    } catch {
      throw new CommandError(`glab returned something that is not JSON: ${out.slice(0, 200)}`)
    }
  }

  /** Every item of a list endpoint: `page=N&per_page=100` until a page comes back short. A
   *  failing page rejects; nothing is retried. */
  private async paged<T>(ref: RepoRef, endpoint: string, options?: RunOptions): Promise<T[]> {
    const items: T[] = []
    for (let page = 1; page <= MAX_PAGES; page++) {
      const sep = endpoint.includes('?') ? '&' : '?'
      const rows = await this.json<T[]>(ref, `${endpoint}${sep}page=${page}&per_page=${PAGE_SIZE}`, options)
      if (!Array.isArray(rows)) throw new CommandError('GitLab answered a list endpoint with something that is not a list')
      items.push(...rows)
      if (rows.length < PAGE_SIZE) break
    }
    return items
  }

  /** The username `glab` uses for this host, or null when `GET /user` fails. Asks once per host,
   *  also when several MRs open at the same time (the group chat). A host that failed is not asked
   *  again for `FAILED_HOST_TTL_MS` (workspace events fire all the time), unless `forget` ran. */
  viewer(ref: Pick<RepoRef, 'host'>): Promise<string | null> {
    const host = ref.host.toLowerCase()
    const failed = this.viewerFailed.get(host)
    if (failed !== undefined && this.now() - failed < FAILED_HOST_TTL_MS) return Promise.resolve(null)
    let known = this.viewers.get(host)
    if (!known) {
      known = this.json<{ username?: string }>(ref, 'user', { timeoutMs: 15_000 }).then(
        (user) => user.username?.trim() || null,
        () => {
          this.viewers.delete(host)
          this.viewerFailed.set(host, this.now())
          return null
        }
      )
      this.viewers.set(host, known)
    }
    return known
  }

  /** `open` is GitLab's `opened`; `closed` also lists merged MRs, as the panel's Closed tab does. */
  async listMrs(
    ref: RepoRef,
    state: ListState,
    options: { search?: string; limit?: number; signal?: AbortSignal } = {}
  ): Promise<MrSummary[]> {
    const limit = Math.max(1, Math.min(PAGE_SIZE, Math.floor(options.limit ?? 60)))
    const search = (options.search ?? '').trim()
    const states = state === 'closed' ? ['closed', 'merged'] : [state === 'open' ? 'opened' : 'all']
    const lists = await Promise.all(
      states.map((s) =>
        this.json<RawMr[]>(ref, `${this.project(ref)}/merge_requests${query({ state: s, order_by: 'updated_at', sort: 'desc', per_page: limit, search })}`, { signal: options.signal })
      )
    )
    return lists
      .flat()
      .sort((a, b) => str(b.updated_at).localeCompare(str(a.updated_at)))
      .slice(0, limit)
      .map(toSummary)
  }

  /** One MR's row fields. */
  async summary(ref: RepoRef, number: number, signal?: AbortSignal): Promise<MrSummary> {
    return toSummary(await this.json<RawMr>(ref, this.mr(ref, number), { signal }))
  }

  /** The rows of up to `ROW_IIDS_MAX` MRs of one project in one GraphQL call. An MR the answer
   *  leaves out (gone, or no access) is not in the map. Null when the host cannot run the query
   *  (older GitLab, a missing field): the caller then reads each MR with `summary`. Any other
   *  failure (rate limit, no network) rejects: it is not a reason to ask again, differently. */
  async rows(ref: RepoRef, numbers: number[], signal?: AbortSignal): Promise<Map<number, MrSummary> | null> {
    type Answer = { data?: { project?: { mergeRequests?: { nodes?: unknown } } | null } | null; errors?: unknown }
    let answer: Answer
    try {
      answer = await this.json<Answer>(ref, 'graphql', {
        method: 'POST',
        body: { query: ROWS_QUERY, variables: { fullPath: ref.path, iids: numbers.slice(0, ROW_IIDS_MAX).map(String) } },
        signal,
        timeoutMs: 30_000
      })
    } catch (error) {
      // A rate limit, a timeout, a dead host or a login problem is never a reason to ask more.
      if (!(error instanceof GitLabError) && GRAPHQL_UNSUPPORTED.test((error as Error).message)) return null
      throw error
    }
    const project = answer?.data?.project
    // No project and no errors: GitLab hides a project the user cannot see, so every MR is "not found".
    const errors = answer?.errors
    if (!project) return Array.isArray(errors) && errors.length > 0 ? null : new Map()
    const rows = new Map<number, MrSummary>()
    for (const node of nodes(project.mergeRequests)) {
      const row = rowSummary(node)
      if (row.number > 0) rows.set(row.number, row)
    }
    return rows
  }

  /** The MR's commits, oldest first. */
  async commits(ref: RepoRef, number: number, signal?: AbortSignal): Promise<MrCommit[]> {
    return toCommits(await this.paged(ref, `${this.mr(ref, number)}/commits`, { signal }))
  }

  // shortcut: a project's merge settings are read once per worker run; a change made on GitLab shows
  // after the plugin restarts. Upgrade if people flip the strategy often.
  private projectSettings(ref: RepoRef, signal?: AbortSignal): Promise<MergeSettings> {
    const key = `${ref.host}/${ref.path}`.toLowerCase()
    let known = this.settings.get(key)
    if (!known) {
      known = this.json<unknown>(ref, this.project(ref), { signal }).then(toMergeSettings, () => {
        // A project we cannot read still opens (the server enforces its own strategy when merging); not cached.
        this.settings.delete(key)
        return toMergeSettings(null)
      })
      this.settings.set(key, known)
    }
    return known
  }

  /** The checks of the MR's head pipeline from its jobs, or null (no pipeline, or the jobs failed
   *  to load: the row's pipeline status stays). */
  async jobs(ref: RepoRef, pipelineId: number, signal?: AbortSignal): Promise<ChecksSummary> {
    return jobChecks(await this.paged<unknown>(ref, `${this.project(ref)}/pipelines/${pipelineId}/jobs`, { signal }))
  }

  private async headChecks(ref: RepoRef, raw: RawMr, signal?: AbortSignal): Promise<ChecksSummary | null> {
    const id = num((raw.head_pipeline as { id?: unknown } | null | undefined)?.id)
    return id ? this.jobs(ref, id, signal).catch(() => null) : null
  }

  /** The GraphQL answer with the reviewers' states, or null when the call fails. */
  private async reviewAnswer(ref: RepoRef, number: number, signal?: AbortSignal): Promise<unknown> {
    try {
      return await this.json<unknown>(ref, 'graphql', {
        method: 'POST',
        body: { query: REVIEW_QUERY, variables: { fullPath: ref.path, iid: String(number) } },
        signal,
        timeoutMs: 30_000
      })
    } catch {
      // shortcut: the plain requested reviewers (all pending) and no decision when GraphQL fails,
      // so the MR still opens; upgrade if hosts that lack these fields turn out to be common.
      return null
    }
  }

  async getMr(ref: RepoRef, number: number, signal?: AbortSignal): Promise<MrDetail> {
    const detail = this.json<RawMr>(ref, this.mr(ref, number), { signal })
    const [raw, commits, viewer, discussions, answer, project, checks] = await Promise.all([
      detail,
      this.commits(ref, number, signal),
      this.viewer(ref),
      this.paged<unknown>(ref, `${this.mr(ref, number)}/discussions`, { signal }),
      this.reviewAnswer(ref, number, signal),
      this.projectSettings(ref, signal),
      detail.then((raw) => this.headChecks(ref, raw, signal))
    ])
    const reviewState = toReviewSummary(answer, username(raw.author as Author))
    const refs = (raw.diff_refs ?? {}) as Record<string, unknown>
    const conversation = toConversation(discussions, str(raw.web_url) || mrUrl(ref, number))
    return {
      ...toSummary(raw),
      ...(checks ? { checks } : {}),
      reviewDecision: reviewState?.reviewDecision ?? '',
      body: str(raw.description),
      createdAt: str(raw.created_at),
      mergedAt: str(raw.merged_at) || null,
      closedAt: str(raw.closed_at) || null,
      headRefOid: str(refs.head_sha) || str(raw.sha),
      baseRefOid: str(refs.base_sha),
      changedFiles: parseInt(str(raw.changes_count), 10) || 0,
      labels: (Array.isArray(raw.labels) ? raw.labels : []).filter((l): l is string => typeof l === 'string'),
      mergeable: mergeable(raw),
      mergeStatus: str(raw.detailed_merge_status),
      mergeSettings: { ...project, removeSourceBranch: project.removeSourceBranch || raw.force_remove_source_branch === true },
      commits,
      reviewers: reviewState?.reviewers ?? toReviewers(raw.reviewers),
      ...conversation,
      // The file list comes from `mr.diff`; the view only falls back to this one.
      files: [],
      viewer
    }
  }

  /** The MR's diff as `git diff` text, one `diff --git` section per file. */
  async diff(ref: RepoRef, number: number, signal?: AbortSignal): Promise<DiffText> {
    return toDiffText(await this.paged<RawDiffFile>(ref, `${this.mr(ref, number)}/diffs`, { signal, timeoutMs: 120_000 }))
  }

  /** One commit's own diff (against its first parent). */
  async commitDiff(ref: RepoRef, sha: string, signal?: AbortSignal): Promise<DiffText> {
    if (!SHA_RE.test(sha)) throw new CommandError(t('w.badCommit'), { code: 'invalid_params' })
    return toDiffText(await this.paged<RawDiffFile>(ref, `${this.project(ref)}/repository/commits/${sha}/diff`, { signal, timeoutMs: 120_000 }))
  }

  /** A file's raw text at a commit. */
  async fileAt(ref: RepoRef, path: string, sha: string, signal?: AbortSignal): Promise<string> {
    const file = contentsPath(path)
    if (!file) throw new CommandError(t('w.badPath', { path }))
    return this.api(ref, `${this.project(ref)}/repository/files/${file}/raw${query({ ref: sha })}`, { signal, timeoutMs: 60_000 })
  }

  /** A file at a commit as the files API gives it: its size, and its bytes (base64). Null when the
   *  file is not there. */
  async blobAt(ref: RepoRef, path: string, sha: string, signal?: AbortSignal): Promise<{ size: number; base64: string | null } | null> {
    const file = contentsPath(path)
    if (!file) throw new CommandError(t('w.badPath', { path }))
    let raw: { size?: unknown; encoding?: unknown; content?: unknown }
    try {
      raw = await this.json(ref, `${this.project(ref)}/repository/files/${file}${query({ ref: sha })}`, { signal, timeoutMs: 60_000 })
    } catch (error) {
      if ((error as GitLabError).kind === 'not_found') return null
      throw error
    }
    const base64 = raw.encoding === 'base64' && typeof raw.content === 'string' && raw.content ? raw.content.replace(/\s+/g, '') : null
    return { size: num(raw.size), base64 }
  }

  /** A commit's first parent. */
  async parentOf(ref: RepoRef, sha: string, signal?: AbortSignal): Promise<string | null> {
    if (!SHA_RE.test(sha)) return null
    const commit = await this.json<{ parent_ids?: unknown }>(ref, `${this.project(ref)}/repository/commits/${sha}`, { signal, timeoutMs: 60_000 })
    const parent = Array.isArray(commit.parent_ids) ? str(commit.parent_ids[0]) : ''
    return SHA_RE.test(parent) ? parent : null
  }

  /** Paths of files in the repo (default branch) that mention `symbol`, from blob search. */
  async searchCode(ref: RepoRef, symbol: string, signal?: AbortSignal): Promise<string[]> {
    if (!/^[A-Za-z_$][\w$]{0,100}$/.test(symbol)) return []
    const hits = await this.json<{ path?: unknown }[]>(ref, `${this.project(ref)}/search${query({ scope: 'blobs', search: symbol, per_page: 20 })}`, { signal, timeoutMs: 20_000 })
    const paths = (Array.isArray(hits) ? hits : []).map((h) => str(h.path)).filter((p) => p && contentsPath(p) !== null)
    return [...new Set(paths)]
  }

  /** A conversation comment on the MR; answers its link. */
  async comment(ref: RepoRef, number: number, body: string): Promise<string> {
    const note = await this.json<RawNote>(ref, `${this.mr(ref, number)}/notes`, { method: 'POST', body: { body } })
    return `${mrUrl(ref, number)}#note_${num(note.id)}`
  }

  /** A reply to a discussion. */
  async reply(ref: RepoRef, number: number, threadId: string, body: string): Promise<ThreadComment> {
    const note = await this.json<RawNote>(ref, `${this.mr(ref, number)}/discussions/${discussionId(threadId)}/notes`, { method: 'POST', body: { body } })
    return toThreadComment(note, mrUrl(ref, number))
  }

  /** Resolves or reopens a discussion; answers its state as GitLab reports it. */
  async setResolved(ref: RepoRef, number: number, threadId: string, resolved: boolean): Promise<boolean> {
    const out = await this.json<{ notes?: RawNote[] }>(ref, `${this.mr(ref, number)}/discussions/${discussionId(threadId)}`, { method: 'PUT', body: { resolved } })
    const note = (Array.isArray(out.notes) ? out.notes : []).find((n) => n.resolvable === true)
    return note ? note.resolved === true : resolved
  }

  /** The positions of `comments` in the MR's current diff, read fresh. Refuses when the head moved
   *  past `commitId` (the commit the user was looking at) or a line is no longer in the diff. */
  private async positions(ref: RepoRef, number: number, commitId: string, comments: InlineCommentInput[], signal?: AbortSignal): Promise<Record<string, unknown>[]> {
    const [raw, diff] = await Promise.all([this.json<RawMr>(ref, this.mr(ref, number), { signal }), this.diff(ref, number, signal)])
    const refs = (raw.diff_refs ?? {}) as Record<string, unknown>
    const head = str(refs.head_sha) || str(raw.sha)
    if (!commitId || head.toLowerCase() !== commitId.toLowerCase()) throw new CommandError(t('w.headMoved'))
    const files = parseDiff(diff.text)
    const triple = { base_sha: str(refs.base_sha), head_sha: head, start_sha: str(refs.start_sha) }
    return comments.map((c) => toPosition(triple, files, c))
  }

  /** One comment on a diff line (or range) as a thread of its own. */
  async inlineComment(ref: RepoRef, number: number, commitId: string, comment: InlineCommentInput): Promise<string> {
    const [position] = await this.positions(ref, number, commitId, [comment])
    const made = await this.json<{ id?: unknown; notes?: RawNote[] }>(ref, `${this.mr(ref, number)}/discussions`, { method: 'POST', body: { body: comment.body, position } })
    return `${mrUrl(ref, number)}#note_${num(made.notes?.[0]?.id)}`
  }

  private async draft(ref: RepoRef, number: number, note: string, position?: Record<string, unknown>): Promise<number> {
    const made = await this.json<{ id?: unknown }>(ref, `${this.mr(ref, number)}/draft_notes`, { method: 'POST', body: { note, ...(position ? { position } : {}) } })
    const id = num(made.id)
    if (!id) throw new CommandError('GitLab did not say which draft it created')
    return id
  }

  /** Review = draft notes (the body, then each inline comment) published together, so the
   *  reviewers get one notification. Nothing is written when the user has drafts of their own on
   *  the MR and has not agreed to publish them; drafts made here are deleted if one fails. */
  async submitReview(ref: RepoRef, number: number, req: ReviewRequest, signal?: AbortSignal): Promise<ReviewOutcome> {
    if (req.event === 'REQUEST_CHANGES') throw new CommandError(t('w.requestChangesUnsupported'), { code: 'invalid_params' })
    // Never approve without the commit the user looked at: GitLab would approve whatever is the head by then.
    if (req.event === 'APPROVE' && !SHA_RE.test(req.commitId)) throw new CommandError(t('w.missingCommit'), { code: 'invalid_params' })
    // Two tabs of the same MR must not interleave their drafts (bulk_publish publishes every draft).
    const key = `${ref.host}/${ref.path}!${number}`.toLowerCase()
    if (this.submitting.has(key)) throw new CommandError(t('w.reviewBusy'), { code: 'conflict' })
    this.submitting.add(key)
    try {
      return await this.sendReview(ref, number, req, signal)
    } finally {
      this.submitting.delete(key)
    }
  }

  private async sendReview(ref: RepoRef, number: number, req: ReviewRequest, signal?: AbortSignal): Promise<ReviewOutcome> {
    const mr = this.mr(ref, number)
    const body = req.body.trim()
    const ids: number[] = []
    if (body || req.comments.length > 0) {
      const existing = await this.paged<unknown>(ref, `${mr}/draft_notes`, { signal })
      // The user agreed to publish exactly the drafts they saw; any other count is news to them.
      if (existing.length !== req.expectedExistingDrafts) {
        return { ok: false, existingDrafts: existing.length, ...(req.expectedExistingDrafts > 0 ? { changed: true as const } : {}) }
      }
      const positions = req.comments.length ? await this.positions(ref, number, req.commitId, req.comments, signal) : []
      try {
        if (body) ids.push(await this.draft(ref, number, req.body))
        for (const [i, c] of req.comments.entries()) ids.push(await this.draft(ref, number, c.body, positions[i]))
        await this.api(ref, `${mr}/draft_notes/bulk_publish`, { method: 'POST', signal })
      } catch (error) {
        // shortcut: a delete that fails leaves that draft on the MR; the next submit then reports
        // it as one of the user's own drafts.
        await Promise.all(ids.map((id) => this.api(ref, `${mr}/draft_notes/${id}`, { method: 'DELETE' }).catch(() => undefined)))
        throw error
      }
    }
    if (req.event === 'APPROVE') {
      try {
        await this.api(ref, `${mr}/approve`, { method: 'POST', body: { sha: req.commitId }, signal })
      } catch (error) {
        if (ids.length === 0) throw error
        throw new CommandError(t('w.approveFailedAfterPublish', { error: (error as Error).message }), { code: 'action_failed' })
      }
    }
    return { ok: true, url: mrUrl(ref, number), state: req.event === 'APPROVE' ? 'APPROVED' : 'COMMENTED' }
  }

  /** Merges the MR; refused (409) if its head is not `headOid` any more. GitLab's own refusals
   *  (405, 406, 409, 422) come back with a sentence that says what to do. */
  async merge(ref: RepoRef, number: number, req: MergeRequest, signal?: AbortSignal): Promise<void> {
    if (!SHA_RE.test(req.headOid)) throw new CommandError(t('w.missingCommit'), { code: 'invalid_params' })
    const body = {
      squash: req.squash,
      should_remove_source_branch: req.deleteBranch,
      sha: req.headOid,
      ...(req.message !== undefined ? { [req.squash ? 'squash_commit_message' : 'merge_commit_message']: req.message } : {})
    }
    try {
      await this.api(ref, `${this.mr(ref, number)}/merge`, { method: 'PUT', body, signal, timeoutMs: 120_000 })
    } catch (error) {
      throw mergeError(error)
    }
  }

  /** Rebases the source branch and waits for GitLab to finish (up to a minute); a failure GitLab
   *  reports in `merge_error` is thrown. */
  async rebase(ref: RepoRef, number: number, signal?: AbortSignal): Promise<void> {
    const mr = this.mr(ref, number)
    await this.api(ref, `${mr}/rebase`, { method: 'PUT', signal })
    const sleep = this.deps.sleep ?? pause
    for (let i = 0; i < REBASE_POLLS; i++) {
      await sleep(REBASE_POLL_MS, signal)
      const raw = await this.json<RawMr>(ref, `${mr}${query({ include_rebase_in_progress: 'true' })}`, { signal })
      if (raw.rebase_in_progress === true) continue
      if (str(raw.merge_error)) throw new CommandError(t('w.rebaseFailed', { error: str(raw.merge_error) }))
      return
    }
    throw new CommandError(t('w.rebaseTimeout'))
  }

  /** The open MR whose source branch is `branch`, or null. */
  async branchMr(ref: RepoRef, branch: string, signal?: AbortSignal): Promise<MrSummary | null> {
    const rows = await this.json<RawMr[]>(ref, `${this.project(ref)}/merge_requests${query({ source_branch: branch, state: 'opened', per_page: 1 })}`, { signal, timeoutMs: 20_000 })
    return Array.isArray(rows) && rows[0] ? toSummary(rows[0]) : null
  }
}
