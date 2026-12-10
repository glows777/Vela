# 08. Engineering Guardrails, CI/Release & Roadmap

## 1. Problem & Design Goal

Vela is developed concurrently by humans and multiple autonomous coding agents. Without automated structural ratchets, multi-agent codebases rapidly decay into circular imports, 2,000-line god-files, leaky layer boundaries, broken consumer builds, and stale docs.

Vela's engineering system turns architectural rules into **blocking CI checks** so any contributor or agent gets immediate, objective feedback before code merges.

---

## 2. Design Choices & Trade-offs

| Choice | What Vela Does | Why (and What Was Rejected) |
|---|---|---|
| **Zero-tolerance structural ratchets (`bun run quality`)** | 9 automated checks: 0 unused exports/deps (`knip`), 0 circular deps (`madge`), `<= 800` lines per `.ts`/`.tsx` file (empty allowlist), layer DAG, execution boundaries, doc links/consistency, repo hygiene. | Easier to enforce zero-new-debt continuously than to schedule periodic "cleanup sprints" that stall product work. |
| **Three-lane path-filtered CI** | `CI Core` (`ci.yml`), `CI CLI` (`ci-cli.yml`), and `CI Desktop` (`ci-desktop.yml`) run independently by changed paths, plus daily `Audit`. | Keeps feedback fast for core/CLI PRs without waiting on macOS Electron packaging, while still running real Electron verification on Desktop changes. |
| **Single npm package + Dual independent release tags** | `@glows777/vela` releases on `vX.Y.Z` (`release.yml`, npm OIDC Trusted Publishing); Desktop releases independently on `desktop-vX.Y.Z` (`release-desktop.yml`, `--latest=false`). | Lets Desktop UX/native polish ship on its own cadence without bumping SDK/CLI versions or hijacking GitHub's "Latest" release badge. |
| **Offline-first testing with faux model + real Electron Playwright** | Core/CLI/Desktop suites run offline via `@glows777/vela/testing` (`createFauxModel`); `desktop:verify` launches real Electron (`--packaged` too) against faux model + fake Lark. | Deterministic, zero-cost CI that catches real Electron/preload/vibrancy/quit bugs that jsdom tests miss. |

---

## 3. Quality Gates, Testing & CI/Release Architecture

### 3.1 The 9 Automated Quality Checks (`scripts/quality-check.ts`)

Run via `bun run quality`:
1. **`knip`**: 0 unused files, exports, or dependencies across the workspace.
2. **Strict production deps**: `knip --production --strict --workspace 'packages/*'`.
3. **Zero circular dependencies**: `madge` over `packages/vela/src` and `apps/desktop/src` with `skipTypeImports: false` (`MAX_CYCLES = 0`).
4. **800-line file ceiling**: Every `.ts`/`.tsx` file under `packages/vela/src` and `apps/desktop/src` must be `<= 800` lines (`LINE_CEILINGS` allowlist is empty).
5. **`checkBoundaries`** (`scripts/check-boundaries.ts`):
   - Enforces single package (`packages/vela`), explicit relative extensions, no wildcard exports, and exact `tsconfig` path alignment.
   - **Gate 1 (Layer DAG)**: Enforces `LAYER_ALLOWED` across all 11 layers + explicit ban on `driver` importing `runtime/docker`.
   - **Gate 2 (AI SDK confinement)**: `ai` and `@ai-sdk/*` allowed only in `src/providers/` and `src/testing/`.
   - **Gate 3 (Heavy dep ownership & cold-start laziness)**: Confines `@agentclientprotocol/sdk`, `@larksuiteoapi/node-sdk`, `@modelcontextprotocol/sdk`, `@earendil-works/pi-tui`, `@silvia-odwyer/photon-node`, and `jiti` to their owning layers and proves none are eagerly reachable from `.`, `./extension-api`, `cli/main.ts`, or `daemon/server.ts`.
   - **Light built-in extension isolation**: `driver/extensions/memory/` and `web/` cannot access `@internal` members.
6. **`checkExecutionBoundaries`** (`scripts/check-execution-boundaries.ts`): Bans direct `fs`/`child_process` imports in managed tool/prompt/skill/compressor/runtime-adapter code (outside 6 allowlisted host helpers).
7. **`checkDocLinks`** (`scripts/check-doc-links.ts`): Verifies all relative markdown links resolve.
8. **`checkDocsConsistency`** (`scripts/check-docs-consistency.ts`): Verifies documented CLI/config/API references match code.
9. **`checkRepoHygiene`** (`scripts/check-repo-hygiene.ts`): Checks repo cleanliness invariants.

### 3.2 Testing, Consumer Smoke & Agent Evals

- **Component check commands** (`package.json`):
  - `bun run core:check`: `test:core` → `typecheck` → `lint` (`biome check --error-on-warnings`) → `quality` → `verify:journeys` → `smoke:consumer core`.
  - `bun run cli:check`: `test:cli` → `typecheck` → `lint` → `quality` → `smoke:consumer cli`.
  - `bun run desktop:check`: `sdk:build` → `tokens.ts --check` → `tsc` (main/renderer/tools) → `apps/desktop/scripts/check.ts` → `bun test test`.
  - `bun run desktop:verify`: Real Electron via Playwright `_electron` against `VELA_MODEL=faux:<path>` and `VELA_DESKTOP_LARK=fake`, covering first-run, streaming, Lark gaps/races, worktrees/engines, and quit lifecycle (`--packaged <Vela.app>` verifies the signed/packaged bundle).
- **Public API Golden Snapshots** (`scripts/api-report.ts`, `packages/vela/test/public-api.test.ts`): 5 files in `packages/vela/api/` (`public-api.txt`, `public-api-i-q.txt`, `public-api-r-z.txt`, `public-api-extension-api.txt`, `public-api-testing.txt`), refreshed via `bun run api:update`.
- **Consumer Smoke** (`scripts/consumer-smoke.ts`): Packs `@glows777/vela` and installs it into fresh **Node (`>=22.18.0`)** and **Bun (`>=1.4.0`)** projects, verifying all 3 export subpaths and the installed `vela` CLI binary.
- **Agent Eval Harness** (`scripts/eval/run.ts`, `graders.ts`): 18 scenarios (`C1–C6`, `G1–G11`, `M1`) run in isolated `HOME`/`VELA_DIR`/`TMPDIR` with `--runs`, `--max-cost-usd`, and `--baseline <sha>`. Required whenever prompts or tool descriptions change.

### 3.3 Three-Lane CI & Dual Independent Release Pipeline

- **CI Workflows** (`.github/workflows/`):
  - `ci.yml` (`CI Core`, `ubuntu-latest`): installs `ripgrep` + `fd-find`, runs `bun run core:check`.
  - `ci-cli.yml` (`CI CLI`, `ubuntu-latest`): installs `ripgrep` + `fd-find`, runs `bun run cli:check`.
  - `ci-desktop.yml` (`CI Desktop`): `desktop-package` on `macos-15` (`lint` + `quality` + `desktop:check` + `desktop-drafts.test.ts` + `desktop:verify` + `desktop:package` + `desktop:verify --packaged`) and `linux-package` on `ubuntu-24.04`.
  - `audit.yml` (`Audit`): Daily cron (`37 7 * * *`) running `bun audit` (non-blocking for PRs).
- **Release Pipeline** (`scripts/release.ts`, `.github/workflows/release.yml`, `release-desktop.yml`):
  - Cut locally via `bun run release [core|desktop] <patch|minor|major|x.y.z|x.y.z-rc.N>` on a clean, synced `main` with non-empty `[Unreleased]` changelog entries; pushes commit + annotated tag atomically (`git push --atomic origin main <tag>`).
  - `v*` triggers `release.yml`: runs `CI Core` + `CI CLI` in parallel → publishes `@glows777/vela` to npm via OIDC Trusted Publishing (`--provenance --access public`) → creates GitHub Release.
  - `desktop-v*` triggers `release-desktop.yml`: builds & verifies `Vela-<ver>-macos-arm64.dmg` (`macos-15`) and `Vela-<ver>-linux-x64.tar.gz` (`ubuntu-24.04`) → publishes GitHub Release with `--latest=false`.

---

## 4. Post-`v0.11.0` Roadmap & Explicit Non-Goals

- **Completed in `v0.11.0` / `desktop-v0.11.0` (Phase A)**: First-class Worktrees (`W1`), external `AgentDriver`s (`claude-code`, `codex`, `pi`) + loopback Runtime Control MCP bridge (`D1`), dual-slot `EnginePicker` & Worktree UI (`D2`).
- **Next — P1 Phase B (`U1` Usability Trio, pending detailed design)**:
  1. Worktree Changes / Diff review view anchored on Worktree `base_ref`.
  2. `⌘K` full-text search across sessions, threads, and memory.
  3. Branch / Fork / Edit-and-resend UI in Desktop.
- **P2 (Remote Daemon & Remote Execution)**:
  1. Cross-machine Desktop & CLI connection to a remote `vela daemon`.
  2. Remote execution environments (`ssh` + cloud sandboxes with ephemeral VMs, persistent FS, container `setup` scripts, and custom mounts) built on the existing `SandboxProvider` / `SandboxHandle` abstractions.
- **P3 (Programmable Orchestration & Observability)**:
  1. `codemode`: scripted tool orchestration re-architected on the v0.9+ runtime, gated by `scripts/eval/` measured gains.
  2. Group/project-level observability and cost replay (per-topic/Routine latency & spend, Dream memory diffs, exact historical cache pricing).
- **Explicit Non-Goals / Deferred / Suspended**:
  - *Deferred*: Harbor Benchmark evaluation, splitting `@glows777/vela` heavy deps into optional `peerDependencies`, secondary Desktop Settings panes.
  - *Suspended (require real-world usage evidence)*: dynamic external channel plugin loading, idle compaction, per-user RBAC / complex pattern-matching permission rules (permissions stay strictly allowlist + `tools` toggle + `ExecutionEnv` isolation), hardcoding a second chat platform beyond standard channel interfaces, and subagents.

---

## 5. Key Modules & Code Entrypoints

- Quality & boundary scripts: `scripts/quality-check.ts`, `scripts/check-boundaries.ts`, `scripts/check-execution-boundaries.ts`, `scripts/check-doc-links.ts`, `scripts/check-docs-consistency.ts`, `scripts/check-repo-hygiene.ts`
- API, smoke & release: `scripts/api-report.ts`, `scripts/consumer-smoke.ts`, `scripts/component-tests.ts`, `scripts/release.ts`, `scripts/eval/run.ts`
- Workflows: `.github/workflows/ci.yml`, `.github/workflows/ci-cli.yml`, `.github/workflows/ci-desktop.yml`, `.github/workflows/release.yml`, `.github/workflows/release-desktop.yml`, `.github/workflows/audit.yml`

---

## 6. Non-Negotiable Invariants

1. **Never weaken a quality ratchet to get a PR green**: Do not add exceptions to `LINE_CEILINGS`, `MAX_CYCLES`, or `check-boundaries.ts` without an explicit architectural decision.
2. **Prompt or tool-description changes require eval evidence**: Run `bun scripts/eval/run.ts` and attach results when changing system prompts or tool descriptions.
3. **English only in the repository**: All code, comments, commit messages, PR descriptions, and `docs/` files stay in English.
4. **Desktop releases never hijack GitHub's "Latest" badge**: `release-desktop.yml` must keep `--latest=false` so `vX.Y.Z` remains the canonical latest release.
