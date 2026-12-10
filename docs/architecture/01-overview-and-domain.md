# 01. Overview & Domain Model

## 1. Problem & Design Goal

Vela is a self-hosted AI coworker built to operate inside team group chats (with Lark built in) while also serving local workflows through a terminal TUI, an Electron Desktop app, and a TypeScript SDK.

The core architectural problem is **keeping one coherent, durable runtime** across all four surfaces (group chats, Desktop, CLI, SDK) without:
- splitting state across multiple incompatible stores or daemonless CLI processes that race on SQLite writes,
- coupling the control plane to one LLM SDK or one agent loop, or
- forcing users to install and synchronize half a dozen separate npm packages and native C++ addons.

**Product positioning boundary**: CLI and SDK stay aligned with `pi` as the foundation and do not accumulate standalone single-user terminal features. New platform capabilities serve Vela as an always-on coworker that triages group chats, runs parallel tasks in isolated worktrees, and pauses cleanly when a human decision is needed.

---

## 2. Design Choices & Trade-offs

| Choice | What Vela Does | Why (and What Was Rejected) |
|---|---|---|
| **Single published npm package** | One package `@glows777/vela` (`packages/vela`) with 3 subpath exports (`.`, `./extension-api`, `./testing`) and `bin.vela`. | Earlier 6-package workspace + `sqlite-vec` native addon created version-skew and install failures. Trade-off: larger on-disk install (~40 MB+ for optional heavy deps), mitigated by strict lazy-loading gates in `scripts/check-boundaries.ts` so unused deps add zero cold-start or memory cost. |
| **Sole-writer `vela daemon`** | One resident process owns `<agentDir>/vela.db`, timers, webhooks, Lark sockets, and external driver children. CLI and Desktop connect over IPC via `connectRuntime()`. | Eliminates SQLite write-lock contention, duplicate timers/webhooks, and client state drift. Only ephemeral runs (`--no-session`, tests) use in-process `:memory:` `createRuntime()`. |
| **`Project` vs Standalone Workspace `Session`** | `Project` holds long-lived shared context (project memory, instructions, routines, optional Lark group hub). Ad-hoc directory work uses standalone `Session` (`projectId = null`, `kind = 'chat'`) with global personal memory. | Prevents running `vela` in arbitrary folders from polluting the Project list (migration `003_cli_workspace_sessions` retroactively cleaned up legacy implicit CLI projects). |
| **AI SDK physically caged in `src/providers/`** | `'ai'` and `'@ai-sdk/*'` imports are forbidden outside `src/providers/` (and `src/testing/`). | Internal transcripts and durable storage use Vela's own `VelaMessage` / `ModelMessage`, insulating storage and control plane from provider SDK churn. |
| **Channel as adapter, not kernel** | `ChannelAdapter` sits above `VelaRuntimeEngine` (inbound → `inbox_events`, progress ← `events`, outbound ← `outbox`). | Keeps Lark-specific logic out of the runtime kernel and enforces clean auth policy separation (local sessions allow `localOnly` OAuth; channel-bound sessions forbid it). |

---

## 3. Architecture & Domain Model

### 3.1 Workspace & Package Exports

The monorepo (`package.json`, `engines`: `node >=22.18.0`, `bun >=1.4.0`) contains **exactly two workspace members** (enforced by `scripts/check-boundaries.ts`):
1. `packages/vela` — published npm package `@glows777/vela` (ESM `"type": "module"`, CLI entry `dist/cli/main.js`, plus `pi/runtime-control.mjs` bundled in `files`).
2. `apps/desktop` — private Electron + React 19 + Vite workbench (`@vela/desktop`, depends on `@glows777/vela: "workspace:*"`).

`@glows777/vela` exposes exactly three public entrypoints, locked by golden snapshots in `packages/vela/api/`:
- `.` (`src/index.ts`) — `createRuntime`, `connectRuntime`, daemon lifecycle, `LarkChannelAdapter`, `EnvironmentRegistry`, `RuntimeWebhookReceiver`, config/credentials/models, domain and runtime types (`api/public-api.txt`, `public-api-i-q.txt`, `public-api-r-z.txt`).
- `./extension-api` (`src/extension-api.ts`) — extension authoring helpers and hook types (`api/public-api-extension-api.txt`).
- `./testing` (`src/testing/index.ts`) — `createFauxModel`, `recordModel`, `replayScenario`, `createTestVela` (`api/public-api-testing.txt`).

### 3.2 One-Way Layer DAG

`packages/vela/src/` is organized into 11 layers with a compile-time enforced one-way dependency DAG (`scripts/check-boundaries.ts`):

```text
shared (no internal deps)
  └── config
        ├── db
        │     └── runtime   <-- NEVER imports driver, providers, lark, mcp, daemon, cli
        └── providers       <-- ONLY layer (besides testing) allowed to import `ai` / `@ai-sdk/*`
              └── driver    <-- imports shared, config, db, providers, runtime (NEVER runtime/docker)
                    ├── mcp
                    ├── lark
                    └── testing
                          └── daemon  <-- wires runtime + drivers + mcp + lark + webhooks
                                └── cli
```

### 3.3 Core Domain Entities

Defined in `packages/vela/src/runtime/domain-types.ts`, `channel-bindings.ts`, `environment-types.ts`, `worktrees/types.ts`, `timers.ts`, and `driver.ts`:

- **`ProjectRecord`**: Persistent context container (`id`, `name`, `cwd`, `dataDir`, `hubSessionId`, `defaultDriver`, `defaultLocation`, `defaultModel`, `defaultThinkingLevel`, `defaultTools`, `config`, `archived`).
  - `projectWorkspace(db, projectId)` (`src/runtime/project-workspace.ts`) resolves a project's `ExecutionLocation` via `COALESCE(p.default_location_json, h.location_json)`, falling back to `<data_dir>/workspace` for group-bound projects or `p.cwd`.
  - Both Local and Lark projects can host a Coordinator `hub` session (`hubSessionId`) plus child `work` / `topic` threads.
- **`SessionRecord`**: Atomic conversation & execution unit locked to one `driver` once non-blank (`id`, `projectId`, `worktreeId`, `kind: 'chat' | 'hub' | 'topic' | 'work'`, `driver`, `externalSessionId`, `name`, `archived`, `model`, `thinkingLevel`, `location`, `leafMessageId`, `discoveredTools`, `parentSessionId`, `state: 'idle' | 'running' | 'waiting_human' | 'stopped'`, `waitingReason`, `followupStreak`).
- **Standalone Workspace Session**: A `SessionRecord` with `projectId = null`, `kind = 'chat'`, and `location: { environment, cwd }`. Used by CLI runs, Desktop workspace-grouped sessions, Desktop Quick Chats, and Lark DMs. Anchored to global personal memory (`~/.vela/memory/`).
- **`ChannelBinding`**: Attaches an external chat or thread to a project/session (`channel`, `externalId`, `threadId`, `kind: 'group' | 'direct'`, `projectId`, `sessionId`, `enabled`, `config`). Uniqueness is split across two partial unique indexes: root/DM (`thread_id IS NULL`) and topic threads (`thread_id IS NOT NULL`).
- **`ExecutionLocation` & `ExecutionEnv`**: `ExecutionLocation` is `{ environment: string; cwd: string }` (`'local'` or a named Docker environment). `ExecutionEnv` (`src/shared/execution.ts`) is the uniform filesystem + shell abstraction used by tools and worktree operations.
- **`WorktreeRecord`**: First-class Git worktree bound to `(environment, repoRoot, path, branch, baseRef)` with lifecycle `status: 'active' | 'archived' | 'removing'` and optional `linkedPrUrl`. See [Chapter 4](04-worktrees.md).
- **`TimerRecord`**: Durable `routine` (recurring `HH:MM` + optional `days`, or one-shot `{ at }`) or `followup` self-wake (`MAX_ROUTINES_PER_PROJECT = 20`, `MAX_FOLLOWUP_STREAK = 3`).
- **`AgentDriver`**: Pluggable execution seam with explicit `capabilities: { recovery: 'step' | 'turn', executionEnv: 'managed' | 'self', steer: boolean, approval: boolean }`. See [Chapter 5](05-agent-drivers-and-mcp.md).

### 3.4 Sole-Writer `vela daemon` Lifecycle

- **Isomorphic `VelaRuntime` API**: `createRuntime()` (`src/runtime-sdk.ts`) runs in-process; `connectRuntime()` (`src/daemon/client.ts`) connects to the resident daemon over NDJSON IPC (`DAEMON_PROTOCOL_VERSION = 7`).
- **Socket paths** (`src/daemon/paths.ts`):
  - POSIX: `<agentDir>/vela.sock` when byte length ≤ `96` (`POSIX_SOCKET_MAX_BYTES`); otherwise `/tmp/vela-<uid>/vela-<sha256(agentDir).slice(0,12)>.sock` inside a `0700` user-owned real directory verified with `O_NOFOLLOW | O_DIRECTORY`.
  - Windows: `\\.\pipe\vela-<hash12>`. Overridable via `VELA_DAEMON_SOCKET`.
- **Sole-writer lock** (`src/daemon/owner-lock.ts`): `acquireOwnerLock()` creates a `0600` temp file with `{ pid, instanceId }` and atomically hard-links it to `<agentDir>/daemon.owner`. Dead PIDs are reclaimed under a `daemon.owner.reclaim` mutex (stale after `10_000 ms`). Live owners throw `DaemonAlreadyRunningError`.
- **Config hot reload**: `startDaemonConfigWatcher()` (`src/daemon/webhooks-host.ts`) polls `<agentDir>/config.json` stat signature (`ino:mtimeMs:size`) every `1000 ms` (unref'd) and triggers `reloadConfig()` when idle. Daemon also supports `reloadConfig` RPC and `SIGHUP`, hot-syncing `DaemonWebhooksHost` and `DaemonLarkHost`.

---

## 4. Key Modules & Code Entrypoints

- Package & exports: `packages/vela/package.json`, `packages/vela/src/index.ts`, `packages/vela/src/extension-api.ts`, `packages/vela/src/testing/index.ts`, `packages/vela/api/public-api*.txt`
- Domain types & stores: `packages/vela/src/runtime/domain-types.ts`, `packages/vela/src/runtime/domain.ts`, `packages/vela/src/runtime/project-workspace.ts`, `packages/vela/src/runtime/channel-bindings.ts`, `packages/vela/src/runtime/driver.ts`
- Runtime SDK & daemon: `packages/vela/src/runtime-sdk.ts`, `packages/vela/src/daemon/paths.ts`, `packages/vela/src/daemon/owner-lock.ts`, `packages/vela/src/daemon/protocol.ts`, `packages/vela/src/daemon/server.ts`, `packages/vela/src/daemon/client.ts`, `packages/vela/src/daemon/launcher.ts`
- Static layer enforcement: `scripts/check-boundaries.ts`

---

## 5. Non-Negotiable Invariants

1. **No client writes `vela.db` directly**: CLI and Desktop must always go through `connectRuntime()`. Direct `createRuntime()` in Desktop `src/main/` is statically banned by `apps/desktop/scripts/check.ts`.
2. **Runtime never imports Driver or Channel implementations**: `src/runtime/` may only import `shared`, `config`, and `db`. Drivers, Lark, and MCP register into the runtime through interfaces (`AgentDriver`, `ChannelAdapter`).
3. **Zero eager cold-start weight for heavy dependencies**: `@agentclientprotocol/sdk`, `@larksuiteoapi/node-sdk`, `@modelcontextprotocol/sdk`, `@earendil-works/pi-tui`, `@silvia-odwyer/photon-node`, and `jiti` must remain confined to their owning layers and unreachable on cold start from `.`, `./extension-api`, `cli/main.ts`, and `daemon/server.ts`.
4. **Public API changes require golden updates**: Any exported symbol change in `.`, `./extension-api`, or `./testing` must update `packages/vela/api/public-api*.txt` via `bun run api:update` and pass `smoke:consumer` on both Node and Bun.
