# 05. Multi-Engine AgentDrivers & Control-Plane Bridge

## 1. Problem & Design Goal

Different coding agents shine at different tasks — Vela's built-in loop excels at step-durable host/Docker execution, while Claude Code, Codex, and `pi` bring their own specialized harnesses and model strengths. Running them in separate cloud dashboards or terminals forces humans to copy-paste prompts and breaks the always-on group-chat workflow.

Vela solves this with a **pluggable `AgentDriver` seam** under one `vela daemon` and one `vela.db`:
- Any Project can run its Coordinator (`Main Session`) on one engine and its `Worker Threads` on another (dual-slot configuration).
- External engines (`claude-code`, `codex`, `pi`) receive Vela's runtime coordination tools (`session_start`, `wait_for_input`, `timers`, `subscriptions`, etc.) over a **loopback-authenticated MCP bridge**.
- Native permission prompts, forms, transcripts, and token/cost usage from external engines project into the **same** `approvals`, `outbox`, `vela_messages`, and `usage_records` tables as `VelaDriver` — with zero schema migrations.

---

## 2. Design Choices & Trade-offs

| Choice | What Vela Does | Why (and What Was Rejected) |
|---|---|---|
| **Unified `createExternalAgentDriver` over `ExternalPeer` (`openAcp` + `openPi`)** | Uses ACP v1 (`@agentclientprotocol/sdk/unstable`) for `claude-agent-acp` and `codex-acp`, and direct `pi` JSONL RPC for `pi`. | Rejected routing `pi` through an incomplete `pi-acp` wrapper; direct RPC gives native `fork`/`clone`, `agent_settled`, and `clear_queue` race recovery while sharing one pool, projection, and decision layer. |
| **Zero-subprocess startup discovery** | `discoverDrivers()` only calls `statSync` + `accessSync(X_OK)` on `PATH` and standard bin dirs; model options are probed lazily on `drivers.models()` with a 60s cache. | Spawning three external CLIs on every daemon start would hurt cold-start latency and break offline/CI environments. |
| **Strict Docker mutual exclusion** | `externalDriverLocation()` refuses to run `claude-code`, `codex`, or `pi` when either the project workspace or session location is non-local. | External engines declare `executionEnv: 'self'` and execute tools directly on host; running them for a Docker-configured project would silently bypass sandboxing. |
| **Per-generation loopback MCP bridge (`127.0.0.1:0`)** | One ephemeral HTTP MCP server with 32-byte bearer tokens, `Host`/`Origin`/`POST` checks, and server-side role authz (`hub` vs `work`/`topic`). | Avoids giving external CLIs direct SQLite access or trusting client-side tool filtering. For `pi`, `pi/runtime-control.mjs` reads and immediately deletes the token from `process.env` so shell sub-commands cannot steal it. |
| **Deterministic 6,000-char handoff on cross-engine switch** | Switching engines on a non-blank session opens a new thread/session seeded with a pure-SQLite excerpt of the last 32 messages (≤ 6,000 chars). | Avoids hidden extra LLM summary turns (cost, latency, failure modes) and keeps the original session's native transcript intact. |

---

## 3. Architecture & Protocol Mechanics

### 3.1 `AgentDriver` Seam, Discovery & Owner-Only Config

- **`AgentDriver`** (`packages/vela/src/runtime/driver.ts`):
  - `capabilities: { recovery: 'step' | 'turn', executionEnv: 'managed' | 'self', steer: boolean, approval: boolean }`.
  - Built-in `VelaDriver` (`src/driver/vela-driver.ts`): `recovery: 'step'`, `executionEnv: 'managed'`.
  - External drivers (`src/driver/external/agent-driver.ts`): `recovery: 'turn'`, `executionEnv: 'self'`.
- **Owner-only config** (`src/config/schema.ts`, `src/config/owner.ts`): `drivers` and `defaultDriver` are in `PROJECT_PRIVILEGED_KEYS` — untrusted repo `.vela/config.json` files can never register or override external binaries or env vars.
- **Discovery & model probing** (`src/driver/external/discovery.ts`, `model-probe.ts`, `runtime-sdk-drivers.ts`):
  - Adapters: `'claude-code' → claude-agent-acp`, `'codex' → codex-acp`, `'pi' → pi`. If only native `claude`/`codex` exists, reports actionable install hint (`Install @agentclientprotocol/<adapter>`).
  - `drivers.models(id, { sessionId?, refresh? })` caches external probes for **60 s** (max 128 entries, `15,000 ms` timeout, `SIGKILL` process tree in `finally`). Config reloads bump `generation` and clear the cache.

### 3.2 ACP v1 Peer (`openAcp`) vs Pi RPC Peer (`openPi`)

- **ACP Peer** (`packages/vela/src/driver/external/acp.ts`):
  - Lazy-loads `await import('@agentclientprotocol/sdk/unstable')` (enforced by `scripts/check-boundaries.ts`).
  - Negotiates `protocolVersion: 1` with `clientCapabilities: { elicitation: { form: {} } }`.
  - Attaches `vela_runtime` HTTP MCP server when `agentCapabilities.mcpCapabilities.http` is supported.
  - Resumes via `session/resume` when `sessions.external_session_id` is set, else `session/new`.
  - Mid-turn steering via `_session/steering` (`idleBehavior: 'promptRequired'`); dynamic config via `session/set_config_option` (`model`, `thought_level`, `mode`). Exposes `control.setMode` on ACP drivers.
  - Streams `agent_message_chunk`, `agent_thought_chunk`, `tool_call`/`tool_call_update`, and `usage_update` (accounting for Claude Code's cumulative `costBefore` baseline).
- **Pi RPC Peer** (`packages/vela/src/driver/external/pi.ts`, `pi-wire.ts`):
  - Spawns `pi` in RPC mode with `--session-dir <agentDir>/pi-sessions [--session <previous>]`.
  - `piFrames` parses UTF-8 JSONL with an **8 MiB** line/buffer cap.
  - Stores absolute `sessionFile` in `external_session_id`; waits for `agent_settled` and computes token/cost deltas from before/after `get_session_stats`.
  - **Steering race recovery**: tracks `queue_update`; if a steer lands *after* `agent_settled`, reclaims it with `clear_queue` and returns `false` so Runtime dispatches the next turn cleanly.
  - **Branching (`control.fork` / `control.clone`)**: `pi`-only; forks *before* the selected user entry (rejects `position: 'at'`), records child `externalSessionId`, and retires the parent child process behind a `branches` barrier.

### 3.3 Process Pool Isolation, Channel OAuth Guard & Idle Eviction

Implemented in `packages/vela/src/driver/external/agent-driver.ts`, `discovery.ts`, and `transport.ts`:
- **Pool isolation key**: Each session entry is stamped with `JSON.stringify([cwd, channel, generation])`. Any worktree switch, channel/local transition, or config reload closes the old child process tree (`SIGKILL`) before spawning a new one.
- **Channel OAuth guard**: When `channel === true`, strips `CLAUDE_CODE_OAUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` from child `env`, and for `claude-code` automatically appends `--hide-claude-auth` (rejecting manual `--hide-claude-auth` in user config so Vela controls it).
- **5-minute idle eviction pinning `waiting_human`**: When `entry.users === 0`, arms a `300,000 ms` unref'd timer. If `session.state === 'waiting_human'` on expiry, re-arms without killing the child so live JSON-RPC approval callbacks stay alive.
- **Cancel grace**: `cancel()` sends protocol cancel and sets a `2,000 ms` timer to force-kill the process tree if the child hangs.

### 3.4 Loopback Runtime Control MCP Bridge

```text
External CLI (claude-agent-acp / codex-acp / pi)
   │  POST http://127.0.0.1:<ephemeral>/mcp
   │  Authorization: Bearer <32-byte per-generation token>
   v
control-endpoint.ts (Host/Origin/POST + Bearer check)
   │
   v
runtime-sdk-control-bridge.ts (server-side role authz on every list/call)
   ├── hub session   --> session_start, session_list, session_read, session_message, session_forward
   └── work / topic  --> subscriptions, timers, send_file, wait_for_input
```

- `packages/vela/src/mcp/control-endpoint.ts`: binds `127.0.0.1:0` (lazy-loaded on first project session), validates `req.url === '/mcp'`, exact `Host`, optional `Origin`, `POST`-only (`405`), and active 32-byte `base64url` bearer grant (`401`), revoked immediately when the child lifetime signal aborts.
- `packages/vela/src/runtime-sdk-control-bridge.ts`: opens only for project sessions (`projectId != null && kind !== 'chat'`), re-verifies session/project not archived, driver match, local location, and active `running` turn on every call.
- `packages/vela/pi/runtime-control.mjs`: passed to `pi` via `--extension`; reads `VELA_RUNTIME_CONTROL_URL` and `VELA_RUNTIME_CONTROL_TOKEN` and immediately executes `delete process.env.VELA_RUNTIME_CONTROL_URL; delete process.env.VELA_RUNTIME_CONTROL_TOKEN` before registering the MCP server.

### 3.5 Native Approvals, Crash Recovery & Unified Projection

- **Zero-schema-migration bridging** (`src/driver/external/questions.ts`, `decisions.ts`, `src/runtime/external-question.ts`, `approvals.ts`):
  - Maps ACP `session/request_permission`, ACP `elicitation/create` (sequential multi-field form with validation & optional skip), and Pi `extension_ui_request` (`select | confirm | input | editor`) into `approvals.input_json` (`tool_name = 'wait_for_input'`, `tool_call_row_id = NULL`).
  - `nativeDecisions.ask()` atomically creates the `approvals` row and invokes `onTerminalCommitInTx` to park the run in `waiting_human` and enqueue the Lark/outbox card (`id = approval:<approvalId>`), while keeping the child process pinned in memory.
  - **Live vs post-crash delivery**:
    - *Daemon alive*: marks `nativeDecision.attempted = true` on the `processing` inbox row and resolves the in-memory promise directly.
    - *Daemon restarted*: resumes the external session (`session/resume` / `pi --session`) and injects a structured `"Human decision continuation for this resumed session..."` JSON payload (`previousDelivery: 'pending' | 'unconfirmed'`; emits a `warning` notify if `unconfirmed`).
- **Unified projection** (`packages/vela/src/driver/external/projection.ts`):
  - `projectInput` writes user/approval inputs into `vela_messages` (`external-input-<id>`) and updates `leaf_message_id`.
  - `projectResult` commits assistant reply (`external-reply-<runId>`), `usage_records`, `kv_meta['external-usage:<sessionId>']`, and `run.onTerminalCommitInTx` in a single SQLite TX1.

### 3.6 Dual-Slot Defaults & Cross-Engine Handoff

- **Dual-slot inheritance & leak guard** (`packages/vela/src/runtime/session-defaults.ts`):
  - Slot A (`hub`): `project.defaultDriver`, `defaultModel`, `defaultThinkingLevel`.
  - Slot B (`work` | `topic`): `project.config.threadDriver` (fallback `defaultDriver`), `threadModel` (legacy `topicModel`), `threadThinkingLevel` (legacy `topicThinkingLevel`).
  - **Leak guard**: `workerValue` only falls back to Slot A or legacy `topicModel` when `driver === project.defaultDriver`, preventing e.g. a Vela/Anthropic model ID from leaking into a Codex/Pi thread.
- **Cross-engine handoff** (`apps/desktop/src/main/engine-selection.ts`, `packages/vela/src/runtime-sdk-driver-controls.ts`): Blank sessions switch driver in place (`sessions.setDriver`, clearing incompatible model/thinking). Non-blank sessions create a new thread/session seeded with a deterministic ≤ 6,000-char excerpt (`sessions.messages({ recent: true, limit: 32 })`, ≤ 1,200 chars per message).

---

## 4. Key Modules & Code Entrypoints

- Seam & catalog: `packages/vela/src/runtime/driver.ts`, `packages/vela/src/shared/external-drivers.ts`, `packages/vela/src/runtime-sdk-drivers.ts`, `packages/vela/src/runtime-sdk-driver-controls.ts`, `packages/vela/src/runtime/external-driver-location.ts`, `packages/vela/src/runtime/session-defaults.ts`
- External peers & pool: `packages/vela/src/driver/external/agent-driver.ts`, `acp.ts`, `pi.ts`, `pi-wire.ts`, `transport.ts`, `discovery.ts`, `model-probe.ts`
- MCP bridge: `packages/vela/src/mcp/control-endpoint.ts`, `packages/vela/src/runtime-sdk-control-bridge.ts`, `packages/vela/pi/runtime-control.mjs`
- Approvals & projection: `packages/vela/src/driver/external/questions.ts`, `decisions.ts`, `projection.ts`, `packages/vela/src/runtime/external-question.ts`

---

## 5. Non-Negotiable Invariants

1. **External drivers never run in Docker-bound projects**: `externalDriverLocation()` must guard every entry point (`drivers.models`, `sessions.setDriver`, turn execution, MCP bridge).
2. **Channel Claude sessions never reuse host OAuth**: `channel === true` must strip `CLAUDE_CODE_OAUTH_TOKEN*` and pass `--hide-claude-auth`, with pool key `[cwd, channel, generation]` preventing cross-contamination.
3. **MCP control tokens never leak into subprocess environments**: Per-generation 32-byte tokens bind strictly to `127.0.0.1:0` with `Host`/`Origin` checks, and `pi/runtime-control.mjs` deletes token env vars immediately on load.
4. **Cross-engine Slot B never inherits Slot A's model**: When `threadDriver !== defaultDriver` and `threadModel` is unset, `model` must remain `null` (engine default).
5. **Lazy-load `@agentclientprotocol/sdk/unstable`**: Never import it statically at module top level.
