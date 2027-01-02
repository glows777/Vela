# Upgrading Vela

## Retired daemon IPC, single-process CLI, and standalone `vela lark` (v0.15.0)

The heavy multi-client Unix-socket `daemon/` IPC server/client and Electron Desktop `daemon.mjs` bundle were retired from `@glows777/vela` and `apps/desktop` (`v0.15.0` Wave 2 · Slice 2.4):

- **Single-process `vela` CLI/TUI**: `vela`, `vela -p`, `vela --mode json`, and `vela sessions` now open `<VELA_DIR>/vela.db` directly in-process over SQLite WAL (`ignoredChannels: ['lark']`) with zero background daemon processes. Cross-process PID liveness in `isOwnerLive()` ensures concurrent `vela` CLI runs and `vela lark` never interrupt each other's live runs or background jobs, while `SIGKILL`'d processes are recovered immediately.
- **Standalone `vela lark` host**: Replace `vela daemon start` / `vela daemon run` with `vela lark [--agent-dir <dir>]` (foreground process with single-instance `<VELA_DIR>/lark.pid` lock, hot `config.json` reload, and graceful `SIGINT`/`SIGTERM` shutdown; see [Deploy `vela lark`](deploy.md)). `vela daemon` now exits with code 2 and migration guidance.
- **Root SDK convergence (`@glows777/vela`)**: Remove usage of `connectRuntime`, `getDaemonStatus`, `startDaemon`, `stopDaemon`, `startDaemonServer`, `DaemonAlreadyRunningError`, `ConnectRuntimeOptions`, `DaemonOptions`, `DaemonServerHandle`, `DaemonServerOptions`, `DaemonStatus`, `DaemonHello`, `StartDaemonOptions`, `StopDaemonOptions`, `VelaRuntime.settings`, and `RuntimeSettings*` types. Use `createRuntime()` directly in process.
- **Simplified single-app self-update**: `vela update` upgrades global npm/Bun CLI installs directly through their package manager without daemon transfer or protocol regex parsing; Desktop in-app updates keep Ed25519 signature verification and atomic rollback while pinning `DESKTOP_UPDATE_PROTOCOL_VERSION = 14` in signed feeds for backward compatibility with already-installed Desktop releases. Desktop Forge bundles no longer ship `daemon.mjs` or `guest.cjs`, while `cli.mjs` and **Settings → Integrations → Command line** remain intact. Upgrading Desktop from `<= 0.17.6` to `>= 0.18.0` requires a one-time manual replacement from `Vela-<version>-macos-arm64.tar.gz` (or the Linux `.tar.gz` archive) because older installed updaters validate `daemon.mjs` inside the staged bundle; once on `>= 0.18.0`, releases continue to self-update automatically.

## Retired Core Projects subsystem and Schema v5 migration

The legacy Core SQLite `projects` subsystem was retired from `@glows777/vela` and `lark/` group state was decoupled onto `channel_bindings` and `sessions` (`v0.15.0` Wave 2 · Slice 2.3):

- **Atomic Schema `v4 -> v5` migration (`005_retire_legacy_core`, `SCHEMA_VERSION = 5`)**: On the first writable open of an existing Schema v4 `vela.db`, Vela writes a consistent `0600` pre-upgrade snapshot (`vela.db.bak-<timestamp>-<id>-schema4`) and upgrades atomically inside a transaction guarded by `PRAGMA foreign_key_check`:
  - Backfills active Lark group hub sessions onto root `channel_bindings.session_id` (`thread_id IS NULL`) and group defaults (`cwd`, `dataDir`, `defaultModel`, `defaultThinkingLevel`, `topicModel`, `topicThinkingLevel`, `defaultTools`, `timezone`, `legacyProjectId`) onto root `channel_bindings.config_json`.
  - Links group topic/work children via `sessions.parent_session_id = rootBinding.sessionId`, copies any remaining `projects.cwd` onto `sessions.location_json`, backfills project-scoped `timers.session_id`, and migrates `memory_dream:project:<id>` `kv_meta` records.
  - Drops retired `projects`, `worktrees`, `subscriptions`, and FTS5 tables/triggers (`vela_messages_fts`, `vela_search_documents`, `vela_search_*` triggers) while preserving `sessions`, `vela_messages`, `vela_tool_calls`, `usage_records`, `blobs`, `timers`, `channel_bindings`, `trusted_paths`, `oauth_registrations`, `kv_meta`, and the `vela_search_visible` view.
  - Read-only opens against an unmigrated Schema v4 database fail loudly with an actionable error; open once with a writable runtime/CLI or restore a pre-upgrade snapshot to roll back.
- **Lark group memory path**: Group memory now lives at `<agentDir>/channels/lark/<safeChatId>/memory`. If an existing `<agentDir>/projects/<legacyProjectId>/memory` directory exists for a migrated group, Vela migrates it transparently on first access (falling back read-only if moving fails).
- **SDK migration**: Remove usage of `runtime.projects.*`, `ProjectRecord`, `CreateProjectInput`, `UpdateProjectInput`, `ProjectInstructions`, `ProjectUsage`, and `projectId` fields/filters on sessions, bindings, timers, blobs, events, and `runtime.memory.*`. Use `runtime.sessions.create({ location: { environment: 'local', cwd } })` for standalone sessions (or `kind: 'hub'` + root `channel_bindings` with `config` for group hubs), `sessions.list({ parentSessionId })` for child sessions, and `bindings.list({ sessionId })` / `timers.list({ sessionId })` for scoped queries. Desktop's file-backed Projects (`~/.vela/projects/<slug>/`), local `.vela/` config discovery, `vela` CLI/TUI (`/fork`, `/tree`), `mcp/`, and all Lark features remain intact.

## Retired Docker sandbox execution environments

Built-in Docker sandbox execution environments (`environments` in `config.json`, `guest.cjs`, and the Docker CI integration job) were retired from `@glows777/vela` (`v0.15.0` Wave 2 · Slice 2.2):

- Remove any top-level `"environments"` block from `~/.vela/config.json` (and any per-chat `environment` field from `lark.chats`). Configuring top-level `"environments"` in user `config.json` now fails loudly at config load with a migration error.
- Existing `~/.vela/vela.db` databases remain at `SCHEMA_VERSION = 4` in this slice and open without schema migration. Historical sessions whose saved `location` points to a non-local environment remain inspectable in SQLite, while opening/running turns or writing blobs against a non-local environment fails loudly with an actionable error.
- SDK consumers should remove usage of `EnvironmentRegistry`, `EnvironmentRegistryOptions`, `HostAssetCatalog`, `OwnerEnvironment`, `OwnerEnvironmentInput`, `CreateRuntimeOptions.environments`, `TestVelaOptions.environments`, `VelaRuntime.environments` (`list`, `save`, `delete`, `restart`, `catalog`), and `VelaSettings.environments`. Local host execution (`createLocalExecutionEnv`, `ExecutionEnv`, `mcp/`, `vela` CLI/TUI, and `lark/`) remains intact.
- `docs/docker.md`, `scripts/build-docker-guest.ts`, `guest.cjs` packaging in `apps/desktop`, and `.github/workflows/ci-required.yml` (Docker integration suites) are removed. For host isolation, run `vela lark` under a dedicated OS user, container, or VM (see [Deploy](deploy.md) and [Security](security.md)).

## Retired Core worktrees, webhooks, subscriptions, and legacy host glue

Legacy Core managed worktrees, GitHub/generic HTTP webhook receivers & event subscriptions, and unused Core Desktop glue were retired from `@glows777/vela` (`v0.15.0` Wave 2 · Slice 2.1):

- Remove any retired top-level keys from `~/.vela/config.json` and project `.vela/config.json`: `baseRef`, `worktreeBasePath`, `sharedDirectories`, `worktreeSetup`, `worktreeSetupApprovals`, `webhooks`, and `eventDefaultTarget`.
- CLI `vela setup github` is removed. For isolated Git worktrees across local and remote SSH coding agents, use Vela Desktop's Herdr worktrees (`docs/desktop.md`).
- Existing `~/.vela/vela.db` databases remain at `SCHEMA_VERSION = 4` in this slice and open without migration while Core stops reading/writing the retired `worktrees`, `subscriptions`, and FTS5 tables (`vela_search_visible` remains active for CLI `/fork` `branchInfo()` and `sessions.activity()`).
- SDK consumers should remove usage of `runtime.worktrees.*`, `runtime.subscriptions.*`, `RuntimeWebhookReceiver`, `runtime.ingestWebhookEvent()`, `runtime.getWebhookConfig()`, `runtime.channels.submit()`, `runtime.sessions.{diff,forkPreview,getLiveState,subscribeLiveState,searchMessages,setDriver,setMode}`, and `thread_updated` events. CLI `/fork`, `/tree`, `vela --fork <id>`, and Lark scheduled routine `announce()` deliveries remain intact.

## Retired headless external drivers

Legacy headless external drivers (`claude-code`, `codex`, and `pi`) were retired from `@glows777/vela`:

- Remove any top-level `"drivers"` launcher override block from `~/.vela/config.json`.
- If `defaultDriver` in `~/.vela/config.json` is set to `"claude-code"`, `"codex"`, or `"pi"`, change it to `"vela"` (or a custom `AgentDriver` name registered via `createRuntime({ drivers })`). The terminal CLI continues to use the built-in `vela` driver.
- Existing `~/.vela/vela.db` databases open without schema migration: historical sessions with `driver = 'claude-code' | 'codex' | 'pi'` remain readable via `sessions.list()`, `sessions.get()`, `sessions.messages()`, and `sessions.branchInfo()`, while starting turns on those retired drivers fails loudly with an actionable error.
- SDK consumers should remove calls to `runtime.drivers.list()`, `runtime.drivers.models()`, `DriverInfo`, `DriverModelOptions`, and `RuntimePromptInput.steerRunId`.
- To run and coordinate interactive `claude`, `codex`, `pi`, `agy`, and `vela` CLI sessions across machines, use Vela Desktop and its [Herdr client](desktop.md#herdr-client).

## MCP timeouts

`mcpServers.<name>.timeout` now uses milliseconds for stdio, Streamable HTTP and legacy SSE. Multiply values previously set in seconds by 1000 in user and trusted project `config.json` files and any code that constructs `McpServerConfig` values. For example, change `"timeout": 30` to `"timeout": 30000`. Leave values already written in milliseconds by Magpie unchanged. Omitting `timeout` still gives 60 seconds. Vela reads the number as written and does not modify configuration files. See [MCP connections](mcp.md#connections) for timeout and cancellation behavior.

## Single-app self-updates

Desktop and standalone CLI updates coordinate only the invoked installation. You can cancel while preparing. Vela preserves accepted input, pending approvals and schedules in each directory's database. Events that have not reached Vela depend on the channel's delivery guarantees.

The updater records Desktop update progress in `~/.local/state/vela/updates/operations.db`. If the updater exits unexpectedly, recovery verifies the installed target before reporting completion. Automatic rollback only changes installation files and never restores a database snapshot.
## Updating Desktop

Use **Vela → Check for Updates…** on macOS, **Help → Check for Updates…** on Linux, or **Settings → About & Data**. The bundled `vela update` opens the same confirmation. Its `vela update --check` prints the available Desktop version without opening the window. An independently installed CLI has its own update path.

Desktop checks its release channel at startup when online and caches the result for a day. Turn off **Automatically check for updates** in **Settings → About & Data** to use manual checks only. Select the quiet sidebar notice to review the target, release notes, and bundled Core. **Update and restart** confirms once. Vela verifies the signed download, saves drafts, replaces the app bundle, and relaunches.

Save open editors before the switch. During the restart Vela temporarily saves session selection in a private file in Desktop user data. It encrypts unsent messages, attachment drafts and approval replies using the operating system’s secure storage. If that storage is unavailable, unlock it or save your drafts elsewhere and clear them before retrying. It removes that file after the new window connects.

For the first upgrade from a version without this feature, follow the [Mac instructions](#personal-mac-installation) or extract the Linux archive. Keep a dedicated, user-owned `Vela.app` or `Vela-linux-x64` in a writable folder. An app running off the mounted DMG, a renamed Linux directory or a system-managed installation may require manual replacement. Keep other files outside the application directory.

If verification fails, check connectivity and use **Retry**. If the new window does not open, launch Vela manually and check About. An interrupted directory swap may leave the old application in a hidden `.vela-update-*/previous` beside its installation. Keep those files until you verify the active build. Follow the database recovery guidance below before considering an older build.

### Personal Mac installation

On Apple Silicon, install Vela Desktop manually for a first-time install, when upgrading from a pre-updater build (such as 0.12.3), or as a one-time manual replacement when upgrading from `<= 0.17.6` to `>= 0.18.0` (older installed updaters validate `daemon.mjs` inside the staged bundle, which was retired in `0.18.0`; Linux users upgrading from `<= 0.17.6` should likewise extract the `.tar.gz` archive once, after which `>= 0.18.0` releases self-update automatically). Regular `desktop-v…` releases publish `Vela-<version>-macos-arm64.tar.gz` (containing `Vela.app`, used for both first-time installation and in-app updates) alongside `desktop-update.json`; releases built with `--with-dmg` (including bridge releases such as `desktop-v0.17.3`) also publish `Vela-<version>-macos-arm64.dmg`.

1. Use a trusted local release build with the expected Ed25519 public key, or download `Vela-<version>-macos-arm64.tar.gz` (or `Vela-<version>-macos-arm64.dmg` when a release includes one) from [GitHub Releases](https://github.com/glows777/Vela/releases) and [verify the downloaded release](https://github.com/glows777/Vela/blob/main/apps/desktop/README.md#offline-checks) with a key obtained independently before extracting or opening it.
2. Quit Vela if it is running.
3. Extract `Vela.app` from `Vela-<version>-macos-arm64.tar.gz` (for example, run `tar -xzf Vela-<version>-macos-arm64.tar.gz` or double-click the archive in Finder) and move `Vela.app` into `/Applications` (or another writable Applications folder). When a release includes `Vela-<version>-macos-arm64.dmg`, you may instead open the `.dmg` and drag `Vela.app` into `/Applications` rather than running Vela from the mounted volume.
4. Keep your existing data directory. The installed `Vela.app` pins the Ed25519 public key for future updates.

Personal builds use an ad-hoc signature to seal the app. It does not authenticate the publisher or provide Apple notarization. macOS may ask for approval or block opening the app. Keychain may request access again after an update to unlock saved drafts. After updating an ad-hoc personal build, macOS TCC may also invalidate prior **Screen Recording** or **Accessibility** grants used by Remote Screen Control (`Vela.app`, `vela-screen-host`, and `vela-screen-control`); open **Settings → Devices & Mobile → Remote Screen Host** to check live permission status and re-grant them in System Settings if needed. Only approve requests for a build you trust. If you cannot verify its origin, stop and obtain a trusted copy. Leave quarantine and system security settings intact.

## Database backups and recovery

Before a writable open migrates an existing database, Vela saves a consistent SQLite snapshot beside it as `vela.db.bak-<timestamp>-<id>-schema<old>`. Vela creates the snapshot in a private temporary directory on the same filesystem and publishes it with owner-only file permissions (`0600`). The snapshot includes committed changes in the write-ahead log. If the backup fails, startup stops before applying the migration.

After startup, Vela Desktop asynchronously compresses settled migration backups (older than 5 minutes) into `vela.db.bak-<timestamp>-<id>-schema<old>.gz`—verifying gzip integrity and preserving `0600` permissions before removing the raw snapshot—and prunes compressed backups older than 14 days while always retaining at least the newest compressed backup.

To try a checkout alongside a release, clear inherited directory and socket overrides and run `bun run start`. [Vela Dev](cli.md#development-and-verification) selects a separate directory before opening any database. It does not migrate or copy your release data.

If an older CLI reports a newer schema, use the Vela build that performed the migration or install a release that supports the reported version. To return to the older CLI, stop `vela lark` and close other processes using the database. Move `vela.db` and any `vela.db-wal` and `vela.db-shm` files together to a safe directory, then restore a compatible pre-upgrade backup into place as `vela.db` with owner-only (`0600`) permissions: copy an uncompressed `vela.db.bak-...-schema<old>` file directly, or decompress a `.gz` backup first (for example, `gzip -dc vela.db.bak-...-schema<old>.gz > vela.db && chmod 600 vela.db`). Changes made after the snapshot are available only in the newer database.

## Updating an existing installation

Check `vela --help` first. For a global npm install use `vela update` or `npm install -g @glows777/vela@latest`. For a Bun global use `vela update` or `bun add -g @glows777/vela@latest`. For a pnpm global use `pnpm add -g @glows777/vela@latest` with its original prefix. Older Desktop builds require the updated application package. Check `command -v vela` and `vela --version` after updating.

Once the [update commands](cli.md#updating-vela) are available, choose the entry you want to upgrade. The bundled CLI opens Desktop to update Desktop and its bundled Core together. Independent global installs stay separate. If the command selected by `PATH` points elsewhere, put the intended installation's `bin` directory first and retry. A project dependency stays under its project's package manager. Run temporary commands again with the desired version. Rebuild source checkouts and restart any externally supervised `vela lark` service after updating.

On macOS and Linux the standalone CLI updater checks the registry's stable release, pins its version and SHA-512 integrity, and invokes npm or Bun with lifecycle scripts disabled. Keep the registry reachable until installation finishes. Never replace a newer database with an older snapshot merely to match the CLI.

## Historical notes (v0.9–v0.14)

*(The daemon IPC notes below apply only to pre-v0.15.0 releases prior to the single-process CLI and `vela lark` cutover.)*

### Upgrading a shared daemon

CLI, SDK and Desktop reuse a verified daemon when the protocol matches. Vela 0.12.1 and 0.12.2 use protocol v10. Clients built with workspace history require v11 and leave an older daemon running on mismatch. Updating a client leaves the running version and its jobs in place. For a protocol mismatch, use a compatible client until you can restart the service. For an unavailable operation, update the service before using that feature.

1. Upgrade each entry point sharing `VELA_DIR`, including scripts, project dependencies and Desktop. Until then, keep old clients closed or give them a separate `VELA_DIR` with no shared socket override. Unpatched clients can stop an older **or newer** daemon on version skew, even sending `SIGTERM` if the stop request fails.
2. Run `vela daemon status` from the updated CLI with the same directory and socket settings. If identity cannot be verified, check the settings, owner and daemon log before proceeding. Leave the socket and lock files in place.
3. Wait for active runs and background jobs to finish. To switch versions, use the service manager for a managed installation. Otherwise run `vela daemon stop`, then `vela daemon start` and `vela daemon status` with the intended build. Stopping terminates active jobs.

New daemons default to `vela-ipc.sock` (a private hashed socket on long paths or a named pipe on Windows). Updated clients also discover the previous `vela.sock` and legacy fallback paths. An old client can report “stopped” or time out waiting for the new owner because it only checks the old addresses. Upgrade that client. **Do not point it at the new socket**, reuse a shared `VELA_DAEMON_SOCKET` or SDK `socketPath`, or link the socket names together. These bypass isolation. Old `daemon stop` commands can also signal the owner by PID. If an old client starts first in an idle directory, it can still start its own old daemon.

## Workspace history

Protocol v11 introduced `sessions.activity`, and protocol v12 added run-targeted external steering and live reasoning activity. Protocol v13 added backward message pagination (`before` / `prevCursor` on `sessions.messages`) and server-side `types` filtering and `order` selection on `events.list`. Protocol v14 remains current while retiring `sessions.getLiveState` and `sessions.subscribeLiveState` alongside legacy Desktop Core glue. Reading history leaves existing conversation names untouched.

## Schema 4 message search

The first writable open creates the FTS5 trigram index and backfills visible messages on each active conversation branch. Existing databases receive the pre-upgrade snapshot described above. The migration verifies the backfill and FTS integrity before committing schema 4. An error leaves schema 3 available for retry. Restoring the schema-3 snapshot rolls back to the messages present at the backup timestamp.

Upgrade the SDK client and daemon together for protocol v9. A client configured with auto-start disabled reports a handshake mismatch while the older daemon is running. Restart it with the matching Vela build and agent directory.

## v0.10.x to v0.11.0

The first writable open of `vela.db` applies each pending migration in its own transaction. Schema 2 adds `sessions.worktree_id`, initially empty. Schema 3 moves conversations from implicit CLI projects into their working directories and archives those project records. Existing explicit Projects retain their threads. Session IDs, history and saved execution locations survive the upgrade. To keep the option of returning to v0.10.x, take a consistent SQLite backup before upgrading. The older runtime rejects a newer schema.

The local SDK and daemon expose the same seven `runtime.worktrees` methods. Update client and daemon together for protocol v7. After work finishes, run `vela daemon stop` and `vela daemon start` with the same `VELA_DIR`. Existing sessions have `worktreeId: null` until attached to a managed checkout.

## Upgrading to Vela v0.9

Vela v0.9 simplifies configuration, aligns core tool names with `pi`, and removes implicit engine workarounds. Follow this guide when moving from v0.8.

## 1. Unified `config.json`

Vela v0.9 uses a single `<agentDir>/config.json` (plus trusted `<cwd>/.vela/config.json`) instead of separate `settings.json`, `models.json`, and `mcp.json` files. Startup fails fast when any legacy config file exists without `config.json`.

### Key Mapping (`v0.8` → `v0.9`)

| Legacy File & Key | `config.json` Key |
|---|---|
| `settings.json` → `defaultModel` | `model` |
| `settings.json` → `defaultThinkingLevel` | `thinkingLevel` |
| `settings.json` → `defaultTools` | `tools` |
| `settings.json` → `extensionConfig.lark` | `lark` |
| `settings.json` → `extensionConfig.web` | `web` |
| `settings.json` → `extensionConfig.memory` | `memory` |
| `settings.json` → `extensionConfig.local` | *(removed — delete `"local"`)* |
| `settings.json` → `extensionConfig.channel.eventReceiver` | `webhooks` |
| `settings.json` → `extensionConfig.channel.eventDefaultTarget` | `eventDefaultTarget` |
| `settings.json` → `extensionConfig.mcp.mcpServers` | `mcpServers` |
| `models.json` → `providers` | `providers` |
| `mcp.json` → `mcpServers` | `mcpServers` |

Notes:
- Remove `$schema` if present, and remove `builtin:rag` / `+builtin:rag` / `-builtin:rag` from `extensions`.
- Project `.vela/config.json` files cannot override host-owned keys (`providers`, `lark`, `webhooks`, `environments`, `location`, `eventDefaultTarget`), and top-level `local` is retired and rejected across all configs.
- After merging into `config.json`, archive or delete `settings.json`, `models.json`, and `mcp.json` so Vela stops treating the directory as un-migrated (or keep `config.json` alongside them).

### Prompt to Migrate With an AI Assistant

Paste this prompt into an AI coding assistant if you want it to convert your `~/.vela` directory:

> Inspect `~/.vela/settings.json`, `~/.vela/models.json`, and `~/.vela/mcp.json` (whichever exist) and create `~/.vela/config.json` with `0600` permissions using Vela v0.9 flat keys:
> - Rename `defaultModel` → `model`, `defaultThinkingLevel` → `thinkingLevel`, `defaultTools` → `tools`.
> - Hoist `extensionConfig.{lark,web,memory}` to top-level `{lark,web,memory}` (and remove `extensionConfig.local`, which was retired in v0.9).
> - Hoist `extensionConfig.channel.eventReceiver` → `webhooks`, and `extensionConfig.channel.eventDefaultTarget` → `eventDefaultTarget`.
> - Merge `extensionConfig.mcp.mcpServers` and `mcp.json`'s `mcpServers` into top-level `mcpServers`.
> - Hoist `models.json`'s `providers` to top-level `providers`.
> - Update any `tools` entries from `read_file`, `write_file`, `edit_file`, `list_directory` to `read`, `write`, `edit`, `ls`.
> - Drop retired keys: `$schema`, `builtin:rag` entries in `extensions`, `bashForegroundTimeoutSeconds`, `bashForegroundTimeoutMaxSeconds`, `limits.microcompactThreshold`, and `limits.minMicroSavings`.
> Do not delete or overwrite existing secrets; keep backups of the old files before removing them.

## 2. Core Tool Renames

Four core built-in tool names match `pi` with zero runtime aliases:

| v0.8 Name | v0.9 Name |
|---|---|
| `read_file` | `read` |
| `write_file` | `write` |
| `edit_file` | `edit` |
| `list_directory` | `ls` |

Update any `--tools` flags, `config.json` `tools` lists (for example `+ls` instead of `+list_directory`), extension `tool_call` / `tool_result` hooks, and custom instructions that name these tools.

## 3. Removed Features & Settings

- **Nested tool execution**: `ctx.executeTool()` and `parentToolCallId` are removed from the extension/tool execution API.
- **Microcompaction**: `limits.microcompactThreshold`, `limits.minMicroSavings`, `ContextEditEntry`, and `'micro'` compaction events are removed; compaction runs cleanly via turn-boundary / overflow summarization.
- **Heuristic loop detection & file write guard**: `loop_detected` / `'loop'` stop reasons and `read`-before-`write` guard errors are removed.
- **Implicit bash backgrounding & shell fallback**: Automatic backgrounding of slow foreground commands and `shell_unavailable` tool-set mutations are removed. Foreground `bash` enforces its explicit `timeout` (default `120s`, max `1800s`) with `SIGTERM` → `SIGKILL`; pass `run_in_background: true` (or press `Ctrl+B` in the TUI) when you want a background job.
- **Removed config keys**: `bashForegroundTimeoutSeconds`, `bashForegroundTimeoutMaxSeconds`, `limits.microcompactThreshold`, `limits.minMicroSavings`.
- **Execution environment access**: Tools that need command execution or environment file access call `ctx.requireEnv()` on demand instead of assuming an eager environment on every tool call.
- **Normalizers & CLI hints**: Legacy content part tags (`reasoning`, `tool-call`, `tool-result`, `image-data`, `image-file-reference`) and `.sessions`/`.memory`/`.usage` CWD move hints are removed from runtime message normalization and CLI startup.

## 4. SQLite Session Storage (`vela.db`)

Vela v0.9 stores sessions, messages, tool call states, runs, approvals, project trust (`trusted_paths`), OAuth client registrations (`oauth_registrations`), and token usage in SQLite (`vela.db`, schema version `1`) instead of per-session `.jsonl` transcript files, `~/.vela/trust.json`, or `usage/requests.jsonl`. The CLI consolidates persistent state in `$VELA_DIR/vela.db` (`~/.vela/vela.db`), while SDK callers of `createRuntime({ agentDir })` persist in `<agentDir>/vela.db`:

- **Clean break**: v0.9 does **not** automatically import v0.8 `.jsonl` transcripts into `vela.db`. Back up or export older conversations before upgrading if you need to keep an archive.
- **Exporting branches**: Use `/export [path]`, `runtime.sessions.export(id, 'html' | 'jsonl', path)`, or `vela --export <id> [output]` (writes HTML by default, or JSONL when `output` ends with `.jsonl`) directly against `vela.db`.
- **In-memory runs**: Pass `--no-session` (CLI) or `createRuntime({ ephemeral: true })` / `createRuntime({ ephemeralSessions: true })` (SDK) for `:memory:` SQLite storage. `CreateRuntimeOptions.db` is `@internal`; use `agentDir` to share persistent storage cleanly across restarts.
- **Project trust (`trusted_paths`)**: `~/.vela/trust.json` is retired in v0.9 with zero fallback. Saved project trust decisions live in `$VELA_DIR/vela.db` (`~/.vela/vela.db`, table `trusted_paths`)—rather than per-project databases—for both local paths and non-local container workspaces (`env:<encodedOwnerDataDir>:<encodedName>:<posixCwd>`, or unscoped SDK `env:<encodedName>:<posixCwd>`). Pass `--approve` or re-confirm interactively on first use.
- **Structured `logout()` & `@internal` `SessionScope`**: `vela.logout(provider, { signal?, forget? })` now returns `Promise<LogoutResult>` (`{ removed, forgotten?, notice? }`) instead of `Promise<boolean>` with an `onNotice` callback, and CLI `/logout [provider] [--forget]` clears saved ChatGPT OAuth client registration when `--forget` is set. `SessionScope` and `session.scope` are marked `@internal` and removed from `@glows777/vela` and `@glows777/vela/extension-api`.

## 5. Resident Daemon (`vela daemon`) & Thin CLI

- **Single-writer daemon (`vela daemon`)**: `vela` CLI now connects over IPC to a per-`agentDir` background daemon (`vela daemon start|stop|status|run`, auto-started when needed, `--agent-dir <dir>` to override `$VELA_DIR`, or `--no-session` for an isolated ephemeral in-memory runtime).
- **`vela serve` and `--mode rpc` retired**: Both now fail fast with exit code `2`; manage the daemon with `vela daemon` or integrate programmatically via [`connectRuntime()`](sdk.md).
- **`--mode json` emits v0.9 events**: `--mode json` now prints v0.9 `RuntimeEvent` and `StreamDeltaEvent` JSONL records directly from the runtime event bus; see [JSON mode](json.md).

## 6. Channel Daemon Cutover & Retired Legacy Channel APIs

- **Legacy channel gateway, `./legacy-desktop`, and root SDK convergence**: `src/legacy-channels/`, `@glows777/vela/legacy-desktop` (`legacy-desktop`), the legacy `local` HTTP/SSE channel (`local()`), top-level `"local"` in `config.json`, `createVela()`, `VelaSession`, `createChannelVela()`, `startChannels()`, `channels()`, `channel()`, `runningChannels()`, `channelIdleMs`, `publishEvent()`, `publishChannelEvent()`, `SessionScope`, `SessionHost`, `ChannelDefinition` / `ChannelRuntime`, retired built-in factories (`web`, `webConfig`, `mcp`, `mcpConfig`, `memory`, `todo`, `background`), and internal/private helpers (`saveLarkSection`, `saveModelSetup`, `usableModel`, `inspectVela`, `inspectSession`) are removed from `@glows777/vela`. Remove `"local"` from `config.json`, integrate hosts with the 18-symbol root API (`createRuntime()`, `connectRuntime()`, `createLarkChannelAdapter()`), and import extension authoring types (`ExtensionAPI`, `ExtensionSession`, `VelaExtension`) and helpers (`createJsonSchema`, `defineJsonSchemaTool`, `ToolExecutionResult`, `SpilledToolOutput`) from `@glows777/vela/extension-api` (`@glows777/vela` also re-exports the `VelaExtension` type only for `CreateRuntimeOptions.extensions`).
- **`agentErrorHint` & `failureHint` cleanup**: `agentErrorHint` and `failureHint` are removed from both `@glows777/vela` and `@glows777/vela/extension-api`.
- **Group workspace verification (`<projectDataDir>` → `<VELA_DIR>`)**: Group workspaces and `vela.db` live under `$VELA_DIR` rather than per-project data directories, and changing host data dir changes the resolved workspace path. Migrate existing group workspace files into `$VELA_DIR`, read a marker file in the test group, restart `vela daemon`, and read the marker file again to confirm persistence across restarts.
