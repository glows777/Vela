/**
 * Desktop Composer `/ui` slash command descriptor and per-turn prompt formatter.
 *
 * Pure leaf module (zero imports from `components/` or `herdr/`) to keep the
 * module dependency graph acyclic and keep `session-view.tsx` and
 * `herdr-chat-view.tsx` within line budgets.
 *
 * Prompt Cache invariant: `/ui` transforms ONLY the outgoing user turn message,
 * leaving `packages/vela` static system prompts and tool definitions untouched.
 */

import type { TranslateFn } from '../../shared/i18n/index.ts'

export const UI_SLASH_COMMAND = {
  name: 'ui',
  description: 'Ask for an interactive inline Intelligent UI view',
  category: 'prompt',
  argumentHint: '<request>',
  takesArgs: true,
  submitAsPrompt: true,
  prefixOnly: true,
} as const

export function localizedUiSlashCommand(t: TranslateFn) {
  return {
    ...UI_SLASH_COMMAND,
    description: t('artifacts.iui.slash.description'),
  } as const
}

export const UI_COMMAND_EMPTY_HINT =
  'Describe what interactive view you want after /ui (e.g. /ui latency & cost estimator with sliders).'

const UI_COMMAND_RE = /^\/ui(?:\s+([\s\S]*))?$/i

export type ParsedUiSlashCommand = {
  readonly request: string
}

export type UiSlashResolution =
  | { readonly kind: 'none' }
  | { readonly kind: 'empty'; readonly hint: string }
  | {
      readonly kind: 'expand'
      readonly request: string
      readonly expandedText: string
    }

/** Parses a leading `/ui [request]` composer input; returns null for other text. */
export function parseUiSlashCommand(text: string): ParsedUiSlashCommand | null {
  const match = UI_COMMAND_RE.exec(text.trim())
  if (!match) return null
  return {
    request: (match[1] ?? '').trim(),
  }
}

const UI_TURN_FALLBACK_CONTRACT = [
  '[For this turn only: use the `intelligent-ui` skill if available; otherwise reply using full-message streaming Vela MDX directly in Markdown (NO outer ```vela-ui or ```mdx code fence).',
  'Start with concise Markdown prose on line 1, place small `<vela-js>...</vela-js>` state/computed blocks right before the controls that use them (shared scope across blocks), weave live `{expr}` directly into Markdown prose, and drop in capitalized Vela JSX primitives.',
  'CRITICAL: never use backtick template literals inside JSX props (compute formatted strings inside `<vela-js>` or use `\'...\' + x`), keep JSX lines <= 75 columns, and pass concise natural-language strings to `sendToAgent("...")`.',
  'Pre-injected globals (no `import`): `useState`/`useMemo`/`useRef`/`useEffect`, `setTimeout`/`setInterval`, user-click `sendToAgent(text)`/`copyText(text)`, and capitalized primitives ONLY (`Stack`, `Row`, `Grid`, `Divider`, `Card`, `Heading`, `Text`, `Markdown`, `Metric`, `Badge`, `Table`, `Chart`, `Diff`, `Steps`, `Tabs`, `Slider`, `Toggle`, `Input`, `Select`, `Choice`, `Button`, plus `Svg`/`G`/`Rect`/`Circle`/`Line`/`Path`/`SvgText` with semantic tones `neutral|muted|accent|positive|warning|danger` and SVG colors `none|ink|muted|subtle|surface|paper|hairline|accent|done|positive|warning|danger|chart1..chart4`).',
  'Never use `import`, `fetch`, lowercase HTML/SVG tags, `style`, `className`, `href`, or raw hex/rgb colors.]',
].join(' ')

/**
 * Formats a compact per-turn user message pointing to the shared `intelligent-ui`
 * skill (when installed) with a self-contained inline fallback contract so fresh
 * Desktop installs work immediately without auto-installing skills or modifying
 * cached system prompts / tool schemas.
 */
export function formatUiTurnPrompt(request: string): string {
  const clean = request.trim()
  return `${clean}\n\n${UI_TURN_FALLBACK_CONTRACT}`
}

/**
 * Resolves a raw composer submission against `/ui`:
 * - `none`: not a `/ui` command (send unchanged)
 * - `empty`: bare `/ui` without a request (surface inline hint, do not send)
 * - `expand`: `/ui <request>` expanded into a per-turn `intelligent-ui` user message
 */
export function resolveUiSlashSubmission(
  text: string,
  t?: TranslateFn,
): UiSlashResolution {
  const parsed = parseUiSlashCommand(text)
  if (!parsed) return { kind: 'none' }
  if (!parsed.request) {
    return {
      kind: 'empty',
      hint: t ? t('artifacts.iui.slash.emptyHint') : UI_COMMAND_EMPTY_HINT,
    }
  }
  return {
    kind: 'expand',
    request: parsed.request,
    expandedText: formatUiTurnPrompt(parsed.request),
  }
}
