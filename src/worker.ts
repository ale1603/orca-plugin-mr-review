// The plugin's worker: every GitLab call (through `glab`) and every agent call (Claude, Codex,
// Antigravity, Devin or opencode CLIs) happens here, never in a frame. Frames ask with `orca.plugin.request`; chat text streams back
// with `orca.panels.post`. A save restarts the worker, so anything that must last is in storage.
import { tmpdir } from 'node:os'
import type { OrcaWorkerApi } from 'orca/worker'
import type { AgentChoice, AgentId, ChatAttachment, DefinitionResult, DiffFileWire, ImagePayload, InlineCommentInput, MrDetail, MrSummary, ReviewEvent } from './protocol.ts'
import { cutText, isUpload, uploadName, uploadWeight, UPLOAD_IMAGE_MAX, UPLOAD_IMAGE_TYPES, UPLOAD_MAX_FILES, UPLOAD_THUMB_MAX, UPLOAD_TOTAL_MAX } from './shared/attach.ts'
import { parseDiff } from './shared/diff.ts'
import { intlLocale, lang, resolveLang, setLang, t, workerLocale, type MessageKey } from './shared/i18n.ts'
import {
  batchChatKey,
  batchIdFor,
  batchKey,
  batchMrOf,
  batchMrRef,
  batchMrSlug,
  chatKey,
  cleanBatchMrs,
  extractMrRefs,
  parseRepoSlug,
  mrKey,
  repoSlug,
  sameRepo,
  type BatchMr,
  type MrRefMatch,
  type RepoRef
} from './shared/keys.ts'
import { isLookupSymbol } from './shared/symbols.ts'
import { AGENTS, Catalogs, isAgentId, isEffort, isModelId, wireModel } from './worker/agents.ts'
import { ChatManager, launchPrompt } from './worker/chat.ts'
import { findDefinitions, LocalSource, RemoteSource } from './worker/definition.ts'
import { CommandError, findVendoredExe, rememberMisses, resolveBinary, runFile, spawnFile, type ResolveEnv, type Runner, type Spawner } from './worker/exec.ts'
import { GitLab, HostRefusedError, contentsPath, markOutdated } from './worker/gitlab.ts'
import { Media, MediaError, mimeForPath, type MediaDeps } from './worker/media.ts'
import { writeBatchPointer, writePointer } from './worker/pointer.ts'
import {
  BATCH_CONCURRENCY,
  batchContext,
  batchContextId,
  batchSystemPrompt,
  loadRows,
  mapLimit,
  MAX_BATCH_TABS,
  mentionContext,
  parseMention,
  type BatchEntry,
  type BatchItem,
  type RowResult
} from './worker/batch.ts'
import { BranchMrs, pickWorkspace, readClipboard, statusUpdate, usableBranch, type BranchMr, type PickReason } from './worker/quick.ts'
import { isLocal, Repos, type WorkspaceRow } from './worker/repos.ts'

export interface WorkerDeps {
  run: Runner
  spawn: Spawner
  /** Overrides binary lookup (tests). */
  resolve?: (name: string, override?: string | null, env?: ResolveEnv) => Promise<string>
  /** How long chat deltas coalesce before a post (tests shorten it). */
  flushMs?: number
  /** Platform whose clipboard tools to use (tests); defaults to the worker's. */
  platform?: string
  /** Keep the status bar item on the focused branch's MR (default on; tests that count `glab`
   *  calls turn it off). */
  statusBar?: boolean
  /** Wait after a workspace event before the status bar looks up the branch (tests shorten it). */
  statusDelayMs?: number
  /** The language until a frame reports Orca's (tests); otherwise the last one reported, else the
   *  system's. */
  locale?: string
  /** Image fetching overrides (tests: a fake transport and DNS). */
  media?: MediaDeps
  /** Where attached chat images are saved (tests use their own folder). */
  uploadsRoot?: string
  /** The wait between rebase polls (tests do not wait). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

/** An MR the worker could not open in a tab (no local workspace), left for the panel to show. */
export const PENDING_OPEN_KEY = 'pendingOpen'
/** Orca's UI language as a frame last reported it: the worker has no locale of its own. */
export const LOCALE_KEY = 'prefs:locale'
/** While an MR is in the status bar, how often its checks are looked at again. */
const STATUS_POLL_MS = 120_000

export type OpenTabResult =
  | { opened: true; path: string; workspaceId: string; via: PickReason }
  | { opened: false; reason: string; noWorkspace?: boolean; path?: string }

/** What opening several MRs did: one tab, a Batch Hub, or one tab each. */
export interface OpenManyResult {
  opened: boolean
  kind: 'mr' | 'hub' | 'tabs'
  /** MRs opened (tabs), or in the hub. */
  count: number
  /** MRs left out by the tab limit. */
  skipped?: number
  reason?: string
  noWorkspace?: boolean
  path?: string
  workspaceId?: string
}

/** The `openLocation` setting: stay in the active workspace, or go to the MR repo's one. */
export type OpenLocation = 'current' | 'repo'
/** The `multiMrBehavior` setting: several links open a Batch Hub, or a tab each. */
export type MultiMrBehavior = 'hub' | 'tabs'

/** A group's edits in the hub (MRs added or removed, a new title), kept per group id. */
interface StoredBatch {
  mrs: BatchMr[]
  title: string | null
  at: number
}

/** Largest patch text in one `mr.diff` answer (answers may be 1 MiB). */
export const DIFF_PAGE_CHARS = 700_000
const DIFF_TTL_MS = 60_000
const MR_TTL_MS = 60_000
const SHA_RE = /^[0-9a-f]{7,64}$/i
const REVIEW_EVENTS: ReviewEvent[] = ['COMMENT', 'APPROVE', 'REQUEST_CHANGES']
/** Largest file text `mr.file` answers (answers may be 1 MiB). */
const FILE_MAX_CHARS = 800_000
const MAX_ATTACHMENTS = 12
/** Image files whose diff shows the pictures. */
export const IMAGE_FILE_RE = /\.(png|jpe?g|webp|gif|svg|avif|ico)$/i
/** Largest file read when looking for a definition on GitLab. */
const DEFINITION_FILE_MAX = 1_000_000

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code })
}

const BATCH_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

function batchIdOf(input: { id?: unknown } | undefined): string {
  const id = input?.id
  if (typeof id !== 'string' || !BATCH_ID_RE.test(id)) fail('invalid_params', t('w.badBatch'))
  return id
}

/** `[{ repo: 'host/group/project', number }]` from a frame, valid entries only, without repeats. */
function wireMrs(value: unknown): MrRefMatch[] {
  if (!Array.isArray(value)) return []
  const mrs: BatchMr[] = []
  for (const raw of value.slice(0, 200) as { repo?: unknown; number?: unknown }[]) {
    const ref = typeof raw?.repo === 'string' ? parseRepoSlug(raw.repo) : null
    if (ref && typeof raw.number === 'number') mrs.push(batchMrOf(ref, raw.number))
  }
  return cleanBatchMrs(mrs).map((p) => ({ ref: batchMrRef(p), number: p.number }))
}

function refOf(input: { repo?: unknown } | undefined): RepoRef {
  const ref = typeof input?.repo === 'string' ? parseRepoSlug(input.repo) : null
  if (!ref) fail('invalid_params', t('w.badRepo', { repo: String(input?.repo ?? '') }))
  return ref
}

function numberOf(input: { number?: unknown } | undefined): number {
  const n = input?.number
  if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0) fail('invalid_params', t('w.badNumber'))
  return n
}

const TEXT_ERRORS: Record<'comment' | 'reply' | 'message', [empty: MessageKey, tooLong: MessageKey]> = {
  comment: ['w.commentEmpty', 'w.commentTooLong'],
  reply: ['w.replyEmpty', 'w.replyTooLong'],
  message: ['w.messageEmpty', 'w.messageTooLong']
}

function textOf(value: unknown, what: keyof typeof TEXT_ERRORS, max = 65_000): string {
  if (typeof value !== 'string' || !value.trim()) fail('invalid_params', t(TEXT_ERRORS[what][0]))
  if (value.length > max) fail('invalid_params', t(TEXT_ERRORS[what][1]))
  return value
}

function validComment(c: InlineCommentInput): InlineCommentInput {
  if (!c || typeof c.path !== 'string' || !c.path) fail('invalid_params', t('w.commentNoFile'))
  if (!Number.isInteger(c.line) || c.line <= 0) fail('invalid_params', t('w.badLine', { path: c.path }))
  if (c.side !== 'LEFT' && c.side !== 'RIGHT') fail('invalid_params', t('w.badSide'))
  if (c.startLine !== undefined && (!Number.isInteger(c.startLine) || c.startLine <= 0)) {
    fail('invalid_params', t('w.badRange', { path: c.path }))
  }
  const startSide = c.startSide === 'LEFT' ? 'LEFT' : c.startSide === 'RIGHT' ? 'RIGHT' : c.side
  const isRange = c.startLine !== undefined && (c.startLine !== c.line || startSide !== c.side)
  return {
    path: c.path,
    line: c.line,
    side: c.side,
    body: textOf(c.body, 'comment'),
    ...(isRange ? { startLine: c.startLine, startSide } : {})
  }
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

/** An image (known type, real base64, within the size limit) or a text file, or null. */
export function validUpload(raw: Partial<ChatAttachment>): ChatAttachment | null {
  const name = uploadName(String(raw.path ?? ''))
  if (raw.kind === 'image') {
    const mime = UPLOAD_IMAGE_TYPES.find((m) => m === raw.mime)
    const data = raw.data
    if (!mime || typeof data !== 'string' || !data || data.length > UPLOAD_IMAGE_MAX || !BASE64.test(data)) return null
    const thumb = typeof raw.thumb === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(raw.thumb) && raw.thumb.length <= UPLOAD_THUMB_MAX ? raw.thumb : null
    return { kind: 'image', path: name, mime, data, ...(thumb ? { thumb } : {}) }
  }
  if (raw.kind === 'text') {
    if (typeof raw.code !== 'string') return null
    const size = Number.isInteger(raw.size) && (raw.size as number) >= 0 ? (raw.size as number) : raw.code.length
    return { kind: 'text', path: name, code: cutText(raw.code.replace(/\u0000/g, '')), size }
  }
  return null
}

/** Attachments as the frame sent them, trimmed to sane sizes; anything malformed is dropped. */
export function validAttachments(value: unknown): ChatAttachment[] {
  if (!Array.isArray(value)) return []
  const out: ChatAttachment[] = []
  let uploads = 0
  let weight = 0
  for (const raw of value.slice(0, MAX_ATTACHMENTS) as Partial<ChatAttachment>[]) {
    if (!raw || typeof raw.path !== 'string' || !raw.path || raw.path.length > 1000) continue
    if (raw.kind === 'file') {
      out.push({ kind: 'file', path: raw.path })
      continue
    }
    if (raw.kind === 'image' || raw.kind === 'text') {
      const upload = validUpload(raw)
      if (!upload || uploads >= UPLOAD_MAX_FILES || weight + uploadWeight(upload) > UPLOAD_TOTAL_MAX) continue
      uploads++
      weight += uploadWeight(upload)
      out.push(upload)
      continue
    }
    if (raw.kind !== 'lines') continue
    const start = Number.isInteger(raw.startLine) && (raw.startLine as number) > 0 ? (raw.startLine as number) : null
    const end = Number.isInteger(raw.endLine) && (raw.endLine as number) > 0 ? (raw.endLine as number) : start
    if (start === null || end === null) continue
    out.push({
      kind: 'lines',
      path: raw.path,
      side: raw.side === 'LEFT' ? 'LEFT' : 'RIGHT',
      startLine: Math.min(start, end),
      endLine: Math.max(start, end),
      code: typeof raw.code === 'string' ? raw.code.slice(0, 20_000) : '',
      ...(typeof raw.hunkHeader === 'string' && raw.hunkHeader ? { hunkHeader: raw.hunkHeader.slice(0, 300) } : {})
    })
  }
  return out
}

/** The agent the frame picked, or null when absent or malformed (the chat then uses Claude). */
export function validChoice(value: unknown): AgentChoice | null {
  if (!value || typeof value !== 'object') return null
  const v = value as Partial<AgentChoice>
  if (!isAgentId(v.agent)) return null
  return {
    agent: v.agent,
    model: isModelId(v.model) ? v.model : null,
    effort: isEffort(v.effort) ? v.effort : null
  }
}

function oneLine(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const flat = value.replace(/[\r\n]+/g, ' ').trim()
  return flat ? flat.slice(0, max) : undefined
}

/** Splits cached diff files into answer-sized pages, cutting a single huge patch if needed. */
export function diffPage(files: DiffFileWire[], cursor: number, budget = DIFF_PAGE_CHARS) {
  const page: DiffFileWire[] = []
  let used = 0
  let i = Math.max(0, cursor)
  for (; i < files.length; i++) {
    const file = files[i]
    const size = file.patch.length + file.path.length + file.oldPath.length + 200
    if (page.length > 0 && used + size > budget) break
    if (size > budget) {
      const cut = file.patch.lastIndexOf('\n', budget - 400)
      page.push({ ...file, patch: file.patch.slice(0, cut > 0 ? cut : budget - 400), truncated: true })
      used = budget
      i++
      break
    }
    page.push(file)
    used += size
  }
  return { files: page, nextCursor: i < files.length ? i : null, total: files.length }
}

/** Per agent: the setting that names its executable, and whether a `.cmd` shim on PATH (Volta, npm,
 *  pnpm) may be traced to the real `.exe` inside its package. */
const AGENT_LOOKUP: Partial<Record<AgentId, { setting: string; vendored?: boolean }>> = {
  claude: { setting: 'claudePath' },
  codex: { setting: 'codexPath', vendored: true },
  opencode: { setting: 'opencodePath', vendored: true }
}

export function activateWith(orca: OrcaWorkerApi, deps: WorkerDeps): { dispose(): void } {
  // Language: the system's for now; the one a frame reported last time once storage answers, and
  // whatever a frame reports from then on (`app.locale`).
  let localeReported = false
  setLang(resolveLang(deps.locale ?? workerLocale({ intl: intlLocale(), env: process.env })))
  if (deps.locale === undefined) {
    void orca.storage
      .get(LOCALE_KEY)
      .then((stored) => {
        if (localeReported || typeof stored !== 'string' || resolveLang(stored) === lang()) return
        setLang(resolveLang(stored))
        lastStatus = '' // in case the status bar already showed the system language
        scheduleStatus()
      })
      .catch(() => undefined)
  }

  const resolve = deps.resolve ?? resolveBinary
  const setting = async (key: string): Promise<string | null> => {
    try {
      const value = await orca.settings.get(key)
      return typeof value === 'string' && value.trim() ? value.trim() : null
    } catch {
      return null
    }
  }
  const openLocation = async (): Promise<OpenLocation> => ((await setting('openLocation')) === 'repo' ? 'repo' : 'current')
  const multiMrBehavior = async (): Promise<MultiMrBehavior> => ((await setting('multiMrBehavior')) === 'tabs' ? 'tabs' : 'hub')
  /** Where an MR that comes from outside (a pasted or copied link) opens. */
  const linkPrefer = async (): Promise<'repo' | 'focused'> => ((await openLocation()) === 'repo' ? 'repo' : 'focused')
  const glab = async () => resolve('glab', await setting('glabPath'))
  const git = async () => resolve('git', null)
  /** Where a bare `group/project!12` lives: the `defaultHost` setting, else the focused workspace's remote. */
  const defaultHost = async (): Promise<string | undefined> => {
    const configured = await setting('defaultHost')
    if (configured) return configured
    const row = await repos.focused().catch(() => null)
    const ref = row && isLocal(row) ? await repos.remoteOf(row.path).catch(() => null) : null
    return ref?.host
  }
  const vendored = { search: rememberMisses(findVendoredExe) }
  const resolveAgent = async (agent: AgentId) => {
    const how = AGENT_LOOKUP[agent]
    return resolve(AGENTS[agent].bin, how ? await setting(how.setting) : null, how?.vendored ? vendored : undefined)
  }

  const gitlab = new GitLab({ run: deps.run, glab, defaultHost: () => setting('defaultHost'), sleep: deps.sleep })
  const repos = new Repos({ orca, run: deps.run, git })
  const catalogs = new Catalogs({ run: deps.run, resolve: resolveAgent })
  const chat = new ChatManager({
    orca,
    spawn: deps.spawn,
    resolve: resolveAgent,
    model: () => setting('chatModel'),
    catalog: async (agent) => catalogs.cached(agent) ?? (await catalogs.list(agent)).models,
    flushMs: deps.flushMs,
    uploadsRoot: deps.uploadsRoot
  })

  /** Cache key of an MR: GitLab paths are not case-sensitive, so `Acme/Web` and `acme/web` are one MR. */
  const cacheKey = (ref: RepoRef, number: number) => mrKey(repoSlug(ref), number).toLowerCase()
  const mrCache = new Map<string, { at: number; mr: MrDetail }>()
  const diffCache = new Map<string, { at: number; files: DiffFileWire[] }>()

  const loadMr = async (ref: RepoRef, number: number, maxAge = MR_TTL_MS, signal?: AbortSignal) => {
    const key = cacheKey(ref, number)
    const hit = mrCache.get(key)
    if (hit && Date.now() - hit.at < maxAge) return hit.mr
    const mr = await gitlab.getMr(ref, number, signal)
    // shortcut: threads are flagged outdated only when the diff is already loaded (the diff view
    // places them by its own hunks either way); load it here if the flag is needed on first open.
    const diff = diffCache.get(key)
    if (diff && Date.now() - diff.at < DIFF_TTL_MS) markOutdated(mr.threads, diff.files)
    mrCache.set(key, { at: Date.now(), mr })
    return mr
  }

  const summaryCache = new Map<string, { at: number; mr: MrSummary }>()
  /** An MR's row in the Batch Hub when one was read lately (a row has line counts, an open MR does
   *  not), else the MR itself if it is cached anyway; null means ask GitLab. */
  const cachedSummary = (ref: RepoRef, number: number, maxAge: number): MrSummary | null => {
    const key = cacheKey(ref, number)
    const row = summaryCache.get(key)
    if (row && Date.now() - row.at < maxAge) return row.mr
    const full = mrCache.get(key)
    return full && Date.now() - full.at < maxAge ? full.mr : null
  }

  const loadDiff = async (ref: RepoRef, number: number, maxAge = DIFF_TTL_MS, signal?: AbortSignal, commit?: string) => {
    const key = commit ? `${cacheKey(ref, number)}@${commit}` : cacheKey(ref, number)
    const hit = diffCache.get(key)
    if (hit && Date.now() - hit.at < maxAge) return hit.files
    const { text, cut } = commit ? await gitlab.commitDiff(ref, commit, signal) : await gitlab.diff(ref, number, signal)
    const files: DiffFileWire[] = parseDiff(text).map((f) => ({
      path: f.path,
      oldPath: f.oldPath,
      status: f.status,
      binary: f.binary,
      additions: f.additions,
      deletions: f.deletions,
      patch: f.patch,
      // GitLab sent no hunks for these (too large, collapsed or generated): the frame says so.
      ...(cut.includes(f.path) ? { truncated: true } : {})
    }))
    diffCache.set(key, { at: Date.now(), files })
    return files
  }

  // The user's own login is the only token source: `glab config get token --host <host>`.
  const media = new Media({
    token: async (host) => {
      // `glab config get token` answers for any host name, so only a host the user is logged in to gets asked.
      await gitlab.assertHost(host)
      return (await deps.run(await glab(), ['config', 'get', 'token', '--host', host], { timeoutMs: 10_000 })).stdout
    },
    ...deps.media
  })
  const mediaFail = (error: unknown): never => {
    if (error instanceof MediaError) fail(error.code, error.message)
    throw error
  }

  /** The commit a diff's "before" side is at: the MR's `diff_refs.base_sha`, or a commit's parent. */
  const diffBases = new Map<string, Promise<string | null>>()
  const diffBase = (ref: RepoRef, mr: MrDetail, commit: string | undefined, signal?: AbortSignal): Promise<string | null> => {
    if (!commit) return Promise.resolve(mr.baseRefOid || null)
    const key = `${repoSlug(ref)}@${commit}^`
    let hit = diffBases.get(key)
    if (!hit) {
      const lookup = gitlab.parentOf(ref, commit, signal).catch(() => null)
      hit = lookup
      diffBases.set(key, lookup)
      void lookup.then((sha) => {
        if (!sha) diffBases.delete(key)
      })
    }
    return hit
  }

  /** A changed image at a commit, as a data URL (or too large to send). */
  const imageAt = async (ref: RepoRef, path: string, sha: string, signal?: AbortSignal): Promise<ImagePayload> => {
    const key = `blob:${repoSlug(ref)}@${sha}:${path}`
    const hit = media.cached(key)
    if (hit) return hit
    const blob = await gitlab.blobAt(ref, path, sha, signal)
    if (!blob) fail('not_found', t('w.imageMissing', { path }))
    const mime = mimeForPath(path) ?? 'image/png'
    let payload: ImagePayload
    if (blob.size > media.maxBytes || !blob.base64) payload = { tooLarge: true, sizeBytes: blob.size || null }
    else {
      const bytes = Buffer.from(blob.base64, 'base64')
      payload =
        bytes.length > media.maxBytes
          ? { tooLarge: true, sizeBytes: bytes.length }
          : { dataUrl: `data:${mime};base64,${bytes.toString('base64')}`, mime, sizeBytes: bytes.length }
    }
    media.store(key, payload)
    return payload
  }

  const rg = () => resolve('rg', null).catch(() => null)

  /** Go to Definition: a local checkout of the repo first, then the MR's files on GitLab. */
  const definition = async (
    ref: RepoRef,
    number: number,
    req: { symbol: string; path: string; lineText: string },
    shas: { side: 'LEFT' | 'RIGHT'; baseOid?: string; headOid?: string; commit?: string },
    signal?: AbortSignal
  ): Promise<DefinitionResult> => {
    const mr = await loadMr(ref, number, MR_TTL_MS, signal).catch(() => null)
    let workspaceId: string | null = null
    let local: Awaited<ReturnType<typeof findDefinitions>> | null = null
    const workspaces = await repos.workspacesFor(ref, mr?.headRefName).catch(() => [])
    const first = workspaces[0]
    const dir = first ? await repos.pathOf(first.workspaceId).catch(() => null) : null
    if (first && dir) {
      workspaceId = first.workspaceId
      local = await findDefinitions(req, new LocalSource(dir, { run: deps.run, rg })).catch(() => null)
      if (local?.declared) return { symbol: req.symbol, matches: local.matches, workspaceId, source: 'local' }
    }
    const sha = shas.side === 'LEFT' && shas.baseOid ? shas.baseOid : shas.commit ?? shas.headOid ?? mr?.headRefOid
    if (sha) {
      const files = await loadDiff(ref, number, DIFF_TTL_MS, signal, shas.commit).catch(() => [] as DiffFileWire[])
      const remote = await findDefinitions(
        req,
        new RemoteSource({
          fileAt: async (path) => {
            const text = await gitlab.fileAt(ref, path, sha, signal)
            return text.length > DEFINITION_FILE_MAX ? null : text
          },
          mrFiles: files.filter((f) => f.status !== 'deleted').map((f) => ({ path: f.path, patch: f.patch })),
          searchCode: (symbol) => gitlab.searchCode(ref, symbol, signal)
        })
      ).catch(() => null)
      if (remote && remote.matches.length && (remote.declared || !local?.matches.length)) {
        return { symbol: req.symbol, matches: remote.matches, workspaceId, source: 'remote', sha }
      }
    }
    if (local?.matches.length) return { symbol: req.symbol, matches: local.matches, workspaceId, source: 'local' }
    return { symbol: req.symbol, matches: [], workspaceId, source: 'none' }
  }

  const shaOf = (value: unknown): string | undefined =>
    typeof value === 'string' && SHA_RE.test(value) ? value : undefined

  const invalidate = (ref: RepoRef, number: number) => {
    mrCache.delete(cacheKey(ref, number))
    summaryCache.delete(cacheKey(ref, number)) // the hub's row must show the merge or approval
  }

  const notify = (title: string, body?: string) => {
    void orca.host.call('notifications.show', body ? { title, body } : { title }).catch(() => undefined)
  }

  /** The local workspace a tab goes to. `prefer` says which comes first: one of `ref`'s repo, or
   *  the focused (active) one; the other, then the first local workspace, are fallbacks. */
  const pickTarget = async (ref: RepoRef | null, prefer: 'repo' | 'focused') => {
    const listed = await repos.listWorkspaces()
    const focused = await repos.focused(listed).catch(() => null)
    const rows = focused && !listed.some((r) => r.id === focused.id) ? [...listed, focused] : listed
    let repoIds = new Set<string>()
    if (ref && !(prefer === 'focused' && focused && isLocal(focused))) {
      const local = rows.filter(isLocal)
      const remotes = await Promise.all(local.map((r) => repos.remoteOf(r.path)))
      repoIds = new Set(local.filter((_, i) => sameRepo(remotes[i], ref)).map((r) => r.id))
    }
    return { pick: pickWorkspace({ rows, repoIds, focusedId: focused?.id ?? null, prefer }), focused }
  }

  /** Opens a written pointer file in its workspace, showing that workspace first. */
  const showPointer = async (
    row: WorkspaceRow,
    focused: WorkspaceRow | null,
    relPath: string,
    via: PickReason
  ): Promise<OpenTabResult> => {
    if (focused?.id !== row.id) {
      // Show the workspace that gets the tab, so the tab is not opened out of sight.
      await orca.host.call('workspace.open', { workspaceId: row.id }).catch(() => undefined)
    }
    try {
      // Orca takes a path relative to the workspace (an absolute one is refused).
      await orca.host.call('editor.open', { workspaceId: row.id, path: relPath })
    } catch (error) {
      return { opened: false, reason: t('w.tabFailed', { error: (error as Error).message }), path: relPath }
    }
    return { opened: true, path: relPath, workspaceId: row.id, via }
  }

  /** Writes the MR's pointer file in a local workspace and opens it in an MR Review tab. The tab's
   *  workspace only decides where it shows: the chat and Go to Definition still use a local
   *  checkout of the MR's repo, wherever the tab is. */
  const openMrTab = async (
    ref: RepoRef,
    number: number,
    extra: { title?: string; url?: string; prefer: 'repo' | 'focused' }
  ): Promise<OpenTabResult> => {
    const { pick, focused } = await pickTarget(ref, extra.prefer)
    if (!pick) return { opened: false, noWorkspace: true, reason: t('w.noLocalWorkspace') }
    const gitBin = await git().catch(() => null)
    const pointer = await writePointer({
      run: deps.run,
      git: gitBin,
      workspacePath: pick.row.path,
      ref,
      number,
      title: extra.title?.slice(0, 300),
      url: extra.url && /^https:\/\//.test(extra.url) ? extra.url : undefined
    })
    return showPointer(pick.row, focused, pointer.relPath, pick.reason)
  }

  const storedBatch = async (id: string): Promise<StoredBatch | null> => {
    const raw = (await orca.storage.get(batchKey(id)).catch(() => null)) as Partial<StoredBatch> | null
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.mrs)) return null
    return { mrs: cleanBatchMrs(raw.mrs), title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 200) : null, at: Number(raw.at) || 0 }
  }

  const saveBatch = async (id: string, mrs: BatchMr[], title: string | null): Promise<StoredBatch> => {
    const value: StoredBatch = { mrs: cleanBatchMrs(mrs), title: title?.trim().slice(0, 200) || null, at: Date.now() }
    await orca.storage.set(batchKey(id), value as unknown as never)
    return value
  }

  /** Writes a group's pointer file and opens the Batch Hub in a tab. */
  const openBatchTab = async (found: MrRefMatch[], prefer: 'repo' | 'focused', title?: string): Promise<OpenManyResult> => {
    const mrs = cleanBatchMrs(found.map((f) => batchMrOf(f.ref, f.number)))
    const id = batchIdFor(mrs)
    const { pick, focused } = await pickTarget(found[0]?.ref ?? null, prefer)
    if (!pick) return { opened: false, kind: 'hub', count: mrs.length, noWorkspace: true, reason: t('w.noLocalWorkspace') }
    // A new paste of the same links starts from what was pasted, keeping a title given in the hub.
    const before = await storedBatch(id)
    await saveBatch(id, mrs, title ?? before?.title ?? null).catch(() => undefined)
    const pointer = await writeBatchPointer({
      run: deps.run,
      git: await git().catch(() => null),
      workspacePath: pick.row.path,
      id,
      mrs,
      ...(title ? { title } : {})
    })
    const out = await showPointer(pick.row, focused, pointer.relPath, pick.reason)
    if (!out.opened) return { opened: false, kind: 'hub', count: mrs.length, reason: out.reason, ...(out.path ? { path: out.path } : {}) }
    return { opened: true, kind: 'hub', count: mrs.length, path: out.path, workspaceId: out.workspaceId }
  }

  /** Several MRs: one opens directly; more open a Batch Hub or a tab each (`multiMrBehavior`, or
   *  `mode` when the hub's "Open all tabs" asks), at most `MAX_BATCH_TABS` tabs. */
  const openMany = async (found: MrRefMatch[], options: { mode?: 'auto' | 'hub' | 'tabs'; title?: string } = {}): Promise<OpenManyResult> => {
    if (found.length === 0) return { opened: false, kind: 'mr', count: 0, reason: t('w.clipboardNoMr') }
    const prefer = await linkPrefer()
    for (const f of found) void repos.remember(repoSlug(f.ref)).catch(() => undefined)
    if (found.length === 1) {
      const out = await openMrTab(found[0].ref, found[0].number, { prefer })
      if (out.opened) return { opened: true, kind: 'mr', count: 1, path: out.path, workspaceId: out.workspaceId }
      return { opened: false, kind: 'mr', count: 1, reason: out.reason, ...(out.noWorkspace ? { noWorkspace: true } : {}) }
    }
    const mode = !options.mode || options.mode === 'auto' ? await multiMrBehavior() : options.mode
    if (mode === 'hub') return openBatchTab(found, prefer, options.title)
    const list = found.slice(0, MAX_BATCH_TABS)
    let opened = 0
    let last: OpenTabResult | null = null
    // One at a time: each tab may switch workspaces, and Orca opens them in this order.
    for (const f of list) {
      last = await openMrTab(f.ref, f.number, { prefer }).catch((error): OpenTabResult => ({ opened: false, reason: (error as Error).message }))
      if (last.opened) opened++
      else if (last.noWorkspace) break
    }
    const skipped = found.length - list.length
    return {
      opened: opened > 0,
      kind: 'tabs',
      count: opened,
      ...(skipped > 0 ? { skipped } : {}),
      ...(opened === 0 && last && !last.opened ? { reason: last.reason, ...(last.noWorkspace ? { noWorkspace: true } : {}) } : {})
    }
  }

  /** Every MR of a group with its diff, for the group chat (cached a few minutes, like one MR's). */
  const batchEntries = async (mrs: BatchMr[]): Promise<BatchEntry[]> => {
    const results = await mapLimit(mrs, BATCH_CONCURRENCY, async (p) => {
      const ref = batchMrRef(p)
      const [mr, files] = await Promise.all([loadMr(ref, p.number, 5 * 60_000), loadDiff(ref, p.number, 5 * 60_000).catch(() => null)])
      return { mr, files }
    })
    return results.map((r, i) => ({
      slug: batchMrSlug(mrs[i]),
      number: mrs[i].number,
      mr: 'value' in r ? r.value.mr : null,
      files: 'value' in r ? r.value.files : null,
      ...('error' in r ? { error: r.error.message } : {})
    }))
  }

  /** A local checkout for each repo of the group that has one (in group order): the first is where
   *  the chat runs, the rest it may read too. */
  const batchCheckouts = async (entries: BatchEntry[]): Promise<{ slug: string; dir: string }[]> => {
    const seen = new Set<string>()
    const firsts = entries.filter((e) => !seen.has(e.slug.toLowerCase()) && seen.add(e.slug.toLowerCase()))
    const found = await Promise.all(
      firsts.map(async (e) => {
        const ref = parseRepoSlug(e.slug)
        if (!ref) return null
        const [ws] = await repos.workspacesFor(ref, e.mr?.headRefName).catch(() => [])
        const dir = ws ? await repos.pathOf(ws.workspaceId).catch(() => null) : null
        return dir ? { slug: e.slug, dir } : null
      })
    )
    return found.filter((c): c is { slug: string; dir: string } => c !== null)
  }

  /** With no local workspace there is no tab to open: hand the MR to the panel, now if it is
   *  open and the next time it opens otherwise. */
  const handToPanel = async (slug: string, number: number) => {
    orca.panels.post('mr.open', { repo: slug, number })
    await orca.storage.set(PENDING_OPEN_KEY, { repo: slug, number, at: Date.now() }).catch(() => undefined)
  }

  // ---------------------------------------------------------------- status bar: the branch's MR

  const branchMrs = new BranchMrs({ gitlab })
  const statusOn = deps.statusBar !== false && orca.host.has('statusBar.update')
  let statusSeq = 0
  let lastStatus = ''
  let showingMr = false
  let statusTimer: ReturnType<typeof setTimeout> | null = null

  const applyStatus = async (mr: BranchMr | null) => {
    if (!statusOn) return
    const update = statusUpdate(mr)
    showingMr = update.visible
    const key = JSON.stringify(update)
    if (key === lastStatus) return
    lastStatus = key
    try {
      await orca.host.call('statusBar.update', update)
    } catch (error) {
      lastStatus = ''
      orca.log(`statusBar.update failed: ${(error as Error).message}`)
    }
  }

  /** Looks up the focused workspace's branch and shows its open MR, or hides the item. */
  const refreshStatus = async () => {
    if (!statusOn) return
    const seq = ++statusSeq
    let mr: BranchMr | null = null
    try {
      const row = await repos.focused()
      const branch = usableBranch(row?.branch)
      const ref = row && branch && isLocal(row) ? await repos.remoteOf(row.path) : null
      if (row && branch && ref) mr = await branchMrs.lookup(row.id, ref, branch)
    } catch (error) {
      // A host the user is not logged in to is just "no MR": the item hides, nothing is said.
      if (!(error instanceof HostRefusedError)) orca.log(`status bar lookup failed: ${(error as Error).message}`)
    }
    if (seq !== statusSeq) return // a newer refresh owns the item
    await applyStatus(mr)
  }

  const scheduleStatus = () => {
    if (!statusOn) return
    if (statusTimer) clearTimeout(statusTimer)
    statusTimer = setTimeout(() => {
      statusTimer = null
      void refreshStatus()
    }, deps.statusDelayMs ?? 300)
  }

  const statusPoll = statusOn
    ? setInterval(() => {
        if (showingMr) void refreshStatus()
      }, STATUS_POLL_MS)
    : null
  ;(statusPoll as unknown as { unref?: () => void } | null)?.unref?.()

  // ---------------------------------------------------------------- commands

  /** The MR links on the clipboard, or why there are none. Only the parsed links leave here. */
  const clipboardMr = async (): Promise<
    { found: MrRefMatch; all: MrRefMatch[] } | { found: null; title: string; body: string; reason: string }
  > => {
    let text: string
    try {
      text = await readClipboard(deps.run, deps.platform ?? process.platform, process.env)
    } catch (error) {
      const message = (error as Error).message
      return { found: null, title: t('w.clipboardReadTitle'), body: message, reason: message }
    }
    // Only a bare `group/project!12` needs a host; asking git for one costs a process.
    const all = extractMrRefs(text, /!\d/.test(text) ? await defaultHost() : undefined)
    if (all.length > 0) return { found: all[0], all }
    return {
      found: null,
      title: t('w.clipboardNoMrTitle'),
      body: t('w.clipboardNoMrBody'),
      reason: t('w.clipboardNoMr')
    }
  }

  const openFromClipboard = async (): Promise<string> => {
    const clip = await clipboardMr()
    if (!clip.found) {
      notify(clip.title, clip.body)
      return clip.reason
    }
    const found = clip.found
    const slug = repoSlug(found.ref)
    const label = `${slug}!${found.number}`
    if (clip.all.length > 1) return reportMany(await openMany(clip.all).catch((error): OpenManyResult => ({ opened: false, kind: 'hub', count: 0, reason: (error as Error).message })), clip.all)
    void repos.remember(slug).catch(() => undefined)
    const out = await openMrTab(found.ref, found.number, { prefer: await linkPrefer() }).catch(
      (error): OpenTabResult => ({ opened: false, reason: (error as Error).message })
    )
    if (out.opened) return t('w.opened', { mr: label })
    if (out.noWorkspace) {
      await handToPanel(slug, found.number)
      notify(t('w.noWorkspaceTitle'), t('w.noWorkspaceBody', { mr: label }))
      return out.reason
    }
    notify(t('w.openFailedTitle', { mr: label }), out.reason)
    return out.reason
  }

  /** What a command says after opening several MRs (and the notifications it shows). */
  const reportMany = async (out: OpenManyResult, all: MrRefMatch[]): Promise<string> => {
    if (out.skipped) notify(t('w.tabsCappedTitle', { max: MAX_BATCH_TABS }), t('w.tabsCappedBody', { count: out.skipped }))
    if (out.opened) return out.kind === 'hub' ? t('w.openedBatch', { count: out.count }) : t('w.openedTabs', { count: out.count })
    if (out.noWorkspace) {
      await handToPanel(repoSlug(all[0].ref), all[0].number)
      notify(t('w.noWorkspaceTitle'), t('w.noWorkspaceBatchBody', { count: all.length }))
      return out.reason ?? t('w.noLocalWorkspace')
    }
    const reason = out.reason ?? t('w.unknownError')
    notify(t('w.openBatchFailedTitle', { count: all.length }), reason)
    return reason
  }

  const openCurrentBranch = async (): Promise<string> => {
    const fail = (title: string, body: string) => {
      notify(title, body)
      return `${title}. ${body}`
    }
    const row = await repos.focused().catch(() => null)
    if (!row) return fail(t('w.noActiveTitle'), t('w.noActiveBody'))
    if (!isLocal(row)) return fail(t('w.notLocalTitle'), t('w.notLocalBody'))
    const branch = usableBranch(row.branch)
    if (!branch) return fail(t('w.noBranchTitle'), t('w.noBranchBody', { name: row.name }))
    const ref = await repos.remoteOf(row.path)
    if (!ref) return fail(t('w.noRemoteTitle'), t('w.noRemoteBody', { name: row.name }))
    const slug = repoSlug(ref)
    let mr: BranchMr | null
    try {
      gitlab.forget(ref.host)
      mr = await branchMrs.lookup(row.id, ref, branch, true)
    } catch (error) {
      return fail(t('w.lookupFailedTitle'), (error as Error).message)
    }
    statusSeq++ // this answer is fresher than any lookup still running
    await applyStatus(mr)
    if (!mr) return fail(t('w.noMrTitle', { branch }), t('w.noMrBody', { repo: slug }))
    const out = await openMrTab(ref, mr.number, { title: mr.title, url: mr.url, prefer: 'focused' }).catch(
      (error): OpenTabResult => ({ opened: false, reason: (error as Error).message })
    )
    if (out.opened) return t('w.opened', { mr: `${slug}!${mr.number}` })
    return fail(t('w.openFailedTitle', { mr: `${slug}!${mr.number}` }), out.reason)
  }

  const disposables = [
    orca.panels.handle('app.locale', async (input) => {
      const locale = typeof input?.locale === 'string' ? input.locale.trim().slice(0, 64) : ''
      if (!locale) return { lang: lang() }
      localeReported = true
      const next = resolveLang(locale)
      if (next !== lang()) {
        setLang(next)
        lastStatus = '' // the status bar tooltip is worded in the old language
        scheduleStatus()
      }
      void orca.storage.set(LOCALE_KEY, locale).catch(() => undefined)
      return { lang: next }
    }),

    // The panel's clipboard button: the panel opens the MR itself and shows its own messages.
    orca.panels.handle('clipboard.mrRef', async () => {
      const clip = await clipboardMr()
      if (!clip.found) return { mr: null, reason: `${clip.title}. ${clip.body}` }
      const mr = { repo: repoSlug(clip.found.ref), number: clip.found.number }
      if (clip.all.length < 2) return { mr }
      return { mr, mrs: clip.all.map((f) => ({ repo: repoSlug(f.ref), number: f.number })) }
    }),
    orca.panels.handle('repo.context', async () => {
      const ctx = await repos.context(async () => null)
      const host = await defaultHost()
      try {
        await glab()
      } catch (error) {
        return { ...ctx, ...(host ? { defaultHost: host } : {}), glabError: (error as Error).message }
      }
      return { ...ctx, ...(host ? { defaultHost: host } : {}), viewer: host ? await gitlab.viewer({ host }) : null }
    }),

    orca.panels.handle('repo.remember', async (input) => {
      const ref = refOf(input)
      await repos.remember(repoSlug(ref))
      const ctx = await repos.context(async () => null)
      return { options: ctx.options }
    }),

    orca.panels.handle('mr.list', async (input, { signal }) => {
      const ref = refOf(input)
      gitlab.forget(ref.host)
      const state = input.state === 'closed' || input.state === 'all' ? input.state : 'open'
      const mrs = await gitlab.listMrs(ref, state, { search: input.search, limit: input.limit, signal })
      return { mrs }
    }),

    orca.panels.handle('mr.get', async (input, { signal }) => {
      const ref = refOf(input)
      const number = numberOf(input)
      gitlab.forget(ref.host)
      return loadMr(ref, number, 0, signal)
    }),

    orca.panels.handle('mr.diff', async (input, { signal }) => {
      const ref = refOf(input)
      const number = numberOf(input)
      const commit = input.commit === undefined || input.commit === '' ? undefined : input.commit
      if (commit !== undefined && (typeof commit !== 'string' || !SHA_RE.test(commit))) fail('invalid_params', t('w.badCommit'))
      const cursor = typeof input.cursor === 'number' && input.cursor > 0 ? Math.floor(input.cursor) : 0
      // The first page refetches when asked (or stale); later pages read the same snapshot.
      // A commit's diff never changes, so it is kept for the worker's life.
      const ttl = commit ? Number.POSITIVE_INFINITY : DIFF_TTL_MS
      const maxAge = cursor === 0 && input.refresh ? 0 : cursor === 0 ? ttl : Number.POSITIVE_INFINITY
      const files = await loadDiff(ref, number, maxAge, signal, commit)
      return diffPage(files, cursor)
    }),

    orca.panels.handle('mr.file', async (input, { signal }) => {
      const ref = refOf(input)
      if (typeof input.ref !== 'string' || !SHA_RE.test(input.ref)) fail('invalid_params', t('w.badCommit'))
      if (typeof input.path !== 'string' || !contentsPath(input.path)) fail('invalid_params', t('w.badFile'))
      const text = await gitlab.fileAt(ref, input.path, input.ref, signal)
      return text.length > FILE_MAX_CHARS
        ? { text: text.slice(0, FILE_MAX_CHARS), truncated: true }
        : { text, truncated: false }
    }),

    orca.panels.handle('media.fetchImage', async (input) => media.fetchImage(input?.url, input?.repo).catch(mediaFail)),

    orca.panels.handle('mr.imageDiff', async (input, { signal }) => {
      const ref = refOf(input)
      const number = numberOf(input)
      if (typeof input.path !== 'string' || !contentsPath(input.path) || !IMAGE_FILE_RE.test(input.path)) {
        fail('invalid_params', t('w.badFile'))
      }
      if (input.side !== 'before' && input.side !== 'after') fail('invalid_params', t('w.badSide'))
      const commit = input.commit === undefined || input.commit === '' ? undefined : input.commit
      if (commit !== undefined && (typeof commit !== 'string' || !SHA_RE.test(commit))) fail('invalid_params', t('w.badCommit'))
      const mr = await loadMr(ref, number, MR_TTL_MS, signal)
      const sha = input.side === 'after' ? commit ?? mr.headRefOid : await diffBase(ref, mr, commit, signal)
      if (!sha) fail('not_found', t('w.imageNoBase'))
      return imageAt(ref, input.path, sha, signal)
    }),

    orca.panels.handle('code.definition', async (input, { signal }) => {
      const ref = refOf(input)
      const number = numberOf(input)
      if (!isLookupSymbol(input.symbol)) fail('invalid_params', t('w.badSymbol'))
      if (typeof input.path !== 'string' || !contentsPath(input.path)) fail('invalid_params', t('w.badFile'))
      const lineText = typeof input.lineText === 'string' ? input.lineText.slice(0, 2000) : ''
      return definition(
        ref,
        number,
        { symbol: input.symbol, path: input.path, lineText },
        { side: input.side === 'LEFT' ? 'LEFT' : 'RIGHT', baseOid: shaOf(input.baseOid), headOid: shaOf(input.headOid), commit: shaOf(input.commit) },
        signal
      )
    }),

    orca.panels.handle('code.open', async (input) => {
      if (typeof input.workspaceId !== 'string' || !input.workspaceId) fail('invalid_params', t('w.noWorkspaceFile'))
      if (typeof input.path !== 'string' || !contentsPath(input.path)) fail('invalid_params', t('w.badFile'))
      // Only a listed local workspace, and only a file that is in it.
      const row = (await repos.listWorkspaces()).find((r) => r.id === input.workspaceId)
      if (!row || !isLocal(row)) fail('not_found', t('w.noWorkspaceFile'))
      if (!(await new LocalSource(row.path, { run: deps.run, rg }).exists(input.path))) {
        fail('not_found', t('w.fileNotLocal', { path: input.path }))
      }
      // `editor.open` only opens the tab: a workspace that is not the one on screen (the MR's
      // checkout is often another worktree) must be shown first, or the tab opens out of sight.
      const focused = await repos.focused().catch(() => null)
      if (focused?.id !== row.id) await orca.host.call('workspace.open', { workspaceId: row.id }).catch(() => undefined)
      // Orca takes only a path relative to the workspace (an absolute one is refused).
      await orca.host.call('editor.open', { workspaceId: row.id, path: input.path })
      return { opened: true }
    }),

    orca.panels.handle('code.file', async (input, { signal }) => {
      const ref = refOf(input)
      if (typeof input.path !== 'string' || !contentsPath(input.path)) fail('invalid_params', t('w.badFile'))
      let text: string | null
      if (input.workspaceId !== undefined && input.workspaceId !== null && input.workspaceId !== '') {
        if (typeof input.workspaceId !== 'string') fail('invalid_params', t('w.noWorkspaceFile'))
        // Same rule as code.open: only a listed local workspace, only a file inside it.
        const row = (await repos.listWorkspaces()).find((r) => r.id === input.workspaceId)
        if (!row || !isLocal(row)) fail('not_found', t('w.noWorkspaceFile'))
        text = await new LocalSource(row.path, { run: deps.run, rg }).read(input.path)
        if (text === null) fail('not_found', t('w.fileNotLocal', { path: input.path }))
      } else {
        const sha = shaOf(input.sha)
        if (!sha) fail('invalid_params', t('w.badCommit'))
        text = await gitlab.fileAt(ref, input.path, sha, signal)
      }
      return text.length > FILE_MAX_CHARS ? { text: text.slice(0, FILE_MAX_CHARS), truncated: true } : { text, truncated: false }
    }),

    orca.panels.handle('mr.merge', async (input, { signal }) => {
      const ref = refOf(input)
      const number = numberOf(input)
      const headOid = typeof input.headOid === 'string' && SHA_RE.test(input.headOid) ? input.headOid : fail('invalid_params', t('w.missingCommit'))
      const subject = oneLine(input.subject, 250)
      const body = typeof input.body === 'string' ? input.body.trim().slice(0, 65_000) : ''
      const message = subject !== undefined || body ? [subject, body].filter(Boolean).join('\n\n') : undefined
      await gitlab.merge(ref, number, { squash: input.squash === true, deleteBranch: Boolean(input.deleteBranch), message, headOid }, signal)
      invalidate(ref, number)
      diffCache.delete(cacheKey(ref, number))
      notify(t('w.merged'), mrKey(repoSlug(ref), number))
      // GitLab may take a moment to report merged; the frame refreshes again if it still says opened.
      const mr = await loadMr(ref, number, 0, signal).catch(() => null)
      return { ok: true as const, mr }
    }),

    orca.panels.handle('mr.rebase', async (input, { signal }) => {
      const ref = refOf(input)
      const number = numberOf(input)
      await gitlab.rebase(ref, number, signal)
      invalidate(ref, number)
      diffCache.delete(cacheKey(ref, number))
      return { ok: true as const, mr: await loadMr(ref, number, 0, signal).catch(() => null) }
    }),

    orca.panels.handle('mr.comment', async (input) => {
      const ref = refOf(input)
      const number = numberOf(input)
      const url = await gitlab.comment(ref, number, textOf(input.body, 'comment'))
      invalidate(ref, number)
      return { ok: true as const, url }
    }),

    orca.panels.handle('mr.inlineComment', async (input) => {
      const ref = refOf(input)
      const number = numberOf(input)
      const comment = validComment(input.comment)
      if (typeof input.commitId !== 'string' || !SHA_RE.test(input.commitId)) fail('invalid_params', t('w.missingCommit'))
      const url = await gitlab.inlineComment(ref, number, input.commitId, comment)
      invalidate(ref, number)
      return { ok: true as const, url }
    }),

    orca.panels.handle('mr.review', async (input) => {
      const ref = refOf(input)
      const number = numberOf(input)
      if (!REVIEW_EVENTS.includes(input.event)) fail('invalid_params', t('w.badReviewEvent'))
      const comments = (Array.isArray(input.comments) ? input.comments : []).map(validComment)
      const body = typeof input.body === 'string' ? input.body : ''
      if (input.event !== 'APPROVE' && !body.trim() && comments.length === 0) {
        fail('invalid_params', t('w.reviewEmpty'))
      }
      const commitId = typeof input.commitId === 'string' && SHA_RE.test(input.commitId) ? input.commitId : ''
      if ((comments.length > 0 || input.event === 'APPROVE') && !commitId) fail('invalid_params', t('w.missingCommit'))
      const expected = Number.isInteger(input.expectedExistingDrafts) && input.expectedExistingDrafts > 0 ? input.expectedExistingDrafts : 0
      const result = await gitlab.submitReview(ref, number, { commitId, event: input.event, body, comments, expectedExistingDrafts: expected })
      if (!result.ok) return result
      invalidate(ref, number)
      notify(t(input.event === 'APPROVE' ? 'w.reviewApproved' : 'w.reviewSent'), mrKey(repoSlug(ref), number))
      return result
    }),

    orca.panels.handle('mr.reply', async (input) => {
      const ref = refOf(input)
      const number = numberOf(input)
      if (typeof input.threadId !== 'string' || !input.threadId) fail('invalid_params', t('w.badThread'))
      const comment = await gitlab.reply(ref, number, input.threadId, textOf(input.body, 'reply'))
      invalidate(ref, number)
      return { ok: true as const, comment }
    }),

    orca.panels.handle('mr.resolve', async (input) => {
      const ref = refOf(input)
      const number = numberOf(input)
      if (typeof input.threadId !== 'string' || !input.threadId) fail('invalid_params', t('w.badThread'))
      const isResolved = await gitlab.setResolved(ref, number, input.threadId, Boolean(input.resolved))
      invalidate(ref, number)
      return { ok: true as const, isResolved }
    }),

    orca.panels.handle('mr.openEditor', async (input) => {
      const ref = refOf(input)
      const number = numberOf(input)
      const out = await openMrTab(ref, number, {
        title: typeof input.title === 'string' ? input.title : undefined,
        url: typeof input.url === 'string' ? input.url : undefined,
        // `repo` marks a pasted link: it opens where the `openLocation` setting says.
        prefer: input.prefer === 'repo' ? await linkPrefer() : 'focused'
      })
      if (!out.opened) return { opened: false, reason: out.reason, ...(out.path ? { path: out.path } : {}), ...(out.noWorkspace ? { noWorkspace: true } : {}) }
      return { opened: true, path: out.path, workspaceId: out.workspaceId }
    }),

    orca.panels.handle('mr.agentWorkspace', async (input) => {
      const ref = refOf(input)
      const list = await repos.workspacesFor(ref, typeof input.headRefName === 'string' ? input.headRefName : undefined)
      return { workspace: list[0] ?? null }
    }),

    orca.panels.handle('mr.launchAgent', async (input) => {
      const ref = refOf(input)
      const number = numberOf(input)
      const mr = await loadMr(ref, number)
      const [target] = await repos.workspacesFor(ref, mr.headRefName)
      if (!target) {
        fail('not_permitted', t('w.noAgentWorkspace', { repo: repoSlug(ref), branch: mr.headRefName }))
      }
      // The agent picked in the chat bar; Orca starts it with its own model settings, since
      // `agent.launch` takes no model or effort.
      const choice = validChoice(input.agent)
      const agent = choice ? AGENTS[choice.agent].orcaAgent : ((await setting('launchAgent')) ?? 'claude')
      const { terminalId } = await orca.host.call('agent.launch', {
        workspaceId: target.workspaceId,
        agent,
        prompt: launchPrompt({ slug: repoSlug(ref), number, mr, target, instructions: input.instructions })
      })
      const known = choice?.agent ?? (Object.values(AGENTS).find((a) => a.orcaAgent === agent)?.id ?? null)
      return {
        terminalId,
        workspaceId: target.workspaceId,
        workspaceName: target.name,
        agent: known,
        agentLabel: known ? AGENTS[known].label : agent
      }
    }),

    orca.panels.handle('mr.focusTerminal', async (input) => {
      if (typeof input.terminalId !== 'string' || !input.terminalId) fail('invalid_params', t('w.badTerminal'))
      return orca.host.call('terminal.focus', { terminalId: input.terminalId })
    }),

    orca.panels.handle('chat.history', async (input) => {
      const ref = refOf(input)
      const key = chatKey(repoSlug(ref), numberOf(input))
      return { ...(await chat.history(key)), runningRunId: chat.runningRunId(key) }
    }),

    orca.panels.handle('chat.send', async (input) => {
      const ref = refOf(input)
      const number = numberOf(input)
      const slug = repoSlug(ref)
      const text = textOf(input.text, 'message', 40_000)
      const attachments = validAttachments(input.attachments)
      if (input.selection && typeof input.selection === 'object') {
        attachments.push(...validAttachments([{ ...input.selection, kind: 'lines', endLine: input.selection.endLine }]))
      }
      const [mr, files] = await Promise.all([
        loadMr(ref, number).catch(() => null),
        loadDiff(ref, number, 5 * 60_000).catch(() => null)
      ])
      // Whole files the user tagged with @: their text at the MR head, when small enough.
      const fileTexts = new Map<string, string>()
      const tagged = attachments.filter((a) => a.kind === 'file').slice(0, 4)
      if (mr?.headRefOid && tagged.length > 0) {
        await Promise.all(
          tagged.map(async (a) => {
            const diffFile = files?.find((f) => f.path === a.path)
            if (diffFile?.status === 'deleted' || diffFile?.binary) return
            try {
              const content = await gitlab.fileAt(ref, a.path, mr.headRefOid)
              if (content.length <= 40_000) fileTexts.set(a.path, content)
            } catch {
              // Not on GitLab at that commit (or too big): the diff alone goes.
            }
          })
        )
      }
      // Run in a local checkout of the repo (the MR branch first) so the agent can read code.
      const [preferred] = await repos.workspacesFor(ref, mr?.headRefName).catch(() => [])
      const cwd = preferred ? await repos.pathOf(preferred.workspaceId) : null
      const key = chatKey(slug, number)
      const choice = validChoice(input.agent)
      if (input.agent && !choice) fail('invalid_params', t('w.badAgent'))
      const { runId, message, by } = await chat.send(
        key,
        text,
        attachments,
        { slug, number, mr, files, fileTexts, cwd, fallbackCwd: tmpdir() },
        choice
      )
      return { runId, key, message, by }
    }),

    orca.panels.handle('chat.agents', async (input) => ({ agents: await catalogs.agents(input?.refresh === true) })),

    orca.panels.handle('chat.models', async (input) => {
      if (!isAgentId(input?.agent)) fail('invalid_params', t('w.badAgent'))
      const list = await catalogs.list(input.agent, input.refresh === true)
      return {
        agent: list.agent,
        models: list.models.map(wireModel),
        efforts: [...AGENTS[list.agent].efforts],
        source: list.source,
        ...(list.error ? { error: list.error } : {})
      }
    }),

    orca.panels.handle('chat.cancel', async (input) => ({
      ok: typeof input.runId === 'string' ? chat.cancel(input.runId) : false
    })),

    orca.panels.handle('chat.status', async (input) => (typeof input.runId === 'string' ? chat.status(input.runId) : null)),

    orca.panels.handle('chat.clear', async (input) => {
      const ref = refOf(input)
      await chat.clear(chatKey(repoSlug(ref), numberOf(input)))
      return { ok: true as const }
    }),

    // ------------------------------------------------------------ MR groups (Batch Hub)

    // Several links pasted in the panel, or the hub's "Open all tabs".
    orca.panels.handle('batch.open', async (input) => {
      const found = wireMrs(input?.mrs)
      if (found.length === 0) fail('invalid_params', t('w.batchEmpty'))
      const mode = input.mode === 'hub' || input.mode === 'tabs' ? input.mode : 'auto'
      const out = await openMany(found, { mode, title: oneLine(input.title, 200) })
      if (out.skipped) notify(t('w.tabsCappedTitle', { max: MAX_BATCH_TABS }), t('w.tabsCappedBody', { count: out.skipped }))
      return out
    }),

    // The group as last edited in the hub; a new group starts from its pointer file.
    orca.panels.handle('batch.state', async (input) => {
      const id = batchIdOf(input)
      const stored = await storedBatch(id)
      if (stored) return { mrs: stored.mrs, title: stored.title }
      const mrs = cleanBatchMrs(input.mrs)
      const title = oneLine(input.title, 200) ?? null
      await saveBatch(id, mrs, title).catch(() => undefined)
      return { mrs, title }
    }),

    orca.panels.handle('batch.save', async (input) => {
      const id = batchIdOf(input)
      const saved = await saveBatch(id, cleanBatchMrs(input.mrs), typeof input.title === 'string' ? input.title : null)
      return { mrs: saved.mrs, title: saved.title }
    }),

    // Every MR's row: one GraphQL call per project, at most four at a time. Each row is posted
    // (`batch.item`) as soon as its call ends, so a slow or broken project only holds up its own rows.
    orca.panels.handle('batch.load', async (input, { signal }) => {
      const id = batchIdOf(input)
      const mrs = cleanBatchMrs(input.mrs)
      const maxAge = input.refresh ? 0 : MR_TTL_MS
      const itemOf = (p: BatchMr, result: RowResult): BatchItem => ({
        repo: batchMrSlug(p),
        number: p.number,
        ...('value' in result ? { mr: result.value } : { error: result.error.message || t('w.unknownError') })
      })
      const results: RowResult[] = new Array(mrs.length)
      const settle = (index: number, result: RowResult) => {
        results[index] = result
        orca.panels.post('batch.item', { id, index, item: itemOf(mrs[index], result) })
      }
      const ask: number[] = []
      mrs.forEach((p, i) => {
        const hit = cachedSummary(batchMrRef(p), p.number, maxAge)
        if (hit) settle(i, { value: hit })
        else ask.push(i)
      })
      await loadRows(
        ask.map((i) => mrs[i]),
        gitlab,
        (k, result) => {
          const i = ask[k]
          if ('value' in result) summaryCache.set(cacheKey(batchMrRef(mrs[i]), mrs[i].number), { at: Date.now(), mr: result.value })
          settle(i, result)
        },
        signal
      )
      return { items: results.map((r, i) => itemOf(mrs[i], r)) }
    }),

    orca.panels.handle('batch.chatHistory', async (input) => {
      const key = batchChatKey(batchIdOf(input))
      return { ...(await chat.history(key)), runningRunId: chat.runningRunId(key) }
    }),

    // The group's agent chat: every MR's context (trimmed), plus the full diff of MRs mentioned
    // with @host/group/project!n. It runs in a local checkout of one of the group's repos, when there is one.
    orca.panels.handle('batch.chatSend', async (input) => {
      const id = batchIdOf(input)
      const mrs = cleanBatchMrs(input.mrs)
      if (mrs.length === 0) fail('invalid_params', t('w.batchEmpty'))
      const text = textOf(input.text, 'message', 40_000)
      const choice = validChoice(input.agent)
      if (input.agent && !choice) fail('invalid_params', t('w.badAgent'))
      // MRs of the group mentioned with @, plus pasted or dropped images and text files.
      const attachments = validAttachments(input.attachments).filter((a) => isUpload(a) || (a.kind === 'file' && parseMention(a.path)))
      const entries = await batchEntries(mrs)
      const mentioned = new Set(attachments.filter((a) => a.kind === 'file').map((a) => a.path.toLowerCase()))
      const mentions = mentionContext(entries.filter((e) => mentioned.has(`${e.slug}!${e.number}`.toLowerCase())))
      const [first, ...others] = await batchCheckouts(entries)
      const cwd = first?.dir ?? null
      const key = batchChatKey(id)
      const { runId, message, by } = await chat.send(
        key,
        text,
        attachments,
        {
          slug: `batch:${id}`,
          number: 0,
          mr: null,
          files: null,
          cwd,
          extraDirs: others.map((o) => o.dir),
          fallbackCwd: tmpdir(),
          batch: { system: batchSystemPrompt(entries.length, Boolean(cwd), others), context: batchContext(entries), contextId: batchContextId(entries), mentions }
        },
        choice
      )
      return { runId, key, message, by }
    }),

    orca.panels.handle('batch.chatClear', async (input) => {
      await chat.clear(batchChatKey(batchIdOf(input)))
      return { ok: true as const }
    }),

    orca.commands.register('mr-review.openFromClipboard', () => openFromClipboard()),
    orca.commands.register('mr-review.openCurrentBranch', () => openCurrentBranch()),
    orca.events.on('workspace.changed', () => scheduleStatus())
  ]

  // The item starts as the manifest declares it; show the branch's MR (or hide it) right away.
  scheduleStatus()

  return {
    dispose() {
      chat.dispose()
      if (statusTimer) clearTimeout(statusTimer)
      if (statusPoll) clearInterval(statusPoll)
      for (const d of disposables) d.dispose()
    }
  }
}

let active: { dispose(): void } | null = null

export default function activate(orca: OrcaWorkerApi): void {
  active = activateWith(orca, { run: runFile, spawn: spawnFile })
}

export function deactivate(): void {
  active?.dispose()
  active = null
}

export { CommandError }
