# Vela for iPhone changelog

## [Unreleased]

### Added

- Meet Vela through three illustrated Paper Press prints. Swipe, pull the strip, turn the dial, or tap the green key to tear off the final postcard and reveal Host Bridge pairing.
- Pause the printer, respect Reduce Motion, enable mechanical sounds, or replay the Paper Press introduction from Settings.
- Pair over Tailscale with QR scanning, `vela://pair` deep links, clipboard paste, or manual URL and bearer token verification against `/v1/health`, stored in the device-only iOS Keychain.
- Native iOS 26 Mono (Light / OLED Dark / System) Liquid Glass shell with `Inbox`, `Agents`, `Settings`, detached Search tab, verbatim 5-engine brand vector icons (`claude`, `codex`, `pi`, `agy`, `vela`), personal signing countdown, and `scripts/install-device.sh` for 7-day Personal Team re-signing.
- Full Desktop-parity `Inbox` (`Needs You` urgent cards + `Active & Recent` with Pack A live status marks), `Agents` `Machine → Space` tree (`By space` / `By recent` / `By status` / `By name` sorting, L-nested multi-pane tabs, collapsible `>_ N` workspace terminals, long-press session management), detached `Search` Quick Switcher (live + finished sessions), and concentric Liquid Glass **New Agent** sheet with 5 engines, `Terminal`, and **Bypass permissions** default ON.
- Interactive native `SwiftTerm` terminal with framed `herdr.attach`, binary `0x01`/`0x02` PTY streaming + CREDIT `ack`, Space Terminals top strip (`+` shell spawning), `[80c | Fit]` exact remote `(cols, rows)` grid protection with 2D scrolling, single-row mobile accessory key bar (`Esc`, `Tab`, sticky `Ctrl`, arrows, `^C`, `↵`), loud write-failure reporting, and automatic `herdr.detach` / `setActiveTerminal(nil)` cleanup on leave or background.
- Structured 5-engine Chat stage powered by `Textual` Markdown (copyable code cards, math, 4-tier text sizing), flat collapsible **Thought + Commands** step rollups, live streaming preview, upward-scroll history pagination, clickable `<hc>` sub-agent jump cards, in-chat Find, manual **Bind Transcript** picker, truth-driven `blocked` **Approval Card**, concentric Liquid Glass **Model / Effort / Mode** sheet, Context Usage Ring, `/` Slash Commands & Skills popover, Photos/Files attachments (`herdr.put` <= 8 MiB), and collapsible `/btw` & `/side` floating side-chat cards.
