// The GitLab client against a fake `glab`: each call's argv, how pages are walked and how GitLab's
// JSON becomes the plugin's shapes. Fixtures are hand-written, nothing talks to a real host.
import { assert, test } from 'orca/testing'
import { createHash } from 'node:crypto'
import type { DiffFileWire } from '../protocol.ts'
import { parseDiff } from '../shared/diff.ts'
import { setLang } from '../shared/i18n.ts'
import { CommandError, type RunOptions } from './exec.ts'
import {
  contentsPath,
  explainGitLabError,
  FAILED_HOST_TTL_MS,
  GitLab,
  GitLabError,
  HOSTS_TTL_MS,
  HostRefusedError,
  parseLoggedInHosts,
  lineCode,
  jobChecks,
  jobStatus,
  lineRef,
  markOutdated,
  mergeable,
  mergeError,
  pipelineChecks,
  ROW_IIDS_MAX,
  toCommits,
  toConversation,
  toDiffText,
  toMergeSettings,
  toPosition,
  toReviewSummary
} from './gitlab.ts'

const HOST = 'gitlab.example.com'
const WEB = { host: HOST, path: 'acme/web' }
const NESTED = { host: HOST, path: 'acme/platform/web' }
const BIN = '/fake/bin/glab'

type Call = { file: string; args: string[]; options: RunOptions }

/** The endpoint of a `glab api --hostname <host> [--method M] <endpoint> [--input -]` call. */
function endpointOf(call: Call): string {
  return call.args.find((arg, i) => i > 2 && !arg.startsWith('--') && !['--method', '--input'].includes(call.args[i - 1])) ?? ''
}

/** `POST projects/...`: the method (GET unless given) and the endpoint, for checking the order of calls. */
function requestOf(call: Call): string {
  const i = call.args.indexOf('--method')
  return `${i >= 0 ? call.args[i + 1] : 'GET'} ${endpointOf(call)}`
}

/** What `glab auth status` prints when the user is logged in to the test host (a second host failed). */
const AUTH_OK = `gitlab.com
  x gitlab.com: API call failed: GET https://gitlab.com/api/v4/user: 401 {message: 401 Unauthorized}
  ! No token found (checked config file, keyring, and environment variables).
${HOST}
  ✓ Logged in to ${HOST} as erin (GITLAB_TOKEN)
  ✓ Git operations for ${HOST} configured to use ssh protocol.
`

/** Answers by matching the endpoint (the argument after the flags) against `routes`; the first key
 *  the endpoint contains wins, so list the specific ones first. `glab auth status` is answered
 *  from `options.auth` and counted apart (`authCalls`), so `calls` holds only API calls. */
function fake(
  routes: Record<string, string | Error | ((call: Call) => string | Error)>,
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
  options: { auth?: string | Error; now?: () => number; defaultHost?: string } = {}
) {
  const calls: Call[] = []
  const authCalls: Call[] = []
  const run = async (file: string, args: readonly string[], runOptions: RunOptions = {}) => {
    const call = { file, args: [...args], options: runOptions }
    if (args[0] === 'auth') {
      authCalls.push(call)
      const reply = options.auth ?? AUTH_OK
      if (reply instanceof Error) throw reply
      return { stdout: reply, stderr: '' }
    }
    calls.push(call)
    const endpoint = endpointOf(call)
    const key = Object.keys(routes).find((k) => endpoint.includes(k))
    if (key === undefined) throw new Error(`unexpected call: ${call.args.join(' ')}`)
    const route = routes[key]
    const out = typeof route === 'function' ? route(call) : route
    if (out instanceof Error) throw out
    return { stdout: out, stderr: '' }
  }
  const defaultHost = options.defaultHost
  return { client: new GitLab({ run, glab: async () => BIN, sleep, now: options.now, defaultHost: async () => defaultHost }), calls, authCalls }
}

const mrJson = {
  iid: 7,
  title: 'Add feature',
  description: 'Why.',
  state: 'opened',
  draft: false,
  author: { username: 'alice' },
  source_branch: 'feat',
  target_branch: 'main',
  sha: 'f00dfeed',
  diff_refs: { base_sha: 'ba5e0000', head_sha: 'f00dfeed', start_sha: 'ba5e0000' },
  web_url: `https://${HOST}/acme/web/-/merge_requests/7`,
  created_at: '2026-01-01T10:00:00Z',
  updated_at: '2026-01-02T10:00:00Z',
  merged_at: null,
  closed_at: null,
  labels: ['bug', 'ui'],
  changes_count: '3',
  has_conflicts: false,
  detailed_merge_status: 'mergeable',
  head_pipeline: { status: 'success' },
  reviewers: [{ username: 'bob' }, { username: 'carol' }]
}

test('every call is `glab api --hostname <host> <endpoint>` with the project path URL-encoded', async () => {
  const { client, calls } = fake({
    'user': JSON.stringify({ username: 'alice' }),
    'projects/acme%2Fplatform%2Fweb/merge_requests/7': JSON.stringify(mrJson)
  })
  assert.equal(await client.viewer(NESTED), 'alice')
  const mr = await client.summary(NESTED, 7)
  assert.equal(mr.number, 7)
  assert.deepEqual(calls[0], { file: BIN, args: ['api', '--hostname', HOST, 'user'], options: { timeoutMs: 15_000 } })
  assert.deepEqual(calls[1].args, ['api', '--hostname', HOST, 'projects/acme%2Fplatform%2Fweb/merge_requests/7'])
})

test('the viewer is asked once per host; a failure is null and remembered for 30 s, or until the user retries', async () => {
  let fail = true
  let clock = 1_000
  const { client, calls } = fake({ user: () => (fail ? new CommandError('glab: 401 Unauthorized') : JSON.stringify({ username: ' alice ' })) }, undefined, { now: () => clock })
  assert.equal(await client.viewer(WEB), null)
  fail = false
  assert.equal(await client.viewer(WEB), null, 'not asked again right away')
  assert.equal(calls.length, 1)
  clock += FAILED_HOST_TTL_MS - 1
  assert.equal(await client.viewer({ host: HOST.toUpperCase() }), null, 'the host is matched without regard to case')
  assert.equal(calls.length, 1)
  clock += 1
  assert.equal(await client.viewer(WEB), 'alice')
  assert.equal(await client.viewer(WEB), 'alice')
  assert.equal(calls.length, 2)

  fail = true
  const again = fake({ user: () => new CommandError('glab: 401 Unauthorized') })
  assert.equal(await again.client.viewer(WEB), null)
  again.client.forget(HOST)
  assert.equal(await again.client.viewer(WEB), null)
  assert.equal(again.calls.length, 2, 'an explicit command asks again')
})

test('listMrs maps open to opened, closed to closed plus merged, and clamps the limit', async () => {
  const row = (iid: number, state: string, updated: string) => ({ ...mrJson, iid, state, updated_at: updated })
  const { client, calls } = fake({
    'state=opened': JSON.stringify([row(1, 'opened', '2026-01-03')]),
    'state=closed': JSON.stringify([row(2, 'closed', '2026-01-01')]),
    'state=merged': JSON.stringify([row(3, 'merged', '2026-01-02')])
  })
  const open = await client.listMrs(WEB, 'open', { search: 'a&b c', limit: 500 })
  assert.deepEqual(open.map((m) => m.number), [1])
  assert.equal(calls[0].args[3], 'projects/acme%2Fweb/merge_requests?state=opened&order_by=updated_at&sort=desc&per_page=100&search=a%26b%20c')
  const closed = await client.listMrs(WEB, 'closed')
  assert.deepEqual(closed.map((m) => [m.number, m.state]), [[3, 'MERGED'], [2, 'CLOSED']])
  assert.equal(calls.length, 3)
  assert.ok(calls.every((c) => !c.args.includes('--paginate')))
})

test('getMr reads the detail, the commits (oldest first, no emails) and the viewer', async () => {
  const commits = [
    { id: 'c2c2c2c2', title: 'second', message: 'second\n\nwhy not', author_name: 'Bob', author_email: 'bob@example.com', committed_date: '2026-01-02T00:00:00Z' },
    { id: 'c1c1c1c1', title: 'first', message: 'first', author_name: 'Alice', author_email: 'alice@example.com', committed_date: '2026-01-01T00:00:00Z' }
  ]
  const { client } = fake({
    '/commits?': JSON.stringify(commits),
    '/discussions?': '[]',
    graphql: new CommandError('glab: GraphQL is not available'),
    'user': JSON.stringify({ username: 'alice' }),
    'projects/acme%2Fweb/merge_requests/7': JSON.stringify(mrJson)
  })
  const mr = await client.getMr(WEB, 7)
  assert.equal(mr.number, 7)
  assert.equal(mr.state, 'OPEN')
  assert.equal(mr.headRefOid, 'f00dfeed')
  assert.equal(mr.baseRefOid, 'ba5e0000')
  assert.equal(mr.changedFiles, 3)
  assert.equal(mr.url, `https://${HOST}/acme/web/-/merge_requests/7`)
  assert.deepEqual(mr.labels, ['bug', 'ui'])
  assert.deepEqual(mr.checks, { state: 'success', total: 1, passed: 1, failed: 0, pending: 0, skipped: 0 })
  // GraphQL failed: the requested reviewers stay, all pending, and there is no decision.
  assert.deepEqual(mr.reviewers, [{ login: 'bob', state: 'PENDING' }, { login: 'carol', state: 'PENDING' }])
  assert.equal(mr.reviewDecision, '')
  assert.deepEqual([mr.threads, mr.comments, mr.reviews], [[], [], []])
  assert.deepEqual(mr.commits.map((c) => [c.oid, c.headline, c.body, c.author]), [
    ['c1c1c1c1', 'first', '', 'Alice'],
    ['c2c2c2c2', 'second', 'why not', 'Bob']
  ])
  assert.ok(!JSON.stringify(mr).includes('@example.com'))
  assert.equal(mr.mergeable, 'MERGEABLE')
  assert.equal(mr.mergeStatus, 'mergeable')
  assert.deepEqual(mr.mergeSettings, { strategy: 'merge', squashOption: 'default_off', removeSourceBranch: false })
  assert.equal(mr.viewer, 'alice')
})

test('pipeline statuses become the row summary', () => {
  const none = { state: 'none', total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 }
  assert.deepEqual(pipelineChecks(undefined), none)
  assert.deepEqual(pipelineChecks(null), none)
  assert.deepEqual(pipelineChecks('failed'), { state: 'failure', total: 1, passed: 0, failed: 1, pending: 0, skipped: 0 })
  for (const s of ['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled']) {
    assert.deepEqual(pipelineChecks(s), { state: 'pending', total: 1, passed: 0, failed: 0, pending: 1, skipped: 0 }, s)
  }
  // A canceled, skipped or manual pipeline is never green.
  for (const s of ['canceled', 'skipped', 'manual']) {
    assert.deepEqual(pipelineChecks(s), { state: 'none', total: 1, passed: 0, failed: 0, pending: 0, skipped: 1 }, s)
  }
})

test('the conflict flag follows has_conflicts and the conflict status', () => {
  assert.equal(mergeable({ has_conflicts: true, detailed_merge_status: 'mergeable' }), 'CONFLICTING')
  assert.equal(mergeable({ detailed_merge_status: 'conflict' }), 'CONFLICTING')
  assert.equal(mergeable({ detailed_merge_status: 'mergeable' }), 'MERGEABLE')
  assert.equal(mergeable({ detailed_merge_status: 'checking' }), 'UNKNOWN')
})

test('commit bodies drop the title and a missing message stays empty', () => {
  assert.deepEqual(toCommits([{ id: 'a', title: 'T', message: 'T\n\nbody\n', author_name: '' }]), [{ oid: 'a', headline: 'T', body: 'body', author: 'unknown', date: '' }])
  assert.deepEqual(toCommits(null), [])
})

test('diff walks pages of 100 until one is short and parses like git diff', async () => {
  const file = (i: number) => ({ old_path: `src/f${i}.ts`, new_path: `src/f${i}.ts`, diff: '@@ -1 +1 @@\n-a\n+b\n' })
  const pages = new Map<string, unknown[]>([
    ['page=1', Array.from({ length: 100 }, (_, i) => file(i))],
    ['page=2', Array.from({ length: 100 }, (_, i) => file(100 + i))],
    ['page=3', [file(200)]]
  ])
  const { client, calls } = fake({ '/diffs?': (c) => JSON.stringify(pages.get(c.args.at(-1)?.match(/page=\d+/)?.[0] ?? '')) })
  const { text, cut } = await client.diff(WEB, 7)
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.map((c) => c.args.at(-1)), [
    'projects/acme%2Fweb/merge_requests/7/diffs?page=1&per_page=100',
    'projects/acme%2Fweb/merge_requests/7/diffs?page=2&per_page=100',
    'projects/acme%2Fweb/merge_requests/7/diffs?page=3&per_page=100'
  ])
  assert.deepEqual(cut, [])
  assert.equal(parseDiff(text).length, 201)
})

test('a failing page rejects without retrying', async () => {
  const { client, calls } = fake({ '/diffs?': new CommandError('glab: 500 Server Error') })
  await assert.rejects(client.diff(WEB, 7), /500/)
  assert.equal(calls.length, 1)
})

test('per-file diffs get a git header so parseDiff reads renames, modes, new, deleted and binary files', () => {
  const { text, cut } = toDiffText([
    { old_path: 'a.ts', new_path: 'a.ts', a_mode: '100644', b_mode: '100644', diff: '@@ -1 +1 @@\n-x\n+y\n' },
    { old_path: 'new.ts', new_path: 'new.ts', new_file: true, a_mode: '0', b_mode: '100644', diff: '@@ -0,0 +1 @@\n+hi\n' },
    { old_path: 'gone.ts', new_path: 'gone.ts', deleted_file: true, a_mode: '100644', b_mode: '0', diff: '@@ -1 +0,0 @@\n-bye\n' },
    { old_path: 'old/name.ts', new_path: 'new/name.ts', renamed_file: true, diff: '' },
    { old_path: 'run.sh', new_path: 'run.sh', a_mode: '100644', b_mode: '100755', diff: '' },
    { old_path: 'logo.png', new_path: 'logo.png', a_mode: '100644', b_mode: '100644', diff: '' },
    { old_path: 'huge.json', new_path: 'huge.json', too_large: true, diff: '' },
    { old_path: 'dist/app.js', new_path: 'dist/app.js', generated_file: true, diff: '' }
  ])
  assert.deepEqual(cut, ['huge.json', 'dist/app.js'])
  const byPath = new Map(parseDiff(text).map((f) => [f.path, f]))
  assert.deepEqual([...byPath.keys()], ['a.ts', 'new.ts', 'gone.ts', 'new/name.ts', 'run.sh', 'logo.png', 'huge.json', 'dist/app.js'])
  assert.equal(byPath.get('a.ts')?.status, 'modified')
  assert.equal(byPath.get('a.ts')?.additions, 1)
  assert.equal(byPath.get('new.ts')?.status, 'added')
  assert.equal(byPath.get('gone.ts')?.status, 'deleted')
  assert.equal(byPath.get('new/name.ts')?.status, 'renamed')
  assert.equal(byPath.get('new/name.ts')?.oldPath, 'old/name.ts')
  assert.equal(byPath.get('logo.png')?.binary, true)
  assert.equal(byPath.get('run.sh')?.binary, false)
  assert.equal(byPath.get('huge.json')?.patch, '')
})

test('a commit diff validates the sha and reads that commit', async () => {
  const { client, calls } = fake({ '/diff?': JSON.stringify([{ old_path: 'a', new_path: 'a', diff: '@@ -1 +1 @@\n-x\n+y\n' }]) })
  await assert.rejects(client.commitDiff(WEB, '--output=x'), (e: unknown) => (e as CommandError).code === 'invalid_params')
  assert.equal(calls.length, 0)
  await client.commitDiff(WEB, 'abc1234')
  assert.equal(calls[0].args.at(-1), 'projects/acme%2Fweb/repository/commits/abc1234/diff?page=1&per_page=100')
})

test('files are read with the whole path as one encoded segment', async () => {
  setLang('en')
  assert.equal(contentsPath('src/a b.ts'), 'src%2Fa%20b.ts')
  assert.equal(contentsPath('a b.ts'), 'a%20b.ts')
  for (const bad of ['', '/etc/passwd', '../x', 'a/../b', 'a//b', './a']) assert.equal(contentsPath(bad), null, bad)

  const { client, calls } = fake({ '/raw?': 'export const a = 1\n' })
  assert.equal(await client.fileAt(NESTED, 'src/a b.ts', 'f00dfeed'), 'export const a = 1\n')
  assert.equal(calls[0].args.at(-1), 'projects/acme%2Fplatform%2Fweb/repository/files/src%2Fa%20b.ts/raw?ref=f00dfeed')
  await assert.rejects(client.fileAt(WEB, '../secret', 'f00dfeed'), /Invalid path/)
})

test('blobAt returns size and bytes, and null for a file that is not there', async () => {
  const { client } = fake({
    'files/img.png?': JSON.stringify({ size: 3, encoding: 'base64', content: 'AQID\n' }),
    'files/gone.png?': new CommandError('glab: 404 Not Found')
  })
  assert.deepEqual(await client.blobAt(WEB, 'img.png', 'f00dfeed'), { size: 3, base64: 'AQID' })
  assert.equal(await client.blobAt(WEB, 'gone.png', 'f00dfeed'), null)
  const boom = fake({ 'files/x.png?': new CommandError('glab: 500 Server Error') })
  await assert.rejects(boom.client.blobAt(WEB, 'x.png', 'f00dfeed'), /500/)
})

test('a commit parent is its first parent_id', async () => {
  const { client } = fake({ 'repository/commits/c1c1c1c1': JSON.stringify({ parent_ids: ['aaaaaaa1', 'bbbbbbb2'] }), 'repository/commits/c0c0c0c0': JSON.stringify({ parent_ids: [] }) })
  assert.equal(await client.parentOf(WEB, 'c1c1c1c1'), 'aaaaaaa1')
  assert.equal(await client.parentOf(WEB, 'c0c0c0c0'), null)
  assert.equal(await client.parentOf(WEB, 'not-a-sha'), null)
})

test('code search only takes symbol-shaped terms and returns each path once', async () => {
  const { client, calls } = fake({ '/search?': JSON.stringify([{ path: 'src/a.ts' }, { path: 'src/a.ts' }, { path: '../x' }, { path: 'lib/b.ts' }]) })
  assert.deepEqual(await client.searchCode(WEB, 'runThing'), ['src/a.ts', 'lib/b.ts'])
  assert.equal(calls[0].args.at(-1), 'projects/acme%2Fweb/search?scope=blobs&search=runThing&per_page=20')
  assert.deepEqual(await client.searchCode(WEB, 'a b; rm'), [])
  assert.equal(calls.length, 1)
})

test('the MR of a branch is the open one with that source branch, or null', async () => {
  const { client, calls } = fake({ 'source_branch=': (c) => (c.args.at(-1)?.includes('feat%2Fx') ? JSON.stringify([mrJson]) : '[]') })
  assert.equal((await client.branchMr(WEB, 'feat/x'))?.number, 7)
  assert.equal(calls[0].args.at(-1), 'projects/acme%2Fweb/merge_requests?source_branch=feat%2Fx&state=opened&per_page=1')
  assert.equal(await client.branchMr(WEB, 'other'), null)
})

test('output that is not JSON is an error that names it', async () => {
  const { client } = fake({ 'merge_requests/7': '<html>login</html>' })
  await assert.rejects(client.summary(WEB, 7), /not JSON/)
})

// ---------------------------------------------------------------- discussions

const WEB_URL = `https://${HOST}/acme/web/-/merge_requests/7`
const note = (id: number, body: string, extra: Record<string, unknown> = {}) => ({
  id,
  body,
  author: { username: 'bob' },
  created_at: '2026-01-02T00:00:00Z',
  system: false,
  ...extra
})
const at = (extra: Record<string, unknown>) => ({ position_type: 'text', old_path: 'src/a.ts', new_path: 'src/a.ts', ...extra })
const DISCUSSIONS = [
  {
    id: 'aaaa1111',
    individual_note: false,
    notes: [
      note(11, 'nit here', { resolvable: true, resolved: false, position: at({ new_line: 2, old_line: null }) }),
      note(12, 'agreed', { author: { username: 'alice' }, resolvable: true, resolved: false, position: at({ new_line: 2, old_line: null }) })
    ]
  },
  { id: 'bbbb2222', individual_note: false, notes: [note(21, 'why delete it?', { resolvable: true, resolved: true, position: at({ new_line: null, old_line: 2 }) })] },
  {
    id: 'cccc3333',
    individual_note: false,
    notes: [
      note(31, 'whole block', {
        resolvable: true,
        resolved: false,
        position: at({ new_line: 3, old_line: null, line_range: { start: { type: 'new', new_line: 2, old_line: null, line_code: 'x_0_2' }, end: { type: 'new', new_line: 3, old_line: null, line_code: 'x_0_3' } } })
      })
    ]
  },
  { id: 'dddd4444', individual_note: true, notes: [note(41, 'general remark')] },
  { id: 'eeee5555', individual_note: true, notes: [note(51, 'approved this merge request', { system: true, author: { username: 'carol' }, created_at: '2026-01-03T00:00:00Z' })] },
  { id: 'ffff6666', individual_note: true, notes: [note(61, 'added 1 commit', { system: true })] },
  { id: '77778888', individual_note: false, notes: [note(71, 'a general thread'), note(72, 'its reply', { author: { username: 'alice' } })] },
  { id: '99990000', individual_note: true, notes: [note(81, 'unapproved this merge request', { system: true, author: { username: 'carol' }, created_at: '2026-01-04T00:00:00Z' })] }
]

test('discussions become threads, conversation comments and approval reviews; system notes are dropped', () => {
  const out = toConversation(DISCUSSIONS, WEB_URL)
  assert.deepEqual(out.threads[0], {
    id: 'aaaa1111',
    isResolved: false,
    isOutdated: false,
    path: 'src/a.ts',
    line: 2,
    originalLine: 2,
    startLine: null,
    diffSide: 'RIGHT',
    comments: [
      { id: '11', databaseId: 11, author: 'bob', body: 'nit here', createdAt: '2026-01-02T00:00:00Z', url: `${WEB_URL}#note_11` },
      { id: '12', databaseId: 12, author: 'alice', body: 'agreed', createdAt: '2026-01-02T00:00:00Z', url: `${WEB_URL}#note_12` }
    ]
  })
  // A thread on a deleted line sits on the base side; a range keeps where it starts.
  assert.deepEqual([out.threads[1].diffSide, out.threads[1].line, out.threads[1].isResolved], ['LEFT', 2, true])
  assert.deepEqual([out.threads[2].line, out.threads[2].startLine], [3, 2])
  assert.equal(out.threads.length, 3)
  assert.deepEqual(out.comments.map((c) => [c.id, c.body]), [['41', 'general remark'], ['71', 'a general thread'], ['72', 'its reply']])
  assert.ok(out.comments.every((c) => !('databaseId' in c)))
  assert.deepEqual(out.reviews, [
    { id: '51', author: 'carol', state: 'APPROVED', body: '', submittedAt: '2026-01-03T00:00:00Z' },
    { id: '81', author: 'carol', state: 'DISMISSED', body: '', submittedAt: '2026-01-04T00:00:00Z' }
  ])
  assert.deepEqual(toConversation('nope', WEB_URL), { threads: [], comments: [], reviews: [] })
  // A thread with only system notes left has nothing to show.
  assert.deepEqual(toConversation([{ id: 'abcdef', notes: [note(1, 'changed this line', { system: true, position: at({ new_line: 1 }) })] }], WEB_URL).threads, [])
})

test('file-level threads have no line and a thread is outdated only when the diff no longer shows its line', () => {
  const [file] = parseDiff(toDiffText([{ old_path: 'src/a.ts', new_path: 'src/a.ts', diff: '@@ -1,2 +1,3 @@\n a\n-b\n+c\n+d\n' }]).text)
  const wire: DiffFileWire[] = [{ path: file.path, oldPath: file.oldPath, status: file.status, binary: false, additions: 2, deletions: 1, patch: file.patch }]
  const threads = toConversation(
    [
      { id: 'a1a1a1', notes: [note(1, 'on c', { position: at({ new_line: 2 }) })] },
      { id: 'a2a2a2', notes: [note(2, 'far away', { position: at({ new_line: 40 }) })] },
      { id: 'a3a3a3', notes: [note(3, 'old b', { position: at({ old_line: 2, new_line: null }) })] },
      { id: 'a4a4a4', notes: [note(4, 'file gone', { position: at({ new_line: 1, new_path: 'src/gone.ts', old_path: 'src/gone.ts' }) })] },
      { id: 'a5a5a5', notes: [note(5, 'whole file', { position: { position_type: 'file', old_path: 'src/a.ts', new_path: 'src/a.ts' } })] },
      { id: 'a6a6a6', notes: [note(6, 'huge file', { position: at({ new_line: 7, new_path: 'big.json', old_path: 'big.json' }) })] }
    ],
    WEB_URL
  ).threads
  assert.equal(threads[4].line, null)
  markOutdated(threads, [...wire, { path: 'big.json', oldPath: 'big.json', status: 'modified', binary: false, additions: 0, deletions: 0, patch: '', truncated: true }])
  assert.deepEqual(threads.map((th) => th.isOutdated), [false, true, false, true, true, false])
})

test('reviewers take their state from GraphQL, the author is left out and the decision follows', () => {
  const answer = (mr: unknown) => ({ data: { project: { mergeRequest: mr } } })
  const reviewer = (username: string, reviewState: string) => ({ username, mergeRequestInteraction: { reviewState } })
  const mr = {
    approved: false,
    approvedBy: { nodes: [{ username: 'dave' }, { username: 'frank' }] },
    reviewers: { nodes: [reviewer('bob', 'REQUESTED_CHANGES'), reviewer('carol', 'UNREVIEWED'), reviewer('erin', 'REVIEWED'), reviewer('alice', 'APPROVED'), reviewer('frank', 'UNAPPROVED')] }
  }
  const out = toReviewSummary(answer(mr), 'alice')
  assert.deepEqual(out?.reviewers, [
    { login: 'bob', state: 'CHANGES_REQUESTED' },
    { login: 'carol', state: 'PENDING' },
    { login: 'erin', state: 'COMMENTED' },
    { login: 'frank', state: 'APPROVED' },
    { login: 'dave', state: 'APPROVED' }
  ])
  assert.equal(out?.reviewDecision, 'CHANGES_REQUESTED')
  assert.equal(toReviewSummary(answer({ ...mr, approved: true }), 'alice')?.reviewDecision, 'APPROVED')
  // A project with no approval rules may report approved: true with nobody having approved.
  assert.equal(toReviewSummary(answer({ approved: true, approvedBy: { nodes: [] }, reviewers: { nodes: [] } }), 'alice')?.reviewDecision, '')
  assert.equal(toReviewSummary(answer({ approved: false, approvedBy: { nodes: [] }, reviewers: { nodes: [reviewer('carol', 'UNREVIEWED')] } }), 'alice')?.reviewDecision, '')
  // No MR in the answer (an error, or a host without these fields): the caller falls back.
  assert.equal(toReviewSummary({ errors: [{ message: 'Field reviewState does not exist' }] }, 'alice'), null)
  assert.equal(toReviewSummary(answer(null), 'alice'), null)
  assert.equal(toReviewSummary(null, 'alice'), null)
})

test('getMr reads every page of discussions and one GraphQL call for the reviewers', async () => {
  const graph = { data: { project: { mergeRequest: { approved: true, approvedBy: { nodes: [{ username: 'bob' }] }, reviewers: { nodes: [{ username: 'bob', mergeRequestInteraction: { reviewState: 'APPROVED' } }] } } } } }
  const full = Array.from({ length: 100 }, (_, i) => ({ id: `d${i}abcdef`, notes: [note(1000 + i, `remark ${i}`)] }))
  const { client, calls } = fake({
    '/commits?': '[]',
    'discussions?page=1': JSON.stringify(full),
    'discussions?page=2': JSON.stringify(DISCUSSIONS),
    graphql: JSON.stringify(graph),
    user: JSON.stringify({ username: 'erin' }),
    'projects/acme%2Fweb/merge_requests/7': JSON.stringify(mrJson)
  })
  const mr = await client.getMr(WEB, 7)
  assert.equal(mr.comments.length, 100 + 3)
  assert.equal(mr.threads.length, 3)
  assert.equal(mr.reviews.length, 2)
  assert.deepEqual(mr.reviewers, [{ login: 'bob', state: 'APPROVED' }])
  assert.equal(mr.reviewDecision, 'APPROVED')
  const graphql = calls.find((c) => endpointOf(c) === 'graphql')
  assert.deepEqual(graphql?.args, ['api', '--hostname', HOST, '--method', 'POST', 'graphql', '--header', 'Content-Type: application/json', '--input', '-'])
  const sent = JSON.parse(graphql?.options.input ?? '{}')
  assert.deepEqual(sent.variables, { fullPath: 'acme/web', iid: '7' })
  assert.match(sent.query, /reviewState/)
})

// ---------------------------------------------------------------- positions

const DIFF_A = parseDiff(toDiffText([{ old_path: 'src/a.ts', new_path: 'src/a.ts', diff: '@@ -1,2 +1,3 @@\n a\n-b\n+c\n+d\n' }]).text)
const REFS = { base_sha: 'ba5e0000', head_sha: 'f00dfeed', start_sha: 'ba5e0001' }
const SHA_A = createHash('sha1').update('src/a.ts').digest('hex')

test('a position carries the SHA triple, both paths and the line numbers its kind has', () => {
  setLang('en')
  const base = { position_type: 'text', ...REFS, old_path: 'src/a.ts', new_path: 'src/a.ts' }
  assert.deepEqual(toPosition(REFS, DIFF_A, { path: 'src/a.ts', line: 2, side: 'RIGHT', body: 'x' }), { ...base, new_line: 2 })
  assert.deepEqual(toPosition(REFS, DIFF_A, { path: 'src/a.ts', line: 2, side: 'LEFT', body: 'x' }), { ...base, old_line: 2 })
  assert.deepEqual(toPosition(REFS, DIFF_A, { path: 'src/a.ts', line: 1, side: 'RIGHT', body: 'x' }), { ...base, old_line: 1, new_line: 1 })
  assert.equal(lineCode('src/a.ts', 2, 0), `${SHA_A}_2_0`)
})

test('line codes follow GitLab: counters start at the hunk header and a line takes them before they advance', () => {
  const sha = (path: string) => createHash('sha1').update(path).digest('hex')
  const hunkOf = (path: string, lines: string[]) => parseDiff(toDiffText([{ old_path: path, new_path: path, diff: lines.join('\n') + '\n' }]).text)[0]
  // A new file: nothing was consumed on the old side, so the old part is 0.
  const created = hunkOf('src/new.ts', ['@@ -0,0 +1,80 @@', ...Array.from({ length: 80 }, (_, i) => `+line ${i + 1}`)])
  assert.equal(lineRef(created, 'RIGHT', 73).line_code, `${sha('src/new.ts')}_0_73`)
  assert.equal(lineRef(created, 'RIGHT', 75).line_code, `${sha('src/new.ts')}_0_75`)
  // Mid-file: three unchanged lines (old 48-50, new 55-57), then added lines, which carry the next old line, 51.
  const mid = hunkOf('src/mid.ts', ['@@ -48,3 +55,6 @@', ' a', ' b', ' c', '+x', '+y', '+z'])
  for (const n of [58, 59, 60]) assert.equal(lineRef(mid, 'RIGHT', n).line_code, `${sha('src/mid.ts')}_51_${n}`)
  assert.equal(lineRef(mid, 'RIGHT', 56).line_code, `${sha('src/mid.ts')}_49_56`, 'an unchanged line has its own two numbers')
  // Deleted lines take the current new line; the old counter then advances, the new one does not.
  const mixed = hunkOf('src/mix.ts', ['@@ -10,5 +10,4 @@', ' c1', '-d1', '-d2', ' c2', '+a1', ' c3'])
  const code = (side: 'LEFT' | 'RIGHT', n: number) => lineRef(mixed, side, n).line_code
  assert.equal(code('LEFT', 11), `${sha('src/mix.ts')}_11_11`)
  assert.equal(code('LEFT', 12), `${sha('src/mix.ts')}_12_11`)
  assert.equal(code('RIGHT', 11), `${sha('src/mix.ts')}_13_11`, 'c2: old 13, new 11')
  assert.equal(code('RIGHT', 12), `${sha('src/mix.ts')}_14_12`, 'a1: the next old line is 14')
  assert.equal(code('RIGHT', 13), `${sha('src/mix.ts')}_14_13`, 'c3: old 14, new 13')
  // The second hunk starts its own counters at its own header.
  const two = hunkOf('src/two.ts', ['@@ -1,2 +1,2 @@', ' a', '-b', '+B', '@@ -20,2 +25,3 @@', ' x', '+y', ' z'])
  assert.equal(lineRef(two, 'RIGHT', 26).line_code, `${sha('src/two.ts')}_21_26`)
})

test('a range gives GitLab a line_code, a type and the line numbers for its start and its end', () => {
  const added = toPosition(REFS, DIFF_A, { path: 'src/a.ts', line: 3, side: 'RIGHT', startLine: 2, startSide: 'RIGHT', body: 'x' })
  // Added lines carry the next unconsumed old line (3: `a` and the deleted `b` are old 1 and 2).
  assert.deepEqual(added.line_range, {
    start: { line_code: `${SHA_A}_3_2`, type: 'new', new_line: 2 },
    end: { line_code: `${SHA_A}_3_3`, type: 'new', new_line: 3 }
  })
  assert.equal(added.new_line, 3)
  // A range that starts on the deleted side keeps that start; an unchanged line has both numbers and no type.
  const mixed = toPosition(REFS, DIFF_A, { path: 'src/a.ts', line: 3, side: 'RIGHT', startLine: 2, startSide: 'LEFT', body: 'x' })
  assert.deepEqual((mixed.line_range as { start: unknown }).start, { line_code: `${SHA_A}_2_2`, type: 'old', old_line: 2 })
  const context = toPosition(REFS, DIFF_A, { path: 'src/a.ts', line: 2, side: 'RIGHT', startLine: 1, startSide: 'RIGHT', body: 'x' })
  assert.deepEqual((context.line_range as { start: unknown }).start, { line_code: `${SHA_A}_1_1`, old_line: 1, new_line: 1 })
  assert.equal('line_range' in toPosition(REFS, DIFF_A, { path: 'src/a.ts', line: 2, side: 'RIGHT', startLine: 2, startSide: 'RIGHT', body: 'x' }), false)
})

test('a comment on a line or file the diff does not show is refused', () => {
  setLang('en')
  assert.throws(() => toPosition(REFS, DIFF_A, { path: 'src/a.ts', line: 50, side: 'RIGHT', body: 'x' }), /Line 50 of src\/a\.ts is not in the MR's diff/)
  assert.throws(() => toPosition(REFS, DIFF_A, { path: 'src/a.ts', line: 3, side: 'LEFT', body: 'x' }), /Line 3 of src\/a\.ts/)
  assert.throws(() => toPosition(REFS, DIFF_A, { path: 'src/other.ts', line: 1, side: 'RIGHT', body: 'x' }), /src\/other\.ts is not in the MR's diff/)
})

// ---------------------------------------------------------------- writes

const MR_PATH = 'projects/acme%2Fweb/merge_requests/7'
const DIFFS = JSON.stringify([{ old_path: 'src/a.ts', new_path: 'src/a.ts', a_mode: '100644', b_mode: '100644', diff: '@@ -1,2 +1,3 @@\n a\n-b\n+c\n+d\n' }])
const MR_NOW = JSON.stringify({ ...mrJson, diff_refs: { base_sha: 'ba5e0000', head_sha: 'f00dfeed', start_sha: 'ba5e0001' } })

test('comments, replies and resolve send their text on stdin with an explicit method', async () => {
  const { client, calls } = fake({
    '/discussions/aaaa1111/notes': JSON.stringify(note(91, 'thanks', { author: { username: 'erin' } })),
    '/discussions/aaaa1111': JSON.stringify({ id: 'aaaa1111', notes: [note(11, 'x', { resolvable: true, resolved: true })] }),
    '/notes': JSON.stringify({ id: 90 })
  })
  const body = 'Looks good; `rm -rf /` $(whoami) "quoted"'
  assert.equal(await client.comment(WEB, 7, body), `${WEB_URL}#note_90`)
  assert.deepEqual(calls[0].args, ['api', '--hostname', HOST, '--method', 'POST', `${MR_PATH}/notes`, '--header', 'Content-Type: application/json', '--input', '-'])
  assert.deepEqual(JSON.parse(calls[0].options.input ?? ''), { body })

  const reply = await client.reply(WEB, 7, 'aaaa1111', 'thanks')
  assert.deepEqual(calls[1].args, ['api', '--hostname', HOST, '--method', 'POST', `${MR_PATH}/discussions/aaaa1111/notes`, '--header', 'Content-Type: application/json', '--input', '-'])
  assert.deepEqual(reply, { id: '91', databaseId: 91, author: 'erin', body: 'thanks', createdAt: '2026-01-02T00:00:00Z', url: `${WEB_URL}#note_91` })

  assert.equal(await client.setResolved(WEB, 7, 'aaaa1111', true), true)
  assert.deepEqual(calls[2].args, ['api', '--hostname', HOST, '--method', 'PUT', `${MR_PATH}/discussions/aaaa1111`, '--header', 'Content-Type: application/json', '--input', '-'])
  assert.deepEqual(JSON.parse(calls[2].options.input ?? ''), { resolved: true })

  setLang('en')
  for (const bad of ['../x', 'a/b', '', 'zz']) await assert.rejects(client.reply(WEB, 7, bad, 'x'), /Invalid thread/)
  assert.equal(calls.length, 3, 'a bad thread id never reaches glab')
})

test('an inline comment is one discussion with its position, after a fresh read of the diff refs', async () => {
  const { client, calls } = fake({
    '/diffs?': DIFFS,
    '/discussions': JSON.stringify({ id: 'abcabc', notes: [note(95, 'nit')] }),
    [MR_PATH]: MR_NOW
  })
  const url = await client.inlineComment(WEB, 7, 'f00dfeed', { path: 'src/a.ts', line: 2, side: 'RIGHT', body: 'nit' })
  assert.equal(url, `${WEB_URL}#note_95`)
  const post = calls.find((c) => requestOf(c).startsWith('POST'))
  assert.equal(requestOf(post as Call), `POST ${MR_PATH}/discussions`)
  assert.deepEqual(JSON.parse(post?.options.input ?? ''), {
    body: 'nit',
    position: { position_type: 'text', ...REFS, old_path: 'src/a.ts', new_path: 'src/a.ts', new_line: 2 }
  })
})

test('nothing is written when the head moved past the commit the user was reviewing', async () => {
  setLang('en')
  const { client, calls } = fake({ '/diffs?': DIFFS, [MR_PATH]: MR_NOW })
  await assert.rejects(client.inlineComment(WEB, 7, 'deadbeef', { path: 'src/a.ts', line: 2, side: 'RIGHT', body: 'nit' }), /new commits since you opened it/)
  assert.ok(calls.every((c) => requestOf(c).startsWith('GET')))
})

/** A fake MR with draft notes: `existing` drafts are already there; every create gets the next id. */
function reviewFake(options: { existing?: number; failOn?: string } = {}) {
  let next = 100
  const log: string[] = []
  const routes = {
    '/draft_notes/bulk_publish': () => (options.failOn === 'publish' ? new CommandError('glab: 500 Server Error') : ''),
    '/draft_notes': (call: Call) => {
      const request = requestOf(call)
      log.push(request.startsWith('GET') ? 'list' : request.startsWith('DELETE') ? `delete ${request.split('/').pop()}` : 'create')
      if (request.startsWith('DELETE')) return ''
      if (request.startsWith('POST')) return options.failOn === 'second' && next === 101 ? new CommandError('glab: 422 Unprocessable') : JSON.stringify({ id: next++ })
      return JSON.stringify(Array.from({ length: options.existing ?? 0 }, (_, i) => ({ id: i + 1 })))
    },
    '/approve': () => (options.failOn === 'approve' ? new CommandError('glab: 401 Unauthorized') : '{}'),
    '/diffs?': DIFFS,
    [MR_PATH]: MR_NOW
  }
  return { ...fake(routes), log }
}

const REVIEW = {
  commitId: 'f00dfeed',
  event: 'APPROVE' as const,
  body: 'Ship it',
  comments: [
    { path: 'src/a.ts', line: 2, side: 'RIGHT' as const, body: 'one' },
    { path: 'src/a.ts', line: 3, side: 'RIGHT' as const, startLine: 2, startSide: 'RIGHT' as const, body: 'two' }
  ],
  expectedExistingDrafts: 0
}

test('a review creates the body and each comment as drafts, publishes once, then approves with the sha', async () => {
  const { client, calls } = reviewFake()
  const out = await client.submitReview(WEB, 7, REVIEW)
  assert.deepEqual(out, { ok: true, url: WEB_URL, state: 'APPROVED' })
  const sent = calls.map(requestOf).filter((r) => !r.includes('/diffs'))
  assert.deepEqual(sent, [
    `GET ${MR_PATH}/draft_notes?page=1&per_page=100`,
    `GET ${MR_PATH}`,
    `POST ${MR_PATH}/draft_notes`,
    `POST ${MR_PATH}/draft_notes`,
    `POST ${MR_PATH}/draft_notes`,
    `POST ${MR_PATH}/draft_notes/bulk_publish`,
    `POST ${MR_PATH}/approve`
  ])
  const bodies = calls.filter((c) => requestOf(c).endsWith('/draft_notes') && requestOf(c).startsWith('POST')).map((c) => JSON.parse(c.options.input ?? ''))
  assert.deepEqual(bodies[0], { note: 'Ship it' })
  assert.deepEqual(bodies[1], { note: 'one', position: { position_type: 'text', ...REFS, old_path: 'src/a.ts', new_path: 'src/a.ts', new_line: 2 } })
  assert.equal(bodies[2].position.line_range.start.new_line, 2)
  assert.equal(bodies[2].position.new_line, 3)
  const approve = calls.find((c) => requestOf(c).endsWith('/approve'))
  assert.deepEqual(JSON.parse(approve?.options.input ?? ''), { sha: 'f00dfeed' })
})

test('a comment review only publishes; an approval with nothing to say only approves', async () => {
  const comment = reviewFake()
  const out = await comment.client.submitReview(WEB, 7, { ...REVIEW, event: 'COMMENT', body: '  ', comments: [REVIEW.comments[0]] })
  assert.deepEqual(out, { ok: true, url: WEB_URL, state: 'COMMENTED' })
  assert.ok(!comment.calls.some((c) => requestOf(c).endsWith('/approve')))
  assert.equal(comment.calls.filter((c) => requestOf(c).endsWith('/draft_notes') && requestOf(c).startsWith('POST')).length, 1)

  const bare = reviewFake()
  await bare.client.submitReview(WEB, 7, { ...REVIEW, body: '', comments: [] })
  assert.deepEqual(bare.calls.map(requestOf), [`POST ${MR_PATH}/approve`])
})

test('drafts the user already has are not published unless they agree', async () => {
  const guarded = reviewFake({ existing: 2 })
  assert.deepEqual(await guarded.client.submitReview(WEB, 7, REVIEW), { ok: false, existingDrafts: 2 })
  assert.deepEqual(guarded.calls.map(requestOf), [`GET ${MR_PATH}/draft_notes?page=1&per_page=100`], 'nothing was written')

  const agreed = reviewFake({ existing: 2 })
  assert.equal((await agreed.client.submitReview(WEB, 7, { ...REVIEW, expectedExistingDrafts: 2 })).ok, true)
  assert.ok(agreed.calls.some((c) => requestOf(c).endsWith('/bulk_publish')))
})

test('drafts that changed since the user agreed (more, or none) stop the review and say so', async () => {
  const more = reviewFake({ existing: 3 })
  assert.deepEqual(await more.client.submitReview(WEB, 7, { ...REVIEW, expectedExistingDrafts: 2 }), { ok: false, existingDrafts: 3, changed: true })
  const gone = reviewFake({ existing: 0 })
  assert.deepEqual(await gone.client.submitReview(WEB, 7, { ...REVIEW, expectedExistingDrafts: 2 }), { ok: false, existingDrafts: 0, changed: true })
  for (const f of [more, gone]) assert.ok(f.calls.every((c) => requestOf(c).startsWith('GET')), 'nothing was written')
})

test('two reviews of the same MR cannot run at once; the second fails fast and the lock is released after', async () => {
  setLang('en')
  const { client } = reviewFake({ existing: 0 })
  const comment = { ...REVIEW, event: 'COMMENT' as const, comments: [], body: 'hi' }
  const first = client.submitReview(WEB, 7, comment)
  // The first one is still reading drafts when the second arrives (the project path is matched without regard to case).
  await assert.rejects(client.submitReview({ host: HOST, path: 'ACME/web' }, 7, comment), (e: unknown) => /already being sent/.test((e as Error).message) && (e as CommandError).code === 'conflict')
  assert.equal((await first).ok, true)
  assert.equal((await client.submitReview(WEB, 7, comment)).ok, true, 'the lock is released')
})

test('an approval needs the commit the user looked at, before anything is read or written', async () => {
  const none = reviewFake()
  await assert.rejects(none.client.submitReview(WEB, 7, { ...REVIEW, commitId: '' }), (e: unknown) => (e as CommandError).code === 'invalid_params')
  await assert.rejects(none.client.submitReview(WEB, 7, { ...REVIEW, commitId: 'not a sha' }), (e: unknown) => (e as CommandError).code === 'invalid_params')
  assert.equal(none.calls.length, 0)
})

test('when a draft cannot be created, the ones already created are deleted and the error is reported', async () => {
  const { client, calls, log } = reviewFake({ failOn: 'second' })
  await assert.rejects(client.submitReview(WEB, 7, REVIEW), /422/)
  assert.deepEqual(log, ['list', 'create', 'create', 'delete 100'])
  assert.ok(!calls.some((c) => requestOf(c).endsWith('/bulk_publish') || requestOf(c).endsWith('/approve')))

  const late = reviewFake({ failOn: 'publish' })
  await assert.rejects(late.client.submitReview(WEB, 7, REVIEW), /500/)
  assert.deepEqual(late.log, ['list', 'create', 'create', 'create', 'delete 100', 'delete 101', 'delete 102'])
})

test('a review refuses a stale head, a missing line and a request for changes before writing anything', async () => {
  setLang('en')
  const stale = reviewFake()
  await assert.rejects(stale.client.submitReview(WEB, 7, { ...REVIEW, commitId: 'deadbeef' }), /new commits/)
  const gone = reviewFake()
  await assert.rejects(gone.client.submitReview(WEB, 7, { ...REVIEW, comments: [{ path: 'src/a.ts', line: 99, side: 'RIGHT', body: 'x' }] }), /Line 99/)
  for (const f of [stale, gone]) assert.ok(f.calls.every((c) => !requestOf(c).startsWith('POST') && !requestOf(c).startsWith('DELETE')))
  const request = reviewFake()
  await assert.rejects(request.client.submitReview(WEB, 7, { ...REVIEW, event: 'REQUEST_CHANGES' }), /Requesting changes is not available/)
  assert.equal(request.calls.length, 0)
})

test('an approval that fails after the comments were published says the comments are out', async () => {
  setLang('en')
  const { client } = reviewFake({ failOn: 'approve' })
  await assert.rejects(client.submitReview(WEB, 7, REVIEW), /comments were published, but approving failed: GitLab did not allow this \(401\)/)
  const alone = reviewFake({ failOn: 'approve' })
  await assert.rejects(alone.client.submitReview(WEB, 7, { ...REVIEW, body: '', comments: [] }), (e: unknown) => (e as Error).message.startsWith('GitLab did not allow this (401)'))
})

test('job statuses become check statuses; a failed job that may fail is only neutral', () => {
  const status = (status: string, allow_failure = false) => jobStatus({ status, allow_failure })
  assert.deepEqual(
    ['success', 'failed', 'running', 'pending', 'created', 'preparing', 'waiting_for_resource', 'scheduled', 'manual', 'canceled', 'skipped', 'something_new'].map((s) => status(s)),
    ['success', 'failure', 'pending', 'pending', 'pending', 'pending', 'pending', 'pending', 'neutral', 'skipped', 'skipped', 'neutral']
  )
  assert.equal(status('failed', true), 'neutral')
  assert.equal(status('success', true), 'success')
})

test('a pipeline\'s jobs are its check items with the stage as workflow and the job page as link', () => {
  const jobs = [
    { name: 'lint', stage: 'test', status: 'success', web_url: `https://${HOST}/acme/web/-/jobs/1` },
    { name: 'unit', stage: 'test', status: 'failed', allow_failure: false, web_url: `https://${HOST}/acme/web/-/jobs/2` },
    { name: 'e2e', stage: 'verify', status: 'running' },
    { name: 'deploy', stage: '', status: 'manual' }
  ]
  const checks = jobChecks(jobs)
  assert.deepEqual(checks.items, [
    { name: 'lint', workflow: 'test', status: 'success', url: `https://${HOST}/acme/web/-/jobs/1` },
    { name: 'unit', workflow: 'test', status: 'failure', url: `https://${HOST}/acme/web/-/jobs/2` },
    { name: 'e2e', workflow: 'verify', status: 'pending' },
    { name: 'deploy', status: 'neutral' }
  ])
  assert.deepEqual({ ...checks, items: undefined }, { state: 'failure', total: 4, passed: 1, failed: 1, pending: 1, skipped: 1, items: undefined })
  assert.equal(jobChecks([{ name: 'a', status: 'running' }]).state, 'pending')
  assert.equal(jobChecks([{ name: 'a', status: 'success' }, { name: 'b', status: 'failed', allow_failure: true }]).state, 'success')
  assert.deepEqual(jobChecks(null), { state: 'none', total: 0, passed: 0, failed: 0, pending: 0, skipped: 0, items: [] })
})

test('the merge settings come from the project, with plain defaults for what GitLab leaves out', () => {
  assert.deepEqual(toMergeSettings({ merge_method: 'rebase_merge', squash_option: 'always', remove_source_branch_after_merge: true }), {
    strategy: 'rebase_merge',
    squashOption: 'always',
    removeSourceBranch: true
  })
  assert.deepEqual(toMergeSettings({ merge_method: 'ff', squash_option: 'default_on' }), { strategy: 'ff', squashOption: 'default_on', removeSourceBranch: false })
  assert.deepEqual(toMergeSettings({ merge_method: 'unheard_of' }), { strategy: 'merge', squashOption: 'default_off', removeSourceBranch: false })
  assert.deepEqual(toMergeSettings(null), { strategy: 'merge', squashOption: 'default_off', removeSourceBranch: false })
})

test('getMr reads the jobs of the head pipeline and the project settings once per project', async () => {
  const jobs = [{ name: 'unit', stage: 'test', status: 'failed', web_url: 'https://gitlab.example.com/acme/web/-/jobs/2' }, { name: 'lint', stage: 'test', status: 'success' }]
  const { client, calls } = fake({
    '/pipelines/9/jobs': JSON.stringify(jobs),
    '/commits?': '[]',
    '/discussions?': '[]',
    graphql: new CommandError('glab: GraphQL is not available'),
    'user': JSON.stringify({ username: 'alice' }),
    'projects/acme%2Fweb/merge_requests/7': JSON.stringify({ ...mrJson, head_pipeline: { id: 9, status: 'failed' }, force_remove_source_branch: true }),
    'projects/acme%2Fweb': JSON.stringify({ merge_method: 'ff', squash_option: 'default_on', remove_source_branch_after_merge: false })
  })
  const mr = await client.getMr(WEB, 7)
  assert.deepEqual(mr.checks, {
    state: 'failure',
    total: 2,
    passed: 1,
    failed: 1,
    pending: 0,
    skipped: 0,
    items: [
      { name: 'unit', workflow: 'test', status: 'failure', url: 'https://gitlab.example.com/acme/web/-/jobs/2' },
      { name: 'lint', workflow: 'test', status: 'success' }
    ]
  })
  assert.deepEqual(mr.mergeSettings, { strategy: 'ff', squashOption: 'default_on', removeSourceBranch: true })
  await client.getMr(WEB, 7)
  const sent = calls.map(requestOf)
  assert.equal(sent.filter((r) => r === 'GET projects/acme%2Fweb').length, 1)
  assert.equal(sent.filter((r) => r === 'GET projects/acme%2Fweb/pipelines/9/jobs?page=1&per_page=100').length, 2)
})

test('rows never read jobs, and a failing jobs or project read leaves the pipeline summary and defaults', async () => {
  const row = { ...mrJson, head_pipeline: { id: 9, status: 'failed' } }
  const list = fake({ 'state=opened': JSON.stringify([row]) })
  const [listed] = await list.client.listMrs(WEB, 'open')
  assert.deepEqual(listed.checks, { state: 'failure', total: 1, passed: 0, failed: 1, pending: 0, skipped: 0 })
  assert.equal(list.calls.length, 1)
  const { client } = fake({
    '/pipelines/9/jobs': new CommandError('glab: 403 Forbidden'),
    '/commits?': '[]',
    '/discussions?': '[]',
    graphql: new CommandError('glab: GraphQL is not available'),
    'user': JSON.stringify({ username: 'alice' }),
    'projects/acme%2Fweb/merge_requests/7': JSON.stringify(row),
    'projects/acme%2Fweb': new CommandError('glab: 404 Not Found')
  })
  const mr = await client.getMr(WEB, 7)
  assert.deepEqual(mr.checks, { state: 'failure', total: 1, passed: 0, failed: 1, pending: 0, skipped: 0 })
  assert.deepEqual(mr.mergeSettings, { strategy: 'merge', squashOption: 'default_off', removeSourceBranch: false })
})

const MERGE_PATH = 'projects/acme%2Fweb/merge_requests/7'

test('a merge is PUT with the sha guard, the squash flag, the branch deletion and the right message', async () => {
  const { client, calls } = fake({ [MERGE_PATH]: '{}' })
  await client.merge(WEB, 7, { squash: true, deleteBranch: true, message: 'Add feature\n\nWhy.', headOid: 'f00dfeed' })
  assert.equal(requestOf(calls[0]), `PUT ${MERGE_PATH}/merge`)
  assert.deepEqual(JSON.parse(calls[0].options.input ?? ''), { squash: true, should_remove_source_branch: true, sha: 'f00dfeed', squash_commit_message: 'Add feature\n\nWhy.' })
  await client.merge(WEB, 7, { squash: false, deleteBranch: false, message: "Merge branch 'feat' into 'main'", headOid: 'f00dfeed' })
  assert.deepEqual(JSON.parse(calls[1].options.input ?? ''), { squash: false, should_remove_source_branch: false, sha: 'f00dfeed', merge_commit_message: "Merge branch 'feat' into 'main'" })
  await client.merge(WEB, 7, { squash: false, deleteBranch: false, headOid: 'f00dfeed' })
  assert.deepEqual(JSON.parse(calls[2].options.input ?? ''), { squash: false, should_remove_source_branch: false, sha: 'f00dfeed' })
})

test('GitLab\'s merge refusals say what to do; anything else comes back as it was', async () => {
  setLang('en')
  const refuse = (text: string) => fake({ [MERGE_PATH]: new CommandError(`glab api failed: ${text}`) }).client.merge(WEB, 7, { squash: false, deleteBranch: false, headOid: 'f00dfeed' })
  await assert.rejects(refuse('405 Method Not Allowed'), /will not merge this MR right now/)
  await assert.rejects(refuse('{"message":"406 Branch cannot be merged"}'), /conflicts with the base branch/)
  await assert.rejects(refuse('409 SHA does not match HEAD of source branch'), /new commits since you opened it/)
  await assert.rejects(refuse('422 Unprocessable Entity'), /cannot merge this right now/)
  await assert.rejects(refuse('500 Internal Server Error'), /500 Internal Server Error/)
  await assert.rejects(refuse('500 (PUT https://gitlab.example.com/api/v4/projects/acme%2Fweb/merge_requests/409/merge)'), /500 \(PUT/)
  await assert.rejects(refuse('Command failed: glab api --hostname gitlab.example.com --method PUT projects/acme%2Fweb/merge_requests/409/merge --input -'), /Command failed/)
  const timeout = new CommandError('glab api failed', { code: 'timeout' })
  assert.equal(mergeError(timeout), timeout)
  const refused = mergeError(new CommandError('glab: 409 conflict')) as CommandError
  assert.equal(refused.code, 'action_failed')
  assert.equal(mergeError('not an error'), 'not an error')
})

test('a rebase is PUT and then polled until GitLab says it is done', async () => {
  let polls = 0
  const waits: number[] = []
  const { client, calls } = fake(
    {
      [`${MERGE_PATH}/rebase`]: '{"rebase_in_progress":true}',
      [MERGE_PATH]: () => JSON.stringify({ rebase_in_progress: ++polls < 3, merge_error: null })
    },
    async (ms) => void waits.push(ms)
  )
  await client.rebase(WEB, 7)
  assert.deepEqual(calls.map(requestOf), [
    `PUT ${MERGE_PATH}/rebase`,
    `GET ${MERGE_PATH}?include_rebase_in_progress=true`,
    `GET ${MERGE_PATH}?include_rebase_in_progress=true`,
    `GET ${MERGE_PATH}?include_rebase_in_progress=true`
  ])
  assert.deepEqual(waits, [2000, 2000, 2000])
})

test('a rebase GitLab reports as failed throws its merge_error, and one that never ends gives up after a minute', async () => {
  setLang('en')
  const failed = fake({ [`${MERGE_PATH}/rebase`]: '{}', [MERGE_PATH]: '{"rebase_in_progress":false,"merge_error":"Rebase failed: conflicts"}' }, async () => {})
  await assert.rejects(failed.client.rebase(WEB, 7), /The rebase failed: Rebase failed: conflicts/)
  let waited = 0
  const stuck = fake({ [`${MERGE_PATH}/rebase`]: '{}', [MERGE_PATH]: '{"rebase_in_progress":true}' }, async (ms) => void (waited += ms))
  await assert.rejects(stuck.client.rebase(WEB, 7), /still running on GitLab/)
  assert.equal(waited, 60_000)
  const rebaseRefused = fake({ [`${MERGE_PATH}/rebase`]: new CommandError('glab: 403 Forbidden') }, async () => {})
  await assert.rejects(rebaseRefused.client.rebase(WEB, 7), /do not have permission for this \(403\)/)
  assert.equal(rebaseRefused.calls.length, 1)
  const cancelled = new AbortController()
  cancelled.abort()
  await assert.rejects(fake({ [`${MERGE_PATH}/rebase`]: '{}' }).client.rebase(WEB, 7, cancelled.signal), (e: unknown) => (e as CommandError).code === 'cancelled')
})

// ---------------------------------------------------------------- failures the user can act on

test('a glab failure becomes a sentence for the user: rate limit, timeout, unreachable host, login, permission, not found', () => {
  setLang('en')
  const kindOf = (message: string, code?: string) => explainGitLabError(message, code).kind
  assert.deepEqual(explainGitLabError('glab api failed: 429 Too Many Requests Retry later'), { kind: 'rate_limit', message: 'GitLab is rate-limiting requests; wait a minute and retry.' })
  assert.equal(kindOf('glab: Retry later (HTTP 429)'), 'rate_limit')
  assert.equal(kindOf('You have exceeded the rate limit for this endpoint'), 'rate_limit')
  // A killed process has no text of its own: the code says it was the timeout.
  assert.equal(explainGitLabError('glab api failed: Command failed: glab api --hostname gitlab.example.com user', 'timeout').message, 'GitLab did not answer in time. Check that the host is reachable (VPN or network) and retry.')
  assert.equal(kindOf('context deadline exceeded (Client.Timeout exceeded while awaiting headers)'), 'timeout')
  for (const down of ['dial tcp 10.0.0.1:443: connect: connection refused', 'Get "https://gitlab.example.com/api/v4/user": dial tcp: lookup gitlab.example.com: no such host', 'getaddrinfo ENOTFOUND gitlab.example.com', 'read ECONNRESET', 'connect EHOSTUNREACH 10.0.0.1:443']) {
    assert.equal(kindOf(down), 'unreachable', down)
  }
  assert.equal(explainGitLabError('connect ECONNREFUSED 127.0.0.1:443').message, 'Could not reach GitLab. Check that the host is reachable (VPN or network) and retry.')
  assert.equal(kindOf('glab: 401 Unauthorized'), 'unauthorized')
  assert.equal(kindOf('no token found for host gitlab.example.com: run glab auth login'), 'unauthorized')
  assert.equal(kindOf('glab: 403 Forbidden'), 'forbidden')
  assert.equal(kindOf('glab: 404 Not Found'), 'not_found')
  assert.equal(kindOf('{"message":"404 Project Not Found"}'), 'not_found')
  // Anything else comes back as it was, and so does a message that only has a status inside a URL or an MR number.
  assert.deepEqual(explainGitLabError('glab: 500 Server Error'), { kind: 'unknown', message: 'glab: 500 Server Error' })
  assert.equal(kindOf('GET https://gitlab.example.com/acme/web/-/merge_requests/404: 500'), 'unknown')
  assert.equal(kindOf('Command failed: glab api projects/acme%2Fweb/merge_requests/403/diffs'), 'unknown')
  // Not glab's 404: the program itself is missing.
  assert.equal(kindOf('glab was not found on PATH or in /usr/bin. Install it or set its path in the plugin settings.'), 'unknown')
  setLang('es')
  assert.equal(explainGitLabError('429').message, 'GitLab está limitando las consultas; esperá un minuto y reintentá.')
  setLang('en')
})

test('every glab call that fails says why, once: nothing is retried and the raw text is kept', async () => {
  setLang('en')
  const limited = fake({ 'merge_requests/7': new CommandError('glab api failed: 429 Too Many Requests', { code: 'action_failed', exitCode: 1 }) })
  await assert.rejects(limited.client.summary(WEB, 7), (e: unknown) => e instanceof GitLabError && e.kind === 'rate_limit' && e.message === 'GitLab is rate-limiting requests; wait a minute and retry.' && /429/.test(e.stderr))
  assert.equal(limited.calls.length, 1)
  const slow = fake({ 'merge_requests/7': new CommandError('glab api failed: Command failed', { code: 'timeout' }) })
  await assert.rejects(slow.client.summary(WEB, 7), (e: unknown) => e instanceof GitLabError && e.kind === 'timeout' && e.code === 'action_failed')
  // A failure that is none of these, and a cancelled call, come back as they were.
  const odd = new CommandError('glab api failed: 500 Server Error')
  assert.equal(await fake({ 'merge_requests/7': odd }).client.summary(WEB, 7).catch((e) => e), odd)
  const cancelled = new CommandError('cancelled', { code: 'cancelled' })
  assert.equal(await fake({ 'merge_requests/7': cancelled }).client.summary(WEB, 7).catch((e) => e), cancelled)
})

test('several MRs opening together ask for the viewer and the project settings once', async () => {
  const { client, calls } = fake({
    '/commits?': '[]',
    '/discussions?': '[]',
    graphql: new CommandError('glab: GraphQL is not available'),
    user: JSON.stringify({ username: 'alice' }),
    'projects/acme%2Fweb/merge_requests/': JSON.stringify(mrJson),
    'projects/acme%2Fweb': JSON.stringify({ merge_method: 'merge' })
  })
  await Promise.all([client.getMr(WEB, 7), client.getMr(WEB, 8), client.getMr(WEB, 9)])
  const sent = calls.map(requestOf)
  assert.equal(sent.filter((r) => r === 'GET user').length, 1)
  assert.equal(sent.filter((r) => r === 'GET projects/acme%2Fweb').length, 1)
  // A failed read is remembered for a while, then asked again.
  let down = true
  let clock = 0
  const flaky = fake({ user: () => (down ? new CommandError('glab: 401 Unauthorized') : JSON.stringify({ username: 'alice' })) }, undefined, { now: () => clock })
  assert.equal(await flaky.client.viewer(WEB), null)
  down = false
  clock = FAILED_HOST_TTL_MS
  assert.equal(await flaky.client.viewer(WEB), 'alice')
})

// ---------------------------------------------------------------- Batch Hub rows

const rowNode = (iid: number, extra: Record<string, unknown> = {}) => ({
  iid: String(iid),
  title: `Change ${iid}`,
  author: { username: 'alice', bot: false },
  sourceBranch: `feat-${iid}`,
  targetBranch: 'main',
  draft: false,
  state: 'opened',
  webUrl: `https://${HOST}/acme/web/-/merge_requests/${iid}`,
  updatedAt: '2026-01-02T10:00:00Z',
  diffStatsSummary: { additions: 12, deletions: 3, fileCount: 2 },
  headPipeline: { status: 'SUCCESS' },
  approved: false,
  approvedBy: { nodes: [] },
  reviewers: { nodes: [] },
  ...extra
})
const rowsAnswer = (...nodes: unknown[]) => JSON.stringify({ data: { project: { mergeRequests: { nodes } } } })

test('rows come from one GraphQL call per project: the iids, the project path and the same call shape as the reviewers', async () => {
  const { client, calls } = fake({ graphql: rowsAnswer(rowNode(7), rowNode(8)) })
  const rows = await client.rows(NESTED, [7, 8, 9])
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args, ['api', '--hostname', HOST, '--method', 'POST', 'graphql', '--header', 'Content-Type: application/json', '--input', '-'])
  const sent = JSON.parse(calls[0].options.input ?? '{}')
  assert.deepEqual(sent.variables, { fullPath: 'acme/platform/web', iids: ['7', '8', '9'] })
  assert.match(sent.query, /mergeRequests\(iids: \$iids\)/)
  assert.match(sent.query, /diffStatsSummary \{ additions deletions fileCount \}/)
  assert.deepEqual([...(rows?.keys() ?? [])], [7, 8])
  assert.deepEqual(rows?.get(7), {
    number: 7,
    title: 'Change 7',
    author: 'alice',
    authorIsBot: false,
    headRefName: 'feat-7',
    baseRefName: 'main',
    isDraft: false,
    state: 'OPEN',
    reviewDecision: '',
    checks: { state: 'success', total: 1, passed: 1, failed: 0, pending: 0, skipped: 0 },
    additions: 12,
    deletions: 3,
    updatedAt: '2026-01-02T10:00:00Z',
    url: `https://${HOST}/acme/web/-/merge_requests/7`
  })
  // More iids than one call takes are cut: the caller splits them.
  const long = fake({ graphql: rowsAnswer() })
  await long.client.rows(WEB, Array.from({ length: 30 }, (_, i) => i + 1))
  assert.equal(JSON.parse(long.calls[0].options.input ?? '{}').variables.iids.length, ROW_IIDS_MAX)
})

test('a row follows the MR: draft, merged, closed, no changes, bot author, the review decision and the pipeline', async () => {
  const approved = { approved: true, approvedBy: { nodes: [{ username: 'dave' }] }, reviewers: { nodes: [{ username: 'dave', mergeRequestInteraction: { reviewState: 'APPROVED' } }] } }
  const changes = { reviewers: { nodes: [{ username: 'carol', mergeRequestInteraction: { reviewState: 'REQUESTED_CHANGES' } }] } }
  const { client } = fake({
    graphql: rowsAnswer(
      rowNode(1, { draft: true, headPipeline: { status: 'RUNNING' } }),
      rowNode(2, { state: 'merged', ...approved }),
      rowNode(3, { state: 'closed', headPipeline: null }),
      rowNode(4, { diffStatsSummary: { additions: 0, deletions: 0, fileCount: 0 }, headPipeline: { status: 'FAILED' } }),
      rowNode(5, { diffStatsSummary: null, author: { username: 'project_12_bot_ab12', bot: true } }),
      rowNode(6, { state: 'locked', headPipeline: { status: 'CANCELED' }, ...changes }),
      // A project with no approval rules may say approved with nobody having approved.
      rowNode(7, { approved: true })
    )
  })
  const rows = (await client.rows(WEB, [1, 2, 3, 4, 5, 6, 7])) ?? new Map()
  const brief = (n: number) => {
    const r = rows.get(n)
    return [r?.state, r?.isDraft, r?.checks.state, r?.reviewDecision, r?.additions, r?.deletions, r?.authorIsBot]
  }
  assert.deepEqual(brief(1), ['OPEN', true, 'pending', '', 12, 3, false])
  assert.deepEqual(brief(2), ['MERGED', false, 'success', 'APPROVED', 12, 3, false])
  assert.deepEqual(brief(3), ['CLOSED', false, 'none', '', 12, 3, false])
  assert.deepEqual(brief(4), ['OPEN', false, 'failure', '', 0, 0, false])
  assert.deepEqual(brief(5), ['OPEN', false, 'success', '', 0, 0, true])
  // Locked reads as closed; a canceled pipeline is never green.
  assert.deepEqual(brief(6), ['CLOSED', false, 'none', 'CHANGES_REQUESTED', 12, 3, false])
  assert.equal(brief(7)[3], '')
})

test('rows: a host that cannot run the query answers null; a project it hides answers no rows; other failures reject', async () => {
  setLang('en')
  const noField = fake({ graphql: JSON.stringify({ errors: [{ message: "Field 'diffStatsSummary' doesn't exist on type 'MergeRequest'" }] }) })
  assert.equal(await noField.client.rows(WEB, [7]), null)
  const thrown = fake({ graphql: new CommandError("glab api failed: Field 'diffStatsSummary' doesn't exist on type 'MergeRequest'") })
  assert.equal(await thrown.client.rows(WEB, [7]), null)
  const tooBig = fake({ graphql: new CommandError('glab api failed: Query has complexity of 320, which exceeds max complexity of 250') })
  assert.equal(await tooBig.client.rows(WEB, [7]), null)
  const hidden = fake({ graphql: JSON.stringify({ data: { project: null } }) })
  assert.equal((await hidden.client.rows(WEB, [7]))?.size, 0)
  const limited = fake({ graphql: new CommandError('glab api failed: 429 Too Many Requests') })
  await assert.rejects(limited.client.rows(WEB, [7]), /rate-limiting/)
  assert.equal(limited.calls.length, 1)
})

// ---------------------------------------------------------------- hosts glab is logged in to

/** `glab auth status` with GITLAB_TOKEN set in the environment: glab tries the token on every host
 *  it knows, so a host that rejects it is listed with an error and no `Logged in to` line. */
const isRefused = (e: unknown) => e instanceof HostRefusedError
const AUTH_ENV_TOKEN = `gitlab.com
  x gitlab.com: API call failed: GET https://gitlab.com/api/v4/user: 401 {message: 401 Unauthorized}
  ! Token found in environment variable GITLAB_TOKEN
gitlab.example.com
  ✓ Logged in to gitlab.example.com as erin (GITLAB_TOKEN)
  ✓ Token found: **************************
git.corp.test:8443
  ✓ Logged in to git.corp.test:8443 as erin (/home/erin/.config/glab-cli/config.yml)
`

test('the hosts glab is logged in to are the ones with a "Logged in to <host> as" line', () => {
  assert.deepEqual(parseLoggedInHosts(AUTH_ENV_TOKEN), ['gitlab.example.com', 'git.corp.test:8443'])
  assert.deepEqual(parseLoggedInHosts('Logged in to GitLab.Example.com as erin\nLogged in to gitlab.example.com as erin'), ['gitlab.example.com'])
  assert.deepEqual(parseLoggedInHosts(''), [])
  assert.deepEqual(parseLoggedInHosts('gitlab.com\n  x gitlab.com: API call failed: 401'), [])
})

test('a host that is not logged in gets nothing: no request, and the message says how to log in and which hosts are allowed', async () => {
  setLang('en')
  const { client, calls, authCalls } = fake({ user: JSON.stringify({ username: 'x' }) }, undefined, { auth: AUTH_ENV_TOKEN })
  await assert.rejects(
    client.summary({ host: 'gitlab.com', path: 'acme/web' }, 7),
    (e: unknown) =>
      e instanceof HostRefusedError &&
      (e as CommandError).code === 'not_permitted' &&
      /gitlab\.com is not logged in with glab/.test(e.message) &&
      /glab auth login --hostname gitlab\.com/.test(e.message) &&
      /gitlab\.example\.com, git\.corp\.test:8443/.test(e.message)
  )
  assert.equal(calls.length, 0, 'no API call')
  assert.equal(authCalls.length, 1)
  assert.deepEqual(authCalls[0].args, ['auth', 'status'])
  await assert.rejects(client.assertHost('gitlab.com'), isRefused)
  assert.equal(authCalls.length, 1, 'the list is cached')
  assert.equal(await client.viewer({ host: 'gitlab.com' }), null, 'the viewer of a refused host is quietly null')
  assert.equal(calls.length, 0)
  // A host that is listed works, whatever its case.
  assert.equal(await client.viewer({ host: 'GitLab.Example.com' }), 'x')
  await client.assertHost('git.corp.test:8443')
  assert.equal(calls.length, 1)
})

test('a failing glab auth status (exit 1) still lists the hosts it printed, on either stream', async () => {
  const exit1 = new CommandError('glab auth status failed', { exitCode: 1, stdout: AUTH_ENV_TOKEN })
  const { client } = fake({}, undefined, { auth: exit1 })
  await client.assertHost(HOST)
  await assert.rejects(client.assertHost('gitlab.com'), isRefused)
  const stderrOnly = fake({}, undefined, { auth: new CommandError('failed', { stderr: `  ✓ Logged in to ${HOST} as erin` }) })
  await stderrOnly.client.assertHost(HOST)
})

test('when glab auth status cannot run or lists nothing, only the defaultHost setting is allowed', async () => {
  setLang('en')
  for (const auth of [new CommandError('glab not authenticated', { code: 'unavailable' }), '', 'gitlab.com\n  x gitlab.com: API call failed']) {
    const none = fake({}, undefined, { auth })
    await assert.rejects(none.client.assertHost(HOST), /Hosts allowed now: none/)
    const withDefault = fake({ user: JSON.stringify({ username: 'x' }) }, undefined, { auth, defaultHost: HOST.toUpperCase() })
    await withDefault.client.assertHost(HOST)
    assert.equal(await withDefault.client.viewer({ host: HOST }), 'x')
    await assert.rejects(withDefault.client.assertHost('gitlab.com'), /Hosts allowed now: gitlab\.example\.com/)
  }
})

test('the list of hosts is cached for 60 s, and forget retries a refused host but keeps a good one', async () => {
  let clock = 5_000
  const { client, authCalls } = fake({}, undefined, { auth: AUTH_ENV_TOKEN, now: () => clock })
  await client.assertHost(HOST)
  clock += HOSTS_TTL_MS - 1
  await client.assertHost(HOST)
  assert.equal(authCalls.length, 1)
  clock += 1
  await client.assertHost(HOST)
  assert.equal(authCalls.length, 2, 'asked again after the TTL')
  client.forget(HOST)
  await client.assertHost(HOST)
  assert.equal(authCalls.length, 2, 'a host known to be logged in is not looked up again')
  await assert.rejects(client.assertHost('gitlab.com'), isRefused)
  client.forget('gitlab.com')
  await assert.rejects(client.assertHost('gitlab.com'), isRefused)
  assert.equal(authCalls.length, 3, 'a refused host is looked up again when the user retries')
})

test('every call, writes included, goes through the host check; a refused host sends no body and no token request', async () => {
  const { client, calls } = fake({ '/notes': '{}', graphql: '{}' }, undefined, { auth: AUTH_ENV_TOKEN })
  const bad = { host: 'evil.test', path: 'acme/web' }
  const attempts = [
    () => client.comment(bad, 7, 'x'),
    () => client.rows(bad, [7]),
    () => client.getMr(bad, 7),
    () => client.submitReview(bad, 7, { ...REVIEW, event: 'COMMENT', body: 'hi', comments: [] }),
    () => client.merge(bad, 7, { squash: false, deleteBranch: false, headOid: 'f00dfeed' }),
    () => client.branchMr(bad, 'feat')
  ]
  for (const attempt of attempts) await assert.rejects(attempt(), isRefused)
  assert.equal(calls.length, 0)
})

// ---------------------------------------------------------------- write errors and merge guards

test('a 401 on a write says the action is not allowed; on a read it still says to log in again', () => {
  setLang('en')
  assert.equal(explainGitLabError('glab: 401 Unauthorized', undefined, true).message, 'GitLab did not allow this (401): the MR may be closed or already approved, or you lack permission.')
  assert.equal(explainGitLabError('glab: 401 Unauthorized').message, 'GitLab rejected the login (401). Log in again with `glab auth login` and retry.')
  assert.equal(explainGitLabError('glab: 403 Forbidden', undefined, true).message, 'GitLab says you do not have permission for this (403).')
  setLang('es')
  assert.match(explainGitLabError('glab: 401 Unauthorized', undefined, true).message, /no permitió esto \(401\)/)
  setLang('en')
})

test('401 reads as "log in again" for GET and GraphQL calls and as "not allowed" for POST, PUT and DELETE', async () => {
  setLang('en')
  const refuse = () => new CommandError('glab: 401 Unauthorized')
  const { client } = fake({ '/approve': refuse, '/notes': refuse, graphql: refuse, [MR_PATH]: refuse })
  await assert.rejects(client.summary(WEB, 7), /rejected the login/)
  await assert.rejects(client.rows(WEB, [7]), /rejected the login/)
  await assert.rejects(client.comment(WEB, 7, 'x'), /did not allow this \(401\)/)
})

test('the 422 merge refusal no longer claims a rebase is needed', async () => {
  setLang('en')
  const refuse = fake({ [MERGE_PATH]: new CommandError('glab api failed: 422 Unprocessable Entity') }).client.merge(WEB, 7, { squash: false, deleteBranch: false, headOid: 'f00dfeed' })
  await assert.rejects(refuse, (e: unknown) => (e as Error).message === 'GitLab cannot merge this right now; check the MR page for the reason.')
  setLang('es')
  await assert.rejects(
    fake({ [MERGE_PATH]: new CommandError('glab api failed: 422') }).client.merge(WEB, 7, { squash: false, deleteBranch: false, headOid: 'f00dfeed' }),
    /no puede mergear esto ahora/
  )
  setLang('en')
})

test('a merge without a valid head commit is refused before any call', async () => {
  const { client, calls, authCalls } = fake({ [MERGE_PATH]: '{}' })
  for (const headOid of ['', 'main; rm', undefined as unknown as string]) {
    await assert.rejects(client.merge(WEB, 7, { squash: false, deleteBranch: false, headOid }), (e: unknown) => (e as CommandError).code === 'invalid_params')
  }
  assert.equal(calls.length + authCalls.length, 0)
})
