/**
 * Quarantined Tier 2 TUI screen parser and mode/model safety helpers for Antigravity (`agy`).
 */

import {
  AGY_EFFORT_TOKEN_RE,
  type ComposerBounds,
  checkPromptBoxDraft,
  DIVIDER_RE,
  detectGenericOpenModal,
  findBoxedPromptComposer,
  MODAL_OVERLAY_HINT_RE,
  NUMBERED_OPTION_RE,
  type ParsedScreenModelState,
} from '../fallback-screen-shared.ts'

const AGY_TASKS_SUFFIX_RE = /\s*·\s*(?:\d+\s+tasks?\s*·\s*)?\/tasks\b.*$/i
const AGY_USAGE_SUFFIX_RE =
  /\s*(?:·\s*)?(?:[▁▂▃▄▅▆▇█]+\s*\d+%.*|\d+%\s*(?:left|used|ctx|context)\b.*|resets\s+\d+[hm]\b.*)$/i
const AGY_PROMPT_RE = /^\s*(?:[│┃]\s*)?([>❯›])\s*(.*?)(?:\s*[│┃])?$/
const AGY_PLACEHOLDER_RE =
  /^(?:Ask\s+anything|Type\s+(?:a\s+|your\s+)?message|Describe\s+a\s+task|Message\s+Antigravity|Press\s+\/|What\s+would\s+you\s+like\s+to|shift\+tab\s+to\s+(?:cycle|switch)|(?:plan|auto|accept[\s-]edits|best[\s-]of[\s-]n)\s+mode\s*[:—–-])/i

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

export function findAgyComposerBounds(
  cleanLines: readonly string[],
): ComposerBounds | null {
  return findBoxedPromptComposer(cleanLines, AGY_PROMPT_RE, isAgyFooterLine)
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

export function parseAgyScreen(
  lines: readonly string[],
): ParsedScreenModelState {
  const bounds = findAgyComposerBounds(lines)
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

export function detectAgyOpenModal(cleanLines: readonly string[]): boolean {
  return detectGenericOpenModal(cleanLines, findAgyComposerBounds(cleanLines))
}

export function hasAgyComposerDraft(
  cleanLines: readonly string[],
  rawLines: readonly string[],
  bounds: ComposerBounds,
): boolean {
  return checkPromptBoxDraft(
    cleanLines,
    rawLines,
    bounds,
    AGY_PROMPT_RE,
    AGY_PLACEHOLDER_RE,
  )
}
