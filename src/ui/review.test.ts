import { assert, test } from 'orca/testing'
import type { PendingComment, ReviewThread, SquashOption } from '../protocol.ts'
import { parsePatch } from '../shared/diff.ts'
import { setLang } from '../shared/i18n.ts'
import { renderMarkdown } from './markdown.ts'
import {
  anchorPending,
  anchorThreads,
  branchState,
  buildTree,
  changedRange,
  codeFor,
  commentPreview,
  approveBlock,
  defaultMergeMessage,
  fileGroup,
  flattenTree,
  groupFiles,
  hasCommitMessage,
  hiddenBefore,
  isRange,
  lineTarget,
  matchFiles,
  mentionAt,
  mergeBlockReason,
  mergeLabel,
  mergeMessageToSend,
  mrWebUrl,
  rangeBetween,
  rangeLabel,
  rangeConflict,
  rangeOf,
  selectedRows,
  selectionForHunk,
  selectionForLines,
  splitTitle,
  squashChoice,
  suggestionBlock,
  suggestionLines,
  threadBase,
  toInput,
  wordDiff
} from './review.ts'

const PATCH = ['@@ -10,4 +10,5 @@ fn()', ' keep', '-old', '+new', '+added', ' tail', ' end'].join('\n')
const { hunks } = parsePatch(PATCH)

function thread(partial: Partial<ReviewThread>): ReviewThread {
  return {
    id: 't',
    isResolved: false,
    isOutdated: false,
    path: 'a.ts',
    line: null,
    originalLine: null,
    startLine: null,
    diffSide: 'RIGHT',
    comments: [],
    ...partial
  }
}

test('threads attach under their line, others are outdated', () => {
  const { anchored, outdated } = anchorThreads(hunks, [
    thread({ id: 'right', line: 11, diffSide: 'RIGHT' }),
    thread({ id: 'left', line: 11, diffSide: 'LEFT' }),
    thread({ id: 'ctx-left', line: 10, diffSide: 'LEFT' }),
    thread({ id: 'gone', line: null, originalLine: 3 }),
    thread({ id: 'off', line: 200 })
  ])
  assert.deepEqual(anchored.get('R11')?.map((t) => t.id), ['right'])
  assert.deepEqual(anchored.get('L11')?.map((t) => t.id), ['left'])
  assert.deepEqual(anchored.get('L10')?.map((t) => t.id), ['ctx-left'])
  assert.deepEqual(outdated.map((t) => t.id), ['gone', 'off'])
})

test('a line comments on the base side when deleted, the head side otherwise', () => {
  const lines = hunks[0].lines
  assert.deepEqual(lineTarget(lines[1]), { side: 'LEFT', line: 11 })
  assert.deepEqual(lineTarget(lines[2]), { side: 'RIGHT', line: 11 })
  assert.deepEqual(lineTarget(lines[0]), { side: 'RIGHT', line: 10 })
})

test('ranges and pending comments map to the GitLab API shape', () => {
  assert.deepEqual(rangeOf({ side: 'RIGHT', line: 14 }, { side: 'RIGHT', line: 11 }), { side: 'RIGHT', line: 14, startLine: 11 })
  assert.deepEqual(rangeOf({ side: 'LEFT', line: 3 }, { side: 'RIGHT', line: 5 }), { side: 'RIGHT', line: 5 })
  const pending: PendingComment = { id: 'p', createdAt: 1, path: 'a.ts', line: 11, startLine: 13, side: 'RIGHT', body: 'hm' }
  assert.deepEqual(toInput(pending), { path: 'a.ts', line: 13, startLine: 11, startSide: 'RIGHT', side: 'RIGHT', body: 'hm' })
  assert.deepEqual(toInput({ path: 'a.ts', line: 11, side: 'LEFT', body: 'x' }), { path: 'a.ts', line: 11, side: 'LEFT', body: 'x' })
  assert.equal(rangeLabel({ side: 'RIGHT', line: 13, startLine: 11 }), 'R11–R13')
  assert.deepEqual([...anchorPending([pending]).keys()], ['R11'])
})

test('code for the agent comes from the right side of the diff', () => {
  assert.equal(codeFor(hunks, 'RIGHT', 10, 12), 'keep\nnew\nadded')
  assert.equal(codeFor(hunks, 'LEFT', 11, 11), 'old')
  const sel = selectionForLines('a.ts', hunks, 'RIGHT', 12, 11, hunks[0].header)
  assert.deepEqual(sel, { path: 'a.ts', side: 'RIGHT', startLine: 11, endLine: 12, code: 'new\nadded', hunkHeader: '@@ -10,4 +10,5 @@ fn()' })
  const whole = selectionForHunk('a.ts', hunks[0])
  assert.equal(whole.startLine, 10)
  assert.equal(whole.endLine, 14)
  assert.ok(whole.code.startsWith('@@ -10,4 +10,5 @@ fn()\n keep\n-old\n+new'))
})

test('word-level highlight covers only what changed', () => {
  assert.deepEqual(changedRange('const b = 2', 'const b = 3'), { aStart: 10, aEnd: 11, bStart: 10, bEnd: 11 })
  assert.equal(changedRange('same', 'same'), null)
  assert.equal(changedRange('completely different text', 'nothing alike at all here'), null)
})

test('file tree groups folders and keeps a stable order', () => {
  const files = [
    { path: 'src/ui/b.ts', status: 'M', additions: 1, deletions: 0 },
    { path: 'README.md', status: 'M', additions: 1, deletions: 1 },
    { path: 'src/ui/a.ts', status: 'A', additions: 3, deletions: 0 },
    { path: 'src/worker.ts', status: 'M', additions: 2, deletions: 2 }
  ]
  const tree = buildTree(files)
  assert.deepEqual(tree.map((n) => n.name), ['src', 'README.md'])
  assert.deepEqual(flattenTree(tree), ['src/ui/a.ts', 'src/ui/b.ts', 'src/worker.ts', 'README.md'])
  const deep = buildTree([{ path: 'a/b/c/d.ts', status: 'M', additions: 0, deletions: 0 }])
  assert.equal(deep[0].name, 'a/b/c')
})

function marked(text: string, ranges: { start: number; end: number }[]): string[] {
  return ranges.map((r) => text.slice(r.start, r.end))
}

test('intraline diff marks exactly the words that changed', () => {
  const a = '  const specialization = profile.specialization ?? []'
  const b = '  const specialties = profile.specialties ?? []'
  const d = wordDiff(a, b)
  assert.ok(d)
  assert.deepEqual(marked(a, d.a), ['specialization', 'specialization'])
  assert.deepEqual(marked(b, d.b), ['specialties', 'specialties'])
  const t1 = 'startsAt: "2024-06-14T10:00:00Z",'
  const t2 = 'startsAt: "2024-06-11T10:00:00Z",'
  const d2 = wordDiff(t1, t2)
  assert.ok(d2)
  assert.deepEqual(marked(t1, d2.a), ['14'])
  assert.deepEqual(marked(t2, d2.b), ['11'])
  const e = wordDiff('return x', 'return x;')
  assert.deepEqual(e, { a: [], b: [{ start: 8, end: 9 }] })
  const s1 = 'La especialización médica del perfil'
  const s2 = 'La especialidad médica del perfil'
  const d3 = wordDiff(s1, s2)
  assert.ok(d3)
  assert.deepEqual(marked(s1, d3.a), ['especialización'])
  assert.deepEqual(marked(s2, d3.b), ['especialidad'])
  assert.equal(wordDiff('same', 'same'), null)
  assert.equal(wordDiff('foo bar baz', 'qux quux corge'), null)
})

test('multi-line selections become GitLab ranges with start_line/start_side', () => {
  // Same side: ordered, whichever end was clicked first.
  assert.deepEqual(rangeBetween({ side: 'RIGHT', line: 16 }, { side: 'RIGHT', line: 10 }), { side: 'RIGHT', line: 16, startSide: 'RIGHT', startLine: 10 })
  assert.deepEqual(rangeBetween({ side: 'LEFT', line: 4 }, { side: 'LEFT', line: 4 }), { side: 'LEFT', line: 4 })
  // Across sides (unified view): from the upper line's side to the lower one's.
  const cross = rangeBetween({ side: 'LEFT', line: 11 }, { side: 'RIGHT', line: 12 })
  assert.deepEqual(cross, { side: 'RIGHT', line: 12, startSide: 'LEFT', startLine: 11 })
  assert.ok(isRange(cross))
  assert.equal(isRange({ side: 'RIGHT', line: 3, startLine: 3, startSide: 'RIGHT' }), false)
  assert.equal(rangeLabel(cross), 'L11–R12')
  assert.deepEqual(toInput({ path: 'a.ts', body: 'b', ...cross }), { path: 'a.ts', line: 12, side: 'RIGHT', startLine: 11, startSide: 'LEFT', body: 'b' })
  assert.deepEqual(toInput({ path: 'a.ts', body: 'b', side: 'RIGHT', line: 10, startLine: 16, startSide: 'RIGHT' }), { path: 'a.ts', line: 16, side: 'RIGHT', startLine: 10, startSide: 'RIGHT', body: 'b' })
})

test('suggestions take the head lines of the selection', () => {
  assert.deepEqual(suggestionLines({ side: 'RIGHT', line: 12, startLine: 11, startSide: 'RIGHT' }), { start: 11, end: 12 })
  assert.deepEqual(suggestionLines({ side: 'RIGHT', line: 12, startLine: 11, startSide: 'LEFT' }), { start: 12, end: 12 })
  assert.equal(suggestionLines({ side: 'LEFT', line: 11 }), null)
  assert.equal(suggestionBlock(codeFor(hunks, 'RIGHT', 11, 12)), '```suggestion\nnew\nadded\n```')
  // GitLab counts the extra lines above the commented one: `suggestion:-N+0`.
  assert.equal(suggestionBlock(codeFor(hunks, 'RIGHT', 11, 12), 1), '```suggestion:-1+0\nnew\nadded\n```')
  assert.equal(threadBase(hunks, thread({ line: 12, startLine: 11, diffSide: 'RIGHT' })), 'new\nadded')
  assert.equal(threadBase(hunks, thread({ line: 11, diffSide: 'LEFT' })), null)
})

test('hunk separators count the unchanged lines between hunks', () => {
  const two = parsePatch(['@@ -5,2 +5,2 @@ a()', ' x', '-y', '+z', '@@ -40,1 +40,2 @@ b()', ' k', '+m'].join('\n')).hunks
  assert.deepEqual(hiddenBefore(two), [4, 33])
})

test('files group into implementation, tests and docs', () => {
  assert.equal(fileGroup('src/ui/review.ts'), 'impl')
  assert.equal(fileGroup('src/ui/review.test.ts'), 'tests')
  assert.equal(fileGroup('tests/test_api.py'), 'tests')
  assert.equal(fileGroup('pkg/server_test.go'), 'tests')
  assert.equal(fileGroup('docs/setup.md'), 'docs')
  assert.equal(fileGroup('README.md'), 'docs')
  const groups = groupFiles([
    { path: 'a.ts', additions: 3, deletions: 1 },
    { path: 'README.md', additions: 2, deletions: 0 },
    { path: 'b.ts', additions: 1, deletions: 1 }
  ])
  assert.deepEqual(groups.map((g) => [g.group, g.files.length, g.additions, g.deletions]), [['impl', 2, 4, 2], ['docs', 1, 2, 0]])
})

test('@ mentions find the query before the caret and match changed files', () => {
  assert.deepEqual(mentionAt('mirá @Brand', 11), { start: 5, query: 'Brand' })
  assert.deepEqual(mentionAt('@', 1), { start: 0, query: '' })
  assert.deepEqual(mentionAt('compare @acme/web#3', 19), { start: 8, query: 'acme/web#3' })
  assert.equal(mentionAt('mail a@b.c', 10), null)
  assert.equal(mentionAt('@done and more', 14), null)
  const files = [{ path: 'apps/web/BrandProfilePage.tsx' }, { path: 'apps/web/brand/api.ts' }, { path: 'src/other.ts' }, { path: 'docs/branding.md' }]
  assert.deepEqual(matchFiles(files, 'brand').map((f) => f.path), ['docs/branding.md', 'apps/web/BrandProfilePage.tsx', 'apps/web/brand/api.ts'])
  assert.equal(matchFiles(files, '', 2).length, 2)
  assert.deepEqual(matchFiles(files, 'zzz'), [])
})

/** One case per `detailed_merge_status` the merge button explains, plus the ones it does not know. */
function mrBlocks(): void {
  setLang('en')
  const open = { state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE' }
  const reason = (mergeStatus: string, extra: object = {}) => mergeBlockReason({ ...open, mergeStatus, ...extra })
  assert.equal(reason('mergeable'), null)
  assert.match(reason('mergeable', { mergeable: 'CONFLICTING' }) ?? '', /Conflicts/)
  assert.match(reason('mergeable', { state: 'MERGED' }) ?? '', /already merged/)
  assert.match(reason('mergeable', { state: 'CLOSED' }) ?? '', /closed/)
  assert.match(reason('not_open') ?? '', /closed/)
  assert.match(reason('mergeable', { isDraft: true }) ?? '', /Draft/)
  assert.match(reason('draft_status') ?? '', /Draft/)
  assert.match(reason('ci_must_pass') ?? '', /pipeline has to succeed/)
  assert.match(reason('ci_still_running') ?? '', /still running/)
  assert.match(reason('discussions_not_resolved') ?? '', /discussions have to be resolved/)
  assert.match(reason('not_approved') ?? '', /needs approval/)
  assert.match(reason('requested_changes') ?? '', /asked for changes/)
  assert.match(reason('need_rebase') ?? '', /rebased onto the base/)
  assert.match(reason('conflict') ?? '', /Conflicts/)
  assert.match(reason('broken_status') ?? '', /cannot be merged/)
  assert.match(reason('blocked_status') ?? '', /blocks this one/)
  assert.match(reason('external_status_checks') ?? '', /External status checks/)
  assert.match(reason('checking') ?? '', /still checking/)
  assert.match(reason('') ?? '', /still checking/)
  assert.match(reason('security_policy_violations') ?? '', /security_policy_violations/)
  assert.equal(mergeLabel('merge'), 'Merge')
  assert.equal(mergeLabel('ff'), 'Merge (fast-forward)')
  assert.equal(mergeLabel('rebase_merge'), 'Rebase and merge')
  assert.deepEqual(['never', 'always', 'default_on', 'default_off'].map((o) => squashChoice(o as SquashOption)), [
    { shown: false, locked: false, checked: false },
    { shown: true, locked: true, checked: true },
    { shown: true, locked: false, checked: true },
    { shown: true, locked: false, checked: false }
  ])
  assert.deepEqual([hasCommitMessage('ff', false), hasCommitMessage('ff', true), hasCommitMessage('merge', false), hasCommitMessage('rebase_merge', false)], [false, true, true, true])
}

test('header helpers: title prefix, branch state, merge rules and defaults', () => {
  assert.deepEqual(splitTitle('feat(ui): Linear-style header'), { prefix: 'feat(ui):', rest: 'Linear-style header' })
  assert.deepEqual(splitTitle('Fix the thing'), { prefix: '', rest: 'Fix the thing' })
  const base = { state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStatus: 'mergeable' }
  assert.deepEqual(branchState(base), { label: 'Up to date', tone: 'success' })
  assert.equal(branchState({ ...base, mergeable: 'CONFLICTING', mergeStatus: 'conflict' })?.label, 'Conflicts')
  assert.equal(branchState({ ...base, mergeStatus: 'need_rebase' })?.label, 'Behind')
  assert.equal(branchState({ ...base, mergeStatus: 'ci_must_pass' })?.label, 'Up to date')
  assert.equal(branchState({ ...base, mergeStatus: 'checking' })?.tone, 'muted')
  assert.equal(branchState({ ...base, state: 'MERGED' }), null)
  mrBlocks()
  const mr = { title: 'Add x', body: ' Why.\n', headRefName: 'feat/x', baseRefName: 'main' }
  assert.deepEqual(defaultMergeMessage(mr, true), { subject: 'Add x', body: 'Why.' })
  assert.deepEqual(defaultMergeMessage(mr, false), { subject: "Merge branch 'feat/x' into 'main'", body: 'Add x' })
  assert.equal(mrWebUrl('gitlab.example.com/acme/web', 7), 'https://gitlab.example.com/acme/web/-/merge_requests/7')
  assert.equal(mrWebUrl('gitlab.example.com/acme/platform/web', 7), 'https://gitlab.example.com/acme/platform/web/-/merge_requests/7')
  assert.equal(mrWebUrl('acme/web', 7), '')
})

test('a GitLab suggestion with a line count still renders as the red and green mini-diff', () => {
  const html = renderMarkdown('Better:\n\n```suggestion:-1+0\nnew\nadded\n```', { suggestionBase: 'old\nlines' })
  assert.ok(html.includes('md-suggestion') && html.includes('sg-del') && html.includes('sg-add'))
  assert.ok(!html.includes('suggestion:-1+0'), 'the header is not shown as code')
})

test('two lines are one range only inside a hunk and on one side, so a range never mixes deleted and added lines', () => {
  const del = { side: 'LEFT' as const, hunk: 0 }
  const add = { side: 'RIGHT' as const, hunk: 0 }
  assert.equal(rangeConflict(add, { side: 'RIGHT', hunk: 0 }), null)
  assert.equal(rangeConflict(del, { side: 'LEFT', hunk: 0 }), null)
  assert.equal(rangeConflict(del, add), 'side')
  assert.equal(rangeConflict(add, { side: 'RIGHT', hunk: 1 }), 'hunk')
  assert.equal(rangeConflict(del, { side: 'RIGHT', hunk: 1 }), 'hunk', 'a different hunk is the reason that is given')
})

test('comment previews label suggestions and drop markdown markers', () => {
  const nit = 'Nit: early return reads better.\n\n```suggestion:-1+0\nif (isLoading) return <Spinner />\n```\nThanks!'
  setLang('es')
  assert.equal(commentPreview(nit), 'Nit: early return reads better. [sugerencia] Thanks!')
  setLang('en')
  assert.equal(commentPreview(nit), 'Nit: early return reads better. [suggestion] Thanks!')
  assert.equal(commentPreview('Use **`useMemo`** here, see [docs](https://x.test/a)'), 'Use useMemo here, see docs')
  assert.equal(commentPreview('```ts\nconst a = 1\n```'), 'const a = 1')
  assert.equal(commentPreview('a'.repeat(20), 10), `${'a'.repeat(9)}…`)
})

test('range highlight covers every row of the block and marks its edges', () => {
  const R = { side: 'RIGHT' as const }
  const L = { side: 'LEFT' as const }
  // Unified: rows 7..9 of a hunk, whatever their side, are one block.
  const unified = [R, R, L, R, R, L, R, R, R, R]
  const rows = selectedRows(unified, { lo: 7, hi: 9, side: null })
  assert.deepEqual([...rows.entries()], [[7, 'first'], [8, 'middle'], [9, 'last']])
  // A single line is its own first and last row.
  assert.deepEqual([...selectedRows(unified, { lo: 4, hi: 4, side: null }).entries()], [[4, 'only']])
  // Split: only the chosen side's rows are tinted; the edges follow that side.
  const split = [L, R, L, R, L, R, L, R]
  assert.deepEqual([...selectedRows(split, { lo: 1, hi: 6, side: 'RIGHT' }).entries()], [[1, 'first'], [3, 'middle'], [5, 'last']])
  assert.deepEqual([...selectedRows(split, { lo: 2, hi: 4, side: 'LEFT' }).entries()], [[2, 'first'], [4, 'last']])
  // Nothing selected, or bounds past the end, never throw.
  assert.equal(selectedRows(unified, null).size, 0)
  assert.deepEqual([...selectedRows([R, R], { lo: 1, hi: 9, side: null }).keys()], [1])
})

test('a merge sends a commit message only when the user changed the pre-filled one', () => {
  const mr = { title: 'Add x', body: ' Why.\n', headRefName: 'feat/x', baseRefName: 'main' }
  const merge = defaultMergeMessage(mr, false)
  const squash = defaultMergeMessage(mr, true)
  // Untouched: the project's own template applies, so nothing is sent.
  assert.deepEqual(mergeMessageToSend(mr, 'merge', false, merge), {})
  assert.deepEqual(mergeMessageToSend(mr, 'merge', true, squash), {}, 'squash too')
  assert.deepEqual(mergeMessageToSend(mr, 'rebase_merge', false, merge), {})
  // Edited (either field): both go, as one message.
  assert.deepEqual(mergeMessageToSend(mr, 'merge', false, { ...merge, subject: 'Release 4' }), { subject: 'Release 4', body: merge.body })
  assert.deepEqual(mergeMessageToSend(mr, 'merge', true, { ...squash, body: 'Because.' }), { subject: squash.subject, body: 'Because.' })
  // The form of the other mode is a change: a squash text under a plain merge is the user's.
  assert.deepEqual(mergeMessageToSend(mr, 'merge', false, squash), { subject: squash.subject, body: squash.body })
  // Emptied: nothing to send either.
  assert.deepEqual(mergeMessageToSend(mr, 'merge', false, { subject: ' ', body: '' }), {})
  // A fast-forward merge makes no commit to word, unless it squashes.
  assert.deepEqual(mergeMessageToSend(mr, 'ff', false, { subject: 'x', body: 'y' }), {})
  assert.deepEqual(mergeMessageToSend(mr, 'ff', true, { subject: 'x', body: 'y' }), { subject: 'x', body: 'y' })
})

test('Approve is offered on an open MR (a draft too), never on a merged or closed one, and never on your own', () => {
  const mr = { state: 'OPEN', viewer: 'erin', author: 'alice' }
  assert.equal(approveBlock(mr), null)
  assert.equal(approveBlock({ ...mr, viewer: null }), null)
  assert.equal(approveBlock({ ...mr, viewer: 'ALICE' }), 'own', 'logins compare without case')
  assert.equal(approveBlock({ ...mr, state: 'MERGED' }), 'closed')
  assert.equal(approveBlock({ ...mr, state: 'CLOSED' }), 'closed')
  assert.equal(approveBlock({ state: 'MERGED', viewer: 'alice', author: 'alice' }), 'closed', 'closed is the reason shown first')
})
