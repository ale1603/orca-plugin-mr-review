import { assert, test } from 'orca/testing'
import {
  searchTerm,
  batchChatKey,
  batchFileName,
  batchIdFor,
  batchKey,
  batchMrOf,
  batchMrRef,
  batchMrSlug,
  chatKey,
  cleanBatchMrs,
  extractMrRefs,
  findMrRef,
  MAX_BATCH_MRS,
  mrKey,
  parseAnyPointer,
  parseMrUrl,
  parsePointer,
  parseRepoSlug,
  pendingKey,
  pointerFileName,
  repoSlug,
  sameRepo,
  viewedKey
} from './keys.ts'

const HOST = 'gitlab.example.com'
const web = { host: HOST, path: 'acme/web' }
const nested = { host: HOST, path: 'acme/platform/web' }

test('reads repo slugs from names, remotes and URLs, nested groups included', () => {
  assert.deepEqual(parseRepoSlug(`${HOST}/acme/web`), web)
  assert.deepEqual(parseRepoSlug(`${HOST}/acme/platform/web`), nested)
  assert.deepEqual(parseRepoSlug(`https://${HOST}/acme/web.git`), web)
  assert.deepEqual(parseRepoSlug(`https://${HOST}/acme/platform/web.git`), nested)
  assert.deepEqual(parseRepoSlug(`git@${HOST}:acme/web.git`), web)
  assert.deepEqual(parseRepoSlug(`git@${HOST}:acme/platform/web.git`), nested)
  assert.deepEqual(parseRepoSlug(`ssh://git@${HOST}/acme/web`), web)
  assert.deepEqual(parseRepoSlug(`https://${HOST}/acme/web/-/merge_requests/3`), web)
  assert.deepEqual(parseRepoSlug(`https://${HOST}/acme/platform/web/-/merge_requests/3/diffs`), nested)
  assert.deepEqual(parseRepoSlug(`HTTPS://GitLab.Example.com/acme/web/`), web)
  // A port is kept for http(s); for ssh it is the SSH port, not part of the web host.
  assert.deepEqual(parseRepoSlug(`https://${HOST}:8443/acme/web.git`), { host: `${HOST}:8443`, path: 'acme/web' })
  assert.deepEqual(parseRepoSlug(`ssh://git@${HOST}:2222/acme/web.git`), web)
  assert.equal(repoSlug(nested), `${HOST}/acme/platform/web`)
})

test('a repo without a host is not guessed', () => {
  for (const bare of ['acme/web', 'acme/platform/web', 'web', '']) assert.equal(parseRepoSlug(bare), null, bare)
})

test('refuses values that could read as a flag or climb out of a path', () => {
  const bad = [
    `${HOST}`,
    `${HOST}/acme`,
    `-x.example.com/acme/web`,
    `${HOST}/--repo/x`,
    `${HOST}/acme/-x`,
    `${HOST}/acme/..`,
    `${HOST}/acme/../web`,
    `${HOST}/acme/./web`,
    `${HOST}/ac me/web`,
    `${HOST}/acme/we b`,
    `${HOST}/acme//web`,
    `${HOST}/acme/%2e%2e/web`,
    `${HOST}/acme/%2F/web`,
    `${HOST}/acme/we%2Fb`,
    `${HOST}/acme/we\nb`,
    `${HOST}/acme/we\u0000b`,
    `${HOST}/acme/$(whoami)`,
    `${HOST}/acme/we;b`,
    `gitlab..example.com/acme/web`,
    `gitlab.example.com:99x/acme/web`,
    `https://${HOST}/acme/%2e%2e/web`,
    `git@${HOST}:acme/-x.git`,
    `git@-x.example.com:acme/web.git`
  ]
  for (const value of bad) assert.equal(parseRepoSlug(value), null, JSON.stringify(value))
})

test('reads MR urls, with any suffix, and path!N short refs', () => {
  const at = (number: number, ref = web) => ({ ref, number })
  assert.deepEqual(parseMrUrl(`https://${HOST}/acme/web/-/merge_requests/42`), at(42))
  assert.deepEqual(parseMrUrl(`https://${HOST}/acme/web/-/merge_requests/42/diffs`), at(42))
  assert.deepEqual(parseMrUrl(`https://${HOST}/acme/web/-/merge_requests/42/commits`), at(42))
  assert.deepEqual(parseMrUrl(`https://${HOST}/acme/web/-/merge_requests/42#note_123`), at(42))
  assert.deepEqual(parseMrUrl(`https://${HOST}/acme/web/-/merge_requests/42?x=y`), at(42))
  assert.deepEqual(parseMrUrl(`https://${HOST}/acme/platform/web/-/merge_requests/7/diffs#abc`), at(7, nested))
  assert.deepEqual(parseMrUrl(`${HOST}/acme/web/-/merge_requests/42`), at(42))
  assert.deepEqual(parseMrUrl(`  https://${HOST}/acme/web/-/merge_requests/42  `), at(42))
  assert.deepEqual(parseMrUrl(`${HOST}/acme/web!7`), at(7))
  assert.deepEqual(parseMrUrl(`${HOST}/acme/platform/web!7`), at(7, nested))
  // A bare `path!N` needs the default host.
  assert.equal(parseMrUrl('acme/web!7'), null)
  assert.deepEqual(parseMrUrl('acme/web!7', HOST), at(7))
  assert.deepEqual(parseMrUrl('acme/platform/web!7', HOST), at(7, nested))
  assert.equal(parseMrUrl('acme/web'), null)
  assert.equal(parseMrUrl('acme/web!0', HOST), null)
  assert.equal(parseMrUrl('acme/web!x', HOST), null)
  assert.equal(parseMrUrl('acme/web!7', '-x'), null)
  assert.equal(parseMrUrl(`https://${HOST}/acme/web/-/issues/7`), null)
  assert.equal(parseMrUrl(`https://${HOST}/acme/web/-/merge_requests/`), null)
  assert.equal(parseMrUrl(`https://${HOST}/acme/-x/-/merge_requests/7`), null)
  assert.equal(parseMrUrl(`https://${HOST}/acme/%2e%2e/-/merge_requests/7`), null)
})

test('findMrRef reads an MR link out of copied text', () => {
  const at = (number: number, ref = web) => ({ ref, number })
  const url = (n: number) => `https://${HOST}/acme/web/-/merge_requests/${n}`
  const cases: [string, ReturnType<typeof at>][] = [
    [url(42), at(42)],
    [`${url(42)}/diffs`, at(42)],
    [`${url(42)}/diffs#diff-content-3f2a1b`, at(42)],
    [`${url(42)}#note_123456`, at(42)],
    [`${url(42)}/commits?w=1`, at(42)],
    [`http://${HOST}/acme/web/-/merge_requests/42`, at(42)],
    [`${HOST}/acme/web/-/merge_requests/42`, at(42)],
    [`  \n\t ${url(42)} \n`, at(42)],
    [`Can you look at ${url(42)}/diffs? Thanks!`, at(42)],
    [`<${url(42)}>`, at(42)],
    [`[the MR](${url(42)}).`, at(42)],
    [`https://${HOST}/acme/platform/web/-/merge_requests/9`, at(9, nested)],
    [`acme/web!7`, at(7)],
    [`  acme/web!7  `, at(7)],
    [`ship acme/platform/web!7, then the docs`, at(7, nested)],
    [`(see acme/web!7)`, at(7)],
    [`${HOST}/acme/web!7`, at(7)],
    // A full link wins over a short reference that comes first.
    [`after acme/other!1 merge ${url(42)}`, at(42)]
  ]
  for (const [text, want] of cases) assert.deepEqual(findMrRef(text, HOST), want, text)
  // Without a default host, only links that carry their host count.
  assert.equal(findMrRef('ship acme/web!7'), null)
  assert.deepEqual(findMrRef(`ship acme/web!7 and ${url(3)}`), at(3))
})

test('findMrRef answers null without an MR link', () => {
  for (const text of [
    '',
    '   ',
    'hello world',
    'acme/web',
    `https://${HOST}/acme/web`,
    `https://${HOST}/acme/web/-/issues/3`,
    `https://${HOST}/acme/web/-/merge_requests/`,
    `https://${HOST}/acme/web/-/merge_requests/0`,
    `https://${HOST}/acme/web/-/blob/main/a.ts#L7`,
    'acme/web!0',
    'user@acme/web!7',
    '--repo/x!3',
    'acme/$(whoami)!3',
    'acme/web!7x'
  ]) {
    assert.equal(findMrRef(text, HOST), null, text)
  }
})

const labels = (text: string) => extractMrRefs(text, HOST).map((r) => `${r.ref.path}!${r.number}`)

test('extractMrRefs finds every MR link and path!n, in order', () => {
  assert.deepEqual(
    labels(`https://${HOST}/acme/web/-/merge_requests/7 https://${HOST}/acme/platform/api/-/merge_requests/12/diffs#d1 and acme/tools!3`),
    ['acme/web!7', 'acme/platform/api!12', 'acme/tools!3']
  )
  // Short refs before links keep their place.
  assert.deepEqual(labels(`first acme/tools!3, then https://${HOST}/acme/web/-/merge_requests/7`), ['acme/tools!3', 'acme/web!7'])
  assert.deepEqual(labels(''), [])
  assert.deepEqual(labels(`nothing here, see https://${HOST}/acme/web/-/issues/3`), [])
  assert.deepEqual(extractMrRefs('acme/tools!3'), [])
  assert.deepEqual(extractMrRefs(`https://other.example.org/acme/web/-/merge_requests/7`)[0].ref, { host: 'other.example.org', path: 'acme/web' })
})

test('extractMrRefs reads a multiline chat message and drops exact repeats', () => {
  const chat = [
    'Can someone review these before the release? :pray:',
    `1. <https://${HOST}/acme/web/-/merge_requests/7|acme/web!7> — API`,
    `2. https://${HOST}/acme/platform/web/-/merge_requests/12`,
    `   (same as acme/platform/web!12, and https://${HOST}/acme/platform/web/-/merge_requests/12/commits)`,
    '3. acme/web!9',
    `4. <https://${HOST}/acme/web/-/merge_requests/7>`
  ].join('\n')
  assert.deepEqual(labels(chat), ['acme/web!7', 'acme/platform/web!12', 'acme/web!9'])
  // Different numbers or repos are not repeats; case is not a difference.
  assert.deepEqual(labels('acme/web!7 Acme/Web!7 acme/web!70 acme/web2!7'), ['acme/web!7', 'acme/web!70', 'acme/web2!7'])
})

test('extractMrRefs stops at the group limit', () => {
  const many = Array.from({ length: MAX_BATCH_MRS + 20 }, (_, i) => `acme/web!${i + 1}`).join(' ')
  assert.equal(extractMrRefs(many, HOST).length, MAX_BATCH_MRS)
})

test('pointer file names and storage keys', () => {
  assert.equal(pointerFileName(web, 12), `${HOST}__acme__web__mr-12.mr-review.json`)
  assert.equal(pointerFileName(nested, 12), `${HOST}__acme__platform__web__mr-12.mr-review.json`)
  assert.equal(pointerFileName({ host: `${HOST}:8443`, path: 'acme/web' }, 1), `${HOST}_8443__acme__web__mr-1.mr-review.json`)
  const slug = repoSlug(nested)
  assert.equal(mrKey(slug, 12), `${HOST}/acme/platform/web!12`)
  assert.equal(chatKey(slug, 12), `chat:${HOST}/acme/platform/web!12`)
  assert.equal(pendingKey(slug, 12), `pending:${HOST}/acme/platform/web!12`)
  assert.equal(viewedKey(slug, 12), `viewed:${HOST}/acme/platform/web!12`)
  assert.equal(sameRepo(web, { host: HOST.toUpperCase(), path: 'Acme/WEB' }), true)
  assert.equal(sameRepo(web, nested), false)
  assert.equal(sameRepo(web, null), false)
})

test('.mr-review.json pointer files: one MR, or a group', () => {
  const single = `{"kind":"orca-mr-review","version":1,"repo":"${HOST}/acme/platform/web","number":12,"title":"Fix"}`
  const want = { kind: 'orca-mr-review', version: 1, repo: `${HOST}/acme/platform/web`, number: 12, title: 'Fix' }
  assert.deepEqual(parsePointer(single), want)
  assert.deepEqual(parseAnyPointer(single), { type: 'mr', ...want })
  // Only the new shapes: no host, another kind or a bad repo is junk.
  assert.equal(parsePointer('{"kind":"orca-mr-review","version":1,"repo":"acme/web","number":12}'), null)
  assert.equal(parsePointer(`{"kind":"orca-pr-review","version":1,"repo":"${HOST}/acme/web","number":12}`), null)
  assert.equal(parsePointer('{"kind":"other","repo":"x","number":12}'), null)
  assert.equal(parsePointer(`{"kind":"orca-mr-review","repo":"${HOST}/ac me/web","number":12}`), null)
  assert.equal(parsePointer(`{"kind":"orca-mr-review","repo":"${HOST}/acme/web","number":0}`), null)
  assert.equal(parsePointer('not json'), null)

  const batch = JSON.stringify({
    version: 1,
    kind: 'batch',
    id: 'b123',
    title: ' Release ',
    mrs: [
      { host: HOST, path: 'acme/web', number: 7 },
      { host: HOST.toUpperCase(), path: 'acme/platform/api', number: 12 },
      { host: HOST, path: 'acme/web', number: 7 },
      { host: HOST, path: 'acme/web', number: 0 },
      { host: HOST, path: 'ac me/web', number: 1 },
      { host: HOST, path: 'acme', number: 1 },
      { path: 'acme/web', number: 1 },
      { owner: 'acme', repo: 'web', number: 1 }
    ]
  })
  assert.deepEqual(parseAnyPointer(batch), {
    type: 'batch',
    version: 1,
    kind: 'batch',
    id: 'b123',
    title: 'Release',
    mrs: [
      { host: HOST, path: 'acme/web', number: 7 },
      { host: HOST, path: 'acme/platform/api', number: 12 }
    ]
  })
  // A batch file is not a single MR, and junk is neither.
  assert.equal(parsePointer(batch), null)
  assert.equal(parseAnyPointer('{"kind":"batch","id":"../x","mrs":[]}'), null)
  assert.equal(parseAnyPointer('{"kind":"other"}'), null)
  assert.equal(parseAnyPointer('not json'), null)
})

test('batch MRs, ids, file names and storage keys', () => {
  const mrs = cleanBatchMrs([
    { host: HOST, path: 'acme/web', number: 7 },
    { host: HOST, path: 'acme/platform/api', number: 12 }
  ])
  assert.deepEqual(batchMrOf(nested, 3), { host: HOST, path: 'acme/platform/web', number: 3 })
  assert.deepEqual(batchMrRef(mrs[1]), { host: HOST, path: 'acme/platform/api' })
  assert.equal(batchMrSlug(mrs[1]), `${HOST}/acme/platform/api`)
  const id = batchIdFor(mrs)
  assert.match(id, /^b[0-9a-f]{16}$/)
  assert.equal(batchIdFor(cleanBatchMrs([{ host: HOST, path: 'Acme/Web', number: 7 }, { host: HOST, path: 'acme/platform/api', number: 12 }])), id)
  assert.notEqual(batchIdFor([...mrs].reverse()), id)
  assert.equal(batchFileName(id), `batch-${id}.mr-review.json`)
  assert.equal(batchKey(id), `batch:${id}`)
  assert.equal(batchChatKey(id), `chat:batch:${id}`)
  assert.equal(cleanBatchMrs('nope').length, 0)
})

test('a search for an MR number may start with ! (GitLab) or #', () => {
  assert.equal(searchTerm(' !12 '), '12')
  assert.equal(searchTerm('#12'), '12')
  assert.equal(searchTerm('Fix Login'), 'fix login')
  assert.equal(searchTerm('a!12'), 'a!12', 'only a leading marker goes')
})

test('a link with https:// may name a host of one word or with a port; without it the host needs a dot', () => {
  const ref = (host: string) => ({ ref: { host, path: 'acme/web' }, number: 5 })
  const link = (host: string, scheme = 'https://') => `${scheme}${host}/acme/web/-/merge_requests/5`
  assert.deepEqual(findMrRef(link('gitlab')), ref('gitlab'))
  assert.deepEqual(findMrRef(link('gitlab:8443')), ref('gitlab:8443'))
  assert.deepEqual(findMrRef(link('localhost:8080', 'http://')), ref('localhost:8080'))
  assert.deepEqual(findMrRef(link('Git.Example.com:8443')), ref('git.example.com:8443'))
  assert.deepEqual(findMrRef(`see ${link('gitlab')}/diffs#note_1 please`), ref('gitlab'))
  assert.deepEqual(extractMrRefs(`${link('gitlab')} and ${link('gitlab.example.com', '')}`).map((r) => r.ref.host), ['gitlab', 'gitlab.example.com'])
  // Plain text keeps the dotted-host rule.
  for (const text of [link('gitlab', ''), link('localhost:8080', ''), 'a ' + link('server', '')]) {
    assert.equal(findMrRef(text), null, text)
  }
  // Whatever the host, the project path and the host itself still have to be plain.
  for (const text of [
    'https://gitlab/acme/-x/-/merge_requests/5',
    'https://gitlab/acme/%2e%2e/-/merge_requests/5',
    'https://gitlab/-/merge_requests/5',
    'https://-x/acme/web/-/merge_requests/5',
    'https://gitlab:99999999/acme/web/-/merge_requests/5',
    'https://gitlab/acme/web/-/merge_requests/0',
    'https://gitlab/acme/web/-/issues/5'
  ]) {
    assert.equal(findMrRef(text), null, text)
  }
})
