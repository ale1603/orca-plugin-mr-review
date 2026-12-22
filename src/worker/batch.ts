// A group of MRs opened together (the Batch Hub): loading them a few at a time, and the context the
// group's agent chat gets (every MR, trimmed to fit). Pure, except `mapLimit`'s timing.
import type { DiffFileWire, MrDetail, MrSummary } from '../protocol.ts'
import { sizeText } from '../shared/diff.ts'
import { t } from '../shared/i18n.ts'
import { batchMrRef, type BatchMr } from '../shared/keys.ts'
import { ROW_IIDS_MAX } from './gitlab.ts'

/** How many `glab` calls (or MRs, for the group chat) run at once. */
export const BATCH_CONCURRENCY = 4
/** Most tabs "Open all as separate tabs" opens at once. */
export const MAX_BATCH_TABS = 10

/** Runs `fn` over `items`, at most `limit` at a time, answering results in `items` order. A
 *  rejected item answers its error instead of failing the others. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  onSettled?: (index: number, result: { value: R } | { error: Error }) => void
): Promise<({ value: R } | { error: Error })[]> {
  const out: ({ value: R } | { error: Error })[] = new Array(items.length)
  let next = 0
  const lane = async () => {
    while (next < items.length) {
      const i = next++
      let result: { value: R } | { error: Error }
      try {
        result = { value: await fn(items[i], i) }
      } catch (error) {
        result = { error: error instanceof Error ? error : new Error(String(error)) }
      }
      out[i] = result
      onSettled?.(i, result)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane))
  return out
}

export type { BatchItem } from '../protocol.ts'

// ------------------------------------------------------------------ rows

export type RowResult = { value: MrSummary } | { error: Error }

/** What the hub's rows are read with: `GitLab.rows` and `GitLab.summary`. */
export interface RowSource {
  rows(ref: { host: string; path: string }, numbers: number[], signal?: AbortSignal): Promise<Map<number, MrSummary> | null>
  summary(ref: { host: string; path: string }, number: number, signal?: AbortSignal): Promise<MrSummary>
}

/** The rows of `items`, one GraphQL call per project (and per `ROW_IIDS_MAX` MRs of a big one), at
 *  most `BATCH_CONCURRENCY` calls at a time. Each row is handed to `onRow` as soon as its call ends.
 *  An MR the answer leaves out, or a call that fails, is that row's error: nothing is asked again.
 *  Only a host that cannot run the query (`rows` answers null) is read MR by MR, under the same cap. */
export async function loadRows(
  items: readonly BatchMr[],
  source: RowSource,
  onRow: (index: number, result: RowResult) => void,
  signal?: AbortSignal
): Promise<RowResult[]> {
  const out: RowResult[] = new Array(items.length)
  const settle = (i: number, result: RowResult) => {
    out[i] = result
    onRow(i, result)
  }
  const projects = new Map<string, number[]>()
  items.forEach((p, i) => {
    const key = `${p.host}/${p.path}`.toLowerCase()
    projects.set(key, [...(projects.get(key) ?? []), i])
  })
  const calls: number[][] = []
  for (const indexes of projects.values()) {
    for (let from = 0; from < indexes.length; from += ROW_IIDS_MAX) calls.push(indexes.slice(from, from + ROW_IIDS_MAX))
  }
  const unsupported: number[] = []
  await mapLimit(calls, BATCH_CONCURRENCY, async (indexes) => {
    let rows: Map<number, MrSummary> | null
    try {
      rows = await source.rows(batchMrRef(items[indexes[0]]), indexes.map((i) => items[i].number), signal)
    } catch (error) {
      for (const i of indexes) settle(i, { error: error instanceof Error ? error : new Error(String(error)) })
      return
    }
    if (!rows) {
      unsupported.push(...indexes)
      return
    }
    for (const i of indexes) {
      const row = rows.get(items[i].number)
      settle(i, row ? { value: row } : { error: new Error(t('w.batchNotFound')) })
    }
  })
  await mapLimit(
    unsupported,
    BATCH_CONCURRENCY,
    (i) => source.summary(batchMrRef(items[i]), items[i].number, signal),
    (k, result) => settle(unsupported[k], result)
  )
  return out
}

// ------------------------------------------------------------------ chat context

/** The whole group's context stays under this, however many MRs it has. */
export const BATCH_CONTEXT_BUDGET = 90_000
const PER_MR_MAX = 24_000
const PER_MR_MIN = 2_500
const BODY_MAX = 1_500
const FILE_PATCH_MAX = 1_800
const FILES_LISTED = 60
/** An MR the user mentions with `@host/group/project!n` gets its full diff, up to this. */
export const MENTION_DIFF_BUDGET = 40_000
const MENTIONS_TOTAL = 90_000

export interface BatchEntry {
  slug: string
  number: number
  mr: MrDetail | null
  files: DiffFileWire[] | null
  error?: string
}

function cut(text: string, max: number, note = '…(truncated)'): string {
  return text.length > max ? `${text.slice(0, max)}\n${note}` : text
}

/** How to review, for the single-MR chat and the group chat: what to say first, severity,
 *  evidence and what to leave out. The repository's own REVIEW.md, when there is a checkout,
 *  adds its own rules. */
export function reviewGuidance(hasCheckout: boolean): string {
  return [
    'When you review: start with what the MR changes, then the findings. Give each finding a severity: Blocking (breaks behavior, leaks or loses data, breaks a contract, blocks a rollback), Important (a likely bug, a real risk in normal use or a broken team rule), Minor, or Nit (at most five).',
    'Quote the file and line for every Blocking or Important finding, checked in code you can read; what you cannot confirm is a question, not a defect.',
    'Skip what a linter, the compiler or CI already catches, generated files, and code the MR does not touch (mention that apart, at most three). Few precise, short comments beat many; do not repeat what the MR discussion already says or raise again what the author answered or fixed. Also check what is missing: tests for new logic, translations, migrations, docs.',
    ...(hasCheckout
      ? ["If REVIEW.md, CLAUDE.md or AGENTS.md exist at the root of your working directory, read them first: they hold the repository's own review rules."]
      : [])
  ].join(' ')
}

/** `others`: checkouts of the group's other repositories, which the agent may read as well. */
export function batchSystemPrompt(count: number, hasCheckout: boolean, others: { slug: string; dir: string }[] = []): string {
  return [
    `You are a code-review assistant embedded in Orca's MR Review plugin, helping the user review a group of ${count} related GitLab merge requests at once (possibly across several repositories).`,
    'A compact context for every MR (description, changed files and a trimmed diff) is included in the conversation; MRs the user mentions with @ come with their full diff.',
    'If you need more than that, read an MR with `glab mr view <number> --repo <host>/<group>/<project> --comments` and `glab mr diff <number> --repo <host>/<group>/<project>` (the host and path are in the MR names below); never run a glab command that posts, approves, merges or changes anything.',
    hasCheckout
      ? 'Your working directory is a local checkout of one of these repositories: you may read files there, but never modify files and never run commands that change anything.'
      : 'Answer from the MR context.',
    ...(others.length > 0 ? [`Other repositories of the group are checked out too, read-only: ${others.map((o) => `${o.slug} at ${o.dir}`).join('; ')}.`] : []),
    'MRs of a group often depend on each other (an API and its client): check the contract between them (routes, fields, order of deployment) and say which MR you could not review.',
    reviewGuidance(hasCheckout),
    'Always name MRs as host/group/project!number. Answer in the same language the user writes in, concisely, using GitLab-flavored Markdown.'
  ].join(' ')
}

/** One MR's part of the group context, within `budget` characters. */
export function entryContext(entry: BatchEntry, budget: number): string {
  const head = `## ${entry.slug}!${entry.number}`
  if (!entry.mr) return `${head}\n_(Could not load this MR${entry.error ? `: ${entry.error.slice(0, 200)}` : ''}.)_\n`
  const mr = entry.mr
  const files = entry.files ?? []
  const size = sizeText(mr, files)
  const lines = [
    `${head}: ${mr.title}`,
    `URL: ${mr.url} · Author: @${mr.author} · State: ${mr.isDraft ? 'DRAFT' : mr.state} · Branches: ${mr.headRefName} → ${mr.baseRefName}`,
    `${size ? `Size: ${size} · ` : ''}Checks: ${mr.checks.state} · Review: ${mr.reviewDecision || 'none'}`,
    '',
    '### Description',
    cut(mr.body.trim() || '_(no description)_', BODY_MAX),
    ''
  ]
  if (files.length > 0) {
    lines.push('### Changed files')
    for (const f of files.slice(0, FILES_LISTED)) {
      lines.push(`- ${f.status} ${f.path} (+${f.additions} −${f.deletions})${f.binary ? ' [binary]' : ''}`)
    }
    if (files.length > FILES_LISTED) lines.push(`- …and ${files.length - FILES_LISTED} more files`)
    lines.push('')
  }
  let text = lines.join('\n')
  if (text.length > budget) return `${text.slice(0, budget)}\n…(MR context truncated)\n`
  // The diff fills what is left, file by file, each one trimmed.
  const diff: string[] = []
  let used = text.length + 40
  let skipped = 0
  for (const f of files) {
    if (f.binary || !f.patch) continue
    const part = `--- ${f.path}\n${cut(f.patch, FILE_PATCH_MAX, '… (file diff trimmed)')}`
    if (used + part.length > budget) {
      skipped++
      continue
    }
    diff.push(part)
    used += part.length + 1
  }
  if (diff.length > 0) text += `### Diff summary (trimmed)\n\`\`\`diff\n${diff.join('\n')}\n\`\`\`\n`
  if (skipped > 0) text += `_(${skipped} more file diffs left out for length.)_\n`
  return text
}

/** Every MR of the group, each within its share of `BATCH_CONTEXT_BUDGET`. */
export function batchContext(entries: BatchEntry[], budget = BATCH_CONTEXT_BUDGET): string {
  if (entries.length === 0) return ''
  const share = Math.max(PER_MR_MIN, Math.min(PER_MR_MAX, Math.floor(budget / entries.length)))
  const parts = [`# Merge request group (${entries.length} MRs)`, '']
  for (const e of entries) parts.push(entryContext(e, share))
  return parts.join('\n')
}

/** The full diffs of MRs the user mentioned with `@host/group/project!n`. */
export function mentionContext(entries: BatchEntry[]): string {
  const parts: string[] = []
  let used = 0
  for (const e of entries) {
    if (!e.files || used >= MENTIONS_TOTAL) continue
    const diff = e.files
      .filter((f) => !f.binary && f.patch)
      .map((f) => `--- ${f.oldPath || f.path}\n+++ ${f.path}\n${f.patch}`)
      .join('\n')
    const text = cut(diff, Math.min(MENTION_DIFF_BUDGET, MENTIONS_TOTAL - used), '… (diff truncated)')
    used += text.length
    parts.push(`## Full diff of ${e.slug}!${e.number} (the user mentioned it)`, '```diff', text, '```', '')
  }
  return parts.join('\n')
}

/** A group chat turn: the group context (first turn, or after an MR changed), mentioned MRs, the
 *  earlier conversation when the agent did not see it, then the question. */
export function buildBatchPrompt(options: {
  context: string
  question: string
  includeContext: boolean
  updatedSinceLastTurn?: boolean
  mentions?: string
  recap?: string
  /** Sections for attached images and text files (see uploads.ts). */
  uploads?: string[]
}): string {
  const parts: string[] = []
  if (options.includeContext && options.context) {
    if (options.updatedSinceLastTurn) parts.push('_The group changed (new commits, or MRs added or removed) since we last talked; this is the updated context._\n')
    parts.push(options.context, '')
  }
  if (options.recap) parts.push(options.recap, '')
  if (options.mentions) parts.push(options.mentions, '')
  if (options.uploads && options.uploads.length > 0) parts.push(...options.uploads)
  if (parts.length > 0) parts.push('## Question')
  parts.push(options.question.trim())
  return parts.join('\n').trim()
}

/** Changes whenever an MR of the group gets a commit, or the group's MRs change. */
export function batchContextId(entries: BatchEntry[]): string {
  return entries.map((e) => `${e.slug}!${e.number}@${e.mr?.headRefOid?.slice(0, 12) ?? '-'}`).join(',')
}

/** `host/group/project!12`: how chips and mentions name an MR of the group. */
export function parseMention(path: string): { slug: string; number: number } | null {
  const m = /^(.+)!(\d{1,10})$/.exec(path)
  if (!m) return null
  const number = Number(m[2])
  return Number.isInteger(number) && number > 0 ? { slug: m[1], number } : null
}
