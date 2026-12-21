/**
 * Quarantined Tier 2 TUI screen parser and `Switch model?` / `shift+tab` picker
 * fallback for Claude Code (`claude`).
 */

import { stripAnsi } from '../../ansi.ts'
import {
  AGY_EFFORT_TOKEN_RE,
  BOX_DIVIDER_RE,
  type ComposerBounds,
  checkPromptBoxDraft,
  DIVIDER_RE,
  detectGenericOpenModal,
  findBoxedPromptComposer,
  MODAL_CONFIRM_RE,
  MODAL_FOOTER_LINE_RE,
  MODAL_OVERLAY_HINT_RE,
  NUMBERED_OPTION_RE,
  type ParsedScreenModelState,
  PROMPT_QUESTION_RE,
  splitCleanLines,
} from '../fallback-screen-shared.ts'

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
const CLAUDE_PROMPT_RE = /^\s*(❯)\s*(.*)$/
const CLAUDE_PLACEHOLDER_RE =
  /^(?:Try\s+".*"|Ask\s+anything\.\.\.|Type\s+a\s+message\.\.\.)$/i

const CLAUDE_SWITCH_HEADING_RE = /\bSwitch model\?/i
const CLAUDE_SWITCH_YES_RE =
  /^\s*([❯›>▸•])?\s*1\.\s+Yes,\s+switch\s+to\s+(.+?)\s*$/i
const CLAUDE_SWITCH_NO_RE =
  /^\s*([❯›>▸•])?\s*2\.\s+No,\s+(?:go\s+back|keep|cancel)/i

export type ClaudeSwitchConfirmDialog = {
  confirmLabel: string
  yesSelected: boolean
  noSelected: boolean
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

export function findClaudeComposerBounds(
  cleanLines: readonly string[],
): ComposerBounds | null {
  return findBoxedPromptComposer(
    cleanLines,
    CLAUDE_PROMPT_RE,
    isClaudeFooterLine,
    isClaudeCustomFooterLine,
  )
}

function trimTrailingSentence(text: string): string {
  const breakIdx = text.search(/\.(?:\s+(?=[A-Z])|\s*$)/)
  return (breakIdx >= 0 ? text.slice(0, breakIdx) : text).trim()
}

export function extractClaudeSetModelTarget(
  rawMatch: RegExpExecArray,
): string | null {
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

export function parseClaudeScreen(
  lines: readonly string[],
): ParsedScreenModelState {
  const bounds = findClaudeComposerBounds(lines)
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
    const target = extractClaudeSetModelTarget(m)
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

export function parseClaudeSwitchConfirmDialog(
  rawScreen: string,
): ClaudeSwitchConfirmDialog | null {
  const lines = splitCleanLines(rawScreen)
  let headingIdx = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (CLAUDE_SWITCH_HEADING_RE.test(lines[i]!)) {
      headingIdx = i
      break
    }
  }
  if (headingIdx < 0) return null

  let confirmLabel: string | null = null
  let yesIdx = -1
  let noIdx = -1
  let yesSelected = false
  let noSelected = false

  for (
    let i = headingIdx + 1;
    i < Math.min(lines.length, headingIdx + 16);
    i++
  ) {
    const line = lines[i]!
    const yesMatch = CLAUDE_SWITCH_YES_RE.exec(line)
    if (yesMatch && yesIdx < 0) {
      yesIdx = i
      confirmLabel = yesMatch[2]!.trim()
      if (yesMatch[1]) yesSelected = true
      continue
    }
    const noMatch = CLAUDE_SWITCH_NO_RE.exec(line)
    if (noMatch && yesIdx >= 0 && noIdx < 0) {
      noIdx = i
      if (noMatch[1]) noSelected = true
      break
    }
  }

  if (!confirmLabel || yesIdx < 0 || noIdx < 0) return null
  if (yesSelected === noSelected) return null

  for (let i = noIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (!trimmed || DIVIDER_RE.test(trimmed)) continue
    if (MODAL_FOOTER_LINE_RE.test(trimmed)) continue
    return null
  }

  return { confirmLabel, yesSelected, noSelected }
}

export function detectClaudeOpenModal(
  cleanLines: readonly string[],
  rawScreen: string,
): boolean {
  if (parseClaudeSwitchConfirmDialog(rawScreen) !== null) return true
  return detectGenericOpenModal(
    cleanLines,
    findClaudeComposerBounds(cleanLines),
  )
}

export function hasClaudeComposerDraft(
  cleanLines: readonly string[],
  rawLines: readonly string[],
  bounds: ComposerBounds,
): boolean {
  return checkPromptBoxDraft(
    cleanLines,
    rawLines,
    bounds,
    CLAUDE_PROMPT_RE,
    CLAUDE_PLACEHOLDER_RE,
  )
}
