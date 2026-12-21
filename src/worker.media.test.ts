// Pictures and Go to Definition through the worker's handlers, with `glab` and the network
// faked: the uploads route with the user's own token, before/after image diffs, and a code search
// whose hits are read again at the MR head.
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { assert, mountWorker, test } from 'orca/testing'
import { activateWith } from './worker.ts'
import type { MediaDeps, Transport } from './worker/media.ts'

type Reply = string | Error
const hasCode = (code: string) => (error: unknown) => (error as { code?: string }).code === code

const H = 'gitlab.example.com'
const REPO = `${H}/acme/web`
const SECRET = '0123456789abcdef0123456789abcdef'
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const BASE = 'ba5e1234ab'
const HEAD = 'abc1234def'
const WEB = 'projects/acme%2Fweb'

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
/** A `glab api` call to the test host, as the fake runner sees it. */
const api = (endpoint: string) => new RegExp(`^glab api --hostname ${escapeRe(H)} ${escapeRe(endpoint)}$`)

function harness(routes: [RegExp, Reply][], media?: MediaDeps) {
  const calls: string[] = []
  const run = async (file: string, args: readonly string[]) => {
    const line = `${path.basename(file)} ${args.join(' ')}`
    // The host check: the user is logged in to the test host (not counted in `calls`).
    if (line === 'glab auth status') return { stdout: `${H}\n  ✓ Logged in to ${H} as erin (GITLAB_TOKEN)\n`, stderr: '' }
    calls.push(line)
    for (const [re, reply] of routes) {
      if (!re.test(line)) continue
      if (reply instanceof Error) throw Object.assign(reply, { code: 'action_failed' })
      return { stdout: reply, stderr: '' }
    }
    throw Object.assign(new Error(`unexpected command: ${line}`), { code: 'action_failed' })
  }
  const module = {
    default: (orca: OrcaWorkerApi) => {
      activateWith(orca, {
        run,
        spawn: () => {
          throw new Error('no agent in these tests')
        },
        resolve: async (name) => `/fake/bin/${name}`,
        uploadsRoot: path.join(tmpdir(), `mrr-test-uploads-media-${process.pid}`),
        statusBar: false,
        locale: 'en',
        media
      })
    }
  }
  return { calls, mount: () => mountWorker(module) }
}

function respond(status: number, contentType: string, body: Uint8Array = new Uint8Array()) {
  return {
    status,
    headers: { 'content-type': contentType },
    body: (async function* () {
      yield body
    })(),
    cancel: () => undefined
  }
}

const TOKEN_CALL = /^glab config get token --host gitlab\.example\.com$/

test('media.fetchImage asks glab for the token, resolves a relative upload with the MR repo and answers a data URL', async () => {
  const hops: { url: string; auth: string | undefined; allowPrivate: boolean | undefined }[] = []
  const transport: Transport = async (url, headers, _signal, allowPrivate) => {
    hops.push({ url: url.href, auth: headers.Authorization, allowPrivate })
    return respond(200, 'application/octet-stream', PNG)
  }
  const w = harness([[TOKEN_CALL, 'glpat-secret\n']], { transport, lookup: async () => ['10.0.0.9'] })
  const mounted = await w.mount()
  const out = await mounted.request('media.fetchImage', { url: `/uploads/${SECRET}/shot.png`, repo: REPO })
  assert.equal(out.mime, 'image/png')
  assert.equal(out.dataUrl, `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`)
  assert.deepEqual(hops, [{ url: `https://${H}/api/v4/projects/acme%2Fweb/uploads/${SECRET}/shot.png`, auth: 'Bearer glpat-secret', allowPrivate: true }])
  assert.deepEqual(w.calls, ['glab config get token --host gitlab.example.com'])
  // Without the MR a relative link has no project; a repo that is not host/group/project is refused.
  await assert.rejects(mounted.request('media.fetchImage', { url: `/uploads/${SECRET}/shot.png` }), hasCode('invalid_params'))
  await assert.rejects(mounted.request('media.fetchImage', { url: `/uploads/${SECRET}/shot.png`, repo: '--help' }), hasCode('invalid_params'))
  assert.equal(hops.length, 1)
  assert.deepEqual(mounted.refusals, [])
  await mounted.deactivate()
})

test('media.fetchImage answers a browser link when glab has no login or GitLab says 403', async () => {
  const page = `https://${H}/acme/web/uploads/${SECRET}/shot.png`
  const hops: string[] = []
  const transport: Transport = async (url) => {
    hops.push(url.href)
    return respond(403, 'text/html')
  }
  const loggedOut = harness([[TOKEN_CALL, new Error('glab: no token for gitlab.example.com')]], { transport })
  const a = await loggedOut.mount()
  assert.deepEqual(await a.request('media.fetchImage', { url: page, repo: REPO }), { sizeBytes: null, openUrl: page })
  assert.equal(hops.length, 0, 'no login, no request')
  await a.deactivate()

  const lowerRole = harness([[TOKEN_CALL, 'glpat-secret']], { transport })
  const b = await lowerRole.mount()
  assert.deepEqual(await b.request('media.fetchImage', { url: `/uploads/${SECRET}/shot.png`, repo: REPO }), { sizeBytes: null, openUrl: page })
  assert.equal(hops.length, 1)
  await b.deactivate()
})

test('media.fetchImage never asks glab for a token for a host the user is not logged in to', async () => {
  const hops: string[] = []
  const transport: Transport = async (url) => {
    hops.push(url.href)
    return respond(200, 'application/octet-stream', PNG)
  }
  const w = harness([[/^glab config get token/, 'glpat-secret']], { transport, lookup: async () => ['10.0.0.9'] })
  const mounted = await w.mount()
  const page = `https://evil.example.net/acme/web/uploads/${SECRET}/shot.png`
  assert.deepEqual(await mounted.request('media.fetchImage', { url: page, repo: 'evil.example.net/acme/web' }), { sizeBytes: null, openUrl: page })
  assert.deepEqual(w.calls, [], 'no token read')
  assert.deepEqual(hops, [], 'no request')
  await mounted.deactivate()
})


const blob = (bytes: Uint8Array) => JSON.stringify({ size: bytes.length, encoding: 'base64', content: Buffer.from(bytes).toString('base64') })
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
const MR_FIXTURE: [RegExp, Reply][] = [
  [
    api(`${WEB}/merge_requests/7`),
    JSON.stringify({
      iid: 7,
      title: 'Logo',
      state: 'opened',
      author: { username: 'alice' },
      source_branch: 'feat',
      target_branch: 'main',
      sha: HEAD,
      diff_refs: { base_sha: BASE, head_sha: HEAD, start_sha: BASE },
      web_url: `https://${H}/acme/web/-/merge_requests/7`
    })
  ],
  [api(`${WEB}/merge_requests/7/commits?page=1&per_page=100`), '[]'],
  [api(`${WEB}/merge_requests/7/discussions?page=1&per_page=100`), '[]'],
  [api('user'), JSON.stringify({ username: 'erin' })]
]

test('mr.imageDiff reads before at the base and after at the head (or a commit and its parent) through the files API', async () => {
  const w = harness([
    ...MR_FIXTURE,
    [api(`${WEB}/repository/files/assets%2Flogo.png?ref=${HEAD}`), blob(PNG)],
    [api(`${WEB}/repository/files/assets%2Flogo.png?ref=${BASE}`), blob(JPEG)],
    [api(`${WEB}/repository/files/assets%2Fnew.png?ref=${BASE}`), new Error('glab: 404 Not Found')],
    [api(`${WEB}/repository/commits/c0ffee1234`), JSON.stringify({ parent_ids: ['9a9a9a9a9a'] })],
    [api(`${WEB}/repository/files/assets%2Flogo.png?ref=c0ffee1234`), blob(PNG)],
    [api(`${WEB}/repository/files/assets%2Flogo.png?ref=9a9a9a9a9a`), blob(JPEG)],
    [api(`${WEB}/repository/files/assets%2Fbig.png?ref=${HEAD}`), JSON.stringify({ size: 5_000_000, encoding: 'base64', content: '' })],
    [/^glab api .*graphql/, new Error('no graphql')]
  ])
  const mounted = await w.mount()
  const ask = (side: 'before' | 'after', file = 'assets/logo.png', commit?: string) =>
    mounted.request('mr.imageDiff', { repo: REPO, number: 7, path: file, side, ...(commit ? { commit } : {}) })
  const after = await ask('after')
  assert.equal(after.dataUrl, `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`)
  const before = await ask('before')
  assert.equal(before.dataUrl, `data:image/png;base64,${Buffer.from(JPEG).toString('base64')}`, 'the type comes from the file name')
  assert.equal((await ask('after', 'assets/logo.png', 'c0ffee1234')).sizeBytes, PNG.length)
  assert.equal((await ask('before', 'assets/logo.png', 'c0ffee1234')).sizeBytes, JPEG.length)
  assert.deepEqual(await ask('after', 'assets/big.png'), { tooLarge: true, sizeBytes: 5_000_000 })
  await assert.rejects(ask('before', 'assets/new.png'), hasCode('not_found'))
  await assert.rejects(ask('after', 'src/a.ts'), hasCode('invalid_params'))
  await assert.rejects(ask('after', 'assets/../logo.png'), hasCode('invalid_params'))
  await assert.rejects(mounted.request('mr.imageDiff', { repo: REPO, number: 7, path: 'assets/logo.png', side: 'middle' as 'after' }), hasCode('invalid_params'))
  assert.deepEqual(mounted.refusals, [])
  await mounted.deactivate()
})

test('code.definition reads every search hit again at the MR head and drops the ones that no longer declare the symbol', async () => {
  const diff = JSON.stringify([
    { old_path: 'src/a.ts', new_path: 'src/a.ts', a_mode: '100644', b_mode: '100644', new_file: false, renamed_file: false, deleted_file: false, diff: '@@ -1 +1,2 @@\n a\n+const x = helper()\n' }
  ])
  const raw = (file: string) => api(`${WEB}/repository/files/${encodeURIComponent(file)}/raw?ref=${HEAD}`)
  const w = harness([
    [api(`${WEB}/merge_requests/7/diffs?page=1&per_page=100`), diff],
    [api(`${WEB}/search?scope=blobs&search=helper&per_page=20`), JSON.stringify([{ path: 'src/stale.ts' }, { path: 'src/lib.ts' }, { path: 'src/a.ts' }])],
    [raw('src/a.ts'), 'a\nconst x = helper()\n'],
    [raw('src/stale.ts'), 'export const other = 1\n'],
    [raw('src/lib.ts'), 'export function helper() {}\n']
  ])
  const mounted = await w.mount()
  const out = await mounted.request('code.definition', {
    repo: REPO,
    number: 7,
    path: 'src/a.ts',
    symbol: 'helper',
    lineText: 'const x = helper()',
    headOid: HEAD
  })
  assert.equal(out.source, 'remote')
  assert.equal(out.sha, HEAD)
  assert.deepEqual(out.matches.map((m) => [m.path, m.kind, m.isLocal]), [['src/lib.ts', 'function', false]])
  assert.ok(w.calls.some((c) => c.endsWith(`repository/files/src%2Fstale.ts/raw?ref=${HEAD}`)), 'the stale hit was read at the head')
  assert.deepEqual(mounted.refusals, [])
  await mounted.deactivate()
})
