# MR Review for Orca — design

Status: draft for approval, 2026-12-21. Public, generic plugin: nothing in this repo may name a private host, company, project, person or path (same rule as the board plugin).

## 1. Intent

Port [`OctavioSerpe/pr-review-plugin`](https://github.com/OctavioSerpe/pr-review-plugin) (MIT, v0.4.2, commit `91ecf06`) from GitHub pull requests to **GitLab merge requests**, keeping everything the README promises: Linear-style overview, split/unified diffs, inline images, recursive Cmd+Click Go to Definition, multi-line comments with suggestions, pending reviews, threads, merge, the multi-agent chat with one agent/model/effort picker, the Multi-MR Batch Hub with a cross-repo agent chat, and the quick actions (clipboard link, current-branch MR in the status bar). English and Spanish UI.

Why: the user reviews on GitLab, uses the official Orca (plugins, not a fork), and wants the same review experience without opening the browser.

## 2. Goals, non-goals, anti-goals

Goals
- Feature parity with the upstream README, expressed in GitLab terms (MR, `iid`, pipeline, discussion, approval).
- Works against any GitLab (SaaS or self-managed, Free tier / Community Edition included) through the user's own `glab` login. No token is ever stored by the plugin.
- Nested groups work (`group/sub/project`), as does a self-managed host.
- Upstream's security properties survive the port (section 8).

Non-goals (v1)
- GitHub support (the upstream plugin already covers it; no provider abstraction).
- Auto-merge when the pipeline succeeds, merge trains, child-pipeline (bridge) job trees, editing MR metadata (title, labels, reviewers), creating MRs.
- Premium-only features (multiple assignees, approval rules, code-owner views). They are feature-detected and hidden, never required.

Anti-goals (would be a failure even if it technically works)
- Hammering the API: a Batch Hub of N MRs must not cost N × many calls (self-managed instances rate-limit per user).
- A merge button that bypasses what the project allows (method, squash policy, required discussions, pipeline).
- Anything private baked into the code, docs, tests, fixtures or screenshots.

## 3. Constraints

- Orca >= 1.4.300 plugin API v1, `trusted-worker`, manifest in `orca-plugin.json`. Frames have no network; every GitLab and agent call happens in the worker.
- Installs from a folder: no `node_modules` in the shipped copy, under Orca's 2,000-file limit.
- All process calls are argv arrays, never a shell; request bodies go over stdin (`glab api --input -`); text is never parsed as a flag.
- MIT: keep the upstream `LICENSE` and add a NOTICE crediting Octavio Serpe. The copyright line for the new work is the user's to confirm.
- Code and docs in English; UI strings in English and Spanish through the existing i18n module. No private names in fixtures (use `gitlab.example.com`, `acme/web`).

## 4. Approaches considered

| | What | Trade-off |
|---|---|---|
| **A. Upstream base + GitLab data layer** (chosen) | Copy the repo at `91ecf06`; replace only what talks to GitHub; rename PR to MR everywhere user-visible. | Inherits ~25k lines of UI, diff, chat and definition code that already work and have tests. Diverges from upstream; merging later upstream changes will be manual. |
| B. From scratch, cherry-picking pieces | Rewrite, copying independent modules. | Cleaner, but re-creates the ~70% that is host-agnostic. |
| C. One plugin, two providers | Provider interface for GitHub and GitLab. | Forces an abstraction nobody asked for; GitHub is already served upstream. |

The user picked A.

## 5. What changes and what does not

Host-agnostic, kept as is apart from wording: `ui/*` (diffView, highlight, markdown, chatView, agentBar, batchView, definitionView, fileIcons, theme, styles), `shared/diff.ts`, `worker/agents.ts`, `worker/streams.ts`, `worker/chat.ts` (prompt text only), `worker/definition.ts` (resolver; its remote reader is re-pointed), the agent picker and attachments.

GitHub-bound, rewritten: `worker/github.ts` becomes `worker/gitlab.ts`; `worker/checks.ts`; `worker/batch.ts` (load and prompt); `worker/quick.ts`; `worker/media.ts` (token and host rules); `worker/repos.ts` (remote parsing); `shared/keys.ts` (identity, link parsing, file names); `protocol.ts` (types and requests renamed); `worker.ts` wiring; `ui/review.ts` (suggestion syntax, merge defaults); `i18n.ts` strings; manifest and README.

## 6. Design

### 6.1 Identity and links
`RepoRef` becomes `{ host, path }` where `path` is the full namespace path with two or more segments (nested groups allowed). The project id in API calls is the URL-encoded path. MR number is the `iid`.
- Accepted inputs: `https://host/<path>/-/merge_requests/N` (with `/diffs`, `/commits`, `#note_123` and other suffixes), `<path>!N`, `host/<path>!N`, and https/ssh git remotes.
- There is no hard-coded default host. A bare `<path>!N` uses the setting `defaultHost`, else the host of the focused workspace's remote.
- Refs are validated so a value can never read as a flag (upstream's rule, kept for every segment).
- Pointer files: `.orca-mr-review/<host>__<path with / as __>__mr-<iid>.mr-review.json` (editor extension `.mr-review.json`); the directory is added to `.git/info/exclude` as upstream does.

### 6.2 Data layer (REST unless noted; all through `glab api --hostname <host>`)
Endpoints marked ✔ were checked read-only against a self-managed GitLab 18.8 Community Edition.

| Need | Upstream | GitLab |
|---|---|---|
| Viewer login | `gh api user` | `GET /user` → `username` ✔ |
| List MRs | `gh pr list` | `GET /projects/:id/merge_requests?state=opened\|closed\|merged\|all&search=` ✔ |
| Row data for lists and the Batch Hub | one `gh pr view` per PR | one GraphQL call per project (`project.mergeRequests(iids:)`) ✔: `draft`, `headPipeline{status}`, `approved`, `reviewers{nodes{mergeRequestInteraction{reviewState}}}`, `diffStatsSummary{additions deletions fileCount}`. The REST list has `changes_count` but no line counts. If a host lacks these fields, rows show the file count only (no `+/-`). |
| MR detail | `gh pr view --json …` | `GET …/merge_requests/:iid` ✔ (`diff_refs`, `head_pipeline`, `detailed_merge_status`, `has_conflicts`, `draft`, `labels`, `squash`, `changes_count`) |
| Diff | `gh pr diff` | `GET …/merge_requests/:iid/diffs?per_page=100`, paginated by `X-Next-Page` ✔; each file has `diff` (hunks only), `old_path`, `new_path`, `new_file`, `deleted_file`, `renamed_file`, `too_large`, `collapsed`, `generated_file`. The worker prepends a `diff --git` header so `shared/diff.ts` is reused. Flagged files show "diff too large" with an open-in-browser action. |
| One commit's diff | `commits/:sha` diff | `GET …/repository/commits/:sha/diff` ✔ (same shape) |
| Commits | GraphQL commits | `GET …/merge_requests/:iid/commits` ✔ (`title`, `message`, `author_name`, `committed_date`; body = message minus title; never the email) |
| File at a commit | contents API | `GET …/repository/files/:path/raw?ref=` ✔; JSON variant for size and base64 |
| Merge base | compare API | `diff_refs.base_sha` ✔ (no extra call); a commit's parent = `parent_ids[0]` ✔ |
| Code search (Go to Definition fallback) | `search/code` | `GET …/search?scope=blobs&search=` ✔ returns `path`, `startline`, `data`, `ref`; the `ref` parameter is accepted. Treat results as default-branch hits: the worker then reads the file at the MR head and drops the hit if the symbol is not there. |
| Threads | GraphQL `reviewThreads` | `GET …/merge_requests/:iid/discussions` ✔ |
| Reply / resolve | GraphQL mutations | `POST …/discussions/:id/notes`; `PUT …/discussions/:id?resolved=true\|false` |
| Conversation comment | `gh pr comment` | `POST …/merge_requests/:iid/notes` |
| Pipeline checks | `statusCheckRollup` | `head_pipeline` ✔; jobs on demand: `GET …/pipelines/:id/jobs` ✔ |
| Current branch MR | `gh pr view <branch>` | `GET …/merge_requests?source_branch=<b>&state=opened` ✔ |

### 6.3 Threads, positions and outdated
- A discussion maps to a thread: `isResolved` from `notes[0].resolved`; `path` from `position.new_path` (or `old_path` when only an old line exists); side `RIGHT` when `new_line` is set, else `LEFT`; ranges from `position.line_range`.
- `isOutdated`: GitLab has no flag in REST. Comparing `position.head_sha` with the MR's current `head_sha` is **not usable**: on a real project it flagged 11 of 13 positioned threads, because any later push changes the SHA. Rule instead: a thread is outdated only when its anchor cannot be placed in the current diff (the file or the line is no longer inside a current hunk); otherwise it is shown at its position. Outdated threads go to their own group with the original code context. The exact anchoring test is the builder's (section 9, item 3).
- Individual notes without `position` are conversation comments; system notes are hidden from the conversation. GitLab has no "review" events: the review list is derived from approval events and review-summary notes, or dropped from the overview if it adds nothing.
- Creating an inline comment needs the SHA triple (`base_sha`, `start_sha`, `head_sha`) and, for ranges, a `line_code` for `start` and `end` (`<sha1(path)>_<old_line>_<new_line>`, both numbers, 0 where absent). The worker refetches `diff_refs` at submit time and refuses if the head moved past the commit the user was looking at (the equivalent of upstream's `--match-head-commit`).

### 6.4 Reviews
Pending comments stay in plugin storage as upstream does. On submit the worker creates `draft_notes` (with positions) and calls `bulk_publish`, so the batch notifies once. `bulk_publish` publishes *every* draft the user has on that MR, so:
- Before creating anything the worker lists the user's existing drafts. If there are drafts the plugin did not create, the submit dialog says "N existing drafts will be published too" and asks to continue or cancel.
- The worker remembers the ids it created; if creation fails midway it deletes those and reports the error, leaving no orphan drafts.

Event mapping:
- `COMMENT` → publish.
- `APPROVE` → publish, then `POST …/approve` with `sha` (Free tier allows MR approval; project approval *rules* do not exist and `approval_state` is 404 — treat as absent).
- `REQUEST_CHANGES` → shown only if the instance supports a reviewer "requested changes" state (probe once per host: GraphQL reviewer state mutation). Otherwise the option is hidden. *Verify on the target instance; the plan decides the mutation.*
- Reviewer list: `reviewers` plus reviewer state via GraphQL (`mergeRequestInteraction.reviewState`); no "team" reviewers (drop `kind: 'team'`).
- `reviewDecision`: `APPROVED` when approved, `CHANGES_REQUESTED` when any reviewer requested changes, else empty.

Suggestions use GitLab syntax: for a comment on line L covering `n` extra lines above, the block is ` ```suggestion:-n+0 `. Only on new-side (added or context) lines. Mini-diff rendering is kept; it reads the block, not a GitHub API object.

### 6.5 Merge
The project decides the strategy (`merge_method`: merge, rebase-merge, fast-forward) and squash policy (`squash_option`: never, always, default on/off); read both from `GET /projects/:id`. The merge form therefore offers:
- **Merge** (label follows the project's method) with a **Squash commits** checkbox (hidden if `never`, forced on if `always`), editable commit title and message, **Delete source branch**.
- A separate **Rebase** action (`PUT …/rebase`, then poll `rebase_in_progress`), shown when `detailed_merge_status` says `need_rebase`.
- Request: `PUT …/merge` with `sha` (head guard), `squash`, `squash_commit_message`, `merge_commit_message`, `should_remove_source_branch`.
- The button is disabled with the reason from `detailed_merge_status` (not mergeable, pipeline must pass, discussions not resolved, draft, conflict, blocked, not approved). No force, no auto-merge.
- `MergeMethod` in the protocol is replaced by `{ squash: boolean }` plus a `rebase` request.

### 6.6 Checks
`ChecksSummary` is built from the pipeline: list rows and the hub use only `head_pipeline.status` (one cheap call); the detail view loads jobs. Job status mapping: `success` → success; `failed` → failure (`allow_failure` → neutral); `running`, `pending`, `created`, `preparing`, `waiting_for_resource`, `scheduled` → pending; `manual` → neutral; `canceled`, `skipped` → skipped. Job `stage` replaces upstream's `workflow` label.

### 6.7 Images
Description and note Markdown use project-relative `/uploads/<secret>/<file>` links. A direct GET of that page URL with a personal token is **redirected to the sign-in page** (✔ checked), so it cannot be used. The API route `GET /api/v4/projects/:id/uploads/:secret/:filename` returns the bytes with the token (✔ 200, as Maintainer; it answers `application/octet-stream`, so the worker sniffs the type from the bytes). The worker fetches through that route itself, with the user's token, only to the configured host over https, never forwarded on a redirect, ≤ ~700 KB, SVG shown only as a picture (upstream's rules, kept). Token source: `glab config get token --host <host>` (✔ returns a token). When the route answers 401, 403 or 404 (a lower role), the image shows as a link that opens in the browser. Before/After image diffs read both blobs through the files API.

### 6.8 Batch Hub and quick actions
- Link extraction handles nested paths and `!N`; limits unchanged (50 MRs per group, 10 tabs at once).
- Rows load through the per-project GraphQL call (6.2), grouped by project, at most 4 requests in flight (upstream's cap). One failing project shows an error row with Retry.
- Clipboard command, status bar item and shortcuts keep their ids (renamed `mr-review.*`) and keybindings.

### 6.9 Agent chat
Prompts say "GitLab merge request", name MRs as `<path>!<iid>`, and tell the agent to use `glab mr view <iid> --repo <path> --comments` and `glab mr diff <iid> --repo <path>`, and `glab mr checkout` for "Launch agent in workspace". Chat keys, history storage and attachments are unchanged except for the renamed key shape. Agent CLIs stay read-only as upstream; opencode is the fifth (plan agent plus a permission config in `OPENCODE_CONFIG_CONTENT`), and on Windows a Volta, npm or pnpm install of codex or opencode is traced from its `.cmd` shim to the real `.exe` by a bounded search.

### 6.10 Settings and manifest
Plugin id `mr-review`, name "MR Review", panel and editor ids renamed. Settings: `glabPath` (replaces `ghPath`), `defaultHost`, `claudePath`, `codexPath`, `opencodePath`, `chatModel`, `openLocation`, `multiMrBehavior`, launch-agent choice. README, cover and screenshots are regenerated from fake data (acme repos); upstream's images are not shipped.

## 7. Delivery order (all in scope, built as vertical slices)

1. Skeleton: copy at `91ecf06`, rename, identity and link parsing, `glab` runner, MR list and detail read-only, diff view.
2. Threads, conversation comments, inline comments, pending reviews, publish, approve, reply and resolve.
3. Pipelines and checks, merge and rebase.
4. Agent chat and picker (mostly renames and prompts).
5. Go to Definition (remote reader) and images (uploads, before/after).
6. Batch Hub and its chat, clipboard, status bar, current-branch MR.

Each slice ports the upstream tests that cover it, against a fake `glab` runner (upstream already injects the runner) with GitLab-shaped fixtures; no test writes to a real instance. End-to-end checks in a real Orca against a real GitLab are done by the user from a manual checklist (`docs/manual-test.md`).

## 8. Security carried over
argv arrays only; bodies on stdin; refs validated; token read only for image fetches, sent only to the configured host over https and never on a redirect; SVG never inline; worker is the only network surface; agent CLIs run read-only; chat attachments in a private temp folder removed after a day.

## 9. Unknowns and how each is handled

Checked read-only against a self-managed 18.8 Community Edition: GraphQL row fields (6.2), code search (6.2), uploads (6.7), and why `head_sha` cannot mark a thread outdated (6.3). What is left cannot be settled without writing to a real MR, and writes to a real instance are done by the user, on a throwaway MR, from `docs/manual-test.md`. The builder therefore ships each of these as **runtime detection with a fallback**, not as a gate:

1. **Reviewer "requested changes"** (6.4): probe once per host; if unsupported, the option is hidden and the reviewer list shows approved / pending only. GraphQL introspection answered nothing on the tested instance, so the mutation name has to come from the instance's own help pages.
2. **`line_code` for ranges** (6.3): if GitLab rejects a range that mixes added and deleted lines, multi-line comments are limited to lines of the same kind and the UI says why.
3. **Outdated anchoring test** (6.3): the builder defines it; a thread that cannot be anchored goes to the outdated group, never silently dropped.
4. **Draft notes with positions** (6.4): first real submit is on the manual checklist; the failure path (delete created drafts) has a unit test with the fake runner.

Supported GitLab versions: tested on 18.8; best effort from 17.0 (draft notes, `/diffs`, `detailed_merge_status` and the GraphQL fields above exist there); older versions are not supported and the plugin says so when a call it depends on is missing.

Definition of done for the first release: all six slices working against the fake runner and the upstream tests ported; `docs/manual-test.md` written; README with placeholders for images (real captures are added by the user from a running Orca); LICENSE keeps the upstream line, NOTICE credits upstream, and the copyright line for the new work stays `TODO` until the user confirms it.

## 10. Left to the builder
Exact module split inside `worker/gitlab.ts`, GraphQL query text, cache TTLs, pagination limits, wording of Spanish strings, fixture content, README prose, whether to keep upstream's `types/node-shim.d.ts`.
