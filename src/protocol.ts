// The frame <-> worker contract, declared once: the panel, the custom editor and src/worker.ts
// all read it. Every GitLab and agent call happens in the worker; frames only ask it.

import type { BatchMr } from './shared/keys.ts'

export type { BatchMr }

export type MrState = 'OPEN' | 'CLOSED' | 'MERGED'
export type ListState = 'open' | 'closed' | 'all'
export type ReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'
export type DiffSide = 'LEFT' | 'RIGHT'
export type CheckStatus = 'success' | 'failure' | 'pending' | 'skipped' | 'neutral'
export type ChecksState = 'success' | 'failure' | 'pending' | 'none'
/** The project's `merge_method`: a merge commit, a rebase and then a merge commit, or fast-forward only. */
export type MergeStrategy = 'merge' | 'rebase_merge' | 'ff'
/** The project's `squash_option`. */
export type SquashOption = 'never' | 'always' | 'default_on' | 'default_off'
export type ReviewerState = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING'

export interface RepoOption {
  /** `host/group/project` (the namespace path may have several groups), what every request takes as `repo`. */
  slug: string
  label: string
  source: 'workspace' | 'project' | 'recent'
}

export interface WorkspaceInfo {
  id: string
  name: string
  path: string | null
  branch: string | null
  local: boolean
}

export interface RepoContext {
  /** The repo of the focused workspace, when its `origin` is on GitLab. */
  current: RepoOption | null
  workspace: WorkspaceInfo | null
  options: RepoOption[]
  /** Username `glab` is authenticated as, or null when unknown. */
  viewer: string | null
  /** Where a bare `group/project!12` lives: the `defaultHost` setting, else the focused workspace's remote. */
  defaultHost?: string
  glabError?: string
}

export interface CheckItem {
  name: string
  workflow?: string
  status: CheckStatus
  url?: string
}

export interface ChecksSummary {
  state: ChecksState
  total: number
  passed: number
  failed: number
  pending: number
  skipped: number
  items?: CheckItem[]
}

export interface MrSummary {
  /** The MR's `iid`: the number in its URL, unique inside one project. */
  number: number
  title: string
  author: string
  authorIsBot: boolean
  headRefName: string
  baseRefName: string
  isDraft: boolean
  state: MrState
  /** `APPROVED`, `CHANGES_REQUESTED` or '' */
  reviewDecision: string
  checks: ChecksSummary
  additions: number
  deletions: number
  updatedAt: string
  url: string
}

export interface IssueComment {
  id: string
  author: string
  body: string
  createdAt: string
  url?: string
}

export interface ReviewItem {
  id: string
  author: string
  state: string
  body: string
  submittedAt: string
}

export interface ThreadComment {
  id: string
  databaseId: number | null
  author: string
  body: string
  createdAt: string
  url?: string
}

export interface ReviewThread {
  id: string
  isResolved: boolean
  isOutdated: boolean
  path: string
  line: number | null
  originalLine: number | null
  startLine: number | null
  diffSide: DiffSide
  comments: ThreadComment[]
}

export interface FileStat {
  path: string
  additions: number
  deletions: number
  changeType: string
}

export interface MrCommit {
  oid: string
  /** First line of the message. */
  headline: string
  /** The rest of the message (may be empty). */
  body: string
  /** The git author name (never the email). */
  author: string
  date: string
}

/** What the project (and the MR) decide about merging, read from `GET projects/:id`. */
export interface MergeSettings {
  strategy: MergeStrategy
  squashOption: SquashOption
  /** The project deletes the source branch after merging (or the MR asked for it). */
  removeSourceBranch: boolean
}

export interface Reviewer {
  /** GitLab username. */
  login: string
  /** Latest review state, or PENDING when the review is requested and not given yet. */
  state: ReviewerState
}

export interface MrDetail extends MrSummary {
  body: string
  createdAt: string
  mergedAt: string | null
  closedAt: string | null
  headRefOid: string
  /** `diff_refs.base_sha`: the commit the MR's diff starts from. */
  baseRefOid: string
  changedFiles: number
  labels: string[]
  /** MERGEABLE, CONFLICTING or UNKNOWN (from `has_conflicts` and `detailed_merge_status`). */
  mergeable: string
  /** GitLab's `detailed_merge_status` as it is (`mergeable`, `need_rebase`, `ci_must_pass`...). */
  mergeStatus: string
  mergeSettings: MergeSettings
  commits: MrCommit[]
  reviewers: Reviewer[]
  comments: IssueComment[]
  reviews: ReviewItem[]
  threads: ReviewThread[]
  files: FileStat[]
  viewer: string | null
}

/** One file of the diff as the worker sends it; frames parse `patch` with `parsePatch`. */
export interface DiffFileWire {
  path: string
  oldPath: string
  status: 'added' | 'deleted' | 'modified' | 'renamed' | 'copied'
  binary: boolean
  additions: number
  deletions: number
  patch: string
  /** The patch was cut to fit a worker answer. */
  truncated?: boolean
}

/** An image a frame can show without network: a `data:` URL, or why not inline. */
export interface ImagePayload {
  /** `data:image/...;base64,...`, for an `<img src>` only (SVG is never put in the DOM). */
  dataUrl?: string
  mime?: string
  /** Raw bytes, or null when the server did not say. */
  sizeBytes: number | null
  /** Over the ~700 KB cap: offer to open it in the browser instead. */
  tooLarge?: boolean
  /** The picture's page in the browser. On its own (no `dataUrl`, not `tooLarge`) it means GitLab
   *  refused the worker (a lower role, an expired login): the frame shows a link, not an error. */
  openUrl?: string
}

/** One place a symbol may be declared, with a few lines around it. */
export interface DefinitionMatch {
  /** Repo-relative path. */
  path: string
  /** 1-based line of the declaration. */
  line: number
  /** Last line of `preview`. */
  endLine: number
  /** The lines around the declaration; the first is line `line - matchLineOffset`. */
  preview: string
  matchLineOffset: number
  /** `function`, `class`, `const`, `type`... or `usage` when no declaration was found. */
  kind: string
  /** Read from a local checkout (so "Open in Orca" can open it). */
  isLocal: boolean
}

export interface DefinitionResult {
  symbol: string
  matches: DefinitionMatch[]
  /** The local workspace the matches came from, if any (for `code.open`). */
  workspaceId: string | null
  source: 'local' | 'remote' | 'none'
  /** The commit remote matches were read at (for `code.file`); null for local ones. */
  sha?: string | null
}

export interface InlineCommentInput {
  path: string
  line: number
  side: DiffSide
  startLine?: number
  startSide?: DiffSide
  body: string
}

export interface PendingComment extends InlineCommentInput {
  id: string
  createdAt: number
}

export interface CodeSelection {
  path: string
  side: DiffSide
  startLine: number
  endLine: number
  code: string
  hunkHeader?: string
}

/** Context the user attached to a chat message: a whole changed file or some lines of it, or a
 *  local image or text file (pasted, dropped or picked with the paperclip). */
export interface ChatAttachment {
  kind: 'file' | 'lines' | 'image' | 'text'
  /** The file path; for an image or text file, its name. */
  path: string
  side?: DiffSide
  startLine?: number
  endLine?: number
  /** The exact code of the lines (or a hunk as diff text); for a text file, its content. */
  code?: string
  hunkHeader?: string
  /** An image's bytes as base64, without the `data:` prefix. */
  data?: string
  /** An image's type: image/png, image/jpeg, image/gif or image/webp. */
  mime?: string
  /** A small JPEG data URL of an image, for chips and the sent message. */
  thumb?: string
  /** A text file's original size in bytes (it may arrive cut). */
  size?: number
}

/** A local image or text file sent with a message, as the history keeps it (never the bytes). */
export interface ChatUpload {
  kind: 'image' | 'text'
  name: string
  thumb?: string
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  ts: number
  /** What the user attached, e.g. `src/a.ts:10-14`. */
  context?: string
  /** Images and text files the user attached. */
  uploads?: ChatUpload[]
  status?: 'done' | 'error' | 'cancelled'
  /** Which agent and model wrote an assistant message. */
  by?: AgentStamp
}

export interface ChatHistory {
  sessionId: string | null
  contextHeadOid: string | null
  /** The agent `sessionId` belongs to (older chats: Claude). */
  agent?: AgentId | null
  messages: ChatMessage[]
}

/** The agent CLIs the chat can run. */
export type AgentId = 'claude' | 'codex' | 'agy' | 'devin' | 'opencode'

export interface AgentInfo {
  id: AgentId
  label: string
  /** Its CLI was found on this host. */
  available: boolean
  path: string | null
  /** Effort levels it takes (empty: no effort setting). */
  efforts: string[]
  /** Keeps a CLI session between turns. */
  resumable: boolean
  error?: string
}

export interface AgentModel {
  id: string
  label: string
  /** Effort levels for this model (empty: none). */
  efforts: string[]
  defaultEffort?: string | null
  hint?: string
}

/** Agent, model and effort the user picked (null: the CLI's default). */
export interface AgentChoice {
  agent: AgentId
  model: string | null
  effort: string | null
}

export interface AgentStamp {
  agent: AgentId
  model: string | null
  effort: string | null
  /** e.g. `Claude · Opus (high)`. */
  label: string
}

export interface ChatRunStatus {
  runId: string
  key: string
  running: boolean
  text: string
  seq: number
  activity: string | null
}

export interface AgentWorkspace {
  workspaceId: string
  name: string
  branch: string | null
  /** The workspace is on the MR's head branch. */
  onHeadBranch: boolean
}

/** One row of the Batch Hub: the MR's summary, or why it did not load. */
export interface BatchItem {
  /** `host/group/project`. */
  repo: string
  number: number
  mr?: MrSummary
  error?: string
}

/** An MR as frames name it in requests. */
export interface MrRefWire {
  repo: string
  number: number
}

export interface OpenManyOutput {
  opened: boolean
  /** One MR opened directly, a Batch Hub, or one tab per MR. */
  kind: 'mr' | 'hub' | 'tabs'
  count: number
  /** MRs left out by the tab limit. */
  skipped?: number
  reason?: string
  noWorkspace?: boolean
  path?: string
  workspaceId?: string
}

declare module 'orca' {
  interface PluginRequests {
    /** A frame reports Orca's UI language (`orca.locale`), so the worker's notifications, errors
     *  and status bar text use it too. */
    'app.locale': { input: { locale: string }; output: { lang: 'en' | 'es' } }
    /** Focused workspace's repo, Orca's projects and recent repos. */
    'repo.context': { output: RepoContext }
    /** Remembers a repo the user picked or typed. */
    'repo.remember': { input: { repo: string }; output: { options: RepoOption[] } }
    'mr.list': {
      input: { repo: string; state: ListState; search?: string; limit?: number }
      output: { mrs: MrSummary[] }
    }
    'mr.get': { input: { repo: string; number: number }; output: MrDetail }
    /** Pages of the MR's diff (or of one of its commits), at most ~700 KB each; ask again with
     *  `cursor` until it is null. */
    'mr.diff': {
      input: { repo: string; number: number; cursor?: number; refresh?: boolean; commit?: string }
      output: { files: DiffFileWire[]; nextCursor: number | null; total: number }
    }
    /** A file's text at a commit (for expanding unchanged lines). */
    'mr.file': {
      input: { repo: string; path: string; ref: string }
      output: { text: string; truncated: boolean }
    }
    /** A picture from an MR body or comment, fetched by the worker (frames have no network).
     *  `repo` is the MR's `host/group/project`: it resolves a project-relative `/uploads/...` link
     *  and says which host may get the user's GitLab token. */
    'media.fetchImage': { input: { url: string; repo?: string }; output: ImagePayload }
    /** One side of a changed image file: `before` at the diff's base, `after` at its head. */
    'mr.imageDiff': {
      input: { repo: string; number: number; path: string; side: 'before' | 'after'; commit?: string }
      output: ImagePayload
    }
    /** Where a symbol under the cursor is declared: a local checkout first, else GitLab. */
    'code.definition': {
      input: {
        repo: string
        number: number
        /** The file the symbol was clicked in. */
        path: string
        symbol: string
        /** The clicked line, to read imports when the file is not local. */
        lineText?: string
        side?: DiffSide
        baseOid?: string
        headOid?: string
        commit?: string
      }
      output: DefinitionResult
    }
    /** Opens a file of a local workspace in an Orca editor tab, showing that workspace first. */
    'code.open': { input: { workspaceId: string; path: string }; output: { opened: boolean } }
    /** A whole file for the definition peek's Expand / Full file: from a listed local workspace
     *  (`workspaceId`), else from GitLab at `sha`. */
    'code.file': {
      input: { repo: string; path: string; workspaceId?: string; sha?: string }
      output: { text: string; truncated: boolean }
    }
    /** `PUT merge_requests/:iid/merge`; answers the MR as GitLab reports it afterwards. The commit
     *  `subject` and `body` are the squash commit's when `squash` is set, else the merge commit's;
     *  leave both out when the project's strategy makes no commit message. */
    'mr.merge': {
      input: {
        repo: string
        number: number
        squash: boolean
        deleteBranch?: boolean
        subject?: string
        body?: string
        /** Refuse to merge if the head moved past this commit; required. */
        headOid: string
      }
      output: { ok: true; mr: MrDetail | null }
    }
    /** Rebases the source branch onto the base and waits (up to a minute) for GitLab to finish. */
    'mr.rebase': {
      input: { repo: string; number: number }
      output: { ok: true; mr: MrDetail | null }
    }
    'mr.comment': {
      input: { repo: string; number: number; body: string }
      output: { ok: true; url: string | null }
    }
    'mr.inlineComment': {
      input: { repo: string; number: number; commitId: string; comment: InlineCommentInput }
      output: { ok: true; url: string | null }
    }
    /** Submits the pending comments and the verdict as one review. `expectedExistingDrafts` is how
     *  many drafts of their own the user saw on the MR (0 on the first try): when there are a
     *  different number now, nothing is written and the answer says how many there are (and
     *  `changed` when the user had agreed to another count); send again with that number to
     *  publish them too. APPROVE needs `commitId`. */
    'mr.review': {
      input: {
        repo: string
        number: number
        commitId: string
        event: ReviewEvent
        body: string
        comments: InlineCommentInput[]
        expectedExistingDrafts: number
      }
      output: { ok: true; url: string | null; state: string } | { ok: false; existingDrafts: number; changed?: true }
    }
    'mr.reply': {
      input: { repo: string; number: number; threadId: string; body: string }
      output: { ok: true; comment: ThreadComment | null }
    }
    'mr.resolve': {
      input: { repo: string; number: number; threadId: string; resolved: boolean }
      output: { ok: true; isResolved: boolean }
    }
    /** Writes the pointer file and opens the MR in a main editor tab. `prefer: 'repo'` puts the
     *  tab in a local workspace of the MR's repo when there is one (a pasted link); the default
     *  keeps the focused workspace. `noWorkspace` means Orca has no local workspace at all. */
    'mr.openEditor': {
      input: { repo: string; number: number; title?: string; url?: string; prefer?: 'repo' | 'focused' }
      output: { opened: boolean; reason?: string; path?: string; workspaceId?: string; noWorkspace?: boolean }
    }
    /** Reads the clipboard on the host and answers the MR link in it (never the raw text), or
     *  why there is none. */
    'clipboard.mrRef': { output: { mr: { repo: string; number: number } | null; mrs?: MrRefWire[]; reason?: string } }
    /** Opens several MRs: one directly, more as a Batch Hub or a tab each (`mode`, else the
     *  `multiMrBehavior` setting), where the `openLocation` setting says. */
    'batch.open': {
      input: { mrs: MrRefWire[]; mode?: 'auto' | 'hub' | 'tabs'; title?: string }
      output: OpenManyOutput
    }
    /** A group as last edited in its hub; the pointer file's MRs seed a group seen for the first time. */
    'batch.state': {
      input: { id: string; mrs: BatchMr[]; title?: string }
      output: { mrs: BatchMr[]; title: string | null }
    }
    /** Saves a group's MRs (added or removed in the hub) and title. */
    'batch.save': {
      input: { id: string; mrs: BatchMr[]; title?: string | null }
      output: { mrs: BatchMr[]; title: string | null }
    }
    /** Every MR's row, loaded a few at a time; each row is also posted as `batch.item`. */
    'batch.load': {
      input: { id: string; mrs: BatchMr[]; refresh?: boolean }
      output: { items: BatchItem[] }
    }
    'batch.chatHistory': { input: { id: string }; output: ChatHistory & { runningRunId: string | null } }
    /** The group chat: every MR's context, and the full diff of MRs mentioned as `group/project!n`
     *  file attachments. Streams as `chat.delta` / `chat.done` like an MR chat. */
    'batch.chatSend': {
      input: { id: string; mrs: BatchMr[]; text: string; attachments?: ChatAttachment[]; agent?: AgentChoice }
      output: { runId: string; key: string; message: ChatMessage; by: AgentStamp }
    }
    'batch.chatClear': { input: { id: string }; output: { ok: true } }
    /** The local workspace an agent would run in for this MR, if any. */
    'mr.agentWorkspace': {
      input: { repo: string; headRefName?: string }
      output: { workspace: AgentWorkspace | null }
    }
    'mr.launchAgent': {
      input: { repo: string; number: number; instructions?: string; agent?: AgentChoice }
      output: { terminalId: string; workspaceId: string; workspaceName: string; agent: AgentId | null; agentLabel: string }
    }
    'mr.focusTerminal': { input: { terminalId: string }; output: { focused: boolean } }
    /** Stored chat, plus the run still streaming for it (after a frame reload), if any. */
    'chat.history': {
      input: { repo: string; number: number }
      output: ChatHistory & { runningRunId: string | null }
    }
    'chat.send': {
      input: {
        repo: string
        number: number
        text: string
        attachments?: ChatAttachment[]
        selection?: CodeSelection
        agent?: AgentChoice
      }
      output: { runId: string; key: string; message: ChatMessage; by: AgentStamp }
    }
    /** Agent CLIs found on this host. */
    'chat.agents': { input: { refresh?: boolean }; output: { agents: AgentInfo[] } }
    /** Models (and their effort levels) an agent offers, asked of its CLI when it can list them. */
    'chat.models': {
      input: { agent: AgentId; refresh?: boolean }
      output: { agent: AgentId; models: AgentModel[]; efforts: string[]; source: 'cli' | 'builtin'; error?: string }
    }
    'chat.cancel': { input: { runId: string }; output: { ok: boolean } }
    'chat.status': { input: { runId: string }; output: ChatRunStatus | null }
    'chat.clear': { input: { repo: string; number: number }; output: { ok: true } }
  }
  interface PluginPanelEvents {
    /** Coalesced streaming text (and the tool the agent is using), every ~150 ms. */
    'chat.delta': { runId: string; key: string; seq: number; delta: string; activity?: string }
    'chat.done': { runId: string; key: string; message: ChatMessage; sessionId: string | null }
    'chat.error': { runId: string; key: string; error: string; message: ChatMessage | null }
    /** An MR a command could not open in a tab (no local workspace): the panel shows it. */
    'mr.open': { repo: string; number: number }
    /** One Batch Hub row as soon as it loaded (or failed). */
    'batch.item': { id: string; index: number; item: BatchItem }
  }
}
