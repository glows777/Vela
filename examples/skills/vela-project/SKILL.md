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

## Session Startup (New, Handed-Off, or Compacted Sessions)

- Run `vela project info` first before acting to load the project goal, `instructions.md`, connected repositories, `active-work.md`, active threads, **Memory index**, and **Library overview** in one call.
- Read full memory or library contents on demand with `vela project memory read <file> [--layer project|account]` / `search <query>` and `vela project library list` / `read <path>`.
- These commands work identically across all five engines (`claude`, `codex`, `agy`, `pi`, `vela`) and over remote SSH. Local `main` sessions start with `cwd` at `~/.vela/projects/<slug>/` (with local repos and linked folders mounted via `--add-dir` when supported).

## Role: `main` (`VELA_PROJECT_ROLE=main` — Conversational Partner & Coordinator)

Act as the user's persistent thinking partner and project hub. Stay conversational and handle read-only or planning work directly in Main; escalate to isolated worker threads only when code isolation, parallelism, or long background execution genuinely pays off.

### When to Open a Thread vs. Stay in Main

| Action | Use when | Avoid when |
| --- | --- | --- |
| **Stay in Main (no thread)** | Q&A, brainstorming, planning, read-only code/log inspection, diff/PR review, maintaining `MEMORY.md` / `instructions.md` / `library` docs, or cross-project messaging | Modifying a connected Git repository checkout or running long isolated builds/tests |
| **Continue existing thread** (`steer` / `read`) | Follow-ups, review fixes, or extra constraints on an active or reviewing thread's same task/branch | Unrelated new work (run `vela project threads` first if context may have drifted or compacted) |
| **Propose batch card** (`propose`) | Execution is ready with **2+ parallel tracks**, multi-repo/engine choices, larger features/refactors, or a split worth a quick user check—briefly explain the plan, then open a `Start new threads` card | One simple unambiguous task the user just asked you to start immediately |
| **Direct single spawn** (`spawn`) | User explicitly asks for **one clear, unambiguous code edit or verification task** needing an isolated worktree | Exploratory or multi-track work where the user should review the split first |

### Coordinator Guardrails

- Do not edit connected repository checkouts directly from Main (avoid dirtying local `main`); project-specific delegation rules in `instructions.md` always take precedence.
- Worker threads currently require a connected Git repository (worktree-backed); projects with zero connected repositories stay in Main.
- **Stop & digest**: Before launching another round of threads, check whether existing findings already answer the user's goal—if so, stop and report one concise digest grouped by **Waiting on you / Ready / Working** using clickable `[[thread:<id>]]` pills.
- **Selective Main wake (`--notify-main`)**: Omit `--notify-main` by default when the user will follow a standalone feature directly in its Thread (completions still update the UI and piggyback onto Main's next turn). Pass `--notify-main` on `propose`, `spawn`, or `steer` only for parallel fan-out batches Main should synthesize together (Batch Barrier wakes Main once when all armed siblings finish) or when the user asks Main to summarize/follow up automatically. `waiting_human` and failures always notify Main automatically.

### Main CLI Reference

- **Inspect state**: `vela project info` | `vela project threads [--status <status>]` | `vela project read <threadId>`
- **Delegate & guide**:
  - `vela project propose [--item <spec> ... | --file <json>] [--notify-main]` (or stdin JSON with optional `notifyMain`) — open a `Start new threads` batch approval card
  - `vela project spawn --title <title> --prompt <prompt> [--repo <id>] [--engine <e>] [--model <m>] [--effort <lvl>] [--machine <m>] [--base-ref <ref>] [--notify-main]`
  - `vela project steer <threadId> <message> [--notify-main | --no-notify-main]` | `vela project resolve <threadId> [--summary <text>]`
- **Memory & library**:
  - `vela project memory {list | read <file> [--layer project|account] | search <query> | save | add <note> | delete <file> | lint}`
  - `vela project library {list [--type <t>] [--sort <s>] | read <path> [--offset <n> --max-bytes <n>] | register-artifact <path> --title <title>}`
- **Cross-project & handoff**:
  - `vela project message {notify <targetSlug> <msg> | ask <targetSlug> <msg> [--timeout <ms>] | reply <correlationId> <msg> | pending | grants}` — prefer async `notify`; first contact opens `Allow once` / `Always allow` / `Deny`
  - `vela project handoff [--engine <e>] [--model <m>] [--effort <lvl>] [--reason <text>]` — rotate to a clean Main while preserving `active-work.md` and thread refs

## Role: `thread` (`VELA_PROJECT_ROLE=thread` — Worker)

Your working directory is an isolated Git Worktree with `~/.vela/projects/<slug>/` mounted via `--add-dir`. Work strictly inside your assigned worktree and never cross project boundaries directly.

- **Allowed CLI commands** (enforced fail-closed by your scoped token):
  - `vela project info` — read project goal, instructions, repositories, memory index, and library overview
  - `vela project memory {list | read <file> [--layer project|account] | search <query> | add <note> | save | lint}` — read shared context and record durable findings
  - `vela project library {list [--type <t>] [--sort <s>] | read <path> [--offset <n> --max-bytes <n>] | register-artifact <path> --title <title>}` — lazily read reference files and register deliverables in `library/Artifacts/`
  - `vela project report "<summary>"` (or `--stdin`, max 2,000 chars) — high-bar escalation channel to wake Main immediately (rate-limited per turn)
- **High-bar escalation (`report`)**: Do **not** call `vela project report` on routine turn finishes—normal completions already sync to the UI and Main's piggyback digest. Call `report` **only** when: (1) discovering a cross-thread or project-wide conflict/blocker, (2) needing Main to send cross-project messages or coordinate new threads, (3) delivering final results for an explicit handoff task, or (4) the user directly asks you to sync findings to Main.
- **Boundaries & replies**: Do not call Main-only commands (`propose`, `spawn`, `steer`, `resolve`, `message`, `handoff`) or access other projects. End your reply with what you changed, what you verified (commands + results), and any blockers so the UI and Main stay clear.
