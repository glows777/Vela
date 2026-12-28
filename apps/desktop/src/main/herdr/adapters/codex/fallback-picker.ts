/**
 * Quarantined Tier 2 TUI screen parser and safety helpers for OpenAI Codex CLI (`codex`).
 */

import { stripAnsi } from '../../ansi.ts'
import {
  type ComposerBounds,
  checkPromptBoxDraft,
  DIVIDER_RE,
  detectGenericOpenModal,
  findBoxedPromptComposer,
  MODAL_OVERLAY_HINT_RE,
  type ParsedScreenModelState,
} from '../fallback-screen-shared.ts'

const CODEX_FOOTER_MODEL_RE =
  /^([A-Za-z0-9._:/-]+(?:\s+[A-Za-z0-9._:/-]+)*)\s+(default|none|minimal|low|medium|high|xhigh|max|ultra|persistent)\s*·/i
const CODEX_FOOTER_NO_EFFORT_RE =
  /^([A-Za-z0-9._:/-]+)\s*·\s*(?:~\/|\/|[A-Za-z]:\\)\S*(?:\s*·.*)?$/
const CODEX_PLAN_MODE_RE = /(?:\bplan\s+mode\b|\bmode:\s*plan\b|\[plan\])/i
const CODEX_PROMPT_RE = /^\s*(›)\s*(.*)$/
const CODEX_PLACEHOLDER_RE =
  /^(?:Ask\s+Codex|Explain\s+this\s+codebase|Improve\s+documentation\s+in\s+@|Find\s+and\s+fix\s+a\s+bug\s+in\s+@|Summarize\s+recent\s+commits|Write\s+tests\s+for\s+@|Implement\s+\{feature\})/i
const CODEX_BRAILLE_SNOW_RE = /[\u2800-\u28ff]/g
const CODEX_MODEL_CHANGED_RE = /\bModel changed to\b/g
const CODEX_UNEXPECTED_ARG_RE = /\bUnexpected argument\b/gi
const CODEX_MODEL_CHANGED_DETAIL_RE =
  /\bModel changed to\s+([A-Za-z0-9._:/-]+)(?:\s+\(?(none|minimal|low|medium|high|xhigh|max|ultra|persistent)\)?\b)?/g

export function countCodexModelChangedLines(rawScreen: string): number {
  const plain = stripAnsi(rawScreen)
  let count = 0
  CODEX_MODEL_CHANGED_RE.lastIndex = 0
  while (CODEX_MODEL_CHANGED_RE.exec(plain)) count++
  return count
}

export function countCodexUnexpectedArgLines(rawScreen: string): number {
  const plain = stripAnsi(rawScreen)
  let count = 0
  CODEX_UNEXPECTED_ARG_RE.lastIndex = 0
  while (CODEX_UNEXPECTED_ARG_RE.exec(plain)) count++
  return count
}

export function parseCodexModelChangedNotice(rawScreen: string): {
  model: string
  effort: string | null
} | null {
  const plain = stripAnsi(rawScreen)
  let last: { model: string; effort: string | null } | null = null
  CODEX_MODEL_CHANGED_DETAIL_RE.lastIndex = 0
  for (
    let match = CODEX_MODEL_CHANGED_DETAIL_RE.exec(plain);
    match;
    match = CODEX_MODEL_CHANGED_DETAIL_RE.exec(plain)
  ) {
    const model = match[1]?.trim()
    if (!model) continue
    last = {
      model,
      effort: match[2] ? match[2].toLowerCase() : null,
    }
  }
  return last
}

function stripCodexBrailleSnow(line: string): string {
  return line.replace(CODEX_BRAILLE_SNOW_RE, ' ')
}

function isCodexModelFooterLine(trimmed: string): boolean {
  return (
    CODEX_FOOTER_MODEL_RE.test(trimmed) ||
    CODEX_FOOTER_NO_EFFORT_RE.test(trimmed)
  )
}

function isCodexFooterLine(trimmed: string): boolean {
  const clean = stripCodexBrailleSnow(trimmed).trim()
  if (!clean || DIVIDER_RE.test(clean)) return true
  if (MODAL_OVERLAY_HINT_RE.test(clean)) return false
  return (
    /\?\s+for\s+shortcuts/i.test(clean) ||
    /shift\+tab/i.test(clean) ||
    isCodexModelFooterLine(clean) ||
    CODEX_PLAN_MODE_RE.test(clean) ||
    /\bcontext\s+left\b|\d+%\s+left\b/i.test(clean)
  )
}

export function findCodexComposerBounds(
  cleanLines: readonly string[],
): ComposerBounds | null {
  const bounds = findBoxedPromptComposer(
    cleanLines,
    CODEX_PROMPT_RE,
    isCodexFooterLine,
  )
  if (!bounds || bounds.bodyEnd + 1 !== bounds.footerStart) return bounds
  // Allow at most one model status row in an unboxed footer so path-like or
  // model-like composer continuations above the real model footer stay in the draft body.
  let seenModelFooter = false
  for (let i = cleanLines.length - 1; i >= bounds.footerStart; i--) {
    const clean = stripCodexBrailleSnow(cleanLines[i]!).trim()
    if (!clean || !isCodexModelFooterLine(clean)) continue
    if (seenModelFooter) {
      return { ...bounds, bodyEnd: i, footerStart: i + 1 }
    }
    seenModelFooter = true
  }
  return bounds
}

export function parseCodexScreen(
  lines: readonly string[],
): ParsedScreenModelState {
  const bounds = findCodexComposerBounds(lines)
  const footer = bounds ? lines.slice(bounds.footerStart) : lines.slice(-6)
  let model: string | null = null
  let effort: string | null = null
  let mode: string | null = null
  let sawCodexFooter = bounds !== null

  for (let i = footer.length - 1; i >= 0; i--) {
    const trimmed = stripCodexBrailleSnow(footer[i]!).trim()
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
        const rawEffort = match[2]!.toLowerCase()
        model = /^GPT-/i.test(rawModel) ? `gpt-${rawModel.slice(4)}` : rawModel
        effort = rawEffort === 'default' ? null : rawEffort
        sawCodexFooter = true
      } else {
        const noEffort = CODEX_FOOTER_NO_EFFORT_RE.exec(trimmed)
        if (noEffort && noEffort[1]!.toLowerCase() !== 'plan') {
          const rawModel = noEffort[1]!.trim()
          model = /^GPT-/i.test(rawModel)
            ? `gpt-${rawModel.slice(4)}`
            : rawModel
          sawCodexFooter = true
        }
      }
    }
  }

  if (mode === null && sawCodexFooter) mode = 'default'
  const notice = parseCodexModelChangedNotice(lines.join('\n'))
  return {
    model,
    modelLabel: model,
    effort,
    mode,
    ...(notice
      ? { setModelText: notice.model, setEffortText: notice.effort }
      : {}),
  }
}

export function detectCodexOpenModal(cleanLines: readonly string[]): boolean {
  return detectGenericOpenModal(cleanLines, findCodexComposerBounds(cleanLines))
}

export function hasCodexComposerDraft(
  cleanLines: readonly string[],
  rawLines: readonly string[],
  bounds: ComposerBounds,
): boolean {
  // Strip decorative Braille snowfall (`codex-cli 0.180.0`) rendered across idle composer cells
  // so placeholder text and empty continuation rows are not mistaken for user drafts.
  return checkPromptBoxDraft(
    cleanLines.map(stripCodexBrailleSnow),
    rawLines.map(stripCodexBrailleSnow),
    bounds,
    CODEX_PROMPT_RE,
    CODEX_PLACEHOLDER_RE,
  )
}
