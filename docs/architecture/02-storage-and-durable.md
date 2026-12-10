# 02. Storage & Two-Layer Durable Recovery

## 1. Problem & Design Goal

An always-on agent daemon gets killed — by OS updates, OOMs, container restarts, or `SIGKILL` during a deploy — right in the middle of streaming an LLM turn, executing a shell command, waiting for a human approval click, or delivering a Lark reply.

Vela's storage layer is designed so that **killing the daemon at any instruction boundary never loses a user request, never loses a human approval decision, never duplicates an outbound reply, and never blindly re-runs a non-idempotent tool side effect**.

---

## 2. Design Choices & Trade-offs

| Choice | What Vela Does | Why (and What Was Rejected) |
|---|---|---|
| **Built-in `node:sqlite` (`DatabaseSync`)** | Single SQLite WAL file `<agentDir>/vela.db` with zero native C++ addons. | Runs identically on Node `>=22.18`, Bun `>=1.4`, and Electron without native rebuild pain. |
| **Two-layer durability sharing one SQLite connection** | Layer 2 (platform control plane: `runs`, `inbox_events`, `outbox`, `approvals`, `events`) and Layer 1 (`VelaDriver` private tables: `vela_messages`, `vela_tool_calls`) commit in the **same synchronous SQLite transaction**. | Eliminates two-phase commit bugs between "assistant finished" and "outbox reply enqueued / run completed". External drivers (`recovery: 'turn'`) still get full Layer 2 durability without touching Layer 1 internals. |
| **Strict synchronous `BEGIN IMMEDIATE` transactions** | `VelaDatabase.transaction()` rejects async callbacks and opens outermost writable transactions with `BEGIN IMMEDIATE` (nested calls use `SAVEPOINT`). | Prevents SQLite mid-transaction read-to-write lock upgrades (`SQLITE_BUSY`) and guarantees atomic commits with `db.afterCommit(fn)` hooks for in-memory notifications. |
| **Forward-only schema migrations** | `SCHEMA_VERSION = 3` tracked via `PRAGMA user_version` + `schema_migrations`. Opening a newer DB fails loudly. | Keeps upgrade semantics predictable and auditable; avoids fragile downgrade paths. |
| **Replay classification on tool calls** | Every `vela_tool_calls` row records `replay: 'safe' | 'none'` and `attempt`. Only `replay: 'safe'` tools auto-retry after a crash; side-effecting tools (`write`, `edit`, `bash`) become `interrupted`. | Prevents silently running `git push` or `rm` twice after a crash while letting read-only tools recover transparently. |

---

## 3. Database Configuration, Schema & Migrations

### 3.1 Connection & PRAGMAs

Implemented in `packages/vela/src/db/sqlite.ts`:
- File path: `<agentDir>/vela.db` (or `':memory:'` for ephemeral/test runs).
- Permissions: parent directory `0700`; `vela.db`, `vela.db-wal`, `vela.db-shm` enforced `0600`.
- PRAGMAs:
  - File DBs: `PRAGMA busy_timeout = 5000`
  - Writable file DBs: `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = NORMAL`
  - Always: `PRAGMA foreign_keys = ON`, `PRAGMA temp_store = MEMORY`
  - Read-only fallback: if a checkpointed WAL DB without sidecar files hits `SQLITE_CANTOPEN` in read-only mode, retries with `file://...?mode=ro&immutable=1`.

### 3.2 Schema Migrations (`SCHEMA_VERSION = 3`)

Defined in `packages/vela/src/db/schema.ts` and `packages/vela/src/db/migrations.ts`:
- **`001_initial` (v1)**: Creates the 19 baseline tables (17 platform tables + 2 `VelaDriver` tables).
- **`002_worktrees` (v2)**: Creates `worktrees` (table #20) with partial unique index `idx_worktrees_active_branch (environment, repo_root, branch) WHERE status = 'active'`, and adds `sessions.worktree_id REFERENCES worktrees(id) ON DELETE SET NULL`.
- **`003_cli_workspace_sessions` (v3)**: Migrates legacy implicit CLI projects (`config_json.cliImplicit = true`, `hub_session_id IS NULL`, no `channel_bindings`) into standalone workspace sessions (`project_id = NULL`, `kind = 'chat'`), clears `project_id` on their related operational rows, and archives those legacy project rows.

### 3.3 All 20 SQLite Tables

There are **no** tables named `turns` or `messages`. Layer 2 tracks executions in `runs` + `events`; Layer 1 stores tree-structured transcripts in `vela_messages` + `vela_tool_calls`.

**Platform Control-Plane Tables (18, driver-agnostic):**

| Table | Role | Key Columns / Constraints |
|---|---|---|
| `schema_migrations` | Applied migration log | `version (PK)`, `name`, `applied_at` |
| `kv_meta` | Runtime KV & leases | `key (PK)`, `value_json`, `updated_at` (run flags, `outbox_lease:*`, `session_env_instance:*`, `channel_state:*`, `webhook_delivery:*`) |
| `trusted_paths` | Repo `.vela/config.json` trust | `path (PK)`, `trusted (0\|1)` |
| `oauth_registrations` | Dynamic OAuth clients | `provider (PK)`, `client_id`, `host_id`, `subject` |
| `projects` | Project containers | `id (PK)`, `cwd`, `data_dir`, `hub_session_id`, `default_driver/location/model/thinking/tools`, `config_json` |
| `sessions` | Session state & branch leaf | `id (PK)`, `project_id`, `worktree_id`, `kind`, `driver`, `external_session_id`, `leaf_message_id`, `state`, `followup_streak` |
| `worktrees` | First-class Git worktrees | `id (PK)`, `repo_root`, `environment`, `path`, `branch`, `base_ref`, `status`, `meta_json`; `UNIQUE(environment, path)` |
| `channel_bindings` | External chat/thread bindings | `channel`, `external_id`, `thread_id`, `kind`, `project_id`, `session_id`, `enabled` |
| `inbox_events` | Sole inbound fact log | `session_id`, `source`, `dedupe_key`, `wake`, `passive`, `status`, `payload_json`, `run_id`; partial unique `(source, dedupe_key)` |
| `runs` | Turn execution & owner lease | `id (PK)`, `session_id`, `driver`, `trigger`, `status`, `owner_token`, token/cost totals |
| `events` | Monotonic durable event log | `seq (INTEGER PK AUTOINCREMENT)`, `session_id`, `run_id`, `type`, `payload_json` (high-freq token deltas are memory-only) |
| `approvals` | Deferred approvals & decision cards | `id (PK)`, `session_id`, `run_id`, `tool_call_row_id` (nullable for native/wait_for_input), `tool_name`, `input_json`, `status` |
| `outbox` | Idempotent outbound delivery queue | `id (PK)` (stable delivery key), `channel`, `kind`, `status`, `attempt`, `external_message_id`, `next_retry_at` |
| `timers` | Routines & followups | `kind ('routine'\|'followup')`, `schedule_json`, `timezone`, `enabled`, `next_fire_at`, `last_fired_at` |
| `subscriptions` | Webhook event routing | `UNIQUE(source, event_key, session_id)` |
| `background_jobs` | Tracked background shell processes | `id (PK)`, `session_id`, `run_id`, `command`, `status`, `exit_code`, `output_path` |
| `blobs` | Content-addressed attachments | `id (PK)`, `direction`, `filename`, `mime_type`, `size_bytes`, `sha256`, `storage_path` |
| `usage_records` | Per-step LLM usage/cost | `kind ('main'\|'summary'\|'dream')`, `model`, `input/output/cache_read/cache_write_tokens`, `cost_usd`, `duration_ms` |

**`VelaDriver` Private Step-Durable Tables (2):**

| Table | Role | Key Columns / Constraints |
|---|---|---|
| `vela_messages` | Tree-structured transcript | `PK(session_id, id)`, `UNIQUE(session_id, seq)`, `parent_id`, `run_id`, `kind`, `role`, `content_json`, `include_in_context`, `choice_json` |
| `vela_tool_calls` | Per-tool execution journal | `id (PK)`, `UNIQUE(session_id, assistant_message_id, tool_call_id)`, `call_index`, `execution_mode`, `replay ('safe'\|'none')`, `status`, `attempt`, `result_json`, `spill_path` |

---

## 4. Two-Layer Durable Execution & Crash Recovery

### 4.1 Atomic Transaction Boundaries (Normal Run)

```text
1. Turn Claim (worker.ts: claimNextTurnInTx)
   BEGIN IMMEDIATE
     inbox_events: 'pending' -> 'processing'
     runs: INSERT status='running', owner_token='proc:<pid>:<uuid>'
     sessions: state='running'
     events: INSERT 'run_started'
   COMMIT

2. Step TX 1 (driver-step.ts: persistAssistantStepTx)
   (Provider streams without executing client tools)
   BEGIN IMMEDIATE
     vela_messages: INSERT assistant step
     usage_records + runs: add tokens/cost
     IF client tool calls:
       vela_tool_calls: INSERT status='pending', attempt=0, replay=...
     ELSE (terminal reply):
       onTerminalCommitInTx():
         runs -> 'completed', sessions -> 'idle', inbox_events -> 'done',
         events -> 'run_finished', outbox -> INSERT 'pending'
   COMMIT  <-- zero window for duplicate reply or lost completion

3. Tool TX 2a (tool-executor.ts: runSingleToolCall)
   CAS UPDATE vela_tool_calls SET status='running', attempt=attempt+1
   WHERE id=? AND status=? AND attempt=?

4. Tool TX 2b (tool-executor.ts / step-recovery.ts)
   - Completed/failed/skipped -> persist result_json / spill_path
   - Needs approval -> vela_tool_calls='awaiting_approval', INSERT approvals('pending'),
     runs='waiting_human', sessions='waiting_human', worker exits cleanly
   - Once ALL calls for assistant_message_id are terminal ->
     assembleCompletedToolMessage() commits ONE role='tool' message ordered by call_index
```

### 4.2 Startup Recovery After `SIGKILL` (`recoverRuntimeState` + `recoverPendingStep`)

**Phase 1 — Layer 2 Control-Plane Recovery** (`packages/vela/src/runtime/recovery.ts`):
1. **Background jobs**: Marks all `running` `background_jobs` as `interrupted` (child processes died with the daemon).
2. **Outbox**: `outbox.recoverStaleSending()` checks `kv_meta['outbox_lease:<id>']` via `isOwnerLive()`. Dead leases reset `status: 'sending' -> 'pending'` so `OutboxDispatcher` retries using the same `outbox.id` idempotency key (per-`(session_id, channel)` FIFO queue heads, exponential backoff up to `MAX_OUTBOX_ATTEMPTS = 5`).
3. **Stale `queued`/`running` runs**: Checks `isOwnerLive(run.owner_token)` (same-process set + cross-process `process.kill(pid, 0)`):
   - Passive-only runs → marked `interrupted`, passive inbox rows dropped, session reset to `idle`.
   - Runs **with** Layer 1 progress (`hasRunProgressInTx`: any `vela_messages` or `vela_tool_calls` row for `(session_id, run_id)`) → clears `owner_token = NULL`, keeps `runs.status = 'running'` & `sessions.state = 'running'`, and schedules resume with `recoverPending: true` (does **not** re-ingest the original user prompt).
   - Runs **without** progress → marked `interrupted`, `processing` `inbox_events` requeued to `pending`, `kv_meta` run keys cleared, session reset to `idle`, woken to start fresh.
4. **Waiting-human runs**: If `runs.status = 'waiting_human'` has zero remaining `pending` `approvals` (crash happened right after approval resolution before worker woke), synthesizes a deduped `approval-resume:<runId>:<resolvedCount>:<latestResolvedAt>` wake event so the decision is never lost.
5. **Orphaned inbox rows & timers**: Requeues orphaned `processing` rows, promotes unconsumed `steer` rows (`wake: 0 -> 1`) unless `stop_requested:<runId>` is set, and runs `timers.tick(nowMs)` (at most one catch-up per missed routine).

**Phase 2 — Layer 1 Step-Level Recovery** (`packages/vela/src/driver/step-recovery.ts: recoverPendingStep`):
- Loads trailing unresolved assistant step on the active branch and its `vela_tool_calls` ordered by `call_index`:
  - **Already terminal** (`completed`, `failed`, `skipped`, `interrupted`): left untouched, never re-executed.
  - **`awaiting_approval`**: reconciled against `approvals` (`pending` stays suspended; `approved` → `pending`; `denied`/`cancelled` → `failed`).
  - **`running` (crashed mid-tool)**:
    - `attempt >= 5` → marked `failed` (breaks crash loops).
    - `replay !== 'safe'` (e.g., `write`, `edit`, `bash`) → marked `interrupted` with an explicit error telling the model not to blindly repeat the tool and to verify effects first.
    - `replay === 'safe'` → re-executed via `executeStepCalls` (incrementing `attempt`).
  - **`pending`**: executed normally.
- If a turn was cleanly stopped before a fresh user message arrives, `repairStoppedPendingToolStepInTx()` seals any dangling tool calls and commits the closing `role: 'tool'` message so provider message-alternation invariants never break.

---

## 5. Key Modules & Code Entrypoints

- SQLite wrapper & migrations: `packages/vela/src/db/sqlite.ts`, `packages/vela/src/db/schema.ts`, `packages/vela/src/db/migrations.ts`
- Layer 2 control-plane recovery: `packages/vela/src/runtime/recovery.ts`, `packages/vela/src/runtime/worker.ts`, `packages/vela/src/runtime/run-state.ts`, `packages/vela/src/runtime/outbox.ts`, `packages/vela/src/runtime/approvals.ts`
- Layer 1 step durability & recovery: `packages/vela/src/driver/driver-step.ts`, `packages/vela/src/driver/tool-executor.ts`, `packages/vela/src/driver/step-recovery.ts`

---

## 6. Non-Negotiable Invariants

1. **Terminal commits must be atomic across Layer 1 and Layer 2**: Never commit a final assistant message in one transaction and enqueue the `outbox` reply or close `runs` in a second transaction. Always use `onTerminalCommitInTx`.
2. **Never auto-replay `replay: 'none'` tools**: Any tool with filesystem, git, shell, or network side effects must stay `replay: 'none'` and transition to `interrupted` on crash recovery.
3. **Never pass `execute` for client tools to the AI SDK**: `VelaDriver` must own tool execution after Step TX 1 commits so tool calls are durably journaled before any side effect runs.
4. **Transactions are strictly synchronous**: Never await I/O inside `db.transaction()`. Register post-commit wakeups or cache invalidations via `db.afterCommit(fn)`.
5. **High-frequency stream deltas never hit SQLite**: Only state transitions go into `events`; token deltas stay in memory (`StreamDeltaEvent` + bounded buffer for reconnect).
