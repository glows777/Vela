---
name: verify-vela
description: Verify Vela v0.14 through the CLI, TUI, SDK, offline Lark, Desktop Projects, Herdr, Artifacts, Intelligent UI, localization and iOS Simulator. Use before accepting changes or reproducing regressions.
---

# Verify Vela v0.14

Start with the user action and the observable result. Record the checkout SHA, OS, installed binary paths and versions, and run the affected journeys from the repository root. Read `AGENTS.md` first.

## Acceptance rules

- **PASS** requires the real entry point, observable result and zero leaks. Record **FAIL** for a broken assertion, timeout or cleanup error, **BLOCKED** for a missing binary, login, Xcode or runtime, and **NOT RUN** for unselected paths.
- Never substitute `FakeHerdrCore`, a fake CLI, a build or a unit test for a live pass. Controlled model replies exercise real clients. Record the provider and transport separately.
- Report each engine and OS independently. macOS PID discovery does not cover Linux `/proc`, a shared daemon or another CLI. A packaged build needs its own run.
- Keep scratch HOME, VELA_DIR, sockets and projects private. Use a fresh external evidence directory under `/tmp` per run. Inspect `summary.json` and full-window Light/Dark screenshots for the new Desktop suites. Keep logs and screenshots outside scratch.
- Measure the default window and unexpanded drawer before any resize or Expand action. Use `boundingBox()`, the iframe's own `window.innerWidth` and `getComputedStyle`. A caption or visibility check alone proves no geometry.
- Sample active frames. Require zero raw `vela-ui` fence flashes, zero unintended terminal re-scroll and no PTY resize on view switches. Check the final state and interact with the result.
- On every exit, close test-owned terminals, daemons, listeners, windows and simulator devices, confirm the Electron main process has actually exited and owned Vela/Codex daemon records are gone, then remove scratch. Require `leaks=0`, a clean supervisor exit, and an unblocked immediate second run for PASS (dead daemon records must never poison the next managed run; only genuinely live leftover processes preserve scratch). Never stop a shared service.

## 1. CLI, TUI, SDK and offline Lark

```sh
VELA_EVIDENCE_ROOT=/tmp/vela-journeys-$$ bun run verify:journeys
(
  set -e
  unset VELA_TEST_ROOT TMUX_TMPDIR
  v=.skills/verify-vela/scripts/vela-verify.sh
  id=cli-$$
  cli="$PWD/packages/vela/src/cli/main.ts"
  vela_probe() { name=$1; shift; bash "$v" exec "$id" "$name" env VELA_TEST_ROOT="/tmp/vela-verify/$id" "$@"; }
  trap 'vela_probe stop bun "$cli" daemon stop; bash "$v" cleanup "$id"; rm -f "/tmp/tmux-$(id -u)/vela-verify-$id"' EXIT
  vela_probe version bun "$cli" --version
  vela_probe launch tmux -L "vela-verify-$id" new-session -d -s vela -x 120 -y 40 bun "$cli" --approve
  bash "$v" wait "$id" 'mock/mock-model|\(y/N\)' 30
  bash "$v" snap "$id" ready
)
```

The helper clears inherited environment variables. Pass the private test root inside `exec`. Under `set -e`, a failed daemon stop exits nonzero and keeps scratch. tmux 3.6 leaves its socket file after `kill-server`, so the trap removes it. Use `send`, `keys`, `wait` and `snap` to exercise the private tmux TUI. Use `exec` for SDK probes. Offline Lark tests cover local channel behavior. Verify real delivery separately when authorized.

## 2. Desktop Projects and Lark

```sh
VELA_DESKTOP_EVIDENCE=/tmp/vela-projects-$$ bun run desktop:verify
VELA_DESKTOP_EVIDENCE=/tmp/vela-packaged-$$ bun run desktop:verify --packaged /absolute/path/to/Vela.app
```

Inspect `result.json`, project creation, replies, restart persistence and fake-Lark screenshots. Run Desktop suites sequentially because they share the Forge build directory.

## 3. Desktop Herdr five-engine matrix

Run `bun run desktop:verify:herdr` (`apps/desktop/scripts/verify-herdr-live.ts`).
Inspect automatic Chat binding, the actual reply and Terminal at the prompt and in scrollback. Compare the before/after screenshots and the PTY size sampled on every frame across `Chat ↔ Terminal`. Codex and pi use loopback Responses SSE. Vela CLI uses a local scenario. The runner leaves Claude and agy BLOCKED for separate authenticated runs.
Codex runs twice: GUI-launched `codex --no-daemon`, then two `hc`-launched `codex --no-alt-screen` terminals on one managed daemon (`engines.codex.sharedDaemon`). The second terminal runs `/new` and then an in-TUI `/resume`. Each Chat must stay on its own terminal's current thread.
Read each engine result even on exit zero. PARTIAL leaves blocked engines open. macOS does not cover Linux `/proc` daemon discovery. Run binding changes on each affected OS.

## 4. Desktop Artifacts, Intelligent UI and i18n

Run `bun run desktop:verify:surfaces` (`apps/desktop/scripts/verify-surfaces-live.ts`).
Inspect HTML and JSX in Fill, Mobile (about 390 px) and Tablet (768 ± 2 px). Verify mid-stream widget mount, click the counter, and compare code and live xterm fonts across `en → zh-Hans → en`.
The default gate fails on #1188 (1–2 trailing opening backticks flashing before fenced blocks). Use `--allow-known-1188` only to collect diagnostics on an unpatched base. DIAGNOSTIC is never PASS.
Both new Desktop runners accept `VELA_DESKTOP_EVIDENCE` and print their default `/tmp/vela-*-live-<timestamp>` path. When verifying Desktop live harness or daemon changes, run Sections 3 and 4 sequentially back-to-back without clearing `/tmp` between runs (`desktop:verify:surfaces` → `desktop:verify:herdr` → repeat) and verify `cleanupErrors: []`, `leaks: 0`, scratch removal, and an unblocked immediate second start.

## 5. Mobile iOS 26 Simulator and Bridge

Run `bun run mobile:verify:sim` (`apps/mobile/scripts/verify-simulator.sh`, which drives the host side through `apps/desktop/scripts/verify-mobile-bridge.ts`).
Inspect Swift package tests, the simulator build, and a paired native transcript containing Markdown, a `vela-ui` widget and a fenced HTML Artifact. Inspect `hostBridgeRpc` for the real loopback Host Bridge transcript and UI compile calls, and `simulatorUi` for native layout with replayed responses. Physical devices remain a separate check.
Inspect `summary.json`, logs and XCTest screenshots in `VELA_MOBILE_EVIDENCE` or the printed `/tmp/vela-mobile-sim-*` directory.
`VELA_VERIFY_ALLOW_BLOCKED=1` permits exit zero for missing tooling only. Execution and cleanup failures still fail.
