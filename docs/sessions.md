# Sessions and context

A session is one conversation: its message history, queued messages, compaction state, token usage, tool results and run lock. Like pi, Vela appends each message to SQLite (`vela.db`) as it enters the history, so a crash loses at most the step in progress, and you can continue the session later. This page covers where sessions live, how to continue them, and how Vela keeps a long session within the model's context window.

For the API, see [SDK](sdk.md#sessions). For the storage and export details, see [Session format](session-format.md).

## Session ids and storage

Every session has an id (`sessions.id`). Ids use letters, digits, `.`, `_` and `-`, don't start with `.`, and are at most 128 characters.

- The CLI starts a new session on every launch with an id made from the local time and four random characters, such as `20261008-081441-da14`.
- Channel sessions get `<channel>-<conversationId>`, one shared session per chat (hashed when the ids have other characters). See [Channels](channels.md).
- In the SDK, use `await runtime.sessions.create({ id, name })` to create a session. Creating a local project with `await runtime.projects.create({ name, cwd })` also creates its default hub session.

In the CLI, Vela persists active sessions in SQLite at `$VELA_DIR/vela.db` (`~/.vela/vela.db`, `SCHEMA_VERSION = 4`: `sessions`, `worktrees`, `vela_messages`, `vela_tool_calls`, `runs`, `approvals`, `usage_records`), while spilled long tool outputs for a session live under `<dataDir>/sessions/<id>/tool-results/` inside the [project data directory](settings.md#data-directory). CLI runs create standalone sessions (`project_id = NULL`, `kind = 'chat'`) without creating a Project; project child threads (`work`/`topic`) in Git repos automatically attach a managed checkout via `sessions.worktree_id`. Standalone CLI sessions remain accessible from the CLI (`vela -c`, `vela -r`, `vela sessions`) and SDK, while Vela Desktop focuses on Projects and [Herdr client](desktop.md#herdr-client) agents (including local and remote `vela` CLI sessions). `--no-session` (`ephemeralSessions: true`) uses an in-memory SQLite database (`:memory:`) and a temporary spill directory removed when the session closes. Memory is unchanged.

Persistent session deletion is manual. Before deleting a session's rows from `vela.db` or removing `<dataDir>/sessions/<id>/`, record the exact session ID and the environments in its saved `location` metadata and branch entries. For each Docker environment the session used, match the container to that environment name and the same owner data directory. Inside that container, `~/.vela/uploads/<id>/` under the guest user's home is the cache for this session. A fork or clone has its own ID and cache.

The owner can retain or remove each matching guest directory as part of the same retention decision. Deleting the host session alone leaves these container caches in place. The canonical downloads belong to the chat's private `files/` directory and can be shared across topics. Archiving and closing a persistent session preserve its files.

In the SDK, `createRuntime({ agentDir })` stores sessions in `<agentDir>/vela.db` (`~/.vela/vela.db` by default, or `:memory:` when `ephemeral: true` or `ephemeralSessions: true` is set). See [SDK](sdk.md#session-storage).

## Continue or switch sessions

The CLI opens standalone local Vela conversations only. Use Desktop or the SDK for Project, channel and external agent sessions. The `-c`, `-r`, `--session`, `--fork` and `--no-session` flags choose which session a run opens. See [CLI](cli.md#sessions). In print and JSON modes use `--session` or `-c`.

In interactive mode:

| Command | Effect |
|---|---|
| `/new` | Close this session and start a new one |
| `/resume` | Pick a saved session and switch to it |
| `/name [name]` | Show or set the session's display name, shown in the picker |
| `/tree` | Move to another point in the session (see [Session tree](#session-tree)) |
| `/fork` | Start a new session from before an earlier message of this one |
| `/clone` | Copy the current branch into a new session |
| `/export [path]` | Write the current branch as HTML, or as JSONL when the path ends in `.jsonl` |
| `/compact [focus]` | Compact the context now (see [Compaction](#compaction)) |
| `/status` | Show this session: CLI version, id, where it is saved (or that it is not written yet), model, context and token usage |
| `/context` | Show what fills the context window |
| `/usage` | Show this session's token usage, cache hit rate and cost |

In the SDK, `await runtime.sessions.create({ name })` starts a new persisted session in `vela.db`, and `await runtime.sessions.get(sessionId)` / `await runtime.prompt(sessionId, { text })` continues an existing saved session by id across restarts.

The picker lists sessions newest first by name (or first message), id, message count and time. Sessions with no messages are not listed. Archived sessions are left out (`sessions.listSummaries({ includeArchived: true })`).

### Starting a new Main conversation

Each project has one Main coordinator session (its Hub). When you want a clean Main context—for example, after finishing a phase of work or recovering from repeated model rejections—choose between these three actions:

| Action | Keeps project, Hub ID, threads/topics, memory, routines & subscriptions | Previous Main turns | Active work & queued messages |
|---|---|---|---|
| **New Main session…** (Desktop header, Project Settings → General → Coordinator, or `⌘K` / `Ctrl+K`) | Yes (reuses the single Hub; no model call, no daemon restart) | Retained under the old tree root and browsable read-only under **Previous Main conversations (N)** (not sent to the model; Lark group timeline stays unchanged) | Shows live preflight counts and requires confirmation; cancels follow-up timers (routines keep running); drops only the confirmed queued set and holds messages arriving after confirmation for the new Main |
| **New thread / topic** | Yes (adds a separate child session, with its own worktree in Git repos) | Main conversation stays active and unchanged | Does not interrupt Main |
| **`!restart`** (chat command) or raw `sessions.reset` | Yes (resets that session in place) | Retained under the old tree root (replaced tip is recorded atomically when non-null) | Immediate reset with no confirmation dialog or post-confirmation hold gate; drops all currently pending/processing inbox rows |

Use Desktop's **New Main session…** rather than generic `sessions.reset` whenever you want Main-hub validation, live impact review, and post-confirmation input protection. Earlier conversations stored before reset tips were recorded list all of their branch tips equally in read-only history with a notice that the previously active tip was not recorded.

## Inspect and list saved sessions

`runtime.sessions.listSummaries()` returns saved sessions with summary metadata from SQLite. Pass `projectId: null` to select standalone conversations, optionally with `cwd` for a specific folder. A Project ID selects its threads. `includeArchived` includes archived sessions and `excludeChannels` filters out channel conversations.

## Session tree

Like pi, a session is a tree: moving back to an earlier entry does not erase the branch you leave. The model sees only the current branch.

| Action | Result | Use it when |
|---|---|---|
| `/tree` | Moves within the same session | Related alternatives should stay together |
| `/fork` | Creates a new session from before an earlier user message | The alternative should become separate work |
| `/clone` | Copies the current branch into a new session | You want a separate copy of the current state |

`/tree` lists the session's messages as a tree (indented where the conversation branches), with the current branch marked `•`, the current position `← current` and labels in brackets. Pick an entry, then:

- **No summary**: move there. Picking one of your messages puts its text back in the editor and moves to just before it; edit and send it to start a new branch. Picking any other entry continues after it with an empty editor.
- **Summarize the branch I leave** (or **with a focus**): the same, after summarizing the part of the current branch the move leaves (below the shared entry) with the [summary](#summary) model call. The summary is attached where you move and the model sees it as `[Summary of the conversation branch you left]`, so what was tried there is not lost.
- **Set a label**: bookmark the entry; an empty label clears it.

In Desktop, **Edit & resend** opens a separate draft at a saved Vela user message. Send creates an alternative. Cancel restores the original tip when it is still safe to do so. The ordinary composer keeps its text and attachments. Use the arrows beside a message to revisit a sibling, or open **Inspector → Branch Tree** (`/tree`) to select and bookmark entries. Search follows the active branch. Branch actions require an idle Local session. Local work threads in a Lark-connected project support in-place edits. The Lark hub and directly bound Lark threads keep their channel history. Wait for a branch move to finish before running a shell command or resetting the session.

A managed fork or clone starts in its own worktree at the source checkout’s current commit. Uncommitted changes stay in the source. A plain session keeps its working directory. Pi offers forks before verified native user entries. Codex clones a completed thread tip or forks at a verified completed turn. Claude forks require a preceding message for a before-user boundary. Vela checks the copied transcript in the original Claude configuration directory before publishing a child. The child runs in its target checkout with its own role guidance. If verification fails, the source stays available.

**A Claude Code or Codex fork or clone can have full access even when its parent is restricted.** Each child starts without a saved mode. Codex requests full access when creating the child thread. No model turn runs during the copy. To restrict execution, call `sessions.setMode` on the new session ID before sending the first prompt. The parent retains its own mode and history.

For Vela, `/fork` lists every user message of the session; the new session holds the branch up to just before the one you pick, and its text goes into the editor. `/clone` copies the current branch. Both require an idle source. Resolve pending human decisions before forking, including when the chosen message predates the decision. Both switch to the new session (with a new id) and record the original as its `parentSession`; the original is kept as it was. `--fork <id>` does the same before interactive (or print) mode starts, copying a saved session.

Moving in the tree only changes what the model sees. Files the abandoned branch changed and commands it ran are not undone (pi doesn't either), and its tool calls stay in the session's tool call history.

In the SDK these are `runtime.sessions.tree(sessionId)`, `runtime.sessions.navigateTree(sessionId, entryId, { summarize, focus, label })`, `runtime.sessions.fork(sessionId, entryId, { position, sessionId: newId })`, `runtime.sessions.clone(sessionId, { sessionId: newId })`, `runtime.sessions.setLabel(sessionId, entryId, label)`, and `runtime.sessions.inspect(sessionId, { includeEntries: true })`. `fork()` and `clone()` create a new session in `vela.db` and leave the original untouched. See [SDK](sdk.md#session-tree). All of them refuse while the session is running.

## Export

`/export [path]` (`runtime.sessions.export(sessionId, 'html' | 'jsonl', path)`, `vela --export <id> [output]`) writes the current branch as a self-contained HTML page: user and assistant messages, thinking, tool calls and results (collapsed), summaries. It has no scripts and loads nothing; all session content is escaped. Pass `'jsonl'` (or `vela --export <id> branch.jsonl`) to write the branch in the [session export format](session-format.md#forks-and-clones) instead. Relative paths resolve against the working directory; the default name is `vela-session-<id>-<time>`.

Review an export before you share it: it can contain your prompts, the model's answers, tool arguments, command output and file contents. Vela has no `/share` upload (pi's `/share` uploads to a gist).

## Multiple sessions

One Vela can run many sessions at once. They share tool definitions, extensions, skills, memory and channels; each keeps its own history, queues, compaction, usage, tool results and run lock. This is a difference from pi, where one process holds one active session. A channel like Lark needs it: every chat gets its own shared session, and one slow conversation doesn't block the others. Messages in one chat are handled in order.

Background child completions and failures notify the project hub. A hub can call `skip_reply` to finish a notification turn silently with Vela, Claude Code, Codex or pi. The child status and available worktree branch arrive in the notification message.

The CLI opens one session at a time on the resident daemon; `connectRuntime()` and `createRuntime()` can drive as many sessions concurrently as you need. See [03-multi-session.ts](../examples/sdk/03-multi-session.ts).

## Queueing: steer

A session runs one agent loop at a time. Input that arrives while it runs can be queued as a steering message:

| Mode | When it is sent | Interactive | SDK |
|---|---|---|---|
| steer | After the current tool call finishes, skipping remaining queued calls in the step before the next model request | Enter | `runtime.steer(sessionId, text)` |

By default one queued message is taken at a time (`steeringMode` can be set to `all`). If the loop ends early on an error, the remaining messages run in a new loop. After an abort the loop stops and the queue is kept (and stays paused across restarts until you submit a new run). An acknowledged `steer()` is persisted before it returns: if the daemon crashes before the active step consumes it, the steered input survives — startup recovery finishes the interrupted run first when it already had committed progress, or claims the requeued original input and steered input together when the crash happened before any progress committed — while unconfirmed image steers whose blobs did not finish writing are dropped.

In interactive mode the queue is shown above the editor. Alt+Up (macOS: Option+Up) moves queued messages back into the editor; Esc aborts the run and moves them back too.

`runtime.prompt(sessionId, input)` resolves once the input is durably queued; await `runtime.waitForIdle(sessionId)` before reading completed messages (the run emits `run_finished` after finishing).

## Compaction

Vela checks `summaryThreshold` before each subsequent model request in a turn and again when the turn ends. When the context reaches the threshold and earlier history can be summarized, the next request uses the summary and recent messages. The same turn continues. Vela waits for a new session entry before considering another threshold summary. Below the threshold, earlier tool results stay intact for prompt caching.

Vela uses the latest reported prompt and completion tokens, adjusted for new messages, active tool definitions and context hooks. Until a provider reports usage, Vela estimates tokens locally (ASCII `0.25` tokens/char, CJK `1.2` tokens/char, other non-ASCII `0.5` tokens/char, excluding opaque `providerOptions` / encrypted reasoning).

### Summary

When compaction runs and there is earlier history beyond the recent budget (`KEEP_RECENT_TOKENS = 20_000`) to summarize, Vela asks the model to summarize the dropped portion:

1. It picks the latest valid cut point keeping roughly `20_000` recent tokens (preferring a user message boundary where prior tool calls already have results, or splitting inside an oversized turn when needed).
2. It sends only the dropped slice, serialized as text (`<conversation>` and optional `<current-turn-prefix>`), plus a `context_compaction` instruction asking for Goal, Constraints & Preferences, Progress (Done / In Progress / Blocked), Key Decisions, Next Steps and Critical Context (or updating `<previous-summary>` incrementally on subsequent compactions).
3. In the context, the removed messages are replaced by one user message, `[Summary of the earlier conversation]`, followed by the summary. Code appends sorted, deduplicated `<read-files>` and `<modified-files>` lists from `read`, `write` and `edit` calls, excluding failed or truncated calls. A modified file appears only in the modified list; empty lists are omitted. Prior compacted calls and calls behind branch summaries are read from SQLite (`vela_tool_calls`) so the lists survive tree navigation, repeated compaction and resume.
4. Like pi, a `compaction` entry is appended to the session (summary and the first kept message); the summarized entries stay in `vela_messages`. `compaction_start` and `compaction_end` events (`reason: 'threshold'`) are emitted around it.

If there is no cut point with earlier history to summarize, threshold compaction is skipped (and if a request exceeds the provider's window, the provider reports overflow).

If summary generation fails (a provider error, empty or incomplete output, or tool calls), Vela reports the failure and keeps the original history. A mid-turn threshold check lets the original request proceed unless the turn was cancelled. After a completed turn Vela logs the error. A failed manual or overflow summary stops that operation.

The summary request uses the same model and system prompt as the main request. It leaves out the retained messages. It sends no tool definitions. It does not add `cache_control` breakpoints. It does not reuse the main request's prompt cache. It uses the capped summary output limit (`MAX_SUMMARY_OUTPUT_TOKENS` when the model allows it). Compaction thresholds only decide when to summarize. Its token usage is recorded with `kind: 'summary'`.

### Manual compaction

In the interactive CLI, press Esc to interrupt automatic compaction after an answer. Once the session is idle, you can retry with `/compact`.

`/compact [focus]` in interactive mode and `runtime.sessions.compact(sessionId, focus)` in the SDK summarize now, whatever the thresholds. `focus` tells the summary what to preserve. It emits `compaction_start` / `compaction_end` with `reason: 'manual'`. It can't run while the session is running. When the conversation fits within the recent-token keep budget (`canSummarize` is false, e.g. only the initial message), it fails with `Nothing to compact (session too small)`.

### Turning automatic compaction off

Like pi's `compaction.enabled`, automatic compaction can be turned off: set `"autoCompaction": false` in [settings](settings.md), or pass `autoCompaction: false` to `createRuntime()`. Then nothing changes the context on its own: no threshold summary and no compact-and-retry when the provider reports a context overflow (the provider's error is reported as is). `/compact` still works.

### Thresholds and context window

The token thresholds are `summaryThreshold` and `maxInputTokens`. Their defaults match a 200k window; when the model entry has a `contextWindow`, they are derived from it and recomputed when you switch models. Values set in the `limits` setting or the `limits` option of `createRuntime()` always win. See [Settings](settings.md#limits) for the defaults and formulas.

## Long tool output

A tool result longer than the tool's line limit (200 lines for `grep` and `find`, 500 lines by default and for web tools; `read` pages and `bash` previews have their own limits; see [Tools](tools.md#result-size-and-truncation)) is saved in full to `<dataDir>/sessions/<id>/tool-results/<callId>.txt`. The model gets the head up to the limit, followed by one line with the file path and a hint to page through the rest with `read` and `offset`. Bash keeps its existing tail preview, with the file path only when truncated.

Every tool call and its result is also recorded in SQLite (`vela_tool_calls` in `$VELA_DIR/vela.db` for the CLI, or `<agentDir>/vela.db` in `createRuntime({ agentDir })`), which survives compaction. See [Session format](session-format.md#tool-call-history).

Vela doesn't expire tool results by age: content changes only through compaction summaries when reached.

## Retries

When a model request fails with a transient error, Vela retries it with exponential backoff and jitter: `min(retryBaseMs × 2^(attempt-1), retryMaxMs)`, then ±25% jitter, up to `maxRetries` times (defaults 500 ms, 30 s, 3). Like pi, the failed attempt's assistant message ends with `stopReason: 'error'` (the TUI keeps its partial text marked as failed) and is not kept in the history; `auto_retry_start` is emitted before each new attempt, and `auto_retry_end` when the request succeeds or retrying gives up. A request is never sent again once its tools have started running.

Retryable errors are HTTP 408, 409, 429, 5xx and 529 (as reported by the provider), connection resets, timeouts, network failures and streams that produced no output. Other 4xx errors fail right away. An abort is never retried.

## Interrupted and failed turns

When a turn is aborted or fails for good, it ends like in pi:

- If the model had finished its message and its tools were running, the message stays in the history and each tool call gets a result: its real result if it finished, otherwise an error result (`Operation aborted`, as in pi), so the model knows what already happened.
- If the message was cut off while it streamed, it is appended to the session with `stopReason: 'aborted'` or `'error'` (the text and whole tool calls received so far), but it is not part of the history sent to the model, now or after a resume. None of its tools ran: tools run only after the model finishes its message. Its `message_end` has the same `stopReason`.

`agent_end` reports `aborted` or `error`, and `prompt()` rejects, as before.

## Truncated responses

When the model hits its output token limit (`stopReason: 'length'`) while writing tool calls, their arguments may be cut off, so the tools are not run. Like pi, each call gets an error result telling the model the response was truncated and to re-issue the call with complete arguments, and the loop continues.

## Context overflow

The size estimate can be wrong. When the provider rejects a request because the context is too long (recognized with pi's list of provider error messages, for example Anthropic's `prompt is too long`), Vela summarizes the history like `/compact` (`compaction_start` / `compaction_end` with `reason: 'overflow'` and `willRetry: true`) and sends the same step again, once, like pi. If it overflows again, or there is nothing to summarize, the run fails with the provider's error.

## Prompt caching

With Anthropic models, Vela marks the system prompt, the last tool definition and the last message as cache breakpoints (`cache_control: ephemeral`, the default 5-minute cache), like pi. Each model request in the agent loop then reads the prefix the previous one wrote. The summary request does not add these breakpoints. `/usage` shows the cache hit rate. Other providers ignore the markers (OpenAI caches automatically).

The memory index is sent as a message after the user message, so changing it appends to the prefix instead of rewriting the system prompt. The system prompt names no git branch, date, time of day or timezone (matching `pi`), so a checkout or midnight rollover keeps an identical cached prefix; the model reads `git branch --show-current` or `date` when needed. Loading a deferred tool with `tool_search` adds a tool definition and a `<tools>` line at the top of the request, which invalidates the cached prefix once. This is accepted rather than engineered away. A channel's system prompt is fixed per session kind, and each input carries its own kind: an untagged group message starts with a short marker in the text the model receives instead of changing the section.

## Usage

Every model request records input, output, cache-read and cache-write tokens and, when the price is known, a cost. The price comes from the model entry's `cost` under `providers` in `config.json`, otherwise from a small built-in table of common models; a model in neither has no cost, so Vela shows its tokens without a dollar amount. Set `cost` for such a model to see its cost (see [Models](models.md#model-fields)).

- `/status` shows a short overview: the CLI version, session id and storage (`vela.db` path; `not written yet` until the first save; in-memory with `--no-session`), working directory, model, thinking level, message count, the context estimate and this session's token usage. The dollar amount matches the footer. A channel session also shows its channel, and a fork shows the session it was copied from. Paths under your home directory are shown with `~`, and paths under the configured agent directory (`VELA_DIR`, or `~/.vela`) with `$VELA_DIR`. The Path line is fitted to the terminal's display columns, so a session id is not broken across lines. An unsaved session keeps `not written yet` even when the destination is too long to show.
- `/usage` shows the session's totals, cache hit rate, the cost and what it would have cost without caching. The cost lines only appear when at least one request had a known price.
- `/context` shows how the context window is filled: system prompt, tool definitions, memory, the skills index and messages, plus the autocompact buffer, the part of the window above `summaryThreshold`.
- The footer in interactive mode shows the current context estimate as a percentage of the window.
- `runtime.sessions.inspect(sessionId)` in the SDK returns `{ usage, context, ... }` with token totals, context percentage, and compaction state.
- Each request records input, output, cache-read, cache-write tokens and cost in `usage_records` in `$VELA_DIR/vela.db` (or `<agentDir>/vela.db` in `createRuntime({ agentDir })`). `--no-session` keeps the same totals in memory without persisting to disk.

Extension `usage` notification events carry the same numbers per request during built-in runs (see [Extensions](extensions.md#notification-events)). Durable `message_committed` runtime events emitted by built-in runs do **not** include `usage` — optional `usage` on `message_committed` is only attached for external transcript imports that provide per-message accounting. For built-in runs, read per-request usage from extension `usage` notifications or SQLite `usage_records`, and session totals from `runtime.sessions.inspect(sessionId)` (see [SDK](sdk.md#events)).
