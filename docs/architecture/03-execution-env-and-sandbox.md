# 03. Execution Environment & Sandbox Boundary

## 1. Problem & Design Goal

When Vela runs in a group chat or on an untrusted repository, the agent needs to edit files and run shell commands without gaining unrestricted access to the host's filesystem, credentials, `~/.vela/skills`, or network.

The goal is a **clean, auditable sandbox boundary** that:
- keeps step-durable storage, LLM loops, channels, and secrets on the host,
- runs file and shell tools inside an isolated `ExecutionEnv` (Local or Docker, extensible to SSH/cloud),
- requires **explicit opt-in** for every host resource crossing into a sandbox, and
- never leaks secrets into container memory/env or breaks prompt caching when a container is recreated.

---

## 2. Design Choices & Trade-offs

| Choice | What Vela Does | Why (and What Was Rejected) |
|---|---|---|
| **Loop / Sandbox / Storage three-way separation** | Built-in `VelaDriver` (`executionEnv: 'managed'`) stays on the host with `vela.db`, `McpPool`, and extensions; only file/shell tools and spill files run inside `ExecutionEnv`. | Moving the agent loop into the container would break single-SQLite-tx step durability, expose LLM API keys to the container, and require heavy container snapshots for suspend/resume. |
| **Native managed vs external self-managed separation** | External CLIs (`claude-code`, `codex`, `pi`) declare `executionEnv: 'self'` and are **mutually excluded** from Docker-bound projects. | External CLIs manage their own tools and filesystems; silently running them on the host for a Docker-configured project would be a severe security violation. |
| **Ephemeral sandbox contract** | `/workspace` bind mount, `vela.db`, and blobs persist; `/tmp`, global packages, and background jobs reset on container recreation and are announced via `environment_reset`. | Matches how remote/cloud sandboxes work and avoids brittle container-checkpoint machinery. |
| **Unified `environments.<name>` boundary valve** | One owner-only config block controls `network`, `allow`, `env`, `credentials`, `skills`, `mcp`, and `prompts`, all hashed into `configKey`. | Prevents silent host inheritance (no implicit `~/.vela/skills`, `~/.vela/AGENTS.md`, or workspace `.vela/config.json` MCPs in Docker). |
| **Host-side MITM credential proxy (E4)** | Real secrets never enter the container; the guest receives opaque `vela-credential-<48hex>` placeholders and routes authorized HTTPS origins through a host proxy. | Even if untrusted code inside the container dumps `env` or `/proc`, it only gets useless placeholders bound to specific HTTPS origins. |

---

## 3. Architecture & Boundary Mechanics

### 3.1 `ExecutionEnv` Abstraction & Implementations

`ExecutionEnv` (`packages/vela/src/shared/execution.ts`) provides a uniform `Result<T, FileError | ExecutionError>` API for path helpers, filesystem I/O (`readTextFile`, `writeFile`, `openBinaryReader`, `listDir`, etc.), shell `exec` (with output streaming and `spill` thresholds), and `cleanup()`.

Internal fast-path symbols on `InternalExecutionEnv` avoid chatty multi-hop RPCs across the Docker boundary:
- `workspaceDiscovery` — batched context/skills/prompts discovery in one guest call.
- `envInstanceId` (aliased as `dockerContainerId`) — immutable sandbox instance ID.
- `executionEnvOs` — `'linux'` in Docker, `process.platform` locally.
- `checkGitRepo`, `hydrateWorktree`, `inspectWorktreeLinks` — Git/worktree operations executed inside the container's filesystem namespace.

Implementations:
- **Local**: `LocalExecutionEnv` (`packages/vela/src/driver/execution/local.ts` + `local-files.ts`), spawning detached process groups on Unix (`STOP_GRACE_MS = 500`, `signalProcessTree`).
- **Docker**: Composable factories (`dockerOperations` in `src/runtime/docker/operations.ts`, `containerOperations` in `container.ts`, `openDockerEnvironment` in `adapter.ts`) talking JSONL over `docker exec` stdin/stdout to the bundled guest program (`src/driver/execution/docker-guest.ts` → `dist/docker/guest.cjs`, which instantiates `LocalExecutionEnv` inside the container). The host `docker` CLI runs with sanitized `cwd: '/'`, `HOME: '/var/empty/vela-docker-client'`, and fixed `PATH`.
- **Provider & Registry**: `SandboxProvider` / `SandboxHandle` (`src/runtime/sandbox-provider.ts`) implemented by `createDockerProvider()` (`src/runtime/docker/provider.ts`) and cached/serialized per environment name by `EnvironmentRegistry` (`src/runtime/environments.ts`).

### 3.2 Unified Boundary Valve (`environments.<name>`)

Schema in `packages/vela/src/runtime/environment-types.ts` (owner-only in `~/.vela/config.json`):

```text
Host (~/.vela/config.json)                    Docker Container (--cap-drop ALL, --init)
--------------------------                    -----------------------------------------
environments.<name>:
  network: on | off | restricted  ----------> --network bridge (on) | --network none (off/restricted)
  env: { K: "$HOST_V" }           ----------> --env K=val (rejects HOME, TMPDIR, *_proxy, cred conflicts)
  credentials: { GH_TOKEN: ... }  --E4 Proxy-> placeholder + ephemeral CA + loopback HTTPS router
  skills: ["skill-a"]             --:ro swap-> /vela/skills/skill-a (content-addressed, 16MiB/1024 files)
  mcp: ["server-a"]               --Host only-> McpPool allowlist (disabled if network='off'; no repo MCP)
  prompts: ["tpl-a"]              --Host only-> loadOwnerPromptTemplates() allowlist (no ~/.vela/AGENTS.md)
```

Key mechanics:
- **Hardened container flags** (`src/runtime/docker/lifecycle.ts`): `--pull=never --init --user uid:gid --cap-drop ALL --security-opt no-new-privileges --workdir /workspace --env HOME=/tmp/vela-home --env TMPDIR=/tmp --entrypoint sleep <image> infinity`. Verifies `rg` and `fd` exist in the image; in `restricted` mode requires non-root Linux host, exact DNS host `allow` list (no IPs), loopback-only `lo` interface, and read-only `/vela-egress` socket mount.
- **E4 Credential Proxy** (`credential-binding.ts`, `credential-identity.ts`, `credential-proxy.ts`, `shared/docker-guest-credentials.ts`, `shared/docker-guest-https-router.ts`):
  - Forbidden with `network: 'off'`; in `restricted` mode every origin host must appear in `allow`.
  - Generates an ephemeral P-256 ECDSA CA + SAN-scoped leaf cert via `openssl`; replaces secrets with `vela-credential-<48hex>` placeholders.
  - Host proxy only forwards CONNECT to approved hosts on `:443`, validates SNI + `Host` + path, and swaps placeholder → real secret in `Authorization` (`Bearer`, `token`, or `Basic` password).
  - Guest sets `HTTPS_PROXY`, `SSL_CERT_FILE`, `GIT_SSL_CAINFO`, and (when `GH_TOKEN` allows `https://github.com`) a `GIT_CONFIG_COUNT=1` credential helper.
- **Skills Lazy Materialization** (`src/runtime/skill-materializer.ts`, `src/runtime/docker/skills.ts`):
  - Host `<agentDir>/skills/<name>` is read once with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, verified against symlink escapes/cycles, excludes `.git`/`node_modules`, capped at `16 MiB` / `1024` files, TOCTOU-checked on `dev/ino/size`, and SHA-256 digested.
  - `publishDockerSkills()` stages into `<dataDir>/environments/<owner>/skills-tmp/publish-*` and atomically swaps (`renamex_np RENAME_SWAP` on macOS, `renameat2 RENAME_EXCHANGE` on Linux) into `skills/<name>`, mounted conditionally at `/vela/skills:ro`.
  - Tools read `/vela/skills/<name>/SKILL.md` through `env.readTextFile()` — deterministic sandbox paths preserve prompt caching and leak zero host paths. Trusted workspace skills override materialized skills of the same name.
- **`configKey` hashing & explicit restart** (`lifecycle.ts`, `environments.ts`):
  - Owner ID `sha256([realpath(dataDir), name])`, container `vela-<owner[0..32]>`, labels `org.vela.environment` and `org.vela.configuration`.
  - `prepareDocker()` inspects `Id`, labels, `User`, `Image`, `NetworkMode`, `Privileged === false`, and exact set equality of `Mounts`. Any drift or hot-reload change to an already-open Docker env throws requiring an explicit owner restart (`environments.restart`).

### 3.3 Process Group Cleanup & Abort Circuit Breakers

- **Escaped `setsid` cleanup (`VELA_EXEC_ID`)** (`src/driver/execution/docker-guest.ts`): Every guest `exec` injects a fresh `VELA_EXEC_ID: randomUUID()`. In `finally`, after standard process-group kill (`SIGTERM` → `500 ms` → `SIGKILL`), `stopTaggedWorkers(execId)` scans `/proc/[0-9]*/environ` on Linux for exact `\0`-delimited `VELA_EXEC_ID=<id>`, sends `SIGTERM`, waits `200 ms`, re-scans `/proc` (avoiding PID reuse), and sends `SIGKILL`.
- **Host-side `Exchange` circuit breaker** (`src/runtime/docker/operations.ts`): `GUEST_STOP_GRACE_MS = 1500 ms`. On abort or `stop()`, signals `'cancel\n'` / closes stdin and arms a `1500 ms` deadline; if exceeded, sends `SIGKILL` to the `docker exec` child, destroys pipes, and returns `aborted`. Timed commands also arm a host watchdog at `timeoutMs + 1500 ms`.

### 3.4 Container Rebuild Detection & Prompt-Cache Invariant

Implemented in `packages/vela/src/driver/runtime-environment-reset.ts` using `kv_meta` (zero schema change):
- Records `session_env_instance:<sessionId>` (`{ environment, instanceId }`).
- On any resolve where `previous.environment === environment && previous.instanceId !== instanceId`: in one SQLite transaction, updates the recorded instance, appends `environment` to `session_env_reset:<sessionId>`, interrupts stale `background_jobs`, and `afterCommit` invalidates `sessionResourceSnapshots` and background handles.
- Before the next model step, `flushEnvironmentResets()` atomically pops `session_env_reset:<sessionId>` (`DELETE ... RETURNING`) and appends a user-role `custom_message` (`customType: 'environment_reset'`, `display: false`) informing the model that `/workspace` survived while `/tmp`, global packages, and background jobs reset.

---

## 4. Key Modules & Code Entrypoints

- Interface & internal symbols: `packages/vela/src/shared/execution.ts`, `packages/vela/src/driver/execution/types.ts`
- Local & Docker guest: `packages/vela/src/driver/execution/local.ts`, `packages/vela/src/driver/execution/local-files.ts`, `packages/vela/src/driver/execution/docker-guest.ts`
- Docker provider, lifecycle & operations: `packages/vela/src/runtime/docker/provider.ts`, `packages/vela/src/runtime/docker/adapter.ts`, `packages/vela/src/runtime/docker/lifecycle.ts`, `packages/vela/src/runtime/docker/container.ts`, `packages/vela/src/runtime/docker/operations.ts`
- Boundary valve & credentials: `packages/vela/src/runtime/environment-types.ts`, `packages/vela/src/runtime/environments.ts`, `packages/vela/src/runtime/docker/credentials.ts`, `packages/vela/src/runtime/docker/credential-proxy.ts`, `packages/vela/src/runtime/docker/credential-binding.ts`, `packages/vela/src/runtime/skill-materializer.ts`, `packages/vela/src/runtime/docker/skills.ts`
- Rebuild detection & boundary check: `packages/vela/src/driver/runtime-environment-reset.ts`, `scripts/check-execution-boundaries.ts`

---

## 5. Non-Negotiable Invariants

1. **No direct `fs` or `child_process` in managed tool/prompt/skill code**: Enforced statically by `scripts/check-execution-boundaries.ts`. All workspace I/O must go through `ExecutionEnv`.
2. **`src/driver/` must never import `src/runtime/docker/`**: Enforced by `scripts/check-boundaries.ts`. Drivers depend only on the `ExecutionEnv` interface and internal symbols.
3. **Zero silent host inheritance in non-local sandboxes**: `~/.vela/skills`, `~/.vela/AGENTS.md`, and workspace `.vela/config.json` MCP definitions are never inherited in Docker. Every crossing requires explicit owner allowlist entry.
4. **Never mutate the system prompt on container reset**: Container recreation is communicated via a dynamic `environment_reset` message so the prompt-cache prefix stays byte-identical.
5. **Secrets never enter container env or disk**: `credentials` always cross as placeholders through the host E4 proxy, and `env` rejects any name or `$HOST_VAR` conflicting with `credentials`.
