import { assert, test } from 'orca/testing'
import type { BatchItem, MrSummary } from '../protocol.ts'
import { batchCounts, batchRepos, filterBatch, itemKey } from './batchModel.ts'

function summary(number: number, extra: Partial<MrSummary> = {}): MrSummary {
  return {
    number,
    title: `Change ${number}`,
    author: 'alice',
    authorIsBot: false,
    headRefName: 'feat',
    baseRefName: 'main',
    isDraft: false,
    state: 'OPEN',
    reviewDecision: '',
    checks: { state: 'success', total: 1, passed: 1, failed: 0, pending: 0, skipped: 0 },
    additions: 1,
    deletions: 1,
    updatedAt: '',
    url: '',
    ...extra
  }
}

const H = 'gitlab.example.com'
const mrs = [
  { host: H, path: 'acme/api', number: 1 },
  { host: H, path: 'acme/api', number: 2 },
  { host: H, path: 'acme/web', number: 3 },
  { host: H, path: 'acme/web', number: 4 },
  { host: H, path: 'acme/web', number: 5 }
]

function items(): Map<string, BatchItem> {
  const map = new Map<string, BatchItem>()
  const put = (repo: string, number: number, item: Partial<BatchItem>) => map.set(itemKey(repo, number), { repo, number, ...item })
  put(`${H}/acme/api`, 1, { mr: summary(1, { title: 'Rate limiter' }) })
  put(`${H}/acme/api`, 2, { mr: summary(2, { checks: { state: 'failure', total: 2, passed: 1, failed: 1, pending: 0, skipped: 0 } }) })
  put(`${H}/acme/web`, 3, { mr: summary(3, { state: 'MERGED' }) })
  put(`${H}/acme/web`, 4, { error: 'Not Found' })
  // !5 is still loading.
  return map
}

test('the hub counts open, passing, failing and merged MRs', () => {
  assert.deepEqual(batchCounts(mrs, items()), { total: 5, open: 2, passing: 1, failing: 1, merged: 1, loading: 1, errors: 1 })
  assert.deepEqual(batchRepos(mrs), [`${H}/acme/api`, `${H}/acme/web`])
})

test('filters, repo chips and search narrow the rows', () => {
  const nums = (list: { number: number }[]) => list.map((p) => p.number)
  const it = items()
  assert.deepEqual(nums(filterBatch(mrs, it, { filter: 'all', repo: null, search: '' })), [1, 2, 3, 4, 5])
  assert.deepEqual(nums(filterBatch(mrs, it, { filter: 'open', repo: null, search: '' })), [1, 2])
  assert.deepEqual(nums(filterBatch(mrs, it, { filter: 'failing', repo: null, search: '' })), [2])
  assert.deepEqual(nums(filterBatch(mrs, it, { filter: 'merged', repo: null, search: '' })), [3])
  assert.deepEqual(nums(filterBatch(mrs, it, { filter: 'all', repo: `${H}/acme/web`, search: '' })), [3, 4, 5])
  assert.deepEqual(nums(filterBatch(mrs, it, { filter: 'all', repo: null, search: 'rate' })), [1])
  assert.deepEqual(nums(filterBatch(mrs, it, { filter: 'all', repo: null, search: '!4' })), [4])
  assert.deepEqual(nums(filterBatch(mrs, it, { filter: 'open', repo: `${H}/acme/web`, search: '' })), [])
})

test('a draft counts as open, a closed MR is in no counter and only shows under All', () => {
  const group = [
    { host: H, path: 'acme/web', number: 1 },
    { host: H, path: 'acme/web', number: 2 },
    { host: H, path: 'acme/web', number: 3 }
  ]
  const map = new Map<string, BatchItem>()
  const put = (number: number, mr: MrSummary) => map.set(itemKey(`${H}/acme/web`, number), { repo: `${H}/acme/web`, number, mr })
  put(1, summary(1, { isDraft: true, additions: 0, deletions: 0 }))
  put(2, summary(2, { state: 'CLOSED' }))
  put(3, summary(3, { state: 'MERGED', checks: { state: 'none', total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 } }))
  assert.deepEqual(batchCounts(group, map), { total: 3, open: 1, passing: 1, failing: 0, merged: 1, loading: 0, errors: 0 })
  assert.deepEqual(filterBatch(group, map, { filter: 'open', repo: null, search: '' }).map((p) => p.number), [1])
  assert.deepEqual(filterBatch(group, map, { filter: 'all', repo: null, search: '' }).map((p) => p.number), [1, 2, 3])
})
