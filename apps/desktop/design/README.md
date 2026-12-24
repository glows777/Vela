# Desktop design

The design specification for the Vela desktop app. Use these files when you build or review a desktop screen, theme, or interaction.

| File | What it is |
|---|---|
| `app.md` | **Canonical Desktop UI, theme, motion, and i18n specification (§1–§6).** Covers `Projects` + `Agents` (Herdr client), default `Mono` + 5-palette + OKLCH multi-theme architecture, Apple HIG visual craft, the shared Workspace Inspector right sidebar, `[ Chat \| Terminal ]` stage switching, `Artifacts` & `PanZoomCanvas`, restrained motion rules, and `en` / `zh-Hans` localization. This is the single source of truth for app UI. |
| `system.md` | The shared Vela brand and cross-surface design system (voice, `Mono` default across Desktop / iOS 26 / `velab.si`, invariant semantic signals, typography, CJK isolation, wordmark, halftone portraits, and iconography). Inside the desktop app, `app.md` wins where they differ. |
| `tokens.json` | Machine-read base design tokens (`--vela-*` names) compiled to `src/styles/tokens.generated.css` and enforced by `scripts/check.ts`. Serves the `vela` (Paper & Ink) palette and `high-contrast` mode directly with zero inline overrides when no custom accent is active: colours, fonts, control sizes, radii, spacing, text scale, and motion. |
| `vela-app.html` | Archived `v0.10.0` interactive design boards kept as visual lineage reference only. Predates `v0.13.5` Refined Paper & Ink, `v0.14` Herdr `Agents`, default `Mono` + multi-palette themes, Artifacts, Intelligent UI, i18n, and the Workspace Inspector right sidebar; where it differs from `app.md`, `app.md` wins. |
| `provenance.json` | Where adopted fonts, icons, artwork, and tokens came from, and their licenses. |

How they fit together:

- **Base tokens** (`--vela-*`) live in [`tokens.json`](tokens.json), compile via `bun run tokens` into `src/styles/tokens.generated.css`, and are imported by `src/styles/base.css`. Use the shared controls in [`src/renderer/ui/`](../src/renderer/ui/) and existing tokens instead of inventing ad-hoc CSS variables.
- **Runtime default `mono` and multi-theme overrides** (`DEFAULT_THEME_PRESET = 'mono'`, plus `linen`, `pacific`, and `dusk` palettes and OKLCH custom accent derivation with WCAG AA enforcement for core foreground pairs; selecting `vela` with no custom accent clears inline overrides to expose `tokens.generated.css`) live in [`src/shared/theme-palettes.ts`](../src/shared/theme-palettes.ts), [`src/shared/theme-palette-tokens.ts`](../src/shared/theme-palette-tokens.ts), and [`src/shared/theme-engine.ts`](../src/shared/theme-engine.ts), governed by [`app.md`](app.md) §5.
- **Screen, motion, and localization rules** follow [`app.md`](app.md). Build a screen only when its issue asks for it, and show only what Vela or `herdr-core` actually records.
