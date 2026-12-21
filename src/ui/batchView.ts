// The Batch Hub: several MRs opened together (links pasted at once) in one tab. A Linear-style
// list with counters and filters, every row loading on its own; a click opens the full MR view in
// place, and the agent on the right sees the whole group.
import type { BatchItem, BatchMr, MrRefWire } from '../protocol.ts'
import { t, tn } from '../shared/i18n.ts'
import { batchMrOf, batchMrSlug, cleanBatchMrs, extractMrRefs, MAX_BATCH_MRS, type BatchPointerFile } from '../shared/keys.ts'
import { copyText, errorText, load, openExternal, request, save, themeButton, toast } from './bridge.ts'
import { batchCounts, batchRepos, filterBatch, itemKey, type BatchFilter } from './batchModel.ts'
import { ChatView, type ChatFile, type QuickPrompt } from './chatView.ts'
import { avatar, h, icon, relTime, replace } from './dom.ts'
import { pasteAsOneLine } from './openBar.ts'
import { checksBadge, MrView, reviewBadge, stat, stateBadge, stateIcon } from './mrView.ts'
import { mrWebUrl } from './review.ts'

interface BatchPrefs {
  chatOpen: boolean
  chatWidth: number
}

const PREFS_KEY = 'prefs:batch'
const COMPACT_BELOW = 900
/** The paste tip shows under lists of at most this many MRs. */
const HINT_UP_TO = 10

/** The group chat's quick prompts. */
export function batchQuickPrompts(): QuickPrompt[] {
  return [
    { label: t('batch.quickSummary'), prompt: t('batch.quickSummaryPrompt') },
    { label: t('batch.quickConsistency'), prompt: t('batch.quickConsistencyPrompt') },
    { label: t('batch.quickOrder'), prompt: t('batch.quickOrderPrompt') }
  ]
}

/** A stable hue per repo, so its badge looks the same in every row. */
function repoHue(slug: string): number {
  let hash = 0
  for (let i = 0; i < slug.length; i++) hash = (hash * 31 + slug.charCodeAt(i)) | 0
  return Math.abs(hash) % 360
}

function repoChip(slug: string, onClick?: (e: Event) => void, on = false): HTMLElement {
  const short = slug.split('/').pop() ?? slug
  return h(
    onClick ? 'button' : 'span',
    { class: `repo-chip${on ? ' on' : ''}`, style: `--rh:${repoHue(slug.toLowerCase())}`, title: slug, ...(onClick ? { onClick } : {}) },
    short
  )
}

function wire(p: BatchMr): MrRefWire {
  return { repo: batchMrSlug(p), number: p.number }
}

export class BatchView {
  readonly el: HTMLElement
  private readonly id: string
  private mrs: BatchMr[]
  private title: string | null
  private items = new Map<string, BatchItem>()
  private filter: BatchFilter = 'all'
  private repoFilter: string | null = null
  private search = ''
  private refreshing = false
  private editingTitle = false
  private addText = ''
  private prefs: BatchPrefs = { chatOpen: true, chatWidth: 420 }
  private compact = false
  private hintEl: HTMLElement | null = null
  private width = 1200
  private hub: HTMLElement
  private top: HTMLElement
  private nav: HTMLElement
  // Header and filter bar parts redraw on their own, so the title and search inputs are never
  // detached (and never lose focus) while rows arrive.
  private titleSlot = h('div', { class: 'bh-title-slot' })
  private statusSlot = h('div', { class: 'bh-status' })
  private actionsSlot = h('div', { class: 'bh-top-actions' })
  private tabsSlot = h('div', { class: 'bh-tabs' })
  private reposSlot = h('div', { class: 'bh-repos' })
  private searchInput: HTMLInputElement
  private main: HTMLElement
  private listEl: HTMLElement
  private resizer: HTMLElement
  private chatPane: HTMLElement
  private mrHost: HTMLElement
  private mrView: MrView | null = null
  private themeBtn = themeButton()
  private chat: ChatView
  private resizeObs: ResizeObserver | null = null
  private subs: { dispose(): void }[] = []
  private paintQueued = false
  private disposed = false

  constructor(pointer: BatchPointerFile) {
    this.id = pointer.id
    this.mrs = cleanBatchMrs(pointer.mrs)
    this.title = pointer.title ?? null
    this.top = h('div', { class: 'prv-top bh-top' }, h('span', { class: 'bh-mark' }, icon('list', 14)), this.titleSlot, this.statusSlot, h('span', { class: 'grow' }), this.actionsSlot)
    this.searchInput = h('input', { class: 'input', type: 'search', placeholder: t('batch.searchPlaceholder'), 'aria-label': t('batch.searchPlaceholder') }) as HTMLInputElement
    this.searchInput.addEventListener('input', () => {
      this.search = this.searchInput.value
      this.renderList()
      this.renderTop()
    })
    this.nav = h(
      'div',
      { class: 'prv-nav bh-nav' },
      this.tabsSlot,
      this.reposSlot,
      h('span', { class: 'grow' }),
      h('div', { class: 'field bh-search' }, icon('search', 13), this.searchInput)
    )
    this.listEl = h('div', { class: 'bh-list', role: 'list' })
    this.main = h('div', { class: 'prv-main bh-main' })
    this.resizer = h('div', { class: 'prv-resizer', title: t('mr.resizeAgent') })
    this.chatPane = h('div', { class: 'prv-chat hidden' })
    this.hub = h('div', { class: 'prv bh' }, this.top, this.nav, h('div', { class: 'prv-body' }, this.main, this.resizer, this.chatPane))
    this.mrHost = h('div', { class: 'bh-mr', hidden: true })
    this.el = h('div', { class: 'bh-root' }, this.hub, this.mrHost)
    this.chat = new ChatView({
      repo: '',
      number: 0,
      batch: { id: this.id, mrs: () => this.mrs },
      files: () => this.mentionFiles(),
      launchAgent: async () => false,
      agentWorkspace: async () => null,
      close: () => this.toggleChat(false),
      quickPrompts: batchQuickPrompts,
      emptyTitle: () => t('batch.chatEmptyTitle'),
      emptyBody: () => tn(this.mrs.length, 'batch.chatEmptyBodyOne', 'batch.chatEmptyBody')
    })
    this.chatPane.append(this.chat.el)
    this.wireResizer()
    document.addEventListener('keydown', this.onDocKey)
    this.subs.push(
      orca.plugin.on('batch.item', (p) => {
        if (p.id !== this.id) return
        this.items.set(itemKey(p.item.repo, p.item.number), p.item)
        this.queuePaint()
      })
    )
  }

  async mount(parent: HTMLElement): Promise<void> {
    parent.replaceChildren(this.el)
    const stored = await load<Partial<BatchPrefs>>(PREFS_KEY, {})
    this.prefs = { ...this.prefs, ...(stored && typeof stored === 'object' ? stored : {}) }
    this.resizeObs = new ResizeObserver(() => this.onResize())
    this.resizeObs.observe(this.el)
    this.width = this.el.clientWidth || window.innerWidth
    this.compact = this.width < COMPACT_BELOW
    this.renderAll()
    try {
      const state = await request('batch.state', { id: this.id, mrs: this.mrs, ...(this.title ? { title: this.title } : {}) })
      this.mrs = state.mrs
      this.title = state.title
    } catch (error) {
      toast(t('batch.stateFailed', { error: errorText(error) }), 'error')
    }
    if (this.disposed) return
    this.renderAll()
    void this.chat.init()
    await this.loadRows(this.mrs, false)
  }

  dispose(): void {
    this.disposed = true
    this.mrView?.dispose()
    this.mrView = null
    this.chat.dispose()
    this.resizeObs?.disconnect()
    for (const s of this.subs) s.dispose()
    this.subs = []
    document.removeEventListener('keydown', this.onDocKey)
  }

  // ------------------------------------------------------------------ data

  /** Loads rows (all, or the ones just added); each row paints as soon as its `batch.item` comes. */
  private async loadRows(mrs: BatchMr[], refresh: boolean): Promise<void> {
    if (mrs.length === 0) return
    if (refresh) {
      this.refreshing = true
      this.renderTop()
    }
    try {
      const out = await request('batch.load', { id: this.id, mrs, ...(refresh ? { refresh: true } : {}) }, { timeoutMs: 180_000 })
      for (const item of out.items) this.items.set(itemKey(item.repo, item.number), item)
    } catch (error) {
      // The whole request failed (rows already posted keep their data): mark the rest.
      for (const p of mrs) {
        const key = itemKey(batchMrSlug(p), p.number)
        if (!this.items.has(key)) this.items.set(key, { repo: batchMrSlug(p), number: p.number, error: errorText(error) })
      }
    }
    this.refreshing = false
    if (this.disposed) return
    this.renderAll()
  }

  private async refreshAll(): Promise<void> {
    if (this.refreshing) return
    // Broken rows go back to skeletons; loaded ones keep showing until their new data comes.
    for (const [key, item] of this.items) if (!item.mr) this.items.delete(key)
    this.renderList()
    await this.loadRows(this.mrs, true)
  }

  private async retry(p: BatchMr): Promise<void> {
    this.items.delete(itemKey(batchMrSlug(p), p.number))
    this.renderList()
    await this.loadRows([p], true)
  }

  private async persist(): Promise<void> {
    try {
      const out = await request('batch.save', { id: this.id, mrs: this.mrs, title: this.title })
      this.mrs = out.mrs
      this.title = out.title
    } catch (error) {
      toast(t('batch.saveFailed', { error: errorText(error) }), 'error')
    }
  }

  private async addFromText(text: string): Promise<void> {
    const found = extractMrRefs(text, this.mrs[0]?.host)
    if (found.length === 0) {
      toast(t('open.invalid'), 'error')
      return
    }
    const have = new Set(this.mrs.map((p) => itemKey(batchMrSlug(p), p.number)))
    const fresh = cleanBatchMrs(found.map((f) => batchMrOf(f.ref, f.number))).filter((p) => !have.has(itemKey(batchMrSlug(p), p.number)))
    if (fresh.length === 0) {
      toast(t('batch.alreadyIn'), 'info')
      return
    }
    const room = MAX_BATCH_MRS - this.mrs.length
    if (room <= 0) {
      toast(t('batch.full', { max: MAX_BATCH_MRS }), 'error')
      return
    }
    const added = fresh.slice(0, room)
    this.mrs = [...this.mrs, ...added]
    this.addText = ''
    this.renderAll()
    toast(tn(added.length, 'batch.addedOne', 'batch.added'), 'success', undefined, 1800)
    await this.persist()
    await this.loadRows(added, false)
  }

  private async remove(p: BatchMr): Promise<void> {
    const key = itemKey(batchMrSlug(p), p.number)
    this.mrs = this.mrs.filter((x) => itemKey(batchMrSlug(x), x.number) !== key)
    if (this.repoFilter && !batchRepos(this.mrs).some((r) => r.toLowerCase() === this.repoFilter?.toLowerCase())) this.repoFilter = null
    this.renderAll()
    await this.persist()
  }

  private async openTab(p: BatchMr): Promise<void> {
    const mr = this.items.get(itemKey(batchMrSlug(p), p.number))?.mr
    try {
      const out = await request('mr.openEditor', {
        repo: batchMrSlug(p),
        number: p.number,
        prefer: 'repo',
        ...(mr ? { title: mr.title, url: mr.url } : {})
      })
      if (!out.opened) toast(out.reason ?? t('panel.tabFailed'), 'error')
    } catch (error) {
      toast(errorText(error), 'error')
    }
  }

  /** "Open all tabs (N)": the MRs on screen (the filters apply), one tab each. */
  private async openAllTabs(): Promise<void> {
    const visible = this.visible()
    if (visible.length === 0) return
    try {
      const out = await request('batch.open', { mrs: visible.map(wire), mode: 'tabs' }, { timeoutMs: 120_000 })
      if (!out.opened) toast(out.reason ?? t('panel.tabFailed'), 'error')
      else if (out.skipped) toast(t('batch.tabsCapped', { count: out.count, skipped: out.skipped }), 'info')
    } catch (error) {
      toast(errorText(error), 'error')
    }
  }

  private urlOf(p: BatchMr): string {
    return this.items.get(itemKey(batchMrSlug(p), p.number))?.mr?.url || mrWebUrl(batchMrSlug(p), p.number)
  }

  private visible(): BatchMr[] {
    return filterBatch(this.mrs, this.items, { filter: this.filter, repo: this.repoFilter, search: this.search })
  }

  private mentionFiles(): ChatFile[] {
    return this.mrs.map((p) => {
      const mr = this.items.get(itemKey(batchMrSlug(p), p.number))?.mr
      return {
        path: `${batchMrSlug(p)}!${p.number}`,
        status: 'mr',
        additions: mr?.additions ?? 0,
        deletions: mr?.deletions ?? 0,
        ...(mr ? { title: mr.title } : {})
      }
    })
  }

  // ------------------------------------------------------------------ in-place MR

  private openInPlace(p: BatchMr): void {
    this.mrView?.dispose()
    this.mrView = new MrView({
      repo: batchMrSlug(p),
      number: p.number,
      mode: 'editor',
      onBack: () => this.backToHub(),
      backLabel: t('batch.back', { n: this.mrs.length }),
      onOpenInTab: () => void this.openTab(p)
    })
    this.hub.hidden = true
    this.mrHost.hidden = false
    void this.mrView.mount(this.mrHost)
  }

  private backToHub(): void {
    this.mrView?.dispose()
    this.mrView = null
    this.mrHost.replaceChildren()
    this.mrHost.hidden = true
    this.hub.hidden = false
    this.renderAll()
  }

  // ------------------------------------------------------------------ layout

  private onResize(): void {
    const w = this.el.clientWidth
    if (!w || w === this.width) return
    this.width = w
    const compact = w < COMPACT_BELOW
    if (compact !== this.compact) {
      this.compact = compact
      this.renderAll()
    } else this.layout()
  }

  private chatWidth(): number {
    const max = Math.max(320, Math.round(this.width * 0.55))
    return Math.min(max, Math.max(300, this.prefs.chatWidth))
  }

  private layout(): void {
    this.hub.classList.toggle('compact', this.compact)
    const open = this.prefs.chatOpen
    this.hub.classList.toggle('chat-open', open)
    this.chatPane.classList.toggle('hidden', !open)
    this.resizer.classList.toggle('hidden', !open || this.compact)
    this.chatPane.style.width = this.compact ? '' : `${this.chatWidth()}px`
  }

  private toggleChat(open = !this.prefs.chatOpen): void {
    this.prefs.chatOpen = open
    void save(PREFS_KEY, this.prefs)
    this.layout()
    this.renderTop()
    if (open) this.chat.focus()
  }

  private wireResizer(): void {
    this.resizer.addEventListener('mousedown', (down: MouseEvent) => {
      down.preventDefault()
      const startX = down.clientX
      const startW = this.chatPane.getBoundingClientRect().width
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
      }
      window.addEventListener('mousemove', move)
      window.addEventListener('mouseup', up)
    })
  }

  private onDocKey = (e: KeyboardEvent): void => {
    // The MR view in place handles its own keys.
    if (this.mrView) return
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'j') {
      e.preventDefault()
      this.toggleChat()
    }
  }

  private queuePaint(): void {
    if (this.paintQueued) return
    this.paintQueued = true
    requestAnimationFrame(() => {
      this.paintQueued = false
      if (this.disposed || this.mrView) return
      this.renderTop()
      this.renderNav()
      this.renderList()
    })
  }

  // ------------------------------------------------------------------ render

  private renderAll(): void {
    this.layout()
    this.renderTop()
    this.renderNav()
    this.renderMain()
  }

  private titleEl(): HTMLElement {
    const n = this.mrs.length
    const fallback = tn(n, 'batch.titleOne', 'batch.title')
    if (this.editingTitle) {
      const input = h('input', { class: 'input bh-title-input', value: this.title ?? '', placeholder: fallback, 'aria-label': t('batch.renameAria'), maxlength: 200 }) as HTMLInputElement
      let done = false
      const finish = (keep: boolean) => {
        if (done) return
        done = true
        this.editingTitle = false
        replace(this.titleSlot)
        if (keep) {
          const next = input.value.trim() || null
          if (next !== this.title) {
            this.title = next
            void this.persist()
          }
        }
        this.renderTop()
      }
      input.addEventListener('keydown', (e: KeyboardEvent) => {
        if (e.key === 'Enter') finish(true)
        else if (e.key === 'Escape') finish(false)
      })
      input.addEventListener('blur', () => finish(true))
      requestAnimationFrame(() => {
        input.focus()
        input.select()
      })
      return input
    }
    return h(
      'button',
      {
        class: 'top-title bh-title',
        title: t('batch.renameTitle'),
        onClick: () => {
          this.editingTitle = true
          this.renderTop()
        }
      },
      this.title ? [this.title, h('span', { class: 'muted' }, ` · ${tn(n, 'batch.countOne', 'batch.count')}`)] : fallback
    )
  }

  private renderTop(): void {
    const c = batchCounts(this.mrs, this.items)
    const counter = (cls: string, ic: string, label: string, value: number, title: string) =>
      h('span', { class: `badge ${cls}`, title }, icon(ic, 11), this.compact ? null : label, h('b', null, String(value)))
    const visible = this.visible().length
    if (!this.editingTitle || !this.titleSlot.querySelector('input')) replace(this.titleSlot, this.titleEl())
    replace(
      this.statusSlot,
      c.loading > 0 || this.refreshing ? h('span', { class: 'spinner sm', title: t('batch.loading') }) : null,
      h(
        'div',
        { class: 'bh-counters' },
        counter('state-open-soft', 'mr', t('batch.open'), c.open, t('batch.openTitle')),
        counter('tone-success', 'check', t('batch.checks'), c.passing, t('batch.checksTitle')),
        counter('tone-failure', 'x', t('batch.failing'), c.failing, t('batch.failingTitle')),
        counter('state-merged-soft', 'merged', t('batch.merged'), c.merged, t('batch.mergedTitle'))
      )
    )
    replace(
      this.actionsSlot,
      h(
        'button',
        {
          class: 'btn btn-xs btn-ghost',
          title: t('batch.openAllTitle'),
          disabled: visible === 0,
          onClick: () => void this.openAllTabs()
        },
        icon('tab', 12),
        this.compact ? String(visible) : t('batch.openAll', { n: visible })
      ),
      h(
        'button',
        { class: 'icon-btn sm', title: t('batch.refreshAll'), 'aria-label': t('batch.refreshAll'), disabled: this.refreshing, onClick: () => void this.refreshAll() },
        icon('refresh', 14)
      ),
      this.themeBtn,
      h(
        'button',
        {
          class: `btn btn-sm agent-btn${this.prefs.chatOpen ? ' on' : ''}`,
          title: this.prefs.chatOpen ? t('mr.closeAgent') : t('mr.openAgent'),
          'aria-pressed': this.prefs.chatOpen ? 'true' : 'false',
          onClick: () => this.toggleChat()
        },
        icon('agent', 13),
        t('mr.agent')
      )
    )
  }

  private renderNav(): void {
    const c = batchCounts(this.mrs, this.items)
    const tab = (id: BatchFilter, label: string, count: number) =>
      h(
        'button',
        {
          class: `pill-tab${this.filter === id ? ' on' : ''}`,
          onClick: () => {
            this.filter = id
            this.renderNav()
            this.renderList()
            this.renderTop()
          }
        },
        label,
        h('span', { class: 'count' }, count)
      )
    replace(
      this.tabsSlot,
      h(
        'div',
        { class: 'pill-tabs', role: 'tablist' },
        tab('all', t('batch.filterAll'), c.total),
        tab('open', t('batch.filterOpen'), c.open),
        tab('failing', t('batch.filterFailing'), c.failing),
        tab('merged', t('batch.filterMerged'), c.merged)
      )
    )
    const repos = batchRepos(this.mrs)
    replace(
      this.reposSlot,
      repos.length > 1
        ? repos.map((r) =>
            repoChip(r, () => {
              this.repoFilter = this.repoFilter?.toLowerCase() === r.toLowerCase() ? null : r
              this.renderNav()
              this.renderList()
              this.renderTop()
            }, this.repoFilter?.toLowerCase() === r.toLowerCase())
          )
        : null
    )
    this.reposSlot.hidden = repos.length < 2
  }

  private addBar(): HTMLElement {
    const input = h('input', {
      class: 'input',
      value: this.addText,
      placeholder: t('batch.addPlaceholder'),
      'aria-label': t('batch.addPlaceholder'),
      spellcheck: 'false',
      autocomplete: 'off'
    }) as HTMLInputElement
    const btn = h('button', { class: 'btn btn-primary', type: 'button', disabled: !extractMrRefs(this.addText, this.mrs[0]?.host).length }, icon('plus', 12), t('batch.add')) as HTMLButtonElement
    pasteAsOneLine(input)
    input.addEventListener('input', () => {
      this.addText = input.value
      btn.disabled = extractMrRefs(this.addText, this.mrs[0]?.host).length === 0
    })
    input.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        void this.addFromText(input.value)
      }
    })
    btn.addEventListener('click', () => void this.addFromText(input.value))
    return h('div', { class: 'open-bar bh-add' }, h('div', { class: 'field' }, icon('plus', 14), input), btn)
  }

  private renderMain(): void {
    this.hintEl = h('button', { class: 'bh-hint', type: 'button', onClick: () => this.main.querySelector<HTMLInputElement>('.bh-add input')?.focus() }, icon('clipboard', 14), h('span', null, t('batch.hint')))
    replace(this.main, h('div', { class: 'bh-wrap' }, this.addBar(), this.listEl, this.hintEl))
    this.renderList()
  }

  private renderList(): void {
    // A short list leaves room to say how to add many MRs at once; a long one does not need it.
    if (this.hintEl) this.hintEl.hidden = this.mrs.length > HINT_UP_TO
    if (this.mrs.length === 0) {
      replace(this.listEl, h('div', { class: 'empty' }, icon('list', 22), h('div', null, t('batch.empty'))))
      return
    }
    const rows = this.visible()
    if (rows.length === 0) {
      replace(
        this.listEl,
        h(
          'div',
          { class: 'empty' },
          h('div', null, t('batch.noMatch')),
          h(
            'button',
            {
              class: 'btn btn-xs btn-ghost',
              style: 'margin-top:8px',
              onClick: () => {
                this.filter = 'all'
                this.repoFilter = null
                this.search = ''
                this.searchInput.value = ''
                this.renderNav()
                this.renderList()
                this.renderTop()
              }
            },
            t('batch.clearFilters')
          )
        )
      )
      return
    }
    replace(this.listEl, rows.map((p) => this.rowEl(p)))
  }

  private actions(p: BatchMr): HTMLElement {
    const stop = (fn: () => void) => (e: Event) => {
      e.stopPropagation()
      fn()
    }
    return h(
      'div',
      { class: 'bh-actions' },
      h('button', { class: 'icon-btn sm', title: t('common.openInTab'), 'aria-label': t('common.openInTab'), onClick: stop(() => void this.openTab(p)) }, icon('tab', 13)),
      h(
        'button',
        {
          class: 'icon-btn sm',
          title: t('mr.copyLinkTitle'),
          'aria-label': t('mr.copyLinkTitle'),
          onClick: stop(async () => {
            if (await copyText(this.urlOf(p))) toast(t('common.copied'), 'success', undefined, 1400)
            else toast(t('mr.copyFailed'), 'error')
          })
        },
        icon('link', 13)
      ),
      h('button', { class: 'icon-btn sm', title: t('common.openOnGitLab'), 'aria-label': t('common.openOnGitLab'), onClick: stop(() => void openExternal(this.urlOf(p))) }, icon('external', 13)),
      h('button', { class: 'icon-btn sm bh-remove', title: t('batch.remove'), 'aria-label': t('batch.remove'), onClick: stop(() => void this.remove(p)) }, icon('x', 13))
    )
  }

  private rowEl(p: BatchMr): HTMLElement {
    const slug = batchMrSlug(p)
    const item = this.items.get(itemKey(slug, p.number))
    const mr = item?.mr
    const open = () => this.openInPlace(p)
    const ref = h('span', { class: 'bh-num mono' }, `!${p.number}`)
    if (!item) {
      return h(
        'div',
        { class: 'bh-row loading', role: 'listitem', 'aria-busy': 'true' },
        h('span', { class: 'skeleton bh-sk-dot' }),
        repoChip(slug),
        ref,
        h('div', { class: 'bh-text' }, h('span', { class: 'skeleton', style: 'width:min(340px,60%);height:12px;display:block' }), h('span', { class: 'skeleton', style: 'width:120px;height:9px;display:block' })),
        this.actions(p)
      )
    }
    if (!mr) {
      return h(
        'div',
        { class: 'bh-row error', role: 'listitem' },
        icon('warning', 15, 'c-red'),
        repoChip(slug),
        ref,
        h('div', { class: 'bh-text' }, h('div', { class: 'bh-title-text c-red ellipsis', title: item.error ?? '' }, t('batch.rowFailed', { error: item.error ?? t('batch.unknown') }))),
        h('button', { class: 'btn btn-xs btn-ghost', onClick: () => void this.retry(p) }, icon('refresh', 11), t('common.retry')),
        this.actions(p)
      )
    }
    const checks = mr.checks.state === 'none' ? null : checksBadge(mr.checks)
    return h(
      'div',
      {
        class: 'bh-row',
        role: 'listitem',
        tabindex: 0,
        title: t('batch.rowTitle'),
        onClick: open,
        onKeyDown: (e: KeyboardEvent) => {
          if (e.key === 'Enter' && e.target === e.currentTarget) open()
        }
      },
      stateIcon(mr, 15),
      repoChip(slug),
      ref,
      h(
        'div',
        { class: 'bh-text' },
        h('div', { class: 'bh-title-text ellipsis', title: mr.title }, mr.title),
        h('div', { class: 'bh-meta' }, avatar(mr.author, 14), h('span', null, mr.author), h('span', { class: 'muted' }, '·'), h('span', { class: 'muted', title: mr.updatedAt }, relTime(mr.updatedAt)))
      ),
      // An open MR needs no state badge: the row icon already shows it.
      h('div', { class: 'bh-badges' }, mr.state === 'OPEN' && !mr.isDraft ? null : tag(stateBadge(mr), 'bh-state'), checks, tag(reviewBadge(mr.reviewDecision), 'bh-review')),
      stat(mr.additions, mr.deletions),
      this.actions(p)
    )
  }
}

function tag<T extends Element | null>(el: T, cls: string): T {
  el?.classList.add(cls)
  return el
}
