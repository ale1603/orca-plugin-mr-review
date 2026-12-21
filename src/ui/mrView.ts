// The Linear-style MR view shared by the custom editor tab and the panel: a compact header, the
// Overview (description, commits, activity, metadata rail) and Diff tabs, Merge / Review actions,
// and the agent chat, which opens from anywhere and keeps its state while hidden. The right
// pane also holds the Go to Definition peek, as a tab next to the agent.
import type {
  AgentChoice,
  ChatAttachment,
  ChecksSummary,
  DiffFileWire,
  ImagePayload,
  InlineCommentInput,
  PendingComment,
  MrCommit,
  MrDetail,
  ReviewEvent,
  ReviewThread,
  ThreadComment
} from '../protocol.ts'
import { emptyDiffKey } from '../shared/diff.ts'
import { t, tn } from '../shared/i18n.ts'
import { parseRepoSlug, pendingKey, viewedKey } from '../shared/keys.ts'
import { copyText, errorText, load, openExternal, request, save, themeButton, toast } from './bridge.ts'
import { ChatView } from './chatView.ts'
import { DefinitionView } from './definitionView.ts'
import { FileDiff, threadElement, type CommentContext, type DefinitionClick, type DiffHost } from './diffView.ts'
import { autosize, avatar, fileIcon, fullTime, h, icon, relTime, replace, type Child } from './dom.ts'
import { renderMarkdown } from './markdown.ts'
import {
  CAN_REQUEST_CHANGES,
  REVIEWER_LABELS,
  branchState,
  buildTree,
  commentPreview,
  approveBlock,
  defaultMergeMessage,
  mergeMessageToSend,
  flattenTree,
  groupFiles,
  hasCommitMessage,
  mergeBlockReason,
  mergeLabel,
  mrWebUrl,
  rangeLabel,
  splitTitle,
  squashChoice,
  toInput,
  unresolvedCount,
  type TreeNode
} from './review.ts'

export interface MrViewOptions {
  repo: string
  number: number
  mode: 'editor' | 'panel'
  onBack?: () => void
  /** A labelled back button instead of the bare arrow (the Batch Hub's "← All MRs (N)"). */
  backLabel?: string
  onOpenInTab?: () => void
}

type Tab = 'overview' | 'diff'
type Pop = 'merge' | 'review' | 'commits' | 'options' | null

interface ViewPrefs {
  diffMode: 'unified' | 'split'
  chatOpen: boolean
  chatWidth: number
  showTree: boolean
  wrap: boolean
  railOpen: boolean
}

const PREFS_KEY = 'prefs:view2'
const COMPACT_BELOW = 900
const SPLIT_MIN = 760
const TREE_WIDTH = 260
const GROUP_LABELS = { impl: 'Implementation', tests: 'Tests', docs: 'Docs' } as const

export function stateBadge(mr: { state: string; isDraft: boolean }, big = false): HTMLElement {
  const cls = big ? 'badge big' : 'badge'
  if (mr.state === 'MERGED') return h('span', { class: `${cls} state-merged` }, icon('merged', big ? 14 : 12), t('state.merged'))
  if (mr.state === 'CLOSED') return h('span', { class: `${cls} state-closed` }, icon('closed', big ? 14 : 12), t('mr.closed'))
  if (mr.isDraft) return h('span', { class: `${cls} state-draft` }, icon('draft', big ? 14 : 12), t('common.draft'))
  return h('span', { class: `${cls} state-open` }, icon('mr', big ? 14 : 12), t('state.open'))
}

export function stateIcon(mr: { state: string; isDraft: boolean }, size = 16): HTMLElement {
  const [name, cls, label] =
    mr.state === 'MERGED'
      ? ['merged', 'state-merged', t('state.merged')]
      : mr.state === 'CLOSED'
        ? ['closed', 'state-closed', t('mr.closed')]
        : mr.isDraft
          ? ['draft', 'state-draft', t('common.draft')]
          : ['mr', 'state-open', t('state.open')]
  return h('span', { class: `state-icon ${cls}`, title: label }, icon(name, size))
}

export function checksBadge(checks: ChecksSummary, onClick?: () => void): HTMLElement | null {
  if (checks.state === 'none') return null
  const tone = checks.state === 'success' ? 'tone-success' : checks.state === 'failure' ? 'tone-failure' : 'tone-pending'
  const label =
    checks.state === 'success'
      ? `${checks.passed}/${checks.total} checks`
      : checks.state === 'failure'
        ? t('checks.failing', { n: checks.failed })
        : t('checks.pending', { n: checks.pending })
  const ic = checks.state === 'success' ? 'check' : checks.state === 'failure' ? 'x' : 'dot'
  return h(
    onClick ? 'button' : 'span',
    {
      class: `badge ${tone}`,
      style: onClick ? 'cursor:pointer' : undefined,
      title: t('checks.summary', { passed: checks.passed, failed: checks.failed, pending: checks.pending, skipped: checks.skipped }),
      onClick
    },
    icon(ic, 11),
    label
  )
}

export function reviewBadge(decision: string): HTMLElement | null {
  if (decision === 'APPROVED') return h('span', { class: 'badge tone-success' }, icon('check', 11), t('mr.approved'))
  if (decision === 'CHANGES_REQUESTED') return h('span', { class: 'badge tone-failure' }, icon('review', 11), t('mr.changesRequested'))
  return null
}

// shortcut: GitLab's MR list and detail carry no line counts, so an MR-level +0 −0 is shown as nothing.
export function stat(add: number, del: number): HTMLElement {
  if (!add && !del) return h('span', { class: 'stat' })
  return h('span', { class: 'stat' }, h('span', { class: 'c-add' }, `+${add}`), h('span', { class: 'c-del' }, `−${del}`))
}

function splitPath(path: string): { dir: string; base: string } {
  const i = path.lastIndexOf('/')
  return i < 0 ? { dir: '', base: path } : { dir: path.slice(0, i + 1), base: path.slice(i + 1) }
}

export class MrView {
  readonly el: HTMLElement
  private mr: MrDetail | null = null
  private files: DiffFileWire[] = []
  private commitFiles = new Map<string, DiffFileWire[]>()
  private commit: string | null = null
  private diffs = new Map<string, FileDiff>()
  private loadingMr = true
  private loadingDiff = true
  private error: string | null = null
  private diffError: string | null = null
  private tab: Tab = 'overview'
  private prefs: ViewPrefs = {
    diffMode: 'split',
    chatOpen: false,
    chatWidth: 420,
    showTree: true,
    wrap: true,
    railOpen: true
  }
  private pending: PendingComment[] = []
  private viewed: Record<string, boolean> = {}
  private collapsed = new Set<string>()
  private expanded = new Set<string>()
  private treeFolded = new Set<string>()
  private openCommits = new Set<string>()
  private openGroups = new Set<string>()
  private checksOpen = false
  private selectedFile: string | null = null
  private compact = false
  private width = 1200
  private chat: ChatView
  private chatStarted = false
  private top: HTMLElement
  private themeBtn = themeButton()
  private nav: HTMLElement
  private main: HTMLElement
  private chatPane: HTMLElement
  private paneTabs: HTMLElement
  private defView: DefinitionView
  /** Which tab of the right pane shows: the agent, or the definition peek's active tab. */
  private paneTab: 'agent' | 'definition' = 'agent'
  /** The pane was closed before the definition opened it: closing the definition closes it. */
  private defOpenedPane = false
  private imageCache = new Map<string, Promise<ImagePayload>>()
  private resizer: HTMLElement
  private filesMain: HTMLElement | null = null
  private observer: IntersectionObserver | null = null
  private lastComposer: HTMLTextAreaElement | null = null
  private convDraft = ''
  private convPreview = false
  private pop: Pop = null
  private reviewBody = ''
  private reviewEvent: ReviewEvent = 'COMMENT'
  /** How many drafts of the user's own the last submit found on the MR (they ask to publish them too). */
  private existingDrafts = 0
  private mergeForm = { squash: false, deleteBranch: false, subject: '', body: '' }
  private commentIdx = -1
  private fileCache = new Map<string, Promise<string[] | null>>()
  private resizeObs: ResizeObserver | null = null
  private disposed = false

  private readonly opts: MrViewOptions

  constructor(opts: MrViewOptions) {
    this.opts = opts
    this.top = h('div', { class: 'prv-top' })
    this.nav = h('div', { class: 'prv-nav' })
    this.main = h('div', { class: 'prv-main' })
    this.resizer = h('div', { class: 'prv-resizer', title: t('mr.resizeAgent') })
    this.chatPane = h('div', { class: 'prv-chat hidden' })
    this.el = h('div', { class: 'prv', 'data-mr-repo': opts.repo }, this.top, this.nav, h('div', { class: 'prv-body' }, this.main, this.resizer, this.chatPane))
    this.chat = new ChatView({
      repo: opts.repo,
      number: opts.number,
      files: () => (this.files.length ? this.files : (this.mr?.files ?? []).map((f) => ({ path: f.path, status: f.changeType.toLowerCase(), additions: f.additions, deletions: f.deletions }))),
      useAsComment: (text) => this.useAsComment(text),
      launchAgent: (instructions, agent) => this.launchAgent(instructions, agent),
      agentWorkspace: async () =>
        (await request('mr.agentWorkspace', { repo: opts.repo, headRefName: this.mr?.headRefName })).workspace,
      close: () => this.toggleChat(false)
    })
    this.paneTabs = h('div', { class: 'pane-tabs', role: 'tablist', hidden: true })
    this.defView = new DefinitionView({
      lookup: (req) =>
        request(
          'code.definition',
          {
            repo: this.opts.repo,
            number: this.opts.number,
            path: req.path,
            symbol: req.symbol,
            lineText: req.lineText,
            side: req.side ?? 'RIGHT',
            ...(this.mr?.headRefOid ? { headOid: this.mr.headRefOid } : {}),
            ...(this.commit ? { commit: this.commit } : {})
          },
          { timeoutMs: 45_000 }
        ),
      file: (req) =>
        request(
          'code.file',
          { repo: this.opts.repo, path: req.path, ...(req.workspaceId ? { workspaceId: req.workspaceId } : {}), ...(req.sha ? { sha: req.sha } : {}) },
          { timeoutMs: 60_000 }
        ),
      open: (workspaceId, path) => this.openInOrca(workspaceId, path),
      ask: (att) => {
        this.paneTab = 'agent'
        this.renderPane()
        this.chat.attach(att)
      },
      close: () => this.closeDefinition(),
      changed: () => this.renderPane()
    })
    this.defView.el.hidden = true
    this.chatPane.append(this.paneTabs, this.chat.el, this.defView.el)
    this.wireResizer()
    document.addEventListener('mousedown', this.onDocDown, true)
    document.addEventListener('keydown', this.onDocKey)
  }

  /** Mounts into `parent`, then loads the MR, its diff, review state and chat. */
  async mount(parent: HTMLElement): Promise<void> {
    parent.replaceChildren(this.el)
    const stored = await load<Partial<ViewPrefs>>(PREFS_KEY, {})
    this.prefs = { ...this.prefs, ...(stored && typeof stored === 'object' ? stored : {}) }
    this.resizeObs = new ResizeObserver(() => this.onResize())
    this.resizeObs.observe(this.el)
    this.width = this.el.clientWidth || window.innerWidth
    this.compact = this.width < COMPACT_BELOW
    this.renderAll()
    const [pending, viewed] = await Promise.all([
      load<PendingComment[]>(pendingKey(this.opts.repo, this.opts.number), []),
      load<Record<string, boolean>>(viewedKey(this.opts.repo, this.opts.number), {})
    ])
    this.pending = Array.isArray(pending) ? pending : []
    this.viewed = viewed && typeof viewed === 'object' ? viewed : {}
    await Promise.all([this.loadMr(), this.loadDiff()])
  }

  dispose(): void {
    this.disposed = true
    this.chat.dispose()
    this.observer?.disconnect()
    this.resizeObs?.disconnect()
    document.removeEventListener('mousedown', this.onDocDown, true)
    document.removeEventListener('keydown', this.onDocKey)
  }

  // ------------------------------------------------------------------ data

  private async loadMr(): Promise<void> {
    this.loadingMr = true
    this.error = null
    this.renderTop()
    try {
      this.mr = await request('mr.get', { repo: this.opts.repo, number: this.opts.number }, { timeoutMs: 90_000 })
    } catch (error) {
      this.error = errorText(error)
    }
    this.loadingMr = false
    if (this.disposed) return
    if (!this.chatStarted) {
      this.chatStarted = true
      void this.chat.init()
    }
    this.renderTop()
    this.renderNav()
    if (this.tab === 'overview') this.renderMain()
    else this.refreshDiffs()
  }

  private async fetchDiff(commit: string | null, refresh: boolean): Promise<DiffFileWire[]> {
    const files: DiffFileWire[] = []
    let cursor: number | null = 0
    let first = true
    while (cursor !== null) {
      const page: { files: DiffFileWire[]; nextCursor: number | null } = await request(
        'mr.diff',
        {
          repo: this.opts.repo,
          number: this.opts.number,
          cursor,
          ...(commit ? { commit } : {}),
          ...(first && refresh ? { refresh: true } : {})
        },
        { timeoutMs: 120_000 }
      )
      files.push(...page.files)
      cursor = page.nextCursor
      first = false
    }
    const order = flattenTree(buildTree(files))
    const byPath = new Map(files.map((f) => [f.path, f]))
    return order.map((p) => byPath.get(p)).filter((f): f is DiffFileWire => Boolean(f))
  }

  private async loadDiff(refresh = false): Promise<void> {
    this.loadingDiff = true
    this.diffError = null
    if (this.tab === 'diff' && !this.commit) this.renderMain()
    try {
      this.files = await this.fetchDiff(null, refresh)
      if (!this.commit) this.diffs.clear()
    } catch (error) {
      this.diffError = errorText(error)
    }
    this.loadingDiff = false
    if (this.disposed) return
    this.renderNav()
    if (this.tab === 'diff' && !this.commit) this.renderMain()
    else if (this.tab === 'overview') this.updateRailFiles()
  }

  private async selectCommit(sha: string | null): Promise<void> {
    this.pop = null
    if (this.commit === sha) {
      if (this.tab !== 'diff') this.setTab('diff')
      return
    }
    this.commit = sha
    this.diffs.clear()
    this.commentIdx = -1
    this.tab = 'diff'
    this.renderNav()
    if (!sha || this.commitFiles.has(sha)) {
      this.renderMain()
      this.filesMain?.scrollTo({ top: 0 })
      return
    }
    this.loadingDiff = true
    this.diffError = null
    this.renderMain()
    try {
      const files = await this.fetchDiff(sha, false)
      this.commitFiles.set(sha, files)
    } catch (error) {
      this.diffError = errorText(error)
    }
    this.loadingDiff = false
    if (this.disposed || this.commit !== sha) return
    this.renderMain()
  }

  private currentFiles(): DiffFileWire[] {
    return this.commit ? (this.commitFiles.get(this.commit) ?? []) : this.files
  }

  private async refresh(): Promise<void> {
    this.fileCache.clear()
    await Promise.all([this.loadMr(), this.loadDiff(true)])
  }

  /** Re-reads the MR after a change and redraws what depends on it. */
  private async reloadMr(): Promise<void> {
    try {
      const mr = await request('mr.get', { repo: this.opts.repo, number: this.opts.number }, { timeoutMs: 90_000 })
      if (this.disposed) return
      this.mr = mr
      this.renderTop()
      this.renderNav()
      if (this.tab === 'overview') this.renderMain()
      else this.refreshDiffs()
    } catch {
      // Keep the optimistic state.
    }
  }

  private refreshDiffs(): void {
    for (const [path, diff] of this.diffs) {
      if (diff.el.isConnected) diff.render()
      this.updateFileHead(path)
    }
    this.updateToolbar()
  }

  private fileLines(path: string): Promise<string[] | null> {
    const ref = this.commit ?? this.mr?.headRefOid
    const file = this.currentFiles().find((f) => f.path === path)
    if (!ref || !file || file.status === 'deleted' || file.binary) return Promise.resolve(null)
    const key = `${ref}:${path}`
    let hit = this.fileCache.get(key)
    if (!hit) {
      hit = request('mr.file', { repo: this.opts.repo, path, ref }, { timeoutMs: 60_000 })
        .then((out) => (out.truncated ? null : out.text.replace(/\n$/, '').split('\n')))
        .catch((error) => {
          this.fileCache.delete(key)
          toast(t('mr.fileReadError', { error: errorText(error) }), 'error')
          return null
        })
      this.fileCache.set(key, hit)
    }
    return hit
  }

  // ------------------------------------------------------------------ review actions

  private savePending(): void {
    void save(pendingKey(this.opts.repo, this.opts.number), this.pending.length ? this.pending : null)
  }

  private addPending(c: InlineCommentInput): void {
    this.pending.push({ ...toInput(c), id: `p-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, createdAt: Date.now() })
    this.savePending()
    this.diffs.get(c.path)?.render()
    this.updateFileHead(c.path)
    this.renderNav()
    toast(t('mr.addedToReview'), 'success', { label: t('mr.finishReview'), run: () => this.setPop('review') }, 3500)
  }

  private removePending(id: string): void {
    const p = this.pending.find((x) => x.id === id)
    this.pending = this.pending.filter((x) => x.id !== id)
    this.savePending()
    if (p) {
      this.diffs.get(p.path)?.render()
      this.updateFileHead(p.path)
    }
    this.renderNav()
  }

  private async commentNow(c: InlineCommentInput): Promise<boolean> {
    if (!this.mr) return false
    try {
      await request('mr.inlineComment', {
        repo: this.opts.repo,
        number: this.opts.number,
        commitId: this.mr.headRefOid,
        comment: toInput(c)
      })
      toast(t('mr.commentPosted'), 'success')
      void this.reloadMr()
      return true
    } catch (error) {
      toast(t('mr.commentRejected', { error: errorText(error) }), 'error')
      return false
    }
  }

  private async reply(thread: ReviewThread, body: string): Promise<boolean> {
    try {
      const out = await request('mr.reply', { repo: this.opts.repo, number: this.opts.number, threadId: thread.id, body })
      thread.comments.push(
        out.comment ?? { id: `local-${Date.now()}`, databaseId: null, author: this.mr?.viewer ?? t('common.you'), body, createdAt: new Date().toISOString() }
      )
      void this.reloadMr()
      return true
    } catch (error) {
      toast(t('mr.replyFailed', { error: errorText(error) }), 'error')
      return false
    }
  }

  private async setResolved(thread: ReviewThread, resolved: boolean): Promise<boolean> {
    try {
      const out = await request('mr.resolve', { repo: this.opts.repo, number: this.opts.number, threadId: thread.id, resolved })
      thread.isResolved = out.isResolved
      this.updateFileHead(thread.path)
      this.updateToolbar()
      return true
    } catch (error) {
      toast(t(resolved ? 'mr.resolveFailed' : 'mr.unresolveFailed', { error: errorText(error) }), 'error')
      return false
    }
  }

  private async submitReview(button: HTMLButtonElement): Promise<void> {
    if (!this.mr) return
    const event = this.reviewEvent
    const body = this.reviewBody
    if (event !== 'APPROVE' && !body.trim() && this.pending.length === 0) {
      toast(t('mr.reviewEmpty'), 'error')
      return
    }
    button.disabled = true
    try {
      const out = await request(
        'mr.review',
        {
          repo: this.opts.repo,
          number: this.opts.number,
          commitId: this.mr.headRefOid,
          event,
          body,
          comments: this.pending.map(toInput),
          expectedExistingDrafts: this.existingDrafts
        },
        { timeoutMs: 90_000 }
      )
      if (!out.ok) {
        // Nothing was sent: the dialog says so and the next submit goes through.
        this.existingDrafts = out.existingDrafts
        if (out.changed) toast(t('review.draftsChanged', { n: out.existingDrafts }), 'info')
        button.disabled = false
        this.pop = null
        this.setPop('review')
        return
      }
      this.existingDrafts = 0
      this.pending = []
      this.savePending()
      this.reviewBody = ''
      this.pop = null
      const label = event === 'APPROVE' ? t('mr.approvedToast') : event === 'REQUEST_CHANGES' ? t('mr.changesToast') : t('mr.reviewSent')
      toast(label, 'success', out.url ? { label: t('common.viewOnGitLab'), run: () => void openExternal(out.url as string) } : undefined)
      this.renderNav()
      this.refreshDiffs()
      void this.reloadMr()
    } catch (error) {
      button.disabled = false
      toast(t('mr.reviewRejected', { error: errorText(error) }), 'error')
    }
  }

  private async postComment(button: HTMLButtonElement, ta: HTMLTextAreaElement): Promise<void> {
    const body = ta.value
    if (!body.trim()) return
    button.disabled = true
    try {
      await request('mr.comment', { repo: this.opts.repo, number: this.opts.number, body })
      this.convDraft = ''
      toast(t('mr.commentPosted'), 'success')
      await this.reloadMr()
    } catch (error) {
      button.disabled = false
      toast(t('mr.commentFailed', { error: errorText(error) }), 'error')
    }
  }

  /** The form starts from the project's settings every time: squash and the branch deletion are per merge. */
  private openMerge(): void {
    const mr = this.mr
    if (!mr) return
    const squash = squashChoice(mr.mergeSettings.squashOption).checked
    this.mergeForm = { squash, deleteBranch: mr.mergeSettings.removeSourceBranch, ...defaultMergeMessage(mr, squash) }
    this.setPop('merge')
  }

  private showAfter(out: { mr: MrDetail | null }): void {
    if (out.mr) this.mr = out.mr
    this.renderTop()
    this.renderNav()
    if (this.tab === 'overview') this.renderMain()
    else this.refreshDiffs()
  }

  private async doMerge(button: HTMLButtonElement): Promise<void> {
    const mr = this.mr
    if (!mr) return
    const f = this.mergeForm
    const label = mergeLabel(mr.mergeSettings.strategy)
    button.disabled = true
    button.replaceChildren(h('span', { class: 'spinner sm' }), t('mr.merging'))
    try {
      const out = await request(
        'mr.merge',
        {
          repo: this.opts.repo,
          number: this.opts.number,
          squash: f.squash,
          deleteBranch: f.deleteBranch,
          headOid: mr.headRefOid,
          ...mergeMessageToSend(mr, mr.mergeSettings.strategy, f.squash, f)
        },
        { timeoutMs: 150_000 }
      )
      this.pop = null
      this.showAfter(out)
      if (out.mr && out.mr.state === 'MERGED') {
        toast(t('mr.merged', { n: mr.number }), 'success', out.mr.url ? { label: t('common.viewOnGitLab'), run: () => void openExternal(mr.url) } : undefined)
      } else {
        toast(t('mr.mergeAccepted'), 'info')
        setTimeout(() => void this.reloadMr(), 4000)
      }
    } catch (error) {
      button.disabled = false
      button.replaceChildren(icon('merged', 13), t('mr.confirmMerge', { method: label.toLowerCase() }))
      toast(t('mr.mergeFailed', { error: errorText(error) }), 'error')
    }
  }

  private async doRebase(button: HTMLButtonElement): Promise<void> {
    const mr = this.mr
    if (!mr) return
    button.disabled = true
    button.replaceChildren(h('span', { class: 'spinner sm' }), t('mr.rebasing'))
    try {
      const out = await request('mr.rebase', { repo: this.opts.repo, number: this.opts.number }, { timeoutMs: 90_000 })
      this.showAfter(out)
      void this.loadDiff(true)
      toast(t('mr.rebased', { base: mr.baseRefName }), 'success')
    } catch (error) {
      button.disabled = false
      button.replaceChildren(icon('refresh', 13), t('merge.rebase'))
      toast(t('mr.rebaseFailed', { error: errorText(error) }), 'error')
    }
  }

  private askAgent(att: ChatAttachment): void {
    if (this.paneTab !== 'agent') {
      this.paneTab = 'agent'
      this.renderPane()
    }
    this.toggleChat(true)
    this.chat.attach(att)
  }

  private useAsComment(text: string): void {
    const target = this.lastComposer
    if (target && target.isConnected) {
      target.value = target.value.trim() ? `${target.value.trimEnd()}\n\n${text}` : text
      target.dispatchEvent(new Event('input'))
      target.focus()
      toast(t('mr.answerToComment'), 'success', undefined, 2000)
      return
    }
    this.convDraft = this.convDraft.trim() ? `${this.convDraft.trimEnd()}\n\n${text}` : text
    if (this.tab !== 'overview') this.setTab('overview')
    else this.renderMain()
    requestAnimationFrame(() => {
      const ta = this.main.querySelector('textarea[data-composer="conversation"]') as HTMLTextAreaElement | null
      ta?.focus()
      ta?.scrollIntoView({ block: 'center' })
    })
    toast(t('mr.answerToComposer'), 'success', undefined, 2000)
  }

  private async launchAgent(instructions: string, agent: AgentChoice | null): Promise<boolean> {
    try {
      const out = await request('mr.launchAgent', { repo: this.opts.repo, number: this.opts.number, instructions, ...(agent ? { agent } : {}) })
      toast(t('mr.agentLaunched', { agent: out.agentLabel, workspace: out.workspaceName }), 'success', {
        label: t('mr.goToTerminal'),
        run: () => void request('mr.focusTerminal', { terminalId: out.terminalId }).catch((e) => toast(errorText(e), 'error'))
      }, 9000)
      return true
    } catch (error) {
      toast(t('mr.launchFailed', { error: errorText(error) }), 'error')
      return false
    }
  }

  // ------------------------------------------------------------------ layout

  private onResize(): void {
    const w = this.el.clientWidth
    if (!w || Math.abs(w - this.width) < 2) return
    const wasCompact = this.compact
    const before = this.effectiveMode()
    this.width = w
    this.compact = w < COMPACT_BELOW
    if (wasCompact !== this.compact) {
      this.renderAll()
    } else if (this.tab === 'diff' && before !== this.effectiveMode()) {
      this.redrawDiffs()
    }
  }

  private effectiveMode(): 'unified' | 'split' {
    return this.prefs.diffMode === 'split' && this.mainWidth() >= SPLIT_MIN ? 'split' : 'unified'
  }

  private mainWidth(): number {
    const chat = !this.compact && this.prefs.chatOpen ? this.chatWidth() : 0
    const tree = this.tab === 'diff' && this.prefs.showTree && !this.compact ? TREE_WIDTH : 0
    return this.width - chat - tree
  }

  private chatWidth(): number {
    const max = Math.max(320, Math.round(this.width * 0.55))
    return Math.min(max, Math.max(300, this.prefs.chatWidth))
  }

  private layout(): void {
    this.el.classList.toggle('compact', this.compact)
    const open = this.prefs.chatOpen
    this.el.classList.toggle('chat-open', open)
    this.chatPane.classList.toggle('hidden', !open)
    this.resizer.classList.toggle('hidden', !open || this.compact)
    this.chatPane.style.width = this.compact ? '' : `${this.chatWidth()}px`
  }

  /** Opens or closes the agent without redrawing it (its scroll and draft stay). */
  private toggleChat(open = !this.prefs.chatOpen, focus = true): void {
    if (open === this.prefs.chatOpen) {
      if (open && focus) this.focusPane()
      return
    }
    const before = this.effectiveMode()
    this.prefs.chatOpen = open
    if (!open && this.defOpen) {
      // Closing the pane drops the definition peek; the chat keeps its state.
      this.defView.clear()
      this.defOpenedPane = false
      this.paneTab = 'agent'
      this.renderPane()
    }
    void save(PREFS_KEY, this.prefs)
    this.layout()
    this.renderNav()
    if (open && focus) this.focusPane()
    if (this.tab === 'overview') this.applyRail()
    else if (before !== this.effectiveMode()) this.redrawDiffs()
    else this.updateToolbar()
  }

  /** The Agent button and ⌘/Ctrl+J: back to the agent tab when the definition shows, else
   *  open or close the pane. */
  private showAgent(): void {
    if (this.prefs.chatOpen && this.defOpen && this.paneTab === 'definition') {
      this.paneTab = 'agent'
      this.renderPane()
      this.chat.focus()
      return
    }
    this.toggleChat()
  }

  private focusPane(): void {
    if (this.paneTab === 'definition' && this.defOpen) this.defView.focus()
    else this.chat.focus()
  }

  /** The tabs over the right pane (only while a definition is open) and which body shows. */
  private renderPane(): void {
    const showDef = this.defOpen && this.paneTab === 'definition'
    this.chat.el.hidden = showDef
    this.defView.el.hidden = !showDef
    this.paneTabs.hidden = !this.defOpen
    if (!this.defOpen) {
      this.paneTabs.replaceChildren()
      return
    }
    const agentTab = h(
      'button',
      {
        class: `pane-tab${this.paneTab === 'agent' ? ' on' : ''}`,
        role: 'tab',
        'aria-selected': this.paneTab === 'agent' ? 'true' : 'false',
        onClick: () => {
          if (this.paneTab === 'agent') return
          this.paneTab = 'agent'
          this.renderPane()
          this.focusPane()
        }
      },
      icon('agent', 13),
      t('def.tabAgent')
    )
    const defTabs = this.defView.tabInfo().map((info) => {
      const on = this.paneTab === 'definition' && info.active
      return h(
        'div',
        {
          class: `pane-tab def${on ? ' on' : ''}`,
          role: 'tab',
          tabindex: '0',
          'aria-selected': on ? 'true' : 'false',
          title: info.path ? t('def.tabTitle', { symbol: info.symbol, path: `${info.path}:${info.line ?? ''}` }) : info.symbol,
          onClick: () => {
            this.paneTab = 'definition'
            this.defView.activate(info.id)
            this.renderPane()
            this.focusPane()
          },
          onKeyDown: (e: KeyboardEvent) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              ;(e.currentTarget as HTMLElement).click()
            }
          },
          // Middle click closes a tab, as in a browser.
          onAuxClick: (e: MouseEvent) => {
            if (e.button === 1) {
              e.preventDefault()
              this.defView.closeTab(info.id)
            }
          }
        },
        info.loading ? h('span', { class: 'spinner sm' }) : info.path ? fileIcon(info.path, 13) : icon('braces', 13),
        h('span', { class: 'mono ellipsis' }, info.symbol),
        h(
          'button',
          {
            class: 'pane-tab-close',
            title: t('def.closeTab'),
            'aria-label': t('def.closeTab'),
            onClick: (e: Event) => {
              e.stopPropagation()
              this.defView.closeTab(info.id)
            }
          },
          icon('x', 11)
        )
      )
    })
    this.paneTabs.replaceChildren(
      agentTab,
      h('div', { class: 'pane-tabs-defs' }, ...defTabs),
      h(
        'button',
        { class: 'icon-btn sm pane-tab-x', title: t('def.closeAll'), 'aria-label': t('def.closeAll'), onClick: () => this.closeDefinition() },
        icon('x', 12)
      )
    )
    requestAnimationFrame(() => this.paneTabs.querySelector('.pane-tab.def.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }))
  }

  /** Whether the definition peek has any tab open. */
  private get defOpen(): boolean {
    return this.defView.count > 0
  }

  /** ⌘/Ctrl+Click in the diff: the definition opens in a tab of the right pane, next to the agent. */
  private goToDefinition(click: DefinitionClick): void {
    if (!this.prefs.chatOpen) {
      this.defOpenedPane = true
      this.toggleChat(true, false)
    }
    this.paneTab = 'definition'
    this.defView.go({ path: click.path, symbol: click.symbol, lineText: click.lineText, side: click.side })
    this.renderPane()
    this.defView.focus()
  }

  /** Closes every definition tab (also when the last one was closed on its own). */
  private closeDefinition(): void {
    if (this.defOpen) this.defView.clear()
    this.paneTab = 'agent'
    this.renderPane()
    if (this.defOpenedPane) {
      this.defOpenedPane = false
      this.toggleChat(false)
    }
  }

  private async openInOrca(workspaceId: string, path: string): Promise<void> {
    try {
      await request('code.open', { workspaceId, path }, { timeoutMs: 20_000 })
    } catch (error) {
      toast(t('def.openFailed', { error: errorText(error) }), 'error')
    }
  }

  private imageSide(path: string, side: 'before' | 'after'): Promise<ImagePayload> {
    const file = this.currentFiles().find((f) => f.path === path)
    const target = side === 'before' && file?.oldPath ? file.oldPath : path
    const key = this.imageKey(path, side)
    let hit = this.imageCache.get(key)
    if (!hit) {
      hit = request(
        'mr.imageDiff',
        { repo: this.opts.repo, number: this.opts.number, path: target, side, ...(this.commit ? { commit: this.commit } : {}) },
        { timeoutMs: 60_000 }
      )
      hit.catch(() => this.imageCache.delete(key))
      this.imageCache.set(key, hit)
    }
    return hit
  }

  private imageKey(path: string, side: 'before' | 'after'): string {
    return `img:${this.opts.repo}!${this.opts.number}@${this.commit ?? this.mr?.headRefOid ?? ''}:${side}:${path}`
  }

  private wireResizer(): void {
    this.resizer.addEventListener('mousedown', (down: MouseEvent) => {
      down.preventDefault()
      const startX = down.clientX
      const startW = this.chatPane.getBoundingClientRect().width
      const before = this.effectiveMode()
      this.resizer.classList.add('drag')
      const move = (e: MouseEvent) => {
        const w = Math.max(300, Math.min(this.width * 0.7, startW + (startX - e.clientX)))
        this.chatPane.style.width = `${w}px`
        this.prefs.chatWidth = Math.round(w)
      }
      const up = () => {
        this.resizer.classList.remove('drag')
        window.removeEventListener('mousemove', move)
        window.removeEventListener('mouseup', up)
        void save(PREFS_KEY, this.prefs)
        if (this.tab === 'diff' && before !== this.effectiveMode()) this.redrawDiffs()
      }
      window.addEventListener('mousemove', move)
      window.addEventListener('mouseup', up)
    })
  }

  private onDocDown = (e: MouseEvent): void => {
    if (!this.pop) return
    const t = e.target as HTMLElement
    if (t.closest('.pop') || t.closest('[data-pop]')) return
    this.setPop(null)
  }

  private onDocKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && this.pop) {
      this.setPop(null)
      return
    }
    if (e.key === 'Escape' && this.defOpen && this.paneTab === 'definition') {
      // Esc closes the definition tab on screen; the last one closes the peek.
      e.preventDefault()
      this.defView.closeActive()
      return
    }
    // ⌘/Ctrl+J toggles the agent from anywhere in the view.
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'j') {
      e.preventDefault()
      this.showAgent()
    }
  }

  private setPop(pop: Pop): void {
    if (this.pop === pop) return
    const wasToolbar = this.pop === 'commits' || this.pop === 'options'
    this.pop = pop
    if (pop === null) this.existingDrafts = 0
    this.renderNav()
    if (wasToolbar || pop === 'commits' || pop === 'options') this.updateToolbar()
  }

  private setTab(tab: Tab): void {
    if (this.tab === tab) return
    this.tab = tab
    this.pop = null
    this.renderNav()
    this.renderMain()
  }

  // ------------------------------------------------------------------ header

  private renderAll(): void {
    this.layout()
    this.renderTop()
    this.renderNav()
    this.renderMain()
  }

  private renderTop(): void {
    const mr = this.mr
    const o = this.opts
    const url = mr?.url || mrWebUrl(o.repo, o.number)
    const title = mr ? splitTitle(mr.title) : null
    const copyBtn = h(
      'button',
      {
        class: 'btn btn-xs btn-ghost',
        title: t('mr.copyLinkTitle'),
        onClick: async () => {
          const ok = await copyText(url)
          if (!ok) {
            toast(t('mr.copyFailed'), 'error')
            return
          }
          copyBtn.classList.add('copied')
          replace(copyBtn, icon('check', 12), t('common.copied'))
          setTimeout(() => {
            copyBtn.classList.remove('copied')
            replace(copyBtn, icon('link', 12), this.compact ? null : t('mr.copyLink'))
          }, 1600)
        }
      },
      icon('link', 12),
      this.compact ? null : t('mr.copyLink')
    )
    replace(
      this.top,
      o.onBack && o.backLabel
        ? h('button', { class: 'btn btn-xs btn-ghost crumb', title: o.backLabel, onClick: () => o.onBack?.() }, icon('back', 13), this.compact ? null : o.backLabel)
        : o.onBack
          ? h('button', { class: 'icon-btn', title: t('mr.backToList'), 'aria-label': t('mr.back'), onClick: () => o.onBack?.() }, icon('back', 15))
          : null,
      mr ? stateIcon(mr) : this.loadingMr ? h('span', { class: 'spinner sm' }) : icon('mr', 16, 'muted'),
      h(
        'div',
        { class: 'top-title', title: mr?.title ?? '' },
        title
          ? [title.prefix ? h('span', { class: 'muted' }, `${title.prefix} `) : null, title.rest]
          : this.loadingMr
            ? h('span', { class: 'skeleton', style: 'width:240px;height:13px;display:inline-block' })
            : h('span', { class: 'c-red' }, this.error ?? `${o.repo}!${o.number}`)
      ),
      h('span', { class: 'grow' }),
      h('span', { class: 'top-ref mono', title: o.repo }, `${parseRepoSlug(o.repo)?.path ?? o.repo}!${o.number}`),
      copyBtn,
      h('button', { class: 'btn btn-xs btn-ghost', title: t('common.openOnGitLab'), onClick: () => void openExternal(url) }, icon('external', 12), this.compact ? null : 'GitLab'),
      o.onOpenInTab ? h('button', { class: 'icon-btn sm', title: t('common.openInTab'), 'aria-label': t('common.openInTab'), onClick: () => o.onOpenInTab?.() }, icon('tab', 14)) : null,
      h('button', { class: 'icon-btn sm', title: t('common.refresh'), 'aria-label': t('common.refresh'), onClick: () => void this.refresh() }, icon('refresh', 14)),
      this.themeBtn
    )
  }

  private renderNav(): void {
    const mr = this.mr
    const files = this.files.length || mr?.changedFiles || 0
    const pill = (id: Tab, label: string, count: number | null) =>
      h('button', { class: `pill-tab${this.tab === id ? ' on' : ''}`, onClick: () => this.setTab(id) }, label, count ? h('span', { class: 'count' }, count) : null)
    replace(
      this.nav,
      h('div', { class: 'pill-tabs', role: 'tablist' }, pill('overview', 'Overview', null), pill('diff', 'Diff', files || null)),
      h('span', { class: 'grow' }),
      mr ? this.mergeControl(mr) : null,
      this.reviewControl(),
      h(
        'button',
        {
          class: `btn btn-sm agent-btn${this.prefs.chatOpen ? ' on' : ''}`,
          title: this.prefs.chatOpen ? t('mr.closeAgent') : t('mr.openAgent'),
          'aria-pressed': this.prefs.chatOpen ? 'true' : 'false',
          onClick: () => this.showAgent()
        },
        icon('agent', 13),
        t('mr.agent')
      )
    )
    this.keepPopsInView()
  }

  /** A popover opens under its button, right-aligned. In a narrow panel the button can sit near
   *  the left edge (the bar wraps), so the popover shifts back inside the window. */
  private keepPopsInView(): void {
    const width = document.documentElement.clientWidth
    for (const pop of this.el.querySelectorAll<HTMLElement>('.pop')) {
      pop.style.translate = ''
      const r = pop.getBoundingClientRect()
      const dx = r.left < 8 ? 8 - r.left : r.right > width - 8 ? Math.max(8 - r.left, width - 8 - r.right) : 0
      if (dx) pop.style.translate = `${Math.round(dx)}px 0`
    }
  }

  private mergeControl(mr: MrDetail): HTMLElement {
    if (mr.state === 'MERGED') return h('span', { class: 'btn btn-sm merged-pill', title: mr.mergedAt ? fullTime(mr.mergedAt) : '' }, icon('merged', 13), t('state.merged'))
    if (mr.state === 'CLOSED') return h('span', { class: 'btn btn-sm closed-pill' }, icon('closed', 13), t('mr.closed'))
    const reason = mergeBlockReason(mr)
    const label = mergeLabel(mr.mergeSettings.strategy)
    const rebase = h('button', { class: 'btn btn-sm', title: t('merge.rebaseTitle'), onClick: () => void this.doRebase(rebase) }, icon('refresh', 13), t('merge.rebase'))
    return h(
      'div',
      { class: 'pop-anchor', 'data-pop': '' },
      mr.mergeStatus === 'need_rebase' && !mr.isDraft ? rebase : null,
      h(
        'button',
        { class: 'btn btn-sm btn-merge', disabled: Boolean(reason), title: reason ?? t('merge.intoBase', { method: label, base: mr.baseRefName }), onClick: () => this.openMerge() },
        icon('merged', 13),
        this.compact ? t('merge.labelMerge') : label
      ),
      this.pop === 'merge' ? this.mergePop(mr) : null
    )
  }

  private mergePop(mr: MrDetail): HTMLElement {
    const f = this.mergeForm
    const { strategy, squashOption } = mr.mergeSettings
    const label = mergeLabel(strategy)
    const choice = squashChoice(squashOption)
    const message = hasCommitMessage(strategy, f.squash)
    const subject = h('input', { class: 'input', value: f.subject, placeholder: t('merge.subjectPlaceholder'), 'aria-label': t('merge.subjectPlaceholder') }) as HTMLInputElement
    subject.addEventListener('input', () => (f.subject = subject.value))
    const body = h('textarea', { class: 'textarea', rows: 4, value: f.body, placeholder: t('merge.bodyPlaceholder'), 'aria-label': t('merge.bodyAria') }) as HTMLTextAreaElement
    autosize(body, 220)
    body.addEventListener('input', () => (f.body = body.value))
    const squash = h('input', {
      type: 'checkbox',
      checked: f.squash,
      disabled: choice.locked,
      onChange: (e: Event) => {
        f.squash = (e.target as HTMLInputElement).checked
        Object.assign(f, defaultMergeMessage(mr, f.squash))
        this.renderNav()
      }
    })
    const del = h('input', { type: 'checkbox', checked: f.deleteBranch, onChange: (e: Event) => (f.deleteBranch = (e.target as HTMLInputElement).checked) })
    const go = h('button', { class: 'btn btn-sm btn-merge', onClick: () => void this.doMerge(go) }, icon('merged', 13), t('mr.confirmMerge', { method: label.toLowerCase() }))
    const n = mr.commits.length
    const branch = branchState(mr)
    if (message)
      requestAnimationFrame(() => {
        if (!subject.isConnected) return
        subject.focus()
        subject.setSelectionRange(0, 0)
        subject.scrollLeft = 0
      })
    return h(
      'div',
      { class: 'pop merge-pop' },
      h('h4', null, label),
      h(
        'div',
        { class: 'small muted', style: 'margin-bottom:10px' },
        f.squash
          ? tn(n, 'merge.squashIntroOne', 'merge.squashIntroOther')
          : strategy === 'merge'
            ? tn(n, 'merge.mergeIntroOne', 'merge.mergeIntroOther')
            : tn(n, 'merge.rebaseIntroOne', 'merge.rebaseIntroOther'),
        h('span', { class: 'branch' }, mr.baseRefName),
        '.'
      ),
      choice.shown ? h('label', { class: 'checkbox', title: choice.locked ? t('merge.squashRequired') : '' }, squash, h('span', null, t('merge.squash'))) : null,
      message ? [h('label', { class: 'field-label' }, t('merge.title')), subject, h('label', { class: 'field-label' }, t('merge.message')), body] : null,
      h('label', { class: 'checkbox merge-del' }, del, h('span', null, t('merge.deleteBranchBefore'), h('span', { class: 'branch' }, mr.headRefName), t('merge.deleteBranchAfter'))),
      mr.checks.state === 'failure' ? h('div', { class: 'note tone-failure' }, icon('warning', 12), tn(mr.checks.failed, 'checks.failingNoteOne', 'checks.failingNoteOther')) : null,
      mr.checks.state === 'pending' ? h('div', { class: 'note tone-pending' }, icon('clock', 12), t('checks.runningNote')) : null,
      branch && branch.tone === 'pending' ? h('div', { class: 'note tone-pending' }, icon('warning', 12), t('merge.behind')) : null,
      h(
        'div',
        { class: 'composer-foot', style: 'margin-top:12px' },
        h('span', { class: 'grow' }),
        h('button', { class: 'btn btn-sm btn-ghost', onClick: () => this.setPop(null) }, t('common.cancel')),
        go
      )
    )
  }

  private reviewControl(): HTMLElement {
    const mr = this.mr
    return h(
      'div',
      { class: 'pop-anchor', 'data-pop': '' },
      h(
        'button',
        {
          class: `btn btn-sm${this.pending.length ? ' btn-primary' : ''}`,
          disabled: !mr,
          title: t('review.buttonTitle'),
          onClick: () => this.setPop(this.pop === 'review' ? null : 'review')
        },
        icon('review', 13),
        'Review',
        this.pending.length ? h('span', { class: 'count on-primary' }, this.pending.length) : null,
        icon('chevron-down', 12)
      ),
      this.pop === 'review' && mr ? this.reviewPop(mr) : null
    )
  }

  private reviewPop(mr: MrDetail): HTMLElement {
    const own = Boolean(mr.viewer && mr.viewer.toLowerCase() === mr.author.toLowerCase())
    const approve = approveBlock(mr)
    if (approve && this.reviewEvent === 'APPROVE') this.reviewEvent = 'COMMENT'
    const ta = h('textarea', { class: 'textarea', rows: 4, placeholder: t('review.bodyPlaceholder'), value: this.reviewBody }) as HTMLTextAreaElement
    autosize(ta, 260)
    ta.addEventListener('input', () => (this.reviewBody = ta.value))
    ta.addEventListener('focus', () => (this.lastComposer = ta))
    const option = (value: ReviewEvent, title: string, desc: string, ic: string, disabled = false) =>
      h(
        'label',
        { class: `radio${this.reviewEvent === value ? ' on' : ''}${disabled ? ' disabled' : ''}` },
        h('input', {
          type: 'radio',
          name: 'review-event',
          value,
          checked: this.reviewEvent === value,
          disabled,
          onChange: () => {
            this.reviewEvent = value
            ta.parentElement?.querySelectorAll('.radio').forEach((el) => el.classList.toggle('on', (el.querySelector('input') as HTMLInputElement).value === value))
          }
        }),
        icon(ic, 14),
        h('div', null, h('div', { class: 'radio-title' }, title), h('div', { class: 'desc' }, desc))
      )
    const submit = h('button', { class: 'btn btn-primary btn-sm', onClick: () => void this.submitReview(submit) }, this.existingDrafts > 0 ? t('review.submitAnyway') : t('review.submit'))
    requestAnimationFrame(() => ta.isConnected && ta.focus())
    return h(
      'div',
      { class: 'pop review-pop' },
      h('h4', null, t('review.finish')),
      ta,
      h(
        'div',
        { class: 'radios' },
        option('COMMENT', 'Comment', t('review.commentHelp'), 'comment'),
        option('APPROVE', 'Approve', approve === 'closed' ? t('review.approveClosed') : approve === 'own' ? t('review.approveOwn') : t('review.approveHelp'), 'check-circle', approve !== null),
        CAN_REQUEST_CHANGES ? option('REQUEST_CHANGES', 'Request changes', own ? t('review.requestOwn') : t('review.requestHelp'), 'x-circle', own) : null
      ),
      this.existingDrafts > 0 ? h('div', { class: 'xs', style: 'margin:8px 0 0' }, tn(this.existingDrafts, 'review.draftsOne', 'review.draftsOther')) : null,
      this.pending.length
        ? h(
            'div',
            null,
            h('div', { class: 'field-label' }, t('review.pendingTitle', { n: this.pending.length })),
            h(
              'div',
              { class: 'pending-list' },
              this.pending.map((p) =>
                h(
                  'div',
                  { class: 'pending-item' },
                  fileIcon(p.path),
                  h(
                    'div',
                    { class: 'grow', style: 'min-width:0;cursor:pointer', onClick: () => { this.setPop(null); this.goToLine(p.path) } },
                    h('div', { class: 'mono xs muted ellipsis' }, `${splitPath(p.path).base} · ${rangeLabel(p)}`),
                    h('div', { class: 'ellipsis small' }, p.body.split('\n')[0])
                  ),
                  h('button', { class: 'icon-btn sm', title: t('review.remove'), 'aria-label': t('review.removeAria'), onClick: () => this.removePending(p.id) }, icon('trash', 12))
                )
              )
            )
          )
        : h('div', { class: 'xs muted', style: 'margin:8px 0 0' }, t('review.tip')),
      h(
        'div',
        { class: 'composer-foot', style: 'margin-top:10px' },
        h('span', { class: 'grow' }),
        h('button', { class: 'btn btn-sm btn-ghost', onClick: () => this.setPop(null) }, t('common.cancel')),
        submit
      )
    )
  }

  // ------------------------------------------------------------------ main

  private renderMain(): void {
    this.observer?.disconnect()
    this.observer = null
    this.filesMain = null
    this.main.classList.toggle('diff-mode', this.tab === 'diff')
    if (this.tab === 'diff') {
      this.main.replaceChildren(this.diffView())
      return
    }
    const top = this.main.scrollTop
    this.main.replaceChildren(this.overview())
    this.main.scrollTop = top
  }

  // ------------------------------------------------------------------ overview

  private commentEl(c: { author: string; body: string; createdAt: string; url?: string }, extra?: Child, ctx?: CommentContext): HTMLElement {
    return h(
      'div',
      { class: 'comment' },
      avatar(c.author, 20),
      h(
        'div',
        { class: 'comment-main' },
        h(
          'div',
          { class: 'comment-meta' },
          h('b', null, c.author),
          extra ?? null,
          h('span', { class: 'muted', title: fullTime(c.createdAt) }, relTime(c.createdAt)),
          h('span', { class: 'grow' }),
          c.url ? h('button', { class: 'icon-btn xs', title: t('common.viewOnGitLab'), 'aria-label': t('common.viewOnGitLab'), onClick: () => void openExternal(c.url as string) }, icon('external', 11)) : null
        ),
        c.body.trim()
          ? h('div', { class: 'md', html: renderMarkdown(c.body, { suggestionBase: ctx?.base ?? null, path: ctx?.path }) })
          : h('div', { class: 'muted small' }, t('mr.noText'))
      )
    )
  }

  private applyRail(): void {
    const ov = this.main.querySelector('.ov') as HTMLElement | null
    if (!ov) return
    const collapsed = this.prefs.chatOpen && !this.prefs.railOpen
    ov.classList.toggle('rail-collapsed', collapsed)
    const btn = ov.querySelector('[data-rail-toggle]') as HTMLElement | null
    if (btn) btn.hidden = !this.prefs.chatOpen
  }

  private overview(): HTMLElement {
    const mr = this.mr
    if (!mr) {
      if (this.error) {
        return h('div', { class: 'ov-empty' }, h('div', { class: 'error-box' }, this.error), h('button', { class: 'btn', onClick: () => void this.loadMr() }, icon('refresh', 13), t('common.retry')))
      }
      return h(
        'div',
        { class: 'ov' },
        h(
          'div',
          { class: 'ov-main' },
          h('div', { class: 'skeleton', style: 'width:55%;height:22px' }),
          h('div', { class: 'skeleton', style: 'width:30%' }),
          h('div', { class: 'skeleton', style: 'width:90%;margin-top:18px' }),
          h('div', { class: 'skeleton', style: 'width:80%' }),
          h('div', { class: 'skeleton', style: 'width:70%' })
        )
      )
    }
    const title = splitTitle(mr.title)
    const head = h(
      'div',
      { class: 'ov-head' },
      h('h1', { class: 'ov-title' }, title.prefix ? h('span', { class: 'muted' }, `${title.prefix} `) : null, title.rest, h('span', { class: 'ov-num' }, ` !${mr.number}`)),
      h(
        'div',
        { class: 'ov-meta' },
        avatar(mr.author, 18),
        h('b', null, mr.author),
        h('span', { class: 'muted', title: fullTime(mr.createdAt) }, t('mr.opened', { time: relTime(mr.createdAt) })),
        h('span', { class: 'sep' }, '·'),
        h('span', { class: 'branch', title: mr.baseRefName }, mr.baseRefName),
        h('span', { class: 'muted' }, '←'),
        h('span', { class: 'branch', title: mr.headRefName }, mr.headRefName)
      ),
      mr.labels.length ? h('div', { class: 'labels' }, mr.labels.map((l) => h('span', { class: 'label-chip' }, l))) : null
    )
    const description = h(
      'section',
      { class: 'ov-section' },
      h('div', { class: 'md ov-body', html: renderMarkdown(mr.body) || `<p class="muted">${t('mr.noDescription')}</p>` })
    )
    const ov = h(
      'div',
      { class: 'ov' },
      h('div', { class: 'ov-main' }, head, description, this.commitsSection(mr), this.activitySection(mr)),
      this.rail(mr)
    )
    requestAnimationFrame(() => this.applyRail())
    ov.classList.toggle('rail-collapsed', this.prefs.chatOpen && !this.prefs.railOpen)
    return ov
  }

  private commitsSection(mr: MrDetail): HTMLElement {
    const commits = mr.commits
    return h(
      'section',
      { class: 'ov-section' },
      h('h3', { class: 'ov-h' }, 'Commits', h('span', { class: 'count' }, commits.length)),
      commits.length === 0
        ? h('div', { class: 'muted small' }, t('mr.noCommits'))
        : h(
            'div',
            { class: 'commit-list' },
            commits.map((c) => {
              const open = this.openCommits.has(c.oid)
              return h(
                'div',
                { class: `commit-row${open ? ' open' : ''}` },
                h(
                  'div',
                  { class: 'commit-line' },
                  icon('commit', 14, 'muted'),
                  h('button', { class: 'commit-title', title: t('mr.commitDiff'), onClick: () => void this.selectCommit(c.oid) }, c.headline),
                  c.body.trim()
                    ? h(
                        'button',
                        {
                          class: 'icon-btn xs',
                          title: open ? t('mr.hideMessage') : t('mr.showMessage'),
                          'aria-label': t('mr.fullMessage'),
                          'aria-expanded': open ? 'true' : 'false',
                          onClick: () => {
                            if (open) this.openCommits.delete(c.oid)
                            else this.openCommits.add(c.oid)
                            this.renderMain()
                          }
                        },
                        icon('dots', 12)
                      )
                    : null,
                  h('span', { class: 'grow' }),
                  h('span', { class: 'xs muted ellipsis commit-author' }, c.author),
                  h('span', { class: 'xs muted commit-date', title: fullTime(c.date) }, relTime(c.date)),
                  h('button', { class: 'sha mono', title: t('mr.commitDiff'), onClick: () => void this.selectCommit(c.oid) }, c.oid.slice(0, 7))
                ),
                open ? h('pre', { class: 'commit-body' }, c.body.trim()) : null
              )
            })
          )
    )
  }

  private activitySection(mr: MrDetail): HTMLElement {
    const items: { at: number; el: HTMLElement }[] = []
    items.push({
      at: Date.parse(mr.createdAt) || 0,
      el: h('div', { class: 'tl-event' }, h('span', { class: 'tl-dot' }, icon('mr', 12)), avatar(mr.author, 16), h('b', null, mr.author), h('span', null, t('tl.openedMr')), h('span', { class: 'muted', title: fullTime(mr.createdAt) }, relTime(mr.createdAt)))
    })
    for (const c of mr.comments) {
      items.push({ at: Date.parse(c.createdAt) || 0, el: h('div', { class: 'tl-card' }, this.commentEl(c, h('span', { class: 'muted' }, t('tl.commented')))) })
    }
    for (const r of mr.reviews) {
      const verb =
        r.state === 'APPROVED'
          ? { text: t('tl.approved'), ic: 'check-circle', cls: 'c-green' }
          : r.state === 'CHANGES_REQUESTED'
            ? { text: t('tl.requestedChanges'), ic: 'x-circle', cls: 'c-red' }
            : r.state === 'DISMISSED'
              ? { text: t('tl.reviewedDismissed'), ic: 'eye', cls: 'muted' }
              : { text: t('tl.reviewed'), ic: 'eye', cls: 'muted' }
      const event = h(
        'div',
        { class: 'tl-event' },
        h('span', { class: `tl-dot ${verb.cls}` }, icon(verb.ic, 12)),
        avatar(r.author, 16),
        h('b', null, r.author),
        h('span', null, verb.text),
        h('span', { class: 'muted', title: fullTime(r.submittedAt) }, relTime(r.submittedAt))
      )
      items.push({
        at: Date.parse(r.submittedAt) || 0,
        el: r.body.trim() ? h('div', null, event, h('div', { class: 'tl-card indent' }, h('div', { class: 'md', html: renderMarkdown(r.body) }))) : event
      })
    }
    if (mr.state === 'MERGED' && mr.mergedAt) {
      items.push({ at: Date.parse(mr.mergedAt) || 0, el: h('div', { class: 'tl-event' }, h('span', { class: 'tl-dot state-merged' }, icon('merged', 12)), h('span', null, t('tl.mergedInto')), h('span', { class: 'branch' }, mr.baseRefName), h('span', { class: 'muted', title: fullTime(mr.mergedAt) }, relTime(mr.mergedAt))) })
    } else if (mr.state === 'CLOSED' && mr.closedAt) {
      items.push({ at: Date.parse(mr.closedAt) || 0, el: h('div', { class: 'tl-event' }, h('span', { class: 'tl-dot state-closed' }, icon('closed', 12)), h('span', null, t('mr.closed')), h('span', { class: 'muted', title: fullTime(mr.closedAt) }, relTime(mr.closedAt))) })
    }
    items.sort((a, b) => a.at - b.at)

    const unresolved = mr.threads.filter((t) => !t.isResolved)
    const threads =
      mr.threads.length > 0
        ? h(
            'div',
            { class: 'tl-threads' },
            h('div', { class: 'tl-threads-head' }, icon('comment', 12), h('b', null, t('tl.codeComments')), h('span', { class: 'muted' }, t('tl.unresolvedOf', { unresolved: unresolved.length, total: mr.threads.length }))),
            (unresolved.length ? unresolved : mr.threads).slice(0, 30).map((t) =>
              h(
                'button',
                { class: 'thread-link', onClick: () => this.goToThread(t) },
                t.isResolved ? icon('check', 12, 'c-green') : icon('comment', 12, 'c-yellow'),
                fileIcon(t.path),
                h('span', { class: 'mono xs' }, `${splitPath(t.path).base}${t.line ? `:${t.line}` : ''}`),
                h('span', { class: 'muted ellipsis grow' }, `${t.comments[0]?.author ?? ''}: ${commentPreview(t.comments[0]?.body ?? '')}`)
              )
            )
          )
        : null

    const ta = h('textarea', {
      class: 'textarea',
      rows: 3,
      placeholder: t('composer.placeholder'),
      value: this.convDraft,
      'data-composer': 'conversation'
    }) as HTMLTextAreaElement
    autosize(ta, 400)
    const preview = h('div', { class: 'md preview' })
    const sync = () => {
      preview.innerHTML = renderMarkdown(this.convDraft) || `<p class="muted">${t('common.nothingToPreview')}</p>`
    }
    ta.addEventListener('input', () => {
      this.convDraft = ta.value
      send.disabled = !ta.value.trim()
    })
    ta.addEventListener('focus', () => (this.lastComposer = ta))
    ta.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        send.click()
      }
    })
    const send = h('button', { class: 'btn btn-primary btn-sm', disabled: !this.convDraft.trim(), onClick: () => void this.postComment(send, ta) }, t('composer.comment'))
    const previewBtn = h(
      'button',
      {
        class: 'btn btn-sm btn-ghost',
        onClick: () => {
          this.convPreview = !this.convPreview
          ta.classList.toggle('hidden', this.convPreview)
          preview.classList.toggle('hidden', !this.convPreview)
          previewBtn.textContent = this.convPreview ? t('common.edit') : t('common.preview')
          if (this.convPreview) sync()
        }
      },
      this.convPreview ? t('common.edit') : t('common.preview')
    )
    ta.classList.toggle('hidden', this.convPreview)
    preview.classList.toggle('hidden', !this.convPreview)
    if (this.convPreview) sync()

    return h(
      'section',
      { class: 'ov-section' },
      h('h3', { class: 'ov-h' }, 'Activity'),
      threads,
      h('div', { class: 'timeline' }, items.map((i) => i.el)),
      h(
        'div',
        { class: 'ov-composer composer' },
        ta,
        preview,
        h(
          'div',
          { class: 'composer-foot' },
          h('span', { class: 'xs muted grow' }, t('composer.hint'), h('span', { class: 'kbd' }, '⌘↵'), t('composer.hintSend')),
          previewBtn,
          send
        )
      )
    )
  }

  private rail(mr: MrDetail): HTMLElement {
    const branch = branchState(mr)
    const toneIcon = (tone: string) => (tone === 'success' ? 'check-circle' : tone === 'failure' ? 'x-circle' : tone === 'pending' ? 'dot-circle' : 'circle')
    const checks = mr.checks
    const checksRow =
      checks.state === 'none'
        ? h('div', { class: 'rail-row' }, icon('circle', 13, 'muted'), h('span', null, 'Checks'), h('span', { class: 'grow' }), h('span', { class: 'muted' }, t('checks.none')))
        : h(
            'button',
            { class: 'rail-row clickable', 'aria-expanded': this.checksOpen ? 'true' : 'false', onClick: () => { this.checksOpen = !this.checksOpen; this.renderMain() } },
            icon(toneIcon(checks.state), 13, `tone-${checks.state}`),
            h('span', null, 'Checks'),
            h('span', { class: 'grow' }),
            h('span', { class: 'muted' }, checks.state === 'success' ? `${checks.passed}/${checks.total}` : checks.state === 'failure' ? t('checks.failing', { n: checks.failed }) : t('checks.running', { n: checks.pending })),
            icon(this.checksOpen ? 'chevron-down' : 'chevron-right', 12, 'muted')
          )
    const reviewers = mr.reviewers
    const fileList = this.files.length ? this.files : mr.files.map((f) => ({ path: f.path, additions: f.additions, deletions: f.deletions }))
    const groups = groupFiles(fileList)
    return h(
      'aside',
      { class: 'ov-rail' },
      h(
        'button',
        {
          class: 'rail-toggle icon-btn sm',
          'data-rail-toggle': '',
          hidden: !this.prefs.chatOpen,
          title: this.prefs.railOpen ? t('rail.hideDetails') : t('rail.showDetails'),
          'aria-label': t('rail.detailsAria'),
          onClick: () => {
            this.prefs.railOpen = !this.prefs.railOpen
            void save(PREFS_KEY, this.prefs)
            this.applyRail()
          }
        },
        icon('panel-right', 14)
      ),
      h(
        'div',
        { class: 'rail-inner' },
        h('div', { class: 'rail-section' }, h('div', { class: 'rail-h' }, 'Status'), h('div', { class: 'rail-row' }, stateBadge(mr), mr.state === 'OPEN' && mr.reviewDecision ? reviewBadge(mr.reviewDecision) : null)),
        h(
          'div',
          { class: 'rail-section' },
          h('div', { class: 'rail-h' }, 'Reviewers'),
          reviewers.length === 0
            ? h('div', { class: 'rail-row muted' }, t('rail.noReviewers'))
            : reviewers.map((r) => {
                const meta = REVIEWER_LABELS[r.state] ?? REVIEWER_LABELS.COMMENTED
                return h(
                  'div',
                  { class: 'rail-row' },
                  avatar(r.login, 18),
                  h('span', { class: 'ellipsis grow', title: r.login }, r.login),
                  h('span', { class: `reviewer-state tone-${meta.tone}` }, icon(meta.icon, 12), meta.label)
                )
              })
        ),
        h(
          'div',
          { class: 'rail-section' },
          h('div', { class: 'rail-h' }, 'Changes'),
          checksRow,
          this.checksOpen && checks.items ? h('div', { class: 'rail-checks' }, this.checkList(checks)) : null,
          branch
            ? h('div', { class: 'rail-row' }, icon(toneIcon(branch.tone), 13, `tone-${branch.tone}`), h('span', null, 'Branch'), h('span', { class: 'grow' }), h('span', { class: `tone-${branch.tone}` }, branch.label))
            : null
        ),
        h(
          'div',
          { class: 'rail-section', 'data-rail-files': '' },
          h('div', { class: 'rail-h' }, 'Files changed', h('span', { class: 'grow' }), stat(mr.additions, mr.deletions)),
          groups.length === 0
            ? h('div', { class: 'rail-row muted' }, this.loadingDiff ? t('common.loading') : t('rail.noFiles'))
            : groups.map((g) => {
                const open = this.openGroups.has(g.group)
                return h(
                  'div',
                  null,
                  h(
                    'button',
                    {
                      class: 'rail-row clickable',
                      'aria-expanded': open ? 'true' : 'false',
                      onClick: () => {
                        if (open) this.openGroups.delete(g.group)
                        else this.openGroups.add(g.group)
                        this.updateRailFiles()
                      }
                    },
                    icon(open ? 'chevron-down' : 'chevron-right', 12, 'muted'),
                    h('span', null, GROUP_LABELS[g.group]),
                    h('span', { class: 'count' }, g.files.length),
                    h('span', { class: 'grow' }),
                    stat(g.additions, g.deletions)
                  ),
                  open
                    ? h(
                        'div',
                        { class: 'rail-files' },
                        g.files.map((f) =>
                          h(
                            'button',
                            { class: 'rail-file', title: f.path, onClick: () => this.goToLine(f.path) },
                            fileIcon(f.path),
                            h('span', { class: 'ellipsis grow' }, splitPath(f.path).base),
                            stat(f.additions, f.deletions)
                          )
                        )
                      )
                    : null
                )
              })
        )
      )
    )
  }

  private updateRailFiles(): void {
    if (this.tab !== 'overview' || !this.mr) return
    const old = this.main.querySelector('[data-rail-files]')
    const next = this.rail(this.mr).querySelector('[data-rail-files]')
    if (old && next) old.replaceWith(next)
  }

  private checkList(checks: ChecksSummary): HTMLElement {
    return h(
      'div',
      { class: 'check-list' },
      (checks.items ?? []).map((c) =>
        h(
          'div',
          { class: 'check-item' },
          c.status === 'success'
            ? icon('check', 12, 'c-green')
            : c.status === 'failure'
              ? icon('x', 12, 'c-red')
              : c.status === 'pending'
                ? icon('dot', 12, 'c-yellow')
                : icon('circle', 12, 'muted'),
          h('span', { class: 'name ellipsis', title: c.workflow ? `${c.workflow} / ${c.name}` : c.name }, c.name),
          c.url ? h('button', { class: 'icon-btn xs', title: t('rail.viewDetails'), 'aria-label': t('rail.viewDetails'), onClick: () => void openExternal(c.url as string) }, icon('external', 11)) : null
        )
      )
    )
  }

  private goToThread(thread: ReviewThread): void {
    const go = () => {
      this.setTab('diff')
      requestAnimationFrame(() => this.scrollToFile(thread.path, thread.id))
    }
    if (this.commit) void this.selectCommit(null).then(go)
    else go()
  }

  private goToLine(path: string): void {
    this.setTab('diff')
    requestAnimationFrame(() => this.scrollToFile(path))
  }

  // ------------------------------------------------------------------ diff

  private diffHost: DiffHost = {
    mode: () => this.effectiveMode(),
    wrap: () => this.prefs.wrap,
    readOnly: () => this.commit !== null,
    threads: (path) => this.mr?.threads.filter((t) => t.path === path) ?? [],
    pending: (path) => this.pending.filter((p) => p.path === path),
    addPending: (c) => this.addPending(c),
    removePending: (id) => this.removePending(id),
    commentNow: (c) => this.commentNow(c),
    reply: (t, body) => this.reply(t, body),
    setResolved: (t, r) => this.setResolved(t, r),
    askAgent: (att) => this.askAgent(att),
    renderComment: (c: ThreadComment, ctx?: CommentContext) => this.commentEl(c, undefined, ctx),
    noteComposer: (el) => (this.lastComposer = el),
    notice: (message) => toast(message),
    fileLines: (path) => this.fileLines(path),
    imageSide: (path, side) => this.imageSide(path, side),
    imageKey: (path, side) => this.imageKey(path, side),
    openFilesOnGitLab: () => {
      if (this.mr?.url) void openExternal(`${this.mr.url}/files`)
    },
    goToDefinition: (click) => this.goToDefinition(click)
  }

  private isCollapsed(path: string): boolean {
    if (this.collapsed.has(path)) return true
    return Boolean(this.viewed[path]) && !this.expanded.has(path)
  }

  /** Threads in the files shown, in file order then line (for "Comments K" stepping). */
  private commentList(): ReviewThread[] {
    if (this.commit || !this.mr) return []
    const order = new Map(this.files.map((f, i) => [f.path, i]))
    return this.mr.threads
      .filter((t) => order.has(t.path))
      .sort((a, b) => (order.get(a.path) ?? 0) - (order.get(b.path) ?? 0) || (a.line ?? a.originalLine ?? 0) - (b.line ?? b.originalLine ?? 0))
  }

  private stepComment(dir: 1 | -1): void {
    const list = this.commentList()
    if (list.length === 0) return
    this.commentIdx = (this.commentIdx + dir + list.length) % list.length
    const t = list[this.commentIdx]
    this.scrollToFile(t.path, t.id)
    this.updateToolbar()
  }

  private diffView(): HTMLElement {
    const files = this.currentFiles()
    const toolbar = h('div', { class: 'diff-toolbar' })
    const col = h('div', { class: 'files-col' })
    this.filesMain = col
    const showTree = this.prefs.showTree && !this.compact && files.length > 0
    const view = h(
      'div',
      { class: 'diff-view' },
      toolbar,
      h('div', { class: 'diff-body' }, showTree ? h('div', { class: 'files-tree' }, this.treeEl(files)) : null, col)
    )
    this.fillToolbar(toolbar)
    if (this.loadingDiff && files.length === 0) {
      col.append(h('div', { class: 'empty' }, h('span', { class: 'spinner' }), h('div', null, this.commit ? t('diff.loadingCommit') : t('diff.loading'))))
      return view
    }
    if (this.diffError) {
      col.append(
        h('div', { class: 'error-box' }, this.diffError),
        h('div', { style: 'padding:0 12px' }, h('button', { class: 'btn', onClick: () => void (this.commit ? this.selectCommit(this.commit) : this.loadDiff(true)) }, icon('refresh', 13), t('common.retry')))
      )
      return view
    }
    if (this.commit) {
      const c = this.mr?.commits.find((x) => x.oid === this.commit)
      col.append(
        h(
          'div',
          { class: 'commit-banner' },
          icon('commit', 14),
          h('span', { class: 'sha mono' }, (this.commit ?? '').slice(0, 7)),
          h('span', { class: 'ellipsis grow' }, c?.headline ?? ''),
          h('span', { class: 'xs muted' }, t('diff.readOnly')),
          h('button', { class: 'btn btn-xs', onClick: () => void this.selectCommit(null) }, t('diff.viewAllCommits'))
        )
      )
    }
    if (files.length === 0) {
      col.append(h('div', { class: 'empty' }, t(emptyDiffKey(Boolean(this.commit)))))
      return view
    }
    if (this.compact && this.prefs.showTree) col.append(h('div', { class: 'tree-card' }, this.treeEl(files)))
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          const host = entry.target as HTMLElement
          this.observer?.unobserve(host)
          this.mountDiff(host.dataset.path ?? '', host)
        }
      },
      { root: col, rootMargin: '1200px 0px' }
    )
    for (const file of files) col.appendChild(this.fileBlock(file))
    if (!this.commit) {
      const paths = new Set(files.map((f) => f.path))
      const orphan = (this.mr?.threads ?? []).filter((t) => !paths.has(t.path))
      if (orphan.length > 0) {
        col.appendChild(
          h(
            'div',
            { class: 'file orphan' },
            h('div', { class: 'outdated-title' }, t('diff.orphans', { n: orphan.length })),
            orphan.map((t) =>
              threadElement(t, this.diffHost, {
                folded: t.isResolved,
                toggleFold: () => undefined,
                replyOpen: false,
                setReplyOpen: () => undefined,
                draft: '',
                setDraft: () => undefined,
                showPath: true,
                onChanged: () => this.renderMain()
              })
            )
          )
        )
      }
    }
    return view
  }

  private updateToolbar(): void {
    const bar = this.main.querySelector('.diff-toolbar') as HTMLElement | null
    if (bar && this.tab === 'diff') this.fillToolbar(bar)
    this.keepPopsInView()
  }

  private fillToolbar(bar: HTMLElement): void {
    const files = this.currentFiles()
    const mr = this.mr
    const reviewed = files.filter((f) => this.viewed[f.path]).length
    const pct = files.length ? Math.round((reviewed / files.length) * 100) : 0
    const mode = this.effectiveMode()
    const canSplit = this.mainWidth() >= SPLIT_MIN
    const comments = this.commentList()
    const commit = this.commit ? mr?.commits.find((c) => c.oid === this.commit) : null
    const commitsMenu =
      this.pop === 'commits' && mr
        ? h(
            'div',
            { class: 'pop menu commits-menu', role: 'menu' },
            h(
              'button',
              { class: `menu-item${this.commit ? '' : ' on'}`, onClick: () => void this.selectCommit(null) },
              h('span', { class: 'menu-check' }, this.commit ? null : icon('check', 12)),
              h('span', { class: 'grow' }, t('diff.allCommits')),
              h('span', { class: 'xs muted' }, tn(this.files.length, 'diff.filesOne', 'diff.filesOther'))
            ),
            h('div', { class: 'menu-sep' }),
            mr.commits.map((c: MrCommit) =>
              h(
                'button',
                { class: `menu-item${this.commit === c.oid ? ' on' : ''}`, title: c.headline, onClick: () => void this.selectCommit(c.oid) },
                h('span', { class: 'menu-check' }, this.commit === c.oid ? icon('check', 12) : null),
                h('span', { class: 'sha mono' }, c.oid.slice(0, 7)),
                h('span', { class: 'ellipsis grow' }, c.headline),
                h('span', { class: 'xs muted' }, relTime(c.date))
              )
            )
          )
        : null
    const optionsMenu =
      this.pop === 'options'
        ? h(
            'div',
            { class: 'pop menu options-menu', role: 'menu' },
            h(
              'label',
              { class: 'menu-item' },
              h('input', {
                type: 'checkbox',
                checked: this.prefs.wrap,
                onChange: (e: Event) => {
                  this.prefs.wrap = (e.target as HTMLInputElement).checked
                  void save(PREFS_KEY, this.prefs)
                  this.redrawDiffs()
                }
              }),
              icon('wrap', 13),
              h('span', { class: 'grow' }, t('diff.wrap'))
            ),
            h('div', { class: 'menu-sep' }),
            h('button', { class: 'menu-item', onClick: () => { this.pop = null; this.collapseAll(true) } }, icon('expand-up', 13), h('span', { class: 'grow' }, t('diff.collapseAll'))),
            h('button', { class: 'menu-item', onClick: () => { this.pop = null; this.collapseAll(false) } }, icon('expand-down', 13), h('span', { class: 'grow' }, t('diff.expandAll'))),
            h('div', { class: 'menu-sep' }),
            h('div', { class: 'menu-hint' }, icon('braces', 12), t('def.hint', { key: /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? '⌘' : 'Ctrl' }))
          )
        : null
    replace(
      bar,
      h(
        'button',
        {
          class: `tb-btn${this.prefs.showTree ? ' on' : ''}`,
          title: this.prefs.showTree ? t('diff.hideTree') : t('diff.showTree'),
          onClick: () => {
            this.prefs.showTree = !this.prefs.showTree
            void save(PREFS_KEY, this.prefs)
            this.redrawDiffs()
          }
        },
        icon('tree', 13),
        'Files',
        h('span', { class: 'count' }, files.length)
      ),
      mr && mr.commits.length > 0
        ? h(
            'div',
            { class: 'pop-anchor', 'data-pop': '' },
            h(
              'button',
              { class: `tb-btn${this.commit ? ' on' : ''}`, title: t('diff.commitPicker'), onClick: () => this.setPop(this.pop === 'commits' ? null : 'commits') },
              icon('commit', 13),
              commit ? h('span', { class: 'ellipsis', style: 'max-width:200px' }, h('span', { class: 'mono' }, commit.oid.slice(0, 7)), ' ', commit.headline) : ['Commits', h('span', { class: 'count' }, mr.commits.length)],
              icon('chevron-down', 11)
            ),
            commitsMenu
          )
        : null,
      h(
        'span',
        { class: 'tb-progress', title: t('diff.reviewedProgress', { reviewed, total: files.length }) },
        h('span', { class: 'progress' }, h('i', { style: `width:${pct}%` })),
        h('span', { class: 'xs muted' }, `${reviewed}/${files.length}`)
      ),
      h('span', { class: 'grow' }),
      this.loadingDiff ? h('span', { class: 'spinner sm' }) : null,
      comments.length
        ? h(
            'span',
            { class: 'tb-group', title: t('diff.jumpComments') },
            h('span', { class: 'tb-label' }, icon('comment', 13), comments.length > 0 && this.commentIdx >= 0 ? `${this.commentIdx + 1}/${comments.length}` : `${comments.length}`, this.compact ? null : t(comments.length === 1 ? 'diff.commentsSuffixOne' : 'diff.commentsSuffix')),
            h('button', { class: 'icon-btn xs', title: t('diff.prevComment'), 'aria-label': t('diff.prevComment'), onClick: () => this.stepComment(-1) }, icon('chevron-up', 13)),
            h('button', { class: 'icon-btn xs', title: t('diff.nextComment'), 'aria-label': t('diff.nextComment'), onClick: () => this.stepComment(1) }, icon('chevron-down', 13))
          )
        : null,
      h(
        'div',
        { class: 'seg', role: 'group', 'aria-label': t('diff.modeAria') },
        h(
          'button',
          {
            class: mode === 'split' ? 'on' : '',
            disabled: !canSplit,
            title: canSplit ? t('diff.splitTitle') : t('diff.splitNarrow'),
            onClick: () => this.setDiffMode('split')
          },
          icon('split', 12),
          this.compact ? null : 'Split'
        ),
        h('button', { class: mode === 'unified' ? 'on' : '', title: t('diff.unifiedTitle'), onClick: () => this.setDiffMode('unified') }, icon('unified', 12), this.compact ? null : 'Unified')
      ),
      h(
        'div',
        { class: 'pop-anchor', 'data-pop': '' },
        h('button', { class: `icon-btn sm${this.pop === 'options' ? ' active' : ''}`, title: t('diff.options'), 'aria-label': t('diff.options'), onClick: () => this.setPop(this.pop === 'options' ? null : 'options') }, icon('sliders', 14)),
        optionsMenu
      )
    )
  }

  private setDiffMode(mode: 'unified' | 'split'): void {
    if (this.prefs.diffMode === mode) return
    this.prefs.diffMode = mode
    void save(PREFS_KEY, this.prefs)
    this.redrawDiffs()
  }

  /** Redraws the Diff tab keeping the first visible file where it was. */
  private redrawDiffs(): void {
    if (this.tab !== 'diff') return
    const anchor = this.scrollAnchor()
    this.renderMain()
    if (anchor) this.restoreAnchor(anchor)
  }

  private scrollAnchor(): { path: string; offset: number } | null {
    const root = this.filesMain
    if (!root) return null
    const top = root.getBoundingClientRect().top
    for (const el of root.querySelectorAll<HTMLElement>('[data-file]')) {
      const r = el.getBoundingClientRect()
      if (r.bottom > top + 1) return { path: el.dataset.file ?? '', offset: r.top - top }
    }
    return null
  }

  private restoreAnchor(anchor: { path: string; offset: number }): void {
    const root = this.filesMain
    if (!root) return
    const el = root.querySelector(`[data-file="${CSS.escape(anchor.path)}"]`) as HTMLElement | null
    if (!el) return
    const host = el.querySelector('.file-body-host') as HTMLElement | null
    if (host && !host.firstChild && !this.isCollapsed(anchor.path)) {
      this.observer?.unobserve(host)
      this.mountDiff(anchor.path, host)
    }
    root.scrollTop += el.getBoundingClientRect().top - root.getBoundingClientRect().top - anchor.offset
  }

  private collapseAll(collapse: boolean): void {
    for (const f of this.currentFiles()) {
      if (collapse) {
        this.collapsed.add(f.path)
        this.expanded.delete(f.path)
      } else {
        this.collapsed.delete(f.path)
        if (this.viewed[f.path]) this.expanded.add(f.path)
      }
    }
    this.renderMain()
  }

  private treeEl(files: DiffFileWire[]): HTMLElement {
    const nodes = buildTree(files.map((f) => ({ path: f.path, status: f.status, additions: f.additions, deletions: f.deletions })))
    const threadsByPath = new Map<string, number>()
    if (!this.commit) for (const t of this.mr?.threads ?? []) if (!t.isResolved) threadsByPath.set(t.path, (threadsByPath.get(t.path) ?? 0) + 1)
    const walk = (list: TreeNode[], depth: number): HTMLElement[] =>
      list.flatMap((n) => {
        const pad = `padding-left:${8 + depth * 12}px`
        if (n.file) {
          const f = n.file
          const unresolved = threadsByPath.get(f.path) ?? 0
          return [
            h(
              'button',
              {
                class: `tree-item${this.selectedFile === f.path ? ' sel' : ''}${this.viewed[f.path] ? ' viewed' : ''} st-${f.status}`,
                style: pad,
                title: f.path,
                'data-tree-path': f.path,
                onClick: () => this.scrollToFile(f.path)
              },
              fileIcon(f.path),
              h('span', { class: 'nm' }, n.name),
              unresolved ? h('span', { class: 'tree-badge', title: t('diff.unresolved', { n: unresolved }) }, icon('comment', 10), unresolved) : null,
              this.viewed[f.path] ? icon('check', 11, 'c-green') : h('span', { class: 'tree-stat' }, f.additions ? h('span', { class: 'c-add' }, `+${f.additions}`) : null, f.deletions ? h('span', { class: 'c-del' }, `−${f.deletions}`) : null)
            )
          ]
        }
        const folded = this.treeFolded.has(n.path)
        return [
          h(
            'button',
            {
              class: 'tree-item dir',
              style: pad,
              title: n.path,
              onClick: () => {
                if (folded) this.treeFolded.delete(n.path)
                else this.treeFolded.add(n.path)
                this.redrawTree()
              }
            },
            icon(folded ? 'chevron-right' : 'chevron-down', 11, 'muted'),
            h('span', { class: 'nm' }, n.name)
          ),
          ...(folded ? [] : walk(n.children, depth + 1))
        ]
      })
    return h('div', { class: 'tree' }, walk(nodes, 0))
  }

  private redrawTree(): void {
    const tree = this.main.querySelector('.files-tree') ?? this.main.querySelector('.tree-card')
    if (!tree) return
    const scroll = tree.scrollTop
    tree.replaceChildren(this.treeEl(this.currentFiles()))
    tree.scrollTop = scroll
  }

  private fileBlock(file: DiffFileWire): HTMLElement {
    const collapsed = this.isCollapsed(file.path)
    const host = h('div', { class: 'file-body-host', 'data-path': file.path, style: collapsed ? 'display:none' : `min-height:${Math.min(2000, 20 * (file.additions + file.deletions + 4))}px` })
    const block = h('div', { class: `file${collapsed ? ' collapsed' : ''}`, 'data-file': file.path }, this.fileHead(file), host)
    if (!collapsed) this.observer?.observe(host)
    return block
  }

  private fileHead(file: DiffFileWire): HTMLElement {
    const collapsed = this.isCollapsed(file.path)
    const threads = this.commit ? [] : (this.mr?.threads ?? []).filter((t) => t.path === file.path)
    const unresolved = unresolvedCount(threads)
    const pendingN = this.commit ? 0 : this.pending.filter((p) => p.path === file.path).length
    const { dir, base } = splitPath(file.path)
    const reviewed = Boolean(this.viewed[file.path])
    return h(
      'div',
      { class: 'file-head' },
      h('button', { class: 'icon-btn xs', title: collapsed ? t('common.expand') : t('common.collapse'), 'aria-label': collapsed ? t('common.expand') : t('common.collapse'), 'aria-expanded': collapsed ? 'false' : 'true', onClick: () => this.toggleFile(file.path) }, icon(collapsed ? 'chevron-right' : 'chevron-down', 13)),
      fileIcon(file.path),
      h(
        'span',
        { class: 'file-path', title: file.path, onClick: () => this.toggleFile(file.path) },
        h('b', null, base),
        dir || (file.oldPath && file.oldPath !== file.path)
          ? h(
              'span',
              { class: 'dir' },
              file.oldPath && file.oldPath !== file.path ? h('span', { class: 'old' }, `${file.oldPath} → `) : null,
              dir.replace(/\/$/, '')
            )
          : null
      ),
      file.status === 'added' ? h('span', { class: 'fstatus c-add' }, t('dv.statusAdded')) : file.status === 'deleted' ? h('span', { class: 'fstatus c-del' }, t('dv.statusDeleted')) : file.status === 'renamed' ? h('span', { class: 'fstatus muted' }, t('dv.statusRenamed')) : null,
      stat(file.additions, file.deletions),
      threads.length ? h('span', { class: `badge ${unresolved ? 'tone-pending' : 'tone-success'}`, title: t('tl.unresolvedOf', { unresolved, total: threads.length }) }, icon('comment', 10), threads.length) : null,
      pendingN ? h('span', { class: 'badge tone-pending', title: t('diff.pendingTitle') }, t('diff.pendingShort', { n: pendingN })) : null,
      h('span', { class: 'grow' }),
      h(
        'button',
        {
          class: 'btn btn-xs btn-ghost ask-file',
          title: t('diff.askFileTitle'),
          onClick: () => this.askAgent({ kind: 'file', path: file.path })
        },
        icon('agent', 12),
        this.compact ? null : h('span', { class: 'lbl' }, t('diff.askAgent'))
      ),
      h(
        'label',
        { class: `reviewed${reviewed ? ' on' : ''}`, title: t('diff.markReviewed') },
        h('input', { type: 'checkbox', checked: reviewed, onChange: (e: Event) => this.setViewed(file.path, (e.target as HTMLInputElement).checked) }),
        'Reviewed'
      )
    )
  }

  private updateFileHead(path: string): void {
    const block = this.main.querySelector(`[data-file="${CSS.escape(path)}"]`)
    const file = this.currentFiles().find((f) => f.path === path)
    if (!block || !file) return
    block.querySelector('.file-head')?.replaceWith(this.fileHead(file))
  }

  private mountDiff(path: string, host: HTMLElement): void {
    const file = this.currentFiles().find((f) => f.path === path)
    if (!file) return
    let diff = this.diffs.get(path)
    if (!diff || diff.file !== file) {
      diff = new FileDiff(file, this.diffHost)
      this.diffs.set(path, diff)
    }
    host.style.minHeight = ''
    host.replaceChildren(diff.el)
    diff.render()
  }

  private toggleFile(path: string): void {
    if (this.isCollapsed(path)) {
      this.collapsed.delete(path)
      if (this.viewed[path]) this.expanded.add(path)
    } else {
      this.collapsed.add(path)
      this.expanded.delete(path)
    }
    this.redrawFile(path)
  }

  private redrawFile(path: string): void {
    const block = this.main.querySelector(`[data-file="${CSS.escape(path)}"]`)
    const file = this.currentFiles().find((f) => f.path === path)
    if (!block || !file) return
    const next = this.fileBlock(file)
    block.replaceWith(next)
    if (!this.isCollapsed(path)) {
      const host = next.querySelector('.file-body-host') as HTMLElement
      this.observer?.unobserve(host)
      this.mountDiff(path, host)
    }
  }

  private setViewed(path: string, viewed: boolean): void {
    if (viewed) {
      this.viewed[path] = true
      this.expanded.delete(path)
    } else {
      delete this.viewed[path]
    }
    void save(viewedKey(this.opts.repo, this.opts.number), Object.keys(this.viewed).length ? this.viewed : null)
    this.redrawFile(path)
    this.updateToolbar()
    this.redrawTree()
    if (viewed) {
      // Keep the collapsed header in view instead of jumping past it.
      const block = this.main.querySelector(`[data-file="${CSS.escape(path)}"]`) as HTMLElement | null
      if (block && this.filesMain && block.getBoundingClientRect().top < this.filesMain.getBoundingClientRect().top) {
        block.scrollIntoView({ block: 'start' })
      }
    }
  }

  private scrollToFile(path: string, threadId?: string): void {
    this.selectedFile = path
    if (this.isCollapsed(path)) {
      this.collapsed.delete(path)
      if (this.viewed[path]) this.expanded.add(path)
      this.redrawFile(path)
    } else {
      const host = this.main.querySelector(`[data-file="${CSS.escape(path)}"] .file-body-host`) as HTMLElement | null
      if (host && !host.firstChild) {
        this.observer?.unobserve(host)
        this.mountDiff(path, host)
      }
    }
    this.main.querySelectorAll('.tree-item.sel').forEach((el) => el.classList.remove('sel'))
    const item = this.main.querySelector(`[data-tree-path="${CSS.escape(path)}"]`)
    item?.classList.add('sel')
    item?.scrollIntoView({ block: 'nearest' })
    requestAnimationFrame(() => {
      const target = threadId ? (this.main.querySelector(`[data-thread="${CSS.escape(threadId)}"]`) as HTMLElement | null) : null
      const block = this.main.querySelector(`[data-file="${CSS.escape(path)}"]`) as HTMLElement | null
      ;(target ?? block)?.scrollIntoView({ block: target ? 'center' : 'start' })
      if (target) {
        target.classList.add('flash')
        setTimeout(() => target.classList.remove('flash'), 1600)
      }
    })
  }
}
