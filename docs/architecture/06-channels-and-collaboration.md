# 06. Channels, Triage & Collaboration Loop

## 1. Problem & Design Goal

Vela's primary reason to exist is being an **always-on coworker inside a team's group chat**: it reads group chatter passively without spamming, answers quick questions in place, opens an isolated topic + Git worktree for each real task, subscribes to GitHub CI/PR webhooks, wakes on scheduled routines, and pauses with an interactive decision card whenever a human must weigh in.

All of this must survive daemon restarts, avoid duplicate messages or echo loops, keep bidirectional state in sync between Lark and Desktop, and preserve LLM prompt-cache hit rates across long-running threads.

---

## 2. Design Choices & Trade-offs

| Choice | What Vela Does | Why (and What Was Rejected) |
|---|---|---|
| **First-class `ChannelAdapter` over `inbox_events` + `outbox`** | Channels are runtime adapters (not extensions). Inbound messages enqueue `inbox_events`; outbound replies enqueue `outbox` with `outbox.id` as idempotency key. | Decouples channel transport reconnects from turn execution and guarantees crash-safe, deduplicated delivery. |
| **Hub triage + per-task Topic isolation** | Group root binds to the project's `hub` session; each task gets a `topic` session (with its own worktree and optional different engine via `session_start`). | Keeps the main group chat scannable while parallel tasks run concurrently without stepping on each other's context or Git tree. |
| **Decision-card-only Schema 2.0 in Lark** | Only `wait_for_input` (with `options`) and tool approvals render interactive Schema 2.0 cards, coalesced into one `outbox` row (`approval:<id>`). | Avoids complex custom card UIs for ordinary text replies while giving humans one-click approve/pick in both Lark and Desktop with bidirectional `patchCard` sync. |
| **Passive batching (400 KiB window)** | Contiguous passive chatter on the same `routeKey` batches into one turn, stopping at any explicit waking request; the model calls `skip_reply` when nothing needs an answer. | Cuts token cost and prevents interrupting human-to-human group conversations. |
| **Static system prompt + dynamic `custom_message` for mutable state** | System prompt pins `Current date` to `session.created_at` and keeps `MEMORY_RULES` static; mutable memory index and container resets ride in per-turn messages. | Keeps the system-prompt prefix byte-identical across turns so provider prompt caching stays hot. |

---

## 3. Architecture & Collaboration Mechanics

### 3.1 `ChannelAdapter` & Lark Long-Connection

- **`ChannelAdapter`** (`packages/vela/src/runtime/channels.ts`): Required methods `name`, `start(ctx)`, `stop()`, `deliver(message)`; optional `onDeliverySettled`, `fetchAttachment`, `status`, `listMessages`, `listChats`, `submitFromHost`, `announce`, `getTools(binding)`.
- **`LarkChannelAdapter`** (`packages/vela/src/lark/runtime-adapter.ts`, `connection.ts`):
  - Uses a monotonic `lifetime` generation counter in `LarkConnection` so stale WebSocket reconnects never report status after stop/restart.
  - On start: resolves `botId`, starts `LarkRuntimeProgressManager`, connects `transport.start(onMessage, onCardAction)`, and runs `manager.recoverCards()` to reconcile any pending card patches.
  - Serializes inbound events per route (`routeQueues`), deduplicates message IDs (`SEEN_MESSAGES = 1000`), and enforces `owners` (`LARK_OWNERS`) on DMs.
- **Durable ingress & egress** (`src/runtime/inbox.ts`, `src/runtime/outbox.ts`):
  - `enqueueInboxEvent()` enforces `(source, dedupe_key)` uniqueness (`INSERT OR IGNORE`), auto-reopens archived non-hub non-worktree sessions on `wake=1, passive=0`, and resets `sessions.followup_streak = 0` on non-passive human input.
  - `OutboxDispatcher` delivers `reply`, `topic_start`, `forward`, and `file` rows with `outbox.id` hashed via `larkMessageUuid` for platform idempotency, `MAX_OUTBOX_ATTEMPTS = 5`, `BASE_RETRY_MS = 1000`, and `kv_meta['outbox_lease:<id>']` crash recovery.

### 3.2 GitHub Webhooks (`github-events.ts` & `channel-webhooks.ts`)

- **Strict config & filtering** (`packages/vela/src/runtime/webhooks/github-events.ts`):
  - `githubWebhookOptions` requires `secret`, `repositories` (`owner/repo` allowlist), `apps` (default `['github-actions']`, min 1 slug for `check_suite` — empty array is rejected so CI events are never silently dropped), and `issueLabels` (`string[]` any-of or `{ all?, any? }`, default `[]`).
  - Supported events: `check_suite.completed`, `pull_request_review.submitted`, `issue_comment.created`, `pull_request.closed`, `issues.{opened, closed, labeled}`.
  - Event keys: `github:<repo>#pr/<number>` and `github:<repo>#issues`.
  - **Self-origin echo guard**: checks the last line of the full webhook body for `<!-- vela:event-origin -->` before truncating (`summary` ≤ 500 chars, `details` ≤ 8,192 chars).
- **Persistence & routing** (`packages/vela/src/runtime/channel-webhooks.ts`):
  - Deduplicates deliveries in `kv_meta` (`webhook_delivery:<source>:<deliveryId>:<canonicalKey>`, pruned to `MAX_WEBHOOK_DELIVERIES = 2000`).
  - Dispatches via `subscriptions.dispatchEvent()` to all matching active subscribed sessions; if none match and `eventDefaultTarget: { channel, chatId }` is set, routes to the bound session/project hub with `isDefaultTarget: true`.
  - Top-level group default-target webhooks and routines call `prepareTurnAnnouncement()` (`adapter.announce()`) to post a root header (`[Event ...]` or `⏰ ...`) before the turn runs.

### 3.3 Hub Triage, Topic Dispatch & Passive Batching

- **Hub vs Topic tool surfaces**:
  - External drivers (via MCP bridge): `hub` strictly receives `['session_start', 'session_list', 'session_read', 'session_message', 'session_forward']`; `work`/`topic` receive `['subscriptions', 'timers', 'send_file', 'wait_for_input']`.
  - Built-in `VelaDriver` (`src/driver/runtime-prompt.ts`): `hub` applies `['-wait_for_input', '+send_file']`; `work`/`topic` apply `['-session_start', '-session_forward', '+send_file']`. Even when `projects.default_tools_json` or chat `tools` restricts execution tools, `preserveChannelControlTools` keeps `skip_reply`, `session_list`, `session_read`, `session_message` (plus `session_start`/`session_forward` on hub).
  - `session_start({ title, brief, driver?, model?, thinkingLevel?, worktree? })` lets a hub dispatch a child topic/work session on any available engine in its own Git worktree.
- **Passive batching** (`src/runtime/inbox.ts: claimInboxBatchInTx`):
  - Anchors on the oldest `wake = 1` row. Announcement rows (`needsAnnouncement`) are always claimed alone.
  - If the anchor is passive (`passive = 1`), gathers contiguous passive rows on the same `routeKey` up to `PASSIVE_BATCH_MAX_BYTES = 400 KiB`, stopping immediately at any explicit waking request (`passive = 0 && wake = 1`).

### 3.4 Lark Schema 2.0 Decision Cards & Bidirectional Sync

```text
Turn pauses (waiting_human)
  -> reply-outbox.ts enqueues single outbox row (id = approval:<approvalId>)
  -> LarkApprovalCards renders Schema 2.0 card (update_multi: true)
     & stores CardState in kv_meta['channel_state:lark:approval_card:<approvalId>']
          │                                            │
   Click in Lark                                Resolve in Desktop / SDK
          │                                            │
          v                                            v
  LarkApprovalCards.click()                     events: 'approval_resolved'
  (validates msgId/chatId/binding/owners)              │
          │                                            v
          v                                     LarkRuntimeProgressManager
  ctx.resolveApproval() ---> SQLite approvals     -> approvalCards.reconcile()
          │                   + inbox wake        -> transport.patchCard()
          v                                          (retries: 1s, 2s, 5s;
  Desktop updates via 'approval_resolved'             recovered on startup)
```

- `wait_for_input` (`src/runtime/wait-for-input.ts`) accepts `question`/`reason` (1–2,000 chars) and optional `options: Array<{ id, label, description?, recommended? }>`.
- `reply-outbox.ts` coalesces pending approvals inside the turn commit transaction into one deterministic outbox row (`approval:<approvalId>`) — no duplicate plain-text fallback.
- `LarkApprovalCards` (`src/lark/approval-cards.ts`) persists `CardState` in `kv_meta` via `ChannelAdapterStateStore` so card callbacks and `patchCard` reconciliation survive daemon restarts.

### 3.5 Routines, `MemoryStore` & Prompt Cache Discipline

- **`TimerScheduler`** (`packages/vela/src/runtime/timers.ts`):
  - `MAX_ROUTINES_PER_PROJECT = 20`, `MAX_FOLLOWUP_STREAK = 3` (self-wake ceiling reset on non-passive human input or non-cancelled approval).
  - Downtime catch-up fires **at most once** per missed routine window (`dedupeKey: timer:<id>:<fireIso>`).
  - Routine target resolution: explicit `timer.sessionId` → `project.hub_session_id` → dedicated `kind: 'work'`, `name: 'Routines'` session cached in `kv_meta['project_routine_session:<projectId>']`.
- **`MemoryStore`** (`packages/vela/src/runtime/memory/store.ts`, `driver/extensions/memory/tool.ts`):
  - Markdown notes with YAML frontmatter (`name`, `description`, `type: 'user' | 'feedback' | 'project' | 'reference'`, `lastWriteAt`, `lastReadAt`, `sources`) + `MEMORY.md` index (`MAX_INDEX_LINES = 200`, `MAX_NOTE_CHARS = 16_000`, `MAX_FILE_CHARS = 4000`, `0700`/`0600` perms, BM25 search + `lint`).
  - Scoped sessions write to project memory (anchored to `projectWorkspace`, never worktrees); global memory is read/search-only from scoped sessions.
- **Prompt Cache Discipline** (`src/driver/prompt/system-prompt.ts`, `environment.ts`, `runtime-session-setup.ts`, `runtime-resources.ts`):
  - Static system prompt sections render in fixed order (`preamble` → `tools` → `deferred_tools` → `rules` → `docs` → `addendum` → `project_context` → `skills` → `cwd` [local only] → `env` → `extensions`).
  - `<env>` pins `Current date: YYYY-MM-DD` to **`sessionRow.created_at`** (day granularity, never live wall-clock).
  - `githubRepositories` are sorted deterministically.
  - `MEMORY_RULES` stays static in `<memory>`; the mutable memory index (up to `4,000` chars per layer) is injected as a dynamic `custom_message` (`memory`) only when its content changes compared to `lastActiveCustomMessageText`.

---

## 4. Key Modules & Code Entrypoints

- Channels & Lark: `packages/vela/src/runtime/channels.ts`, `channel-ingress.ts`, `channel-state.ts`, `reply-outbox.ts`, `packages/vela/src/lark/runtime-adapter.ts`, `connection.ts`, `approval-cards.ts`, `runtime-progress.ts`
- Webhooks & subscriptions: `packages/vela/src/runtime/webhooks/github-events.ts`, `packages/vela/src/runtime/channel-webhooks.ts`, `packages/vela/src/runtime/subscriptions.ts`
- Routines, memory & prompt cache: `packages/vela/src/runtime/timers.ts`, `packages/vela/src/runtime/memory/store.ts`, `packages/vela/src/driver/prompt/system-prompt.ts`, `packages/vela/src/driver/runtime-session-setup.ts`, `packages/vela/src/driver/runtime-resources.ts`

---

## 5. Non-Negotiable Invariants

1. **Never inject per-turn mutable state into the system prompt**: Current time, memory index diffs, webhook payloads, and container resets belong in messages — never in `SystemPromptBuilder`.
2. **Preserve `outbox.id` idempotency**: Never generate a fresh outbox ID when retrying a crashed `'sending'` delivery; always reuse the existing row ID so Lark deduplicates via `larkMessageUuid`.
3. **Always enforce `<!-- vela:event-origin -->` echo detection before truncation**: Prevents Vela's own GitHub comments from waking an infinite webhook loop.
4. **Never exceed `MAX_FOLLOWUP_STREAK = 3`**: Autonomous self-wakes must stop and wait for human input or approval after 3 consecutive followups.
5. **Channel cards must survive daemon restart**: All interactive card IDs and patch states live in `kv_meta`, never only in process memory.
