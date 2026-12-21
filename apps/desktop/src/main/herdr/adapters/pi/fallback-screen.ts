/**
 * Quarantined Tier 2 TUI screen parser and selector guard for `pi`.
 */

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

const PI_FOOTER_MODEL_RE =
  /\(([^()\s]+)\)\s+([A-Za-z0-9._:/-]+)(?:\s+[•·]\s+(?:thinking\s+)?(off|minimal|low|medium|high|xhigh|max))?\s*$/i
const PI_PLACEHOLDER_RE = /^(?:Type\s+a\s+message|Ask\s+anything)/i

function isPiFooterLine(trimmed: string): boolean {
  if (!trimmed) return true
  if (MODAL_OVERLAY_HINT_RE.test(trimmed)) return false
  return (
    PI_FOOTER_MODEL_RE.test(trimmed) ||
    /^\s*(?:~\/|\/|[A-Za-z]:\\)/.test(trimmed) ||
    /\d+(?:\.\d+)?%\/|\$\d+\.\d+/.test(trimmed)
  )
}

export function findPiComposerBounds(
  cleanLines: readonly string[],
): ComposerBounds | null {
  return findBoxedEditorComposer(cleanLines, isPiFooterLine)
}

export function parsePiScreen(
  lines: readonly string[],
): ParsedScreenModelState {
  const bounds = findPiComposerBounds(lines)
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

export function detectPiModelSelector(rawScreen: string): boolean {
  const lines = splitCleanLines(rawScreen)
  if (lines.length === 0) return false
  const bounds = findPiComposerBounds(lines)
  const region = bounds ? lines.slice(bounds.footerStart) : lines.slice(-20)
  const text = region.join('\n')
  if (PI_SELECTOR_NAV_RE.test(text)) return true
  if (PI_SELECTOR_HINT_RE.test(text) && /\(active\)|provider/i.test(text)) {
    return true
  }
  return false
}

export function detectPiOpenModal(
  cleanLines: readonly string[],
  rawScreen: string,
): boolean {
  if (detectPiModelSelector(rawScreen)) return true
  return detectGenericOpenModal(cleanLines, findPiComposerBounds(cleanLines))
}

export function hasPiComposerDraft(
  cleanLines: readonly string[],
  rawLines: readonly string[],
  bounds: ComposerBounds,
): boolean {
  return checkBoxedEditorDraft(cleanLines, rawLines, bounds, PI_PLACEHOLDER_RE)
}
