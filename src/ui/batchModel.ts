// The Batch Hub's pure parts: counters, filters and the repos of a group.
import type { BatchItem } from '../protocol.ts'
import { batchMrSlug, searchTerm, type BatchMr } from '../shared/keys.ts'

export type BatchFilter = 'all' | 'open' | 'failing' | 'merged'

export interface BatchCounts {
  total: number
  open: number
  /** Open MRs whose checks all passed. */
  passing: number
  failing: number
  merged: number
  loading: number
  errors: number
}

/** Rows by their `repo!number`, so a row keeps its data while the group is reordered. */
export function itemKey(repo: string, number: number): string {
  return `${repo}!${number}`.toLowerCase()
}

export function batchCounts(mrs: BatchMr[], items: ReadonlyMap<string, BatchItem>): BatchCounts {
  const counts: BatchCounts = { total: mrs.length, open: 0, passing: 0, failing: 0, merged: 0, loading: 0, errors: 0 }
  for (const p of mrs) {
    const item = items.get(itemKey(batchMrSlug(p), p.number))
    if (!item) {
      counts.loading++
      continue
    }
    if (!item.mr) {
      counts.errors++
      continue
    }
    const mr = item.mr
    if (mr.state === 'MERGED') counts.merged++
    if (mr.state === 'OPEN') counts.open++
    if (mr.checks.state === 'failure' && mr.state === 'OPEN') counts.failing++
    if (mr.checks.state === 'success' && mr.state === 'OPEN') counts.passing++
  }
  return counts
}

/** The distinct repos of a group, in order of first appearance. */
export function batchRepos(mrs: BatchMr[]): string[] {
  const seen = new Map<string, string>()
  for (const p of mrs) {
    const slug = batchMrSlug(p)
    if (!seen.has(slug.toLowerCase())) seen.set(slug.toLowerCase(), slug)
  }
  return [...seen.values()]
}

/** The MRs a filter, a repo chip and a search leave on screen. Rows still loading (or broken)
 *  only show under "All". */
export function filterBatch(
  mrs: BatchMr[],
  items: ReadonlyMap<string, BatchItem>,
  options: { filter: BatchFilter; repo: string | null; search: string }
): BatchMr[] {
  const q = searchTerm(options.search)
  return mrs.filter((p) => {
    const slug = batchMrSlug(p)
    if (options.repo && slug.toLowerCase() !== options.repo.toLowerCase()) return false
    const mr = items.get(itemKey(slug, p.number))?.mr
    if (options.filter !== 'all') {
      if (!mr) return false
      if (options.filter === 'open' && mr.state !== 'OPEN') return false
      if (options.filter === 'merged' && mr.state !== 'MERGED') return false
      if (options.filter === 'failing' && !(mr.state === 'OPEN' && mr.checks.state === 'failure')) return false
    }
    if (!q) return true
    return (
      String(p.number).startsWith(q) ||
      `${slug}!${p.number}`.toLowerCase().includes(q) ||
      Boolean(mr && (mr.title.toLowerCase().includes(q) || mr.author.toLowerCase().includes(q)))
    )
  })
}
