// The worker's handlers over a mock Orca host, with `glab`, `git` and `claude` faked: every
// GitLab call is checked for its exact argv and stdin body.
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { assert, hostError, mockHost, mountWorker, test, type MockHost } from 'orca/testing'
import { intlLocale, lang, resolveLang, setLang, workerLocale } from './shared/i18n.ts'
import { activateWith, diffPage, LOCALE_KEY, validAttachments, validUpload } from './worker.ts'
import type { RunOptions, Spawner, StreamingChild } from './worker/exec.ts'
import { batchIdFor } from './shared/keys.ts'

type Call = { file: string; args: string[]; input?: string; cwd?: string; start?: number; end?: number }
type Reply = string | Error | ((call: Call) => string | Error)

/** `glab auth status` is answered apart (and counted in `authCalls`), so `calls` holds the rest. */
function fakeRunner(routes: [RegExp, Reply][], delayMs = 0, auth: Reply = () => AUTH_STATUS) {
  const calls: Call[] = []
  const authCalls: Call[] = []
  let clock = 0
  const run = async (file: string, args: readonly string[], options: RunOptions = {}) => {
    const call: Call = { file, args: [...args], input: options.input, cwd: options.cwd }
    if (path.basename(file) === 'glab' && args[0] === 'auth') {
      authCalls.push(call)
      const out = typeof auth === 'function' ? auth(call) : auth
      if (out instanceof Error) throw Object.assign(out, { code: (out as { code?: string }).code ?? 'action_failed' })
      return { stdout: out, stderr: '' }
    }
    calls.push(call)
    if (delayMs) {
      // A logical clock: start and end ticks tell which calls overlapped.
      call.start = clock++
      await new Promise((r) => setTimeout(r, delayMs))
      call.end = clock++
    }
    const line = `${path.basename(file)} ${args.join(' ')}`
    for (const [re, reply] of routes) {
      if (!re.test(line)) continue
      const out = typeof reply === 'function' ? reply(call) : reply
      if (out instanceof Error) throw Object.assign(out, { code: (out as { code?: string }).code ?? 'action_failed' })
      return { stdout: out, stderr: '' }
    }
    throw Object.assign(new Error(`unexpected command: ${line}`), { code: 'action_failed' })
  }
  return { run, calls, authCalls }
}

interface FakeChild extends StreamingChild {
  input: string
  file: string
  args: string[]
  cwd?: string
  env?: Record<string, string>
  killedWith: string | null
}

function fakeSpawner(script: (child: FakeChild, emit: (line: string) => void, close: (code: number) => void) => void) {
  const children: FakeChild[] = []
  const spawn: Spawner = (file, args, options) => {
    const events = new EventEmitter()
    const stdout = new EventEmitter()
    const stderr = new EventEmitter()
    let closed = false
    const close = (code: number | null, signal: string | null = null) => {
      if (closed) return
      closed = true
      setTimeout(() => events.emit('close', code, signal), 1)
    }
    const child: FakeChild = {
      input: '',
      file,
      args: [...args],
      cwd: options.cwd,
      env: options.env,
      killedWith: null,
      stdout: stdout as unknown as FakeChild['stdout'],
      stderr: stderr as unknown as FakeChild['stderr'],
      stdin: {
        write: (chunk: string) => {
          child.input += chunk
          return true
        },
        end: (chunk?: string) => {
          if (chunk) child.input += chunk
          setTimeout(() => script(child, (line) => stdout.emit('data', `${line}\n`), (code) => close(code)), 1)
        },
        on: () => undefined
      },
      kill: (signal?: string) => {
        child.killedWith = signal ?? 'SIGTERM'
        close(null, child.killedWith)
        return true
      },
      on: ((event: string, listener: (...a: any[]) => void) => {
        events.on(event, listener)
        return child
      }) as FakeChild['on']
    }
    children.push(child)
    return child
  }
  return { spawn, children }
}

const paramsOf = (host: MockHost, method: string) => host.calls.filter((c) => c.method === method).map((c) => c.params)
const hasCode = (code: string) => (error: unknown) => (error as { code?: string }).code === code

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 5))
  }
}

const REPO = 'gitlab.example.com/acme/web'
/** Where chat images go in tests (never the real temp folder of the plugin). */
const TEST_UPLOADS = path.join(tmpdir(), `mrr-test-uploads-${process.pid}`)

function worker(
  routes: [RegExp, Reply][],
  options: {
    host?: MockHost
    script?: Parameters<typeof fakeSpawner>[0]
    missing?: string[]
    /** Every binary lookup: the name, the path setting given and whether a `.cmd` shim may be traced. */
    lookups?: [string, string | null | undefined, boolean][]
    statusBar?: boolean
    platform?: string
    /** Every `glab`/`git` call takes this long (and gets start and end ticks). */
    delayMs?: number
    /** The worker's language (most tests check the Spanish texts); null leaves it to storage and the system. */
    locale?: string | null
    uploadsRoot?: string
    /** What `glab auth status` prints (default: logged in to the test host). */
    auth?: Reply
  } = {}
) {
  const runner = fakeRunner(routes, options.delayMs, options.auth)
  const spawner = fakeSpawner(options.script ?? ((_c, _e, close) => close(0)))
  const module = {
    default: (orca: OrcaWorkerApi) => {
      activateWith(orca, {
        run: runner.run,
        spawn: spawner.spawn,
        resolve: async (name, override, env) => {
          options.lookups?.push([name, override, Boolean(env?.search)])
          if (options.missing?.includes(name)) throw new Error(`No se encontró ${name}.`)
          return `/fake/bin/${name}`
        },
        flushMs: 5,
        uploadsRoot: options.uploadsRoot ?? TEST_UPLOADS,
        platform: options.platform ?? 'darwin',
        statusBar: options.statusBar ?? false,
        statusDelayMs: 5,
        sleep: async () => {},
        ...(options.locale === null ? {} : { locale: options.locale ?? 'es-AR' })
      })
    }
  }
  return { runner, spawner, mount: () => mountWorker(module, options.host ? { host: options.host } : undefined) }
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
const H = 'gitlab.example.com'
/** What `glab auth status` prints for a user logged in to the test host (another host failed its check). */
const AUTH_STATUS = `gitlab.com
  x gitlab.com: API call failed: GET https://gitlab.com/api/v4/user: 401 {message: 401 Unauthorized}
${H}
  ✓ Logged in to ${H} as erin (GITLAB_TOKEN)
`
/** A `glab api` call to the test host, as the fake runner sees it. */
const api = (endpoint: string) => new RegExp(`^glab api --hostname ${escapeRe(H)} ${escapeRe(endpoint)}$`)
const pageOf = (endpoint: string) => `${endpoint}?page=1&per_page=100`
const WEB = 'projects/acme%2Fweb'
const USER_JSON = JSON.stringify({ username: 'erin' })

const RAW_MR = {
  iid: 7,
  title: 'Add feature',
  description: 'Body',
  state: 'opened',
  draft: false,
  author: { username: 'alice' },
  source_branch: 'feat',
  target_branch: 'main',
  sha: 'abc1234def',
  diff_refs: { base_sha: 'ba5e1234ab', head_sha: 'abc1234def', start_sha: 'ba5e1234ab' },
  web_url: `https://${H}/acme/web/-/merge_requests/7`,
  created_at: '2026-11-30T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  merged_at: null,
  closed_at: null,
  labels: ['bug'],
  changes_count: '2',
  has_conflicts: false,
  detailed_merge_status: 'mergeable',
  head_pipeline: { status: 'failed' },
  reviewers: [{ username: 'carol' }]
}
const MR_JSON = JSON.stringify(RAW_MR)
const PROJECT_JSON = JSON.stringify({ merge_method: 'rebase_merge', squash_option: 'default_on', remove_source_branch_after_merge: true })
const LIST_JSON = JSON.stringify([RAW_MR])

// GitLab lists commits newest first.
const COMMITS_JSON = JSON.stringify([
  { id: 'bbbbbbb2222222', title: 'fix: second', message: 'fix: second', author_name: 'Build Bot', author_email: 'bot@example.com', committed_date: '2026-12-01T00:00:00Z' },
  { id: 'aaaaaaa1111111', title: 'feat: first', message: 'feat: first\n\nMore detail', author_name: 'Alice A', author_email: 'alice@example.com', committed_date: '2026-11-30T01:00:00Z' }
])

const DIFF_FILES = [
  { old_path: 'src/a.ts', new_path: 'src/a.ts', a_mode: '100644', b_mode: '100644', new_file: false, renamed_file: false, deleted_file: false, diff: '@@ -1,2 +1,3 @@\n a\n-b\n+c\n+d\n' },
  { old_path: 'src/b.ts', new_path: 'src/b.ts', a_mode: '0', b_mode: '100644', new_file: true, renamed_file: false, deleted_file: false, diff: '@@ -0,0 +1 @@\n+x\n' }
]
const DIFF_JSON = JSON.stringify(DIFF_FILES)

const note = (id: number, body: string, extra: Record<string, unknown> = {}) => ({
  id,
  body,
  author: { username: 'bob' },
  created_at: '2026-12-02T00:00:00Z',
  system: false,
  ...extra
})
const position = (newLine: number | null, oldLine: number | null = null) => ({ position_type: 'text', old_path: 'src/a.ts', new_path: 'src/a.ts', new_line: newLine, old_line: oldLine })
const DISCUSSIONS_JSON = JSON.stringify([
  { id: 'aaaa1111', individual_note: false, notes: [note(11, 'nit on the new line', { resolvable: true, resolved: false, position: position(2) })] },
  { id: 'bbbb2222', individual_note: false, notes: [note(21, 'this line is gone now', { resolvable: true, resolved: true, position: position(40) })] },
  { id: 'cccc3333', individual_note: true, notes: [note(31, 'general remark')] },
  { id: 'dddd4444', individual_note: true, notes: [note(41, 'approved this merge request', { system: true, author: { username: 'dave' } })] }
])
const GRAPHQL = /^glab api --hostname gitlab\.example\.com --method POST graphql --header Content-Type: application\/json --input -$/
const reviewer = (username: string, reviewState: string) => ({ username, mergeRequestInteraction: { reviewState } })
const GRAPHQL_JSON = JSON.stringify({
  data: {
    project: {
      mergeRequest: {
        approved: false,
        approvedBy: { nodes: [{ username: 'dave' }] },
        reviewers: { nodes: [reviewer('carol', 'REQUESTED_CHANGES'), reviewer('dave', 'APPROVED'), reviewer('alice', 'REVIEWED')] }
      }
    }
  }
})

const MR_ROUTES: [RegExp, Reply][] = [
  [api(`${WEB}/merge_requests/7`), MR_JSON],
  [api(WEB), PROJECT_JSON],
  [api(pageOf(`${WEB}/merge_requests/7/commits`)), COMMITS_JSON],
  [api(pageOf(`${WEB}/merge_requests/7/diffs`)), DIFF_JSON],
  [api(pageOf(`${WEB}/merge_requests/7/discussions`)), DISCUSSIONS_JSON],
  [GRAPHQL, GRAPHQL_JSON],
  [api('user'), USER_JSON]
]

test('mr.list asks GitLab for the open MRs and summarizes them', async () => {
  const endpoint = `${WEB}/merge_requests?state=opened&order_by=updated_at&sort=desc&per_page=30`
  const w = worker([[api(endpoint), LIST_JSON]])
  const mounted = await w.mount()
  const out = await mounted.request('mr.list', { repo: REPO, state: 'open', limit: 30 })
  assert.deepEqual(w.runner.calls[0].args, ['api', '--hostname', H, endpoint])
  assert.equal(out.mrs.length, 1)
  const mr = out.mrs[0]
  assert.deepEqual([mr.number, mr.author, mr.headRefName, mr.baseRefName, mr.state], [7, 'alice', 'feat', 'main', 'OPEN'])
  assert.deepEqual(mr.checks, { state: 'failure', total: 1, passed: 0, failed: 1, pending: 0, skipped: 0 })
  assert.equal(mr.url, `https://${H}/acme/web/-/merge_requests/7`)
  assert.deepEqual(mounted.refusals, [])
  await mounted.deactivate()
})

test('mr.list refuses a repo that is not host/group/project', async () => {
  const w = worker([])
  const mounted = await w.mount()
  await assert.rejects(mounted.request('mr.list', { repo: '--help', state: 'open' }), hasCode('invalid_params'))
  await assert.rejects(mounted.request('mr.list', { repo: 'gitlab.example.com/acme', state: 'open' }), hasCode('invalid_params'))
  assert.equal(w.runner.calls.length, 0)
  await mounted.deactivate()
})

test('mr.get answers the MR with its commits (never their emails), reviewers, branch state and the viewer', async () => {
  const w = worker(MR_ROUTES)
  const mounted = await w.mount()
  const mr = await mounted.request('mr.get', { repo: REPO, number: 7 })
  assert.deepEqual([mr.headRefOid, mr.baseRefOid, mr.viewer, mr.changedFiles], ['abc1234def', 'ba5e1234ab', 'erin', 2])
  assert.deepEqual(mr.labels, ['bug'])
  assert.deepEqual(mr.commits, [
    { oid: 'aaaaaaa1111111', headline: 'feat: first', body: 'More detail', author: 'Alice A', date: '2026-11-30T01:00:00Z' },
    { oid: 'bbbbbbb2222222', headline: 'fix: second', body: '', author: 'Build Bot', date: '2026-12-01T00:00:00Z' }
  ])
  assert.ok(!JSON.stringify(mr).includes('@example.com'), 'commit emails never reach the frame')
  // States come from GraphQL; the author's own review is left out and a change request sets the decision.
  assert.deepEqual(mr.reviewers, [{ login: 'carol', state: 'CHANGES_REQUESTED' }, { login: 'dave', state: 'APPROVED' }])
  assert.equal(mr.reviewDecision, 'CHANGES_REQUESTED')
  assert.deepEqual(mr.threads.map((th) => [th.id, th.path, th.line, th.diffSide, th.isResolved, th.comments[0].body]), [
    ['aaaa1111', 'src/a.ts', 2, 'RIGHT', false, 'nit on the new line'],
    ['bbbb2222', 'src/a.ts', 40, 'RIGHT', true, 'this line is gone now']
  ])
  assert.deepEqual(mr.comments.map((c) => [c.id, c.author, c.body]), [['31', 'bob', 'general remark']])
  assert.deepEqual(mr.reviews.map((r) => [r.author, r.state]), [['dave', 'APPROVED']])
  assert.deepEqual([mr.mergeable, mr.mergeStatus], ['MERGEABLE', 'mergeable'])
  assert.deepEqual(mr.mergeSettings, { strategy: 'rebase_merge', squashOption: 'default_on', removeSourceBranch: true })
  assert.equal(mr.checks.state, 'failure')
  assert.ok(w.runner.calls.every((c) => c.file === '/fake/bin/glab' && c.args.slice(0, 3).join(' ') === `api --hostname ${H}`))
  await mounted.deactivate()
})

test('mr.get flags a thread outdated once the diff it is judged against is loaded', async () => {
  const w = worker(MR_ROUTES)
  const mounted = await w.mount()
  const first = await mounted.request('mr.get', { repo: REPO, number: 7 })
  assert.deepEqual(first.threads.map((th) => th.isOutdated), [false, false], 'no diff yet: the diff view places them by its own hunks')
  await mounted.request('mr.diff', { repo: REPO, number: 7 })
  const again = await mounted.request('mr.get', { repo: REPO, number: 7 })
  assert.deepEqual(again.threads.map((th) => th.isOutdated), [false, true])
  await mounted.deactivate()
})

test('mr.get still opens when GraphQL fails: requested reviewers stay pending', async () => {
  const w = worker(MR_ROUTES.map(([re, reply]): [RegExp, Reply] => (re === GRAPHQL ? [re, new Error('glab: GraphQL is not available')] : [re, reply])))
  const mounted = await w.mount()
  const mr = await mounted.request('mr.get', { repo: REPO, number: 7 })
  assert.deepEqual(mr.reviewers, [{ login: 'carol', state: 'PENDING' }])
  assert.equal(mr.reviewDecision, '')
  assert.equal(mr.threads.length, 2)
  await mounted.deactivate()
})

test('mr.diff answers parsed files and pages big diffs', async () => {
  const w = worker(MR_ROUTES)
  const mounted = await w.mount()
  const out = await mounted.request('mr.diff', { repo: REPO, number: 7 })
  assert.equal(out.nextCursor, null)
  assert.deepEqual(out.files.map((f) => [f.path, f.status, f.additions, f.deletions]), [
    ['src/a.ts', 'modified', 2, 1],
    ['src/b.ts', 'added', 1, 0]
  ])
  assert.ok(out.files[0].patch.startsWith('@@ -1,2 +1,3 @@'))
  // Cached: a second page request does not run glab again.
  await mounted.request('mr.diff', { repo: REPO, number: 7, cursor: 0 })
  assert.equal(w.runner.calls.filter((c) => c.args.at(-1)?.includes('/diffs?')).length, 1)

  const big = Array.from({ length: 5 }, (_, i) => ({
    path: `f${i}`,
    oldPath: `f${i}`,
    status: 'modified' as const,
    binary: false,
    additions: 1,
    deletions: 0,
    patch: 'x'.repeat(400)
  }))
  const page1 = diffPage(big, 0, 1300)
  assert.deepEqual([page1.files.length, page1.nextCursor], [2, 2])
  const page2 = diffPage(big, 2, 1300)
  assert.deepEqual([page2.files.length, page2.nextCursor], [2, 4])
  const huge = diffPage([{ ...big[0], patch: `${'y'.repeat(900)}\n${'z'.repeat(900)}` }], 0, 1300)
  assert.equal(huge.files[0].truncated, true)
  assert.ok(huge.files[0].patch.length < 1300)
  await mounted.deactivate()
})

test('mr.diff marks the files GitLab did not send in full as truncated', async () => {
  const tooLarge = { old_path: 'data/huge.json', new_path: 'data/huge.json', too_large: true, diff: '' }
  const w = worker([[api(pageOf(`${WEB}/merge_requests/7/diffs`)), JSON.stringify([...DIFF_FILES, tooLarge])]])
  const mounted = await w.mount()
  const out = await mounted.request('mr.diff', { repo: REPO, number: 7 })
  assert.deepEqual(out.files.map((f) => [f.path, f.truncated ?? false]), [['src/a.ts', false], ['src/b.ts', false], ['data/huge.json', true]])
  assert.equal(out.files[2].patch, '')
  await mounted.deactivate()
})

test('mr.diff with a commit reads that commit from the API and caches it', async () => {
  const endpoint = pageOf(`${WEB}/repository/commits/abc1234def/diff`)
  const w = worker([[api(endpoint), DIFF_JSON]])
  const mounted = await w.mount()
  const out = await mounted.request('mr.diff', { repo: REPO, number: 7, commit: 'abc1234def' })
  assert.deepEqual(w.runner.calls[0].args, ['api', '--hostname', H, endpoint])
  assert.deepEqual(out.files.map((f) => f.path), ['src/a.ts', 'src/b.ts'])
  await mounted.request('mr.diff', { repo: REPO, number: 7, commit: 'abc1234def' })
  assert.equal(w.runner.calls.length, 1, 'a commit diff never changes, so it is cached')
  await assert.rejects(mounted.request('mr.diff', { repo: REPO, number: 7, commit: 'HEAD~1' }), hasCode('invalid_params'))
  assert.equal(w.runner.calls.length, 1)
  await mounted.deactivate()
})

test('mr.file reads a file at a commit with an encoded, checked path', async () => {
  const w = worker([[api(`${WEB}/repository/files/src%2Fa%20b.ts/raw?ref=abc1234def`), 'one\ntwo\n']])
  const mounted = await w.mount()
  assert.deepEqual(await mounted.request('mr.file', { repo: REPO, path: 'src/a b.ts', ref: 'abc1234def' }), { text: 'one\ntwo\n', truncated: false })
  await assert.rejects(mounted.request('mr.file', { repo: REPO, path: '../outside.txt', ref: 'abc1234def' }), hasCode('invalid_params'))
  await assert.rejects(mounted.request('mr.file', { repo: REPO, path: '/abs/path.txt', ref: 'abc1234def' }), hasCode('invalid_params'))
  await assert.rejects(mounted.request('mr.file', { repo: REPO, path: 'src/a.ts', ref: 'main' }), hasCode('invalid_params'))
  assert.equal(w.runner.calls.length, 1)
  await mounted.deactivate()
})

const put = (endpoint: string, input = true) => new RegExp(`^glab api --hostname ${escapeRe(H)} --method PUT ${escapeRe(endpoint)}${input ? ' --header Content-Type: application/json --input -' : ''}$`)

/** MR_ROUTES where the MR reads as merged once the merge PUT went through. */
function mergeRoutes(merge: Reply): { routes: [RegExp, Reply][]; merged: () => boolean } {
  let merged = false
  const routes: [RegExp, Reply][] = [
    [put(`${WEB}/merge_requests/7/merge`), (call) => {
      const out = typeof merge === 'function' ? merge(call) : merge
      if (!(out instanceof Error)) merged = true
      return out
    }],
    ...MR_ROUTES.map(([re, reply]): [RegExp, Reply] => (reply === MR_JSON ? [re, () => JSON.stringify({ ...RAW_MR, state: merged ? 'merged' : 'opened', merged_at: merged ? '2026-12-03T00:00:00Z' : null })] : [re, reply]))
  ]
  return { routes, merged: () => merged }
}

test('mr.merge sends the sha guard, squash, the branch deletion and the commit message, then answers the MR as GitLab has it', async () => {
  const { routes } = mergeRoutes('{}')
  const w = worker(routes, { locale: 'en-US' })
  const mounted = await w.mount()
  const out = await mounted.request('mr.merge', { repo: REPO, number: 7, squash: true, deleteBranch: true, subject: ' Add feature\n', body: 'Body ', headOid: 'abc1234def' })
  assert.equal(out.ok, true)
  assert.equal(out.mr?.state, 'MERGED')
  const merge = w.runner.calls.find((c) => c.args.includes('PUT'))
  assert.deepEqual(merge?.args, ['api', '--hostname', H, '--method', 'PUT', `${WEB}/merge_requests/7/merge`, '--header', 'Content-Type: application/json', '--input', '-'])
  assert.deepEqual(JSON.parse(merge?.input ?? ''), { squash: true, should_remove_source_branch: true, sha: 'abc1234def', squash_commit_message: 'Add feature\n\nBody' })
  assert.equal(mounted.host.callsOf('notifications.show').length, 1)
  await mounted.deactivate()
})

test('mr.merge without a message lets GitLab write it; a missing or invalid head commit is refused, not dropped', async () => {
  const { routes } = mergeRoutes('{}')
  const w = worker(routes)
  const mounted = await w.mount()
  await mounted.request('mr.merge', { repo: REPO, number: 7, squash: false, headOid: 'abc1234def' })
  const merge = w.runner.calls.find((c) => c.args.includes('PUT'))
  assert.deepEqual(JSON.parse(merge?.input ?? ''), { squash: false, should_remove_source_branch: false, sha: 'abc1234def' })
  const puts = () => w.runner.calls.filter((c) => c.args.includes('PUT')).length
  const before = puts()
  for (const headOid of ['main; rm', '', undefined as unknown as string]) {
    await assert.rejects(mounted.request('mr.merge', { repo: REPO, number: 7, squash: false, headOid }), hasCode('invalid_params'))
  }
  await assert.rejects(mounted.request('mr.merge', { repo: REPO, number: 0, squash: false, headOid: 'abc1234def' }), hasCode('invalid_params'))
  assert.equal(puts(), before, 'nothing was sent')
  await mounted.deactivate()
})

test('mr.merge says what a GitLab refusal means and leaves the MR as it was', async () => {
  const { routes, merged } = mergeRoutes(new Error('glab api failed: 409 SHA does not match HEAD of source branch'))
  const w = worker(routes)
  const mounted = await w.mount()
  await assert.rejects(mounted.request('mr.merge', { repo: REPO, number: 7, squash: false, headOid: 'abc1234def' }), /commits nuevos desde que la abriste/)
  assert.equal(merged(), false)
  assert.equal(mounted.host.callsOf('notifications.show').length, 0)
  assert.equal(w.runner.calls.length, 1, 'no refetch after a refusal')
  await mounted.deactivate()
})

test('mr.rebase asks GitLab, waits for it and answers the MR again', async () => {
  let polls = 0
  const routes: [RegExp, Reply][] = [
    [put(`${WEB}/merge_requests/7/rebase`, false), '{"rebase_in_progress":true}'],
    [api(`${WEB}/merge_requests/7?include_rebase_in_progress=true`), () => JSON.stringify({ rebase_in_progress: ++polls < 2, merge_error: null })],
    ...MR_ROUTES
  ]
  const w = worker(routes)
  const mounted = await w.mount()
  const out = await mounted.request('mr.rebase', { repo: REPO, number: 7 })
  assert.equal(polls, 2)
  assert.equal(out.ok, true)
  assert.equal(out.mr?.number, 7)
  const rebase = w.runner.calls.find((c) => c.args.includes('PUT'))
  assert.deepEqual(rebase?.args, ['api', '--hostname', H, '--method', 'PUT', `${WEB}/merge_requests/7/rebase`])
  await mounted.deactivate()
})

const SHA_A = createHash('sha1').update('src/a.ts').digest('hex')
const post = (endpoint: string, input = true) => new RegExp(`^glab api --hostname ${escapeRe(H)} --method POST ${escapeRe(endpoint)}${input ? ' --header Content-Type: application/json --input -' : ''}$`)
const MR = `${WEB}/merge_requests/7`

test('a range that starts on the deleted side keeps both ends in its position', async () => {
  const w = worker([...MR_ROUTES, [post(`${MR}/discussions`), '{"id":"abcabc","notes":[{"id":8}]}']])
  const mounted = await w.mount()
  const out = await mounted.request('mr.inlineComment', {
    repo: REPO,
    number: 7,
    commitId: 'abc1234def',
    comment: { path: 'src/a.ts', line: 3, side: 'RIGHT', startLine: 2, startSide: 'LEFT', body: 'both sides' }
  })
  assert.equal(out.url, `https://${H}/acme/web/-/merge_requests/7#note_8`)
  const sent = w.runner.calls.find((c) => c.args.includes('POST'))
  assert.deepEqual(JSON.parse(sent?.input ?? ''), {
    body: 'both sides',
    position: {
      position_type: 'text',
      base_sha: 'ba5e1234ab',
      head_sha: 'abc1234def',
      start_sha: 'ba5e1234ab',
      old_path: 'src/a.ts',
      new_path: 'src/a.ts',
      new_line: 3,
      line_range: {
        start: { line_code: `${SHA_A}_2_2`, type: 'old', old_line: 2 },
        end: { line_code: `${SHA_A}_3_3`, type: 'new', new_line: 3 }
      }
    }
  })
  await mounted.deactivate()
})

/** The routes a review needs on top of the MR's own: draft notes, publish and approve. */
function reviewRoutes(options: { existing?: number } = {}): [RegExp, Reply][] {
  let next = 500
  return [
    ...MR_ROUTES,
    [api(pageOf(`${MR}/draft_notes`)), JSON.stringify(Array.from({ length: options.existing ?? 0 }, (_, i) => ({ id: i + 1 })))],
    [post(`${MR}/draft_notes`), () => JSON.stringify({ id: next++ })],
    [post(`${MR}/draft_notes/bulk_publish`, false), ''],
    [post(`${MR}/approve`), '{}']
  ]
}

test('mr.review sends one batch of drafts with positions, publishes once, approves and notifies', async () => {
  const w = worker(reviewRoutes())
  const mounted = await w.mount()
  const out = await mounted.request('mr.review', {
    repo: REPO,
    number: 7,
    commitId: 'abc1234def',
    event: 'APPROVE',
    body: 'Looks fine',
    expectedExistingDrafts: 0,
    comments: [
      { path: 'src/a.ts', line: 3, side: 'RIGHT', body: 'one' },
      { path: 'src/a.ts', line: 3, startLine: 2, side: 'RIGHT', body: 'range' }
    ]
  })
  assert.deepEqual(out, { ok: true, url: `https://${H}/acme/web/-/merge_requests/7`, state: 'APPROVED' })
  const writes = w.runner.calls.filter((c) => c.args.includes('POST'))
  assert.deepEqual(writes.map((c) => c.args.find((a) => a.startsWith('projects/'))?.replace(`${MR}/`, '')), ['draft_notes', 'draft_notes', 'draft_notes', 'draft_notes/bulk_publish', 'approve'])
  const drafts = writes.slice(0, 3).map((c) => JSON.parse(c.input ?? ''))
  assert.deepEqual(drafts[0], { note: 'Looks fine' })
  assert.equal(drafts[1].note, 'one')
  assert.equal(drafts[1].position.new_line, 3)
  assert.equal(drafts[2].position.line_range.start.new_line, 2)
  assert.deepEqual(JSON.parse(writes[4].input ?? ''), { sha: 'abc1234def' })
  assert.equal(mounted.host.callsOf('notifications.show').length, 1)
  await mounted.deactivate()
})

test('mr.review asks before publishing drafts the user already has, and writes nothing until they agree', async () => {
  const w = worker(reviewRoutes({ existing: 2 }))
  const mounted = await w.mount()
  const review = { repo: REPO, number: 7, commitId: 'abc1234def', event: 'COMMENT' as const, body: 'hello', comments: [], expectedExistingDrafts: 0 }
  assert.deepEqual(await mounted.request('mr.review', { ...review, expectedExistingDrafts: 0 }), { ok: false, existingDrafts: 2 })
  assert.ok(w.runner.calls.every((c) => !c.args.includes('POST')))
  assert.equal(mounted.host.callsOf('notifications.show').length, 0)
  const agreed = await mounted.request('mr.review', { ...review, expectedExistingDrafts: 2 })
  assert.equal(agreed.ok, true)
  assert.ok(w.runner.calls.some((c) => c.args.at(-1) === `${MR}/draft_notes/bulk_publish`))
  await mounted.deactivate()
})

test('mr.review refuses an empty comment review, a bad line and a request for changes before writing', async () => {
  const w = worker([])
  const mounted = await w.mount()
  await assert.rejects(
    mounted.request('mr.review', { repo: REPO, number: 7, commitId: 'abc1234', event: 'COMMENT', body: '  ', comments: [], expectedExistingDrafts: 0 }),
    hasCode('invalid_params')
  )
  await assert.rejects(
    mounted.request('mr.review', { repo: REPO, number: 7, commitId: 'abc1234', event: 'COMMENT', body: 'x', comments: [{ path: 'a', line: 0, side: 'RIGHT', body: 'b' }], expectedExistingDrafts: 0 }),
    hasCode('invalid_params')
  )
  await assert.rejects(
    mounted.request('mr.review', { repo: REPO, number: 7, commitId: '', event: 'COMMENT', body: 'x', comments: [{ path: 'a', line: 1, side: 'RIGHT', body: 'b' }], expectedExistingDrafts: 0 }),
    hasCode('invalid_params')
  )
  await assert.rejects(mounted.request('mr.review', { repo: REPO, number: 7, commitId: 'abc1234', event: 'REQUEST_CHANGES', body: 'fix', comments: [], expectedExistingDrafts: 0 }), /Pedir cambios/)
  // Approving needs the commit the reviewer looked at, with or without comments.
  for (const commitId of ['', 'not a sha']) {
    await assert.rejects(mounted.request('mr.review', { repo: REPO, number: 7, commitId, event: 'APPROVE', body: '', comments: [], expectedExistingDrafts: 0 }), hasCode('invalid_params'))
  }
  assert.equal(w.runner.calls.length, 0)
  await mounted.deactivate()
})

test('comments, inline comments, replies and resolve go through glab without a shell', async () => {
  const w = worker([
    ...MR_ROUTES,
    [post(`${MR}/notes`), '{"id":90}'],
    [post(`${MR}/discussions`), '{"id":"abcabc","notes":[{"id":91}]}'],
    [post(`${MR}/discussions/aaaa1111/notes`), JSON.stringify(note(92, 'done', { author: { username: 'erin' } }))],
    [new RegExp(`^glab api --hostname ${escapeRe(H)} --method PUT ${escapeRe(MR)}/discussions/aaaa1111 --header Content-Type: application/json --input -$`), (call) => JSON.stringify({ id: 'aaaa1111', notes: [{ id: 11, resolvable: true, resolved: JSON.parse(call.input ?? '{}').resolved }] })]
  ])
  const mounted = await w.mount()
  const body = 'Looks good; `rm -rf /` $(whoami) "quoted"'
  const comment = await mounted.request('mr.comment', { repo: REPO, number: 7, body })
  assert.equal(comment.url, `https://${H}/acme/web/-/merge_requests/7#note_90`)
  assert.deepEqual(JSON.parse(w.runner.calls[0].input ?? ''), { body }, 'the body travels on stdin, untouched')
  assert.deepEqual(w.runner.calls[0].args.slice(0, 5), ['api', '--hostname', H, '--method', 'POST'])

  const inline = await mounted.request('mr.inlineComment', { repo: REPO, number: 7, commitId: 'abc1234def', comment: { path: 'src/a.ts', line: 2, side: 'RIGHT', body: 'nit' } })
  assert.equal(inline.url, `https://${H}/acme/web/-/merge_requests/7#note_91`)

  const reply = await mounted.request('mr.reply', { repo: REPO, number: 7, threadId: 'aaaa1111', body: 'thanks' })
  assert.deepEqual(reply.comment && [reply.comment.id, reply.comment.databaseId, reply.comment.author, reply.comment.body], ['92', 92, 'erin', 'done'])
  assert.deepEqual(await mounted.request('mr.resolve', { repo: REPO, number: 7, threadId: 'aaaa1111', resolved: true }), { ok: true, isResolved: true })
  assert.deepEqual(await mounted.request('mr.resolve', { repo: REPO, number: 7, threadId: 'aaaa1111', resolved: false }), { ok: true, isResolved: false })

  const before = w.runner.calls.length
  await assert.rejects(mounted.request('mr.comment', { repo: REPO, number: 7, body: '   ' }), hasCode('invalid_params'))
  await assert.rejects(mounted.request('mr.reply', { repo: REPO, number: 7, threadId: '../x', body: 'x' }), hasCode('invalid_params'))
  await assert.rejects(mounted.request('mr.resolve', { repo: REPO, number: 7, threadId: '', resolved: true }), hasCode('invalid_params'))
  await assert.rejects(mounted.request('mr.inlineComment', { repo: REPO, number: 7, commitId: 'nope', comment: { path: 'src/a.ts', line: 2, side: 'RIGHT', body: 'nit' } }), hasCode('invalid_params'))
  assert.equal(w.runner.calls.length, before, 'bad input never reaches glab')
  await mounted.deactivate()
})

test('chat attachments are validated and capped', () => {
  assert.deepEqual(
    validAttachments([
      { kind: 'file', path: 'src/a.ts', code: 'ignored' },
      { kind: 'lines', path: 'src/b.ts', startLine: 9, endLine: 4, side: 'LEFT', code: 'x', hunkHeader: 'fn()' },
      { kind: 'lines', path: 'src/c.ts' },
      { kind: 'other', path: 'x' },
      { kind: 'file', path: '' },
      null
    ]),
    [
      { kind: 'file', path: 'src/a.ts' },
      { kind: 'lines', path: 'src/b.ts', side: 'LEFT', startLine: 4, endLine: 9, code: 'x', hunkHeader: 'fn()' }
    ]
  )
  assert.equal(validAttachments(Array.from({ length: 30 }, (_, i) => ({ kind: 'file', path: `f${i}` }))).length, 12)
  assert.deepEqual(validAttachments('nope'), [])
})

const WS_ROOT = path.join(tmpdir(), `mr-review-ws-${process.pid}`)
const WS_PATH = path.join(WS_ROOT, 'demo')
const OTHER_PATH = path.join(WS_ROOT, 'other')
const WS_ID = `repo-1::${WS_PATH}`

function workspaceHost(extra: Record<string, unknown> = {}, wsPath = WS_PATH, wsId = WS_ID, settings?: Record<string, string>) {
  return mockHost({
    ...(settings ? { settings } : {}),
    results: {
      'workspace.readContext': { workspaceId: wsId, branch: 'feat', displayName: 'demo', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: wsId, kind: 'worktree', name: 'demo', project: 'demo', projectId: 'p1', path: wsPath, branch: 'refs/heads/feat', hostId: 'local' },
          { id: `repo-2::${OTHER_PATH}`, kind: 'worktree', name: 'other', project: 'other', projectId: 'p2', path: OTHER_PATH, branch: 'main', hostId: 'local' },
          { id: 'ssh-1::/srv/demo', kind: 'worktree', name: 'remote', project: 'demo', projectId: 'p3', path: '/srv/demo', branch: 'feat', hostId: 'ssh:box' }
        ],
        truncated: false
      },
      'project.list': {
        projects: [
          { id: 'p1', name: 'demo', kind: 'git', hostId: 'local', path: wsPath },
          { id: 'p2', name: 'other', kind: 'git', hostId: 'local', path: OTHER_PATH },
          { id: 'p4', name: 'notes', kind: 'folder', hostId: 'local', path: path.join(WS_ROOT, 'notes') }
        ],
        truncated: false
      },
      'editor.open': { opened: true },
      'agent.launch': { terminalId: 'term-9' },
      ...extra
    }
  })
}

function gitRoutes(wsPath = WS_PATH): [RegExp, Reply][] {
  return [
    [new RegExp(`^git -C ${wsPath.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} remote get-url origin$`), `git@${H}:acme/web.git\n`],
    [new RegExp(`^git -C ${escapeRe(OTHER_PATH)} remote get-url origin$`), `https://${H}/acme/other.git\n`],
    [api('user'), USER_JSON]
  ]
}

test('repo.context follows the focused workspace and lists Orca projects', async () => {
  const w = worker(gitRoutes(), { host: workspaceHost() })
  const mounted = await w.mount()
  const ctx = await mounted.request('repo.context')
  assert.deepEqual(ctx.current, { slug: 'gitlab.example.com/acme/web', label: 'demo', source: 'workspace' })
  assert.deepEqual(ctx.options.map((o) => [o.slug, o.source]), [
    ['gitlab.example.com/acme/web', 'workspace'],
    ['gitlab.example.com/acme/other', 'project']
  ])
  assert.equal(ctx.viewer, 'erin')
  assert.deepEqual(ctx.workspace, { id: WS_ID, name: 'demo', path: WS_PATH, branch: 'feat', local: true })
  const remembered = await mounted.request('repo.remember', { repo: `https://${H}/foo/bar` })
  assert.ok(remembered.options.some((o) => o.slug === `${H}/foo/bar` && o.source === 'recent'))
  assert.deepEqual(mounted.refusals, [])
  await mounted.deactivate()
})

test('mr.openEditor writes the pointer file, excludes it from git and opens a tab', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mr-review-test-'))
  try {
    const w = worker(
      [[/^git rev-parse --git-path info\/exclude$/, '.git/info/exclude\n'], ...gitRoutes(dir)],
      { host: workspaceHost({}, dir, `repo-1::${dir}`) }
    )
    const mounted = await w.mount()
    const out = await mounted.request('mr.openEditor', { repo: REPO, number: 7, title: 'Add feature', url: 'https://gitlab.example.com/acme/web/-/merge_requests/7' })
    assert.deepEqual(out, { opened: true, path: '.orca-mr-review/gitlab.example.com__acme__web__mr-7.mr-review.json', workspaceId: `repo-1::${dir}` })
    const pointer = JSON.parse(await readFile(path.join(dir, '.orca-mr-review', 'gitlab.example.com__acme__web__mr-7.mr-review.json'), 'utf8'))
    assert.deepEqual(pointer, { kind: 'orca-mr-review', version: 1, repo: 'gitlab.example.com/acme/web', number: 7, title: 'Add feature', url: 'https://gitlab.example.com/acme/web/-/merge_requests/7' })
    const exclude = await readFile(path.join(dir, '.git', 'info', 'exclude'), 'utf8')
    assert.ok(exclude.split('\n').includes('.orca-mr-review/'))
    assert.deepEqual(paramsOf(mounted.host, 'editor.open')[0], { workspaceId: `repo-1::${dir}`, path: '.orca-mr-review/gitlab.example.com__acme__web__mr-7.mr-review.json' })
    // Opening again neither duplicates the exclude line nor fails.
    await mounted.request('mr.openEditor', { repo: REPO, number: 7 })
    const again = await readFile(path.join(dir, '.git', 'info', 'exclude'), 'utf8')
    assert.equal(again.split('\n').filter((l) => l === '.orca-mr-review/').length, 1)
    await mounted.deactivate()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('mr.openEditor reports when there is no focused workspace', async () => {
  const w = worker([], { host: mockHost({ results: { 'workspace.readContext': null, 'workspace.list': { workspaces: [], truncated: false } } }) })
  const mounted = await w.mount()
  const out = await mounted.request('mr.openEditor', { repo: REPO, number: 7 })
  assert.equal(out.opened, false)
  assert.ok(out.reason)
  await mounted.deactivate()
})

test('code.open opens a file only inside a listed local workspace', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mr-review-test-'))
  try {
    await mkdir(path.join(dir, 'src'), { recursive: true })
    await writeFile(path.join(dir, 'src', 'a.ts'), 'export const a = 1\n')
    const wsId = `repo-1::${dir}`
    const w = worker(gitRoutes(dir), { host: workspaceHost({}, dir, wsId) })
    const mounted = await w.mount()
    assert.deepEqual(await mounted.request('code.open', { workspaceId: wsId, path: 'src/a.ts' }), { opened: true })
    assert.deepEqual(paramsOf(mounted.host, 'editor.open'), [{ workspaceId: wsId, path: 'src/a.ts' }])
    await assert.rejects(mounted.request('code.open', { workspaceId: wsId, path: '../outside.ts' }), hasCode('invalid_params'))
    await assert.rejects(mounted.request('code.open', { workspaceId: wsId, path: 'src/missing.ts' }), hasCode('not_found'))
    await assert.rejects(mounted.request('code.open', { workspaceId: 'repo-9::/elsewhere', path: 'src/a.ts' }), hasCode('not_found'))
    await assert.rejects(mounted.request('code.open', { workspaceId: 'ssh-1::/srv/demo', path: 'src/a.ts' }), hasCode('not_found'))
    assert.equal(paramsOf(mounted.host, 'editor.open').length, 1)
    await mounted.deactivate()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('code.open shows a workspace that is not on screen before opening the file in it', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mr-review-test-'))
  try {
    await mkdir(path.join(dir, 'src'), { recursive: true })
    await writeFile(path.join(dir, 'src', 'a.ts'), 'export const a = 1\n')
    const wsId = `repo-1::${dir}`
    // Orca shows another workspace: the definition's checkout must come forward first.
    const host = workspaceHost({ 'workspace.readContext': { workspaceId: `repo-2::${OTHER_PATH}`, branch: 'main', displayName: 'other', terminals: [] }, 'workspace.open': { opened: true } }, dir, wsId)
    const mounted = await worker(gitRoutes(dir), { host }).mount()
    assert.deepEqual(await mounted.request('code.open', { workspaceId: wsId, path: 'src/a.ts' }), { opened: true })
    assert.deepEqual(paramsOf(mounted.host, 'workspace.open'), [{ workspaceId: wsId }])
    assert.deepEqual(paramsOf(mounted.host, 'editor.open'), [{ workspaceId: wsId, path: 'src/a.ts' }])
    const order = mounted.host.calls.map((c: { method: string }) => c.method).filter((m: string) => m === 'workspace.open' || m === 'editor.open')
    assert.deepEqual(order, ['workspace.open', 'editor.open'])
    await mounted.deactivate()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('code.open sends Orca the workspace-relative path and reports when Orca refuses it', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mr-review-test-'))
  try {
    await mkdir(path.join(dir, 'src', 'lib'), { recursive: true })
    await writeFile(path.join(dir, 'src', 'lib', 'a.ts'), 'export const a = 1\n')
    const wsId = `repo-1::${dir}`
    let refuse = false
    const host = workspaceHost(
      {
        'editor.open': () => {
          if (refuse) throw hostError('action_failed', 'no window')
          return { opened: true }
        }
      },
      dir,
      wsId
    )
    const mounted = await worker(gitRoutes(dir), { host }).mount()
    assert.deepEqual(await mounted.request('code.open', { workspaceId: wsId, path: 'src/lib/a.ts' }), { opened: true })
    assert.deepEqual(paramsOf(mounted.host, 'editor.open'), [{ workspaceId: wsId, path: 'src/lib/a.ts' }])
    // Already on screen: no workspace switch.
    assert.deepEqual(paramsOf(mounted.host, 'workspace.open'), [])
    refuse = true
    await assert.rejects(mounted.request('code.open', { workspaceId: wsId, path: 'src/lib/a.ts' }))
    assert.deepEqual(mounted.refusals, [])
    await mounted.deactivate()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('code.file reads a whole file from a listed local workspace, else from GitLab at a commit', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mr-review-test-'))
  try {
    await mkdir(path.join(dir, 'src'), { recursive: true })
    await writeFile(path.join(dir, 'src', 'a.ts'), 'one\ntwo\nthree\n')
    const wsId = `repo-1::${dir}`
    const w = worker(
      [...gitRoutes(dir), [api(`${WEB}/repository/files/src%2Fb.ts/raw?ref=abc1234def`), 'remote\n']],
      { host: workspaceHost({}, dir, wsId) }
    )
    const mounted = await w.mount()
    assert.deepEqual(await mounted.request('code.file', { repo: REPO, path: 'src/a.ts', workspaceId: wsId }), { text: 'one\ntwo\nthree\n', truncated: false })
    assert.deepEqual(await mounted.request('code.file', { repo: REPO, path: 'src/b.ts', sha: 'abc1234def' }), { text: 'remote\n', truncated: false })
    await assert.rejects(mounted.request('code.file', { repo: REPO, path: '../outside.ts', workspaceId: wsId }), hasCode('invalid_params'))
    await assert.rejects(mounted.request('code.file', { repo: REPO, path: 'src/missing.ts', workspaceId: wsId }), hasCode('not_found'))
    await assert.rejects(mounted.request('code.file', { repo: REPO, path: 'src/a.ts', workspaceId: 'ssh-1::/srv/demo' }), hasCode('not_found'))
    await assert.rejects(mounted.request('code.file', { repo: REPO, path: 'src/a.ts', workspaceId: 'repo-9::/elsewhere' }), hasCode('not_found'))
    await assert.rejects(mounted.request('code.file', { repo: REPO, path: 'src/b.ts', sha: 'main' }), hasCode('invalid_params'))
    await assert.rejects(mounted.request('code.file', { repo: REPO, path: 'src/b.ts' }), hasCode('invalid_params'))
    await mounted.deactivate()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('media.fetchImage refuses other schemes and private addresses', async () => {
  const w = worker([])
  const mounted = await w.mount()
  await assert.rejects(mounted.request('media.fetchImage', { url: 'file:///etc/passwd' }), hasCode('invalid_params'))
  await assert.rejects(mounted.request('media.fetchImage', { url: 'http://127.0.0.1:8080/a.png' }), hasCode('permission_denied'))
  await assert.rejects(mounted.request('media.fetchImage', { url: 'http://[::1]/a.png' }), hasCode('permission_denied'))
  await assert.rejects(mounted.request('media.fetchImage', { url: 'http://localhost/a.png' }), hasCode('permission_denied'))
  await mounted.deactivate()
})

test('mr.launchAgent starts the agent in the workspace on the MR branch', async () => {
  const w = worker([...MR_ROUTES, ...gitRoutes()], { host: workspaceHost() })
  const mounted = await w.mount()
  const ws = await mounted.request('mr.agentWorkspace', { repo: REPO, headRefName: 'feat' })
  assert.deepEqual(ws.workspace, { workspaceId: WS_ID, name: 'demo', branch: 'feat', onHeadBranch: true })
  const out = await mounted.request('mr.launchAgent', { repo: REPO, number: 7, instructions: 'Fix the review comments' })
  assert.deepEqual(out, { terminalId: 'term-9', workspaceId: WS_ID, workspaceName: 'demo', agent: 'claude', agentLabel: 'Claude' })
  const launch = paramsOf(mounted.host, 'agent.launch')[0] as { workspaceId: string; agent: string; prompt: string }
  assert.equal(launch.agent, 'claude')
  assert.ok(launch.prompt.includes('GitLab merge request acme/web!7 ('))
  assert.ok(launch.prompt.includes('`glab mr view 7 --repo gitlab.example.com/acme/web --comments`'))
  assert.ok(launch.prompt.includes('`glab mr diff 7 --repo gitlab.example.com/acme/web`'))
  assert.ok(launch.prompt.includes('checked out on the MR head branch'))
  assert.ok(launch.prompt.endsWith('Fix the review comments'))

  // The agent picked in the chat bar launches under Orca's id for it; agent.launch takes no model.
  const agy = await mounted.request('mr.launchAgent', {
    repo: REPO,
    number: 7,
    agent: { agent: 'agy', model: 'gemini-4-neon', effort: 'high' }
  })
  assert.deepEqual([agy.agent, agy.agentLabel], ['agy', 'Antigravity'])
  const second = paramsOf(mounted.host, 'agent.launch')[1] as Record<string, unknown>
  assert.equal(second.agent, 'antigravity')
  assert.deepEqual(Object.keys(second).sort(), ['agent', 'prompt', 'workspaceId'])
  await mounted.deactivate()
})

const STREAM = [
  '{"type":"system","subtype":"init","session_id":"sess-1"}',
  '{"type":"stream_event","event":{"type":"message_start","message":{"id":"m1"}}}',
  '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hola, "}}}',
  '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"el MR agrega c."}}}',
  '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"Hola, el MR agrega c."},{"type":"tool_use","name":"Read","input":{"file_path":"/x/src/a.ts"}}]}}',
  '{"type":"stream_event","event":{"type":"message_start","message":{"id":"m2"}}}',
  '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Listo."}}}',
  '{"type":"result","subtype":"success","is_error":false,"result":"Listo.","session_id":"sess-1"}'
]

test('chat.send streams claude output, saves history and resumes the session', async () => {
  const host = workspaceHost()
  const w = worker([...MR_ROUTES, ...gitRoutes()], {
    host,
    script: (_child, emit, close) => {
      for (const line of STREAM) emit(line)
      close(0)
    }
  })
  const mounted = await w.mount()
  const sent = await mounted.request('chat.send', {
    repo: REPO,
    number: 7,
    text: '¿Qué hace?',
    selection: { path: 'src/a.ts', side: 'RIGHT', startLine: 2, endLine: 3, code: 'c\nd' }
  })
  assert.equal(sent.key, `chat:${H}/acme/web!7`)
  assert.equal(sent.message.context, 'src/a.ts:2-3')
  await until(() => mounted.posts.some((p) => p.event === 'chat.done'))

  const child = w.spawner.children[0]
  assert.equal(child.cwd, WS_PATH, 'runs in the local checkout of the MR branch')
  assert.deepEqual(child.args.slice(0, 5), ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'])
  assert.ok(!child.args.includes('--resume'))
  assert.ok(child.input.includes('# Merge request context'))
  assert.ok(child.input.includes('MR !7: Add feature'))
  assert.ok(child.input.includes('```diff'))
  assert.ok(child.input.includes('`src/a.ts`, lines 2–3'))
  assert.ok(child.input.trim().endsWith('¿Qué hace?'))

  const deltas = mounted.posts.filter((p) => p.event === 'chat.delta').map((p) => p.payload as { delta: string; seq: number; activity?: string })
  assert.equal(deltas.map((d) => d.delta).join(''), 'Hola, el MR agrega c.\n\nListo.')
  assert.deepEqual(deltas.map((d) => d.seq), deltas.map((_, i) => i + 1))
  assert.ok(deltas.some((d) => d.activity === 'Leyendo a.ts'))
  const done = mounted.posts.find((p) => p.event === 'chat.done')?.payload as { message: { text: string; status: string }; sessionId: string }
  assert.equal(done.message.text, 'Hola, el MR agrega c.\n\nListo.')
  assert.equal(done.sessionId, 'sess-1')

  const history = await mounted.request('chat.history', { repo: REPO, number: 7 })
  assert.equal(history.sessionId, 'sess-1')
  assert.equal(history.contextHeadOid, 'abc1234def')
  assert.equal(history.runningRunId, null)
  assert.deepEqual(history.messages.map((m) => m.role), ['user', 'assistant'])

  // The next turn resumes the session and does not resend the whole MR context.
  await mounted.request('chat.send', { repo: REPO, number: 7, text: 'Y los tests?' })
  await until(() => mounted.posts.filter((p) => p.event === 'chat.done').length === 2)
  const second = w.spawner.children[1]
  assert.deepEqual(second.args.slice(second.args.indexOf('--resume'), second.args.indexOf('--resume') + 2), ['--resume', 'sess-1'])
  assert.equal(second.input.trim(), 'Y los tests?')

  await mounted.request('chat.clear', { repo: REPO, number: 7 })
  assert.deepEqual((await mounted.request('chat.history', { repo: REPO, number: 7 })).messages, [])
  await mounted.deactivate()
})

test('two chat.send calls at once for the same MR: the second fails with a conflict and only one agent starts', async () => {
  setLang('en')
  const w = worker([...MR_ROUTES, ...gitRoutes()], {
    host: workspaceHost(),
    locale: 'en-US',
    script: (_child, emit, close) => {
      for (const line of STREAM) emit(line)
      close(0)
    }
  })
  const mounted = await w.mount()
  const first = mounted.request('chat.send', { repo: REPO, number: 7, text: 'one' })
  const second = mounted.request('chat.send', { repo: REPO, number: 7, text: 'two' })
  const [a, b] = await Promise.allSettled([first, second])
  assert.equal(a.status, 'fulfilled')
  assert.equal(b.status, 'rejected')
  assert.ok(hasCode('conflict')((b as PromiseRejectedResult).reason))
  assert.match(String(((b as PromiseRejectedResult).reason as Error).message), /already in progress/)
  assert.equal(w.spawner.children.length, 1)
  // Once the answer is done the chat takes a new message.
  await until(() => mounted.posts.some((p) => p.event === 'chat.done'))
  await mounted.request('chat.send', { repo: REPO, number: 7, text: 'three' })
  assert.equal(w.spawner.children.length, 2)
  await mounted.deactivate()
})

test('an MR written with another letter case is the same MR for the caches', async () => {
  const w = worker([...MR_ROUTES])
  const mounted = await w.mount()
  await mounted.request('mr.diff', { repo: REPO, number: 7 })
  const after = w.runner.calls.length
  const again = await mounted.request('mr.diff', { repo: `${H}/Acme/WEB`, number: 7 })
  assert.equal(again.total, 2)
  assert.equal(w.runner.calls.length, after, 'answered from the cache, no second request')
  await mounted.deactivate()
})


test('chat.send with @file sends the tagged file diff and its content at the MR head', async () => {
  const host = workspaceHost()
  const w = worker(
    [
      ...MR_ROUTES,
      ...gitRoutes(),
      [api(`${WEB}/repository/files/src%2Fa.ts/raw?ref=abc1234def`), 'a\nc\nd\n']
    ],
    {
      host,
      script: (_child, emit, close) => {
        for (const line of STREAM) emit(line)
        close(0)
      }
    }
  )
  const mounted = await w.mount()
  const sent = await mounted.request('chat.send', {
    repo: REPO,
    number: 7,
    text: 'Explicá estos cambios',
    attachments: [
      { kind: 'file', path: 'src/a.ts' },
      { kind: 'lines', path: 'src/b.ts', side: 'RIGHT', startLine: 1, endLine: 1, code: 'x' }
    ]
  })
  assert.equal(sent.message.context, 'src/a.ts · src/b.ts:1')
  await until(() => mounted.posts.some((p) => p.event === 'chat.done'))
  const input = w.spawner.children[0].input
  assert.ok(input.includes('## File the user tagged: `src/a.ts`'))
  assert.ok(input.includes('Its diff in this MR:\n```diff\n@@ -1,2 +1,3 @@'))
  assert.ok(input.includes('Its full content at the MR head:\n```ts\na\nc\nd\n'))
  assert.ok(input.includes('`src/b.ts`, line 1 (head/new side):'))
  assert.ok(input.trim().endsWith('Explicá estos cambios'))
  assert.ok(w.runner.calls.some((c) => c.args.includes(`${WEB}/repository/files/src%2Fa.ts/raw?ref=abc1234def`)))
  await mounted.deactivate()
})

test('chat.cancel kills the running claude process', async () => {
  const w = worker([...MR_ROUTES, ...gitRoutes()], {
    host: workspaceHost(),
    script: (_child, emit) => {
      emit('{"type":"system","subtype":"init","session_id":"sess-2"}')
      emit('{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Pensando en"}}}')
      // never closes on its own
    }
  })
  const mounted = await w.mount()
  const { runId } = await mounted.request('chat.send', { repo: REPO, number: 7, text: 'largo' })
  await until(() => mounted.posts.some((p) => p.event === 'chat.delta'))
  const status = await mounted.request('chat.status', { runId })
  assert.equal(status?.running, true)
  assert.equal(status?.text, 'Pensando en')
  await assert.rejects(mounted.request('chat.send', { repo: REPO, number: 7, text: 'otra' }), hasCode('conflict'))
  assert.deepEqual(await mounted.request('chat.cancel', { runId }), { ok: true })
  await until(() => mounted.posts.some((p) => p.event === 'chat.done'))
  assert.equal(w.spawner.children[0].killedWith, 'SIGTERM')
  const done = mounted.posts.find((p) => p.event === 'chat.done')?.payload as { message: { status: string; text: string } }
  assert.deepEqual([done.message.status, done.message.text], ['cancelled', 'Pensando en'])
  await mounted.deactivate()
})

test('chat errors reach the frame with claude stderr', async () => {
  const w = worker([...MR_ROUTES, ...gitRoutes()], {
    host: workspaceHost(),
    script: (child, _emit, close) => {
      ;(child.stderr as unknown as EventEmitter).emit('data', 'Error: not logged in\n')
      close(1)
    }
  })
  const mounted = await w.mount()
  await mounted.request('chat.send', { repo: REPO, number: 7, text: 'hola' })
  await until(() => mounted.posts.some((p) => p.event === 'chat.error'))
  const error = mounted.posts.find((p) => p.event === 'chat.error')?.payload as { error: string; message: unknown }
  assert.ok(error.error.includes('not logged in'))
  assert.equal(error.message, null)
  await mounted.deactivate()
})

const CODEX_STREAM = [
  '{"type":"thread.started","thread_id":"th-9"}',
  '{"type":"item.started","item":{"id":"i1","type":"command_execution","command":"/bin/zsh -lc \'cat src/a.ts\'"}}',
  '{"type":"item.completed","item":{"id":"i2","type":"agent_message","text":"El MR cambia a.ts."}}',
  '{"type":"turn.completed","usage":{}}'
]

const CODEX_CATALOG = JSON.stringify({
  models: [
    {
      slug: 'gpt-6.2-sol',
      display_name: 'GPT-6.2-Sol',
      visibility: 'list',
      priority: 1,
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }]
    }
  ]
})

test('chat.agents lists the CLIs found on the host; chat.models asks each CLI', async () => {
  const w = worker(
    [
      [/^codex debug models$/, CODEX_CATALOG],
      [/^agy models$/, 'gemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-4-neon-high\tGemini 4 Neon (High)\n']
    ],
    { host: workspaceHost(), missing: ['devin'] }
  )
  const mounted = await w.mount()
  const { agents } = await mounted.request('chat.agents', {})
  assert.deepEqual(agents.map((a) => [a.id, a.label, a.available]), [
    ['claude', 'Claude', true],
    ['codex', 'Codex', true],
    ['agy', 'Antigravity', true],
    ['devin', 'Devin', false],
    ['opencode', 'opencode', true]
  ])
  const codex = await mounted.request('chat.models', { agent: 'codex' })
  assert.deepEqual(codex.models, [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', efforts: ['low', 'high'] }])
  assert.equal(codex.source, 'cli')
  const agy = await mounted.request('chat.models', { agent: 'agy' })
  assert.deepEqual(agy.models, [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'high'] }], 'no variant ids leak to the frame')
  const devin = await mounted.request('chat.models', { agent: 'devin' })
  assert.deepEqual([devin.models, devin.efforts], [[], []])
  assert.ok(devin.error?.includes('devin'))
  await assert.rejects(mounted.request('chat.models', { agent: 'gemini' as never }), hasCode('invalid_params'))
  await mounted.deactivate()
})

test('the path settings reach the lookup of claude, codex and opencode; only the last two may trace a .cmd shim', async () => {
  const lookups: [string, string | null | undefined, boolean][] = []
  const w = worker([], { host: workspaceHost({}, WS_PATH, WS_ID, { codexPath: ' C:\\Tools\\codex.exe ', opencodePath: 'C:\\Tools\\opencode.exe', claudePath: 'C:\\Tools\\claude.exe' }), lookups })
  const mounted = await w.mount()
  await mounted.request('chat.agents', { refresh: true })
  const byName = Object.fromEntries(lookups.map(([name, override, search]) => [name, [override, search]]))
  assert.deepEqual(byName.claude, ['C:\\Tools\\claude.exe', false])
  assert.deepEqual(byName.codex, ['C:\\Tools\\codex.exe', true])
  assert.deepEqual(byName.opencode, ['C:\\Tools\\opencode.exe', true])
  assert.deepEqual([byName.agy, byName.devin], [[null, false], [null, false]], 'the others look as they always did')
  await mounted.deactivate()
})

const OPENCODE_TURN = [
  '{"type":"step_start","timestamp":1,"sessionID":"ses_a","part":{"id":"prt_1","messageID":"msg_1","sessionID":"ses_a","type":"step-start"}}',
  '{"type":"tool_use","timestamp":2,"sessionID":"ses_a","part":{"id":"prt_2","messageID":"msg_1","sessionID":"ses_a","type":"tool","tool":"read","state":{"status":"completed","input":{"filePath":"/repo/a.txt"},"title":"a","output":"o"}}}',
  '{"type":"step_finish","timestamp":3,"sessionID":"ses_a","part":{"id":"prt_3","messageID":"msg_1","sessionID":"ses_a","type":"step-finish","reason":"tool-calls","tokens":{"total":3,"input":1,"output":2,"reasoning":0,"cache":{"write":0,"read":0}},"cost":0}}',
  '{"type":"step_start","timestamp":4,"sessionID":"ses_a","part":{"id":"prt_4","messageID":"msg_2","sessionID":"ses_a","type":"step-start"}}',
  '{"type":"text","timestamp":5,"sessionID":"ses_a","part":{"id":"prt_5","messageID":"msg_2","sessionID":"ses_a","type":"text","text":"El MR cambia a.txt.","time":{"start":4,"end":5}}}',
  '{"type":"step_finish","timestamp":6,"sessionID":"ses_a","part":{"id":"prt_6","messageID":"msg_2","sessionID":"ses_a","type":"step-finish","reason":"stop","tokens":{"total":3,"input":1,"output":2,"reasoning":0,"cache":{"write":0,"read":0}},"cost":0}}'
]

test('an opencode chat turn answers read-only, keeps its session and resumes it', async () => {
  const w = worker([...MR_ROUTES, ...gitRoutes(), [/^opencode models --pure$/, '[claude-mem] noise\nopencode/big-pickle\n']], {
    host: workspaceHost(),
    script: (_child, emit, close) => {
      for (const line of OPENCODE_TURN) emit(line)
      close(0)
    }
  })
  const mounted = await w.mount()
  const lastDone = () => mounted.posts.filter((p) => p.event === 'chat.done').at(-1)?.payload as { message: { text: string; status: string; by?: { label: string } }; sessionId: string }
  const models = await mounted.request('chat.models', { agent: 'opencode' })
  assert.deepEqual([models.models, models.source], [[{ id: 'opencode/big-pickle', label: 'opencode/big-pickle', efforts: [] }], 'cli'])

  const sent = await mounted.request('chat.send', { repo: REPO, number: 7, text: 'Resumí', agent: { agent: 'opencode', model: 'opencode/big-pickle', effort: 'high' } })
  assert.equal(sent.by.label, 'opencode · opencode/big-pickle', 'no effort: it has no such setting')
  await until(() => mounted.posts.some((p) => p.event === 'chat.done'))
  const first = w.spawner.children[0]
  assert.equal(first.file, '/fake/bin/opencode')
  assert.deepEqual(first.args, ['run', '--pure', '--agent', 'plan', '--format', 'json', '--model', 'opencode/big-pickle'])
  assert.ok(first.input.startsWith('You are a code-review assistant') && first.input.includes('# Merge request context'), 'instructions and context on stdin')
  const config = JSON.parse(first.env?.OPENCODE_CONFIG_CONTENT ?? '{}')
  assert.deepEqual([config.permission.edit, config.permission.bash['*']], ['deny', 'deny'])
  assert.deepEqual([lastDone().message.text, lastDone().message.status, lastDone().sessionId], ['El MR cambia a.txt.', 'done', 'ses_a'])
  assert.ok(mounted.posts.some((p) => p.event === 'chat.delta' && (p.payload as { activity?: string }).activity === 'Leyendo a.txt'))
  const history = await mounted.request('chat.history', { repo: REPO, number: 7 })
  assert.deepEqual([history.agent, history.sessionId], ['opencode', 'ses_a'])

  await mounted.request('chat.send', { repo: REPO, number: 7, text: 'Más detalle', agent: { agent: 'opencode', model: 'opencode/big-pickle', effort: null } })
  await until(() => mounted.posts.filter((p) => p.event === 'chat.done').length === 2)
  const second = w.spawner.children[1]
  assert.deepEqual(second.args.slice(-2), ['--session', 'ses_a'])
  assert.equal(second.input.trim(), 'Más detalle', 'a resumed session gets the question only')
  assert.equal(second.env?.OPENCODE_CONFIG_CONTENT, first.env?.OPENCODE_CONFIG_CONTENT)
  await mounted.deactivate()
})

test('an opencode turn that dies says why: its stderr, or that it ended without an answer', async () => {
  const stderr = (text: string) => (child: FakeChild) => (child.stderr as unknown as EventEmitter).emit('data', text)
  const run = async (script: (child: FakeChild, emit: (line: string) => void, close: (code: number) => void) => void) => {
    const w = worker([...MR_ROUTES, ...gitRoutes()], { host: workspaceHost(), script })
    const mounted = await w.mount()
    await mounted.request('chat.send', { repo: REPO, number: 7, text: 'hola', agent: { agent: 'opencode', model: null, effort: null } })
    await until(() => mounted.posts.some((p) => p.event === 'chat.error'))
    const error = (mounted.posts.find((p) => p.event === 'chat.error')?.payload as { error: string }).error
    await mounted.deactivate()
    return error
  }
  assert.ok((await run((child, _emit, close) => (stderr('Error: model not found\n')(child), close(1)))).includes('model not found'), 'stderr explains a crash')
  assert.equal(await run((_c, _e, close) => close(0)), 'opencode terminó sin dar una respuesta.', 'a clean exit with no answer')
  assert.equal(
    await run((_c, emit, close) => (emit('{"type":"error","timestamp":1,"sessionID":"ses_a","error":{"name":"APIError","data":{"message":"quota exceeded"}}}'), close(1))),
    'quota exceeded',
    'an error event beats the exit code'
  )
})

test('chat.send runs the picked agent, stamps who answered and recaps the chat when the agent changes', async () => {
  const w = worker([...MR_ROUTES, ...gitRoutes(), [/^codex debug models$/, CODEX_CATALOG]], {
    host: workspaceHost(),
    script: (child, emit, close) => {
      if (child.file.endsWith('/codex')) for (const line of CODEX_STREAM) emit(line)
      else if (child.file.endsWith('/devin')) emit('Devin dice: todo bien.')
      else for (const line of STREAM) emit(line)
      close(0)
    }
  })
  const mounted = await w.mount()
  const doneCount = () => mounted.posts.filter((p) => p.event === 'chat.done').length
  const lastDone = () =>
    mounted.posts.filter((p) => p.event === 'chat.done').pop()?.payload as { message: { text: string; by?: { label: string; agent: string } } }

  // Codex, with a model from its catalog and an effort it supports.
  const sent = await mounted.request('chat.send', {
    repo: REPO,
    number: 7,
    text: '¿Qué cambia?',
    agent: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' }
  })
  assert.equal(sent.by.label, 'Codex · GPT-6.2-Sol (high)')
  await until(() => doneCount() === 1)
  const codex = w.spawner.children[0]
  assert.equal(codex.file, '/fake/bin/codex')
  assert.deepEqual(codex.args, ['exec', '--json', '-s', 'read-only', '--skip-git-repo-check', '-m', 'gpt-6.2-sol', '-c', 'model_reasoning_effort="high"', '-'])
  assert.ok(codex.input.startsWith('You are a code-review assistant'), 'instructions lead the first message')
  assert.ok(codex.input.includes('# Merge request context'))
  assert.equal(lastDone().message.text, 'El MR cambia a.ts.')
  assert.equal(lastDone().message.by?.label, 'Codex · GPT-6.2-Sol (high)')
  assert.ok(mounted.posts.some((p) => p.event === 'chat.delta' && (p.payload as { activity?: string }).activity === 'Ejecutando cat src/a.ts'))
  let history = await mounted.request('chat.history', { repo: REPO, number: 7 })
  assert.deepEqual([history.agent, history.sessionId], ['codex', 'th-9'])

  // Same agent again: resumes its thread.
  await mounted.request('chat.send', { repo: REPO, number: 7, text: 'Más detalle', agent: { agent: 'codex', model: null, effort: null } })
  await until(() => doneCount() === 2)
  assert.deepEqual(w.spawner.children[1].args.slice(0, 3), ['exec', 'resume', 'th-9'])
  assert.equal(w.spawner.children[1].input.trim(), 'Más detalle')

  // Switching to Claude starts a new session that gets the conversation so far.
  await mounted.request('chat.send', { repo: REPO, number: 7, text: '¿Y vos qué opinás?', agent: { agent: 'claude', model: 'claude-opus-5-5', effort: 'max' } })
  await until(() => doneCount() === 3)
  const claude = w.spawner.children[2]
  assert.ok(!claude.args.includes('--resume'))
  assert.deepEqual(claude.args.slice(claude.args.indexOf('--model'), claude.args.indexOf('--model') + 4), ['--model', 'claude-opus-5-5', '--effort', 'max'])
  assert.ok(claude.input.includes('# Earlier conversation about this MR'))
  assert.ok(claude.input.includes('**User**: ¿Qué cambia?'))
  assert.ok(claude.input.includes('**Assistant (Codex · GPT-6.2-Sol (high))**: El MR cambia a.ts.'))
  assert.ok(claude.input.includes('# Merge request context'))
  assert.ok(claude.input.trim().endsWith('¿Y vos qué opinás?'))
  assert.equal(lastDone().message.by?.label, 'Claude · Opus 5.5 (max)')
  history = await mounted.request('chat.history', { repo: REPO, number: 7 })
  assert.deepEqual([history.agent, history.sessionId], ['claude', 'sess-1'])

  // Devin keeps no session: every turn carries instructions, MR context and the chat.
  await mounted.request('chat.send', { repo: REPO, number: 7, text: 'Resumí', agent: { agent: 'devin', model: null, effort: 'high' } })
  await until(() => doneCount() === 4)
  const devin = w.spawner.children[3]
  assert.deepEqual(devin.args, ['-p', '--respect-workspace-trust', 'false', '--permission-mode', 'normal'])
  assert.ok(devin.input.includes('# Earlier conversation about this MR') && devin.input.includes('# Merge request context'))
  assert.deepEqual([lastDone().message.text, lastDone().message.by?.label], ['Devin dice: todo bien.', 'Devin · Default'])
  history = await mounted.request('chat.history', { repo: REPO, number: 7 })
  assert.deepEqual([history.agent, history.sessionId], ['devin', null])

  await assert.rejects(
    mounted.request('chat.send', { repo: REPO, number: 7, text: 'x', agent: { agent: 'gemini' } as never }),
    hasCode('invalid_params')
  )
  await mounted.deactivate()
})

test('chat.send with an agent that is not installed fails before starting anything', async () => {
  const w = worker([...MR_ROUTES, ...gitRoutes()], { host: workspaceHost(), missing: ['agy'] })
  const mounted = await w.mount()
  await assert.rejects(mounted.request('chat.send', { repo: REPO, number: 7, text: 'hola', agent: { agent: 'agy', model: null, effort: null } }))
  assert.equal(w.spawner.children.length, 0)
  assert.deepEqual((await mounted.request('chat.history', { repo: REPO, number: 7 })).messages, [])
  await mounted.deactivate()
})

test('antigravity gets its prompt as a stream-json line and the effort folded into the model id', async () => {
  const w = worker([...MR_ROUTES, ...gitRoutes(), [/^agy models$/, 'gemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-4-neon-high\tGemini 4 Neon (High)\n']], {
    host: workspaceHost(),
    script: (_child, emit, close) => {
      emit('{"event":"init","conversation_id":"c-7","init":{"model":"gemini-4-neon-high"}}')
      emit('{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"Hola."}}')
      emit('{"event":"result","result":{"conversation_id":"c-7","status":"SUCCESS","response":"Hola."}}')
      close(0)
    }
  })
  const mounted = await w.mount()
  const sent = await mounted.request('chat.send', { repo: REPO, number: 7, text: 'hola', agent: { agent: 'agy', model: 'gemini-4-neon', effort: 'high' } })
  assert.equal(sent.by.label, 'Antigravity · Gemini 4 Neon (high)')
  await until(() => mounted.posts.some((p) => p.event === 'chat.done'))
  const child = w.spawner.children[0]
  assert.deepEqual(child.args.slice(0, 6), ['--output-format', 'stream-json', '--input-format', 'stream-json', '--model', 'gemini-4-neon-high'])
  assert.deepEqual(child.args.slice(-2), ['-p', ''])
  const line = JSON.parse(child.input) as { event: string; message: { role: string; content: string } }
  assert.equal(line.event, 'user')
  assert.ok(line.message.content.startsWith('You are a code-review assistant'))
  const history = await mounted.request('chat.history', { repo: REPO, number: 7 })
  assert.deepEqual([history.agent, history.sessionId], ['agy', 'c-7'])
  await mounted.deactivate()
})

const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]).toString('base64')
const THUMB = 'data:image/jpeg;base64,/9j/4AAQ'

test('pasted images and text files are checked: known image types, real base64, size limits', () => {
  assert.deepEqual(validUpload({ kind: 'image', path: 'dir/shot.png', mime: 'image/png', data: PNG_B64, thumb: THUMB }), { kind: 'image', path: 'shot.png', mime: 'image/png', data: PNG_B64, thumb: THUMB })
  assert.equal(validUpload({ kind: 'image', path: 'a.svg', mime: 'image/svg+xml', data: PNG_B64 }), null, 'no SVG')
  assert.equal(validUpload({ kind: 'image', path: 'a.png', mime: 'image/png', data: 'not base64!' }), null)
  assert.equal(validUpload({ kind: 'image', path: 'a.png', mime: 'image/png', data: 'A'.repeat(600_004) }), null, 'over the limit')
  assert.equal(validUpload({ kind: 'image', path: 'a.png', mime: 'image/png', data: PNG_B64, thumb: 'javascript:alert(1)' })?.thumb, undefined)
  const text = validUpload({ kind: 'text', path: 'build.log', code: `a\u0000b${'x'.repeat(200_000)}`, size: 200_003 })
  assert.equal(text?.code?.startsWith('ab'), true)
  assert.ok((text?.code?.length ?? 0) <= 100_000, 'a long file is cut')
  assert.equal(text?.size, 200_003)
  assert.equal(validUpload({ kind: 'text', path: 'x.log' }), null)

  const many = validAttachments(Array.from({ length: 9 }, (_, i) => ({ kind: 'image', path: `${i}.png`, mime: 'image/png', data: PNG_B64 })))
  assert.equal(many.length, 6, 'at most 6 uploads per message')
  const heavy = validAttachments([1, 2].map((i) => ({ kind: 'image', path: `${i}.png`, mime: 'image/png', data: 'A'.repeat(500_000) })))
  assert.equal(heavy.length, 1, 'the second would pass the per-message total')
  assert.equal(validAttachments([{ kind: 'file', path: 'src/a.ts' }, { kind: 'text', path: 'n.md', code: '# hi' }]).length, 2)
})

test('chat.send saves pasted images for the agent and puts text files in the prompt; history keeps only names and thumbnails', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'mrr-up-'))
  const w = worker([...MR_ROUTES, ...gitRoutes(), [/^codex debug models$/, CODEX_CATALOG]], {
    host: workspaceHost(),
    uploadsRoot: root,
    script: (_child, emit, close) => {
      emit('{"type":"thread.started","thread_id":"th-1"}')
      emit('{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"I see a 500."}}')
      close(0)
    }
  })
  try {
    const mounted = await w.mount()
    const sent = await mounted.request('chat.send', {
      repo: REPO,
      number: 7,
      text: 'Why does this fail?',
      agent: { agent: 'codex', model: null, effort: null },
      attachments: [
        { kind: 'image', path: 'image.png', mime: 'image/png', data: PNG_B64, thumb: THUMB },
        { kind: 'text', path: 'server.log', code: 'GET /v1 500\nTypeError: boom', size: 30 },
        { kind: 'file', path: 'src/a.ts' }
      ]
    })
    assert.equal(sent.message.context, 'src/a.ts', 'file and line chips stay the context')
    assert.deepEqual(sent.message.uploads, [{ kind: 'image', name: 'image.png', thumb: THUMB }, { kind: 'text', name: 'server.log' }])
    await until(() => mounted.posts.some((p) => p.event === 'chat.done'))
    const child = w.spawner.children[0]
    const image = child.args.find((a) => a.startsWith('--image='))?.slice('--image='.length) ?? ''
    assert.ok(image.startsWith(root), 'saved under the uploads folder')
    assert.equal(path.basename(image), '1-image.png')
    assert.equal(((await (readFile as unknown as (p: string) => Promise<{ toString(e: string): string }>)(image)).toString('base64')), PNG_B64)
    assert.ok(child.input.includes(`- \`image.png\`: ${image}`), 'the path is in the prompt too')
    assert.ok(child.input.includes('## File the user attached: `server.log`'))
    assert.ok(child.input.includes('TypeError: boom'))
    assert.ok(child.input.indexOf('server.log') < child.input.indexOf('## Question'))
    const history = await mounted.request('chat.history', { repo: REPO, number: 7 })
    assert.ok(!JSON.stringify(history).includes(PNG_B64), 'no image bytes in history')
    assert.ok(!JSON.stringify(history).includes('TypeError: boom'), 'no file content in history')
    assert.deepEqual(history.messages[0].uploads?.map((u) => u.name), ['image.png', 'server.log'])

    // The next turn's recap (another agent) names what was attached.
    await mounted.request('chat.send', { repo: REPO, number: 7, text: 'And now?' })
    await until(() => mounted.posts.filter((p) => p.event === 'chat.done' || p.event === 'chat.error').length === 2)
    assert.ok(w.spawner.children[1].input.includes('[about src/a.ts; attached image.png, server.log]'))
    await mounted.deactivate()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('claude gets --add-dir for pasted images, and the group chat takes uploads too', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'mrr-up-'))
  const w = worker([...MR_ROUTES, ...gitRoutes()], {
    host: workspaceHost(),
    uploadsRoot: root,
    script: (_child, emit, close) => {
      for (const line of STREAM) emit(line)
      close(0)
    }
  })
  try {
    const mounted = await w.mount()
    await mounted.request('batch.chatSend', {
      id: 'b9',
      mrs: [{ host: H, path: 'acme/web', number: 7 }],
      text: 'Does the screenshot match?',
      attachments: [{ kind: 'image', path: 'ui.png', mime: 'image/png', data: PNG_B64 }, { kind: 'text', path: 'notes.md', code: '# Notes' }]
    })
    await until(() => mounted.posts.some((p) => p.event === 'chat.done'))
    const child = w.spawner.children[0]
    const dir = child.args[child.args.indexOf('--add-dir') + 1]
    assert.ok(dir.startsWith(root))
    assert.ok(child.input.includes(`${dir}/1-ui.png`) || child.input.includes(path.join(dir, '1-ui.png')))
    assert.ok(child.input.includes('Read tool'))
    assert.ok(child.input.includes('# Notes'))
    await mounted.deactivate()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- quick actions

const quickRoutes = (dir: string, otherDir = OTHER_PATH): [RegExp, Reply][] => [
  [/^git rev-parse --git-path info\/exclude$/, '.git/info/exclude\n'],
  [new RegExp(`^git -C ${escapeRe(dir)} remote get-url origin$`), `git@${H}:acme/web.git\n`],
  [new RegExp(`^git -C ${escapeRe(otherDir)} remote get-url origin$`), `https://${H}/acme/other.git\n`]
]

/** Orca with a workspace of gitlab.example.com/acme/other and, when `demoDir` is given, one of gitlab.example.com/acme/web in that
 *  folder; `focused` names the one in front. */
function quickHost(
  options: { demoDir?: string; focused?: 'other' | 'demo'; otherDir?: string; settings?: { openLocation?: string; multiMrBehavior?: string; defaultHost?: string } } = {}
) {
  const otherPath = options.otherDir ?? OTHER_PATH
  const other = { id: `repo-2::${otherPath}`, kind: 'worktree', name: 'other', project: 'other', projectId: 'p2', path: otherPath, branch: 'main', hostId: 'local' }
  const demo = options.demoDir
    ? { id: `repo-1::${options.demoDir}`, kind: 'worktree', name: 'demo', project: 'demo', projectId: 'p1', path: options.demoDir, branch: 'refs/heads/feat', hostId: 'local' }
    : null
  const focused = options.focused === 'demo' && demo ? demo : other
  return mockHost({
    results: {
      'workspace.readContext': { workspaceId: focused.id, branch: focused.branch, displayName: focused.name, terminals: [] },
      'workspace.list': { workspaces: demo ? [other, demo] : [other], truncated: false },
      'workspace.open': { opened: true },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true }
    },
    ...(options.settings ? { settings: options.settings } : {})
  })
}

const noWorkspaceHost = () =>
  mockHost({ results: { 'workspace.readContext': null, 'workspace.list': { workspaces: [], truncated: false } } })

const BRANCH_MR_ENDPOINT = (path: string, branch: string) => `projects/${encodeURIComponent(path)}/merge_requests?source_branch=${branch}&state=opened&per_page=1`
const BRANCH_MR_JSON = JSON.stringify([RAW_MR])
const BRANCH_MR_ROUTE = api(BRANCH_MR_ENDPOINT('acme/web', 'feat'))

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'mr-review-quick-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const readPointer = async (dir: string, name: string) =>
  JSON.parse(await readFile(path.join(dir, '.orca-mr-review', name), 'utf8')) as Record<string, unknown>

test('Open MR from clipboard with openLocation "repo" opens a copied link in a workspace of that repo', () =>
  withDir(async (dir) => {
    const w = worker(
      [[/^pbpaste ?$/, 'mirá esto: https://gitlab.example.com/acme/web/-/merge_requests/7/files#diff-9a1 y avisame\n'], ...quickRoutes(dir)],
      { host: quickHost({ demoDir: dir, settings: { openLocation: 'repo' } }) }
    )
    const mounted = await w.mount()
    assert.equal(await mounted.command('mr-review.openFromClipboard'), 'gitlab.example.com/acme/web!7 abierta en MR Review.')
    // pbpaste runs with no arguments and no shell.
    assert.deepEqual(w.runner.calls[0], { file: 'pbpaste', args: [], input: undefined, cwd: undefined })
    // The focused workspace is gitlab.example.com/acme/other: the tab goes to the gitlab.example.com/acme/web workspace, shown first.
    assert.deepEqual(paramsOf(mounted.host, 'workspace.open'), [{ workspaceId: `repo-1::${dir}` }])
    assert.deepEqual(paramsOf(mounted.host, 'editor.open'), [
      { workspaceId: `repo-1::${dir}`, path: '.orca-mr-review/gitlab.example.com__acme__web__mr-7.mr-review.json' }
    ])
    assert.deepEqual(await readPointer(dir, 'gitlab.example.com__acme__web__mr-7.mr-review.json'), { kind: 'orca-mr-review', version: 1, repo: 'gitlab.example.com/acme/web', number: 7 })
    await until(() => Array.isArray(mounted.host.data().storage.recentRepos))
    assert.deepEqual(mounted.host.data().storage.recentRepos, ['gitlab.example.com/acme/web'])
    assert.deepEqual(paramsOf(mounted.host, 'notifications.show'), [])
    assert.deepEqual(mounted.refusals, [])
    await mounted.deactivate()
  }))

test('Open MR from clipboard falls back to the focused workspace for a repo Orca does not have', () =>
  withDir(async (dir) => {
    // The focused workspace is gitlab.example.com/acme/web; the copied reference is gitlab.example.com/acme/zzz!3.
    const w = worker([[/^pbpaste ?$/, '  acme/zzz!3  '], ...quickRoutes(dir)], { host: quickHost({ demoDir: dir, focused: 'demo' }) })
    const mounted = await w.mount()
    assert.equal(await mounted.command('mr-review.openFromClipboard'), 'gitlab.example.com/acme/zzz!3 abierta en MR Review.')
    assert.deepEqual(paramsOf(mounted.host, 'workspace.open'), [])
    assert.deepEqual(paramsOf(mounted.host, 'editor.open'), [
      { workspaceId: `repo-1::${dir}`, path: '.orca-mr-review/gitlab.example.com__acme__zzz__mr-3.mr-review.json' }
    ])
    assert.equal((await readPointer(dir, 'gitlab.example.com__acme__zzz__mr-3.mr-review.json')).repo, 'gitlab.example.com/acme/zzz')
    await mounted.deactivate()
  }))

test('a bare group/project!N takes the defaultHost setting, else the host of the focused workspace remote', () =>
  withDir(async (dir) => {
    const w = worker([[/^pbpaste ?$/, 'acme/zzz!3'], ...quickRoutes(dir)], { host: quickHost({ demoDir: dir, focused: 'demo', settings: { defaultHost: 'git.example.org' } }) })
    const mounted = await w.mount()
    assert.deepEqual(await mounted.request('clipboard.mrRef', undefined), { mr: { repo: 'git.example.org/acme/zzz', number: 3 } })
    await mounted.deactivate()
    // Without the setting the focused workspace's remote decides.
    const fromRemote = worker([[/^pbpaste ?$/, 'acme/zzz!3'], ...quickRoutes(dir)], { host: quickHost({ demoDir: dir, focused: 'demo' }) })
    const m2 = await fromRemote.mount()
    assert.deepEqual(await m2.request('clipboard.mrRef', undefined), { mr: { repo: `${H}/acme/zzz`, number: 3 } })
    await m2.deactivate()
  }))

test('Open MR from clipboard explains a clipboard without an MR link, or one it cannot read', async () => {
  const w = worker([[/^pbpaste ?$/, 'notes, see https://gitlab.example.com/acme/web/-/issues/3']], { host: quickHost() })
  const mounted = await w.mount()
  assert.equal(await mounted.command('mr-review.openFromClipboard'), 'No hay un link de MR en el portapapeles.')
  const [note] = paramsOf(mounted.host, 'notifications.show') as { title: string; body: string }[]
  assert.equal(note.title, 'No hay un link de MR en el portapapeles')
  assert.match(note.body, /group\/project\/-\/merge_requests\/123/)
  assert.deepEqual(paramsOf(mounted.host, 'editor.open'), [])
  await mounted.deactivate()

  const broken = worker([[/^pbpaste ?$/, new Error('pbpaste: not allowed')]], { host: quickHost() })
  const m2 = await broken.mount()
  await m2.command('mr-review.openFromClipboard')
  assert.equal((paramsOf(m2.host, 'notifications.show')[0] as { title: string }).title, 'No se pudo leer el portapapeles')
  await m2.deactivate()

  // Linux tries each clipboard tool in turn.
  const linux = worker([[/^xclip /, new Error('spawn xclip ENOENT')], [/^xsel -ob$/, 'no link here']], { host: quickHost(), platform: 'linux' })
  const m3 = await linux.mount()
  await m3.command('mr-review.openFromClipboard')
  assert.deepEqual(linux.runner.calls.map((c) => c.file), ['xclip', 'xsel'])
  await m3.deactivate()
})

test('the panel clipboard button gets only the MR link on the clipboard, with no notification', async () => {
  const w = worker([[/^pbpaste ?$/, 'mirá esto: https://gitlab.example.com/acme/web/-/merge_requests/7/files#diff-9a1 y avisame']], { host: quickHost() })
  const mounted = await w.mount()
  assert.deepEqual(await mounted.request('clipboard.mrRef', undefined), { mr: { repo: 'gitlab.example.com/acme/web', number: 7 } })
  assert.deepEqual(w.runner.calls[0], { file: 'pbpaste', args: [], input: undefined, cwd: undefined })
  assert.deepEqual(paramsOf(mounted.host, 'notifications.show'), [])
  assert.deepEqual(paramsOf(mounted.host, 'editor.open'), [])
  await mounted.deactivate()

  const noLink = worker([[/^pbpaste ?$/, 'notes, see https://gitlab.example.com/acme/web/-/issues/3']], { host: quickHost() })
  const m2 = await noLink.mount()
  const out = (await m2.request('clipboard.mrRef', undefined)) as { mr: null; reason: string }
  assert.equal(out.mr, null)
  assert.match(out.reason, /^No hay un link de MR en el portapapeles\. Copiá un link como https:\/\/gitlab\.example\.com\/group\/project\/-\/merge_requests\/123/)
  assert.deepEqual(paramsOf(m2.host, 'notifications.show'), [])
  await m2.deactivate()

  const broken = worker([[/^pbpaste ?$/, new Error('pbpaste: not allowed')]], { host: quickHost() })
  const m3 = await broken.mount()
  const failed = (await m3.request('clipboard.mrRef', undefined)) as { mr: null; reason: string }
  assert.equal(failed.mr, null)
  assert.match(failed.reason, /^No se pudo leer el portapapeles\. /)
  await m3.deactivate()
})

test('Open MR from clipboard with no local workspace notifies and hands the MR to the panel', async () => {
  const w = worker([[/^pbpaste ?$/, 'https://gitlab.example.com/acme/web/-/merge_requests/7']], { host: noWorkspaceHost() })
  const mounted = await w.mount()
  await mounted.command('mr-review.openFromClipboard')
  const [note] = paramsOf(mounted.host, 'notifications.show') as { title: string; body: string }[]
  assert.equal(note.title, 'No hay un workspace abierto en Orca')
  assert.match(note.body, /gitlab\.example\.com\/acme\/web!7/)
  assert.deepEqual(mounted.posts.filter((p) => p.event === 'mr.open').map((p) => p.payload), [{ repo: 'gitlab.example.com/acme/web', number: 7 }])
  const pending = mounted.host.data().storage.pendingOpen as { repo: string; number: number; at: number }
  assert.deepEqual([pending.repo, pending.number, typeof pending.at], ['gitlab.example.com/acme/web', 7, 'number'])
  assert.deepEqual(paramsOf(mounted.host, 'editor.open'), [])
  await mounted.deactivate()
})

test('mr.openEditor with prefer repo (a link pasted in the panel) and openLocation "repo" uses a workspace of that repo', () =>
  withDir(async (dir) => {
    const w = worker(quickRoutes(dir), { host: quickHost({ demoDir: dir, settings: { openLocation: 'repo' } }) })
    const mounted = await w.mount()
    const out = await mounted.request('mr.openEditor', { repo: REPO, number: 7, prefer: 'repo' })
    assert.deepEqual(out, { opened: true, path: '.orca-mr-review/gitlab.example.com__acme__web__mr-7.mr-review.json', workspaceId: `repo-1::${dir}` })
    await mounted.deactivate()
  }))

test('Open current branch MR finds the branch MR with glab and opens it in the focused workspace', () =>
  withDir(async (dir) => {
    const w = worker([[BRANCH_MR_ROUTE, BRANCH_MR_JSON], ...quickRoutes(dir)], {
      host: quickHost({ demoDir: dir, focused: 'demo' }),
      statusBar: true
    })
    const mounted = await w.mount()
    assert.equal(await mounted.command('mr-review.openCurrentBranch'), 'gitlab.example.com/acme/web!7 abierta en MR Review.')
    assert.deepEqual(paramsOf(mounted.host, 'editor.open'), [
      { workspaceId: `repo-1::${dir}`, path: '.orca-mr-review/gitlab.example.com__acme__web__mr-7.mr-review.json' }
    ])
    assert.deepEqual(await readPointer(dir, 'gitlab.example.com__acme__web__mr-7.mr-review.json'), {
      kind: 'orca-mr-review',
      version: 1,
      repo: 'gitlab.example.com/acme/web',
      number: 7,
      title: 'Add feature',
      url: 'https://gitlab.example.com/acme/web/-/merge_requests/7'
    })
    // The status bar item shows the MR; a failing check makes it red.
    await until(() => paramsOf(mounted.host, 'statusBar.update').length > 0)
    const update = paramsOf(mounted.host, 'statusBar.update').at(-1) as { id: string; text: string; tone: string; tooltip: string; visible: boolean }
    assert.deepEqual([update.id, update.text, update.tone, update.visible], ['current-mr', 'MR !7', 'danger', true])
    assert.match(update.tooltip, /^gitlab\.example\.com\/acme\/web!7: Add feature\nChecks: 1 fallando de 1/)
    assert.deepEqual(mounted.refusals, [])
    await mounted.deactivate()
  }))

test('the worker speaks the language a frame reports, status bar included, and stores it', () =>
  withDir(async (dir) => {
    const w = worker([[BRANCH_MR_ROUTE, BRANCH_MR_JSON], [/^pbpaste ?$/, 'no link here'], ...quickRoutes(dir)], {
      host: quickHost({ demoDir: dir, focused: 'demo' }),
      statusBar: true,
      locale: 'en-US'
    })
    const mounted = await w.mount()
    const tooltip = () => (paramsOf(mounted.host, 'statusBar.update').at(-1) as { tooltip?: string } | undefined)?.tooltip ?? ''
    await until(() => tooltip() !== '')
    assert.equal(tooltip(), 'gitlab.example.com/acme/web!7: Add feature\nChecks: 1 failing of 1\nClick to open it in MR Review')
    assert.equal(await mounted.command('mr-review.openFromClipboard'), 'No MR link on the clipboard.')
    assert.equal((paramsOf(mounted.host, 'notifications.show').at(-1) as { title: string }).title, 'No MR link on the clipboard')
    await assert.rejects(mounted.request('mr.get', { repo: 'nope', number: 1 }), /Invalid repository: nope\. Use host\/group\/project\./)

    // A Spanish Orca switches every worker text, the status bar right away, and is stored.
    assert.deepEqual(await mounted.request('app.locale', { locale: 'es-AR' }), { lang: 'es' })
    await until(() => tooltip().includes('Checks: 1 fallando de 1'))
    assert.equal(await mounted.command('mr-review.openFromClipboard'), 'No hay un link de MR en el portapapeles.')
    await until(() => mounted.host.data().storage[LOCALE_KEY] === 'es-AR')
    assert.deepEqual(await mounted.request('app.locale', { locale: 'ja-JP' }), { lang: 'en' })
    assert.equal(await mounted.command('mr-review.openFromClipboard'), 'No MR link on the clipboard.')
    assert.deepEqual(mounted.refusals, [])
    await mounted.deactivate()
  }))

test('on start the worker uses the language a frame reported last time, over the system one', async () => {
  const system = resolveLang(workerLocale({ intl: intlLocale(), env: process.env }))
  const stored = system === 'es' ? 'en-GB' : 'es-AR'
  const w = worker([], {
    host: mockHost({
      storage: { [LOCALE_KEY]: stored },
      results: { 'workspace.readContext': null, 'workspace.list': { workspaces: [], truncated: false } }
    }),
    locale: null
  })
  const mounted = await w.mount()
  await until(() => lang() === resolveLang(stored))
  await mounted.command('mr-review.openCurrentBranch')
  const title = (paramsOf(mounted.host, 'notifications.show')[0] as { title: string }).title
  assert.equal(title, stored === 'es-AR' ? 'No hay un workspace activo' : 'No active workspace')
  await mounted.deactivate()
  setLang(null)
})

test('Open current branch MR notifies when the branch has no MR, or there is no workspace', async () => {
  await withDir(async (dir) => {
    const w = worker([[BRANCH_MR_ROUTE, '[]'], ...quickRoutes(dir)], {
      host: quickHost({ demoDir: dir, focused: 'demo' }),
      statusBar: true
    })
    const mounted = await w.mount()
    await mounted.command('mr-review.openCurrentBranch')
    const notes = paramsOf(mounted.host, 'notifications.show') as { title: string; body: string }[]
    assert.equal(notes.at(-1)?.title, 'La rama feat no tiene MR')
    assert.match(notes.at(-1)?.body ?? '', /glab mr create/)
    assert.deepEqual(paramsOf(mounted.host, 'editor.open'), [])
    assert.deepEqual(paramsOf(mounted.host, 'statusBar.update').at(-1), { id: 'current-mr', visible: false })
    await mounted.deactivate()
  })

  const empty = worker([], { host: noWorkspaceHost() })
  const m2 = await empty.mount()
  await m2.command('mr-review.openCurrentBranch')
  assert.equal((paramsOf(m2.host, 'notifications.show')[0] as { title: string }).title, 'No hay un workspace activo')
  assert.deepEqual(empty.runner.calls, [])
  await m2.deactivate()
})

test('the status bar follows the focused workspace and asks glab at most once per branch every 30 s', () =>
  withDir(async (dir) => {
    const host = quickHost({ demoDir: dir, focused: 'demo' })
    const w = worker(
      [
        [BRANCH_MR_ROUTE, BRANCH_MR_JSON],
        [api(BRANCH_MR_ENDPOINT('acme/other', 'main')), '[]'],
        ...quickRoutes(dir)
      ],
      { host, statusBar: true }
    )
    const mounted = await w.mount()
    const updates = () => paramsOf(mounted.host, 'statusBar.update') as { text?: string; visible: boolean }[]
    const glabCalls = () => w.runner.calls.filter((c) => c.file === '/fake/bin/glab').length
    // At start the worker looks up the focused branch and shows its MR.
    await until(() => updates().length === 1)
    assert.deepEqual([updates()[0].text, updates()[0].visible], ['MR !7', true])
    assert.equal(glabCalls(), 1)

    // Terminals opening in the same workspace fire workspace.changed again: the cached answer is
    // reused and the unchanged item is not sent again.
    const demoContext = { workspaceId: `repo-1::${dir}`, branch: 'refs/heads/feat', displayName: 'demo', terminals: [{ id: 't1' }] }
    await mounted.emit('workspace.changed', { context: demoContext })
    await mounted.emit('workspace.changed', { context: { ...demoContext, terminals: [] } })
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(glabCalls(), 1)
    assert.equal(updates().length, 1)

    // Focus moves to gitlab.example.com/acme/other on main, which has no MR: the item hides.
    const otherContext = { workspaceId: `repo-2::${OTHER_PATH}`, branch: 'main', displayName: 'other', terminals: [] }
    host.respond('workspace.readContext', otherContext)
    await mounted.emit('workspace.changed', { context: otherContext })
    await until(() => updates().length === 2)
    assert.deepEqual(updates()[1], { id: 'current-mr', visible: false })
    assert.equal(glabCalls(), 2)
    assert.equal(w.runner.calls.filter((c) => c.file === '/fake/bin/glab').at(-1)?.args.at(-1), BRANCH_MR_ENDPOINT('acme/other', 'main'))
    await mounted.deactivate()
  }))

test('a workspace on a host glab is not logged in to is "no MR": no request, no token, no toast; the command says why', () =>
  withDir(async (dir) => {
    // GITLAB_TOKEN is set, so `glab auth status` lists gitlab.com with a 401 and no "Logged in" line.
    const elsewhere: [RegExp, Reply] = [new RegExp(`^git -C ${escapeRe(dir)} remote get-url origin$`), 'git@gitlab.com:acme/web.git\n']
    const host = quickHost({ demoDir: dir, focused: 'demo' })
    const w = worker([elsewhere, ...quickRoutes(dir)], { host, statusBar: true })
    const mounted = await w.mount()
    const updates = () => paramsOf(mounted.host, 'statusBar.update') as { visible: boolean }[]
    await until(() => updates().length === 1)
    assert.equal(updates()[0].visible, false)
    const demoContext = { workspaceId: `repo-1::${dir}`, branch: 'refs/heads/feat', displayName: 'demo', terminals: [] }
    await mounted.emit('workspace.changed', { context: demoContext })
    await mounted.emit('workspace.changed', { context: { ...demoContext, terminals: [{ id: 't1' }] } })
    await new Promise((r) => setTimeout(r, 50))
    const sent = () => w.runner.calls.filter((c) => c.file === '/fake/bin/glab')
    assert.deepEqual(sent(), [], 'nothing was sent to gitlab.com, and no token was asked for')
    assert.equal(w.runner.authCalls.length, 1, 'the logins are read once and kept')
    assert.deepEqual(paramsOf(mounted.host, 'notifications.show'), [], 'no toast on focus changes')

    // The panel's context for that workspace asks nothing of the host either.
    assert.equal((await mounted.request('repo.context')).viewer, null)
    assert.deepEqual(sent(), [])

    // An explicit command tells the user what to do.
    await mounted.command('mr-review.openCurrentBranch')
    const [toast] = paramsOf(mounted.host, 'notifications.show') as { body: string }[]
    assert.match(toast.body, /glab auth login --hostname gitlab\.com/)
    assert.deepEqual(sent(), [])
    await mounted.deactivate()
  }))

test('mr.get, mr.list and the Batch Hub rows refuse a host glab is not logged in to before any request', async () => {
  const w = worker([])
  const mounted = await w.mount()
  const repo = 'gitlab.com/acme/web'
  await assert.rejects(mounted.request('mr.get', { repo, number: 7 }), /glab auth login --hostname gitlab\.com/)
  await assert.rejects(mounted.request('mr.list', { repo, state: 'open' }), /glab auth login --hostname gitlab\.com/)
  const rows = await mounted.request('batch.load', { id: 'g1', mrs: [{ host: 'gitlab.com', path: 'acme/web', number: 7 }] })
  assert.match(rows.items[0].error ?? '', /glab auth login --hostname gitlab\.com/)
  assert.deepEqual(w.runner.calls, [])
  await mounted.deactivate()
})

test('only glab auth status decides, and the defaultHost setting adds one host', async () => {
  const none = worker([], { auth: new Error('glab: not logged in') })
  const a = await none.mount()
  await assert.rejects(a.request('mr.get', { repo: `${H}/acme/web`, number: 7 }), /glab auth login/)
  assert.deepEqual(none.runner.calls, [])
  await a.deactivate()

  const withDefault = worker([...MR_ROUTES], { auth: new Error('glab: not logged in'), host: mockHost({ settings: { defaultHost: H } }) })
  const b = await withDefault.mount()
  assert.equal((await b.request('mr.get', { repo: `${H}/acme/web`, number: 7 })).number, 7)
  await assert.rejects(b.request('mr.get', { repo: 'gitlab.com/acme/web', number: 7 }), /glab auth login/)
  await b.deactivate()
})

// ---------------------------------------------------------------- several MRs (Batch Hub) and settings

test('openLocation "current" (the default) opens a copied link in the active workspace; the agent still uses the repo checkout', () =>
  withDir((dir) =>
    withDir(async (otherDir) => {
      const w = worker([[/^pbpaste ?$/, 'https://gitlab.example.com/acme/web/-/merge_requests/7'], ...quickRoutes(dir, otherDir)], {
        host: quickHost({ demoDir: dir, otherDir })
      })
      const mounted = await w.mount()
      assert.equal(await mounted.command('mr-review.openFromClipboard'), 'gitlab.example.com/acme/web!7 abierta en MR Review.')
      // The active workspace (gitlab.example.com/acme/other) gets the tab: no workspace switch.
      assert.deepEqual(paramsOf(mounted.host, 'workspace.open'), [])
      assert.deepEqual(paramsOf(mounted.host, 'editor.open'), [
        { workspaceId: `repo-2::${otherDir}`, path: '.orca-mr-review/gitlab.example.com__acme__web__mr-7.mr-review.json' }
      ])
      assert.equal((await readPointer(otherDir, 'gitlab.example.com__acme__web__mr-7.mr-review.json')).repo, 'gitlab.example.com/acme/web')
      // The chat and Go to Definition still find the local checkout of gitlab.example.com/acme/web.
      const agent = await mounted.request('mr.agentWorkspace', { repo: REPO, headRefName: 'feat' })
      assert.equal(agent.workspace?.workspaceId, `repo-1::${dir}`)
      // A link pasted in the panel follows the setting too.
      const out = await mounted.request('mr.openEditor', { repo: REPO, number: 7, prefer: 'repo' })
      assert.equal(out.workspaceId, `repo-2::${otherDir}`)
      assert.deepEqual(mounted.refusals, [])
      await mounted.deactivate()
    })
  ))

const SLACK_MESSAGE = [
  'Hey team, can someone review these today? 🙏',
  '• <https://gitlab.example.com/acme/web/-/merge_requests/7|acme/web!7> API change',
  '• https://gitlab.example.com/acme/tools/-/merge_requests/12/files and acme/tools!12 again',
  '• also acme/web!9',
  'thanks!'
].join('\n')

test('Open MR from clipboard with several links opens a Batch Hub (multiMrBehavior "hub", the default)', () =>
  withDir((dir) =>
    withDir(async (otherDir) => {
      const w = worker([[/^pbpaste ?$/, SLACK_MESSAGE], ...quickRoutes(dir, otherDir)], { host: quickHost({ demoDir: dir, otherDir }) })
      const mounted = await w.mount()
      assert.equal(await mounted.command('mr-review.openFromClipboard'), 'Batch Hub abierto con 3 MRs.')
      const mrs = [
        { host: H, path: 'acme/web', number: 7 },
        { host: H, path: 'acme/tools', number: 12 },
        { host: H, path: 'acme/web', number: 9 }
      ]
      const id = batchIdFor(mrs)
      assert.deepEqual(paramsOf(mounted.host, 'editor.open'), [{ workspaceId: `repo-2::${otherDir}`, path: `.orca-mr-review/batch-${id}.mr-review.json` }])
      assert.deepEqual(await readPointer(otherDir, `batch-${id}.mr-review.json`), { version: 1, kind: 'batch', id, mrs })
      assert.deepEqual((mounted.host.data().storage[`batch:${id}`] as { mrs: unknown }).mrs, mrs)
      // The clipboard button of the panel gets every link, in order.
      assert.deepEqual(await mounted.request('clipboard.mrRef', undefined), {
        mr: { repo: 'gitlab.example.com/acme/web', number: 7 },
        mrs: [
          { repo: 'gitlab.example.com/acme/web', number: 7 },
          { repo: 'gitlab.example.com/acme/tools', number: 12 },
          { repo: 'gitlab.example.com/acme/web', number: 9 }
        ]
      })
      assert.deepEqual(paramsOf(mounted.host, 'notifications.show'), [])
      await mounted.deactivate()
    })
  ))

test('multiMrBehavior "tabs" opens a tab per MR, at most 10, and says what it left out', () =>
  withDir((dir) =>
    withDir(async (otherDir) => {
      const links = Array.from({ length: 12 }, (_, i) => `acme/web!${i + 1}`).join('\n')
      const w = worker([[/^pbpaste ?$/, links], ...quickRoutes(dir, otherDir)], {
        host: quickHost({ demoDir: dir, otherDir, settings: { multiMrBehavior: 'tabs' } })
      })
      const mounted = await w.mount()
      assert.equal(await mounted.command('mr-review.openFromClipboard'), 'Pestañas de MR abiertas: 10.')
      const opened = paramsOf(mounted.host, 'editor.open') as { path: string }[]
      assert.deepEqual(opened.map((o) => o.path), Array.from({ length: 10 }, (_, i) => `.orca-mr-review/gitlab.example.com__acme__web__mr-${i + 1}.mr-review.json`))
      const [note] = paramsOf(mounted.host, 'notifications.show') as { title: string; body: string }[]
      assert.equal(note.title, 'Como máximo 10 pestañas a la vez')
      assert.match(note.body, /Quedaron afuera: 2\./)
      await mounted.deactivate()
    })
  ))

test('batch.open: one MR opens directly; the hub\'s "Open all tabs" opens a tab each', () =>
  withDir((dir) =>
    withDir(async (otherDir) => {
      const w = worker(quickRoutes(dir, otherDir), { host: quickHost({ demoDir: dir, otherDir }) })
      const mounted = await w.mount()
      const one = await mounted.request('batch.open', { mrs: [{ repo: REPO, number: 7 }] })
      assert.deepEqual([one.opened, one.kind, one.count], [true, 'mr', 1])
      const tabs = await mounted.request('batch.open', { mrs: [{ repo: REPO, number: 8 }, { repo: 'gitlab.example.com/acme/tools', number: 3 }], mode: 'tabs' })
      assert.deepEqual([tabs.opened, tabs.kind, tabs.count], [true, 'tabs', 2])
      assert.deepEqual((paramsOf(mounted.host, 'editor.open') as { path: string }[]).map((o) => o.path), [
        '.orca-mr-review/gitlab.example.com__acme__web__mr-7.mr-review.json',
        '.orca-mr-review/gitlab.example.com__acme__web__mr-8.mr-review.json',
        '.orca-mr-review/gitlab.example.com__acme__tools__mr-3.mr-review.json'
      ])
      await assert.rejects(mounted.request('batch.open', { mrs: [{ repo: 'bad repo', number: 1 }] }), hasCode('invalid_params'))
      await mounted.deactivate()
    })
  ))

/** A GraphQL row (the Batch Hub's query) for an MR of `path`. */
const rowNode = (iid: number, path: string, extra: Record<string, unknown> = {}) => ({
  iid: String(iid),
  title: `Change ${iid}`,
  author: { username: 'alice', bot: false },
  sourceBranch: `feat-${iid}`,
  targetBranch: 'main',
  draft: false,
  state: 'opened',
  webUrl: `https://${H}/${path}/-/merge_requests/${iid}`,
  updatedAt: '2026-12-01T00:00:00Z',
  diffStatsSummary: { additions: 4, deletions: 1, fileCount: 2 },
  headPipeline: { status: 'FAILED' },
  approved: false,
  approvedBy: { nodes: [] },
  reviewers: { nodes: [] },
  ...extra
})

/** Answers the row query for whatever project and iids it asks about; `reply` may change a row or fail a project. */
const rowsRoute = (reply: (path: string, iid: number) => Record<string, unknown> | null = () => ({})): [RegExp, Reply] => [
  GRAPHQL,
  (call) => {
    const { variables } = JSON.parse(call.input ?? '{}') as { variables: { fullPath: string; iids: string[] } }
    const nodes = variables.iids.flatMap((iid) => {
      const extra = reply(variables.fullPath, Number(iid))
      return extra ? [rowNode(Number(iid), variables.fullPath, extra)] : []
    })
    return JSON.stringify({ data: { project: { mergeRequests: { nodes } } } })
  }
]
const glabCalls = (w: { runner: { calls: Call[] } }) => w.runner.calls.filter((c) => c.file === '/fake/bin/glab')

test('batch.load: 8 MRs in 3 projects cost 3 GraphQL calls and no REST call; each row is posted, a repeat is cached', async () => {
  const w = worker([rowsRoute((_path, iid) => (iid === 3 ? { state: 'merged', headPipeline: null } : iid === 4 ? { draft: true } : iid === 5 ? { state: 'closed' } : iid === 6 ? { diffStatsSummary: { additions: 0, deletions: 0, fileCount: 0 } } : {}))], { locale: 'en-US' })
  const mounted = await w.mount()
  const mrs = [
    { host: H, path: 'acme/web', number: 1 },
    { host: H, path: 'acme/web', number: 2 },
    { host: H, path: 'acme/platform/web', number: 3 },
    { host: H, path: 'acme/web', number: 4 },
    { host: H, path: 'acme/tools', number: 5 },
    { host: H, path: 'acme/platform/web', number: 6 },
    { host: H, path: 'acme/tools', number: 7 },
    { host: H, path: 'acme/web', number: 8 }
  ]
  const out = await mounted.request('batch.load', { id: 'b1', mrs })
  const calls = glabCalls(w)
  assert.equal(calls.length, 3)
  assert.ok(calls.every((c) => c.args.join(' ') === 'api --hostname gitlab.example.com --method POST graphql --header Content-Type: application/json --input -'), 'only GraphQL, no REST')
  assert.deepEqual(calls.map((c) => (JSON.parse(c.input ?? '{}') as { variables: { fullPath: string; iids: string[] } }).variables).sort((a, b) => a.fullPath.localeCompare(b.fullPath)), [
    { fullPath: 'acme/platform/web', iids: ['3', '6'] },
    { fullPath: 'acme/tools', iids: ['5', '7'] },
    { fullPath: 'acme/web', iids: ['1', '2', '4', '8'] }
  ])
  // Rows keep the order of the group; state, draft, pipeline and line counts come with them.
  assert.deepEqual(out.items.map((i) => [i.repo.slice(H.length + 1), i.number, i.mr?.state, i.mr?.isDraft, i.mr?.checks.state, i.mr?.additions, i.mr?.deletions]), [
    ['acme/web', 1, 'OPEN', false, 'failure', 4, 1],
    ['acme/web', 2, 'OPEN', false, 'failure', 4, 1],
    ['acme/platform/web', 3, 'MERGED', false, 'none', 4, 1],
    ['acme/web', 4, 'OPEN', true, 'failure', 4, 1],
    ['acme/tools', 5, 'CLOSED', false, 'failure', 4, 1],
    ['acme/platform/web', 6, 'OPEN', false, 'failure', 0, 0],
    ['acme/tools', 7, 'OPEN', false, 'failure', 4, 1],
    ['acme/web', 8, 'OPEN', false, 'failure', 4, 1]
  ])
  const posted = mounted.posts.filter((p) => p.event === 'batch.item').map((p) => p.payload as { id: string; index: number })
  assert.deepEqual(posted.map((p) => p.id), Array(8).fill('b1'))
  assert.deepEqual(posted.map((p) => p.index).sort(), [0, 1, 2, 3, 4, 5, 6, 7])
  // A second load within a minute answers from the cache; refresh asks again, one call per project.
  await mounted.request('batch.load', { id: 'b1', mrs })
  assert.equal(glabCalls(w).length, 3)
  await mounted.request('batch.load', { id: 'b1', mrs, refresh: true })
  assert.equal(glabCalls(w).length, 6)
  // One MR reloaded alone (Retry) is one call.
  await mounted.request('batch.load', { id: 'b1', mrs: mrs.slice(0, 1), refresh: true })
  assert.equal(glabCalls(w).length, 7)
  await assert.rejects(mounted.request('batch.load', { id: '../x', mrs }), hasCode('invalid_params'))
  await mounted.deactivate()
})

test('batch.load: an MR GitLab leaves out and a rate-limited project are error rows; the limit is not retried', async () => {
  const w = worker(
    [
      [GRAPHQL, (call) => {
        const { variables } = JSON.parse(call.input ?? '{}') as { variables: { fullPath: string; iids: string[] } }
        if (variables.fullPath === 'acme/tools') return new Error('glab api failed: 429 Too Many Requests Retry later')
        return JSON.stringify({ data: { project: { mergeRequests: { nodes: [rowNode(7, 'acme/web')] } } } })
      }]
    ],
    { locale: 'en-US' }
  )
  const mounted = await w.mount()
  const mrs = [
    { host: H, path: 'acme/web', number: 7 },
    { host: H, path: 'acme/web', number: 8 },
    { host: H, path: 'acme/tools', number: 3 },
    { host: H, path: 'acme/tools', number: 4 }
  ]
  const out = await mounted.request('batch.load', { id: 'b4', mrs })
  assert.deepEqual(out.items.map((i) => [i.number, i.mr?.number ?? null, i.error ?? null]), [
    [7, 7, null],
    [8, null, 'Not found, or you have no access to it.'],
    [3, null, 'GitLab is rate-limiting requests; wait a minute and retry.'],
    [4, null, 'GitLab is rate-limiting requests; wait a minute and retry.']
  ])
  assert.equal(glabCalls(w).length, 2, 'one call per project and no second try')
  // Retry on a row is the user's click: it asks again, and only for that MR.
  await mounted.request('batch.load', { id: 'b4', mrs: mrs.slice(2, 3), refresh: true })
  assert.equal(glabCalls(w).length, 3)
  await mounted.deactivate()
})

test('batch.load: a timeout or a dead host is a readable error row (Retry), never a crash', async () => {
  const w = worker(
    [[GRAPHQL, (call) => {
      const { variables } = JSON.parse(call.input ?? '{}') as { variables: { fullPath: string } }
      return Object.assign(new Error(variables.fullPath === 'acme/web' ? 'glab api failed: Command failed' : 'glab api failed: dial tcp: lookup gitlab.example.com: no such host'), {
        code: variables.fullPath === 'acme/web' ? 'timeout' : 'action_failed'
      })
    }]],
    { locale: 'en-US' }
  )
  const mounted = await w.mount()
  const out = await mounted.request('batch.load', { id: 'b5', mrs: [{ host: H, path: 'acme/web', number: 1 }, { host: H, path: 'acme/tools', number: 2 }] })
  assert.match(out.items[0].error ?? '', /^GitLab did not answer in time\. Check that the host is reachable \(VPN or network\)/)
  assert.match(out.items[1].error ?? '', /^Could not reach GitLab\. Check that the host is reachable \(VPN or network\)/)
  assert.equal(glabCalls(w).length, 2)
  await mounted.deactivate()
})

test('batch.load: a host that cannot run the row query is read with one REST call per MR', async () => {
  const toolsMr = { ...RAW_MR, iid: 3, title: 'Web side', state: 'merged', web_url: `https://${H}/acme/tools/-/merge_requests/3` }
  const w = worker([
    [GRAPHQL, JSON.stringify({ errors: [{ message: "Field 'diffStatsSummary' doesn't exist on type 'MergeRequest'" }] })],
    [api(`${WEB}/merge_requests/7`), MR_JSON],
    [api(`${WEB}/merge_requests/8`), new Error('glab: 404 Not Found')],
    [api('projects/acme%2Ftools/merge_requests/3'), JSON.stringify(toolsMr)]
  ], { locale: 'en-US' })
  const mounted = await w.mount()
  const mrs = [
    { host: H, path: 'acme/web', number: 7 },
    { host: H, path: 'acme/web', number: 8 },
    { host: H, path: 'acme/tools', number: 3 }
  ]
  const out = await mounted.request('batch.load', { id: 'b6', mrs })
  assert.deepEqual(out.items.map((i) => [i.number, i.mr?.state ?? null, i.error ?? null]), [
    [7, 'OPEN', null],
    [8, null, 'GitLab did not find it, or you have no access to it (404).'],
    [3, 'MERGED', null]
  ])
  // Two projects asked GraphQL (and were refused), then each MR was read once, never more.
  const sent = glabCalls(w).map((c) => c.args.includes('graphql') ? 'graphql' : c.args.at(-1))
  assert.equal(sent.filter((s) => s === 'graphql').length, 2)
  assert.deepEqual(sent.filter((s) => s !== 'graphql').sort(), [`${WEB}/merge_requests/7`, `${WEB}/merge_requests/8`, 'projects/acme%2Ftools/merge_requests/3'].sort())
  assert.equal(out.items[0].mr?.checks.state, 'failure')
  await mounted.deactivate()
})

test('batch.state starts from the pointer file and batch.save keeps the hub\'s edits', async () => {
  const w = worker([])
  const mounted = await w.mount()
  const mrs = [
    { host: H, path: 'acme/web', number: 7 },
    { host: H, path: 'acme/tools', number: 3 }
  ]
  assert.deepEqual(await mounted.request('batch.state', { id: 'b2', mrs }), { mrs, title: null })
  // Malformed and repeated entries are dropped.
  const saved = await mounted.request('batch.save', {
    id: 'b2',
    mrs: [mrs[1], { host: H, path: 'acme/tools', number: 3 }, { host: '-x', path: 'y', number: 1 } as never],
    title: '  Release 4.2  '
  })
  assert.deepEqual(saved, { mrs: [mrs[1]], title: 'Release 4.2' })
  // The stored group wins over the pointer file from now on.
  assert.deepEqual(await mounted.request('batch.state', { id: 'b2', mrs }), { mrs: [mrs[1]], title: 'Release 4.2' })
  await mounted.deactivate()
})

test('batch.chatSend gives the agent every MR of the group and the full diff of a mentioned one', async () => {
  const toolsMr = { ...RAW_MR, iid: 3, title: 'Web side of the API', web_url: `https://${H}/acme/tools/-/merge_requests/3`, sha: 'fff0000aaa', diff_refs: { base_sha: 'ba5e1234ab', head_sha: 'fff0000aaa', start_sha: 'ba5e1234ab' } }
  const toolsDiff = DIFF_FILES.map((f) => ({ ...f, old_path: f.old_path.replace('src/b.ts', 'web/client.ts'), new_path: f.new_path.replace('src/b.ts', 'web/client.ts') }))
  const w = worker(
    [
      ...MR_ROUTES,
      [api('projects/acme%2Ftools/merge_requests/3'), JSON.stringify(toolsMr)],
      [api(pageOf('projects/acme%2Ftools/merge_requests/3/commits')), '[]'],
      [api(pageOf('projects/acme%2Ftools/merge_requests/3/discussions')), '[]'],
      [api(pageOf('projects/acme%2Ftools/merge_requests/3/diffs')), JSON.stringify(toolsDiff)],
      ...gitRoutes()
    ],
    {
      host: workspaceHost(),
      script: (_child, emit, close) => {
        for (const line of STREAM) emit(line)
        close(0)
      }
    }
  )
  const mounted = await w.mount()
  const mrs = [
    { host: H, path: 'acme/web', number: 7 },
    { host: H, path: 'acme/tools', number: 3 }
  ]
  const sent = await mounted.request('batch.chatSend', {
    id: 'b3',
    mrs,
    text: '¿Son consistentes?',
    attachments: [{ kind: 'file', path: 'gitlab.example.com/acme/tools!3' }, { kind: 'file', path: 'src/ignored.ts' }]
  })
  assert.equal(sent.key, 'chat:batch:b3')
  assert.equal(sent.message.context, 'gitlab.example.com/acme/tools!3')
  await until(() => mounted.posts.some((p) => p.event === 'chat.done'))
  const child = w.spawner.children[0]
  assert.equal(child.cwd, WS_PATH, 'runs in a local checkout of one of the repos')
  assert.ok(child.args.some((a) => a.includes('a group of 2 related GitLab merge requests')), 'the system prompt is the group one')
  assert.ok(child.input.includes('# Merge request group (2 MRs)'))
  assert.ok(child.input.includes('## gitlab.example.com/acme/web!7: Add feature'))
  assert.ok(child.input.includes('## gitlab.example.com/acme/tools!3: Web side of the API'))
  assert.ok(child.input.includes('## Full diff of gitlab.example.com/acme/tools!3 (the user mentioned it)'))
  assert.ok(!child.input.includes('## Full diff of gitlab.example.com/acme/web!7'))
  assert.ok(!child.input.includes('src/ignored.ts'))
  assert.ok(child.input.trim().endsWith('¿Son consistentes?'))

  const history = await mounted.request('batch.chatHistory', { id: 'b3' })
  assert.deepEqual(history.messages.map((m) => m.role), ['user', 'assistant'])
  assert.equal(history.contextHeadOid, 'gitlab.example.com/acme/web!7@abc1234def,gitlab.example.com/acme/tools!3@fff0000aaa')
  // An MR chat of the same MR is a different conversation.
  assert.deepEqual((await mounted.request('chat.history', { repo: REPO, number: 7 })).messages, [])
  await mounted.request('batch.chatClear', { id: 'b3' })
  assert.deepEqual((await mounted.request('batch.chatHistory', { id: 'b3' })).messages, [])
  await mounted.deactivate()
})

test('batch.chatSend runs in one checkout, lets Claude read the group\'s other checkouts and names them in the prompt', async () => {
  const w = worker([...MR_ROUTES, ...openMrRoutes('acme/other', 4), ...gitRoutes()], {
    host: workspaceHost(),
    script: (_child, emit, close) => {
      for (const line of STREAM) emit(line)
      close(0)
    }
  })
  const mounted = await w.mount()
  const mrs = [
    { host: H, path: 'acme/web', number: 7 },
    { host: H, path: 'acme/other', number: 4 }
  ]
  await mounted.request('batch.chatSend', { id: 'b5', mrs, text: 'Do the contracts match?' })
  await until(() => mounted.posts.some((p) => p.event === 'chat.done'))
  const child = w.spawner.children[0]
  assert.equal(child.cwd, WS_PATH)
  assert.deepEqual(child.args.slice(child.args.indexOf('--add-dir'), child.args.indexOf('--add-dir') + 3), ['--add-dir', OTHER_PATH, '--append-system-prompt'])
  assert.ok(child.args.some((a) => a.includes(`${H}/acme/other at ${OTHER_PATH}`)), 'the system prompt says where the other checkout is')
  assert.ok(!child.args.some((a) => a.includes(`${H}/acme/web at `)), 'the one it runs in is not listed twice')
  await mounted.deactivate()
})

/** The routes one MR of `path` needs to open in full: its detail, commits, discussions, jobs and diff. */
function openMrRoutes(path: string, iid: number): [RegExp, Reply][] {
  const project = `projects/${encodeURIComponent(path)}`
  const raw = { ...RAW_MR, iid, head_pipeline: { id: 5, status: 'failed' }, web_url: `https://${H}/${path}/-/merge_requests/${iid}` }
  return [
    [api(`${project}/merge_requests/${iid}`), JSON.stringify(raw)],
    [api(pageOf(`${project}/merge_requests/${iid}/commits`)), '[]'],
    [api(pageOf(`${project}/merge_requests/${iid}/discussions`)), '[]'],
    [api(pageOf(`${project}/merge_requests/${iid}/diffs`)), DIFF_JSON],
    [api(pageOf(`${project}/pipelines/5/jobs`)), '[]']
  ]
}

test('the group chat reads each MR once, a few at a time: 3 MRs in 2 projects cost 21 glab calls, and the next question costs none', async () => {
  const group = [
    { host: H, path: 'acme/web', number: 7 },
    { host: H, path: 'acme/web', number: 9 },
    { host: H, path: 'acme/tools', number: 3 }
  ]
  const w = worker(
    [
      ...group.flatMap((m) => openMrRoutes(m.path, m.number)),
      [api('projects/acme%2Fweb'), PROJECT_JSON],
      [api('projects/acme%2Ftools'), PROJECT_JSON],
      [GRAPHQL, GRAPHQL_JSON],
      ...gitRoutes()
    ],
    { host: workspaceHost(), script: (_child, emit, close) => { for (const line of STREAM) emit(line); close(0) } }
  )
  const mounted = await w.mount()
  await mounted.request('batch.chatSend', { id: 'c1', mrs: group, text: 'Summary?' })
  await until(() => mounted.posts.some((p) => p.event === 'chat.done'))
  const lines = glabCalls(w).map((c) => c.args.slice(3).join(' '))
  const count = (re: RegExp) => lines.filter((l) => re.test(l)).length
  // Per MR: detail, commits, discussions, reviewers (GraphQL), jobs, diff. Once per host: the viewer. Once per project: its settings.
  assert.deepEqual(
    [count(/merge_requests\/\d+$/), count(/\/commits\?/), count(/\/discussions\?/), count(/graphql/), count(/\/jobs\?/), count(/\/diffs\?/), count(/^user$/), count(/^projects\/acme%2F(web|tools)$/)],
    [3, 3, 3, 3, 3, 3, 1, 2]
  )
  assert.equal(lines.length, 21)
  const before = lines.length
  await mounted.request('batch.chatSend', { id: 'c1', mrs: group, text: 'And now?' })
  await until(() => mounted.posts.filter((p) => p.event === 'chat.done').length === 2)
  assert.equal(glabCalls(w).length, before, 'the second question reuses what was read (kept 5 minutes)')
  await mounted.deactivate()
})

test('the group chat never has more than 4 MRs in flight, and reads only the MRs of the group', async () => {
  const group = Array.from({ length: 10 }, (_, i) => ({ host: H, path: i % 2 ? 'acme/tools' : 'acme/web', number: i + 1 }))
  const w = worker(
    [
      ...group.flatMap((m) => openMrRoutes(m.path, m.number)),
      [api('projects/acme%2Fweb'), PROJECT_JSON],
      [api('projects/acme%2Ftools'), PROJECT_JSON],
      [GRAPHQL, (call) => JSON.stringify({ data: { project: { mergeRequests: { nodes: [] }, mergeRequest: { approved: false, approvedBy: { nodes: [] }, reviewers: { nodes: [] }, iid: (JSON.parse(call.input ?? '{}') as { variables: { iid: string } }).variables.iid } } } })],
      ...gitRoutes()
    ],
    { host: workspaceHost(), delayMs: 2, script: (_child, emit, close) => { for (const line of STREAM) emit(line); close(0) } }
  )
  const mounted = await w.mount()
  await mounted.request('batch.chatSend', { id: 'c2', mrs: group, text: 'Summary?' })
  await until(() => mounted.posts.some((p) => p.event === 'chat.done'))
  // Which MR each call was about; an MR is "in flight" while one of its calls is.
  const iidOf = (c: Call): number | null => {
    if (c.input) return Number((JSON.parse(c.input) as { variables: { iid: string } }).variables.iid)
    const m = /merge_requests\/(\d+)(\/|$)/.exec(c.args.at(-1) ?? '')
    return m ? Number(m[1]) : null
  }
  const calls = glabCalls(w).filter((c) => iidOf(c) !== null)
  const asked = new Set(calls.map((c) => iidOf(c)))
  assert.deepEqual([...asked].sort((a, b) => (a as number) - (b as number)), group.map((m) => m.number), "only the group's MRs")
  const inFlight = (at: number) => new Set(calls.filter((c) => (c.start as number) <= at && at < (c.end as number)).map(iidOf)).size
  const peak = Math.max(...calls.map((c) => inFlight(c.start as number)))
  assert.ok(peak <= 4, `${peak} MRs in flight`)
  assert.ok(peak >= 2, 'they do load side by side')
  await mounted.deactivate()
})

test('quick actions with a nested group: link suffixes, group!N, a group of two, and a branch name with a slash', () =>
  withDir(async (dir) => {
    const NESTED_ROUTES: [RegExp, Reply][] = [
      [/^git rev-parse --git-path info\/exclude$/, '.git/info/exclude\n'],
      [new RegExp(`^git -C ${escapeRe(dir)} remote get-url origin$`), `git@${H}:acme/platform/web.git\n`]
    ]
    const nested = { id: `repo-9::${dir}`, kind: 'worktree', name: 'nested', project: 'nested', projectId: 'p9', path: dir, branch: 'refs/heads/feat/ui-v2', hostId: 'local' }
    const host = () =>
      mockHost({
        results: {
          'workspace.readContext': { workspaceId: nested.id, branch: nested.branch, displayName: nested.name, terminals: [] },
          'workspace.list': { workspaces: [nested], truncated: false },
          'workspace.open': { opened: true },
          'editor.open': { opened: true },
          'statusBar.update': { ok: true }
        }
      })
    const pointer = (name: string) => readPointer(dir, name)

    // One copied link: the page of a nested project, with the files tab and a note anchor.
    const one = worker([[/^pbpaste ?$/, `https://${H}/acme/platform/web/-/merge_requests/12/diffs?commit_id=abc#note_123`], ...NESTED_ROUTES], { host: host(), locale: 'en-US' })
    const m1 = await one.mount()
    assert.equal(await m1.command('mr-review.openFromClipboard'), `${H}/acme/platform/web!12 opened in MR Review.`)
    assert.deepEqual(await pointer(`${H}__acme__platform__web__mr-12.mr-review.json`), { kind: 'orca-mr-review', version: 1, repo: `${H}/acme/platform/web`, number: 12 })
    await m1.deactivate()

    // A link and a bare group!N together open the Batch Hub, and "Open all tabs" opens one tab each.
    const many = worker([[/^pbpaste ?$/, `see https://${H}/acme/platform/web/-/merge_requests/12/commits and acme/platform/web!14`], ...NESTED_ROUTES], { host: host(), locale: 'en-US' })
    const m2 = await many.mount()
    assert.equal(await m2.command('mr-review.openFromClipboard'), 'Batch Hub opened with 2 MRs.')
    const mrs = [{ host: H, path: 'acme/platform/web', number: 12 }, { host: H, path: 'acme/platform/web', number: 14 }]
    const id = batchIdFor(mrs)
    assert.deepEqual(await pointer(`batch-${id}.mr-review.json`), { version: 1, kind: 'batch', id, mrs })
    const tabs = await m2.request('batch.open', { mrs: mrs.map((m) => ({ repo: `${m.host}/${m.path}`, number: m.number })), mode: 'tabs' })
    assert.deepEqual([tabs.opened, tabs.kind, tabs.count], [true, 'tabs', 2])
    assert.deepEqual((paramsOf(m2.host, 'editor.open') as { path: string }[]).slice(1).map((o) => o.path), [
      `.orca-mr-review/${H}__acme__platform__web__mr-12.mr-review.json`,
      `.orca-mr-review/${H}__acme__platform__web__mr-14.mr-review.json`
    ])
    await m2.deactivate()

    // The branch's MR: the nested project and the slash in the branch are encoded, the status bar reads "MR !12".
    const branchRoute = api('projects/acme%2Fplatform%2Fweb/merge_requests?source_branch=feat%2Fui-v2&state=opened&per_page=1')
    const raw = { ...RAW_MR, iid: 12, source_branch: 'feat/ui-v2', web_url: `https://${H}/acme/platform/web/-/merge_requests/12`, head_pipeline: { status: 'success' } }
    const branch = worker([[branchRoute, JSON.stringify([raw])], ...NESTED_ROUTES], { host: host(), statusBar: true, locale: 'en-US' })
    const m3 = await branch.mount()
    await until(() => paramsOf(m3.host, 'statusBar.update').length > 0)
    const shown = paramsOf(m3.host, 'statusBar.update').at(-1) as { text: string; tone: string; tooltip: string; visible: boolean }
    assert.deepEqual([shown.text, shown.tone, shown.visible], ['MR !12', 'success', true])
    assert.match(shown.tooltip, /^gitlab\.example\.com\/acme\/platform\/web!12: Add feature\nChecks passing \(1\/1\)\nClick to open it in MR Review$/)
    assert.equal(await m3.command('mr-review.openCurrentBranch'), `${H}/acme/platform/web!12 opened in MR Review.`)
    assert.equal(glabCalls(branch).length, 2, 'the status bar lookup and the forced one from the command')
    assert.equal(glabCalls(branch)[0].args.at(-1), 'projects/acme%2Fplatform%2Fweb/merge_requests?source_branch=feat%2Fui-v2&state=opened&per_page=1')
    await m3.deactivate()
  }))

test('Open current branch MR says a rate limit in plain words and asks GitLab once; the status bar item hides', () =>
  withDir(async (dir) => {
    const w = worker([[BRANCH_MR_ROUTE, new Error('glab api failed: 429 Too Many Requests Retry later')], ...quickRoutes(dir)], {
      host: quickHost({ demoDir: dir, focused: 'demo' }),
      statusBar: true,
      locale: 'en-US'
    })
    const mounted = await w.mount()
    const message = await mounted.command('mr-review.openCurrentBranch')
    assert.equal(message, "Couldn't look up the branch's MR. GitLab is rate-limiting requests; wait a minute and retry.")
    const note = paramsOf(mounted.host, 'notifications.show').at(-1) as { title: string; body: string }
    assert.deepEqual([note.title, note.body], ["Couldn't look up the branch's MR", 'GitLab is rate-limiting requests; wait a minute and retry.'])
    assert.deepEqual(paramsOf(mounted.host, 'editor.open'), [])
    await new Promise((r) => setTimeout(r, 60))
    // The command's own lookup and the status bar's first one: nothing loops.
    const asked = glabCalls(w).length
    assert.ok(asked <= 2, `${asked} calls`)
    // Terminals opening and focus moving fire workspace.changed again and again: a host that
    // refuses is not asked at every one of them.
    const context = { workspaceId: `repo-1::${dir}`, branch: 'refs/heads/feat', displayName: 'demo', terminals: [{ id: 't1' }] }
    await mounted.emit('workspace.changed', { context })
    await mounted.emit('workspace.changed', { context: { ...context, terminals: [] } })
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(glabCalls(w).length, asked)
    assert.deepEqual(paramsOf(mounted.host, 'statusBar.update').at(-1), { id: 'current-mr', visible: false })
    await mounted.deactivate()
  }))

test('a write drops the hub row of that MR, so the next load shows the new state', async () => {
  const w = worker([rowsRoute(), [post(`${WEB}/merge_requests/7/notes`), '{"id":90}']], { locale: 'en-US' })
  const mounted = await w.mount()
  const mrs = [{ host: H, path: 'acme/web', number: 7 }, { host: H, path: 'acme/web', number: 8 }]
  await mounted.request('batch.load', { id: 'b7', mrs })
  await mounted.request('batch.load', { id: 'b7', mrs })
  assert.equal(glabCalls(w).length, 1, 'the second load is answered from the cache')
  await mounted.request('mr.comment', { repo: REPO, number: 7, body: 'ok' })
  await mounted.request('batch.load', { id: 'b7', mrs })
  assert.equal(glabCalls(w).length, 3, 'one POST for the comment, one row call for the MR that changed')
  assert.deepEqual(JSON.parse(glabCalls(w)[2].input ?? '{}').variables.iids, ['7'])
  await mounted.deactivate()
})
