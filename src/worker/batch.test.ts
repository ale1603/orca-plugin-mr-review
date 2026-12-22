import { assert, test } from 'orca/testing'
import type { DiffFileWire, MrDetail, MrSummary } from '../protocol.ts'
import { setLang } from '../shared/i18n.ts'
import { batchMrOf, type BatchMr } from '../shared/keys.ts'
import {
  BATCH_CONTEXT_BUDGET,
  batchContext,
  batchContextId,
  batchSystemPrompt,
  buildBatchPrompt,
  loadRows,
  mapLimit,
  mentionContext,
  parseMention,
  type BatchEntry,
  type RowResult,
  type RowSource
} from './batch.ts'

test('mapLimit runs at most `limit` at a time, keeps the order and isolates errors', async () => {
  let running = 0
  let peak = 0
  const settled: number[] = []
  const out = await mapLimit(
    [5, 1, 4, 2, 3, 1, 2, 5, 1, 1],
    4,
    async (ms, i) => {
      running++
      peak = Math.max(peak, running)
      await new Promise((r) => setTimeout(r, ms * 3))
      running--
      if (i === 3) throw new Error('MR 3 is gone')
      return ms * 10
    },
    (index) => settled.push(index)
  )
  assert.equal(peak, 4)
  assert.equal(out.length, 10)
  assert.deepEqual(out[0], { value: 50 })
  assert.equal('error' in out[3] && out[3].error.message, 'MR 3 is gone')
  assert.deepEqual(out.filter((r) => 'error' in r).length, 1)
  assert.deepEqual([...settled].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.deepEqual(await mapLimit([], 4, async () => 1), [])
})

const H = 'gitlab.example.com'

function mr(number: number, extra: Partial<MrDetail> = {}): MrDetail {
  return {
    number,
    title: `Change ${number}`,
    author: 'alice',
    authorIsBot: false,
    headRefName: `feat-${number}`,
    baseRefName: 'main',
    baseRefOid: `base${number}000000`,
    isDraft: false,
    state: 'OPEN',
    reviewDecision: 'APPROVED',
    checks: { state: 'success', total: 1, passed: 1, failed: 0, pending: 0, skipped: 0 },
    additions: 10,
    deletions: 2,
    updatedAt: '',
    url: `https://gitlab.example.com/acme/api/-/merge_requests/${number}`,
    body: 'Why this change.',
    createdAt: '',
    mergedAt: null,
    closedAt: null,
    headRefOid: `abcdef${number}000000`,
    changedFiles: 1,
    labels: [],
    mergeable: 'MERGEABLE',
    mergeStatus: 'mergeable',
    mergeSettings: { strategy: 'merge' as const, squashOption: 'default_off' as const, removeSourceBranch: false },
    commits: [],
    reviewers: [],
    comments: [],
    reviews: [],
    threads: [],
    files: [],
    viewer: null,
    ...extra
  }
}

function file(path: string, size: number): DiffFileWire {
  return { path, oldPath: path, status: 'modified', binary: false, additions: 1, deletions: 1, patch: `@@ -1 +1 @@\n-${'a'.repeat(size)}\n+${'b'.repeat(size)}` }
}

test('the group context names every MR and stays within its budget', () => {
  const entries: BatchEntry[] = Array.from({ length: 12 }, (_, i) => ({
    slug: i % 2 ? `${H}/acme/web` : `${H}/acme/api`,
    number: i + 1,
    mr: mr(i + 1, { body: 'x'.repeat(5_000) }),
    files: [file('src/a.ts', 4_000), file('src/b.ts', 4_000), file('src/c.ts', 4_000)]
  }))
  entries.push({ slug: `${H}/acme/tools`, number: 99, mr: null, files: null, error: 'Not Found' })
  const text = batchContext(entries)
  assert.ok(text.startsWith('# Merge request group (13 MRs)'))
  for (const e of entries) assert.ok(text.includes(`## ${e.slug}!${e.number}`), `${e.slug}!${e.number}`)
  assert.ok(text.includes('_(Could not load this MR: Not Found.)_'))
  assert.ok(text.includes('…(truncated)'), 'long descriptions are cut')
  assert.ok(text.length <= BATCH_CONTEXT_BUDGET + 4_000, `${text.length}`)
  // One small MR keeps its whole (trimmed) diff.
  const one = batchContext([{ slug: `${H}/acme/api`, number: 1, mr: mr(1), files: [file('src/a.ts', 10)] }])
  assert.ok(one.includes('### Diff summary (trimmed)'))
  assert.ok(one.includes('+bbbbbbbbbb'))
})

test('a group prompt sends the context on the first turn, mentions and the question', () => {
  const entries: BatchEntry[] = [
    { slug: `${H}/acme/api`, number: 7, mr: mr(7), files: [file('src/a.ts', 10)] },
    { slug: `${H}/acme/web`, number: 3, mr: mr(3), files: [file('web/b.ts', 10)] }
  ]
  const mentions = mentionContext([entries[1]])
  assert.ok(mentions.startsWith(`## Full diff of ${H}/acme/web!3 (the user mentioned it)`))
  const first = buildBatchPrompt({ context: batchContext(entries), question: ' Merge order? ', includeContext: true, mentions })
  assert.ok(first.startsWith('# Merge request group (2 MRs)'))
  assert.ok(first.indexOf(`## Full diff of ${H}/acme/web!3`) > first.indexOf(`## ${H}/acme/web!3`))
  assert.ok(first.endsWith('## Question\nMerge order?'))
  // A resumed session gets only the question; a changed group says so.
  assert.equal(buildBatchPrompt({ context: 'ctx', question: 'And now?', includeContext: false }), 'And now?')
  assert.ok(buildBatchPrompt({ context: 'ctx', question: 'q', includeContext: true, updatedSinceLastTurn: true }).startsWith('_The group changed'))
  assert.equal(batchContextId(entries), `${H}/acme/api!7@abcdef700000,${H}/acme/web!3@abcdef300000`)
  assert.deepEqual(parseMention(`${H}/acme/web!3`), { slug: `${H}/acme/web`, number: 3 })
  assert.deepEqual(parseMention(`${H}/acme/platform/web!30`), { slug: `${H}/acme/platform/web`, number: 30 })
  assert.equal(parseMention('src/a.ts'), null)
})

test('the group prompt names MRs as host/group/project!number and says how to read one with glab', () => {
  for (const hasCheckout of [true, false]) {
    const text = batchSystemPrompt(3, hasCheckout)
    assert.ok(text.includes('review a group of 3 related GitLab merge requests'))
    assert.ok(text.includes('`glab mr view <number> --repo <host>/<group>/<project> --comments`'))
    assert.ok(text.includes('`glab mr diff <number> --repo <host>/<group>/<project>`'))
    assert.ok(text.includes('never run a glab command that posts, approves, merges or changes anything'))
    assert.ok(text.includes('Always name MRs as host/group/project!number.'))
    assert.ok(text.includes(hasCheckout ? 'never modify files' : 'Answer from the MR context.'))
    assert.ok(!/github|\bgh\b|pull request|\bPRs?\b|owner\/repo/i.test(text))
    assert.ok(text.includes('Nit (at most five)'), 'the review guidance is there')
    assert.ok(text.includes('check the contract between them'))
    assert.ok(!text.includes('checked out too'), 'no other checkouts, no line about them')
    assert.equal(text.includes('REVIEW.md'), hasCheckout)
  }
  const others = batchSystemPrompt(3, true, [{ slug: 'gitlab.example.com/acme/api', dir: '/work/api' }, { slug: 'gitlab.example.com/acme/web', dir: '/work/web' }])
  assert.ok(others.includes('checked out too, read-only: gitlab.example.com/acme/api at /work/api; gitlab.example.com/acme/web at /work/web.'))
})

// ------------------------------------------------------------------ rows

const row = (number: number): MrSummary => ({
  number,
  title: `Change ${number}`,
  author: 'alice',
  authorIsBot: false,
  headRefName: 'feat',
  baseRefName: 'main',
  isDraft: false,
  state: 'OPEN',
  reviewDecision: '',
  checks: { state: 'none', total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 },
  additions: 1,
  deletions: 1,
  updatedAt: '',
  url: ''
})

const inGroup = (path: string, ...numbers: number[]): BatchMr[] => numbers.map((n) => batchMrOf({ host: H, path }, n))

/** A source that records every call and how many were in flight at once. */
function fakeSource(options: { delayMs?: number; rows?: (path: string, numbers: number[]) => Map<number, MrSummary> | null | Error; summary?: (number: number) => MrSummary | Error } = {}) {
  const log = { rows: [] as string[], summaries: [] as string[], inFlight: 0, peak: 0 }
  const around = async <T>(work: () => T | Error): Promise<T> => {
    log.inFlight++
    log.peak = Math.max(log.peak, log.inFlight)
    await new Promise((r) => setTimeout(r, options.delayMs ?? 0))
    log.inFlight--
    const out = work()
    if (out instanceof Error) throw out
    return out
  }
  const source: RowSource = {
    rows: (ref, numbers) =>
      around(() => {
        log.rows.push(`${ref.path}:${numbers.join(',')}`)
        return options.rows ? options.rows(ref.path, numbers) : new Map(numbers.map((n) => [n, row(n)]))
      }),
    summary: (ref, number) =>
      around(() => {
        log.summaries.push(`${ref.path}!${number}`)
        return options.summary ? options.summary(number) : row(number)
      })
  }
  return { source, log }
}

const rowsOf = async (items: BatchMr[], source: RowSource) => {
  const posted: number[] = []
  const results = await loadRows(items, source, (i) => posted.push(i))
  return { results, posted }
}
const ok = (r: RowResult) => ('value' in r ? r.value.number : null)

test('8 MRs in 3 projects load with exactly 3 row calls and no per-MR call, each row posted as it arrives', async () => {
  const items = [...inGroup('acme/web', 1, 2, 3), ...inGroup('acme/api', 4, 5), ...inGroup('acme/platform/web', 6, 7, 8)]
  const { source, log } = fakeSource()
  const { results, posted } = await rowsOf(items, source)
  assert.deepEqual(log.rows.sort(), ['acme/api:4,5', 'acme/platform/web:6,7,8', 'acme/web:1,2,3'])
  assert.deepEqual(log.summaries, [])
  assert.deepEqual(results.map(ok), [1, 2, 3, 4, 5, 6, 7, 8], 'answered in the order of the items')
  assert.deepEqual([...posted].sort(), [0, 1, 2, 3, 4, 5, 6, 7])
  // Another spelling of the same project is the same project.
  const same = fakeSource()
  await rowsOf([...inGroup('acme/web', 1), ...inGroup('Acme/Web', 2)], same.source)
  assert.equal(same.log.rows.length, 1)
})

test('a project with more MRs than one call takes is asked in chunks of 20', async () => {
  const { source, log } = fakeSource()
  const { results } = await rowsOf(inGroup('acme/web', ...Array.from({ length: 45 }, (_, i) => i + 1)), source)
  assert.deepEqual(log.rows.map((r) => r.split(':')[1].split(',').length).sort((a, b) => b - a), [20, 20, 5])
  assert.equal(results.filter((r) => 'value' in r).length, 45)
  assert.deepEqual((await rowsOf([], source)).results, [])
})

test('at most 4 calls are in flight, in the row calls and in the one-by-one fallback', async () => {
  const projects = Array.from({ length: 12 }, (_, i) => inGroup(`acme/p${i}`, i + 1)).flat()
  const graph = fakeSource({ delayMs: 5 })
  await rowsOf(projects, graph.source)
  assert.equal(graph.log.rows.length, 12)
  assert.equal(graph.log.peak, 4)
  const old = fakeSource({ delayMs: 5, rows: () => null })
  const { results } = await rowsOf(projects, old.source)
  assert.equal(old.log.summaries.length, 12)
  assert.ok(old.log.peak <= 4, `peak ${old.log.peak}`)
  assert.equal(results.filter((r) => 'value' in r).length, 12)
})

test('a host that cannot run the query is read one MR at a time, only for the projects that need it', async () => {
  const { source, log } = fakeSource({ rows: (path) => (path === 'acme/old' ? null : new Map([[1, row(1)]])) })
  const { results } = await rowsOf([...inGroup('acme/web', 1), ...inGroup('acme/old', 3, 4)], source)
  assert.deepEqual(log.summaries.sort(), ['acme/old!3', 'acme/old!4'])
  assert.deepEqual(results.map(ok), [1, 3, 4])
})

test('a failing project is an error row for each of its MRs and nothing is asked again; an MR GitLab leaves out is its own error', async () => {
  setLang('en')
  const { source, log } = fakeSource({
    rows: (path, numbers) => (path === 'acme/down' ? new Error('GitLab is rate-limiting requests; wait a minute and retry.') : new Map(numbers.filter((n) => n !== 9).map((n) => [n, row(n)])))
  })
  const { results, posted } = await rowsOf([...inGroup('acme/web', 1, 9), ...inGroup('acme/down', 5, 6)], source)
  assert.deepEqual(results.map(ok), [1, null, null, null])
  const message = (i: number) => ('error' in results[i] ? results[i].error.message : '')
  assert.equal(message(1), 'Not found, or you have no access to it.')
  assert.equal(message(2), 'GitLab is rate-limiting requests; wait a minute and retry.')
  assert.equal(message(3), message(2))
  assert.equal(log.rows.length, 2, 'one call per project, no second try')
  assert.deepEqual(log.summaries, [])
  assert.equal(posted.length, 4)
  // One MR failing in the fallback does not stop the others.
  const old = fakeSource({ rows: () => null, summary: (n) => (n === 2 ? new Error('boom') : row(n)) })
  assert.deepEqual((await rowsOf(inGroup('acme/web', 1, 2, 3), old.source)).results.map(ok), [1, null, 3])
})

test('a group entry prints the size from its files when the MR has no line counts, and no +0 −0 otherwise', () => {
  const none = { additions: 0, deletions: 0, changedFiles: 0 }
  const sizeLine = (entry: BatchEntry) => batchContext([entry]).split('\n').find((l) => l.startsWith('Size:') || l.startsWith('Checks:'))
  const withFiles = { slug: `${H}/acme/api`, number: 1, mr: mr(1, none), files: [file('src/a.ts', 10)] }
  assert.equal(sizeLine(withFiles), 'Size: +1 −1 in 1 file · Checks: success · Review: APPROVED')
  const bare = { slug: `${H}/acme/api`, number: 2, mr: mr(2, none), files: [] }
  assert.equal(sizeLine(bare), 'Checks: success · Review: APPROVED')
  assert.ok(!batchContext([bare]).includes('+0 −0'))
  const counted = { slug: `${H}/acme/api`, number: 3, mr: mr(3), files: [] }
  assert.equal(sizeLine(counted), 'Size: +10 −2 in 1 file · Checks: success · Review: APPROVED')
})
