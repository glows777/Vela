/**
 * Help text for `vela project` and each of its 12 subcommands.
 */

import type { ProjectSubcommand } from './types.ts'

export const PROJECT_HELP = `vela project - control-plane CLI for Vela Projects

Usage:
  vela project info [options]
  vela project threads [--status <status>] [--proposals] [options]
  vela project propose (--file <json> | --item <title|json>... | <stdin>) [--summary <text>] [--notify-main] [options]
  vela project spawn --title <title> [--prompt <text>] [--repo <id>] [--engine <engine>] [--model <model>] [--effort <effort>] [--machine <name>] [--base-ref <ref>] [--notify-main] [options]
  vela project read <threadId> [--limit <n>] [--screen] [--fresh] [--probe-approval] [options]
  vela project steer <threadId> <message> [--no-wake] [--force] [--notify-main | --no-notify-main] [options]
  vela project resolve <threadId> [--summary <text>] [options]
  vela project report [<summary> | --stdin] [options]
  vela project memory <list | read | search | save | add | delete | lint> [options]
  vela project library <list | read | register-artifact> [options]
  vela project message <notify | ask | reply | pending | grants> [options]
  vela project handoff [--engine <engine>] [--model <model>] [--effort <effort>] [--reason <text>] [options]

Common options:
  --project <slug>      Target project slug (defaults to VELA_PROJECT_SLUG or scoped token)
  --agent-dir <dir>     Override VELA_DIR for local projects.sock discovery
  --json                Write single-line machine-readable JSON to stdout
  -h, --help            Show help for vela project or a subcommand

Transport & environment:
  VELA_PROJECT_API      Remote Host Bridge base URL (sends POST <url>/v1/projects/rpc)
  VELA_PROJECT_SOCK     Local Unix socket path (default: <agentDir>/projects.sock)
  VELA_PROJECT_TOKEN    Scoped Bearer token (local fallback: <agentDir>/.projects-controller.token)
  VELA_PROJECT_SLUG     Default project slug auto-injected into RPC calls
  VELA_PROJECT_ID       Project identifier bound to the current project session
  VELA_THREAD_ID        Default source thread ID for proposals, memory, artifacts, and P2P
  VELA_PROJECT_ROLE     Session role (main or thread)
  VELA_PROJECT_TIMEOUT_MS  Optional RPC timeout override in milliseconds

Exit codes:
  0  Success
  1  Runtime, transport, or RPC error (missing socket, timeout, 400, 500, 503)
  2  Usage or argument error
  3  Authentication failure (401 Unauthorized)
  4  Authorization / ACL rejection (403 Forbidden)
  5  Optimistic lock or state conflict (409 Conflict)
`

const SUBCOMMAND_HELP: Record<ProjectSubcommand, string> = {
  info: `vela project info - show project metadata, repos, instructions, active work, threads, memory index, library overview, and P2P summary

Usage:
  vela project info [--project <slug>] [--agent-dir <dir>] [--json]
`,
  threads: `vela project threads - list project worker threads

Usage:
  vela project threads [--status <waiting_human|working|ready_for_review|done>] [--proposals] [--project <slug>] [--json]

Options:
  --status <status>     Filter threads by status
  --proposals           Include thread proposals alongside threads
  --project <slug>      Override VELA_PROJECT_SLUG
  --json                Write JSON to stdout
`,
  propose: `vela project propose - submit a batch "Start new threads" proposal card

Usage:
  vela project propose --file <path> [--summary <text>] [--notify-main] [--project <slug>] [--json]
  vela project propose --item <title|json> [--item ...] [--summary <text>] [--notify-main] [--project <slug>] [--json]
  cat proposals.json | vela project propose [--summary <text>] [--notify-main] [--project <slug>] [--json]

Options:
  --file <path>         JSON file (or "-" for stdin) containing an array of items or { summary, notifyMain, proposals }
  --item <title|json>   Repeatable proposal item (plain title string or JSON object)
  --summary <text>      Optional summary shown on the proposal card
  --notify-main         Wake Main once via Batch Barrier when all started threads in this proposal finish
  --no-notify-main      Override notifyMain: true from proposal JSON (keep default silent piggyback)
  --project <slug>      Override VELA_PROJECT_SLUG
  --json                Write JSON to stdout
`,
  spawn: `vela project spawn - spawn a worker thread in an isolated git worktree

Usage:
  vela project spawn --title <title> [options]

Options:
  --title <title>       Worker thread title (required)
  --prompt <text>       Initial prompt sent to the worker thread
  --prompt-file <path>  Read initial prompt from file ("-" for stdin)
  --repo <repoId>       Configured project repository ID
  --repo-path <path>    Repository path (controller-only)
  --engine <engine>     Engine override: claude | codex | agy | pi | vela
  --model <model>       Model override
  --effort <effort>     Reasoning effort override
  --machine <name>      Target Herdr machine name for remote SSH repos
  --branch <name>       Explicit git branch name
  --base-ref <ref>      Git base ref to branch from
  --notify-main         Wake Main once when this thread first enters ready_for_review (default: silent piggyback)
  --no-setup-script     Skip .vela/worktree-setup.sh
  --run-setup-script    Run .vela/worktree-setup.sh
  --project <slug>      Override VELA_PROJECT_SLUG
  --json                Write JSON to stdout
`,
  read: `vela project read - inspect a thread's status, recent messages, native todo, and pending Ask approval

Usage:
  vela project read <threadId> [--limit <1..200>] [--screen] [--fresh] [--probe-approval] [--project <slug>] [--json]

Options:
  --limit <n>           Maximum recent transcript messages to return (1-200)
  --screen              Always include raw terminal screen text
  --fresh               Bypass cached transcript / todo state
  --probe-approval      Probe unreported approval prompts even if terminal is not marked blocked
  --project <slug>      Override VELA_PROJECT_SLUG
  --json                Write JSON to stdout
`,
  steer: `vela project steer - send a steering message to a running (or sleeping) worker thread

Usage:
  vela project steer <threadId> <message...> [--no-wake] [--force] [--notify-main | --no-notify-main] [--project <slug>] [--json]
  echo "message" | vela project steer <threadId> [--notify-main | --no-notify-main] [--project <slug>] [--json]

Options:
  --message <text>      Explicit message text (alternative to positional arguments or stdin)
  --no-wake             Do not auto-wake a sleeping thread
  --force               Force send even if blocked (controller-only)
  --notify-main         Arm one-shot Main wake when this thread next enters ready_for_review
  --no-notify-main      Disarm pending Main wake for this thread (and release any blocked Batch Barrier)
  --project <slug>      Override VELA_PROJECT_SLUG
  --json                Write JSON to stdout
`,
  resolve: `vela project resolve - mark a worker thread done/resolved

Usage:
  vela project resolve <threadId> [--summary <text>] [--project <slug>] [--json]

Options:
  --summary <text>      Optional resolution summary saved to project memory
  --project <slug>      Override VELA_PROJECT_SLUG
  --json                Write JSON to stdout
`,
  report: `vela project report - escalate a high-bar summary from a worker thread to Main

Usage:
  vela project report <summary...> [--json]
  echo "summary" | vela project report [--stdin] [--json]

Options:
  --stdin               Read report summary from stdin (max 2,000 characters)
  --thread <threadId>   Target thread ID (must match VELA_THREAD_ID / scoped token claims; required for local controller)
  --project <slug>      Override VELA_PROJECT_SLUG (must match scoped token claims)
  --json                Write JSON to stdout

Notes:
  Thread-only escalation channel (rejected with 403 for role=main tokens).
  Rate-limited to once per turn (or 30s fallback cooldown) and suppresses duplicate completion wakes.
`,
  memory: `vela project memory - read, search, write, and lint project or account memory

Usage:
  vela project memory list [--layer <project|account>] [--include-account | --no-account] [--json]
  vela project memory read <file> [--layer <project|account>] [--touch] [--json]
  vela project memory search <query...> [--top-k <1..50>] [--layer <project|account>] [--include-account | --no-account] [--json]
  vela project memory save --name <name> [--type <user|feedback|project|reference>] (--content <text> | --file <path> | <stdin>) [--description <desc>] [--filename <file.md>] [--source-thread <id>] [--source <ref>]... [--layer <project|account>] [--json]
  vela project memory add <note...> [--name <name>] [--description <desc>] [--type <type>] [--source-thread <id>] [--layer <project|account>] [--json]
  vela project memory delete <file> [--layer <project|account>] [--json]
  vela project memory lint [--layer <project|account>] [--include-account | --no-account] [--json]
`,
  library: `vela project library - browse, chunk-read, and register artifacts in the project library

Usage:
  vela project library list [--type <all|folders|markdown|json|code|image|other>] [--sort <name|modifiedAt|size>] [--dir <asc|desc>] [--max-depth <1..32>] [--no-linked-contents] [--json]
  vela project library read <path> [--offset <bytes>] [--max-bytes <4..4194304>] [--linked-folder <id>] [--json]
  vela project library register-artifact <path> --title <title> [--description <desc>] [--thread-title <title>] [--content <text> | --file <localPath|-> | --source-path <hostPath>] [--as <relPath>] [--base64] [--thread <threadId>] [--no-overwrite] [--json]
`,
  message: `vela project message - cross-project P2P messaging and grants

Usage:
  vela project message notify <targetSlug> <message...> [--correlation-id <id>] [--hop <1..32>] [--json]
  vela project message ask <targetSlug> <message...> [--timeout <50..600000>] [--correlation-id <id>] [--hop <1..32>] [--json]
  vela project message reply (<correlationId> | --correlation-id <id>) <message...> [--json]
  vela project message pending [--project <slug>] [--json]
  vela project message grants [--project <slug>] [--json]
`,
  handoff: `vela project handoff - hand off the Main Coordinator to a fresh session

Usage:
  vela project handoff [--engine <claude|codex|agy|pi|vela>] [--model <model>] [--effort <effort>] [--reason <text>] [--title <title>] [--delivery-mode <initial_prompt|send>] [--project <slug>] [--json]
`,
}

export function getProjectSubcommandHelp(
  subcommand: ProjectSubcommand,
): string {
  return SUBCOMMAND_HELP[subcommand]
}
