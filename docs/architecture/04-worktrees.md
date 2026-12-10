# 04. First-Class Worktrees

## 1. Problem & Design Goal

An always-on coworker handles multiple GitHub issues, PR reviews, and user threads concurrently in the same repository. Without first-class Git worktree isolation, parallel sessions collide on the same working tree, corrupt each other's uncommitted edits, or require error-prone manual `git worktree` commands.

Vela treats Git worktrees as a **first-class runtime resource** (modeled after Orca's worktree ergonomics, extended across Local, Lark, and Docker):
- Every project child thread (`work` / `topic`) in a Git repository gets an isolated checkout automatically.
- Standalone sessions (`⌘N` / CLI) stay directly on the main checkout by default, with one-click lazy worktree attachment on first send (zero orphan directories for abandoned blank sessions).
- Resolving a thread performs **lossless archiving** (freeing disk while preserving branch/history for `Reopen`), guarded by **4 strict safety gates** so uncommitted work or edited `.env*` secrets are never destroyed.

---

## 2. Design Choices & Trade-offs

| Choice | What Vela Does | Why (and What Was Rejected) |
|---|---|---|
| **`worktrees` table + `meta_json` as sole source of truth** | One SQLite table tracks lifecycle (`active`, `archived`, `removing`), leases, private roots, and registered symlinks. | Rejected splitting state across `kv_meta` and a secondary state machine, which risked partial-failure drift. |
| **Directory paths are never reused** | `<slug>-<6hex>` backed by `UNIQUE(environment, path)` and retained archived rows; `restore` allocates a brand-new path and marks the old row `supersededBy`. | External CLIs (Claude Code, Codex) key session history by absolute CWD. Reusing a retired path would cause a new session to collide with stale external history. |
| **Pure local Git merge verification (no GitHub API coupling)** | Checks `git merge-base --is-ancestor`, then falls back to `git merge-tree --write-tree <tip> <head> == <tip>^{tree}` for squash merges, followed by CAS `git update-ref -d`. | Works offline, works with any Git host, and keeps `git-ops.ts` completely decoupled from GitHub API tokens and rate limits. |
| **Targeted Gate 3 (`.env*` + `privateRoots` only)** | Byte-compares only `.worktreeinclude` copies and `.env*` files against `repo_root`, not all gitignored files. | Scanning all gitignored files would falsely block archiving/deleting whenever `dist/`, `target/`, or `node_modules/` exist. |
| **Zero-subprocess local `fs.watch`** | Reads `<admin>/HEAD`, loose refs, and `packed-refs` directly via `fs.watch` + `readFileSync` (`250 ms` cache window). | Polling `git rev-parse` across dozens of open worktrees burns CPU and wakes laptops unnecessarily. |

---

## 3. Architecture & Lifecycle

### 3.1 Database Schema (`002_worktrees`)

Table `worktrees` (`packages/vela/src/db/migrations.ts`):
- `id (PK)`, `project_id (FK→projects SET NULL)`, `repo_root`, `environment`, `path`, `branch`, `branch_user_chosen (0|1)`, `base_ref`, `status ('active' | 'archived' | 'removing')`, `preserve_branch_on_delete (0|1)`, `linked_pr_url`, `created_at`, `updated_at`, `archived_at`, `meta_json`.
- Constraints: `UNIQUE(environment, path)` + partial unique index `idx_worktrees_active_branch ON worktrees (environment, repo_root, branch) WHERE status = 'active'` (at most one active worktree per branch).
- `sessions.worktree_id` references `worktrees(id) ON DELETE SET NULL`.
- `meta_json` stores `privateRoots`, `registeredLinks` (`{ path, target, inode, ctimeNs }[]`), `removal` intent (`{ trashPath, admin, head, force }`), `branchDeleted`, `restoredFrom`, `ready`, `standalone`, `workspaceCwd`, `supersededBy`, and process leases (`operationOwner`, `cleanupOwner`, `shellOwner` via `src/runtime/worktrees/lease.ts`).

### 3.2 Three-Environment Path Closure

Resolved in `packages/vela/src/runtime/worktrees/manager.ts`:
1. **Local Project / Standalone Workspace**: `<worktreeBasePath ?? ~/vela/worktrees>/<basename(repoRoot)>/<slug>-<6hex>`.
2. **Lark Group Project**: `<projects.data_dir>/worktrees/<slug>-<6hex>` (keeps ancestor `<dataDir>/AGENTS.md` and sibling repos reachable).
3. **Docker `ExecutionEnv`**: Verifies both `repoRoot` and canonical `--git-common-dir` reside under `/workspace`, then allocates `/workspace/.worktrees/<repoName>/<slug>-<6hex>` verifying each segment's `canonicalPath` (ensures `.git` `gitdir:` pointers remain valid inside the `/workspace` bind mount).

Branch safety (`manager.ts`, `git-ops.ts`):
- All Git calls pass `-c core.hooksPath=/dev/null` and `GIT_TERMINAL_PROMPT=0`.
- `BaseResolver.resolve()` deduplicates concurrent `git fetch --no-tags -- <remote>` per `[environment, root, remote]`, falling back to local `refs/heads/main` with a `notice` if offline.
- New branches use `git worktree add --no-track -b <branch> -- <path> <base.commit>` (so bare `git push` never pushes to `origin/main`) and set `branch.<branch>.base = <baseRef>` + `push.autoSetupRemote = true`.
- Existing branches use `--no-guess-remote` and set `preserve_branch_on_delete = 1`.

### 3.3 Hydration, Trust Inheritance & Memory Anchoring

- **Hydration (`hydrateCheckout` in `src/runtime/worktrees/hydrate.ts`)**: Runs locally or inside Docker via the `[hydrateWorktree]` internal symbol.
  - **`.worktreeinclude`**: Literal relative paths from `<repo>/.worktreeinclude` (skips blanks & `#` comments; rejects `.git`, `..`, symlinks, tracked files, and non-ignored files). Capped at **`2 GiB`** and **`50,000` files**. Uses `/bin/cp -c -P` (APFS copy-on-write) on macOS when on the same device, falling back to `128 KiB` chunked copy with `ino/dev/ctimeMs/size` TOCTOU verification. Recorded in `meta_json.privateRoots`.
  - **`sharedDirectories`**: Owner/project configured ignored directories (disjoint from `.worktreeinclude`). Creates directory symlinks and records `{ path, target, inode, ctimeNs }` in `meta_json.registeredLinks`.
  - **Setup script (`settings.worktreeSetup`)**: Gated by owner-only approval tuple `(environment, repoRoot, sha256)` in `settings.worktreeSetupApprovals`. Unapproved scripts skip cleanly with a notice containing the required SHA-256. Approved scripts write `<admin>/vela/setup-runner.sh` (`0o700`, inside Git admin dir so working tree stays clean) and execute the in-memory approved bytes (`timeout: 300s`, `VELA_ROOT_PATH`, `VELA_WORKTREE_PATH`).
- **`trusted_paths` inheritance** (`src/driver/runtime-resources.ts: sessionTrust`): A worktree session inherits trust from `repo_root` only if neither path is explicitly `false`, `status === 'active'`, and `checkoutAdmin()` (`src/runtime/worktrees/identity.ts`) verifies reciprocal `.git` ↔ `admin/commondir` ↔ `admin/gitdir` pointers.
- **`MemoryStore` anchoring** (`runtime-resources.ts: resolveRuntimeMemoryStores`): Project memory always anchors to `projectWorkspace(db, projectId)` (canonical main workspace), never to an ephemeral worktree directory.

### 3.4 Creation Entrypoints & Standalone Lazy-Attach

- **Project child threads** (`WorktreeSessions.allocate` in `src/runtime/worktrees/sessions.ts`): Automatically allocates a worktree when `projectId && (kind === 'work' || kind === 'topic')` and `worktree !== false` inside a Git repo. Covers:
  1. `runtime.worktrees.create()` (SDK / RPC, marks `meta_json.standalone = 1`),
  2. `session_start` tool (built-in and external MCP bridge),
  3. Lark topic creation (`channel-ingress.ts` deduplicates concurrent inbound messages for the same `[channel, externalChatId, threadId]` via `pendingTopics` map + transactional binding check).
- **Standalone lazy-attach** (`TurnAdmission.submitWithWorktree` + `WorktreeSessions.firstPrompt`): Blank standalone sessions (`projectId = null`) sit on the main checkout. Submitting the first prompt with `{ worktree: true }` serializes concurrent prompts via `preparingFirstPrompt`, verifies the session is blank and idle, allocates a worktree, atomically writes `sessions.worktree_id` + `location_json` + `meta_json.workspaceCwd` (preserving pinned workspace grouping), and invalidates session resources `afterCommit`.

### 3.5 Lossless Archiving (`Resolve` / `Reopen`) & The 4 Safety Gates

```text
  active  --[Resolve / archive]-->  removing  --[git worktree move to .vela-trash-*]-->  archived
    ^                                                                                       |
    |                  (background removeTrash + optional CAS branch delete)                |
    +---[Reopen / restore: NEW row + NEW non-reused path, old row supersededBy=new.id]------+
```

**The 4 Deletion / Archive Safety Gates** (`sessions.ts`, `lifecycle.ts`, `preflight.ts`, `private-changes.ts`, `git-ops.ts`):
1. **Gate 1 — Active writers & processes**: `remove` stops active runs/writers and closes external CLI processes first. Both `archive` and `remove` verify `assertIdle()` (zero active writers, zero live `shellOwner` lease, zero `queued`/`running` runs, zero `running` `background_jobs`).
2. **Gate 2 — Symlink integrity + Git dirty state**: `intactLinks()` checks every `registeredLinks` entry via `lstat(..., { bigint: true })` for `isSymbolicLink()`, exact `ino`, `ctimeNs`, `readlink`, and `realpath`. Then `git status --porcelain=v1 -z --untracked-files=all --ignore-submodules=none` (filtering out intact shared symlinks) blocks if any tracked, untracked, or submodule changes exist (unless `force: true`).
3. **Gate 3 — Ignored private file modifications (`atRiskLocalFiles`)**: Collects `meta_json.privateRoots` unioned with `git ls-files --others --ignored --exclude-standard -z -- ':(glob)**/.env*'` and compares byte-for-byte in `64 KiB` chunks against `repo_root` with `noFollow: true`. Any divergence blocks unless `force: true`.
4. **Gate 4 — Safe symlink unlink + pure local merge proof + CAS branch delete**: Unlinks each verified shared symlink with `recursive: false` **before** moving/removing the checkout. Deletes the local branch only if `!preserve_branch_on_delete`, not checked out elsewhere, and `verifiedMergedTip()` proves integration via `merge-base --is-ancestor` OR `git merge-tree --write-tree <tip> <head> == <tip>^{tree}`, executed atomically with `git update-ref -d refs/heads/<branch> <intent.head>`.

**Wake-restore failure loop guard** (`WorktreeSessions.ensureWake`, wired as `ensureWorktreeWake` in `runtime.ts`): When an archived worktree session receives a waking inbox event (`wake=1, passive=0`), `ensureWake` restores it. If restore fails, the inbox event is marked `status = 'dropped'` with `payload_json.worktreeError` and a `notify` error is emitted — preventing an infinite retry loop on every scheduler tick. Interrupted `'removing'` rows are resumed on daemon startup by `WorktreeSessions.recover()`.

### 3.6 Zero-Subprocess Local `fs.watch` & SDK Surface

- `WorktreeWatches` (`packages/vela/src/runtime/worktrees/watch.ts`): Shares `fs.watch(..., { persistent: false })` handles across local worktrees of the same repo (`common`, `admin`, `refs`), reads `<admin>/HEAD`, loose refs, and `packed-refs` via synchronous `readFileSync` (`250 ms` cache window). Zero `git` subprocesses for `head`/`currentBranch`.
- SDK & RPC methods (`runtime-sdk-worktrees.ts`, `daemon/server-handlers.ts`): `worktrees.{list, get, create, archive, restore, remove, status}`. (`worktrees.status` runs local-only `merge-base --is-ancestor` for fast UI preview; destructive `archive`/`remove` run full `verifiedMergedTip()`.)

---

## 4. Key Modules & Code Entrypoints

- Schema & types: `packages/vela/src/db/migrations.ts`, `packages/vela/src/runtime/worktrees/types.ts`
- Manager, sessions & lifecycle: `packages/vela/src/runtime/worktrees/manager.ts`, `packages/vela/src/runtime/worktrees/sessions.ts`, `packages/vela/src/runtime/worktrees/lifecycle.ts`, `packages/vela/src/runtime/worktrees/lease.ts`
- Safety gates & Git ops: `packages/vela/src/runtime/worktrees/preflight.ts`, `packages/vela/src/runtime/worktrees/private-changes.ts`, `packages/vela/src/runtime/worktrees/identity.ts`, `packages/vela/src/runtime/worktrees/git-ops.ts`, `packages/vela/src/runtime/worktrees/hydrate.ts`
- Local watcher & SDK: `packages/vela/src/runtime/worktrees/watch.ts`, `packages/vela/src/runtime-sdk-worktrees.ts`, `packages/vela/src/runtime/turn-admission.ts`

---

## 5. Non-Negotiable Invariants

1. **Never reuse a worktree path**: `UNIQUE(environment, path)` and non-reused `<slug>-<6hex>` names protect external CLIs from CWD-keyed session history collisions.
2. **Always unlink verified shared symlinks before deleting a checkout**: Never run recursive deletion over a directory containing symlinks into the main checkout.
3. **Always run Git with `-c core.hooksPath=/dev/null` and `GIT_TERMINAL_PROMPT=0`**: Untrusted repositories must never execute arbitrary Git hooks or hang the daemon on credential prompts.
4. **Never couple `git-ops.ts` to GitHub APIs**: Merge equivalence and branch deletion must remain pure local Git + CAS `update-ref`.
5. **Keep `MemoryStore` anchored to `projectWorkspace`, never the worktree path**: Archiving a worktree must never orphan project memory.
