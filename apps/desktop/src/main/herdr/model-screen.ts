/**
 * Pure terminal screen (`terminal.read({ lines: 0 })`) parsers and composer/footer
 * anchoring helpers for Herdr model/effort/mode switching (`claude`, `agy`, `pi`, `codex`, `vela`).
 * Kept free of `electron` imports so unit tests can exercise every parser directly under Bun.
 */

import type { HerdrModelVia } from '../../shared/herdr.ts'

const ANSI_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ECMA-48 CSI/OSC/charset sequences and CAN control from screen snapshots
  /\x18|\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b\r\n]*(?:\x07|\x1b\\)|[()][A-Za-z0-9])/g

export const DIVIDER_RE = /^[\s─━═\-_*·╭╮╰╯┌┐└┘┬┴┼]+$/
const BOX_DIVIDER_RE = /[─━═]{8,}/
export const NUMBERED_OPTION_RE = /^\s*(?:([❯›>▸•])\s+)?(\d+)\.\s+(.+)$/
export const MODAL_CONFIRM_RE =
  /(?:\[(?:Y\/n|y\/N|y\/n|Y\/N)\]|\((?:Y\/n|y\/N|y\/n|Y\/N)\))\s*[:?]?\s*$/
export const PROMPT_QUESTION_RE =
  /^(?:do you want|would you like|allow|approve|run|proceed|confirm|switch model\?|select|choose)\b/i
export const MODAL_FOOTER_LINE_RE =
  /^(?:↑\/↓\s|↑↓\s|esc\s+to\s+(?:cancel|close|skip|go back)|enter\s+to\s+(?:confirm|select|submit)|press\s+(?:enter|esc|a key)|ctrl\+[a-z]\b|shift\+tab\b|use\s+(?:arrow|up\/down)|navigate\b|select\s+an?\s+option|\?\s+for\s+shortcuts)/i

// Claude footer / command confirmations
const CLAUDE_BYPASS_RE = /\bbypass\s+permissions\s+on\b/i
const CLAUDE_ACCEPT_EDITS_RE = /\baccept\s+edits\s+on\b/i
const CLAUDE_PLAN_RE = /\bplan\s+mode\s+on\b/i
const CLAUDE_AUTO_RE = /\bauto\s+mode\s+on\b/i
const CLAUDE_SET_MODEL_LINE_RE =
  /\bSet model to\s+(?:`([^`]+)`|"([^"]+)"|([^\r\n]+))/gi
const CLAUDE_SET_EFFORT_LINE_RE =
  /\b(?:Set effort(?: level)? to|Effort(?: level)? set to)\s+(off|none|minimal|extra-low|low|medium|high|xhigh|max)\b/gi
const CLAUDE_BANNER_HEADER_RE = /\bClaude Code\s+v[\d.]+/i
const CLAUDE_BANNER_META_RE =
  /^(?:Claude\s+(?:Max|Pro|Team|Enterprise|API)\b|API\s+Usage\s+Billing\b|API\s+Key\b|Anthropic\s+(?:API|Console)\b|(?:AWS\s+)?Bedrock\b|(?:Google\s+)?Vertex(?:\s+AI)?\b|(?:Microsoft\s+|Azure\s+)?Foundry\b|Organization\b|Console\b|Free\b)|\bOrganization$/i
const CLAUDE_WITH_EFFORT_RE =
  /\s+with\s+(low|medium|high|xhigh|max)\s+effort\s*$/i
const CLAUDE_CONTEXT_SUFFIX_RE = /\s*\([^)]*context\)\s*$/i
const CLAUDE_TOP_EFFORT_RE =
  /(?:^|\s)[●•○◐]\s*(low|medium|high|xhigh|max)\s*·\s*\/effort\b/i
const CLAUDE_EFFORT_HINT_RE =
  /(?:\beffort(?:\s+level)?\s*[:=]\s*|\b(low|medium|high|xhigh|max)\s+effort\b)/i

// Agy footer / mode cleaning
const AGY_TASKS_SUFFIX_RE = /\s*·\s*(?:\d+\s+tasks?\s*·\s*)?\/tasks\b.*$/i
const AGY_USAGE_SUFFIX_RE =
  /\s*(?:·\s*)?(?:[▁▂▃▄▅▆▇█]+\s*\d+%.*|\d+%\s*(?:left|used|ctx|context)\b.*|resets\s+\d+[hm]\b.*)$/i
export const AGY_EFFORT_TOKEN_RE =
  /^(extra[\s-]low|none|minimal|low|medium|high|xhigh|max)$/i

// Pi footer
const PI_FOOTER_MODEL_RE =
  /\(([^()\s]+)\)\s+([A-Za-z0-9._:/-]+)(?:\s+[•·]\s+(?:thinking\s+)?(off|minimal|low|medium|high|xhigh|max))?\s*$/i

// Vela footer & command confirmations (`packages/vela/src/cli/tui/footer.ts`, `commands/model.ts`)
const VELA_FOOTER_MODEL_RE =
  /(?:^|\s)(\(no model\)|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._:@-]+)+)\s*·\s*(off|minimal|low|medium|high|xhigh|max)(?:\s*·\s*[^·\r\n]+)?\s*$/i
export const VELA_SET_MODEL_LINE_RE =
  /\[model\]\s+Session\s+now\s+uses\s+([^\s\r\n]+)/gi
export const VELA_SET_EFFORT_LINE_RE =
  /\[thinking\]\s+Session\s+now\s+uses:\s*(off|minimal|low|medium|high|xhigh|max)\b/gi
export const VELA_UNSUPPORTED_EFFORT_RE =
  /\[thinking\]\s+((?:current\s+model|[^\s[\]]+)\s+does\s+not\s+support\s+(off|minimal|low|medium|high|xhigh|max);\s+using\s+(?:off|minimal|low|medium|high|xhigh|max)(?:\s*\([^)]*\))?)/gi

// Codex footer / mode
const CODEX_FOOTER_MODEL_RE =
  /^([A-Za-z0-9._:/-]+)\s+(none|minimal|low|medium|high|xhigh|max|ultra|persistent)\s*·/i
const CODEX_PLAN_MODE_RE = /(?:\bplan\s+mode\b|\bmode:\s*plan\b|\[plan\])/i

// Prompt regexes
export const CLAUDE_PROMPT_RE = /^\s*(❯)\s*(.*)$/
export const AGY_PROMPT_RE = /^\s*(?:[│┃]\s*)?([>❯›])\s*(.*?)(?:\s*[│┃])?$/
export const CODEX_PROMPT_RE = /^\s*(›)\s*(.*)$/

export const MODAL_OVERLAY_HINT_RE =
  /(?:↑\/↓\s*(?:to\s+)?navigate|↑↓\s*(?:to\s+)?navigate|(?:←\/→|←\s*→)\s*(?:to\s+)?(?:adjust|navigate|switch|move)|\besc\s+to\s+(?:cancel|close|exit|go back|skip)\b|\benter\s+to\s+(?:confirm|select|submit|accept)\b|\bpress\s+(?:enter|esc|a key|any key)\b|\bspace\s+to\s+toggle\b|\bselect\s+(?:a\s+)?(?:model|reasoning|an?\s+option)\b|\bsearch\s+models\b|\bfilter\s+models\b|\btype\s+to\s+(?:filter|search)\b|\bswitch\s+model\?|\brewind\b.*\bcheckpoint\b|\(reverse-i-search\)|\bbck-i-search:)/i
const PI_BOX_SELECTOR_HINT_RE =
  /\besc\b.*(?:cancel|close|back)|enter\b.*select/i

export type ParsedScreenModelState = {
  model: string | null
  modelLabel: string | null
  effort: string | null
  mode: string | null
  setModelText?: string | null
  setEffortText?: string | null
}

export type ComposerBounds = {
  bodyStart: number
  bodyEnd: number
  promptIdx: number | null
  footerStart: number
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '')
}

export function splitCleanLines(rawScreen: string): string[] {
  const lines = stripAnsi(rawScreen)
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
  while (lines.length > 0 && !lines.at(-1)!.trim()) lines.pop()
  return lines
}

export function splitRawLines(rawScreen: string): string[] {
  const lines = rawScreen.split(/\r?\n/).map((line) => line.trimEnd())
  while (lines.length > 0 && !stripAnsi(lines.at(-1)!).trim()) lines.pop()
  return lines
}

function isNumberedPromptRow(line: string): boolean {
  return /^\s*(?:[│┃]\s*)?[❯›>▸•]\s*\d+\.\s+/.test(line)
}

function isClaudeFooterLine(trimmed: string): boolean {
  if (!trimmed || DIVIDER_RE.test(trimmed)) return true
  if (MODAL_OVERLAY_HINT_RE.test(trimmed)) return false
  return (
    /\?\s+for\s+shortcuts/i.test(trimmed) ||
    /shift\+tab/i.test(trimmed) ||
    CLAUDE_ACCEPT_EDITS_RE.test(trimmed) ||
    CLAUDE_PLAN_RE.test(trimmed) ||
    CLAUDE_AUTO_RE.test(trimmed) ||
    CLAUDE_BYPASS_RE.test(trimmed) ||
    CLAUDE_EFFORT_HINT_RE.test(trimmed) ||
    /\b(?:tokens?|ctx|context)\b|\$\d|\d+%/i.test(trimmed)
  )
}

/**
 * Allow user-configured Claude Code `statusLine` rows below a closed boxed composer
 * while rejecting modals, approvals, numbered choices, prompts, and question lines.
 */
function isClaudeCustomFooterLine(trimmed: string): boolean {
  if (
    MODAL_OVERLAY_HINT_RE.test(trimmed) ||
    MODAL_CONFIRM_RE.test(trimmed) ||
    NUMBERED_OPTION_RE.test(trimmed) ||
    CLAUDE_PROMPT_RE.test(trimmed) ||
    PROMPT_QUESTION_RE.test(trimmed)
  ) {
    return false
  }
  if (trimmed.endsWith('?') && !/\?\s+for\s+shortcuts/i.test(trimmed)) {
    return false
  }
  return true
}

function isAgyFooterLine(trimmed: string): boolean {
  if (!trimmed || DIVIDER_RE.test(trimmed)) return true
  if (MODAL_OVERLAY_HINT_RE.test(trimmed)) return false
  const cleaned = trimmed
    .replace(AGY_TASKS_SUFFIX_RE, '')
    .replace(AGY_USAGE_SUFFIX_RE, '')
    .replace(/\s*·\s*$/, '')
    .trim()
  const right = cleaned.split(/\s{2,}/).at(-1) ?? ''
  const lastDot = right.split(/\s*·\s*/).at(-1) ?? ''
  if (AGY_EFFORT_TOKEN_RE.test(lastDot)) return true
  if (
    /\?\s+for\s+shortcuts|shift\+tab|\baccept[\s-]?edits\b|\bplan\s+mode\b|\bauto\s+mode\b|\bbest[\s-]?of[\s-]?n(?:\s+mode)?\b|\/tasks\b/i.test(
      trimmed,
    )
  ) {
    return true
  }
  return (
    cleaned.split(/\s{2,}/).length >= 2 &&
    !NUMBERED_OPTION_RE.test(cleaned) &&
    !/^[>❯›]/.test(cleaned)
  )
}

function isCodexFooterLine(trimmed: string): boolean {
  if (!trimmed || DIVIDER_RE.test(trimmed)) return true
  if (MODAL_OVERLAY_HINT_RE.test(trimmed)) return false
  return (
    /\?\s+for\s+shortcuts/i.test(trimmed) ||
    /shift\+tab/i.test(trimmed) ||
    CODEX_FOOTER_MODEL_RE.test(trimmed) ||
    CODEX_PLAN_MODE_RE.test(trimmed) ||
    /\bcontext\s+left\b|\d+%\s+left\b/i.test(trimmed)
  )
}

function isPiFooterLine(trimmed: string): boolean {
  if (!trimmed) return true
  if (MODAL_OVERLAY_HINT_RE.test(trimmed)) return false
  return (
    PI_FOOTER_MODEL_RE.test(trimmed) ||
    /^\s*(?:~\/|\/|[A-Za-z]:\\)/.test(trimmed) ||
    /\d+(?:\.\d+)?%\/|\$\d+\.\d+/.test(trimmed)
  )
}

function isVelaFooterLine(trimmed: string): boolean {
  if (!trimmed) return true
  if (MODAL_OVERLAY_HINT_RE.test(trimmed)) return false
  return (
    VELA_FOOTER_MODEL_RE.test(trimmed) ||
    /^\s*(?:~(?:\/|\s*·|\s|$)|\/|[A-Za-z]:\\)/.test(trimmed) ||
    /(?:↑\d|↓\d|\d+%)/.test(trimmed) ||
    /^\d+\s+background\s+tasks?\b/i.test(trimmed)
  )
}

function findBoxedPromptComposer(
  lines: readonly string[],
  promptRe: RegExp,
  isFooter: (trimmed: string) => boolean,
  isExtraBoxedFooter?: (trimmed: string) => boolean,
): ComposerBounds | null {
  let bottomDiv = -1
  let nonEmptyAfter = 0
  let usedExtraFooter = false
  for (let i = lines.length - 1; i >= 0 && nonEmptyAfter <= 6; i--) {
    const trimmed = lines[i]!.trim()
    if (!trimmed) continue
    if (BOX_DIVIDER_RE.test(trimmed)) {
      bottomDiv = i
      break
    }
    if (isFooter(trimmed)) {
      nonEmptyAfter++
      continue
    }
    if (isExtraBoxedFooter?.(trimmed)) {
      usedExtraFooter = true
      nonEmptyAfter++
      continue
    }
    break
  }

  if (bottomDiv >= 0) {
    let topDiv = -1
    for (let i = bottomDiv - 1; i >= 0; i--) {
      if (BOX_DIVIDER_RE.test(lines[i]!)) {
        topDiv = i
        break
      }
    }
    // Custom statusLine tolerance requires a complete top+bottom boxed composer above it.
    if (usedExtraFooter && topDiv < 0) return null
    const searchStart = topDiv >= 0 ? topDiv + 1 : 0
    if (
      topDiv >= 0 &&
      MODAL_OVERLAY_HINT_RE.test(lines.slice(searchStart, bottomDiv).join('\n'))
    ) {
      return null
    }
    for (let i = searchStart; i < bottomDiv; i++) {
      const line = lines[i]!
      if (promptRe.test(line) && !isNumberedPromptRow(line)) {
        if (
          topDiv >= 0 &&
          lines.slice(searchStart, i).some((above) => {
            const inner = above
              .trim()
              .replace(/^[│┃]\s*|\s*[│┃]$/g, '')
              .trim()
            return Boolean(inner && !DIVIDER_RE.test(inner))
          })
        ) {
          return null
        }
        if (MODAL_OVERLAY_HINT_RE.test(lines.slice(i, bottomDiv).join('\n'))) {
          return null
        }
        return {
          bodyStart: i,
          bodyEnd: bottomDiv - 1,
          promptIdx: i,
          footerStart: bottomDiv + 1,
        }
      }
    }
    return null
  }

  // Dividerless compact composer (e.g. `❯ \n? for shortcuts` or Codex).
  let footerStart = lines.length
  let skipped = 0
  for (let i = lines.length - 1; i >= 0 && skipped <= 5; i--) {
    const trimmed = lines[i]!.trim()
    if (!trimmed) {
      footerStart = i
      continue
    }
    if (isFooter(trimmed)) {
      footerStart = i
      skipped++
      continue
    }
    break
  }

  // Dividerless compact composer (e.g. `❯ \n? for shortcuts` or Codex) requires at least one known footer line.
  if (skipped === 0) return null

  for (let i = footerStart - 1; i >= 0; i--) {
    const line = lines[i]!
    if (BOX_DIVIDER_RE.test(line)) return null
    if (promptRe.test(line) && !isNumberedPromptRow(line)) {
      return {
        bodyStart: i,
        bodyEnd: footerStart - 1,
        promptIdx: i,
        footerStart,
      }
    }
  }
  return null
}

function findBoxedEditorComposer(
  lines: readonly string[],
  isFooter: (trimmed: string) => boolean,
): ComposerBounds | null {
  let bottomDiv = -1
  let footerLines = 0
  for (let i = lines.length - 1; i >= 0 && footerLines <= 4; i--) {
    const trimmed = lines[i]!.trim()
    if (!trimmed) continue
    if (BOX_DIVIDER_RE.test(trimmed)) {
      bottomDiv = i
      break
    }
    if (!isFooter(trimmed)) return null
    footerLines++
  }
  if (bottomDiv < 1) return null

  let topDiv = -1
  for (let i = bottomDiv - 1; i >= 0; i--) {
    if (BOX_DIVIDER_RE.test(lines[i]!)) {
      topDiv = i
      break
    }
  }
  if (topDiv < 0) return null
  const boxText = lines.slice(topDiv + 1, bottomDiv).join('\n')
  if (
    MODAL_OVERLAY_HINT_RE.test(boxText) ||
    (PI_BOX_SELECTOR_HINT_RE.test(boxText) &&
      /\(active\)|provider|Search:/i.test(boxText))
  ) {
    return null
  }
  return {
    bodyStart: topDiv + 1,
    bodyEnd: bottomDiv - 1,
    promptIdx: null,
    footerStart: bottomDiv + 1,
  }
}

/**
 * Locate the active composer box and footer boundary by scanning the full visible viewport.
 * Returns `null` when no recognizable composer anchor is present (e.g. modal overlay or overflowed draft).
 */
export function findComposerBounds(
  via: HerdrModelVia,
  cleanLines: readonly string[],
): ComposerBounds | null {
  if (cleanLines.length === 0) return null
  switch (via) {
    case 'claude':
      return findBoxedPromptComposer(
        cleanLines,
        CLAUDE_PROMPT_RE,
        isClaudeFooterLine,
        isClaudeCustomFooterLine,
      )
    case 'agy':
      return findBoxedPromptComposer(cleanLines, AGY_PROMPT_RE, isAgyFooterLine)
    case 'codex':
      return findBoxedPromptComposer(
        cleanLines,
        CODEX_PROMPT_RE,
        isCodexFooterLine,
      )
    case 'pi':
      return findBoxedEditorComposer(cleanLines, isPiFooterLine)
    case 'vela':
      return findBoxedEditorComposer(cleanLines, isVelaFooterLine)
  }
}

function trimTrailingSentence(text: string): string {
  const breakIdx = text.search(/\.(?:\s+(?=[A-Z])|\s*$)/)
  return (breakIdx >= 0 ? text.slice(0, breakIdx) : text).trim()
}

function extractSetModelTarget(rawMatch: RegExpExecArray): string | null {
  const quoted = (rawMatch[1] ?? rawMatch[2])?.trim()
  if (quoted) return quoted
  const rest = trimTrailingSentence(rawMatch[3] ?? '')
  if (!rest) return null
  const paren = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(rest)
  if (paren) {
    const head = paren[1]!.trim()
    const inner = paren[2]!.trim()
    if (
      /^(?:default|opus|sonnet|haiku)$/i.test(head) &&
      /[/-]/.test(inner) &&
      !/\s/.test(inner)
    ) {
      return inner
    }
    return head
  }
  return rest
}

export function countClaudeSetModelLines(rawScreen: string): number {
  const plain = stripAnsi(rawScreen)
  let count = 0
  CLAUDE_SET_MODEL_LINE_RE.lastIndex = 0
  while (CLAUDE_SET_MODEL_LINE_RE.exec(plain)) count++
  return count
}

export function countClaudeSetEffortLines(rawScreen: string): number {
  const plain = stripAnsi(rawScreen)
  let count = 0
  CLAUDE_SET_EFFORT_LINE_RE.lastIndex = 0
  while (CLAUDE_SET_EFFORT_LINE_RE.exec(plain)) count++
  return count
}

function stripClaudeBannerSegment(raw: string): {
  text: string
  effort: string | null
} {
  let text = raw.trim()
  let effort: string | null = null
  const effortMatch = CLAUDE_WITH_EFFORT_RE.exec(text)
  if (effortMatch?.[1]) {
    effort = effortMatch[1].toLowerCase()
    text = text.slice(0, effortMatch.index).trim()
  }
  text = text.replace(CLAUDE_CONTEXT_SUFFIX_RE, '').trim()
  return { text, effort }
}

function parseClaudeScreen(lines: readonly string[]): ParsedScreenModelState {
  const bounds = findComposerBounds('claude', lines)
  const footer = bounds ? lines.slice(bounds.footerStart) : lines.slice(-6)
  const footerText = footer.join('\n')

  let mode: string | null = null
  if (CLAUDE_BYPASS_RE.test(footerText)) mode = 'bypassPermissions'
  else if (CLAUDE_ACCEPT_EDITS_RE.test(footerText)) mode = 'acceptEdits'
  else if (CLAUDE_PLAN_RE.test(footerText)) mode = 'plan'
  else if (CLAUDE_AUTO_RE.test(footerText)) mode = 'auto'
  else if (
    bounds !== null ||
    footer.some(
      (line) =>
        /\?\s+for\s+shortcuts/i.test(line) ||
        /shift\+tab/i.test(line) ||
        BOX_DIVIDER_RE.test(line),
    )
  ) {
    mode = 'default'
  }

  const fullText = lines.join('\n')
  let setModelText: string | null = null
  CLAUDE_SET_MODEL_LINE_RE.lastIndex = 0
  for (
    let m = CLAUDE_SET_MODEL_LINE_RE.exec(fullText);
    m;
    m = CLAUDE_SET_MODEL_LINE_RE.exec(fullText)
  ) {
    const target = extractSetModelTarget(m)
    if (target) setModelText = target
  }

  let setEffortText: string | null = null
  CLAUDE_SET_EFFORT_LINE_RE.lastIndex = 0
  for (
    let m = CLAUDE_SET_EFFORT_LINE_RE.exec(fullText);
    m;
    m = CLAUDE_SET_EFFORT_LINE_RE.exec(fullText)
  ) {
    if (m[1]) setEffortText = m[1].toLowerCase()
  }

  let modelLabel: string | null = null
  let bannerEffort: string | null = null
  let effort: string | null = setEffortText

  for (let i = 0; i < Math.min(lines.length, 15); i++) {
    if (!CLAUDE_BANNER_HEADER_RE.test(lines[i]!)) continue
    for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
      const candidate = lines[j]!.replace(/^[\s│┃▐▛▜▝▘█▀▄]+/, '').trim()
      if (!candidate || DIVIDER_RE.test(candidate)) continue
      const parts = candidate
        .split(/\s*·\s*/)
        .map((p) => p.trim())
        .filter(Boolean)
      if (parts.length >= 2) {
        const firstPart = stripClaudeBannerSegment(parts[0]!)
        const first = firstPart.text
        if (firstPart.effort) bannerEffort = firstPart.effort
        if (first && !first.startsWith('/') && !first.startsWith('~')) {
          const secondPart = stripClaudeBannerSegment(parts[1]!)
          if (secondPart.effort) bannerEffort ??= secondPart.effort
          const second = secondPart.text
          // Real Claude Code dual-gateway banners use 3+ parts (`Model · Gateway · Billing/Effort`);
          // 2-part banners carry account/org/cloud-provider metadata in `parts[1]`.
          if (
            parts.length >= 3 &&
            second &&
            !CLAUDE_BANNER_META_RE.test(second) &&
            !AGY_EFFORT_TOKEN_RE.test(second)
          ) {
            modelLabel = `${first} · ${second}`
          } else {
            modelLabel = first
          }
          break
        }
      }
    }
    break
  }

  if (!effort && bounds) {
    for (
      let i = bounds.bodyStart - 1;
      i >= Math.max(0, bounds.bodyStart - 4);
      i--
    ) {
      const m = CLAUDE_TOP_EFFORT_RE.exec(lines[i]!)
      if (m?.[1]) {
        effort = m[1].toLowerCase()
        break
      }
    }
  }

  if (!effort) {
    for (let i = footer.length - 1; i >= 0; i--) {
      const line = footer[i]!
      const match = CLAUDE_EFFORT_HINT_RE.exec(line)
      if (match) {
        const direct = match[1]?.toLowerCase()
        if (direct) {
          effort = direct
          break
        }
        const afterColon =
          /\beffort(?:\s+level)?\s*[:=]\s*(low|medium|high|xhigh|max)\b/i.exec(
            line,
          )
        if (afterColon?.[1]) {
          effort = afterColon[1].toLowerCase()
          break
        }
      }
    }
  }

  if (!effort && bannerEffort) effort = bannerEffort

  return {
    model: null,
    modelLabel,
    effort,
    mode,
    setModelText,
    setEffortText,
  }
}

function normalizeAgyMode(raw: string): string | null {
  const lower = raw.trim().toLowerCase()
  if (/^accept[\s-]?edits(?:\s+mode)?$/.test(lower)) return 'accept-edits'
  if (/^plan(?:\s+mode)?$/.test(lower)) return 'plan'
  if (/^auto(?:\s+mode)?$/.test(lower)) return 'auto'
  if (/^best[\s-]?of[\s-]?n(?:\s+mode)?$/.test(lower)) return 'best-of-n'
  if (/^(?:default|normal|ask)(?:\s+mode)?$/.test(lower)) return 'default'
  return null
}

function parseAgyScreen(lines: readonly string[]): ParsedScreenModelState {
  const bounds = findComposerBounds('agy', lines)
  const footer = bounds ? lines.slice(bounds.footerStart) : lines.slice(-6)
  let modelLabel: string | null = null
  let effort: string | null = null
  let mode: string | null = null

  for (let i = footer.length - 1; i >= 0; i--) {
    let cleaned = footer[i]!.trim()
    if (!cleaned || DIVIDER_RE.test(cleaned)) continue
    cleaned = cleaned.replace(AGY_TASKS_SUFFIX_RE, '').trim()
    cleaned = cleaned.replace(AGY_USAGE_SUFFIX_RE, '').trim()
    cleaned = cleaned.replace(/\s*·\s*$/, '').trim()
    if (!cleaned) continue

    const wideParts = cleaned.split(/\s{2,}/)
    const rightSegment = wideParts.at(-1)!.trim()
    const dotParts = rightSegment
      .split(/\s*·\s*/)
      .map((part) => part.trim())
      .filter(Boolean)

    if (dotParts.length >= 2) {
      const last = dotParts.at(-1)!
      if (AGY_EFFORT_TOKEN_RE.test(last)) {
        effort = last.toLowerCase().replace(/\s+/g, '-')
        modelLabel = dotParts.at(-2)!
        if (dotParts.length >= 3) {
          mode = normalizeAgyMode(dotParts.at(-3)!) ?? 'default'
        } else {
          mode = 'default'
        }
        break
      }
      if (dotParts.length === 2) {
        const maybeMode = normalizeAgyMode(dotParts[0]!)
        if (maybeMode && !/shift\+tab|for shortcuts/i.test(dotParts[1]!)) {
          mode = maybeMode
          modelLabel = dotParts[1]!
          break
        }
      }
    } else if (
      dotParts.length === 1 &&
      wideParts.length >= 2 &&
      !/shift\+tab|for shortcuts|ctrl\+|esc\b/i.test(dotParts[0]!) &&
      !/^[>❯›]/.test(dotParts[0]!)
    ) {
      modelLabel = dotParts[0]!
      mode = 'default'
      break
    }
  }

  if (mode === null || mode === 'default') {
    for (let i = footer.length - 1; i >= 0; i--) {
      const line = footer[i]!
      if (/\baccept[\s-]?edits\b/i.test(line)) {
        mode = 'accept-edits'
        break
      }
      if (/\bplan\s+mode\b/i.test(line)) {
        mode = 'plan'
        break
      }
      if (/\bauto\s+mode\b/i.test(line)) {
        mode = 'auto'
        break
      }
      if (/\bbest[\s-]?of[\s-]?n(?:\s+mode)?\b/i.test(line)) {
        mode = 'best-of-n'
        break
      }
    }
  }

  return { model: null, modelLabel, effort, mode }
}

function parsePiScreen(lines: readonly string[]): ParsedScreenModelState {
  const bounds = findComposerBounds('pi', lines)
  const footer = bounds ? lines.slice(bounds.footerStart) : lines.slice(-6)
  for (let i = footer.length - 1; i >= 0; i--) {
    const line = footer[i]!.trim()
    if (!line || DIVIDER_RE.test(line)) continue
    const match = PI_FOOTER_MODEL_RE.exec(line)
    if (!match) continue
    const provider = match[1]!.trim()
    const rawModel = match[2]!.trim()
    const effort = match[3]?.trim().toLowerCase() ?? null
    const model = rawModel.startsWith(`${provider}/`)
      ? rawModel
      : `${provider}/${rawModel}`
    return { model, modelLabel: model, effort, mode: null }
  }
  return { model: null, modelLabel: null, effort: null, mode: null }
}

function parseCodexScreen(lines: readonly string[]): ParsedScreenModelState {
  const bounds = findComposerBounds('codex', lines)
  const footer = bounds ? lines.slice(bounds.footerStart) : lines.slice(-6)
  let model: string | null = null
  let effort: string | null = null
  let mode: string | null = null
  let sawCodexFooter = bounds !== null

  for (let i = footer.length - 1; i >= 0; i--) {
    const trimmed = footer[i]!.trim()
    if (!trimmed || DIVIDER_RE.test(trimmed)) continue
    if (
      /\?\s+for\s+shortcuts/i.test(trimmed) ||
      /\bcontext\s+left\b|\d+%\s+left\b/i.test(trimmed)
    ) {
      sawCodexFooter = true
    }
    if (CODEX_PLAN_MODE_RE.test(trimmed)) {
      mode = 'plan'
      sawCodexFooter = true
    }
    if (!model) {
      const match = CODEX_FOOTER_MODEL_RE.exec(trimmed)
      if (match && match[1]!.toLowerCase() !== 'plan') {
        const rawModel = match[1]!.trim()
        model = /^GPT-/i.test(rawModel) ? `gpt-${rawModel.slice(4)}` : rawModel
        effort = match[2]!.toLowerCase()
        sawCodexFooter = true
      }
    }
  }

  if (mode === null && sawCodexFooter) mode = 'default'
  return { model, modelLabel: model, effort, mode }
}

function parseVelaScreen(lines: readonly string[]): ParsedScreenModelState {
  const bounds = findComposerBounds('vela', lines)
  const footer = bounds ? lines.slice(bounds.footerStart) : lines.slice(-6)
  let model: string | null = null
  let effort: string | null = null

  for (let i = footer.length - 1; i >= 0; i--) {
    const line = footer[i]!.trim()
    if (!line || DIVIDER_RE.test(line)) continue
    const match = VELA_FOOTER_MODEL_RE.exec(line)
    if (!match) continue
    const rawModel = match[1]!.trim()
    model = rawModel.toLowerCase() === '(no model)' ? null : rawModel
    effort = match[2]!.trim().toLowerCase()
    break
  }

  const fullText = lines.join('\n')
  let setModelText: string | null = null
  VELA_SET_MODEL_LINE_RE.lastIndex = 0
  for (
    let m = VELA_SET_MODEL_LINE_RE.exec(fullText);
    m;
    m = VELA_SET_MODEL_LINE_RE.exec(fullText)
  ) {
    const target = m[1]?.trim()
    if (target) setModelText = target
  }

  let setEffortText: string | null = null
  VELA_SET_EFFORT_LINE_RE.lastIndex = 0
  for (
    let m = VELA_SET_EFFORT_LINE_RE.exec(fullText);
    m;
    m = VELA_SET_EFFORT_LINE_RE.exec(fullText)
  ) {
    if (m[1]) setEffortText = m[1].toLowerCase()
  }

  return {
    model,
    modelLabel: model,
    effort,
    mode: null,
    setModelText,
    setEffortText,
  }
}

export function parseModelScreen(
  via: HerdrModelVia,
  rawScreen: string,
): ParsedScreenModelState {
  const lines = splitCleanLines(rawScreen)
  switch (via) {
    case 'claude':
      return parseClaudeScreen(lines)
    case 'agy':
      return parseAgyScreen(lines)
    case 'pi':
      return parsePiScreen(lines)
    case 'codex':
      return parseCodexScreen(lines)
    case 'vela':
      return parseVelaScreen(lines)
  }
}
