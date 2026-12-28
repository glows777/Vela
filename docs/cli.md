# CLI

This page documents the `vela` command: its options, run modes, the interactive terminal UI, slash commands and environment variables.

```sh
vela [prompt...] [-p | --mode text|json] [-c | -r | --session <id> | --fork <id>]
     [-e <extension>]... [--no-extensions] [--no-session]
     [--approve | --no-approve] [--model provider/id] [--thinking <level>]
     [--agent-dir <dir>] [-h | --help] [-v | --version] [-- prompt...]
vela project <info | threads | propose | spawn | read | steer | resolve | report | memory | library | message | handoff> [options]
vela sessions <list | read | delete> [options]
vela daemon [start | stop | status | run | transfer --confirm]
vela update [--check]
vela setup [lark]
vela setup hooks [--yes] [--dry-run] [--remove]
vela setup github [owner/repo...] [--url https://public-origin]
```

An unknown option or a bad value prints the usage line and exits with code 2. Retired commands (`vela serve` and `--mode rpc`) also exit with code 2 and point to `vela daemon` and `connectRuntime()`. Use `--` to stop option parsing and treat every remaining argument as a prompt (for example, a prompt starting with `-`).

## Run the CLI from Desktop

Released Vela Desktop includes the full CLI on macOS and Linux. No separate Node, Bun or Vela installation is required. The CLI and Desktop share the same background service and history when they use the same `VELA_DIR` (default `~/.vela`). A launcher uses the app's bundled Core version, shown by `vela --version`. The Desktop version can differ.

1. Move Vela.app to a permanent, writable Applications folder or extract the complete Linux archive to a writable folder you intend to keep. Reopen Vela there.
2. Open **Settings → Integrations → Command line** (also linked from **Settings → General → Command line**). Check `command -v vela` in your terminal as well. Desktop can see a different PATH from your shell.
3. Choose **Install launcher** to create `~/.local/bin/vela`. Run `~/.local/bin/vela --help` to verify it. Desktop leaves your shell profiles alone. To use the short name, add `~/.local/bin` to PATH yourself if needed. Append it after existing entries to preserve their priority.

If Desktop finds another `vela` or the destination is occupied, it shows the bundled command you can run directly. Copy the entire command, including `ELECTRON_RUN_AS_NODE=1`, and append CLI arguments. Keep an existing npm or Bun installation if you use it. To switch, first resolve the conflict with its original installer or adjust PATH, then reopen Desktop.

Choose **Remove launcher** before moving or deleting the app. Reinstalling the app at the same path keeps the launcher working. After a move, Desktop leaves the previous launcher untouched. Inspect `~/.local/bin/vela` and its target, move the stale file aside yourself if appropriate, then choose **Refresh** and install again. Desktop refuses to remove edited files, replacements, symbolic links and launchers for another app. Removing a launcher leaves sessions, configuration and running services intact.

## Options

| Option | Description |
|---|---|
| `project <subcommand> [options]` | Control-plane CLI for Vela Projects over local `projects.sock` or remote scoped Bearer Token HTTP RPC. See [Projects CLI](#projects-cli). |
| `sessions <list\|read\|delete> [options]` | List, read, or delete standalone local Vela sessions over the daemon IPC socket. See [Managing sessions from the CLI](#managing-sessions-from-the-cli). |
| `daemon [start\|stop\|status\|run\|transfer --confirm]` | Manage the resident single-writer local daemon (`<VELA_DIR>/vela-ipc.sock`). Default subcommand is `status`. See [daemon](#daemon). |
| `update [--check]` | Check the invoked installation or review an update. See [Updating Vela](#updating-vela). |
| `prompt...` | Outside management commands, every argument that is not an option is a prompt. Several prompts are sent one after another. |
| `@file` | Attach a file to the first prompt: images are detected by header; text is inlined as `<file name="…">…</file>`. A missing or unreadable file exits 1. |
| `-p`, `--print` | Run the prompts, write the last assistant answer to stdout, then exit. |
| `--mode text` | Same as `-p`. |
| `--mode json` | Run the prompts and write one `RuntimeEvent` / `StreamDeltaEvent` JSON line per event to stdout, then exit. See [JSON mode](json.md). |
| `--agent-dir <dir>` | Override `VELA_DIR` (owner configuration and database directory). |
| `-c`, `--continue` | Continue the most recent standalone session in this working directory, or start a new one. |
| `-r`, `--resume` | Pick a saved session at startup. Interactive mode only. |
| `--session <id>` | Open the session with this id, creating it if it does not exist. Ids use letters, digits, `_` and `-` (`^[A-Za-z0-9_-]{1,128}$`), up to 128 characters; an invalid id is a usage error (exit code 2). |
| `--no-session` | Keep the conversation in memory only; it is not saved and cannot be resumed. Tool call history, usage records and long tool output are not written to SQLite or the data directory (long tool output uses a temporary directory removed when the session closes). Memory is still written. |
| `--fork <id>` | Copy the saved session `<id>` into a new session (with a new id) and start there, like pi. The original is not changed. |
| `--export <id> [output]` | Write a saved session from `vela.db` (by id) directly without initializing models or extensions and exit, like pi. Writes HTML by default (`vela-session-<id>…html` in the current folder), or JSONL when `output` ends with `.jsonl`. |
| `--model <provider/id>` | Use this model. See [Models](models.md). |
| `--thinking <level>` | Thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. |
| `-e`, `--extension <path>` | Load an extension file or directory, or `builtin:<name>`. Repeatable. Relative paths resolve from the current folder. |
| `--no-extensions`, `-ne` | Skip the built-in extensions and every discovered or configured extension. Extensions given with `-e` still load. |
| `--system-prompt <text>` | Replace the default system prompt with this text, or the contents of the file at that path. Repeatable. Replaces `~/.vela/SYSTEM.md` and `.vela/SYSTEM.md` for this run. See [The system prompt](settings.md#the-system-prompt). |
| `--append-system-prompt <text>` | Append text, or the contents of the file at that path, to the system prompt. Repeatable. Replaces `~/.vela/APPEND_SYSTEM.md` and `.vela/APPEND_SYSTEM.md` for this run. See [The system prompt](settings.md#the-system-prompt). |
| `--no-context-files`, `-nc` | Don't put `AGENTS.md` / `CLAUDE.md` into the system prompt. See [Settings](settings.md#context-files). |
| `--tools`, `-t <tools>` | Tools for this run: a comma-separated list of names or `*` patterns (`read_*`), repeatable, which enables only those; or a list of only `+name` / `-name` entries (exact names), which turns default tools on or off and leaves the other tools alone. |
| `--no-tools`, `-nt` | Start with no tools; `--tools` still enables the ones it names. |
| `--exclude-tools`, `-xt <tools>` | Turn these tools off (names or `*` patterns), after `--tools`. |
| `--list-models [search]` | Print the models listed in `config.json` (`providers`) and by extension providers (provider, model, context window, thinking support), optionally fuzzy-filtered, then exit. If an extension failed to load, the models that did load are still listed, but the exit code is 1. |
| `--approve` | Trust this project's `.vela/config.json`, `.vela/extensions/`, `.vela/prompts/`, `.vela/SYSTEM.md`, `.vela/APPEND_SYSTEM.md` and project skills (`.vela/skills/`, `.agents/skills/`, `.skills/`) for this run, without saving the decision. |
| `--no-approve` | Do not trust them for this run, without saving the decision. |
| `--` | Stop option parsing; treat every following argument as a prompt (allowing prompts that start with `-`). |
| `-h`, `--help` | Print the usage, every option, the run modes, examples and environment variables to stdout, then exit with code 0. |
| `-v`, `--version` | Print the package version to stdout, then exit with code 0. |

`-c`, `-r`, `--session` and `--fork` are mutually exclusive.

Tool options apply to every session the CLI opens, including after `/new` and `/resume`. Vela checks names after extensions load. Excluding a built-in that the session's role or extension settings already disable has no effect. An unknown name stops the CLI with exit code 2 and lists the available tools. Extensions can still change the initial selection with `setActiveTools()`.

Standalone sessions start with `read`, `bash`, `edit` and `write` plus your enabled extensions and MCP tools. Use `-e builtin:memory` for memory or `-e builtin:search` for `grep`, `find` and `ls`. `--tools +grep` turns one on, and `--tools -bash` turns a default tool off. Plain names and patterns replace the `tools` setting, while `+name` / `-name` entries apply on top of it. See [Tools](tools.md) and [Settings](settings.md#tools).

An extension that fails to load is reported on stderr (or in the chat log) and skipped; Vela still starts. Extension loading, discovery and the `builtin:` names are described in [Extensions](extensions.md#where-extensions-load-from) and [Built-in extensions](built-in-extensions.md).

## Updating Vela

Run `vela update --check` to see which installation you invoked, its version, the latest stable release and any recorded service transition. It can run with the daemon stopped or unreachable. It does not start a daemon, open Desktop or install anything.

Run `vela update` or type `/update` in the terminal editor to review an update. A global npm or Bun installation asks for confirmation in an interactive terminal. The bundled CLI opens Desktop for confirmation there. If a standalone update is already waiting, run the command again to review or cancel it. You can close the terminal after the worker starts. Use `vela update --check` to follow its progress. A package can be current while a service restart is pending or failed. See [installation ownership and transition steps](upgrading.md#updating-an-existing-installation).

Only the exact argument lists `update` and `update --check` select management mode. For a literal prompt use `vela -p update`, `vela --mode json update` or pipe the text to `vela`. Longer prompts such as `vela update docs` retain their normal meaning. Model replies, chat messages and script input do not dispatch the local editor command.

The interactive terminal checks for updates in the background and caches the target for 24 hours in `<VELA_DIR>/cli-update.json`. Explicit checks bypass the cache. Set `VELA_SKIP_VERSION_CHECK=1` to disable automatic checks. They are also skipped for CI, print and JSON modes, the SDK, setup and in-memory sessions. Set `VELA_OFFLINE=1` to avoid all update network requests.

## Herdr hooks setup

`vela setup hooks` installs or updates fail-open `herdr-core` (`hc label`) telemetry hooks for externally launched Claude Code (`~/.claude/settings.json`) and Codex CLI (`~/.codex/hooks.json`) terminals, printing exact unified diffs before prompting for confirmation (`--dry-run` previews without writing, `--yes` confirms non-interactively, and `--remove` removes only Vela-managed hook entries). The same hooks can also be previewed, installed, updated, or removed from Vela Desktop's **Settings → Integrations**.

## GitHub setup

`vela setup github owner/repo --url https://public-origin` configures user-level webhook settings and creates or updates repository hooks through the active account in GitHub CLI 2.57 or newer. Several repository arguments are supported. Missing arguments are prompted only in a terminal; non-interactive missing input exits 2. Setup runs without starting a model, extensions or channels. Success and cancellation exit 0; local configuration or remote API failures exit 1. Missing/unauthed `gh` saves local settings, prints manual values (including the secret), and exits 1. See [GitHub webhook setup](channels.md#github-webhook-setup) for secret storage, permissions, retries and verification.

## Development and verification

| Entry | Data and background service |
| --- | --- |
| Vela | Released Desktop, its CLI and independently installed CLIs share `~/.vela` or the selected custom directory. Running one from a checkout leaves that choice unchanged. |
| Vela Dev | `bun run start`, checkout `dist`, Desktop development, preview and local packages use `~/.vela-dev/<checkout-id>`. The ID hashes the physical checkout path. Branch changes and symlink aliases keep it stable. Moving a checkout or creating another worktree gives it a new directory. A local app keeps the ID of the checkout that built it. |
| Vela Test | Verification scripts create a fresh temporary root and HOME per run. The app, its CLI and service share that root across a restart. The driver removes its own fixtures on exit. |

Use `bun run start daemon status` in each checkout and `vela daemon status` for the installed command. Compare the directory, service build, PID and socket. Desktop shows the directory and running build in Settings → About. To restart Dev after its work finishes, use `bun run start daemon stop` and `bun run start daemon start` in the same checkout.

Run `bun run build` to refresh checkout dist. Rebuild a local Desktop package with `bun run desktop:package`. On the next start a changed Dev build requests an idle restart. If work is active the new client reports the reason and leaves the old service running. Retry after the work finishes. Reopen older clients if they report a changed build. Matching clients reuse the same service in either launch order.

Clear conflicting `VELA_DIR`, `--agent-dir`, `VELA_DAEMON_SOCKET` and Desktop preference or profile overrides before retrying. Keep configuration, `auth.json` and database files private to their directory. A `.vela-environment` marker records the environment of a custom or isolated service directory. If it conflicts, use the original entry or a fresh directory. Dev and Test disable release updates, real Lark connections and the webhook listener. Test journeys can supply fake transports.

## Run modes

Vela picks the mode at startup:

1. `daemon` manages the single-writer local daemon (`start`, `stop`, `status`, or foreground `run`).
2. `--mode json` selects JSON mode.
3. `-p`, `--mode text`, or a stdin or stdout that is not a terminal selects print mode.
4. Otherwise Vela opens the interactive terminal UI.

```sh
vela                                         # interactive
vela -p "Summarize this repository"          # print the answer and exit
git diff | vela -p "Review this change"      # piped stdin
vela --mode json "List the TODOs" > events.jsonl
vela daemon start                            # start the resident local daemon
vela daemon status                           # inspect daemon PID & socket path
```

### daemon

Local CLI sessions connect over `<VELA_DIR>/vela-ipc.sock` to a resident single-writer daemon (`vela.db` is opened only in that process, auto-started on demand).

The CLI, Desktop and SDK reuse a compatible protocol v14 daemon across app versions, including at the previous default socket. `vela daemon start` reports the running instance. Check its version and actual socket with `vela daemon status`. A protocol mismatch or failed identity check leaves it running. Check `VELA_DIR` and any `VELA_DAEMON_SOCKET` override, then use a compatible client. See [upgrading a shared daemon](upgrading.md#upgrading-a-shared-daemon) before mixing releases or switching the service.

If the connection drops, the interactive CLI keeps the current session and editor draft open and briefly retries the existing socket. Once the daemon returns, missed replies appear in the transcript and you can submit again. If the daemon stays offline, use `/reconnect` to start it from the same window. With a draft in the editor, add `/reconnect` on a separate last line and press Enter to keep the draft. If the protocol changed, reopen the saved session with `vela --session <id>` using a compatible CLI.

If a submission loses its acknowledgement, the CLI checks whether the daemon received it. When a recovered draft included images, the notice prompts you to reopen the session with the original `@file` arguments to attach the image data again.

- `vela daemon start`: ensures the daemon is running and prints its PID and socket path.
- `vela daemon status`: shows the command source, owner, installed and running core versions, PID, and socket path. If the socket is unreachable and ownership records indicate a live service or cannot be verified, the command exits 1. Check `VELA_DIR` and use the same `VELA_DAEMON_SOCKET` as the service.
- `vela daemon transfer --confirm`: switches to the installation running this command. This starts a stopped service to verify the new owner. For a running service, Vela waits for idle, checks that the previous process exited, then verifies the replacement before recording it.
- `vela daemon stop`: stops the daemon cleanly and reaps any active background jobs.
- `vela daemon run`: runs the daemon in the foreground (used by auto-launch and systemd units).
- `vela serve` and `--mode rpc` were retired in v0.9 and exit with code 2 (`connectRuntime()` from `@glows777/vela` replaces `--mode rpc`).

The first successful launch from a global npm or Bun installation or packaged Desktop selects the installation for that directory. Source checkouts, temporary runs, translocated apps and SDK consumers do not claim it. Vela stores the binding and last socket under `~/.local/state/vela/installations`, independently of the live process lock. A later cold start verifies the original installation and reuses its socket unless you specify another endpoint.

If the installation moved or its files changed, inspect `vela daemon status`. Restore the original installation or run `vela daemon transfer --confirm` from the verified replacement with the same `VELA_DIR`. Vela publishes the replacement only after startup succeeds. For an externally managed service, use the original service manager instead. Keep the private registry and its key together when backing up this account.

### Print mode

Failed agent runs keep the original error visible and add one [next-step hint](sdk.md#failed-agent-runs) in the TUI and print-mode stderr. For example, a bad key shows `Check your API key: /login or vela setup.` Print mode still exits 1 and writes no answer for the failed run. Retries are unchanged.

Print mode sends each prompt in turn and writes only the final assistant text of this run to stdout. Diagnostics, extension notifications and console output from extensions go to stderr, so stdout stays clean for pipes. When context files were loaded, stderr also has one `[context]` line with their paths. See [Context files](settings.md#context-files). If the reader closes the pipe early (`vela -p "..." | head -2`), Vela stops and exits quietly with code 0.

If stdin is piped, its contents are prepended to the first prompt, separated by a blank line. If there is no prompt at all, Vela exits with code 2. If the turn fails or no model is available, the reason goes to stderr and the exit code is 1. Stopped by a signal, print and JSON modes abort the turn, kill the commands the model started, save the session and exit with 130 (SIGINT), 143 (SIGTERM) or 129 (SIGHUP); a second signal exits right away.

After printing, Vela stays open for background commands and the turns that handle their results. Those turns do not replace the printed answer. JSON mode continues emitting their events. If a background result turn fails, the CLI exits 1; text mode keeps the original answer it already wrote. A background command that reaches its [unattended time limit](built-in-extensions.md#background) is stopped and reports why, so it cannot keep print mode open indefinitely on its own.

Print mode has no UI: confirmation dialogs from extensions answer "no" and record a denied approval. If a turn pauses for human input (`wait_for_input`), print mode writes the assistant's question to stdout, reports on stderr that the turn is waiting for input, and exits with code 1 so you can continue the session. Extension commands work (`vela -e builtin:memory -p /memory`), but the CLI's own slash commands such as `/context` or `/model` do not; they are sent to the model as plain text.

### JSON mode

`--mode json` writes a `session` header line followed by one v0.9 `RuntimeEvent` or `StreamDeltaEvent` JSON line per event of the session. Stdout carries only protocol records; diagnostics go to stderr. See [JSON mode](json.md). For long-lived bidirectional automation, use `connectRuntime()` from `@glows777/vela`.

## Sessions

Each launch starts a new session with an id like `20261008-081430-df22` (local date, time and four random characters). CLI sessions are persisted in SQLite at `$VELA_DIR/vela.db` (`~/.vela/vela.db`), with long tool outputs spilled under the [project data directory](settings.md#data-directory).

The independent CLI and the launcher bundled with Desktop always start standalone conversations with the built-in Vela agent, even when `defaultDriver` selects another agent. New sessions belong to the working directory. Add that folder as a Workspace in Desktop to see them.

`--continue`, `--resume` and `/resume` select saved standalone Vela conversations in the current local folder, including those started in Desktop. `--session` and `--fork` can target another folder by ID and preserve its workspace. An ID belonging to a Project, channel or external agent is rejected. Use Desktop or the SDK for those conversations. `/new`, `/clone` and `/fork` also create standalone Vela sessions.

For a new saved standalone conversation, the first prompt provides an immediate title. Runs with `--no-session` skip automatic titles and their extra model request. After the first successful reply a configured native Vela model can refine the title in one background request. The request uses a bounded excerpt of the first exchange. A manual name takes precedence. Automatic naming keeps the conversation in its original position for `--continue`. Offline replay keeps the first title.

On upgrade, conversations from legacy implicit CLI projects move to their Workspace with the same IDs and history. Sessions already owned by an explicit Project stay there. Workspace conversations use standalone session memory. Existing project memory files stay in their original directory.

| Flag | Behavior |
|---|---|
| none | Start a new session. |
| `-c`, `--continue` | Continue the most recent standalone session in this working directory, or start a new one. |
| `-r`, `--resume` | Show a picker of saved sessions (interactive mode only; use `-c` or `--session` in the other modes). |
| `--session <id>` | Open the session with that id, creating it if it does not exist. |
| `--no-session` | Keep the conversation in memory only; it is not saved and cannot be resumed. Tool call history, usage logs and long tool output are not written to SQLite or the data directory; long tool output uses a temporary directory removed when the session closes. Memory is still written. |
| `--fork <id>` | Copy that saved session into a new one and start there. |

```bash
vela --session refactor "Plan the parser refactor"
vela -p --session refactor "Now list the risky parts"
vela -c
```

A resumed session restores its history, name, thinking level and model (if the model was chosen by name and is still available). `--model`, `--thinking` and `VELA_MODEL` still win over the saved values. See [Sessions](sessions.md).

### Managing sessions from the CLI

`vela sessions` connects to the resident local daemon (it never opens `vela.db` directly) and operates strictly on standalone local Vela sessions without channel bindings. Project, channel and external agent sessions are never listed, read or deleted. Pass `--json` for single-line machine-readable JSON on stdout (diagnostics go to stderr).

- `vela sessions list [--cwd <dir>] [--limit <n>] [--json]`: list saved standalone sessions, optionally filtered by working directory (`--limit` defaults to `20`, range `1`–`50`).
- `vela sessions read <sessionId> [--recent | --before <seq>] [--limit <n>] [--json]`: read active-branch messages and session metadata (`--recent` by default, `--limit` defaults to `80`, range `1`–`500`; `--recent` and `--before` are mutually exclusive). Exits `1` if the session does not exist or is ineligible. With `--json`, `session` includes optional `usage` (`{ tokens, contextWindow, percent }`) when finite usage with `tokens >= 0`, `contextWindow > 0`, and `percent >= 0` is available (omitted otherwise); on recent tail reads (when `--before` is omitted), the response also includes top-level `notices` (`Array<{ seq, level, message, createdAt }>`) containing up to the 50 most recent non-empty durable `notify` events in ascending `seq` order after the latest `session_reset` or navigation `branch_changed` boundary (omitted when empty or when `--before` is passed).
- `vela sessions delete <sessionId> [--parent <parentId>] [--json]`: delete a standalone session. Missing sessions succeed idempotently (exit `0`). Passing `--parent <parentId>` refuses to delete the parent itself or any session whose `parentSessionId` does not match `<parentId>` (exit `1`).

## Projects CLI

`vela project` is a thin control-plane client for Vela Projects. It auto-discovers its transport from the environment:

- **Remote SSH / Host Bridge (`VELA_PROJECT_API`)**: sends `POST <VELA_PROJECT_API>/v1/projects/rpc` with `Authorization: Bearer <VELA_PROJECT_TOKEN>` and a JSON request body.
- **Local Unix socket (default)**: connects to `VELA_PROJECT_SOCK` (or `<agentDir>/projects.sock`) using NDJSON framing, authenticating with `VELA_PROJECT_TOKEN` or falling back to `<agentDir>/.projects-controller.token` for local human CLI usage outside a spawned project terminal.

When running inside a Project Main Coordinator or Worker terminal, `VELA_PROJECT_SLUG`, `VELA_PROJECT_ID`, `VELA_THREAD_ID`, and `VELA_PROJECT_ROLE` are auto-injected so you do not need to pass IDs manually. Pass `--project <slug>` to target a specific project explicitly, `--json` for single-line JSON output on stdout, or `--help` on any subcommand.

| Subcommand | Description |
|---|---|
| `vela project info` | Show project metadata, repos, `instructions.md`, `active-work.md`, active threads, pending proposals, and P2P summary. |
| `vela project threads [--status <status>] [--proposals]` | List project threads (filter by `waiting_human`, `working`, `ready_for_review`, or `done`) with worktree, branch, PR, and native todo summaries. |
| `vela project propose (--file <json> \| --item <title\|json>... \| <stdin>) [--summary <text>] [--notify-main \| --no-notify-main]` | Submit a `Start new threads` batch proposal card (JSON payload also accepts `notifyMain: boolean`; `--notify-main` arms Batch Barrier wake once all started siblings finish). |
| `vela project spawn --title <title> [--prompt <text>] [--repo <id>] [--engine <engine>] [--model <model>] [--effort <effort>] [--machine <name>] [--base-ref <ref>] [--notify-main]` | Spawn a worker thread in an isolated git worktree (`claude`, `codex`, `agy`, `pi`, or `vela`; `--notify-main` wakes Main once on first `ready_for_review`). |
| `vela project read <threadId> [--limit <n>] [--screen] [--fresh] [--probe-approval]` | Inspect a thread's status, recent messages, native todo summary, and pending Ask approval. |
| `vela project steer <threadId> <message> [--no-wake] [--force] [--notify-main \| --no-notify-main]` | Send a steering message to a running (or sleeping) worker thread (`--notify-main` arms a one-shot wake; `--no-notify-main` disarms and releases any waiting Batch Barrier). |
| `vela project resolve <threadId> [--summary <text>]` | Mark a worker thread `done`; optional `--summary` persists a resolution note to project memory. |
| `vela project report [<summary> \| --stdin] [--json]` | Thread-only high-bar escalation to wake Main with a trimmed summary (max 2,000 chars, rate-limited per turn / 30s cooldown, rejected with `403` for `main` role tokens). |
| `vela project memory <list \| read <file> \| search <query> \| save \| add <note> \| delete <file> \| lint>` | Read, search, write, delete, and lint project (or account) memory. |
| `vela project library <list \| read <path> \| register-artifact <path>>` | Browse the library tree (`--type`, `--sort`), lazily fetch chunked file slices (`--offset`, `--max-bytes`), and register thread artifacts (`--title`, inline upload over local or remote RPC). |
| `vela project message <notify \| ask \| reply \| pending \| grants>` | Cross-project P2P messaging (`notify <targetSlug> <msg>`, `ask <targetSlug> <msg> [--timeout <ms>]`, `reply (<correlationId> \| --correlation-id <id>) <msg>`, `pending`, `grants`). |
| `vela project handoff [--engine <engine>] [--model <model>] [--effort <effort>] [--reason <text>]` | Hand off the Main Coordinator to a clean session (optionally switching engines). |

Exit codes: `0` success, `1` transport/runtime/RPC error (missing socket, timeout, 400, 500, 503), `2` usage/argument error, `3` authentication failure (`401`), `4` authorization/ACL rejection (`403`), and `5` optimistic lock or state conflict (`409`).

## Interactive mode

Interactive TUI connects to the local daemon (without channel adapters, which stay separate from the interactive chat log).

AI SDK warnings (for example a provider compatibility notice) appear in the chat log as notices instead of on the terminal, once per session even when the provider repeats them. Print and JSON modes keep them on stderr.

In fullscreen mode, the transcript sits above the dock. It starts with a text banner showing **Vela**, the CLI version and the session id, with keyboard shortcuts on the next line. The transcript also contains the chat log, queued messages, a status line while the agent runs and extension widgets. The dock holds the editor and the footer.

When context files were loaded, the chat log starts with a `[context]` line naming them. `/status` lists the same paths. `/extensions` lists the loaded extensions and the tools, commands and channels each registered. The footer shows the folder and session name, tokens in and out, cost when known, context usage, the model and the thinking level, then the plan paying for the session when a subscription sign-in funds it (for example `ChatGPT plan`), followed by any extension status texts. The editor border color follows the thinking level.

The banner is the transcript's first block, so it scrolls up out of view as the conversation grows and comes back when you scroll up; that is the layout Claude Code's fullscreen renderer uses. The editor and footer stay in place while the transcript scrolls. The transcript follows streamed output while you are at the bottom. If you scroll up, output continues but the viewport stays at your reading position, and Vela shows `↓ New output · scroll to bottom`. Scroll back to the bottom or press Ctrl+End to jump to the latest output and resume following it.

Text you send while the agent is running is a steering message: it is inserted after the current tool call. Slash commands run immediately even while the agent is running.

`!command` runs a shell command yourself, like pi: the output streams into a green block, and the command and its output go to the model as part of your next message. `!!command` runs it without sending it to the model (the block is dim). Both are saved in the session and work while the agent runs (the result is recorded when the run ends, so it never lands between a tool call and its result). Esc cancels the command. These commands don't go through tool selection checks or hooks: they are yours. The editor border turns green while the input starts with `!`. `connectRuntime()` clients have the same via `runtime.sessions.execBash()`.

When a project has untrusted configuration, Vela asks once at startup whether to trust it. See [Project trust](settings.md#project-trust).

When a session pauses for a question with choices, the CLI shows a keyboard picker in the editor area. Use Up and Down to highlight a choice and read its description, then press Enter to submit. The first choice is highlighted initially. Recommended choices carry a `(Recommended)` label. You can also type a listed number and press Enter, or type a reply directly. Choose `Type another answer…` to send a literal answer such as `2` or `/help`. Esc stops the waiting run.

Reopening the session restores a pending picker. Answering in Desktop or another client closes it. A numbered draft or a choice highlighted with the arrow keys stays tied to its original question. Numbers started before the picker appears, after it closes, or during an open-ended question are ordinary text.

### Terminal session status

Terminals that support OSC 7501, including Herdr, can show the state of the session displayed in each `vela` pane. Vela reports `idle` for a fresh session or a cancelled turn, `working` during a run, `blocked` while waiting for a reply or approval, `done` after success, and `error` after failure. Reports contain only the state and the app identifier `vela`. The interactive CLI sends reports after the terminal confirms support. On exit it clears the root record, which also clears other OSC 7501 records in the same pane. [Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status)

### Keybindings

Vela's own keys:

| Key | Action |
|---|---|
| Enter | Send. While running: steer (insert after the current tool call). |
| Ctrl+V (Windows: Alt+V) | Paste clipboard files as their original paths, an image as a temporary file path for the model to read with `read`, or clipboard text. |
| Alt+Up | Move queued messages back into the editor. |
| Esc | Cancel a running `!` command; otherwise interrupt the running task (queued messages go back into the editor), cancel a session waiting on human input/approval, or clear a `!` input. Closes the autocomplete menu first if it is open. |
| Esc twice | When idle with an empty editor, press Esc twice in a row less than 500 ms apart to open `/tree` at the current node. Press Esc to close it without changing branches. |
| Ctrl+B | Move the running shell command to the background, whether the model started it or you did with `!`. The row settles with the job's id and the run keeps going. With nothing running it says `No foreground command to background`. In tmux, press it twice: the tmux prefix consumes the first press. This key replaces the editor's Ctrl+B cursor-left (see the editor table); use Left. |
| Shift+Tab | Cycle the thinking level. |
| Ctrl+L | Open the model picker. |
| Ctrl+P, Shift+Ctrl+P | Switch to the next or previous model in `enabledModels` (all available models when unset). |
| Ctrl+O | Expand or collapse the process of every turn. Clicking a turn's line does the same for that turn only. |
| Ctrl+T | Show or hide thinking inside open turns and remember the preference for future CLI launches. |
| Ctrl+C | Clear the editor; press twice within half a second to exit. |
| Ctrl+D | Exit when the editor is empty; otherwise delete the character after the cursor. |

`/hotkeys` shows the same list. On macOS, Alt is the Option key (⌥), so Vela's hints read Option+Up there. The editor itself comes from `@earendil-works/pi-tui` and uses its default keys. In fullscreen mode, PageUp and PageDown scroll the transcript, and Ctrl+End jumps to the latest output:

| Key | Action |
|---|---|
| Shift+Enter, Ctrl+J | New line |
| Tab | Complete a command or path |
| Up, Down | Move the cursor; at the first or last line, browse prompt history |
| Left, Right / Ctrl+F | Move by character |
| Alt+Left / Ctrl+Left / Alt+B, Alt+Right / Ctrl+Right / Alt+F | Move by word |
| Home / Ctrl+A, End / Ctrl+E | Line start, line end |
| Ctrl+], Ctrl+Alt+] | Jump forward or backward to a character |
| PageUp, PageDown | Scroll the transcript by page |
| Ctrl+End | Jump to the latest output and resume following it |
| Backspace, Delete | Delete character backward, forward |
| Ctrl+W / Alt+Backspace, Alt+D / Alt+Delete | Delete word backward, forward |
| Ctrl+U, Ctrl+K | Delete to line start, to line end |
| Ctrl+Y, Alt+Y | Paste the last deleted text, cycle older deletions |
| Ctrl+- | Undo |

In pickers and dialogs, use Up and Down to move, Enter to select, and Esc to cancel. In the `/model` and `/thinking` pickers, Enter applies the choice to the current session and Ctrl+S also saves it as the user default. Ctrl+L opens the model picker too. Keybindings cannot be changed. [Selecting a model](models.md#selecting-a-model) · [Thinking levels](models.md#thinking-levels)

### Tool output

A turn's process folds into one line above its answer, like Claude Code: `Thought for 12s, searched for 3 patterns, read 2 files, ran 4 shell commands`. During a turn, the fold shows tool-call totals such as `2 shell commands`. The reasoning clock reads `Thinking for …` during reasoning and `Thought for …` when reasoning pauses. Click the summary to expand or collapse just that turn. Ctrl+O toggles all turns and sets how new turns start. Text before a tool call joins the fold. The final answer stays on screen.

If a turn ends with only thinking or tool output, its details open automatically, including when you resume the session. After an interruption, press Ctrl+O once to collapse the open details and again to expand all turns. The summary and `Interrupted` stay visible. If the request fails, the fold keeps its current setting and the error and recovery hint remain visible below it.

Inside an open turn each tool call is a block showing the tool and its key argument and its full output, like pi. `bash` shows how long it took; `edit` shows the diff of its change. Ctrl+T hides or shows thinking inside open turns and saves `hideThinkingBlock` in the active profile's `cli-preferences.json`. The preference applies to live and replayed turns without reloading the daemon. Open the turn to see a failed tool call and its error output in the order it ran. Notices, permission prompts and your own `!` commands appear outside the fold. `!` commands show the last 20 lines and expand with Ctrl+O. A resumed session draws the same folds with diffs.

If the terminal goes away (the window is closed or the SSH connection drops), Vela exits: on SIGHUP it saves and closes the sessions first, and when reading or writing the terminal fails it exits at once with code 129.

### Completion

Typing `/` at the start of the editor lists commands: the TUI's own, the CLI's, prompt templates, skills (as `skill:<name>`), and commands registered by extensions, filtered as you type. Tab completes file and directory paths relative to the working folder.

`@` starts fuzzy file completion over the working directory, as in pi. It uses `fd`, found or downloaded the same way as for the `find` tool (see [Tools](tools.md)); until `fd` is ready, or if it can't be found (for example with `VELA_OFFLINE=1` and no `fd` installed), `@` shows no suggestions and a notice says so. Within the TUI editor, `@path` is sent as written and the model reads the file with its tools.

### Image and text attachments

On the command line, pass each attachment as its own `@file` argument: `vela @shot.png "What is this?"` or `vela -p @notes.txt "Summarize this"`. Home paths such as `@~/shot.png` and macOS screenshot narrow-space filenames are resolved before reading. PNG, JPEG, GIF, WebP and BMP are identified by their bytes, even with a different filename extension. Images use the core's existing input normalization. Each image includes an empty `<file name="/absolute/path"></file>` reference in attachment order, so the model can identify its source. Text wrappers also use escaped absolute filenames; a leading UTF-8 BOM is stripped and empty text files are skipped. Attachments and inlined text go to the first prompt only; other prompt arguments still run in order. An attachment alone also works. Piped stdin is included in the first prompt. Attachments used with a slash command are ignored with a notice.

Non-image attachments are rejected before a model request if they start with `%PDF-`, contain NUL bytes or are not valid UTF-8. Convert documents with an external tool (for example `pdftotext`) before attaching their text. Supported images and valid UTF-8 text, including Chinese and emoji, are preserved.

In the TUI, Ctrl+V (Alt+V on Windows) pastes what the local system clipboard holds. Copied files, such as a Finder file copy, are inserted as their original paths: one per line, or shell-quoted and space-separated in a `!` bash command. A path containing a control character is refused with a notice instead of being inserted. With no files, a copied image is written to a private temporary file and its path is inserted; submit a prompt asking the model to read it with `read`. With neither, the shortcut inserts clipboard text at the cursor. A pasted path is plain text for the model to `read`, never an image attachment. Clipboard reading only inserts content: Enter keeps its normal behavior and does not wait for the read. Clipboard reads use pi-tui's native clipboard on macOS, Windows and X11, or `wl-paste` from `wl-clipboard` on Wayland; file paths come from pi-tui's native clipboard where it reports them, so Wayland keeps the image and text branches. Ordinary terminal text paste works as before. Temporary clipboard files are removed when Vela exits normally.

On terminals with Kitty graphics support, including Herdr, pasted screenshots appear above the editor in draft order. The strip counts extra images that do not fit. Editing out a path, clearing or sending the draft, or switching sessions removes its preview. You can press Enter while previews load. Typing or pasting an existing path, a Markdown image or a URL never loads a preview.

Live and resumed conversations show image attachments with the user message, including image-only messages. A turn summary such as `▸ read 1 file · 1 image` counts images returned by tools. Click the summary or press Ctrl+O to see each image beside its caption in the original output order. Collapse the turn to hide them. The transcript fits images within 60 columns and the available space.

On text terminals, in tmux and in iTerm2's alternate screen, the draft keeps the ordinary paths and the transcript shows placeholders such as `[image png 340KB]`. The same fallback applies if an image cannot be decoded.

## Slash commands

In interactive mode, a line that starts with `/` is a command; any other text, including single words such as `exit` or `status`, is sent to the model.

### Interactive UI

| Command | Description |
|---|---|
| `/new` | Start a new session. |
| `/resume` | Pick a saved session and switch to it. |
| `/update` | Review an update for the installation running this terminal, including while disconnected. |
| `/reconnect` | Reconnect this window to the daemon, starting it if needed. |
| `/name [name]` | Show or set the session name. |
| `/model [provider/id]` | Open the searchable model picker. Enter switches the current session and Ctrl+S also saves the user default. With an argument, switch the current session directly. |
| `/login [provider]` | Sign in to a provider (Sign in with ChatGPT, OpenRouter, or an API key) and store the credential in `~/.vela/auth.json`. See [Models](models.md#credentials-and-login). |
| `/logout [provider] [--forget]` | Remove a provider's stored credential (`--forget` also forgets saved OAuth client registration so the next sign-in re-registers). |
| `/thinking [level]` | Open a picker of the model's supported levels. Enter switches the current session and Ctrl+S also saves the user default. With an argument, set the session level, clamped to a supported level. |
| `/compact [focus]` | Summarize the conversation now, optionally telling the summary what to focus on. |
| `/approve [yes\|no\|cancel]` | Review and resolve pending tool approvals on the current session. |
| `/tree` | Move to another point in the session tree, optionally summarizing the branch you leave, or label an entry. See [Sessions](sessions.md#session-tree). |
| `/fork` | Pick a user message and fork the Vela conversation just before it. |
| `/clone` | Copy the current branch into a new session and switch to it. |
| `/export [path]` | Write the current branch as HTML, or as JSONL when the path ends in `.jsonl`. |
| `/copy` | Copy the last answer to the clipboard (`pbcopy`, PowerShell `Set-Clipboard` on Windows, `wl-copy`, `xclip` or `xsel`; over SSH or without a display, the terminal's OSC 52). Windows text is read from a UTF-8 temporary file to preserve Chinese and other Unicode. If none works, the error says what to install. |
| `/hotkeys` | Show the keyboard shortcuts. |
| `/quit`, `/exit` | Exit. |

`/new`, `/resume`, `/compact`, `/tree`, `/fork` and `/clone` refuse to run while a task is running.

### CLI commands

| Command | Description |
|---|---|
| `/status` | Session overview: CLI version, id, where the session is saved (`vela.db` path; `not written yet` until the first save; in-memory with `--no-session`), working directory, loaded context files, model, thinking level, message count, context estimate and token usage. The dollar amount uses the same rounding as the footer. A channel session also shows its channel; a fork shows the session it was copied from. |
| `/context` | Context window usage by category (system prompt, tools, memory, skills index, messages) and the autocompact buffer (the window above the summary threshold). After compaction, Messages counts the active summary, retained messages and subsequent turns. |
| `/usage` | Token usage, cache hits and cost for this session. |
| `/skill`, `/skills` | List skills. |
| `/extensions` | Loaded extensions and the tools, commands and channels each registered. |
| `/channel`, `/channel list` | Registered channels. See [Channels](channels.md). |
| `/hooks` | Extension names with registered `tool_call` (pre) and `tool_result` (post) handlers, in dispatch order. |
| `/cache on`, `/cache off` | Turn the prompt cache simulation of the demo model on or off (`VELA_MODEL=mock` only). |

Two more kinds of `/` input are expanded by the session itself, so they also work in print and JSON modes: `/skill:<name> [instruction]` sends a skill, and `/<template> [args]` sends a prompt template. See [Skills](settings.md#skills) and [Prompt templates](settings.md#prompt-templates).

### Built-in extension commands

| Command | Extension | Description |
|---|---|---|
| `/memory` | `memory` | List memories, flagging those with warnings. |
| `/memory search <keywords>` | `memory` | Search memories. |
| `/memory lint` | `memory` | Check the memory store for problems. |
| `/dream` | `memory` | Consolidate memory against recent conversations in an isolated call and show the report. |
| `/tasks`, `/bashes` | `background` | List this session's background tasks: id, state, elapsed time, command head and output tail. |
| `/tasks stop <id>` | `background` | End a running background task through `background_stop` and print its final tail. An id that already delivered prints the same unknown-command message as `background_stop`. |

Other extensions add their own commands; `/extensions` lists them. See [Built-in extensions](built-in-extensions.md) and [Extensions](extensions.md).

## Debug output

Set `VELA_DEBUG=1` to see debug logs. In interactive mode they are appended to `~/.vela/debug.log` so they do not garble the screen, and Vela shows which system prompt sections are on when a session opens. In the other modes debug lines go to stderr.

## Environment variables

| Variable | Description |
|---|---|
| `VELA_DIR` | User directory. Default `~/.vela`; `~` is expanded. |
| `VELA_MODEL` | `mock` uses the offline demo model; `faux:<file.json>` replays a recorded scenario. Overrides `model` and a resumed session's model; `--model` still wins. See [Testing](testing.md). |
| `VELA_RECORD` | Record this run's model responses and user input as a faux scenario file, for replay with `VELA_MODEL=faux:<file>`. |
| `VELA_DEBUG` | `1` enables debug logging (see above). |
| `VELA_SKIP_VERSION_CHECK` | Set to `1` to skip automatic update discovery. |
| `VELA_OFFLINE` | `1`, `true` or `yes`: skip update checks and never download `rg` / `fd` for the search tools. See [Tools](tools.md). |
| `VELA_PROJECT_API` | Remote Host Bridge base URL for `vela project` (`POST <url>/v1/projects/rpc`). |
| `VELA_PROJECT_SOCK` | Local Unix socket path for `vela project` (default `<agentDir>/projects.sock`). |
| `VELA_PROJECT_TOKEN` | Scoped Bearer token for `vela project` (local socket falls back to `<agentDir>/.projects-controller.token`). |
| `VELA_PROJECT_SLUG` | Default project slug auto-injected by `vela project`. |
| `VELA_PROJECT_ID` | Project identifier bound to the current project terminal session. |
| `VELA_THREAD_ID` | Default source thread ID auto-injected by `vela project`. |
| `VELA_PROJECT_ROLE` | Session role (`main` or `thread`) used for scope hints. |
| `VELA_PROJECT_TIMEOUT_MS` | Optional RPC timeout override in milliseconds for `vela project`. |
| `OPENAI_API_KEY` | API key of the built-in `openai` provider. |
| `OPENAI_API_BASE_URL` | Base URL of the built-in `openai` provider, for proxies and OpenAI-compatible services. |
| `ANTHROPIC_API_KEY` | API key of the built-in `anthropic` provider. |
| `OPENROUTER_API_KEY` | API key of the built-in `openrouter` provider. |
| `DEEPSEEK_API_KEY` | API key of the built-in `deepseek` provider. |
| `TAVILY_API_KEY`, `SERPER_API_KEY` | Independent search keys for the `web` extension (`web.tavilyKey`, `web.serperKey`). Tavily wins if both are set; supported models may use provider-hosted search without either key. |
| `LARK_APP_ID`, `LARK_APP_SECRET` | Credentials for the `lark` channel (`lark.appId`, `lark.appSecret`); without them it does not connect. |
| `LARK_OWNERS` | Comma-separated Lark open_ids whose direct chats are always enabled (`lark.owners`). |

The extension variables are defaults for the built-in keys shown in parentheses: a value set in `config.json` overrides them, and an empty string counts as unset. `providers`, built-in section objects, and `extensionConfig` can read any other variable with `$NAME` or `${NAME}`. Vela does not implicitly read the SDK's `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL`; configure a provider `baseUrl` instead.

The installed `vela` command does not load `.env` files. Bun does, from the current folder, when you run the source with `bun packages/vela/src/cli/main.ts`.
