# Settings

Vela reads its configuration from `~/.vela/config.json` (or `$VELA_DIR/config.json`) and, for trusted projects, from `<project>/.vela/config.json`. This page covers `config.json`, the data directory, project trust, context files (`AGENTS.md`), skills and prompt templates. Model provider fields inside `providers` are described in [Models](models.md).

## Files

| File | Scope |
|---|---|
| `~/.vela/config.json` | User configuration, including model defaults. |
| `~/.vela/cli-preferences.json` | Terminal display preferences, including `hideThinkingBlock`, which Ctrl+T updates. The terminal reads this file from the active profile. |
| `<project>/.vela/config.json` | Project configuration. Read only when the project is [trusted](#project-trust). See [Merge rules](#merge-rules) for host-owned keys. |
| `~/.vela/vela.db` (`trusted_paths`) | Saved project trust decisions (`vela.db` SQLite table). |
| `~/.vela/extensions/` | User extensions, loaded in every project. |
| `<project>/.vela/extensions/` | Project extensions. Loaded only when the project is trusted. |
| `~/.vela/skills/`, `~/.agents/skills/`, `<project>/.vela/skills/`, `<project>/.agents/skills/`, `<project>/.skills/` | Skills. Project skills load only when the project is trusted. See [Skills](#skills). |
| `~/.vela/prompts/`, `<project>/.vela/prompts/` | Prompt templates. Project templates load only when the project is trusted. See [Prompt templates](#prompt-templates). |
| `~/.vela/AGENTS.md`, `AGENTS.md` / `CLAUDE.md` in the working folder and its parents | Instructions put into the system prompt. Not gated by trust. See [Context files](#context-files). |
| `~/.vela/SYSTEM.md`, `<project>/.vela/SYSTEM.md` | Replaces the default system prompt. The project file needs trust. See [The system prompt](#the-system-prompt). |
| `~/.vela/APPEND_SYSTEM.md`, `<project>/.vela/APPEND_SYSTEM.md` | Text appended to the system prompt. The project file needs trust. See [The system prompt](#the-system-prompt). |

All files are optional. Invalid JSON, an unrecognized top-level key, a built-in extension section nested under `extensionConfig`, or a key with the wrong type in `config.json` stops the CLI with a `[config]` error and exit code 2. Startup fails fast across CLI, Desktop, and SDK loaders whenever legacy `settings.json`, `models.json`, or `mcp.json` exist without `config.json`; see [Upgrading](upgrading.md).

When you start Vela from your home directory, `<project>/.vela` is `~/.vela` itself; it is read once, as user configuration, and no trust question is asked.

## Settings follow the session location

For sessions opened or resumed in another project, declared `skills` and `prompts`, `model`, `thinkingLevel`, `limits`, `autoCompaction`, and `shellPath` come from that session's trusted `.vela/config.json`, not the directory where Vela started. Relative declared resource paths resolve beside that config file. A denied project contributes none of these values or resources; it does not fall back to the startup project's configuration. User settings remain the shared base, and explicit CLI/SDK overrides retain priority. Saved model/thinking selections and later manual selections are not replaced by project defaults.

Resources and defaults are prepared once for the session's location. Opening B between two turns in A does not rebuild A's prompt or tools. Editing A's settings leaves an already-prepared A session unchanged; a new A session reads the updated settings. This keeps normal wakes stable rather than inserting changing configuration into the system prompt.

`dataDir` is a bootstrap exception: the host resolves its storage directory at startup, before it can locate saved sessions. It does not move when a session resumes elsewhere. Channel sessions continue to ignore project `tools`; channel tool selection retains its existing rules.

Project extension registrations and configuration-driven MCP connections also follow the prepared session location and configuration snapshot. Sessions at the same location and snapshot share an instance until the last session closes; new sessions see changed settings without mutating existing ones. User custom extensions remain host singletons with user configuration, and explicit SDK/CLI extension factories remain host-owned. Providers, credentials, `drivers`, `defaultDriver`, `worktreeSetupApprovals`, `environments`, `location`, listeners (`lark`, `webhooks`, `eventDefaultTarget`) and `dataDir` remain host-level configuration. CLI `tools` and the model-cycling list (`enabledModels`) come from the prepared session’s user/project config, including after resume or session switches. Explicit CLI tool flags still apply on top, and the unscoped model picker and `--list-models` still list the host’s available models. If a session switch finds an invalid project tool list, the CLI reports the problem and keeps the current session.

## Merge rules

Project settings are applied on top of user settings:

- Objects (`limits`, `web`, `memory`, `extensionConfig`) are merged key by key, recursively (`$VAR` interpolation runs once per layer before merging).
- `mcpServers` entries follow replacement/override semantics: a project entry with `command`, `url`, or `type` replaces the owner entry of that name outright; an entry without those keys overrides only `enabled`, `exposure`, and `toolExposure` (missing `${VAR}` references in `mcpServers` fail strict validation rather than expanding to empty strings; see [MCP servers](mcp.md)).
- `extensions`, `skills` and `prompts` lists are concatenated: user entries first, then project entries.
- `tools` with plain names replaces the user list; a list of only `+name` / `-name` entries is appended, and an empty list replaces it with no tools (see [tools](#tools)).
- Host-owned keys (`drivers`, `defaultDriver`, `worktreeSetupApprovals`, `environments`, `location`, `providers`, `lark`, `webhooks`, `eventDefaultTarget`) are stripped from `<project>/.vela/config.json` before merging.
- Every other value is replaced by the project's value.

Relative paths in `extensions`, `skills` and `prompts` resolve from the directory of the config file that lists them. `~` expands to the home directory.

## Keys

```json
{
  "model": "anthropic/<model-id>",
  "thinkingLevel": "medium",
  "tools": ["+grep", "+find"],
  "dataDir": ".vela-data",
  "shellPath": "/bin/zsh",
  "limits": { "maxRetries": 5 },
  "extensions": ["-builtin:lark", "./extensions/todo.ts"],
  "skills": ["~/shared-skills"],
  "prompts": ["~/shared-prompts"],
  "web": { "tavilyKey": "$TAVILY_API_KEY" }
}
```

| Key | Type | Default | Description |
|---|---|---|---|
| `model` | `"provider/id"` | none | Model for new sessions. A trusted project's `.vela/config.json` sets it for sessions started in that project. See [Models](models.md#selecting-a-model). |
| `enabledModels` | string[] | none | Models Ctrl+P cycles through, like pi's `enabledModels`. See [Enabled models](#enabled-models). |
| `thinkingLevel` | `off` \| `minimal` \| `low` \| `medium` \| `high` \| `xhigh` \| `max` | `medium` | Thinking level for new sessions. Save the user default with Ctrl+S in `/thinking`. A trusted project's `.vela/config.json` can override it. |
| `tools` | string[] | `read`, `write`, `edit`, `bash` | Tools a new CLI session starts with. Plain names (or `*` patterns) select exactly those; `+name` / `-name` entries turn default tools on or off. See [tools](#tools). |
| `providers` | object | `{}` | Host-only custom model providers and overrides (see [Models](models.md#providers)). |
| `mcpServers` | object | `{}` | MCP server definitions (see [MCP servers](mcp.md)). |
| `drivers` | object | auto-detected | Owner launcher overrides keyed by `claude-code`, `codex` or `pi`. Each accepts `command` (an executable name or absolute path), optional `args` and literal `env` values. |
| `defaultDriver` | string | `vela` | Default driver for new projects and standalone sessions created without an explicit driver. The terminal CLI always selects `vela`. An unknown default stops creation when used and the error lists the registered drivers. Children inherit the project or thread default unless created with an explicit driver. |
| `environments`, `location` | object | none | Host-only execution environments (Docker containers with `env`, `credentials`, `skills`, `mcp`, `prompts` and `allow` boundary controls; see [Docker](docker.md)) and reserved default location (not yet applied by CLI startup). |
| `baseRef` | string | `origin/main` | Default base ref for new managed Git worktrees. See [Managed worktree settings](#managed-worktree-settings). |
| `worktreeBasePath` | string | `~/vela/worktrees` | Parent directory for local managed Git worktrees (`<worktreeBasePath>/<repo>`). |
| `sharedDirectories` | string[] | `[]` | Git-ignored directories symlinked from the main checkout into managed worktrees (such as `node_modules`). |
| `worktreeSetup` | string | none | Optional shell script run when hydrating a new managed worktree (requires matching owner approval in `worktreeSetupApprovals`). |
| `worktreeSetupApprovals` | array | `[]` | Host-only list of `{ environment, repoRoot, sha256 }` approvals authorizing `worktreeSetup` scripts. |
| `lark` | object | `{}` | Host-only built-in Lark channel settings (`appId`, `appSecret`, `owners`, `chats`, `timezone`). |
| `web` | object | `{}` | Built-in web search configuration (`tavilyKey`, `serperKey`). |
| `memory` | object | `{}` | Built-in memory extension settings (`dream`). |
| `webhooks` | object | none | Host-only HTTP webhook receiver settings (for example GitHub webhook `secret`, `repositories`, `apps`, `issueLabels`). |
| `dataDir` | string | under `~/.vela/projects/` | The project's data directory (see [Data directory](#data-directory)). A relative path resolves from the working folder. |
| `eventDefaultTarget` | `{ channel: string, chatId: string }` | none (drop) | Host-only optional fallback for external events with no matching subscription. The top-level conversation must already exist and be enabled; it is never created implicitly. Both fields must be nonempty and surrounding whitespace is trimmed (also for the direct channel-aware SDK option). Matching disabled/unavailable subscriptions never fall through here. See [external events](channels-reference.md#external-event-subscriptions). |
| `shellPath` | string | `bash` on `PATH`; Git for Windows Bash on Windows | Shell the `bash` tool runs commands with (`<shellPath> -c <command>`), like pi's `shellPath`. On Windows, Vela looks for Git for Windows at its standard install paths and on `PATH`, preferring `bin\\bash.exe` so a `bash.cmd` shim cannot shadow it. |
| `limits` | object | see below | Overrides runtime limits. |
| `autoCompaction` | boolean | `true` | Compact the context automatically (pi's `compaction.enabled`). `false` turns off threshold summaries and compact-and-retry on overflow. `/compact` still works. See [Sessions](sessions.md#turning-automatic-compaction-off). |
| `extensions` | string[] | `[]` | Extension files or directories, and `builtin:` switches. |
| `skills` | string[] | `[]` | Extra skill directories or files. |
| `prompts` | string[] | `[]` | Extra prompt template directories or files. |
| `extensionConfig` | object | `{}` | Custom third-party extension configuration, keyed by extension name (built-in sections live at top level). |

<a id="defaulttools"></a>
### tools

`tools` sets the tools a session starts with, using the same `+name` / `-name` syntax as `--tools` (like pi). A list of only modifiers changes the default set and leaves tools from extensions alone:

```json
{ "tools": ["+grep", "+find"] }
```

Standalone chats start with `read`, `bash`, `edit` and `write` plus enabled extensions and MCP tools. [Project and channel defaults](built-in-extensions.md) also include collaboration, automation, memory, todo, web and background tools. Use `"extensions": ["builtin:search"]` for all three search tools. A list with plain names (or `*` patterns) replaces the default set and is an allowlist: tools from extensions are off unless the list names them.

A shared `"tools": ["-session_start"]` setting disables child creation in a Hub and has no effect in sessions where the tool is unavailable. Misspelled names still produce an error.

A project list with plain names replaces the user list, while a list of only `+name` / `-name` entries is appended to it. The merged list is resolved in one pass: plain names and `*` patterns select tools first, then the modifiers apply in order, so a project's `-bash` removes a tool the user selected with `*`. A user-level `["+grep"]` can therefore be narrowed by a project-level `["-grep"]`. An empty project list replaces the user list with no tools, so a project can turn the default tools off (pi appends an empty list and keeps the user's tools). `--tools` on the command line replaces the setting; its `+name` / `-name` entries apply on top of the setting's list.

### Enabled models

`enabledModels` lists patterns in the order Ctrl+P should visit them. A pattern with `/` matches `provider/id`; one without matches the model id under any provider. `*` matches anything, and matching ignores case. Only available models (providers with a credential) are included.

```json
{ "enabledModels": ["anthropic/claude-opus-4-8", "gpt-5.5", "openrouter/moonshotai/*"] }
```

Without the setting, or when no pattern matches, Ctrl+P cycles through all available models.

### limits

| Key | Default | Description |
|---|---|---|
| `maxRetries` | `3` | Retries for retryable model errors. |
| `retryBaseMs` | `500` | Base delay of the exponential backoff; `0` retries immediately. |
| `retryMaxMs` | `30000` | Maximum backoff delay. |
| `summaryThreshold` | `150000` | Estimated input tokens at which the history is summarized. |
| `maxInputTokens` | `183616` | Reference input token ceiling derived from `contextWindow` (compact thresholds follow it). |

The SDK takes the same keys as `createRuntime({ limits })`; unknown keys are an error in both places.

When the model entry has a `contextWindow` `W` (in `providers` or an extension provider's model list), `maxInputTokens` and `summaryThreshold` are derived from it instead of using the defaults above, which correspond to a 200k window:

| Limit | Derived value |
|---|---|
| `maxInputTokens` | `W - 16384`, but at least `W / 2` |
| `summaryThreshold` | `min(0.75 W, maxInputTokens - 0.1 W)` |

A 128k window gives `111616` and `96000`. Without `contextWindow` the defaults apply and the footer assumes a 200k window. The limits are recomputed when you switch models, and a value you set in `limits` always wins over the derived one. How compaction uses them is described in [Sessions](sessions.md#compaction).

### extensions

A list of extension files and directories to load, and `builtin:` switches that turn the built-in extensions off and on (`"-builtin:web"`, `"+builtin:web"`). Load order, entry formats and `--no-extensions` are described in [Extensions](extensions.md#where-extensions-load-from).

### Built-in and custom extension sections

Built-in capabilities read top-level sections (`lark`, `web`, `memory`, `webhooks`, and strict-variable `mcpServers` — see [MCP servers](mcp.md)), while custom third-party extensions read `extensionConfig.<name>` as `vela.config`. String values in `lark`, `web`, `memory`, `webhooks`, and `extensionConfig` support `$NAME` or `${NAME}` once per config layer (an unset variable becomes an empty string; `$$` is a literal `$`). Placing any built-in extension name (`lark`, `web`, `mcp`, `memory`, `channel`, `local`, `background`, `todo`) under `extensionConfig` is rejected.

```json
{
  "web": { "tavilyKey": "${TAVILY_API_KEY}" },
  "lark": { "owners": "ou_xxx,ou_yyy", "timezone": "Asia/Shanghai" },
  "extensionConfig": {
    "my-plugin": { "endpoint": "${MY_PLUGIN_URL}" }
  }
}
```

The CLI fills built-in sections from environment variables first (`TAVILY_API_KEY`, `LARK_APP_ID` and the others listed in [CLI](cli.md#environment-variables)); values in `config.json` override them. The keys each built-in extension reads are listed in [Built-in extensions](built-in-extensions.md).

`lark.timezone` is the single IANA timezone for scheduled wake-ups (for example `Asia/Shanghai`); omitted, it uses the process timezone. Startup rejects invalid names. Reminder creation accepts local dates/times in this zone, and both tool confirmations and `!timers` show it explicitly. Recurring schedules follow the configured wall time; changing the zone shifts their UTC occurrences. Saved one-off instants do not change. See [scheduled wake-ups](channels.md#scheduled-wake-ups-m4) for weekday, DST and cancellation behavior.

## Local agents

If you already use Claude Code, Codex or pi, open **Engine and model** in a Project (or configure Main Session and Worker Thread defaults in **Project Settings**). Vela uses the CLI, configuration and credentials available to the user running the daemon. Desktop Projects and SDK sessions run your installed `claude` and `codex app-server` over stdio. Both distributions ship a JavaScript helper for reading and forking Claude history. New terminal conversations default to the built-in Vela engine. Vela speaks RPC to `pi` directly and supplies its Runtime Control extension for Projects. (To steer existing local or remote SSH CLI sessions across machines in Vela Desktop, see the [Herdr client](desktop.md#herdr-client).)

Vela checks absolute directories on the daemon's `PATH`, common user and system locations such as `~/.local/bin`, Homebrew and npm global bins, and Node installations under `$NVM_DIR/versions/node` or `~/.nvm/versions/node`. A CLI with a Node shebang can use the Node executable beside it even when Desktop started without NVM on its path. Discovery never sources your shell startup files. Settings or credentials exported only in a terminal may be unavailable to a GUI daemon.

Reopen the picker after installing, replacing or removing a CLI. Running turns can finish. If a saved choice is missing, repair it or choose another engine explicitly. For a launch, authentication or model discovery error, run the CLI under the daemon's account, fix the problem there, then select **Retry**. Only the selected engine is queried for models. Docker sessions require Vela. [Channel credential restrictions](security.md) still apply.

The optional owner setting `drivers.<id>.command` replaces the launcher. Use the native `claude`, `codex` or `pi` executable. Vela supplies the protocol arguments. Without a configured command, `CLAUDE_CODE_EXECUTABLE` and `CODEX_PATH` override detection for their respective engines. A configured command takes precedence even if it is missing. Vela passes `args` and `env` to the launcher. Workspace configuration cannot supply these overrides.

For an old Claude launcher configured as `node` with a single absolute `node_modules/.bin/claude-agent-acp` argument and an explicit absolute `env.CLAUDE_CODE_EXECUTABLE`, Vela uses the specified Claude executable directly without rewriting your settings. Replace other adapter commands with a native executable and remove adapter arguments. Start a new session for conversations created through the old adapters. Their saved transcripts remain available, but resume, pending decisions and fork points do not transfer.

For Codex, set `drivers.codex.command` to the native executable, or set `CODEX_PATH` when using automatic discovery. Vela supplies `app-server --listen stdio://`. Remove old adapter arguments. An owner override using Node with a single absolute `.bin/codex-acp` argument and an explicit absolute `drivers.codex.env.CODEX_PATH` runs that native executable directly. This compatibility rule leaves the configuration file unchanged. Other Codex ACP launchers require manual replacement.

**Claude Code and Codex request full host access when a session has no saved mode.** This applies to new and existing sessions on their next executable open, including sessions used through Desktop, the CLI, the SDK, project hubs, enabled channels, topics and workers. Claude Code requests `bypassPermissions`. Codex requests `:danger-full-access` with approval policy `never`. Both can run commands and change files outside the checkout as the daemon user without prompting. Check [channel access](security.md#channel-senders) before enabling either engine for a group.

To use the CLI’s native policy, explicitly save `default` with [sessions.setMode](sdk.md) before sending input. Claude Code also accepts `plan`, `acceptEdits` and `dontAsk`. For Codex, `default` uses the checkout’s native trust, permission profile, approvals and reviewer. `read-only` restricts access with networking off where the native policy allows that change. `workspace-write` requires an existing workspace-write policy and preserves its restrictions. Keep `default` for custom profiles. Managed requirements still apply. If the CLI refuses the requested policy or Vela cannot verify it, check the installed version and managed settings or choose an allowed mode. Vela stops before sending input.

Choose a thinking level supported by both the active Codex model and Vela. Codex `none` appears as `off`. Vela cannot save `ultra` or `persistent`, so they are omitted from the choices. When a session starts or resumes, Vela checks the saved options and skips the thinking level update if Codex already uses that level.

Vela reserves the MCP server name `vela_runtime` for scoped Project tools. Rename a conflicting server in Codex configuration.

## Data directory

Vela keeps per-project data outside the project, in `~/.vela/projects/`. The directory name is the absolute path of the working folder with the leading separator dropped and `/`, `\` and `:` replaced by `-`, wrapped in `--`, followed by the first 8 hex characters of the path's SHA-256. For `/home/me/code/app`:

```text
~/.vela/
├── config.json
├── cli-preferences.json               terminal display preferences
├── vela.db                           sessions, messages, tool calls, runs, approvals, usage, trusted_paths, oauth_registrations
├── debug.log                         VELA_DEBUG=1 in interactive mode
├── bin/                              rg / fd downloaded by the CLI
├── extensions/
├── skills/
├── prompts/
├── AGENTS.md                         user-wide instructions (optional)
├── SYSTEM.md                         replaces the system prompt (optional)
├── APPEND_SYSTEM.md                  appended to the system prompt (optional)
└── projects/
    └── --home-me-code-app--1a2b3c4d/
        ├── sessions/
        │   └── <session id>/
        │       ├── tool-results/     spilled long tool outputs
        │       └── uploads/          session upload metadata
        └── memory/                   memory extension (MEMORY.md and one file per memory)
```

The hash keeps two folders whose readable names collide (`/a-b/c` and `/a/b-c`) apart. Set `dataDir` to store a project's per-project files (`sessions/`, `memory/`) somewhere else (CLI database state still lives in `$VELA_DIR/vela.db` / `~/.vela/vela.db`). Session storage and export format are described in [Session format](session-format.md).

## Project trust

A project's `.vela/config.json`, `.vela/extensions/`, `.vela/prompts/`, `.vela/SYSTEM.md`, `.vela/APPEND_SYSTEM.md` and skills (`.vela/skills/`, `.skills/`, and `.agents/skills/` in the working folder or a parent up to the git root) can change Vela's behavior, run code on your machine or put instructions in front of the model, so Vela loads them only for trusted projects (like pi's project resources). Projects with none of these are not asked about. `AGENTS.md` and `CLAUDE.md` don't count: they load either way (see [Context files](#context-files)).

| Situation | Result |
|---|---|
| `--approve` / `--no-approve` | Trusted / not trusted for this run (`--approve` applies only to the startup local directory; nothing is saved). |
| A decision is saved in `~/.vela/vela.db` (`trusted_paths`) | That decision is used. A decision for a directory also applies to the directories under it; the closest one wins. Non-local workspaces scope keys by owner `dataDir` and percent-encoded environment name (`env:<encodedOwnerDataDir>:<encodedName>:<posixCwd>` or SDK `env:<encodedName>:<posixCwd>`, e.g. `env:team%2Fdev:/workspace`). |
| Interactive mode, no saved decision | Vela asks `Trust this project and load it? (y/N)` and saves the answer. |
| Print or JSON mode, no saved decision | Not trusted. A notice on stderr says to pass `--approve`. |

When a project is not trusted, Vela prints a `[trust]` notice and runs with the user configuration only. Saved decisions live in the `trusted_paths` table of `~/.vela/vela.db` (or `$VELA_DIR/vela.db`), mapping canonical local paths (or owner-scoped `env:<encodedOwnerDataDir>:<encodedName>:<posixCwd>` container keys, such as `env:team%2Fdev:/workspace` for an environment named `team/dev`) to `1` (`true`) or `0` (`false`).

Trust only controls what loads at startup. It does not limit what tools can do afterwards, and it does not make a project's files safe to read; see [Security](security.md#project-trust).

## Managed worktree settings

New work and topic sessions in Git projects receive separate checkouts. The hub stays in its project workspace. Pass `worktree: false` to `sessions.create` or `session_start` to use the project checkout. A standalone session can opt in with `worktree: true` and an explicit Git location.

Archiving a managed session checks for active writers, Git changes, changed private files and replaced shared links. A clean checkout moves to a sibling trash directory for cleanup. An explicit reopen or a fresh non-passive wake restores the session at a new path with its history and memory. Unmerged branches are retained. An owned branch can be removed after Git proves its changes reached the fetched base and its tip still matches the checked commit. A missing, manually deleted branch requires inspection.

`sessions.delete(id, { force: true })` discards uncommitted edits and private-file changes. The runtime still stops writers and verifies checkout and link ownership. Shared directory targets remain in the main checkout. An exact GitHub PR subscription belongs to one active session per project. A conflicting request identifies the session that already receives its events.

Local checkout metadata uses filesystem notifications for Git administration files. Docker checkouts keep their metadata in the container. Request `worktrees.status(id)` for Git changes in either environment. See the [worktree SDK](sdk.md#git-worktrees).

The runtime allocator reads `baseRef`, `worktreeBasePath`, `sharedDirectories`, and `worktreeSetup` from owner config and the trusted main checkout's `.vela/config.json`. Project values take precedence. With no explicit `baseRef`, the allocator tries the fetched `origin/main`, then local `main`, then the current branch of the main checkout. A detached checkout uses its current commit. To use a specific base, set `baseRef` to an existing branch. An empty repository needs its first commit before Vela can create a worktree.

For local projects, the default parent is `~/vela/worktrees/<repo>`. Local Lark groups use their group data directory, and Docker environments use `/workspace/.worktrees/<repo>` inside the container.

List private files or directories in `.worktreeinclude` in the main checkout, one literal relative path per line. Blank lines and `#` comment lines are skipped. Directory names may end in `/`. Missing entries and missing shared directories are skipped so a single config can cover optional local files. Existing entries must be ignored by Git. Copies are independent, with a combined limit of 2 GiB and 50,000 files. Use `sharedDirectories` for ignored directories whose contents should be shared, such as `node_modules`. Changes made through a shared link are visible in the main checkout.

`worktreeSetup` contains shell source. A skipped setup reports its SHA-256 digest. To approve it, review the source and add a `worktreeSetupApprovals` entry in the owner's `config.json` with `environment`, `repoRoot` (the canonical main checkout path in that environment), and `sha256`. Changing any of those values requires a matching approval. The runner receives `VELA_ROOT_PATH` and `VELA_WORKTREE_PATH` and starts in the new checkout.

## Context files

Like pi, Vela puts project instructions from `AGENTS.md` or `CLAUDE.md` into the system prompt. It looks in `~/.vela/` first, then in every directory from the filesystem root down to the working folder, and takes at most one file per directory, the first of `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`. Files closer to the working folder come later, so their instructions read as more specific. In a git worktree nested inside its main checkout, the main checkout's file is skipped when the worktree has its own.

The files are read at startup and are not gated by project trust (same as pi): they are text for the model, which would read them anyway when it reads the project. Treat a folder's instructions as untrusted input even when you decline trust. `--no-context-files` turns them off. In the SDK, pass `contextFiles` to `createRuntime()`; see [SDK](sdk.md#createruntime-options).

The CLI prints the paths it loaded. Print and JSON modes write one `[context]` line to stderr. Interactive mode writes that line into the chat log at startup, and `/status` lists the same paths after `Context files:`. A file in the working folder is shown relative to that folder (`AGENTS.md`). A file under the home directory is shown with `~`. A file under the agent directory that is outside the home directory is shown with `$VELA_DIR`. With `--no-context-files`, or when no file was found, there is no line.

## Skills

Skills follow the [Agent Skills](https://agentskills.io) format, like pi. A skill is a directory with a `SKILL.md`:

```text
.vela/skills/
└── code-review/
    ├── SKILL.md
    └── checklist.md
```

```markdown
---
name: code-review
description: Review the current diff for bugs. Use before committing.
---
Read the diff with `git diff`, then go through checklist.md ...
```

| Front matter | Description |
|---|---|
| `name` | Skill name: lowercase letters, digits and hyphens, at most 64 characters. Defaults to the directory name. A name that breaks these rules loads with a warning. |
| `description` | Required (a skill without one is skipped with a warning). Says what the skill does and when to use it; the model decides from this. |
| `disable-model-invocation` | `true` hides the skill from the model; only `/skill:<name>` runs it. |

The system prompt lists each skill's name, description and the path of its `SKILL.md`, and tells the model to read the file with `read` when a task matches. The body is not in the system prompt. Sessions without `read` or `bash` get no list. Relative paths in a skill resolve against its directory.

You can also send a skill yourself: `/skill:<name> [instruction]` sends the skill's body, wrapped in a `<skill>` block, followed by your instruction, as your message. This works in every CLI mode and through `runtime.prompt()`. `/skill` lists the skills.

A directory that contains `SKILL.md` is one skill and is not searched further. Other directories are searched recursively, and a `.md` file with a `description` placed directly in a listed directory is a skill too. Names starting with `.` and `node_modules` are skipped. Local sessions use the first definition of each name in this priority order.

1. `<project>/.vela/skills/` (trusted projects only)
2. `.agents/skills/` in the working folder and each parent up to the git root (trusted projects only)
3. `<project>/.skills/` (trusted projects only)
4. paths in the project's `skills` setting (trusted projects only)
5. paths in the user's `skills` setting, in configuration order
6. `$VELA_DIR/skills/` (default `~/.vela/skills/`)
7. `~/.agents/skills/`

User skills are available even if you decline project trust. The home directory's `.agents/skills/` remains a user source when it is an ancestor of the workspace. In the [SDK](sdk.md), `createRuntime({ skills })` replaces user discovery with the supplied list, including an empty list. Trusted project skills still take precedence.

## Prompt templates

A prompt template is a Markdown file whose body is sent when you type `/<name> [args]`, where the name is the file name without `.md` (like pi):

```markdown
---
description: Review a file
argument-hint: <file> [focus]
---
Review $1. Focus on ${2:-correctness}.
```

`/review src/app.ts "error handling"` sends `Review src/app.ts. Focus on error handling.` Arguments are split like a shell (quotes group words). Placeholders: `$1`, `$2`, … for one argument, `$@` or `$ARGUMENTS` for all of them, `${N:-default}` and `${@:-default}` for a fallback, `${@:N}` for the arguments from the Nth on and `${@:N:L}` for L of them. Without a `description`, the first line of the body is shown in completion.

Templates load from `<project>/.vela/prompts/` (trusted projects only), the `prompts` setting and `~/.vela/prompts/`, one level deep; the first template with a name wins. Extension commands with the same name run instead of a template. The SDK takes preloaded templates through `createRuntime({ promptTemplates })`.

## The system prompt

The system prompt is built from named, tagged sections: the intro paragraph (untagged), `<tools>`, `<deferred_tools>`, `<rules>`, `<docs>`, `<addendum>`, `<project_context>`, `<skills>`, `<model>`, `<cwd>`, then one section per extension (for example `<memory>`). `/context` counts it as one part of the window, and `VELA_DEBUG=1` lists which sections are on. `<model>` identifies the active model and provider (like `pi`). The system prompt omits OS, shell, date, time of day, timezone and git branch so the prefix stays stable across turns and days. `<docs>` is omitted when running off-host.

The default intro describes the file and shell capabilities available for code and project work. Sessions with only conversational or other tools get a general introduction. `<tools>` names every tool this session can call that has a `promptSnippet`, and `<rules>` carries the rules those tools bring with them, so a session narrowed to `read` is never told to use `bash`, `write` or `edit`.

The CLI resolves these two project files from the session’s working directory, including when resuming a saved session or opening another project through Local. Their contents are part of the session resource snapshot and stay stable across ordinary wakes.

Text in `~/.vela/SYSTEM.md`, or in `<project>/.vela/SYSTEM.md` when the project is trusted (the project file wins), replaces the default prompt: it becomes the intro paragraph and `<tools>`, `<rules>` and `<docs>` are left out. `--system-prompt <text or file>` (repeatable) replaces both for one run. In the SDK, pass `systemPrompt` to `createRuntime()`. Addendum, project context, skills, model, cwd and extension sections stay.

Text in `~/.vela/APPEND_SYSTEM.md`, or in `<project>/.vela/APPEND_SYSTEM.md` when the project is trusted (the project file wins), is added to the system prompt in an `<addendum>` section. `--append-system-prompt <text or file>` (repeatable) replaces both for one run. In the SDK, pass `appendSystemPrompt` to `createRuntime()`.

`<docs>` points at Vela's own README, `docs/` and `examples/` folders, so the model reads the installed documentation when it is asked about the harness, its SDK or its extensions. A source checkout that was never built has no `docs/` folder and gets no such section; the SDK can name its own folders with `createRuntime({ docs })`, or turn the section off with `docs: false`.

## Legacy data

Older versions of Vela wrote data into `.sessions/`, `.memory/`, `.usage/`, `knowledge.db`, and per-session `transcript.jsonl` / `requests.jsonl` files. v0.9 makes a clean break to SQLite (`vela.db`) for sessions, runs, approvals, and usage with no automatic JSONL session migration. See [Upgrading to Vela v0.9](upgrading.md) for details.
