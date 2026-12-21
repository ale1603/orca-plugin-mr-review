// Quick actions' pure parts: clipboard tools per platform, which workspace gets the tab, the
// branch MR lookup and its cache, and what the status bar item says.
import { assert, test } from 'orca/testing'
import type { ChecksSummary, MrSummary } from '../protocol.ts'
import type { RepoRef } from '../shared/keys.ts'
import { setLang } from '../shared/i18n.ts'
import type { RunOptions } from './exec.ts'
import {
  BRANCH_MR_TTL_MS,
  BranchMrs,
  checksLine,
  clipboardCommands,
  pickWorkspace,
  readClipboard,
  statusTone,
  statusUpdate,
  usableBranch,
  type BranchMr
} from './quick.ts'
import type { WorkspaceRow } from './repos.ts'

type Call = { file: string; args: string[] }

function runner(reply: (call: Call) => string | Error) {
  const calls: Call[] = []
  const run = async (file: string, args: readonly string[], _options: RunOptions = {}) => {
    const call = { file, args: [...args] }
    calls.push(call)
    const out = reply(call)
    if (out instanceof Error) throw out
    return { stdout: out, stderr: '' }
  }
  return { run, calls }
}

test('reads the clipboard with the platform tool, never a shell', async () => {
  assert.deepEqual(clipboardCommands('darwin'), [['pbpaste', []]])
  assert.deepEqual(clipboardCommands('win32'), [['powershell', ['-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard']]])
  assert.deepEqual(clipboardCommands('linux').map(([f]) => f), ['xclip', 'xsel', 'wl-paste'])
  assert.deepEqual(clipboardCommands('linux', { WAYLAND_DISPLAY: 'wayland-0' }).map(([f]) => f), ['wl-paste', 'xclip', 'xsel'])

  const mac = runner(() => 'https://gitlab.example.com/acme/web/-/merge_requests/7\n')
  assert.equal(await readClipboard(mac.run, 'darwin'), 'https://gitlab.example.com/acme/web/-/merge_requests/7\n')
  assert.deepEqual(mac.calls, [{ file: 'pbpaste', args: [] }])

  // Linux: xclip is missing, so xsel answers.
  const linux = runner((c) => (c.file === 'xclip' ? new Error('spawn xclip ENOENT') : 'acme/web!7'))
  assert.equal(await readClipboard(linux.run, 'linux'), 'acme/web!7')
  assert.deepEqual(linux.calls.map((c) => c.file), ['xclip', 'xsel'])
  assert.deepEqual(linux.calls[0].args, ['-o', '-selection', 'clipboard'])

  const none = runner(() => new Error('ENOENT'))
  await assert.rejects(readClipboard(none.run, 'linux'), (e: unknown) => (e as { code?: string }).code === 'unavailable')
  assert.equal(none.calls.length, 3)
})

const row = (id: string, path: string, extra: Partial<WorkspaceRow> = {}): WorkspaceRow => ({
  id,
  kind: 'worktree',
  name: id,
  path,
  branch: 'main',
  hostId: 'local',
  ...extra
})

test('a pasted link opens in a workspace of its repo, else the focused one, else the first', () => {
  const other = row('other', '/code/other')
  const demoA = row('demo-a', '/code/demo-a')
  const demoB = row('demo-b', '/code/demo-b')
  const remote = row('remote', '/srv/demo', { hostId: 'ssh:box' })
  const rows = [other, demoA, demoB, remote]

  // The focused workspace is another repo: the repo's own workspace wins.
  let pick = pickWorkspace({ rows, repoIds: new Set(['demo-a', 'demo-b']), focusedId: 'other', prefer: 'repo' })
  assert.deepEqual([pick?.row.id, pick?.reason], ['demo-a', 'repo'])
  // Among the repo's workspaces, the focused one.
  pick = pickWorkspace({ rows, repoIds: new Set(['demo-a', 'demo-b']), focusedId: 'demo-b', prefer: 'repo' })
  assert.deepEqual([pick?.row.id, pick?.reason], ['demo-b', 'repo'])
  // No workspace of that repo: the focused workspace still opens it.
  pick = pickWorkspace({ rows, repoIds: new Set(), focusedId: 'other', prefer: 'repo' })
  assert.deepEqual([pick?.row.id, pick?.reason], ['other', 'focused'])
  // The focused workspace is remote (no local file can be written there): the first local one.
  pick = pickWorkspace({ rows, repoIds: new Set(), focusedId: 'remote', prefer: 'repo' })
  assert.deepEqual([pick?.row.id, pick?.reason], ['other', 'first'])
  // A remote workspace of the repo does not count.
  pick = pickWorkspace({ rows: [other, remote], repoIds: new Set(['remote']), focusedId: null, prefer: 'repo' })
  assert.deepEqual([pick?.row.id, pick?.reason], ['other', 'first'])
  // Nothing local at all.
  assert.equal(pickWorkspace({ rows: [remote], repoIds: new Set(), focusedId: 'remote', prefer: 'repo' }), null)
  assert.equal(pickWorkspace({ rows: [], repoIds: new Set(), focusedId: null, prefer: 'focused' }), null)
  // `focused` first (an MR picked in the panel list): the focused workspace even for another repo.
  pick = pickWorkspace({ rows, repoIds: new Set(['demo-a']), focusedId: 'other', prefer: 'focused' })
  assert.deepEqual([pick?.row.id, pick?.reason], ['other', 'focused'])
  pick = pickWorkspace({ rows, repoIds: new Set(['demo-a']), focusedId: 'remote', prefer: 'focused' })
  assert.deepEqual([pick?.row.id, pick?.reason], ['demo-a', 'repo'])
})

test('only branch names that cannot read as a flag reach glab', () => {
  assert.equal(usableBranch('refs/heads/feat/token-bucket'), 'feat/token-bucket')
  assert.equal(usableBranch('fix_1.2'), 'fix_1.2')
  for (const bad of [null, undefined, '', 'HEAD', '-rf', '--repo=x', 'a b', 'a..b', 'a~1', 'a:b', 'x'.repeat(300)]) {
    assert.equal(usableBranch(bad), null, String(bad))
  }
})

const checks = (state: ChecksSummary['state'], counts: Partial<ChecksSummary> = {}): ChecksSummary => ({
  state,
  total: 0,
  passed: 0,
  failed: 0,
  pending: 0,
  skipped: 0,
  ...counts
})

const branchMr = (extra: Partial<BranchMr> = {}): BranchMr => ({
  repo: 'gitlab.example.com/acme/web',
  branch: 'feat',
  number: 7,
  url: 'https://gitlab.example.com/acme/web/-/merge_requests/7',
  title: 'Add feature',
  state: 'OPEN',
  isDraft: false,
  checks: checks('success', { total: 3, passed: 3 }),
  ...extra
})

test('the status bar item shows an open MR with a tone from its checks, and hides otherwise', () => {
  setLang('es')
  assert.equal(statusTone(branchMr()), 'success')
  assert.equal(statusTone(branchMr({ checks: checks('failure', { total: 3, failed: 1, passed: 2 }) })), 'danger')
  assert.equal(statusTone(branchMr({ checks: checks('pending', { total: 3, pending: 1, passed: 2 }) })), 'warning')
  assert.equal(statusTone(branchMr({ isDraft: true })), 'warning')
  // A failing check is red even on a draft.
  assert.equal(statusTone(branchMr({ isDraft: true, checks: checks('failure', { total: 1, failed: 1 }) })), 'danger')
  assert.equal(statusTone(branchMr({ checks: checks('none') })), 'neutral')

  assert.equal(checksLine(checks('none')), 'Sin checks')
  assert.equal(checksLine(checks('success', { total: 7, passed: 7 })), 'Checks en verde (7/7)')
  assert.equal(checksLine(checks('failure', { total: 4, failed: 1, pending: 1, passed: 2 })), 'Checks: 1 fallando, 1 en curso, 2 en verde de 4')

  const shown = statusUpdate(branchMr())
  assert.equal(shown.id, 'current-mr')
  assert.equal(shown.text, 'MR !7')
  assert.equal(shown.tone, 'success')
  assert.equal(shown.visible, true)
  assert.match(shown.tooltip ?? '', /^gitlab\.example\.com\/acme\/web!7: Add feature\nChecks en verde \(3\/3\)\n/)
  assert.match(statusUpdate(branchMr({ isDraft: true })).tooltip ?? '', /\nDraft · Checks en verde/)

  assert.deepEqual(statusUpdate(null), { id: 'current-mr', visible: false })
  assert.deepEqual(statusUpdate(branchMr({ state: 'MERGED' })), { id: 'current-mr', visible: false })
  assert.deepEqual(statusUpdate(branchMr({ state: 'CLOSED' })), { id: 'current-mr', visible: false })

  // In English (any Orca language but Spanish).
  setLang('en')
  assert.equal(checksLine(checks('none')), 'No checks')
  assert.equal(checksLine(checks('success', { total: 7, passed: 7 })), 'Checks passing (7/7)')
  assert.equal(checksLine(checks('failure', { total: 4, failed: 1, pending: 1, passed: 2 })), 'Checks: 1 failing, 1 in progress, 2 passing of 4')
  assert.equal(statusUpdate(branchMr()).tooltip, 'gitlab.example.com/acme/web!7: Add feature\nChecks passing (3/3)\nClick to open it in MR Review')
})

test('a branch MR lookup is cached for 30 s per workspace and branch', async () => {
  let now = 1_000_000
  let answer: MrSummary | null | Error = {
    number: 7,
    title: 'Add feature',
    author: 'alice',
    authorIsBot: false,
    headRefName: 'feat',
    baseRefName: 'main',
    isDraft: false,
    state: 'OPEN',
    reviewDecision: '',
    checks: checks('success', { total: 1, passed: 1 }),
    additions: 0,
    deletions: 0,
    updatedAt: '',
    url: 'https://gitlab.example.com/acme/web/-/merge_requests/7'
  }
  const asked: string[] = []
  const gitlab = {
    branchMr: async (_ref: RepoRef, branch: string) => {
      asked.push(branch)
      if (answer instanceof Error) throw answer
      return answer
    }
  }
  const mrs = new BranchMrs({ gitlab, now: () => now })
  const ref = { host: 'gitlab.example.com', path: 'acme/web' }

  const first = await mrs.lookup('ws-1', ref, 'feat')
  assert.equal(first?.number, 7)
  assert.equal(first?.repo, 'gitlab.example.com/acme/web')
  assert.equal(first?.checks.state, 'success')
  // Two lookups at once share one call; a fresh answer is reused.
  await Promise.all([mrs.lookup('ws-1', ref, 'feat'), mrs.lookup('ws-1', ref, 'feat')])
  assert.equal(asked.length, 1)
  // Another branch or workspace asks again.
  await mrs.lookup('ws-1', ref, 'other')
  await mrs.lookup('ws-2', ref, 'feat')
  assert.equal(asked.length, 3)
  // After the TTL it is asked again; `force` skips the cache.
  now += BRANCH_MR_TTL_MS + 1
  await mrs.lookup('ws-1', ref, 'feat')
  assert.equal(asked.length, 4)
  await mrs.lookup('ws-1', ref, 'feat', true)
  assert.equal(asked.length, 5)

  // No MR for the branch is an answer (cached), not an error.
  answer = null
  assert.equal(await mrs.lookup('ws-1', ref, 'lonely'), null)
  assert.equal(await mrs.lookup('ws-1', ref, 'lonely'), null)
  assert.equal(asked.length, 6)
  // A failure rejects, and is answered again for the TTL without asking (workspace events must not
  // hammer a host that refuses); `force` and the end of the TTL ask again, and a success clears it.
  answer = new Error('glab: 401 Unauthorized')
  await assert.rejects(mrs.lookup('ws-1', ref, 'broken'), /Unauthorized/)
  await assert.rejects(mrs.lookup('ws-1', ref, 'broken'), /Unauthorized/)
  assert.equal(asked.length, 7)
  await assert.rejects(mrs.lookup('ws-1', ref, 'broken', true), /Unauthorized/)
  assert.equal(asked.length, 8)
  now += BRANCH_MR_TTL_MS + 1
  await assert.rejects(mrs.lookup('ws-1', ref, 'broken'), /Unauthorized/)
  assert.equal(asked.length, 9)
  answer = null
  assert.equal(await mrs.lookup('ws-1', ref, 'broken', true), null)
  assert.equal(await mrs.lookup('ws-1', ref, 'broken'), null)
  assert.equal(asked.length, 10)
})
