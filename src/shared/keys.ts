// Repo slugs, MR urls and storage keys, shared by the worker and the frames. Pure.

export interface RepoRef {
  /** The GitLab host, lower case, with its port when it is not the default one. */
  host: string
  /** Full namespace path of the project, two or more segments (`acme/web`, `acme/platform/web`). */
  path: string
}

// Every segment and the host go into `glab` argv and URLs: none may read as a flag (`-x`), climb
// (`..`), be empty, or carry whitespace, control characters or `%` escapes.
const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,254}$/
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/

function validHost(host: string): boolean {
  return host.length <= 253 && HOST_RE.test(host)
}

/** A ref from a host and a namespace path, or null when either could be abused. */
function makeRef(host: string, path: string): RepoRef | null {
  const lower = host.toLowerCase()
  const segments = path.split('/')
  if (!validHost(lower) || segments.length < 2 || path.length > 500) return null
  if (!segments.every((s) => SEGMENT_RE.test(s))) return null
  return { host: lower, path }
}

function stripGit(path: string): string {
  return path.replace(/\.git$/i, '')
}

/** Reads `host/path`, an https/ssh git remote or a GitLab URL. No host, no repo: the default host
 *  is the caller's to apply (see `parseMrUrl`). Refuses anything that is not a plain host and
 *  namespace path, so a value can never read as a flag. */
export function parseRepoSlug(input: string): RepoRef | null {
  const value = input.trim()
  if (!value) return null
  // git@host:group/project(.git)
  const scp = /^[\w.-]+@([\w.-]+):(.+)$/.exec(value)
  if (scp && !value.includes('://')) return makeRef(scp[1], stripGit(scp[2].replace(/^\/+|\/+$/g, '')))
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    let url: URL
    try {
      url = new URL(value)
    } catch {
      return null
    }
    // For ssh the port is the SSH one, not part of the web host.
    const host = url.protocol === 'http:' || url.protocol === 'https:' ? url.host : url.hostname
    const path = url.pathname.replace(/^\/+|\/+$/g, '')
    const cut = path.indexOf('/-/')
    return makeRef(host, stripGit(cut >= 0 ? path.slice(0, cut) : path))
  }
  const parts = value.replace(/^\/+|\/+$/g, '').split('/')
  if (parts.length >= 3 && /\.|:\d+$/.test(parts[0])) return makeRef(parts[0], stripGit(parts.slice(1).join('/')))
  return null
}

/** `https://host/group/project/-/merge_requests/12` (any suffix), `host/group/project!12`, or
 *  `group/project!12` when `defaultHost` says where bare paths live. `number` is the MR's `iid`. */
export function parseMrUrl(input: string, defaultHost?: string): { ref: RepoRef; number: number } | null {
  const value = input.trim()
  const link = /^(?:https?:\/\/)?([^/\s]+)\/(\S+?)\/-\/merge_requests\/(\d{1,10})(?!\d)/i.exec(value)
  if (link) {
    const ref = makeRef(link[1], link[2])
    const number = mrNumber(link[3])
    return ref && number ? { ref, number } : null
  }
  const short = /^(\S+)!(\d{1,10})$/.exec(value)
  if (!short) return null
  const number = mrNumber(short[2])
  const ref = shortRef(short[1], defaultHost)
  return ref && number ? { ref, number } : null
}

/** The repo of a short `host/path!n` or bare `path!n` reference. */
function shortRef(text: string, defaultHost?: string): RepoRef | null {
  const parts = text.split('/')
  if (parts.length >= 3 && /\.|:\d+$/.test(parts[0])) return makeRef(parts[0], parts.slice(1).join('/'))
  const host = defaultHost?.trim()
  return host ? makeRef(host, text) : null
}

// (Every quantifier is bounded, so a long run of dots or slashes in a pasted text stays cheap.)
// An MR link anywhere in a piece of text: `https://host/group/project/-/merge_requests/12` with
// anything after the number (`/diffs`, `#note_1`, `?w=1`). With `https://` the host may be one word
// (`https://git/...`) or carry a port; without it the host needs a dot, so ordinary text is not read as a link.
const MR_LINK_RE = /(?:https?:\/\/([A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}(?::\d{1,5})?)|([A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}(?::\d{1,5})?))\/((?:[A-Za-z0-9_.~%-]{1,255}\/){0,19}[A-Za-z0-9_.~%-]{1,255})\/-\/merge_requests\/(\d{1,10})(?!\d)/gi
// `group/project!12` only when it stands on its own, never the tail of a URL or a path.
const MR_SHORT_RE = /(?<![\w./@:#!-])([A-Za-z0-9_][A-Za-z0-9_.-]{0,254}(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}){1,19})!(\d{1,10})(?![\w-])/g
/** How much of a pasted text is searched for an MR link. */
const FIND_MAX_CHARS = 20_000

function mrNumber(digits: string): number | null {
  const n = Number(digits)
  return Number.isInteger(n) && n > 0 && n <= 2_147_483_647 ? n : null
}

export interface MrRefMatch {
  ref: RepoRef
  /** The MR's `iid`, the number in its URL. */
  number: number
}

/** Every MR reference in `text`, with where it starts. */
function scan(text: string, defaultHost?: string): (MrRefMatch & { at: number; full: boolean })[] {
  const hits: (MrRefMatch & { at: number; full: boolean })[] = []
  for (const m of text.matchAll(MR_LINK_RE)) {
    const ref = makeRef(m[1] ?? m[2], m[3])
    const number = mrNumber(m[4])
    if (ref && number) hits.push({ at: m.index ?? 0, full: true, ref, number })
  }
  for (const m of text.matchAll(MR_SHORT_RE)) {
    const ref = shortRef(m[1], defaultHost)
    const number = mrNumber(m[2])
    if (ref && number) hits.push({ at: m.index ?? 0, full: false, ref, number })
  }
  return hits
}

/** The first MR link in `text` (full links win over `path!n`), or null. Accepts text around it,
 *  as when a link is copied out of a chat message. */
export function findMrRef(text: string, defaultHost?: string): MrRefMatch | null {
  if (typeof text !== 'string') return null
  const hits = scan(text.slice(0, FIND_MAX_CHARS), defaultHost)
  const hit = hits.find((h) => h.full) ?? hits[0]
  return hit ? { ref: hit.ref, number: hit.number } : null
}

/** How much text `extractMrRefs` reads (a long chat thread fits). */
const EXTRACT_MAX_CHARS = 200_000
/** Most MRs one paste can name; a group (Batch Hub) holds at most this many. */
export const MAX_BATCH_MRS = 50

function refKey(ref: RepoRef, number: number): string {
  return `${ref.host}/${ref.path}!${number}`.toLowerCase()
}

/** Every MR link and `path!n` in `text` (a multiline chat message, a list of links...), in the
 *  order they appear, without exact repeats. At most `MAX_BATCH_MRS`. */
export function extractMrRefs(text: string, defaultHost?: string): MrRefMatch[] {
  if (typeof text !== 'string' || !text) return []
  const hits = scan(text.slice(0, EXTRACT_MAX_CHARS), defaultHost).sort((a, b) => a.at - b.at)
  const seen = new Set<string>()
  const out: MrRefMatch[] = []
  for (const hit of hits) {
    const key = refKey(hit.ref, hit.number)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ ref: hit.ref, number: hit.number })
    if (out.length >= MAX_BATCH_MRS) break
  }
  return out
}

/** `host/group/project`: what every request takes as `repo`, always with the host. */
export function repoSlug(ref: RepoRef): string {
  return `${ref.host}/${ref.path}`
}

export function sameRepo(a: RepoRef | null | undefined, b: RepoRef | null | undefined): boolean {
  if (!a || !b) return false
  return a.host.toLowerCase() === b.host.toLowerCase() && a.path.toLowerCase() === b.path.toLowerCase()
}

/** What a list search box means: trimmed, lower case, without the `!` (GitLab's MR reference) or
 *  `#` a user may put before a number. */
export function searchTerm(text: string): string {
  return text.trim().toLowerCase().replace(/^[!#]/, '')
}

export function mrKey(slug: string, number: number): string {
  return `${slug}!${number}`
}

/** Storage key of an MR's agent chat. */
export function chatKey(slug: string, number: number): string {
  return `chat:${mrKey(slug, number)}`
}

/** Storage key of an MR's pending (unsubmitted) inline review comments. */
export function pendingKey(slug: string, number: number): string {
  return `pending:${mrKey(slug, number)}`
}

/** Storage key of the files marked Viewed in an MR. */
export function viewedKey(slug: string, number: number): string {
  return `viewed:${mrKey(slug, number)}`
}

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_')
}

export const POINTER_DIR = '.orca-mr-review'
export const POINTER_SUFFIX = '.mr-review.json'

/** `<host>__<path with / as __>__mr-<iid>.mr-review.json`. */
export function pointerFileName(ref: RepoRef, number: number): string {
  const path = ref.path.split('/').map(safeSegment).join('__')
  return `${safeSegment(ref.host)}__${path}__mr-${number}${POINTER_SUFFIX}`
}

/** What the custom editor reads from a pointer file. */
export interface PointerFile {
  kind: 'orca-mr-review'
  version: 1
  /** `host/group/project`. */
  repo: string
  /** The MR's `iid`. */
  number: number
  title?: string
  url?: string
}

export function parsePointer(text: string): PointerFile | null {
  return singlePointer(safeJson(text))
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function singlePointer(raw: unknown): PointerFile | null {
  try {
    const value = raw as Partial<PointerFile> | null
    if (
      value &&
      value.kind === 'orca-mr-review' &&
      typeof value.repo === 'string' &&
      typeof value.number === 'number' &&
      Number.isInteger(value.number) &&
      value.number > 0 &&
      parseRepoSlug(value.repo)
    ) {
      return {
        kind: 'orca-mr-review',
        version: 1,
        repo: value.repo,
        number: value.number,
        ...(typeof value.title === 'string' ? { title: value.title } : {}),
        ...(typeof value.url === 'string' ? { url: value.url } : {})
      }
    }
  } catch {
    // fall through
  }
  return null
}

// ------------------------------------------------------------------ MR groups (Batch Hub)

/** One MR of a group, as a batch pointer file stores it. `number` is the MR's `iid`. */
export interface BatchMr {
  host: string
  path: string
  number: number
}

/** A group of MRs opened together (several links pasted at once): the Batch Hub. */
export interface BatchPointerFile {
  version: 1
  kind: 'batch'
  id: string
  title?: string
  mrs: BatchMr[]
}

const BATCH_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

export function batchMrOf(ref: RepoRef, number: number): BatchMr {
  return { host: ref.host, path: ref.path, number }
}

export function batchMrRef(mr: BatchMr): RepoRef {
  return { host: mr.host, path: mr.path }
}

/** `host/group/project` of a group's MR. */
export function batchMrSlug(mr: BatchMr): string {
  return repoSlug(batchMrRef(mr))
}

/** A group's MRs, keeping only valid ones, without repeats, at most `MAX_BATCH_MRS`. */
export function cleanBatchMrs(value: unknown): BatchMr[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: BatchMr[] = []
  for (const raw of value as Partial<BatchMr>[]) {
    if (!raw || typeof raw !== 'object' || typeof raw.host !== 'string' || typeof raw.path !== 'string') continue
    const ref = makeRef(raw.host, raw.path)
    const number = typeof raw.number === 'number' && Number.isInteger(raw.number) ? mrNumber(String(raw.number)) : null
    if (!ref || !number) continue
    const key = refKey(ref, number)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(batchMrOf(ref, number))
    if (out.length >= MAX_BATCH_MRS) break
  }
  return out
}

function batchPointer(raw: unknown): BatchPointerFile | null {
  if (!raw || typeof raw !== 'object') return null
  const v = raw as Partial<BatchPointerFile>
  if (v.kind !== 'batch' || typeof v.id !== 'string' || !BATCH_ID_RE.test(v.id)) return null
  return {
    version: 1,
    kind: 'batch',
    id: v.id,
    ...(typeof v.title === 'string' && v.title.trim() ? { title: v.title.trim().slice(0, 200) } : {}),
    mrs: cleanBatchMrs(v.mrs)
  }
}

/** Either kind of `.mr-review.json`: one MR or a group. */
export type AnyPointer = ({ type: 'mr' } & PointerFile) | ({ type: 'batch' } & BatchPointerFile)

export function parseAnyPointer(text: string): AnyPointer | null {
  const raw = safeJson(text)
  const single = singlePointer(raw)
  if (single) return { type: 'mr', ...single }
  const batch = batchPointer(raw)
  return batch ? { type: 'batch', ...batch } : null
}

/** A short stable id for a group: the same MRs, in the same order, get the same id. */
export function batchIdFor(mrs: BatchMr[]): string {
  // FNV-1a, twice with different seeds, as 2 x 32 bits of hex: pure and the same in every runtime.
  const text = mrs.map((m) => `${m.host}/${m.path}!${m.number}`.toLowerCase()).join(',')
  const hash = (seed: number) => {
    let h = seed >>> 0
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i)
      h = Math.imul(h, 0x01000193) >>> 0
    }
    return h.toString(16).padStart(8, '0')
  }
  return `b${hash(0x811c9dc5)}${hash(0x9747b28c)}`
}

export function batchFileName(id: string): string {
  return `batch-${safeSegment(id)}${POINTER_SUFFIX}`
}

/** Storage key of a group's current MR list and title (edits in the hub). */
export function batchKey(id: string): string {
  return `batch:${id}`
}

/** Storage key of a group's agent chat. */
export function batchChatKey(id: string): string {
  return `chat:batch:${id}`
}
