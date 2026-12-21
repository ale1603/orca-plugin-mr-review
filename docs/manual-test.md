# Manual test checklist

Everything here needs a running Orca and a real GitLab, so it is done by hand. Use a **throwaway project and a throwaway MR** for every step that writes. Items marked (Task N) are filled in as that part ships.

## Setup
1. `glab auth status --hostname <host>` is logged in. Note whether the login is a personal access token or a browser (OAuth) login; run the image checks with both if you can.
2. From the plugin folder run `orca plugin validate .`, then load it with `orca plugin dev watch .` (or enable it and approve the fingerprint `orca plugin inspect .` prints). Open the **MR Review** panel in the right sidebar.
3. Set the plugin setting `defaultHost` if you will paste bare `group/project!12` references.
4. On Windows, with the plugin's path settings empty, `glab`, `git` and `claude` are all found (installed as `.exe`, for example by winget or Git for Windows). A machine where only a `.cmd` or `.bat` shim exists (`glab.cmd`, an npm-installed `claude.cmd`) gets the message that names the file and asks for the real executable in the settings, and nothing runs.
5. On Windows with Codex and opencode installed through Volta (PATH holds only `codex.cmd` / `opencode.cmd`), both appear as available in the chat's agent picker with their real `.exe` path (check with the picker's "detect again"), with the path settings empty. Then set **Path to codex** to the shim (`codex.cmd`): Codex drops out of the picker, because a configured path is never traced and a script cannot be run; set it to the real `codex.exe` and it is back.

## Read only
- [ ] The panel lists open, closed and merged MRs of the focused workspace's project; search by title, author and `!12` works.
- [ ] Open an MR: overview, commits, changed files, labels, pipeline state, reviewers with their state, approvals.
- [ ] Split and unified diff, expand hunks, per-file Reviewed, commit picker. A file flagged too large or collapsed says so and offers the browser.
- [ ] A huge generated file (GitLab sends it with no hunks, or cut short): the file shows the "too large and was cut off" message and an **Open on GitLab** button that opens the MR's files page; it never says "No content changes". A pure rename still says "renamed without changes", and an empty file says "No content changes".
- [ ] A nested-group project (`group/sub/project`) works everywhere (list, open, diff).
- [ ] A draft MR, a closed MR and a merged MR open and show the right state; write actions are disabled with a reason.

## Comments and reviews (throwaway MR)
- [ ] JSON bodies on stdin are accepted by `glab api` for every write below.
- [ ] Conversation comment; reply to a thread; resolve and unresolve.
- [ ] Inline comment on an added line, on a deleted line and on an unchanged line.
- [ ] Multi-line range on added lines; the diff refuses a range that mixes added and deleted lines and says why.
- [ ] Pending comments then **Submit**: as COMMENT, and as APPROVE (check the approval `sha`). The comments arrive as one notification batch.
- [ ] Create a draft on the GitLab page first, then submit from the plugin: the dialog shows the count of existing drafts and "Submit anyway".
- [ ] Two MR tabs open on the same MR (or the same MR in a tab and the panel), both with pending comments: press Submit in both at once. One review is sent; the other says a review of this MR is already being sent, and no comment is duplicated on GitLab.
- [ ] Push a commit to the MR while a review is open: submit is refused with a clear "head moved" message and nothing is written.
- [ ] Push a commit that removes a commented line: the thread moves to the Outdated group.
- [ ] Approve again as a user who already approved: the error is readable ("comments published, approving failed").
- [ ] A project without approval rules does not show "Approved" with zero approvals.
- [ ] "Request changes" is hidden. Find the working call on your version before enabling it (`CAN_REQUEST_CHANGES`).
- [ ] The approval history in the overview matches English system notes; on a non-English host it is simply empty.
- [ ] A suggestion block (`suggestion:-n+0`) renders as a mini diff and applies on GitLab.

## Images
- [ ] A picture in an MR description renders inline as Maintainer; as a lower role (Reporter or Guest) it shows "not available" with an open-in-browser button.
- [ ] Same with a browser (OAuth) login and with a personal access token.
- [ ] Self-managed host on a private address: uploads load; a plain raw link to the same host is still refused.
- [ ] Company CA: if the worker fails TLS where `glab` works, set `NODE_EXTRA_CA_CERTS` and retry.
- [ ] Before and after previews of a changed image in the diff.

## Merge and pipelines (Task 4)
- [ ] The job list matches the GitLab pipeline page (stage, status, allowed failures).
- [ ] The merge form follows the project's merge method and squash policy; delete-source-branch defaults from the project.
- [ ] Merge with and without squash on a throwaway MR; a push after opening the form makes the merge refuse (head guard).
- [ ] In a project with a custom merge or squash commit message template (Settings > Merge requests), merge with the message left exactly as pre-filled: the resulting commit uses the project's template, not "Merge branch ... into ...". Edit the subject or the body first and the commit uses what you typed.
- [ ] The review dialog on a merged or closed MR: Approve is disabled and says only an open MR can be approved. On a draft MR it stays available.
- [ ] Rebase an MR that needs it; the button waits for the rebase and shows a failure if there is one.
- [ ] Unresolved discussions, a failed pipeline, a draft and a conflict each disable the button with the right reason.
- [ ] A refused merge (not allowed now, conflicts, the MR changed, needs a rebase) shows a readable sentence, not glab's raw text; check the status number is found in the error.
- [ ] "Delete source branch" unchecked on an MR that has "delete source branch" set: the branch must survive (the plugin sends `should_remove_source_branch: false`; if GitLab ignores it, lock the checkbox when the MR flag is on).
- [ ] A status the plugin does not know disables the button and shows the raw `detailed_merge_status`.

## Go to Definition and agent chat
- [ ] Cmd/Ctrl+Click a symbol: local checkout first; without one, results come from the project search and are checked at the MR head.
- [ ] Chat with each installed agent CLI; ask for a summary; "Launch agent in workspace" starts on the MR branch (`glab mr checkout`).
- [ ] The agent reads the MR with `glab mr view <n> --repo <host>/<path> --comments` on a host that is not glab's default.
- [ ] opencode: pick it, choose a `provider/model` from its list (or Default) and ask for a summary of the MR. It answers, the activity line shows what it reads, and no `--auto` or file edit is ever involved. Ask it to change a file or run `git push`: it refuses (edit and shell commands are denied).
- [ ] opencode keeps its session: a second question in the same chat continues the same session (it remembers the first answer without the chat being re-sent), and after switching to another agent and back it still answers.
- [ ] opencode with a pasted image: the image is attached to the turn (needs a model that accepts images; a text-only model should fail with its own message, shown in the chat).
- [ ] With only Codex and opencode installed through Volta on Windows, the picker offers both (see Setup 5) and a turn with each runs.

## Batch Hub and quick actions
- [ ] Copy a message with several MR links from different projects (one nested group, e.g. `group/sub/project`): the shortcut (Mod+Alt+Shift+P) opens one Batch Hub; every row shows state, pipeline, review state and `+/-`. A bare `group/project!12` in the message is read with `defaultHost`.
- [ ] Rows load by project: with `glab` verbose or a proxy log, a group of N MRs in P projects makes about P GraphQL calls (20 MRs at most per call) and no per-MR call. Check this on your real host, not only on 18.8 (the query uses `author { bot }`, `diffStatsSummary`, `headPipeline`, `approvedBy`).
- [ ] A draft, a merged, a closed and an MR with no changes each show the right icon and badge; the change-less one shows no `+0 −0`.
- [ ] "Open all tabs" opens one tab each (10 at most, with a notice for the rest); refresh all, remove one, add one by link, Retry on one row (one call).
- [ ] A project you cannot see shows "Not found, or you have no access to it." on its rows, with Retry, not a crash and not a spinner.
- [ ] On a host older than the tested ones (or with a field missing), the rows still load: the hub falls back to one REST call per MR, four at a time, and shows no `+/-`.
- [ ] A host that answers a GraphQL complexity error for 20 MRs in one call: the rows still load through the REST fallback (note it; smaller chunks may be the better answer).
- [ ] Group chat: ask a question about a group of 3 to 5 MRs. It answers with every MR's description and diff; a second question within 5 minutes costs no GitLab call. Expect about 7 calls per MR on the first question (6 per MR plus one per host and one per project).
- [ ] The status bar shows the MR of the current branch (`MR !12`, colour from the pipeline, tooltip with title and checks), follows the focused workspace, works with a branch name that has a slash, and clicking it opens the MR.
- [ ] "MR Review: Open current branch MR" (Mod+Alt+Shift+R) opens it; on a branch without an MR it says so and hides the item.
- [ ] `multiMrBehavior`: with "Open all as separate tabs" a message with several links opens one tab per MR (10 at most); with "Open Batch Hub" it opens the hub.

## Failure behaviour
- [ ] With `GITLAB_TOKEN` set in the environment Orca runs in, open a workspace whose `origin` is on a host that `glab auth status` does not list (for example a GitHub remote or another GitLab you never logged in to): the status bar and the panel stay quiet, there is no error toast, and a proxy or `glab` log shows no request and no token read for that host. Opening an MR link on that host says which hosts you are logged in to and suggests `glab auth login --hostname <host>`. A host listed by `glab auth status`, or set as `defaultHost`, works as usual.
- [ ] VPN or network down (disconnect the VPN, or point `defaultHost` at a host that does not answer): the panel, the MR view and every hub row say "GitLab did not answer in time" or "Could not reach GitLab" and offer Retry; nothing loops, nothing crashes. Note which of the two sentences your network produces.
- [ ] HTTP 429 (rate limit): with a host or a proxy that answers 429, the message is "GitLab is rate-limiting requests; wait a minute and retry.", and the worker makes no second call by itself. Confirm in the proxy log that a hub of N MRs stops after one call per project.
- [ ] 401 (token expired or revoked: `glab auth logout` or an expired token): "GitLab rejected the login (401). Log in again with `glab auth login`".
- [ ] 403 on a project you can see but not read, and 404 on a deleted MR: each reads as a sentence, and the raw `glab` text is not what the user sees.
- [ ] `glab` missing or logged out: the panel says so and how to fix it.
- [ ] A status number inside an MR number or a URL is not misread: open MR !404 or !429 of a project and check the message (if it fails for another reason) is not "not found" or "rate-limiting".
