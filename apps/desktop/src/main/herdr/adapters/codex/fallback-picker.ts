/**
 * Quarantined Tier 2 TUI screen parser and safety helpers for OpenAI Codex CLI (`codex`).
 */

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
  /^([A-Za-z0-9._:/-]+)\s+(none|minimal|low|medium|high|xhigh|max|ultra|persistent)\s*·/i
const CODEX_PLAN_MODE_RE = /(?:\bplan\s+mode\b|\bmode:\s*plan\b|\[plan\])/i
const CODEX_PROMPT_RE = /^\s*(›)\s*(.*)$/
const CODEX_PLACEHOLDER_RE =
  /^(?:Ask\s+Codex|Explain\s+this\s+codebase|Improve\s+documentation\s+in\s+@|Find\s+and\s+fix\s+a\s+bug\s+in\s+@|Summarize\s+recent\s+commits|Write\s+tests\s+for\s+@|Implement\s+\{feature\})/i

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

export function findCodexComposerBounds(
  cleanLines: readonly string[],
): ComposerBounds | null {
  return findBoxedPromptComposer(cleanLines, CODEX_PROMPT_RE, isCodexFooterLine)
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

export function detectCodexOpenModal(cleanLines: readonly string[]): boolean {
  return detectGenericOpenModal(cleanLines, findCodexComposerBounds(cleanLines))
}

export function hasCodexComposerDraft(
  cleanLines: readonly string[],
  rawLines: readonly string[],
  bounds: ComposerBounds,
): boolean {
  return checkPromptBoxDraft(
    cleanLines,
    rawLines,
    bounds,
    CODEX_PROMPT_RE,
    CODEX_PLACEHOLDER_RE,
  )
}
