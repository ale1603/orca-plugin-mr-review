// Images for frames, which have no network: the worker fetches a picture from an MR body or
// comment and answers it as a `data:` URL the frame puts in an `<img src>`.
//
// Safety rules:
// - Only http(s) URLs. A URL that names (or resolves to) a private, loopback, link-local or
//   reserved address is refused before connecting, and again at connect time (the socket's own
//   DNS lookup is checked), so DNS rebinding cannot reach the local network.
// - GitLab uploads (`/uploads/<secret>/<file>`) are not served to a token on their page URL (it
//   redirects to sign-in), so a link to one on the MR's own host is fetched through the API route
//   `/api/v4/projects/<path>/uploads/<secret>/<file>`. That route is the only place the private-
//   address refusal is lifted (a self-managed GitLab often lives on one), and only for a host the
//   user is logged in to (`glab config get token`); every other URL keeps the refusal.
// - The user's token goes only with the request to the uploads API route the worker built itself,
//   to the MR's own host over https. Any other URL, on that host too (an MR author can write
//   `![](https://<host>/anything)`), is fetched without it, and so is every redirect hop.
// - Third-party URLs must say `image/*`; the uploads route answers `application/octet-stream`, so
//   its type is read from the bytes. SVG stays an image (`<img src="data:image/svg+xml...">`
//   never runs scripts) and is never put into the DOM as markup.
// - At most MAX_IMAGE_BYTES of image (bridge answers are capped at 1 MiB); bigger ones answer
//   `{ tooLarge: true }` so the frame can offer to open them in the browser.
import { lookup as dnsLookup } from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import type { ImagePayload } from '../protocol.ts'
import { t } from '../shared/i18n.ts'
import { parseRepoSlug, type RepoRef } from '../shared/keys.ts'

/** Largest image answered inline, in raw bytes (base64 adds a third: ~933 KB of JSON). */
export const MAX_IMAGE_BYTES = 700_000
const MAX_REDIRECTS = 5
const FETCH_TIMEOUT_MS = 20_000
const CACHE_ENTRIES = 60
const CACHE_BYTES = 24 * 1024 * 1024
const TOKEN_TTL_MS = 10 * 60_000
const TOKEN_MISS_TTL_MS = 60_000

/** A refused or failed image; `code` is a host error code. */
export class MediaError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'MediaError'
    this.code = code
  }
}

// ------------------------------------------------------------------------------- address checks

function v4Parts(address: string): number[] | null {
  const parts = address.split('.')
  if (parts.length !== 4) return null
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN))
  return nums.every((n) => n >= 0 && n <= 255) ? nums : null
}

function privateV4(address: string): boolean {
  const p = v4Parts(address)
  if (!p) return true
  const [a, b, c] = p
  return (
    a === 0 || // "this" network
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, cloud metadata (169.254.169.254)
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224 // multicast, reserved, broadcast
  )
}

/** The 8 groups of an IPv6 address (with an embedded IPv4 tail expanded), or null. */
function v6Groups(address: string): number[] | null {
  let text = address.toLowerCase()
  const zone = text.indexOf('%')
  if (zone >= 0) text = text.slice(0, zone)
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (tail) {
    const p = v4Parts(tail[1])
    if (!p) return null
    text = `${text.slice(0, tail.index)}${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - head.length - rest.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest]
  const nums = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN))
  return nums.length === 8 && nums.every((n) => Number.isFinite(n)) ? nums : null
}

function embeddedV4(g: number[], at: number): string {
  return [g[at] >> 8, g[at] & 255, g[at + 1] >> 8, g[at + 1] & 255].join('.')
}

function privateV6(address: string): boolean {
  const g = v6Groups(address)
  if (!g) return true
  const zeroHead = g.slice(0, 5).every((n) => n === 0)
  if (zeroHead && g[5] === 0xffff) return privateV4(embeddedV4(g, 6)) // ::ffff:a.b.c.d
  if (zeroHead && g[5] === 0 && (g[6] !== 0 || g[7] > 1)) return true // ::a.b.c.d (deprecated)
  if (g.every((n, i) => n === 0 || (i === 7 && n === 1))) return true // :: and ::1
  if (g[0] === 0x64 && g[1] === 0xff9b) return privateV4(embeddedV4(g, 6)) // NAT64
  if (g[0] === 0x2002) return privateV4(embeddedV4(g, 1)) // 6to4
  if ((g[0] & 0xfe00) === 0xfc00) return true // unique local fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true // link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true // site-local (deprecated)
  if ((g[0] & 0xff00) === 0xff00) return true // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true // documentation
  if (g[0] === 0x2001 && g[1] === 0) return true // Teredo
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true // discard
  return false
}

/** True for any address a fetch must not reach: private, loopback, link-local, reserved. */
export function isPrivateAddress(address: string): boolean {
  const kind = isIP(address)
  if (kind === 4) return privateV4(address)
  if (kind === 6) return privateV6(address)
  return true
}

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.intranet', '.lan', '.home', '.home.arpa', '.corp', '.localdomain']

/** Host names that only mean something inside a machine or a private network. */
export function isPrivateHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  if (!host || host === 'localhost' || !host.includes('.')) return true
  return BLOCKED_SUFFIXES.some((s) => host.endsWith(s))
}

function bareHost(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '')
}

/** An absolute http(s) URL without credentials, or why not. Says nothing about the host. */
function parseUrl(raw: unknown): URL {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 4000) throw new MediaError('invalid_params', t('w.imageBadUrl'))
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new MediaError('invalid_params', t('w.imageBadUrl'))
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new MediaError('invalid_params', t('w.imageBadUrl'))
  if (url.username || url.password) throw new MediaError('invalid_params', t('w.imageBadUrl'))
  return url
}

/** A URL a frame may ask for, or why not (without touching the network). */
export function parseImageUrl(raw: unknown): URL {
  const url = parseUrl(raw)
  checkHost(url)
  return url
}

// ------------------------------------------------------------------------------- GitLab uploads

// GitLab's upload secret is 32 hex characters and it sanitizes file names, so a `%` in a name is
// never GitLab's: it could only be an encoded `/` or `..` aimed at another API path.
const UPLOAD_SECRET = '[0-9a-f]{32}'
/** A project-relative link as MR text writes it. Anything else starting with `/` is not one (a
 *  `//host/...` link would otherwise point at another host). */
const RELATIVE_UPLOAD_RE = new RegExp(`^/uploads/${UPLOAD_SECRET}/[^/?#%\\\\\\s]+$`)
/** The page URL of an upload: `/<group>/<project>/uploads/<secret>/<file>` (`/-/uploads` too). */
const UPLOAD_PATH_RE = new RegExp(`^/(.+?)/(?:-/)?uploads/(${UPLOAD_SECRET})/([^/%]+)$`)

/** A project-relative `/uploads/...` link made absolute with the MR's project; other text as is. */
export function absoluteUpload(raw: string, ref: RepoRef): string {
  return RELATIVE_UPLOAD_RE.test(raw) ? `https://${ref.host}/${ref.path}${raw}` : raw
}

interface UploadRoute {
  /** The only host that gets the token and the private-address exemption. */
  host: string
  api: URL
}

/** The API route behind an upload link on the MR's own host (https), or null for any other URL. */
function uploadRoute(url: URL, own: RepoRef): UploadRoute | null {
  if (url.protocol !== 'https:' || url.host.toLowerCase() !== own.host) return null
  const m = UPLOAD_PATH_RE.exec(url.pathname)
  const project = m ? parseRepoSlug(`${own.host}/${m[1]}`) : null
  if (!m || !project) return null
  return { host: own.host, api: new URL(`https://${own.host}/api/v4/projects/${encodeURIComponent(project.path)}/uploads/${m[2]}/${m[3]}`) }
}

function checkHost(url: URL): void {
  const host = bareHost(url)
  const blocked = isIP(host) ? isPrivateAddress(host) : isPrivateHostname(host)
  if (blocked) throw new MediaError('permission_denied', t('w.imageBlocked', { host }))
}

// ------------------------------------------------------------------------------- transport

export interface ImageResponse {
  status: number
  headers: Record<string, string | undefined>
  body: AsyncIterable<Uint8Array>
  /** Stops reading (the rest is never downloaded). */
  cancel(): void
}

/** One GET without following redirects; tests pass a fake. `allowPrivate` lifts the socket's
 *  private-address guard, for the MR's own GitLab host only. */
export type Transport = (url: URL, headers: Record<string, string>, signal: AbortSignal, allowPrivate?: boolean) => Promise<ImageResponse>

/** Every address a host name resolves to; tests pass a fake. */
export type Lookup = (hostname: string) => Promise<string[]>

export const systemLookup: Lookup = (hostname) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true }, (error, addresses) => {
      if (error) reject(error)
      else resolve(addresses.map((a) => a.address))
    })
  })

type LookupCallback = (error: (Error & { code?: string }) | null, address: string | { address: string; family: number }[], family?: number) => void

/** The socket's own DNS lookup, refusing private answers: what was checked is what connects. */
function guardedLookup(hostname: string, options: { all?: boolean; family?: number } | number, callback: LookupCallback): void {
  const opts = typeof options === 'number' ? { family: options } : options ?? {}
  dnsLookup(hostname, { ...opts, all: true }, (error, addresses) => {
    if (error) return callback(error, '')
    const list = addresses as { address: string; family: number }[]
    if (list.length === 0 || list.some((a) => isPrivateAddress(a.address))) {
      return callback(Object.assign(new Error(`blocked address for ${hostname}`), { code: 'EBLOCKED' }), '')
    }
    if (opts.all) callback(null, list)
    else callback(null, list[0].address, list[0].family)
  })
}

export const nodeTransport: Transport = (url, headers, signal, allowPrivate = false) =>
  new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http
    const req = mod.request(
      url,
      { method: 'GET', headers, signal, ...(allowPrivate ? {} : { lookup: guardedLookup as never }), timeout: FETCH_TIMEOUT_MS },
      (res) => {
        const out: Record<string, string | undefined> = {}
        for (const [k, v] of Object.entries(res.headers)) out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v
        resolve({ status: res.statusCode ?? 0, headers: out, body: res, cancel: () => res.destroy() })
      }
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end()
  })

// ------------------------------------------------------------------------------- the fetcher

const MIME_RE = /^image\/[a-z0-9][a-z0-9.+-]{0,60}$/

/** `image/png; charset=x` → `image/png`; null for anything that is not an image type. */
export function imageMime(contentType: string | undefined): string | null {
  const mime = (contentType ?? '').split(';')[0].trim().toLowerCase()
  return MIME_RE.test(mime) ? mime : null
}

/** The image type of a file name, for blobs that come without one. */
export function mimeForPath(path: string): string | null {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase()
  const map: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    avif: 'image/avif',
    ico: 'image/x-icon'
  }
  return ext ? map[ext] ?? null : null
}

/** The image type of a file's first bytes, for answers that say `application/octet-stream`. An SVG
 *  must open with `<svg` (after an optional `<?xml` line): an HTML page never passes. */
export function sniffImageMime(bytes: Uint8Array): string | null {
  const at = (offset: number, ...values: number[]) => values.every((v, i) => bytes[offset + i] === v)
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png'
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return 'image/gif'
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp'
  if (at(4, 0x66, 0x74, 0x79, 0x70) && /^avi[fs]$/.test(Buffer.from(bytes.subarray(8, 12)).toString('utf8'))) return 'image/avif'
  if (at(0, 0x00, 0x00, 0x01, 0x00)) return 'image/x-icon'
  const head = Buffer.from(bytes.subarray(0, 1024)).toString('utf8').replace(/^\uFEFF/, '').trimStart()
  if (/^<svg[\s>]/i.test(head) || (/^<\?xml/i.test(head) && /<svg[\s>]/i.test(head))) return 'image/svg+xml'
  return null
}

export function dataUrl(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')}`
}

export interface MediaDeps {
  transport?: Transport
  lookup?: Lookup
  /** The user's token for a GitLab host, or null (then uploads there show as a browser link). */
  token?: (host: string) => Promise<string | null>
  maxBytes?: number
  now?: () => number
}

export class Media {
  private readonly cache = new Map<string, { payload: ImagePayload; bytes: number }>()
  private cacheBytes = 0
  private readonly pending = new Map<string, Promise<ImagePayload>>()
  private readonly tokens = new Map<string, { at: number; hit: boolean; value: Promise<string | null> }>()

  private readonly transport: Transport
  private readonly lookup: Lookup
  private readonly getToken: (host: string) => Promise<string | null>
  readonly maxBytes: number
  private readonly now: () => number

  constructor(deps: MediaDeps = {}) {
    this.transport = deps.transport ?? nodeTransport
    this.lookup = deps.lookup ?? systemLookup
    this.getToken = deps.token ?? (async () => null)
    this.maxBytes = deps.maxBytes ?? MAX_IMAGE_BYTES
    this.now = deps.now ?? Date.now
  }

  /** A host's token, kept for a while (a failure is retried sooner). */
  private token(host: string): Promise<string | null> {
    const hit = this.tokens.get(host)
    if (hit && this.now() - hit.at <= (hit.hit ? TOKEN_TTL_MS : TOKEN_MISS_TTL_MS)) return hit.value
    const entry = {
      at: this.now(),
      hit: false,
      value: this.getToken(host)
        .then((value) => {
          const clean = typeof value === 'string' ? value.trim() : ''
          entry.hit = Boolean(clean)
          return clean || null
        })
        .catch(() => null)
    }
    this.tokens.set(host, entry)
    return entry.value
  }

  /** Cached answers, least recently used first out. */
  cached(url: string): ImagePayload | null {
    const hit = this.cache.get(url)
    if (!hit) return null
    this.cache.delete(url)
    this.cache.set(url, hit)
    return hit.payload
  }

  private remember(url: string, payload: ImagePayload): void {
    const bytes = payload.dataUrl ? payload.dataUrl.length : 64
    const old = this.cache.get(url)
    if (old) {
      this.cacheBytes -= old.bytes
      this.cache.delete(url)
    }
    this.cache.set(url, { payload, bytes })
    this.cacheBytes += bytes
    for (const [key, entry] of this.cache) {
      if (this.cache.size <= CACHE_ENTRIES && this.cacheBytes <= CACHE_BYTES) break
      this.cache.delete(key)
      this.cacheBytes -= entry.bytes
    }
  }

  /** Remembers an image that did not come from a URL (a blob at a commit). */
  store(key: string, payload: ImagePayload): void {
    this.remember(key, payload)
  }

  get size(): number {
    return this.cache.size
  }

  /** The image at `raw` as a data URL, `{ tooLarge }` or `{ openUrl }` (GitLab refused the worker);
   *  throws a MediaError otherwise. `repo` is the MR's `host/group/project`: it makes a
   *  project-relative `/uploads/...` link absolute and names the one host that gets the token. */
  async fetchImage(raw: unknown, repo?: unknown): Promise<ImagePayload> {
    const given = repo !== undefined && repo !== null && repo !== ''
    const own = given ? parseRepoSlug(String(repo)) : null
    if (given && !own) throw new MediaError('invalid_params', t('w.badRepo', { repo: String(repo).slice(0, 200) }))
    const url = parseUrl(own && typeof raw === 'string' ? absoluteUpload(raw.trim(), own) : raw)
    const route = own ? uploadRoute(url, own) : null
    if (!route) checkHost(url)
    const key = url.href
    const hit = this.cached(key)
    if (hit) return hit
    // Frames that ask for the same picture at once share one download (it has its own timeout).
    let running = this.pending.get(key)
    if (!running) {
      running = this.load(url, own, route).finally(() => this.pending.delete(key))
      this.pending.set(key, running)
    }
    const payload = await running
    // A refusal is not kept: the user may log in, or get the role, while the worker runs.
    if (payload.dataUrl || payload.tooLarge) this.remember(key, payload)
    return payload
  }

  private async checkResolved(url: URL): Promise<void> {
    const host = bareHost(url)
    if (isIP(host)) return
    let addresses: string[]
    try {
      addresses = await this.lookup(host)
    } catch {
      throw new MediaError('action_failed', t('w.imageFailed', { error: host }))
    }
    if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
      throw new MediaError('permission_denied', t('w.imageBlocked', { host }))
    }
  }

  private async load(start: URL, own: RepoRef | null, route: UploadRoute | null): Promise<ImagePayload> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    try {
      // GitLab refused the worker (or there is no login to send): the frame shows a browser link.
      const browserLink = (): ImagePayload => ({ sizeBytes: null, openUrl: start.href })
      if (route && !(await this.token(route.host))) return browserLink()
      let url = route ? route.api : start
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        // Only the uploads route on the MR's own host may be on a private address.
        const trusted = route !== null && url.protocol === 'https:' && url.host.toLowerCase() === route.host
        if (!trusted) {
          checkHost(url)
          await this.checkResolved(url)
        }
        const headers: Record<string, string> = {
          Accept: route ? '*/*' : 'image/avif,image/webp,image/apng,image/svg+xml,image/*;q=0.8',
          'User-Agent': 'orca-mr-review'
        }
        // Only the first request of an upload, the API route built above; never a redirect hop.
        if (route && hop === 0) {
          const token = await this.token(route.host)
          if (token) headers.Authorization = `Bearer ${token}`
        }
        let res: ImageResponse
        try {
          res = await this.transport(url, headers, controller.signal, trusted)
        } catch (error) {
          const code = (error as { code?: string }).code
          if (code === 'EBLOCKED') throw new MediaError('permission_denied', t('w.imageBlocked', { host: bareHost(url) }))
          if (controller.signal.aborted) throw new MediaError('timeout', t('w.imageFailed', { error: 'timeout' }))
          throw new MediaError('action_failed', t('w.imageFailed', { error: (error as Error).message }))
        }
        if ([301, 302, 303, 307, 308].includes(res.status)) {
          res.cancel()
          const location = res.headers.location
          if (!location || hop === MAX_REDIRECTS) throw new MediaError('action_failed', t('w.imageHttp', { status: res.status }))
          let next: URL
          try {
            next = new URL(location, url)
          } catch {
            throw new MediaError('action_failed', t('w.imageHttp', { status: res.status }))
          }
          if ((next.protocol !== 'https:' && next.protocol !== 'http:') || next.username || next.password) {
            throw new MediaError('permission_denied', t('w.imageBadUrl'))
          }
          url = next
          continue
        }
        if (route && [401, 403, 404].includes(res.status)) {
          res.cancel()
          return browserLink()
        }
        if (res.status < 200 || res.status >= 300) {
          res.cancel()
          throw new MediaError(res.status === 404 ? 'not_found' : 'action_failed', t('w.imageHttp', { status: res.status }))
        }
        // The uploads route answers `application/octet-stream`: its type comes from the bytes.
        const declaredMime = imageMime(res.headers['content-type'])
        if (!route && !declaredMime) {
          res.cancel()
          throw new MediaError('action_failed', t('w.imageNotImage'))
        }
        const open = route ? { openUrl: start.href } : {}
        const declared = Number(res.headers['content-length'])
        if (Number.isFinite(declared) && declared > this.maxBytes) {
          res.cancel()
          return { tooLarge: true, sizeBytes: declared, ...open }
        }
        const chunks: Uint8Array[] = []
        let total = 0
        for await (const chunk of res.body) {
          total += chunk.byteLength
          if (total > this.maxBytes) {
            res.cancel()
            return { tooLarge: true, sizeBytes: Number.isFinite(declared) && declared > 0 ? declared : null, ...open }
          }
          chunks.push(chunk)
        }
        const bytes = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)))
        const mime = route ? (sniffImageMime(bytes) ?? declaredMime) : declaredMime
        if (!mime) throw new MediaError('action_failed', t('w.imageNotImage'))
        return { dataUrl: dataUrl(mime, bytes), mime, sizeBytes: total }
      }
      throw new MediaError('action_failed', t('w.imageFailed', { error: 'redirects' }))
    } finally {
      clearTimeout(timer)
    }
  }
}
