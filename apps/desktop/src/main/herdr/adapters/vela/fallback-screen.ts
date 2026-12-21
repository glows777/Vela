/**
 * Quarantined Tier 2 TUI screen parser and slash-confirmation fallback for `vela`.
 */

import { stripAnsi } from '../../ansi.ts'
import {
  type ComposerBounds,
  checkBoxedEditorDraft,
  DIVIDER_RE,
  detectGenericOpenModal,
  findBoxedEditorComposer,
  MODAL_OVERLAY_HINT_RE,
  type ParsedScreenModelState,
  PI_SELECTOR_HINT_RE,
  PI_SELECTOR_NAV_RE,
  splitCleanLines,
} from '../fallback-screen-shared.ts'

const VELA_FOOTER_MODEL_RE =
  /(?:^|\s)(\(no model\)|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._:@-]+)+)\s*·\s*(off|minimal|low|medium|high|xhigh|max)(?:\s*·\s*[^·\r\n]+)?\s*$/i
const VELA_SET_MODEL_LINE_RE =
  /\[model\]\s+Session\s+now\s+uses\s+([^\s\r\n]+)/gi
const VELA_SET_EFFORT_LINE_RE =
  /\[thinking\]\s+Session\s+now\s+uses:\s*(off|minimal|low|medium|high|xhigh|max)\b/gi
const VELA_UNSUPPORTED_EFFORT_RE =
  /\[thinking\]\s+((?:current\s+model|[^\s[\]]+)\s+does\s+not\s+support\s+(off|minimal|low|medium|high|xhigh|max);\s+using\s+(?:off|minimal|low|medium|high|xhigh|max)(?:\s*\([^)]*\))?)/gi
const VELA_SEARCH_SELECT_RE = /^\s*(?:>\s*)?Search:\s*/m
const VELA_PLACEHOLDER_RE = /^(?:Type\s+a\s+message|Ask\s+anything)/i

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

export function findVelaComposerBounds(
  cleanLines: readonly string[],
): ComposerBounds | null {
  return findBoxedEditorComposer(cleanLines, isVelaFooterLine)
}

export function parseVelaScreen(
  lines: readonly string[],
): ParsedScreenModelState {
  const bounds = findVelaComposerBounds(lines)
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

export function detectVelaModelSelector(rawScreen: string): boolean {
  const lines = splitCleanLines(rawScreen)
  if (lines.length === 0) return false
  const bounds = findVelaComposerBounds(lines)
  const region = bounds ? lines.slice(bounds.footerStart) : lines.slice(-20)
  const text = region.join('\n')
  if (VELA_SEARCH_SELECT_RE.test(text)) return true
  if (PI_SELECTOR_NAV_RE.test(text)) return true
  if (PI_SELECTOR_HINT_RE.test(text) && /\(active\)|provider|✓/i.test(text)) {
    return true
  }
  return false
}

export function detectVelaOpenModal(
  cleanLines: readonly string[],
  rawScreen: string,
): boolean {
  if (detectVelaModelSelector(rawScreen)) return true
  return detectGenericOpenModal(cleanLines, findVelaComposerBounds(cleanLines))
}

export function hasVelaComposerDraft(
  cleanLines: readonly string[],
  rawLines: readonly string[],
  bounds: ComposerBounds,
): boolean {
  return checkBoxedEditorDraft(
    cleanLines,
    rawLines,
    bounds,
    VELA_PLACEHOLDER_RE,
  )
}

export function countVelaSetModelLines(rawScreen: string): number {
  const plain = stripAnsi(rawScreen)
  let count = 0
  VELA_SET_MODEL_LINE_RE.lastIndex = 0
  while (VELA_SET_MODEL_LINE_RE.exec(plain)) count++
  return count
}

export function countVelaSetEffortLines(rawScreen: string): number {
  const plain = stripAnsi(rawScreen)
  let count = 0
  VELA_SET_EFFORT_LINE_RE.lastIndex = 0
  while (VELA_SET_EFFORT_LINE_RE.exec(plain)) count++
  return count
}

export function readVelaUnsupportedEffortLines(rawScreen: string): {
  count: number
  lastMessage: string | null
  lastTarget: string | null
} {
  const plain = stripAnsi(rawScreen)
  let count = 0
  let lastMessage: string | null = null
  let lastTarget: string | null = null
  VELA_UNSUPPORTED_EFFORT_RE.lastIndex = 0
  for (
    let m = VELA_UNSUPPORTED_EFFORT_RE.exec(plain);
    m;
    m = VELA_UNSUPPORTED_EFFORT_RE.exec(plain)
  ) {
    count++
    lastMessage = m[1]?.replace(/\s+/g, ' ').trim() ?? null
    lastTarget = m[2]?.toLowerCase() ?? null
  }
  return { count, lastMessage, lastTarget }
}
