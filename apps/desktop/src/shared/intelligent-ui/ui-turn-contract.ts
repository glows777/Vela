/**
 * Canonical per-turn `/ui` Intelligent UI fallback contract and stripper.
 *
 * Pure leaf module under `shared/intelligent-ui/` so Desktop `main/`, `shared/`,
 * and `renderer/` share one single source of truth without cross-layer imports
 * or circular dependencies.
 *
 * Prompt Cache invariant: the contract rides strictly on the outgoing user turn
 * message, leaving `packages/vela` static system prompts and tool schemas
 * untouched, while `stripUiTurnContract` keeps user bubbles, session titles,
 * and search previews showing only what the user asked.
 */

const UI_TURN_CONTRACT_PREFIX =
  '[For this turn only: use the `intelligent-ui` skill if available;'

const UI_TURN_CONTRACT_SENTINEL = '[For this turn only:'

const UI_TURN_CONTRACT_BLOCK_RE =
  /(?:^|(?:\r?\n){1,2}|[ \t]+)\[For this turn only: use the `intelligent-ui` skill if available;[^\]]*(?:\]|$)/g

const UI_TURN_FALLBACK_CONTRACT = [
  `${UI_TURN_CONTRACT_PREFIX} otherwise reply using full-message streaming Vela MDX directly in Markdown (NO outer \`\`\`vela-ui or \`\`\`mdx code fence).`,
  'Start with a concise static Markdown heading or intro sentence on line 1, place the initial `<vela-js>...</vela-js>` state block BEFORE any Markdown prose that uses `{expr}` (and add small follow-up `<vela-js>` blocks right before later controls; shared scope across blocks), weave live `{expr}` into subsequent Markdown prose, and drop in capitalized Vela JSX primitives.',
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

/** True when `text` carries the appended per-turn `/ui` Intelligent UI contract. */
export function hasUiTurnContract(text: string): boolean {
  return text.includes(UI_TURN_CONTRACT_PREFIX)
}

/** Strips a trailing mid-prefix truncated hidden turn trailer (e.g. bounded SQLite/search previews). */
export function stripTruncatedTrailerPrefix(
  text: string,
  sentinel: string,
  fullPrefix: string,
): string {
  const sentinelIdx = text.lastIndexOf(sentinel)
  if (sentinelIdx < 0) return text
  const tail = text.slice(sentinelIdx).replace(/(?:…|\.{3})$/, '')
  if (tail.length >= fullPrefix.length || !fullPrefix.startsWith(tail)) {
    return text
  }
  const before = text.slice(0, sentinelIdx)
  if (before.length === 0 || /[\s\r\n]$/.test(before)) {
    return before.replace(/(?:\r?\n|[ \t])+$/, '')
  }
  return text
}

/**
 * Strips the hidden per-turn `/ui` Intelligent UI contract from a user message,
 * session title, or bounded SQLite preview while preserving the user's request,
 * reply quotes, and any trailing attachment lines.
 */
export function stripUiTurnContract(text: string): string {
  if (!text.includes(UI_TURN_CONTRACT_SENTINEL)) return text
  let cleaned = text.includes(UI_TURN_CONTRACT_PREFIX)
    ? text.replace(UI_TURN_CONTRACT_BLOCK_RE, '')
    : text
  cleaned = stripTruncatedTrailerPrefix(
    cleaned,
    UI_TURN_CONTRACT_SENTINEL,
    UI_TURN_CONTRACT_PREFIX,
  )
  return cleaned === text ? text : cleaned.trim()
}
