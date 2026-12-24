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
- On every exit, close test-owned terminals, daemons, listeners, windows and simulator devices, then remove scratch. Require `leaks=0` and a clean supervisor exit for PASS. Never stop a shared service.

## 1. CLI, TUI, SDK and offline Lark

```sh
VELA_EVIDENCE_ROOT=/tmp/vela-journeys-$$ bun run verify:journeys
(
  set -e
  v=.skills/verify-vela/scripts/vela-verify.sh
  id=cli-$$
  trap 'bash "$v" cleanup "$id"' EXIT
  bash "$v" run "$id" version --version
  bash "$v" launch "$id"
  bash "$v" doctor "$id"
  bash "$v" snap "$id" ready
)
```

Use `send`, `keys`, `wait` and `snap` to exercise the private tmux TUI. Use `exec` for SDK probes. Offline Lark tests cover local channel behavior. Verify real delivery separately when authorized.

## 2. Desktop Projects and Lark

```sh
VELA_DESKTOP_EVIDENCE=/tmp/vela-projects-$$ bun run desktop:verify
VELA_DESKTOP_EVIDENCE=/tmp/vela-packaged-$$ bun run desktop:verify --packaged /absolute/path/to/Vela.app
```

Inspect `result.json`, project creation, replies, restart persistence and fake-Lark screenshots. Run Desktop suites sequentially because they share the Forge build directory.

## 3. Desktop Herdr five-engine matrix

Run `bun run desktop:verify:herdr` (`apps/desktop/scripts/verify-herdr-live.ts`).
Inspect automatic Chat binding, the actual reply and Terminal at the prompt and in scrollback. Compare the before/after screenshots and sampled frame counts. Codex and pi use loopback Responses SSE. Vela CLI uses a local scenario. The runner leaves Claude and agy BLOCKED for separate authenticated runs.
Read each engine result even on exit zero. PARTIAL leaves blocked engines open. For binding changes, also exercise native `/resume` with multiple locks and shared daemons on each affected OS.

## 4. Desktop Artifacts, Intelligent UI and i18n

Run `bun run desktop:verify:surfaces` (`apps/desktop/scripts/verify-surfaces-live.ts`).
Inspect HTML and JSX in Fill, Mobile (about 390 px) and Tablet (at least 766 px). Verify mid-stream widget mount, click the counter, and compare code fonts across `en → zh-Hans → en`.
The default gate fails on #1171. Use `--allow-known-1171` only to collect diagnostics on the affected base. DIAGNOSTIC is never PASS.
Both new Desktop runners accept `VELA_DESKTOP_EVIDENCE` and print their default `/tmp/vela-*-live-<timestamp>` path.

## 5. Mobile iOS 26 Simulator and Bridge

Run `bun run mobile:verify:sim` (`apps/mobile/scripts/verify-simulator.sh`).
Inspect Swift package tests, the simulator build, and a paired native transcript containing Markdown, a `vela-ui` widget and a fenced HTML Artifact. The WebSocket fixture exercises decoding and layout. Live host pairing and physical devices remain separate checks.
Inspect `summary.json`, logs and XCTest screenshots in `VELA_MOBILE_EVIDENCE` or the printed `/tmp/vela-mobile-sim-*` directory.
`VELA_VERIFY_ALLOW_BLOCKED=1` permits exit zero for missing tooling only. Execution and cleanup failures still fail.
