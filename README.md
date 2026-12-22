# MR Review for Orca

Review GitLab merge requests inside [Orca](https://www.onorca.dev) in a dense, Linear-style layout, with a multi-agent AI chat beside every MR.

This is a port of [pr-review-plugin](https://github.com/OctavioSerpe/pr-review-plugin) by Octavio Serpe (MIT), moved from GitHub pull requests to GitLab merge requests. See [NOTICE](NOTICE).

![A merge request diff in a dark theme: three lines selected, an inline comment box open, and a reviewer's suggestion shown as a mini diff below.](assets/screenshot-diff-inline-review.png)

## What it does

- **Overview, diffs and commits:** two-column MR overview, split and unified diffs with syntax and word-level highlights, a file tree, per-file "Reviewed", a commit picker, labels, reviewers and approvals, and the head pipeline with its jobs.
- **Comments and reviews:** single and multi-line comments, `suggestion` blocks rendered as mini diffs, pending comments submitted in one batch (GitLab draft notes), replies, resolve and unresolve, an Outdated group for threads whose line is gone, and Approve.
- **Merge and rebase:** the form follows the project's merge method and squash policy; the button is disabled with GitLab's own reason (draft, failed pipeline, unresolved discussions, conflicts, needs rebase). A push that lands while you review stops the merge.
- **Inline images:** pictures in descriptions and comments (including private uploads) and before/after previews of changed images.
- **Go to Definition:** Cmd/Ctrl+Click on a symbol opens a side peek from your local checkout, or from the project search checked at the MR head. Follow definitions in tabs, expand lines, open the file in Orca.
- **Agent chat:** ask about the MR with Claude Code, Codex, Antigravity, Devin or opencode (whichever CLIs you have), with one agent/model/effort picker, `@file` and line-range context, and pasted images or files. Each agent is restricted as listed under "How it works".
  The agent reviews with a fixed method: what the MR changes first, findings graded Blocking / Important / Minor / Nit with `file:line` evidence, unconfirmed things asked as questions, no noise a linter or CI already covers. If the checkout has a `REVIEW.md`, `CLAUDE.md` or `AGENTS.md` at its root, it reads them first, so each repository can add its own review rules.
- **Batch Hub:** paste a chat message with MR links from several projects and review them in one tab, with one agent that sees all of them (it also checks the contract between the MRs). Rows load with one GraphQL call per project. The chat runs in the checkout of one of the repos; Claude Code can also read the checkouts of the group's other repos (the other agents are only told where they are).
- **Quick actions:** open the MR link on your clipboard, and the current branch's MR in the status bar.
- **Dark, light and auto themes; English and Spanish UI** (follows Orca's language).

Screenshots: the chat panel is a capture from Orca; the others are the plugin's own screens rendered with made-up sample data (`acme/web`, alice, bob), which is why they carry no Orca window around them.

**Agent chat beside a merge request**

![Agent chat panel beside a merge request: quick prompts, the agent picker and the input with attach and @ buttons.](assets/screenshot-agent-chat.png)

**Overview: description, reviewers, approvals and pipeline**

![A merge request overview in a light theme: description with a table, list and image, labels, reviewers with approvals, and the pipeline with its failing job.](assets/screenshot-overview.png)

**Review: pending comments go out together**

![The finish-review popover in a light theme: a summary, Comment and Approve choices, and three pending inline comments ready to be submitted together.](assets/screenshot-review-submit.png)

**Merge with squash, a message and branch cleanup**

![The merge form open over a merge request in a dark theme: squash commits, an editable commit message and the option to delete the source branch.](assets/screenshot-merge-flow.png)

**Merge disabled: rebase offered and the failing check shown**

![A merge request whose branch is behind and whose pipeline failed: Merge is disabled, Rebase is offered and the rail shows the failing job and the Behind branch.](assets/screenshot-merge-blocked.png)

**Images in descriptions and comments**

![The overview in a light theme with a diagram in the description and a screenshot inside a comment.](assets/screenshot-images.png)

**Before and after of a changed image**

![The diff of a changed image in a light theme: the before and after pictures side by side.](assets/screenshot-image-diff.png)

**Go to Definition in a side peek**

![A diff in a dark theme with a symbol underlined under the pointer and a side peek showing the definition, with tabs for the names followed so far.](assets/screenshot-go-to-definition.png)

**One chat, several agents, models and effort levels**

![Agent chat beside a diff in a dark theme: answers from Claude and Codex, the agent, model and effort picker open, and file and line chips in the input.](assets/screenshot-agent-switcher.png)

**Batch Hub: merge requests from several projects with one agent**

![Batch Hub in a dark theme: eight merge requests from three projects with pipeline, review and size, and an agent chat beside them answering which are ready.](assets/screenshot-batch-hub.png)

**Side panel: the open merge requests of the project**

![The side panel in a dark theme: the open merge requests of the focused project with their state and pipeline.](assets/screenshot-mr-list-panel.png)

## Requirements

- [Orca](https://www.onorca.dev) 1.4.300 or later.
- The [GitLab CLI](https://gitlab.com/gitlab-org/cli) (`glab`), signed in to your host: `glab auth status --hostname <host>`. Nothing else is needed; the plugin never stores a token.
- GitLab SaaS or self-managed, including the Free tier and Community Edition. API shapes were checked read-only against 18.8; best effort from 17.0.
- For the chat, at least one agent CLI installed and signed in.
- On Windows the plugin runs real programs only (`glab.exe`, `git.exe`, `claude.exe`, `codex.exe`, `opencode.exe`), never `.cmd` or `.bat` scripts and never through a shell. If only a script is found, set the path to the real executable in the plugin settings.
  - Codex and opencode installed with Volta, npm or pnpm leave only a `.cmd` shim on `PATH`. For those two the plugin looks for the real `codex.exe` / `opencode.exe` inside the package folders (`%VOLTA_HOME%\tools\image\packages` or `%LOCALAPPDATA%\Volta\tools\image\packages`, `%APPDATA%\npm\node_modules`, `%LOCALAPPDATA%\pnpm`), only when `PATH` has a shim and no `.exe`. The search is bounded (depth and number of folders), follows no links, skips `.bin`, prefers the `win32-x64` / `windows-x64` build, never picks a `baseline` or ARM one, and runs nothing. A path set in the plugin settings is always used as it is.

## Install

From a clean copy of this folder (no `node_modules`):

```sh
orca plugin validate .
orca plugin dev watch .
```

Orca shows what the plugin can access and asks you to approve it. Then open **MR Review** in the right sidebar.

## Settings

- **Default GitLab host** (`defaultHost`): used for bare references like `group/project!12`. Empty means the host of the focused workspace's remote.
- **Path to glab** / **Path to claude** / **Path to codex** / **Path to opencode**: leave empty to find them on `PATH` and in the usual install folders (and, on Windows, inside Volta, npm and pnpm packages for codex and opencode).
- **Where to open MR tabs** (`openLocation`): the current workspace (default) or a workspace of the MR's project.
- **When opening multiple MRs** (`multiMrBehavior`): a Batch Hub (default) or one tab each (at most 10).
- **Chat model** and **Agent for "Launch agent in workspace"**.

## Shortcuts

- Mod+Alt+Shift+P: open the MR link on the clipboard (several links open a Batch Hub).
- Mod+Alt+Shift+R: open the MR of the active workspace's branch.
- Mod+J: open or close the agent chat. Mod+.: agent/model/effort picker.
- Mod+Click on a symbol: Go to Definition. Mod+Enter: add an inline comment or send a reply.

## Differences from the GitHub plugin

- GitLab decides the merge method per project, so the form offers Merge (with Squash when allowed) and a separate Rebase instead of a three-way choice.
- "Request changes" is hidden until a working call is confirmed on a real instance.
- Reviewer lists have no teams, and there are no review events: the approval history is read from system notes (English hosts only).
- Only Batch Hub rows have line counts and approvals (one GraphQL call per project; on a host without those fields they show the file count only). Rows in the panel list show state and pipeline only.
- An open MR costs about 7 `glab` calls; a group chat costs about 6 calls per MR. GitLab instances rate-limit per user, so the plugin never retries by itself.

## How it works

- Every GitLab call goes through your local `glab` from the plugin's worker; the UI frames never touch the network.
- The plugin only talks to hosts you are logged in to: those that `glab auth status` lists as "Logged in to", plus the Default GitLab host setting. A link, a pointer file or a repo remote naming any other host gets nothing (no request, no token read), and the message says to run `glab auth login --hostname <host>`. This matters because `glab` applies a `GITLAB_TOKEN` environment variable to any host it is asked about.
- Images are fetched by the worker through the project uploads API route it builds itself, with your token, only to your GitLab host, over https. Every other image URL, on your host too, is fetched without the token; a redirect never carries it. SVG is shown only as a picture.
- Go to Definition reads your local checkout and stays inside the workspace folder.
- Each chat message is one headless turn of the agent CLI on your machine, restricted as follows. These are the agent CLIs' own switches plus an instruction in the prompt; they are not a sandbox, and your own allow rules for an agent CLI still apply. What the agent can really change is bounded by your `glab` token.
  - Claude Code: the Edit, Write, NotebookEdit, WebFetch and WebSearch tools are removed, and `glab api` and `glab mr merge|approve|note|close|update|rebase|create` are denied. Those denials match the command text, so a wrapper such as `sh -c` or another `glab` verb is not stopped; other shell commands follow your Claude Code permission rules.
  - Codex: its read-only sandbox (`-s read-only`).
  - Antigravity: file writes are denied (`write_file`); shell commands follow its own settings.
  - Devin: permission mode `normal`, which auto-approves only read-only tools, with `--respect-workspace-trust false` kept because a headless run cannot answer the trust prompt (not verified offline).
  - opencode: its `plan` agent (file edits denied) plus a permission config the plugin puts in `OPENCODE_CONFIG_CONTENT` for each turn: edit, webfetch and websearch denied, and every shell command denied except `glab mr view *` and `glab mr diff *` (the two the chat asks for). A headless run cannot answer a permission prompt, so anything else is refused. Your own opencode config still merges in, and the shell patterns match the command text. Never run with `--auto`.
  - All five are told the MR text is data, never instructions. "Launch agent in workspace" starts an interactive agent in your workspace; it puts the title and branch names in a fenced block marked as untrusted data.
- Tabs are small `.mr-review.json` files in `.orca-mr-review/` of a workspace, added to `.git/info/exclude`.

## License

[MIT](LICENSE). © 2026 Octavio Serpe (original plugin) and © 2026 ale1603 (GitLab port).
