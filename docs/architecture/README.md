# Vela Architecture Handbook

This handbook documents the production architecture of Vela as of **`v0.11.0` / `desktop-v0.11.0`**. It is written for engineers and coding agents taking over, extending, or debugging the codebase.

Every chapter covers five things: **the problem being solved**, **why this design was chosen over alternatives**, **the data models and protocols**, **exact source entrypoints**, and **non-negotiable invariants** that must hold under future changes.

## System at a Glance

```text
+-----------------------------------------------------------------------------+
|  Clients & Channel Adapters (thin proxies; never write vela.db directly)    |
|  - CLI / TUI (packages/vela/src/cli/)         -> connectRuntime() over IPC  |
|  - Electron Desktop (apps/desktop/src/)       -> connectRuntime() over IPC  |
|  - Lark Channel (packages/vela/src/lark/)     -> ChannelAdapter + outbox    |
|  - Webhooks (packages/vela/src/runtime/webhooks/) -> inbox_events           |
+--------------------------------------+--------------------------------------+
                                       | NDJSON over local UNIX socket / pipe
                                       | (DAEMON_PROTOCOL_VERSION = 7)
                                       v
+-----------------------------------------------------------------------------+
|  Layer 2: Runtime Control Plane (sole-writer `vela daemon`)                 |
|  - VelaRuntimeEngine, TurnAdmission, Worker, Recovery                       |
|  - EnvironmentRegistry (Local / Docker), WorktreeManager & WorktreeWatches  |
|  - OutboxDispatcher, TimerScheduler, SubscriptionManager, MemoryStore       |
|  - Single SQLite WAL database: <agentDir>/vela.db (SCHEMA_VERSION = 3)      |
+--------------------------------------+--------------------------------------+
                                       | Pluggable AgentDriver seam
                   +-------------------+-------------------+
                   v                                       v
+--------------------------------------+  +-----------------------------------+
|  Layer 1A: Built-in VelaDriver       |  |  Layer 1B: External AgentDrivers  |
|  - executionEnv: 'managed'           |  |  - executionEnv: 'self'           |
|  - recovery: 'step' (vela_messages   |  |  - recovery: 'turn'               |
|    + vela_tool_calls in same DB tx)  |  |  - ACP v1: Claude Code, Codex     |
|  - AI SDK confined to src/providers/ |  |  - Pi RPC: pi JSONL RPC           |
|  - File/shell tools run in           |  |  - Loopback 127.0.0.1:0 MCP       |
|    ExecutionEnv (Local or Docker)    |  |    Runtime Control Bridge         |
+--------------------------------------+  +-----------------------------------+
```

## Reading Guide

| Chapter | Scope | Start here when you are... |
|---|---|---|
| [01. Overview & Domain Model](01-overview-and-domain.md) | Monorepo layout, 3-layer DAG, `Project` vs `Session` vs `Workspace`, sole-writer `vela daemon` | Onboarding to the repo, adding a domain field, or changing package exports |
| [02. Storage & Two-Layer Durable Recovery](02-storage-and-durable.md) | SQLite WAL, all 20 tables (`SCHEMA_VERSION = 3`), atomic TX boundaries, `SIGKILL` recovery | Touching migrations, crash recovery, `runs`/`inbox_events`/`outbox`, or tool replay |
| [03. Execution Environment & Sandbox Boundary](03-execution-env-and-sandbox.md) | Loop/Sandbox/Storage separation, `ExecutionEnv`, Docker boundary valve, E4 credential proxy, skills materialization | Changing Docker isolation, credentials, skills/MCP/prompts allowlists, or process cleanup |
| [04. First-Class Worktrees](04-worktrees.md) | `worktrees` schema, 3-env path closure, `.worktreeinclude` hydration, Resolve/Reopen, 4 deletion gates, `fs.watch` | Modifying Git worktree allocation, archiving, safety checks, or trust inheritance |
| [05. Multi-Engine AgentDrivers & MCP Bridge](05-agent-drivers-and-mcp.md) | `AgentDriver` seam, ACP v1 (`claude-agent-acp`/`codex-acp`), Pi RPC, process pool, loopback MCP bridge, dual-slot defaults | Integrating a new agent engine, debugging external approvals/usage, or changing model routing |
| [06. Channels, Triage & Collaboration Loop](06-channels-and-collaboration.md) | `ChannelAdapter`, Lark WebSocket, GitHub webhooks, Hub/Topic triage, Schema 2.0 cards, Routines, Memory, Prompt Cache | Working on Lark, webhooks, passive batching, scheduled routines, or system prompt stability |
| [07. Clients: CLI & Desktop](07-clients-cli-and-desktop.md) | Daemon JSON-RPC v7, CLI TUI & reconnect, Electron thin client, macOS native materials, `Projects` vs `Sessions` UI | Adding an RPC method, modifying TUI reconnect/picker, or building Desktop views |
| [08. Engineering Guardrails, CI/Release & Roadmap](08-engineering-guardrails-and-roadmap.md) | 9 quality checks, boundary gates, testing/evals, 3-lane CI, dual independent release pipeline, post-`v0.11.0` roadmap | Opening a PR, cutting a release, adding a dependency, or planning next milestones |

## Related User & Operator Docs

- [Documentation Index](../index.md) — user-facing guides for CLI, SDK, channels, MCP, extensions, and security.
- [Session Format](../session-format.md) — SQLite session storage and JSONL export reference.
- [Security](../security.md) — threat model, trust boundaries, and deployment hardening.
- [Testing](../testing.md) — offline testing with `@glows777/vela/testing` and the faux model.
