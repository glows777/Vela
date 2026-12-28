---
name: vela-project
description: Coordinate Vela Projects v2 workspaces using the vela project CLI (threads, proposals, worktrees, shared memory, library files, artifacts, and cross-project messaging). Use whenever VELA_PROJECT_ROLE is set or when working with project threads, memory, library files, or cross-project messages.
---

# Vela Project CLI Workflow

Manage Vela Projects v2 workspaces strictly through the `vela project` CLI. Do **not** edit global MCP configurations (`~/.claude.json`, `~/.codex/config.toml`, etc.)—all local and remote project operations use the CLI over the project socket or scoped RPC endpoint.

## Environment & Security Rules

- Project identity and transport variables (`VELA_PROJECT_ID`, `VELA_PROJECT_SLUG`, `VELA_THREAD_ID`, `VELA_PROJECT_ROLE`, `VELA_PROJECT_SOCK`, and remotely `VELA_PROJECT_API` + `VELA_PROJECT_TOKEN`) are injected automatically into every project session.
- Omit `--project <slug>` inside a project session so commands use the injected identity; append `--json` to any command when structured output helps.
- **Never** print, echo, log, or embed `VELA_PROJECT_TOKEN` (or other credentials) in replies, memory notes, or library files.

## Session Startup (First Step on New or Handed-Off Sessions)

- Run `vela project info` first before acting on a new or handed-off session to load the project goal, `instructions.md`, connected repositories, `active-work.md`, active threads, and pending approvals.
- Load shared context on demand rather than assuming files were pre-pasted into your prompt: use `vela project memory list` / `read MEMORY.md` / `search <query>` for project (and account, when enabled) memory, and `vela project library list` / `read <path>` for library files, linked folders, and `Artifacts/`.
- These CLI commands work identically across all five engines (`claude`, `codex`, `agy`, `pi`, `vela`) and over remote SSH. Local `main` sessions also start with `cwd` at `~/.vela/projects/<slug>/` (with local repos and linked folders mounted via `--add-dir` when supported).

## Role: `main` (`VELA_PROJECT_ROLE=main` — Project Coordinator)

Your working directory is `~/.vela/projects/<slug>/` with connected repositories mounted read-only via `--add-dir`. Coordinate work from Main; delegate repository edits to worker threads rather than modifying code directly.

- **Inspect state**:
  - `vela project info` — metadata, repos, `instructions.md`, `active-work.md`, active threads, and pending cross-project approvals
  - `vela project threads [--status <status>]` — list threads with worktree, branch, PR, and native todo progress
  - `vela project read <threadId>` — inspect a thread's status, recent output, native todo, and pending approvals
- **Delegate work**:
  - **Preferred for multi-step, exploratory, or parallel tasks**: `vela project propose [--item <spec> ... | --file <json>]` (or stdin JSON) to open a `Start new threads` batch approval card
  - **Direct single unambiguous step**: `vela project spawn --title <title> --prompt <prompt> [--repo <id>] [--engine <e>] [--model <m>] [--effort <lvl>] [--machine <m>] [--base-ref <ref>]`
  - `vela project steer <threadId> <message>` — guide a running worker thread
  - `vela project resolve <threadId> [--summary <text>]` — mark a worker thread done
- **Memory, library & instructions**:
  - `vela project memory {list | read <file> | search <query> | save | add <note> | delete <file> | lint}` — maintain shared project memory (`MEMORY.md` + topic files); keep durable decisions and `instructions.md` aligned as project rules evolve
  - `vela project library {list [--type <t>] [--sort <s>] | read <path> [--offset <n> --max-bytes <n>] | register-artifact <path> --title <title>}` — browse, lazily read (including over remote SSH), and publish deliverables
- **Cross-project messaging & handoff**:
  - `vela project message {notify <targetSlug> <msg> | ask <targetSlug> <msg> [--timeout <ms>] | reply <correlationId> <msg> | pending | grants}` — prefer async `notify`; first contact prompts the user with `Allow once` / `Always allow` / `Deny`
  - `vela project handoff [--engine <e>] [--model <m>] [--effort <lvl>] [--reason <text>]` — rotate to a clean Main Coordinator while preserving `active-work.md` and thread state
- **Thread citations in replies**: Reference threads using `[[thread:<id>]]` so Vela Desktop and iOS render clickable status pills.

## Role: `thread` (`VELA_PROJECT_ROLE=thread` — Worker)

Your working directory is an isolated Git Worktree with `~/.vela/projects/<slug>/` mounted via `--add-dir`. Work strictly inside your assigned worktree and never cross project boundaries directly.

- **Allowed CLI commands** (enforced fail-closed by your scoped token):
  - `vela project info` — read project goal, connected repositories, and workspace context
  - `vela project memory {list | read <file> | search <query> | add <note> | save | lint}` — read shared context and record durable findings
  - `vela project library {list [--type <t>] [--sort <s>] | read <path> [--offset <n> --max-bytes <n>] | register-artifact <path> --title <title>}` — lazily read reference files and register deliverables in `library/Artifacts/`
- **Boundaries**: Do not call Main-only commands (`propose`, `spawn`, `steer`, `resolve`, `message`, `handoff`) or access other projects. Summarize results, blockers, or cross-project requests clearly in your reply so the Main Coordinator can act on them.
