# SDK

`@glows777/vela` embeds Vela in a Node.js (>= 22.18) or Bun (>= 1.4) process. It gives TypeScript code the same agent the `vela` command runs: models, tools, system prompt, SQLite sessions, compaction, background jobs, approvals, channels, and extensions.

Use `createRuntime()` for in-process integration or `connectRuntime()` to talk to the local daemon (`vela daemon`) over IPC. For one-shot scripting from another language or process, run `vela --mode json` (see [JSON mode](json.md)).

```typescript
import { createRuntime } from '@glows777/vela'

const runtime = createRuntime({
  defaultModel: 'openai/<model-id>',
  hostEnv: process.env,
})

try {
  await runtime.ready()
  const project = await runtime.projects.create({
    name: 'main',
    cwd: process.cwd(),
  })
  const sessionId = project.hubSessionId!
  const off = runtime.events.subscribeDeltas((delta) => {
    if (delta.sessionId === sessionId && delta.type === 'text_delta') {
      process.stdout.write(delta.delta)
    }
  })
  try {
    await runtime.prompt(sessionId, {
      text: 'What files are in the current directory?',
    })
    await runtime.waitForIdle(sessionId)
  } finally {
    off()
  }
} finally {
  await runtime.dispose()
}
```

`createRuntime()` assembles a single SQLite-backed Runtime (`<agentDir>/vela.db`, or `:memory:` when `ephemeral: true`). One Runtime manages projects, concurrent sessions, extensions, models, timers, subscriptions, and channel adapters through the same asynchronous `VelaRuntime` contract that `connectRuntime()` exposes over `<agentDir>/vela-ipc.sock` (or Windows named pipe).

When `ephemeral` is `false` or omitted, `createRuntime()` loads `<agentDir>/config.json` and `<agentDir>/auth.json`, with `hostEnv` defaulting to `{}` (pass `hostEnv: process.env` explicitly if you want ambient API-key env vars or `VELA_DIR`). When `ephemeral: true`, it isolates completely from on-disk `config.json`, `auth.json`, and user MCP configuration unless explicitly passed.

All [SDK examples](../examples/sdk/) run offline with the faux model from `@glows777/vela/testing` and are typechecked with the repository.

## Packages

Vela publishes a single npm package, `@glows777/vela`, with explicit export-map entries:

| Entry | Public contract |
|---|---|
| `@glows777/vela` | Root Runtime & Daemon SDK (`createRuntime`, `connectRuntime`, `getDaemonStatus`, `startDaemon`, `stopDaemon`, `startDaemonServer`, `DaemonAlreadyRunningError`, `EnvironmentRegistry`, `RuntimeWebhookReceiver`, `createLarkChannelAdapter`, `LarkChannelAdapter`, `larkConfig`, `loadConfig`, `loadModels`, `fileCredentialStore`, `memoryCredentialStore`, `createLocalExecutionEnv`, `silentLogger`) and the `vela` CLI/TUI |
| `@glows777/vela/extension-api` | Extension authoring types (`ExtensionAPI`, `VelaExtension`, hook event/result types) and helpers (`createJsonSchema`, `defineJsonSchemaTool`, `ToolExecutionResult`, `SpilledToolOutput`, `configString`, `configStrings`, `customMessageIfChanged`, `customMessageMissing`, `lastCustomMessage`, `messageText`, `silentLogger`) |
| `@glows777/vela/testing` | Offline faux model, test harness (`createTestVela`), and scenario recording/replay |

Only listed export-map entries are supported. Private `src/` or `dist/` paths and retired entry points (`@glows777/vela/legacy-desktop`, removed in v0.9) are not package APIs. Heavy optional integrations (`@larksuiteoapi/node-sdk`, `@modelcontextprotocol/sdk`, `@earendil-works/pi-tui`, `@silvia-odwyer/photon-node`) are loaded lazily on demand and stay off the cold-start import graph. For production artifacts run `bun run build`; development maps the declared export entries to source, while package builds clear the mapping so packed consumers resolve the real artifacts.

## createRuntime options

`createRuntime(options?: CreateRuntimeOptions): LocalVelaRuntime`. Every option is optional.

| Option | Default | Description |
|---|---|---|
| `agentDir` | `defaultAgentDir(hostEnv)` (`~/.vela`) | Root agent directory owning `<agentDir>/vela.db`, `<agentDir>/blobs/`, `<agentDir>/config.json`, and `<agentDir>/auth.json` (or temp dir when `ephemeral: true` and `agentDir` is omitted). |
| `allowLocalOnlyOAuth` | `true` | Allow `localOnly` OAuth tokens (such as terminal ChatGPT OAuth) when no channel is bound; set `false` for channel-only isolation. |
| `appendSystemPrompt` | none | Extra system prompt text appended inside `<addendum>`. |
| `autoCompaction` | `true` | Default automatic context compaction state (`config.json` `autoCompaction` overrides unless explicitly passed). |
| `contextFiles` | auto-discovered | Preloaded `ContextFile[]` instructions injected into session prompts. |
| `credentials` | `fileCredentialStore` or `memoryCredentialStore` | `CredentialStore` used for API keys and OAuth tokens (`memoryCredentialStore()` when `ephemeral: true`). |
| `defaultModel` | none / `config.json` | Default model ref (`'provider/id'`) or AI SDK `LanguageModel` for sessions without a specific override. |
| `defaultThinkingLevel` | `'medium'` / `config.json` | Default thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. |
| `docs` | package docs | `{ readme?, docs?, examples? }` paths rendered into `<docs>`, or `false` to omit `<docs>`. Defaults to `@glows777/vela`'s bundled README, `docs/`, and `examples/`. |
| `dreamEnabled` | `true` / `config.json` | Enable automatic Dream memory consolidation (`memory.dream`). |
| `drivers` | `[]` | Custom `AgentDriver` implementations. A supplied driver can override a built-in external driver of the same name. |
| `environments` | `config.json` | Declarative Docker environment definitions or a pre-constructed `EnvironmentRegistry` (ignored when `ephemeral: true` unless passed). |
| `ephemeral` | `false` | Use `:memory:` SQLite DB and isolate completely from on-disk `config.json`, `auth.json`, and user `mcpServers`. |
| `ephemeralSessions` | `false` | Use `:memory:` SQLite DB while still reading owner `config.json`, `auth.json`, and memory from `agentDir`. |
| `extensionConfig` | `config.json` | Per-extension configuration map keyed by extension name (merged on top of `<agentDir>/config.json` `extensionConfig`). |
| `extensions` | `[]` | Additional host extensions (file/directory specs or inline `VelaExtension` factories) merged after `<agentDir>/config.json` `extensions`. |
| `hostEnv` | `{}` | Environment variables used for `$VAR` provider interpolation and default `VELA_DIR`. Core never reads `process.env` implicitly: `hostEnv` defaults to `{}` (pass `hostEnv: process.env` explicitly when ambient env vars are desired). |
| `ignoredChannels` | `[]` | Channel names owned outside this Runtime instance (skipped during `recover()` and scheduled wakes). |
| `limits` | derived from model | Overrides for retry, compaction, input, and bash timeout limits (`Partial<VelaLimits>`). See [Settings](settings.md#limits). |
| `logger` | `silentLogger` | A `VelaLogger` for runtime and extension diagnostics (`info`, `warn`, `error`, `debug`). |
| `mcp` | `true` | Enable per-project MCP connection pooling (`mcpServers` from config); set `false` to disable MCP completely. |
| `offline` | `false` | Disable automatic binary downloads (`rg`, `fd`) and stay offline-only. |
| `promptTemplates` | auto-discovered | Preloaded `PromptTemplate[]` definitions for `/<name>` command expansion. |
| `providers` | `{}` | Custom `ProviderDefinition` entries merged after `loadModels()`. |
| `shellPath` | platform shell / `config.json` | Override shell executable path used for local `bash` execution. |
| `skills` | auto-discovered | Preloaded `SkillDefinition[]` for local sessions. Docker sessions discover trusted workspace skills and owner bundles selected by the environment. See [Sharing owner skills](docker.md#sharing-owner-skills). |
| `systemPrompt` | none | Override system prompt text (replaces default intro paragraph and omits `<tools>`, `<rules>`, and `<docs>`). |
| `toolApprovalCheck` | none | Host callback invoked before tool calls to request human approval (`{ requireApproval, summary }`). |
| `tools` | none | Additional host `ToolDefinition[]` registered alongside built-in tools. |
| `trustOverride` | none | Async/sync predicate `(location) => boolean` overriding `trusted_paths` DB lookups (useful for tests or ephemeral hosts). |

## connectRuntime() and VelaRuntime

`connectRuntime(options?: ConnectRuntimeOptions): Promise<VelaRuntime>` connects over `<agentDir>/vela-ipc.sock` (or Windows named pipe) to the resident single-writer daemon (`vela daemon`), auto-starting it unless configured otherwise. Both `createRuntime()` and `connectRuntime()` implement the JSON-serializable `VelaRuntime` contract (with `Uint8Array` blob payloads base64-encoded on IPC, sync unsubscribe functions for `events.subscribe` / `events.subscribeDeltas`, and `AbortSignal` support on `login` / `logout`).

`connectRuntime()` and `startDaemon()` reuse a verified protocol v14 daemon even when the app versions differ. `autoStart: false` uses the same discovery without starting a process. An explicit `socketPath` or `VELA_DAEMON_SOCKET` restricts discovery to that endpoint. An explicit version requirement must match. A failed handshake rejects the call and leaves the service running. A method missing from an older daemon fails at the call site. Use `getDaemonStatus()` to inspect the running version and socket before [switching releases](upgrading.md#upgrading-a-shared-daemon).

Key `VelaRuntime` namespaces and methods:

| Area | Members |
|---|---|
| Lifecycle | `agentDir`, `ready()`, `extensionErrors()`, `reloadConfig()`, `recover()`, `dispose()` |
| Projects & Trust | `projects.{list,get,ensureHub,getByCwd,create,update,remove,getInstructions,saveInstructions,usage}`, `trust.{check,approve}`, `oauthRegistrations.{get,set,delete}` |
| Driver discovery | `drivers.list()`, `drivers.models(id, { sessionId?, refresh? })` |
| Git worktrees | `worktrees.{list,get,create,archive,restore,remove,status}` |
| Owner configuration | `memory.{list,get,save,delete,lint}`, `environments.{list,save,delete,restart,catalog}` |
| Sessions | `sessions.{list,listSummaries,activity,searchMessages,get,create,setArchived,rename,delete,reset,status,messages,configure,setDriver,setModel,setThinkingLevel,setMode,compact,tree,navigateTree,setLabel,fork,clone,inspect,execBash,abortBash,runCommand,clearQueue,export}` |
| Turns & Approvals | `prompt(sessionId, input)`, `steer(sessionId, text, images?, options?)`, `stop(sessionId, reason?, options?)`, `waitForIdle(sessionId?)`, `jobs.{list,stop,promoteForeground}`, `approvals.list(sessionId?)`, `approvals.resolve({ approvalId, decision, optionId?, reason?, decidedBy? })` |
| Automation & Channels | `timers`, `subscriptions`, `bindings`, `channels.{list,setEnabled,chats,submit,subscribe}` |
| Settings, Blobs & Events | `settings.{get,saveModel,saveLark,discoverLarkGroup,confirmLarkGroup,cancelLarkSetup}`, `blobs.{get,list,read,storeInbound}`, `events.{list,bufferedDeltas,subscribe,subscribeDeltas}` |
| Models & Auth | `models({ all?, channel?, env? })`, `loginProviders()`, `login(provider, method, interaction, options?)`, `logout(provider, { signal?, forget? })` |

`LocalVelaRuntime` (returned by `createRuntime()`) additionally provides host-local methods not sent over daemon IPC: `registerChannel(adapter)`, `unregisterChannel(name)`, `registerDriver(driver)`, `ingestWebhookEvent(event, defaultTarget?)`, `getWebhookConfig()`, and `getLarkConfig()`.

`drivers.list()` reports registered SDK drivers and installed launchers for `claude-code`, `codex` and `pi`. For [local agents](settings.md#local-agents), the runtime checks launchers and their interpreters again on each listing without starting a CLI. Registration and availability are separate. A missing launcher can remain registered, and an available launcher can still require authentication. `drivers.models()` probes available model IDs, thinking choices and advertised permission modes. Pass the session ID to use its checkout and channel credential policy. Successful results can be cached for one minute. Replacing the launcher or interpreter invalidates its cached choices. Use `refresh: true` to request a fresh probe after repairing the CLI. Both methods also work through the daemon.

Project defaults and new sessions accept any driver with `registered: true`, including drivers added with `registerDriver()`. If `projects.create`, `sessions.create` or the hub's `session_start` selects an unregistered driver, the call lists the registered choices before saving a project or session or allocating a worktree.

Use `prompt`, `steer` and `stop` with the Vela session ID. The runtime saves the native session identity before sending the prompt and resumes it after process eviction or daemon restart. Use `sessions.setModel` and `sessions.setThinkingLevel` for all three external drivers. Codex and Claude Code sessions also support `sessions.setMode(id, mode)` with an advertised mode ID. The `codex-app-server` protocol supports cloning at a completed turn and forking at verified boundaries with `sessions.fork(id, entryId, { position: 'at' })` for an assistant reply or `position: 'before'` for a user input following a completed turn. Use `sessions.branchInfo` to find these entries. Pi supports `sessions.clone` and `sessions.fork` before a native user-message entry. Each operation returns a new Vela session ID and preserves the parent’s branch. Idle processes close after five minutes. Channel-bound Claude sessions use a separate process with [credential checks](security.md).

**Claude Code and Codex request full access when no mode is saved.** To preserve native permissions, await `runtime.sessions.setMode(id, 'default')` before the first prompt, including on a fork or clone. Each child owns its mode independently of its parent. See [driver settings](settings.md) for the supported choices. A blank session saves a valid choice without launching the CLI. Native policy is checked on open. For an existing conversation, wait for idle and resolve any pending questions first. A rejected change leaves the previous choice in effect, including the implicit full access when no mode was saved. Correct an invalid stored choice with `sessions.setMode` before retrying. Resetting the session or changing the driver clears the saved choice.

For explicit Codex modes that require a fresh checkout policy, Vela uses a disposable native lookup with no user input, Vela grant or model turn. The lookup requires a local-only Codex environment. Vela stops before starting it if a managed provider is required, a provider allowlist applies, or it cannot rule out additional executors in `CODEX_EXEC_SERVER_*` or `environments.toml`. Vela reopens the original thread with the requested policy and verifies the effective settings before sending input.

External project sessions receive Runtime Control tools over a loopback MCP connection. Hubs and workers can use `session_list`, `session_read`, `session_message`, `subscriptions`, `timers` and `send_file`. The project hub also has `session_start`, `session_forward` and `skip_reply`. Topic and work sessions also have `wait_for_input`, and can use `skip_reply` when channel-bound. An external turn that calls `skip_reply` keeps its input in the session history and completes without an assistant entry or channel reply.

`session_start` accepts optional `driver`, `model`, `thinkingLevel` and `worktree` fields alongside `title` and `brief`. For example, a Claude hub can start a pi worker in a managed checkout by passing `driver: "pi"`, a pi model ID and `worktree: true`. Each child process gets a new credential. Closing or replacing the process revokes its access. Codex receives static role guidance through MCP initialization for the current grant, including when a Worker resumes a fork of Main. Pi and Claude Code receive static role guidance for delegation and subscriptions.

Main sessions use project `defaultDriver`, `defaultModel` and `defaultThinkingLevel`. Worker threads use `config.threadDriver`, `threadModel` and `threadThinkingLevel`, with legacy `topicModel` and `topicThinkingLevel` as fallbacks when the worker uses the Main engine. A worker inherits Main model and thinking choices only on the same engine. Explicit creation choices take precedence. `sessions.setDriver(id, driver, { model?, thinkingLevel? })` changes a blank session before its first turn and clears prior engine-specific choices on an engine change. Host external drivers require a local execution environment.

`sessions.messages({ sessionId, recent: true, limit: 32 })` returns the most recent persisted branch rows in chronological order, without contacting a channel or engine. Desktop uses this mode for deterministic handoff summaries. On Lark, a host can pass `newTopic.engine` with `driver`, `model` and `thinkingLevel` to `channels.submit` when starting the destination topic.

Native permission requests, MCP forms and blocking pi dialogs appear in `approvals.list()`. Choose an advertised permission with `approvals.resolve({ approvalId, decision: 'approved', optionId })`. Forms present one field at a time. A field with free text accepts a reply, and an optional field offers a skip action. The runtime pins the child while it waits. After a daemon restart, the original card still resolves the decision. A replacement child resumes the saved native session and receives the decision with the original request. A repeated permission request gets a fresh card. If a Claude Code or Codex decision delivery is unconfirmed, the run is interrupted to prevent resending the decision. Check the native thread before continuing. Legacy adapter sessions and their pending decisions cannot be resumed. Start a new session.

External turns write to the same message branch and usage ledger as Vela turns. `sessions.messages()` and `sessions.listSummaries()` expose committed output, and `projects.usage()` aggregates its token counts and known USD cost. Codex reports usage per model response, excluding inherited thread totals and counting cached tokens once. Claude Code uses bidirectional stream JSON (`claude-stream-json`). Each result uses the reported cost increment when available. Vela subtracts cumulative costs only against a known baseline. Pi uses the change in session statistics during the turn. Missing token reports carry `unreported` provenance in the usage record. Unpriced turns contribute to `unknownCostRecords`.

### Steering a hosted external run

Use `prompt(id, { text, attachments, steerRunId, clientMessageId, dedupeKey })` to offer an input to a specific active external run. Use the run ID from `run_started`. Reuse the dedupe key on retries and use a fresh key for each distinct submission, even when the text matches. The client message ID correlates the stored message with the submission. Omit `steerRunId` to queue a separate turn.

Runtime persists the input before sending it. If the run has ended or the peer declines before delivery, the same inbox row stays queued. A steer racing a permission question cannot answer it. If delivery is uncertain, inspect the run and history before trying again. Runtime does not automatically resend that input.

A native peer can answer the original input and an accepted steer together or produce several results. `sessions.messages()` preserves each assistant part with its own ID, usage and fork boundary when available. Group assistant messages with `details.nativePart` by session and run in sequence order. Join nonempty answer bodies with a blank line, including identical bodies from distinct results. `details.nativePart.final` marks the final part. Live `message_committed` events can include `details` alongside `message` for the part marker, client message IDs, attachment names and tool IDs, names and statuses. Read the saved message for full tool records. A linked channel reply exposes all covered part IDs in `details.nativePart.messageIds`. Runtime sends one combined reply after all accepted inputs are covered and binds its delivery receipt to the final message. Interrupted runs can retain partial history and usage without sending a successful reply. Silent results still contribute known usage.

Native forks require a verified point on the active branch. An existing adapter conversation without a matching native binding keeps its saved Vela history. Start a new conversation to use the replacement transport. Runtime never imports legacy cursors or replays a legacy approval into a native session.

### Owner configuration and inspection

Use `memory.list(projectId?)`, `get(filename, projectId?)`, `delete(filename, projectId?)`, and `lint(projectId?)` on the same store. Omit the project ID or pass `null` for global memory. An explicit ID must identify an existing project. Save returns the note's basename. Keep it when editing the note's title or type.

```ts
const note = { name: 'Release notes', type: 'project' as const, description: 'Release process', content: 'Ask the maintainer before tagging.' }
const filename = await runtime.memory.save(note, { projectId })
await runtime.memory.save({ ...note, name: 'Tagging policy' }, { projectId, targetFilename: filename })
```

`projects.getInstructions(id)` and `saveInstructions(id, content)` return `{ path, content, exists, environment, trusted }` for the project's own `AGENTS.md`. They use its saved workspace, including group workspaces and the selected Docker environment. A missing file in an available workspace returns empty content and `exists: false`. Reading and saving preserve the existing trust decision and running turns' instruction snapshots.

`projects.usage(id)` returns the retained run count, usage record count, input/output and cache read/write tokens, `knownCostUsd` (the sum of priced records, or `null` if none were priced), and `unknownCostRecords`. A usage record can identify the project directly or through its session. Direct attribution survives thread deletion.

`environments.list()` includes the built-in local environment and named owner definitions. Each credential reports its name, host-variable reference, allowed origins and whether its host variable is present. Edit credentials in the owner's `config.json`. `environments.catalog()` lists owner skills, MCP server names and transport kinds, prompt names and built-in tools for allowlist selection. The catalog resolves host variables for enabled owner MCP servers and reports configuration errors without exposing their values. Disabled servers remain visible even when their host variables are unset.

`environments.save(name, definition, { force? })` replaces the editable Docker definition and preserves existing credentials. A changed, open sandbox is replaced before the new config is published, including a container that survived a daemon restart. `environments.restart(name, { force? })` releases the selected sandbox so the next use opens a fresh instance. Both operations report active runs and background jobs before interrupting work. Passing `force: true` stops the selected environment's runs and interrupts its jobs. Other environments continue running. `environments.delete(name)` requires a named definition without credentials, project defaults, unarchived session references, managed checkout dependencies or active work. During container removal, the owner runtime refuses new references to that environment.

`settings.get().logPath` and `getDaemonStatus().logPath` point to the owner's resolved daemon log file.

### Daemon helpers

- `getDaemonStatus(options?)`, `startDaemon(options?)`, `stopDaemon(options?)`: inspect, start, and stop the background daemon programmatically. With no reachable endpoint, `getDaemonStatus()` rejects if ownership records indicate a live process or cannot be verified. For an absent daemon it returns `running: false`. Use the original socket override for a custom endpoint.
- `startDaemonServer(options?)` & `DaemonAlreadyRunningError`: host the single-writer daemon server directly inside a host process (used by CLI and Electron Desktop).
- `EnvironmentRegistry` & `RuntimeWebhookReceiver`: manage Docker execution environments and authenticated GitHub/generic webhook ingestion.

### Multiple sessions & prompting

One Runtime can run many sessions concurrently (`projects.create` + `sessions.create`). A session's queue accepts `steer(sessionId, text)` while running, or `prompt(sessionId, input)` to queue model input into `inbox_events` (`prompt()` resolves once queued—`await runtime.waitForIdle(sessionId)` before reading completed messages). To execute a built-in command (`/memory`, `/dream`, `/tasks`, `/bashes`, `/cache`) or extension command, call `await runtime.sessions.runCommand(sessionId, '/dream')` rather than `prompt()`.

See [03-multi-session.ts](../examples/sdk/03-multi-session.ts) and [daemon-client.ts](../examples/daemon-client.ts).

### Answering a pending question

A `wait_for_input` approval has `toolName === 'wait_for_input'` and `toolCallRowId === null`. Its summary contains the question. New records also expose `input.question` and the same text in `input.reason` for older callers. Existing reason-only records still accept replies.

When supplied, `input.options` contains one or more choices with distinct, nonblank string IDs and labels. Each choice can include a description and a display-only `recommended` flag. To select one, pass its stable ID from the displayed approval:

```ts
await runtime.approvals.resolve({
  approvalId: pending.id,
  decision: 'approved',
  optionId: 'staging',
})
```

The resolver saves the selected label (or your supplied, trimmed reason) as `decisionReason`. The durable `approval_resolved` event and approval wake carry both `optionId` and the answer. An unknown ID or a selection on a tool approval, denial, or cancellation fails before changing the record. Once a client resolves an approval, another selection for that approval fails.

To answer in your own words, call `runtime.prompt(sessionId, { text })`. Ordinary replies resolve a pending human question and leave extension tool approvals pending. Channel-bound extensions can request tool approval through the same resolver. Execution waits for an explicit approval, and an extension can still block the tool directly.

### Local project coordinators

`projects.create({ name, cwd })` creates a Project with a coordinator hub. CLI conversations in the same folder belong to the Workspace and keep their session IDs and history when a Project is created. Pass `hubSessionId: false` or `null` to keep the project hubless. Updating `hubSessionId` to `null` also persists that choice.

Use `await runtime.projects.ensureHub(id)` when opening a project. It returns the project (or `undefined` for an unknown ID) and links a coordinator for an eligible legacy Local Project. Archived, channel-bound, implicit CLI and opted-out projects retain their current configuration. The `list`, `get` and `getByCwd` reads never create a hub.

## Git worktrees

A standalone Git workspace can opt into a checkout on first send with `runtime.prompt(id, { text, worktree: true })`. The checkout and prompt are attached to the same session. `worktrees.get(id).workspaceCwd` records its original workspace, including a pinned subdirectory, and survives checkout restoration. Older records can use `repoRoot` as a fallback. `worktrees.status(id)` reports `changedPaths`, `atRiskLocalFiles` and `mergeState` against the local base ref. Removal independently verifies whether the branch can be deleted.

`runtime.sessions.diff(sessionId, { scope: 'working' })` lists net staged, unstaged and untracked changes in a local Git session or an active managed checkout. In a managed checkout, `scope: 'branch'` compares the merge base of its recorded base ref and `HEAD` against the current files. Both scopes use the checkout's execution environment and omit intact registered shared links. Pass a repository-relative `path` from `files` to receive its unified `patch`. Binary files have null line counts and an empty patch with `binary: true`. Text patches retain up to 64 KiB and 1,000 lines, with `truncated: true` when more content exists.

`SessionRecord.worktreeId` identifies the checkout attached to a managed session. To create a checkout independently of a session, supply a `projectId` or an absolute `location` with `environment` and `cwd`. Read `notice` on the creation result for offline fallback or pending setup approval.

```ts
const tree = await runtime.worktrees.create({ projectId, branch: 'docs-update' })
const { changedPaths } = await runtime.worktrees.status(tree.id)
await runtime.worktrees.archive(tree.id)
const restored = await runtime.worktrees.restore(tree.id)
await runtime.worktrees.remove(restored.id)
```

`list({ projectId, includeArchived })` and `get(id)` read checkout metadata. `branch` is the managed branch. On active local checkouts `currentBranch` and `head` report the observed Git state. A detached HEAD has a null `currentBranch`. Unavailable metadata is null. Call `status(id)` to run Git status in the checkout's environment and get changed paths. Archive and removal also check private files.

`archive` keeps an attached session and its history. After it returns, you can immediately call `create` with the same branch. Vela finishes pending cleanup for that branch before checking it out again. `restore` returns the new checkout ID and path and updates that session. `remove` retires the checkout, archives any attached session and resets its location to the main checkout. It returns `false` for an unknown or retired ID. `{ force: true }` discards uncommitted changes after writer and ownership checks. See [managed worktree settings](settings.md#managed-worktree-settings).

## Sessions

Use `runtime.sessions.*` to create, inspect, list, rename, delete, reset, pause/resume (`waitForIdle`), configure (`model`, `thinkingLevel`, `tools`, `cwd`), and export sessions backed by `vela.db`.

Resolve a thread with `await runtime.sessions.setArchived(id, true)` and reopen it with `false`. Resolving preserves history. For a managed checkout, an active writer must finish before archive. A fresh, accepted, non-passive wake also reopens the thread, including a forward from its coordinator. To archive a whole project, use `projects.update(projectId, { archived: true })`.

Use `sessions.list({ projectId, includeArchived: true })` for all project threads. `sessions.listSummaries` accepts the same options and returns sessions with saved messages. Its optional `lastMessage` previews up to 160 characters of the latest visible user or assistant text on the active branch.

Use `await runtime.sessions.searchMessages({ query: 'release notes' })` to search persisted visible conversation text. Optional fields are `projectId`, `includeArchived`, `limit` and `sessionIds`. Each result includes `sessionId`, nullable `projectId`, `sessionTitle`, `archived`, `messageId`, `seq`, `role`, a plain-text `snippet` and `createdAt`. Results default to 30 active-session matches, with a maximum of 100. Project scope, archive status, and an optional allowlist of session IDs apply before the limit. Results are ordered newest first with stable tie breaks. Whitespace-only queries return an empty array. Punctuation and wildcard characters are literal. One- and two-code-point queries use SQLite substring matching, including short CJK strings.

Pass a hit to `runtime.sessions.messages({ sessionId: hit.sessionId, aroundMessageId: hit.messageId, limit: 51 })` to read a chronological window around it. The limit defaults to 100 and caps at 500. At either edge, the window fills from the other side. An anchor belongs to one session and must remain on its active branch. A missing anchor or a request combining an anchor with `recent` or `cursor` raises an error. Continue forward by passing the returned `nextCursor` to the same session. Both anchor and continuation read persisted history, including for channel-backed sessions.

Read a session's messages with `await runtime.sessions.messages({ sessionId, limit: 20 })`. Pass the returned `nextCursor` as `cursor` to fetch the next page. Pass `recent: true` for the latest persisted active-branch rows in chronological order, and pass the returned `prevCursor` (present when older visible active-branch rows exist) as `before` to page backward in chronological order without contacting a channel. `before` must be a numeric sequence cursor and cannot be combined with `cursor`, `recent`, or `aroundMessageId`.

Each committed user message may carry `clientMessageIds`, the correlation tokens passed as `clientMessageId` to `runtime.prompt(...)`, built-in `runtime.steer(..., { clientMessageId })` or a channel host submission. Batched inputs keep all distinct tokens in input order. They survive reconnect and restart. Use a fresh token per send to match a pending row. Identify committed rows by message ID because different messages can share a token. A delivered assistant message may carry `delivery` with the channel receipt (`channel`, `externalChatId`, `externalMessageId`, `outboxId`, `sentAt`). The receipt's optional `messageId` names the persisted assistant message the delivery belongs to; it is filled at write time and on connected channel history rows, so a client can link an external row to its internal message without comparing text. Receipts written before the field existed parse unchanged without it.

### Session tree

Session transcripts form an append-only tree persisted in SQLite (`vela_messages`). Use `runtime.sessions.tree(sessionId)`, `runtime.sessions.navigateTree(sessionId, targetId, options?)`, `runtime.sessions.setLabel(sessionId, entryId, label)`, `runtime.sessions.fork(sessionId, entryId, options?)`, and `runtime.sessions.clone(sessionId, options?)` to branch and summarize without mutating historical entries. See [Sessions](sessions.md#session-tree).

## Events

`runtime.events.subscribe(listener)` receives durable state events persisted in SQLite `events(seq)` (`RuntimeEvent`), and `runtime.events.subscribeDeltas(listener)` receives live high-frequency streaming frames (`StreamDeltaEvent`):

- **`RuntimeEvent` payloads**: `run_started`, `message_committed`, `tool_started`, `tool_finished`, `approval_requested`, `approval_resolved`, `auto_retry_start`, `auto_retry_end`, `compaction_started`, `compaction_finished`, `compaction_failed`, `notify`, `audit`, `run_finished`, `session_reset`, `thread_updated`.
- **`StreamDeltaEvent` frames**: `text_delta`, `thinking_delta`, `reasoning_state`, `toolcall_end`, `tool_output_delta`, `bash_output_delta`. Every frame carries a per-session monotonic `seq`, the same cursor order as `events.bufferedDeltas(sessionId, afterSeq?)`.

The delta cursor is in-memory and process-local. It survives a completed run clearing its buffer and keeps increasing across consecutive turns in one daemon process, but it is **not** the durable `events.seq`: a restarted daemon starts again at `1`. On reconnect to a new daemon instance, discard any stored delta cursor before replay; `afterSeq` only refers to the current process.

A `reasoning_state` frame carries `sessionId`, `runId` and an `active` boolean. Use it for a transient indicator. Only `thinking_delta` supplies reasoning text. Clear the indicator when the run ends or waits for a decision.

To attach to a running session without drawing text twice, subscribe to deltas first, then read `events.bufferedDeltas(sessionId)`. Drop captured live frames whose `seq` is at or below the buffer's last `seq`; the replay and the live stream then share one cursor and never overlap.

A `thread_updated` event belongs to the coordinator (`sessionId`) and identifies the child in `threadSessionId`. Its reason is `created`, `renamed`, `archived`, `reopened`, `deleted` or `state_changed`. Refresh the session projection on these events. On reconnect, replay `events.list({ sessionId: hubId, afterSeq })` or filter by `projectId`, including after a child was deleted. Pass optional `types` (a list of non-empty event type strings; `[]` returns `[]`) to filter rows in SQLite before deserializing payloads, and `order: 'asc' | 'desc'` (default `'asc'`) to control sequence order.

See [02-events.ts](../examples/sdk/02-events.ts) and [JSON mode](json.md).

### Failed agent runs

When `run_finished` has `status: 'failed'`, `errorKind` carries a closed classification (`auth`, `billing`, `rate_limit`, `network`, `context_overflow`, `provider`, `unknown`) alongside `error` and an optional human-actionable `errorHint`. A missing provider API key reports `errorKind: 'auth'` with `Check your API key: /login or vela setup.` as the hint.

## Image input

Store inbound images via `runtime.blobs.storeInbound(...)` and attach them on `runtime.prompt(sessionId, { text, attachments: [{ blobId, name, mimeType, inlineOnly: true }] })` (or pass base64 `{ data, mimeType }` images to `runtime.steer(...)`).

For a built-in Vela session, you can reuse an inbound image you already stored. Supply a `blobId` for every image in the call or omit it for all of them. The runtime checks each reference before queuing any input. The blob must belong to the session, be unbound to a message, and match the MIME type and SHA-256 of the bytes decoded from canonical base64. Vela keeps the stored filenames and input order, including when the active run ends before the input arrives.

```ts
await runtime.steer(sessionId, caption, [{ data, mimeType, blobId: blob.id }], {
  clientMessageId: 'desk-42',
})
```

The optional `clientMessageId` follows the same 1–200 character rule as `prompt`. It correlates the inbox input with the saved message and does not deduplicate retries. The return type remains `Promise<void>`. Older daemons reject requests using either new field. Update and restart the service before resending a rejected request. If the connection broke during delivery, check history before retrying. Hosted external drivers use `prompt` with `steerRunId` and attachments for this workflow.

Vela detects PNG, JPEG, GIF, WebP, and BMP by bytes, applies EXIF orientation, and uses Photon WASM to resize images to a longest side of 2000 px and at most 4.5 MiB base64 (preserving alpha as PNG, encoding opaque images as JPEG quality 80). Normalized images persist in SQLite (`vela.db`) and degrade cleanly to `(image omitted: model does not support images)` on text-only models. See [05-images.ts](../examples/sdk/05-images.ts) and [06-tool-images.ts](../examples/sdk/06-tool-images.ts).

### Tool images

`read` detects JPEG/PNG/GIF/WebP/BMP from file headers regardless of extension. Extension tools from `@glows777/vela/extension-api` return `new ToolExecutionResult(details, content)` with `ToolContent` arrays containing `{ type: 'image', data, mimeType }`, normalized after `tool_result` hooks. See [06-tool-images.ts](../examples/sdk/06-tool-images.ts).

## Session storage

| Setup | Storage |
|---|---|
| CLI (default) / `vela daemon` | Consolidated SQLite WAL DB at `$VELA_DIR/vela.db` (`~/.vela/vela.db`); project files and blobs live under `$VELA_DIR` |
| `createRuntime({ agentDir })` | Persistent SQLite WAL DB at `<agentDir>/vela.db` |
| `createRuntime({ ephemeral: true })` | In-memory SQLite (`:memory:`), isolated from disk config/auth, cleaned up on `dispose()` |
| `createRuntime({ ephemeralSessions: true })` | In-memory SQLite (`:memory:`) while retaining owner `config.json`/`auth.json`/memory at `agentDir` |

Ephemeral blob storage is lazy: an in-memory runtime or session creates its `$TMPDIR` blob root on the first blob write, so one that never stores a blob leaves no temp directory behind, and `dispose()` / `releaseTransient()` removes the directory once it exists.

Long tool outputs are spilled to files under `<agentDir>/sessions/<id>/tool-results/` (or a temp directory when `ephemeral` / `ephemeralSessions` is set), with previews and paths recorded in SQLite `vela_tool_calls`. See [04-custom-storage.ts](../examples/sdk/04-custom-storage.ts).

## Sharing config and models

`loadConfig({ cwd, agentDir, env, trusted })` resolves `<agentDir>/config.json`, context files, skills, prompt templates, and `mcpServers` without executing extension code; `loadModels({ agentDir, env, providers })` resolves provider definitions; `fileCredentialStore(path)` and `memoryCredentialStore()` manage credentials; `createLocalExecutionEnv({ cwd, shellPath })` constructs a local `ExecutionEnv`; and `silentLogger` supplies a no-op `VelaLogger`.

## Built-in capabilities & extensions

Built-in capabilities (`background`, `memory`, `todo`, `web`, `mcp`) are enabled automatically in `createRuntime()` and configured via top-level keys in `<agentDir>/config.json` (plus `CreateRuntimeOptions` such as `mcp: false`, `dreamEnabled`, `extensionConfig`, or `extensions: ['-builtin:lark']`). Pass inline `VelaExtension` factories or file specs directly to `createRuntime({ extensions: [...] })`, importing extension authoring helpers (`ExtensionAPI`, `VelaExtension`, `createJsonSchema`, `defineJsonSchemaTool`, `ToolExecutionResult`, `SpilledToolOutput`, `configString`, `customMessageIfChanged`) from `@glows777/vela/extension-api`. See [Extensions](extensions.md) and [Built-in extensions](built-in-extensions.md).

## Testing

`@glows777/vela/testing` provides `createFauxModel()` (scripted responses), `createTestVela()` (driver test harness in a temp dir), `loadFauxScenario()`, and `recordModel()` / `replayScenario()`. See [Testing](testing.md).

## Examples

| Example | Purpose |
|---|---|
| [01-minimal.ts](../examples/sdk/01-minimal.ts) | One ephemeral runtime, one session, one prompt |
| [02-events.ts](../examples/sdk/02-events.ts) | Subscribe to `RuntimeEvent` and `StreamDeltaEvent` streams |
| [03-multi-session.ts](../examples/sdk/03-multi-session.ts) | Two sessions running concurrently in one Runtime |
| [04-custom-storage.ts](../examples/sdk/04-custom-storage.ts) | Persistent SQLite sessions across Runtime instances using `agentDir` |
| [05-images.ts](../examples/sdk/05-images.ts) | Inbound blob image attachments, fallback, and resume |
| [06-tool-images.ts](../examples/sdk/06-tool-images.ts) | Inline `VelaExtension` normalizing tool image outputs |
| [daemon-client.ts](../examples/daemon-client.ts) | Connecting to a running `vela daemon` via `connectRuntime()` |

### Branch operations

Use `sessions.branchInfo(id)` for ordered visible entries, parent and tip IDs, the active leaf, and verified fork positions. Native `navigateTree(id, entryId, { exact: true, expectedLeafId })` selects the entry itself. A guarded `prompt` checks `expectedLeafId` again, including `null` at the root. `sessions.forkPreview(id)` returns the managed checkout snapshot or `null`. Pass it as `expectedCheckout` to `fork` or `clone` when confirming through a UI. Callers that omit it fork at the current HEAD. A `branch_changed` event signals a navigation or bookmark update. Daemon protocol 14 requires a matching client.

Use `sessions.activity({ sessionIds, query? })` for a bounded message preview and anchor per local calendar day and conversation. It uses the active branch of each non-archived session. Only visible user and assistant messages count. A literal search narrows the matching dates. Use `firstUserOnly: true` for the earliest matching user message per session. Pass the resulting `messageId` to `sessions.messages({ sessionId, aroundMessageId })` to revisit that exchange.

`prompt(id, { text, autoTitle: true })` opts a new saved unnamed standalone conversation into initial naming. In-memory sessions skip naming. Use `session.hasStoredEntries` to distinguish an unused session from a saved tree with a null active leaf. The CLI and Desktop request this for local conversations. A configured native Vela model may issue one additional non-streaming summary request using up to 1,000 characters from the first user message and 500 from the reply. This request runs in the background. Failure leaves the initial name intact. `waitForIdle(id)` waits for that session's worker, while `waitForIdle()` also waits for background tasks.

## API stability

The public surface is:

- the exports of `@glows777/vela`, `@glows777/vela/extension-api`, and `@glows777/vela/testing` (snapshots in `packages/vela/api/public-api*.txt`; regenerate with `bun run api:update`, verified by `packages/vela/test/public-api.test.ts`),
- CLI flags,
- `config.json` keys,
- the `--mode json` event stream (`RuntimeEvent` + `StreamDeltaEvent`),
- event types,
- the SQLite session model and JSONL export format.

Anything marked `@internal` in the type declarations is not covered.

During 0.x, a breaking change bumps the minor version; patch releases don't break anything. Every breaking change is listed under "Breaking Changes" in [CHANGELOG.md](../CHANGELOG.md) with migration notes.
