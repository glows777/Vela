# Desktop design

The design specification for the Vela desktop app. Use these files when you build or review a desktop screen, theme, or interaction.

| File | What it is |
|---|---|
| `app.md` | **Canonical Desktop UI, theme, and motion specification.** Covers `Projects` + `Agents` (Herdr client), Refined Paper & Ink, the 5-palette + OKLCH theme system, the shared Workspace Inspector right sidebar, `[ Chat \| Terminal ]` stage switching, and GPU-only motion rules. This is the single source of truth for app UI. |
| `system.md` | The shared Vela brand system (content, palette lineage, themes, typography, wordmark, and portrait marks). Covers the website too; inside the app, `app.md` wins where they differ. |
| `tokens.json` | Machine-read base design tokens (`--vela-*` names) for default `vela` Light/Dark and `high-contrast`: colours, fonts, control sizes, radii, spacing, text scale, and motion. Compiled to `src/styles/tokens.generated.css` and enforced by `scripts/check.ts`. |
| `vela-app.html` | Archived `v0.10.0` interactive design boards kept as visual lineage reference only. Predates `v0.13.5` Refined Paper & Ink, `v0.14` Herdr `Agents`, multi-palette themes, and the Workspace Inspector right sidebar; where it differs from `app.md`, `app.md` wins. |
| `provenance.json` | Where adopted fonts, icons, artwork, and tokens came from, and their licenses. |

How they fit together:

- **Base tokens** (`--vela-*`) live in [`tokens.json`](tokens.json) and compile via `bun run tokens` into `src/styles/tokens.generated.css`. Use the shared controls in [`src/renderer/ui/`](../src/renderer/ui/) and existing tokens instead of inventing ad-hoc CSS variables.
- **Runtime multi-theme overrides** (the `mono`, `linen`, `pacific`, and `dusk` palettes plus OKLCH custom accent derivation with WCAG AA enforcement) live in [`src/shared/theme-palettes.ts`](../src/shared/theme-palettes.ts), [`src/shared/theme-palette-tokens.ts`](../src/shared/theme-palette-tokens.ts), and [`src/shared/theme-engine.ts`](../src/shared/theme-engine.ts), governed by the rules in [`app.md`](app.md) §5.
- **Screen and motion rules** follow [`app.md`](app.md). Build a screen only when its issue asks for it, and show only what Vela or `herdr-core` actually records.
