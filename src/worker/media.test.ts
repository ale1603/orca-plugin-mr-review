// Images through the worker: the SSRF guard, redirects that never carry the GitLab token to
// another host, the size cap and the cache.
import { assert, test } from 'orca/testing'
import { setLang } from '../shared/i18n.ts'
import {
  absoluteUpload,
  imageMime,
  isPrivateAddress,
  isPrivateHostname,
  Media,
  MediaError,
  mimeForPath,
  parseImageUrl,
  sniffImageMime,
  type ImageResponse,
  type Transport
} from './media.ts'

setLang('en')

type Hop = { url: string; headers: Record<string, string>; allowPrivate: boolean }

function reply(status: number, headers: Record<string, string>, body: Uint8Array[] = []): ImageResponse {
  let cancelled = false
  return {
    status,
    headers,
    body: (async function* () {
      for (const chunk of body) {
        if (cancelled) return
        yield chunk
      }
    })(),
    cancel: () => {
      cancelled = true
    }
  }
}

function fake(routes: Record<string, () => ImageResponse>): { transport: Transport; hops: Hop[] } {
  const hops: Hop[] = []
  const transport: Transport = async (url, headers, _signal, allowPrivate) => {
    hops.push({ url: url.href, headers: { ...headers }, allowPrivate: allowPrivate === true })
    const route = routes[url.href]
    if (!route) throw new Error(`unexpected fetch ${url.href}`)
    return route()
  }
  return { transport, hops }
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const publicLookup = async () => ['140.82.112.3']

function code(expected: string) {
  return (error: unknown) => error instanceof MediaError && error.code === expected
}

test('private, loopback and metadata addresses are refused', () => {
  for (const address of [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.10',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    'fc00::abcd',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '64:ff9b::a9fe:a9fe',
    '2002:c0a8:0101::1',
    'ff02::1'
  ]) {
    assert.ok(isPrivateAddress(address), `${address} should be private`)
  }
  for (const address of ['140.82.112.3', '185.199.108.133', '8.8.8.8', '172.32.0.1', '2606:50c0:8000::154', '::ffff:8.8.8.8']) {
    assert.ok(!isPrivateAddress(address), `${address} should be public`)
  }
  assert.ok(isPrivateAddress('not-an-ip'))
  assert.ok(isPrivateHostname('localhost'))
  assert.ok(isPrivateHostname('api.localhost'))
  assert.ok(isPrivateHostname('printer.local'))
  assert.ok(isPrivateHostname('metadata.google.internal'))
  assert.ok(isPrivateHostname('intranet'))
  assert.ok(!isPrivateHostname('gitlab.example.com'))
})

test('only http(s) URLs to public hosts are accepted', () => {
  assert.equal(parseImageUrl('https://gitlab.example.com/uploads/abc/1.png').hostname, 'gitlab.example.com')
  for (const bad of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    'ftp://example.com/a.png',
    'not a url',
    'https://user:pass@example.com/a.png',
    '',
    42
  ]) {
    assert.throws(() => parseImageUrl(bad), code('invalid_params'))
  }
  for (const blocked of [
    'http://127.0.0.1/a.png',
    'http://localhost:8080/a.png',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/a.png',
    'http://2130706433/a.png', // 127.0.0.1 written as a number
    'http://0x7f.1/a.png',
    'http://10.0.0.5/a.png'
  ]) {
    assert.throws(() => parseImageUrl(blocked), code('permission_denied'))
  }
})

test('a public name that resolves to a private address is refused before connecting', async () => {
  const { transport, hops } = fake({})
  const media = new Media({ transport, lookup: async () => ['93.184.216.34', '10.0.0.7'] })
  await assert.rejects(media.fetchImage('https://rebind.example.com/a.png'), code('permission_denied'))
  assert.equal(hops.length, 0)
})

const GITLAB = 'gitlab.example.com'
const REPO = `${GITLAB}/acme/web`

test('a plain URL on the MR host is fetched without the token, and a redirect to another host never gets one', async () => {
  const start = `https://${GITLAB}/acme/web/-/raw/main/a.png`
  const signed = 'https://objects.example.org/1/abc.png?X-Amz-Signature=x'
  const { transport, hops } = fake({
    [start]: () => reply(302, { location: signed }),
    [signed]: () => reply(200, { 'content-type': 'image/png', 'content-length': String(PNG.byteLength) }, [PNG])
  })
  let asked = 0
  const media = new Media({
    transport,
    lookup: publicLookup,
    token: async (host) => {
      assert.equal(host, GITLAB)
      asked++
      return 'glpat-secret\n'
    }
  })
  const out = await media.fetchImage(start, REPO)
  assert.equal(hops.length, 2)
  assert.equal(hops[0].headers.Authorization, undefined, 'an author can write ![](https://<host>/anything): no token for it')
  assert.equal(hops[1].headers.Authorization, undefined, 'the signed URL never sees the token')
  assert.equal(out.mime, 'image/png')
  assert.equal(out.sizeBytes, PNG.byteLength)
  assert.equal(out.dataUrl, `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`)
  assert.equal(asked, 0, 'the token was not even read')
})

test('no token for other hosts, plain http, any other path of the MR host, or a redirect', async () => {
  const other = 'https://images.example.com/a.png'
  const plain = `http://${GITLAB}/a.png`
  const bounce = `https://${GITLAB}/acme/web/raw/main/a.png`
  const away = 'https://cdn.example.org/x.png'
  const back = 'https://mirror.example.net/acme/web/raw/main/b.png'
  const ok = () => reply(200, { 'content-type': 'image/png' }, [PNG])
  const { transport, hops } = fake({
    [other]: ok,
    [plain]: ok,
    [bounce]: () => reply(301, { location: '/x.png' }),
    [`https://${GITLAB}/x.png`]: () => reply(307, { location: away }),
    [away]: () => reply(307, { location: back }),
    [back]: ok
  })
  const media = new Media({ transport, lookup: publicLookup, token: async () => 'glpat-secret' })
  await media.fetchImage(other, REPO)
  await media.fetchImage(plain, REPO)
  await media.fetchImage(bounce, REPO)
  assert.deepEqual(
    hops.map((h) => [h.url, h.headers.Authorization ?? null]),
    [
      [other, null],
      [plain, null],
      [bounce, null],
      [`https://${GITLAB}/x.png`, null],
      [away, null],
      [back, null]
    ]
  )
})

test('a redirect to a private address is refused', async () => {
  const start = 'https://images.example.com/a.png'
  const { transport, hops } = fake({ [start]: () => reply(302, { location: 'http://169.254.169.254/latest/meta-data/' }) })
  const media = new Media({ transport, lookup: publicLookup })
  await assert.rejects(media.fetchImage(start), code('permission_denied'))
  assert.equal(hops.length, 1)
})

test('only image answers are accepted, SVG included as an image', async () => {
  const html = 'https://images.example.com/page'
  const svg = 'https://images.example.com/logo.svg'
  const body = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')
  const { transport } = fake({
    [html]: () => reply(200, { 'content-type': 'text/html; charset=utf-8' }, [new TextEncoder().encode('<script>')]),
    [svg]: () => reply(200, { 'content-type': 'image/svg+xml; charset=utf-8' }, [body])
  })
  const media = new Media({ transport, lookup: publicLookup })
  await assert.rejects(media.fetchImage(html), code('action_failed'))
  const out = await media.fetchImage(svg)
  assert.equal(out.mime, 'image/svg+xml')
  assert.ok(out.dataUrl?.startsWith('data:image/svg+xml;base64,'))
  assert.equal(imageMime('IMAGE/PNG'), 'image/png')
  assert.equal(imageMime('image/png"><script>'), null)
  assert.equal(imageMime(undefined), null)
  assert.equal(mimeForPath('assets/logo.SVG'), 'image/svg+xml')
  assert.equal(mimeForPath('a.txt'), null)
})

test('images over the cap answer tooLarge, by header or while streaming', async () => {
  const declared = 'https://images.example.com/declared.png'
  const streamed = 'https://images.example.com/streamed.png'
  const chunk = new Uint8Array(600)
  const { transport } = fake({
    [declared]: () => reply(200, { 'content-type': 'image/png', 'content-length': '5000000' }, [chunk]),
    [streamed]: () => reply(200, { 'content-type': 'image/png' }, [chunk, chunk])
  })
  const media = new Media({ transport, lookup: publicLookup, maxBytes: 1000 })
  assert.deepEqual(await media.fetchImage(declared), { tooLarge: true, sizeBytes: 5_000_000 })
  assert.deepEqual(await media.fetchImage(streamed), { tooLarge: true, sizeBytes: null })
})

test('HTTP errors and too many redirects fail; nothing failed is cached', async () => {
  const missing = 'https://images.example.com/missing.png'
  const loop = 'https://images.example.com/loop.png'
  let calls = 0
  const { transport } = fake({
    [missing]: () => {
      calls++
      return reply(404, {})
    },
    [loop]: () => reply(302, { location: loop })
  })
  const media = new Media({ transport, lookup: publicLookup })
  await assert.rejects(media.fetchImage(missing), code('not_found'))
  await assert.rejects(media.fetchImage(missing), code('not_found'))
  assert.equal(calls, 2)
  await assert.rejects(media.fetchImage(loop), code('action_failed'))
})

test('answers are cached and shared by requests in flight', async () => {
  const url = 'https://images.example.com/a.png'
  let calls = 0
  const { transport } = fake({
    [url]: () => {
      calls++
      return reply(200, { 'content-type': 'image/png' }, [PNG])
    }
  })
  const media = new Media({ transport, lookup: publicLookup })
  const [a, b] = await Promise.all([media.fetchImage(url), media.fetchImage(url)])
  const c = await media.fetchImage(url)
  assert.equal(calls, 1)
  assert.equal(a.dataUrl, b.dataUrl)
  assert.equal(c.dataUrl, a.dataUrl)
  assert.equal(media.size, 1)
})

test('the cache drops the least recently used entries', async () => {
  const routes: Record<string, () => ImageResponse> = {}
  for (let i = 0; i < 70; i++) routes[`https://images.example.com/${i}.png`] = () => reply(200, { 'content-type': 'image/png' }, [PNG])
  const { transport, hops } = fake(routes)
  const media = new Media({ transport, lookup: publicLookup })
  await media.fetchImage('https://images.example.com/0.png')
  for (let i = 1; i < 70; i++) {
    await media.fetchImage(`https://images.example.com/${i}.png`)
    await media.fetchImage('https://images.example.com/0.png') // keeps 0 fresh
  }
  assert.equal(media.size, 60)
  assert.ok(media.cached('https://images.example.com/0.png'))
  assert.equal(media.cached('https://images.example.com/1.png'), null)
  assert.equal(hops.length, 70)
})

test('a token that fails to load means no header, and a request without an MR gets none', async () => {
  const url = `https://${GITLAB}/acme/web/raw/main/a.png`
  const { transport, hops } = fake({ [url]: () => reply(200, { 'content-type': 'image/png' }, [PNG]) })
  const failing = new Media({
    transport,
    lookup: publicLookup,
    token: async () => {
      throw new Error('glab: not logged in')
    }
  })
  await failing.fetchImage(url, REPO)
  assert.equal(hops[0].headers.Authorization, undefined)
  const plain = new Media({ transport, lookup: publicLookup, token: async () => 'glpat-secret' })
  await plain.fetchImage(url)
  assert.equal(hops[1].headers.Authorization, undefined, 'without the MR no host is known, so nothing is sent')
})

// ------------------------------------------------------------------------------- GitLab uploads

const SECRET = '0123456789abcdef0123456789abcdef'
const PAGE = `https://${GITLAB}/acme/web/uploads/${SECRET}/shot.png`
const ROUTE = `https://${GITLAB}/api/v4/projects/acme%2Fweb/uploads/${SECRET}/shot.png`
const octet = (body: Uint8Array) => () => reply(200, { 'content-type': 'application/octet-stream' }, [body])
const ascii = (text: string) => new TextEncoder().encode(text)
const never = async (): Promise<string[]> => {
  throw new Error('the lookup must not be asked')
}

test('a project-relative upload link is fetched through the API route with the token; the type comes from the bytes', async () => {
  const { transport, hops } = fake({ [ROUTE]: octet(PNG) })
  // The host is on a private address (a self-managed GitLab often is): the route still connects.
  const media = new Media({ transport, lookup: never, token: async () => 'glpat-secret' })
  const out = await media.fetchImage(`/uploads/${SECRET}/shot.png`, REPO)
  assert.deepEqual(
    hops.map((h) => [h.url, h.headers.Authorization, h.allowPrivate]),
    [[ROUTE, 'Bearer glpat-secret', true]]
  )
  assert.equal(out.mime, 'image/png')
  assert.equal(out.dataUrl, `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`)
  assert.equal(media.cached(PAGE)?.dataUrl, out.dataUrl, 'cached under the page URL')
})

test('an absolute same-host upload link goes through the API route too, nested groups and /-/ included', async () => {
  const nested = `https://${GITLAB}/acme/platform/web/-/uploads/${SECRET}/a_b.png`
  const route = `https://${GITLAB}/api/v4/projects/acme%2Fplatform%2Fweb/uploads/${SECRET}/a_b.png`
  const { transport, hops } = fake({ [route]: octet(PNG) })
  const media = new Media({ transport, lookup: never, token: async () => 'glpat-secret' })
  const out = await media.fetchImage(nested, REPO)
  assert.deepEqual(hops.map((h) => h.url), [route])
  assert.equal(out.mime, 'image/png')
  const ref = { host: GITLAB, path: 'acme/platform/web' }
  assert.equal(absoluteUpload(`/uploads/${SECRET}/shot.png`, ref), `https://${GITLAB}/acme/platform/web/uploads/${SECRET}/shot.png`)
  assert.equal(absoluteUpload('//evil.example.com/uploads/x/y.png', ref), '//evil.example.com/uploads/x/y.png')
})

test('image types are read from the first bytes; an SVG must open with <svg', async () => {
  const pad = (...head: number[]) => new Uint8Array([...head, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
  const join = (...parts: Uint8Array[]) => new Uint8Array(parts.flatMap((p) => [...p]))
  assert.equal(sniffImageMime(PNG), 'image/png')
  assert.equal(sniffImageMime(pad(0xff, 0xd8, 0xff, 0xe0)), 'image/jpeg')
  assert.equal(sniffImageMime(ascii('GIF89a......')), 'image/gif')
  assert.equal(sniffImageMime(join(ascii('RIFF'), new Uint8Array(4), ascii('WEBPVP8 '))), 'image/webp')
  assert.equal(sniffImageMime(join(new Uint8Array([0, 0, 0, 28]), ascii('ftypavif'))), 'image/avif')
  assert.equal(sniffImageMime(pad(0, 0, 1, 0, 1, 0)), 'image/x-icon')
  assert.equal(sniffImageMime(ascii('<svg xmlns="http://www.w3.org/2000/svg"/>')), 'image/svg+xml')
  assert.equal(sniffImageMime(ascii('\uFEFF  <?xml version="1.0"?>\n<svg viewBox="0 0 1 1"/>')), 'image/svg+xml')
  for (const text of ['<!DOCTYPE html><html><svg/></html>', '<html><svg/>', '<?xml version="1.0"?><note/>', 'plain text', '']) {
    assert.equal(sniffImageMime(ascii(text)), null, text)
  }

  // Through the route: an SVG comes back as a data URL picture, never as markup; a sign-in page fails.
  const svg = new Media({
    transport: fake({ [ROUTE]: octet(ascii('<svg xmlns="http://www.w3.org/2000/svg"/>')) }).transport,
    token: async () => 'glpat-secret'
  })
  const out = await svg.fetchImage(PAGE, REPO)
  assert.equal(out.mime, 'image/svg+xml')
  assert.ok(out.dataUrl?.startsWith('data:image/svg+xml;base64,'))
  assert.equal(out.openUrl, undefined)
  const html = new Media({
    transport: fake({ [ROUTE]: () => reply(200, { 'content-type': 'text/html' }, [ascii('<html><body>Sign in</body></html>')]) }).transport,
    token: async () => 'glpat-secret'
  })
  await assert.rejects(html.fetchImage(PAGE, REPO), code('action_failed'))
})

test('401, 403 and 404 from the uploads route answer a browser link, kept out of the cache; no login means no request', async () => {
  const statuses = [403, 401, 404]
  const { transport, hops } = fake({
    [ROUTE]: () => (statuses.length ? reply(statuses.shift() as number, {}) : reply(200, { 'content-type': 'application/octet-stream' }, [PNG]))
  })
  const media = new Media({ transport, token: async () => 'glpat-secret' })
  for (let i = 0; i < 3; i++) assert.deepEqual(await media.fetchImage(PAGE, REPO), { sizeBytes: null, openUrl: PAGE })
  assert.equal(hops.length, 3, 'a refusal is asked again, not remembered')
  assert.equal((await media.fetchImage(PAGE, REPO)).mime, 'image/png')

  const quiet = fake({})
  const loggedOut = new Media({ transport: quiet.transport, token: async () => null })
  assert.deepEqual(await loggedOut.fetchImage(`/uploads/${SECRET}/shot.png`, REPO), { sizeBytes: null, openUrl: PAGE })
  assert.equal(quiet.hops.length, 0)

  const broken = fake({ [ROUTE]: () => reply(500, {}) })
  await assert.rejects(new Media({ transport: broken.transport, token: async () => 'glpat-secret' }).fetchImage(PAGE, REPO), code('action_failed'))
})

test('the token never goes to another host: not on a redirect, not to a look-alike upload link, not over http', async () => {
  const signed = 'https://objects.example.org/1/abc.png?sig=1'
  const alike = `https://other.example.com/acme/web/uploads/${SECRET}/a.png`
  const plain = `http://${GITLAB}/acme/web/uploads/${SECRET}/a.png`
  const asked: string[] = []
  const { transport, hops } = fake({
    [ROUTE]: () => reply(302, { location: signed }),
    [signed]: () => reply(200, { 'content-type': 'image/png' }, [PNG]),
    [alike]: () => reply(200, { 'content-type': 'image/png' }, [PNG]),
    [plain]: () => reply(200, { 'content-type': 'image/png' }, [PNG])
  })
  const media = new Media({
    transport,
    lookup: async (host) => (asked.push(host), ['140.82.112.3']),
    token: async () => 'glpat-secret'
  })
  await media.fetchImage(PAGE, REPO)
  await media.fetchImage(alike, REPO)
  await media.fetchImage(plain, REPO)
  assert.deepEqual(
    hops.map((h) => [h.url, h.headers.Authorization ?? null, h.allowPrivate]),
    [
      [ROUTE, 'Bearer glpat-secret', true],
      [signed, null, false],
      [alike, null, false],
      [plain, null, false]
    ]
  )
  assert.deepEqual(asked, ['objects.example.org', 'other.example.com', GITLAB], 'only the route skips the address check')
})

test('the token is sent only with the API route request: not for another path of the host, not after a same-host redirect', async () => {
  const sameHost = `https://${GITLAB}/api/v4/user`
  const mine = `https://${GITLAB}/acme/web/-/raw/main/a.png`
  const { transport, hops } = fake({
    [ROUTE]: () => reply(302, { location: sameHost }),
    [sameHost]: () => reply(200, { 'content-type': 'image/png' }, [PNG]),
    [mine]: octet(PNG)
  })
  let asked = 0
  const media = new Media({ transport, lookup: publicLookup, token: async () => (asked++, 'glpat-secret') })
  await media.fetchImage(PAGE, REPO)
  assert.deepEqual(
    hops.map((h) => [h.url, h.headers.Authorization ?? null]),
    [
      [ROUTE, 'Bearer glpat-secret'],
      [sameHost, null]
    ],
    'the redirect target on the same host gets nothing'
  )
  await assert.rejects(media.fetchImage(mine, REPO), code('action_failed'))
  assert.equal(hops[2].headers.Authorization, undefined)
  assert.equal(asked, 1)
})

test('upload links need a 32-hex secret and a file name without %: anything else is a plain URL (no token) or refused', async () => {
  const short = `https://${GITLAB}/acme/web/uploads/0123456789abcdef/a.png`
  const upper = `https://${GITLAB}/acme/web/uploads/${SECRET.toUpperCase()}/a.png`
  const encoded = `https://${GITLAB}/acme/web/uploads/${SECRET}/..%2f..%2f..%2fuser`
  const plain = () => reply(200, { 'content-type': 'image/png' }, [PNG])
  const { transport, hops } = fake({ [short]: plain, [upper]: plain, [encoded]: plain })
  let asked = 0
  const media = new Media({ transport, lookup: publicLookup, token: async () => (asked++, 'glpat-secret') })
  for (const url of [short, upper, encoded]) await media.fetchImage(url, REPO)
  assert.deepEqual(hops.map((h) => [h.url, h.headers.Authorization ?? null]), [[short, null], [upper, null], [encoded, null]])
  assert.equal(asked, 0)
  for (const bad of [`/uploads/${SECRET}/a%2fb.png`, `/uploads/${SECRET}/%2e%2e`, `/uploads/${SECRET.slice(2)}/a.png`, `/uploads/${SECRET}0/a.png`]) {
    await assert.rejects(media.fetchImage(bad, REPO), code('invalid_params'))
  }
})


test('only the uploads route on the MR host may sit on a private address', async () => {
  const privateLookup = async () => ['10.0.0.9']
  const raw = `https://${GITLAB}/acme/web/-/raw/main/a.png`
  const { transport, hops } = fake({
    [ROUTE]: () => reply(302, { location: 'http://169.254.169.254/latest/meta-data/' }),
    [raw]: octet(PNG)
  })
  const media = new Media({ transport, lookup: privateLookup, token: async () => 'glpat-secret' })
  // The same host's other URLs and every third party keep the refusal.
  await assert.rejects(media.fetchImage(raw, REPO), code('permission_denied'))
  await assert.rejects(media.fetchImage('https://images.example.com/a.png', REPO), code('permission_denied'))
  await assert.rejects(media.fetchImage('http://10.0.0.5/a.png', REPO), code('permission_denied'))
  assert.equal(hops.length, 0)
  // A redirect from the route to a private address is refused after the first hop.
  await assert.rejects(media.fetchImage(PAGE, REPO), code('permission_denied'))
  assert.equal(hops.length, 1)
  // A host the user has no login for never gets the exemption: no token, no request.
  const quiet = fake({})
  const stranger = new Media({ transport: quiet.transport, lookup: privateLookup, token: async () => null })
  const page = `https://10.0.0.7/acme/web/uploads/${SECRET}/a.png`
  assert.deepEqual(await stranger.fetchImage(page, '10.0.0.7/acme/web'), { sizeBytes: null, openUrl: page })
  assert.equal(quiet.hops.length, 0)
})

test('an upload over the cap answers tooLarge with the browser link, by header or while streaming', async () => {
  const big = `https://${GITLAB}/acme/web/uploads/${SECRET}/big.png`
  const long = `https://${GITLAB}/acme/web/uploads/${SECRET}/long.png`
  const route = (name: string) => `https://${GITLAB}/api/v4/projects/acme%2Fweb/uploads/${SECRET}/${name}`
  const chunk = new Uint8Array(600)
  const { transport } = fake({
    [route('big.png')]: () => reply(200, { 'content-type': 'application/octet-stream', 'content-length': '5000000' }, [chunk]),
    [route('long.png')]: () => reply(200, { 'content-type': 'application/octet-stream' }, [chunk, chunk])
  })
  const media = new Media({ transport, token: async () => 'glpat-secret', maxBytes: 1000 })
  assert.deepEqual(await media.fetchImage(big, REPO), { tooLarge: true, sizeBytes: 5_000_000, openUrl: big })
  assert.deepEqual(await media.fetchImage(long, REPO), { tooLarge: true, sizeBytes: null, openUrl: long })
})

test('relative links are never fetched as they are: they need the MR, and only the exact upload shape counts', async () => {
  const { transport, hops } = fake({})
  const media = new Media({ transport, lookup: publicLookup, token: async () => 'glpat-secret' })
  await assert.rejects(media.fetchImage(`/uploads/${SECRET}/shot.png`), code('invalid_params'))
  for (const bad of [
    `//evil.example.com/uploads/${SECRET}/a.png`,
    `/\\evil.example.com/uploads/${SECRET}/a.png`,
    `/uploads/${SECRET}/../../x.png`,
    `/uploads/${SECRET}/a.png?x=1`,
    '/uploads/short/a.png',
    '/acme/web/uploads/x/a.png',
    '../a.png'
  ]) {
    await assert.rejects(media.fetchImage(bad, REPO), code('invalid_params'))
  }
  await assert.rejects(media.fetchImage(PAGE, '--help'), code('invalid_params'))
  await assert.rejects(media.fetchImage(PAGE, 'acme'), code('invalid_params'))
  assert.equal(hops.length, 0)
})

test('the token is asked once per host for a while; a miss is asked again sooner', async () => {
  let clock = 0
  let asked = 0
  const { transport } = fake({ [ROUTE]: octet(PNG) })
  const media = new Media({ transport, now: () => clock, token: async () => (++asked === 1 ? null : 'glpat-secret') })
  assert.equal((await media.fetchImage(PAGE, REPO)).openUrl, PAGE)
  assert.equal((await media.fetchImage(PAGE, REPO)).openUrl, PAGE)
  assert.equal(asked, 1)
  clock = 61_000
  assert.equal((await media.fetchImage(PAGE, REPO)).mime, 'image/png')
  assert.equal(asked, 2)
  clock = 61_000 + 9 * 60_000
  await media.fetchImage(`https://${GITLAB}/acme/web/uploads/${SECRET}/other.png`, REPO).catch(() => undefined)
  assert.equal(asked, 2, 'a token that worked is kept ten minutes')
})
