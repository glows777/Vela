/**
 * Quarantined Tier 2 TUI screen parser, catalog parser, model matcher, and
 * model-control descriptor for `pi`.
 */

import type { HerdrModelChoice } from '../../../../shared/herdr.ts'
import { stripAnsi } from '../../ansi.ts'
import {
  DIVIDER_RE,
  detectBoxedModelSelector,
  type EngineModelDescriptor,
  findBoxedEditorComposer,
  MODAL_OVERLAY_HINT_RE,
  makeBoxedEditorScreen,
  type ParsedScreenModelState,
} from '../fallback-screen-shared.ts'

const PI_FOOTER_MODEL_RE =
  /\(([^()\s]+)\)\s+([A-Za-z0-9._:/-]+)(?:\s+[•·]\s+(?:thinking\s+)?(off|minimal|low|medium|high|xhigh|max))?\s*$/i
const PI_PLACEHOLDER_RE = /^(?:Type\s+a\s+message|Ask\s+anything)/i
const PI_TABLE_HEADER_RE = /^provider\s+model\s+context\b/i
const PI_THINKING_EFFORTS: readonly string[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

function isPiFooterLine(trimmed: string): boolean {
  if (!trimmed) return true
  if (MODAL_OVERLAY_HINT_RE.test(trimmed)) return false
  return (
    PI_FOOTER_MODEL_RE.test(trimmed) ||
    /^\s*(?:~\/|\/|[A-Za-z]:\\)/.test(trimmed) ||
    /\d+(?:\.\d+)?%\/|\$\d+\.\d+/.test(trimmed)
  )
}

const findPiComposerBounds = (cleanLines: readonly string[]) =>
  findBoxedEditorComposer(cleanLines, isPiFooterLine)

function parsePiScreen(lines: readonly string[]): ParsedScreenModelState {
  const bounds = findPiComposerBounds(lines)
  const footer = bounds ? lines.slice(bounds.footerStart) : lines.slice(-6)
  for (let i = footer.length - 1; i >= 0; i--) {
    const line = footer[i]!.trim()
    if (!line || DIVIDER_RE.test(line)) continue
    const match = PI_FOOTER_MODEL_RE.exec(line)
    if (!match) continue
    const provider = match[1]!.trim()
    const rawModel = match[2]!.trim()
    const model = rawModel.startsWith(`${provider}/`)
      ? rawModel
      : `${provider}/${rawModel}`
    return {
      model,
      modelLabel: model,
      effort: match[3]?.trim().toLowerCase() ?? null,
      mode: null,
    }
  }
  return { model: null, modelLabel: null, effort: null, mode: null }
}

export const detectPiModelSelector = (rawScreen: string): boolean =>
  detectBoxedModelSelector(rawScreen, findPiComposerBounds)

export const piScreenDescriptor = makeBoxedEditorScreen({
  findComposerBounds: findPiComposerBounds,
  parseScreen: parsePiScreen,
  detectSelector: detectPiModelSelector,
  placeholderRe: PI_PLACEHOLDER_RE,
})

// --- Shared tabular catalog parser & matcher (reused by `vela`) ---

export function parsePiModels(stdout: string): HerdrModelChoice[] {
  let headerFound = false
  let thinkingCol = 4
  const seen = new Set<string>()
  const out: HerdrModelChoice[] = []
  for (const rawLine of stripAnsi(stdout, 'basic').split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (!headerFound) {
      if (PI_TABLE_HEADER_RE.test(trimmed)) {
        headerFound = true
        const idx = trimmed.toLowerCase().split(/\s+/).indexOf('thinking')
        if (idx >= 2) thinkingCol = idx
      }
      continue
    }
    const cols = trimmed.split(/\s+/)
    if (cols.length <= thinkingCol) continue
    const thinking = cols[thinkingCol]!.toLowerCase()
    if (thinking !== 'yes' && thinking !== 'no' && thinking !== '-') continue
    const id = `${cols[0]!}/${cols[1]!}`
    if (seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      label: id,
      efforts: thinking === 'no' ? [] : [...PI_THINKING_EFFORTS],
    })
  }
  return out
}

export function resolvePiModelId(
  raw: string | null | undefined,
  models: readonly HerdrModelChoice[],
): string | null {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  return (
    models.find((m) => m.id.toLowerCase() === trimmed.toLowerCase())?.id ??
    trimmed
  )
}

export function resolvePiLikeCurrentState(
  parsed: ParsedScreenModelState,
  meta: { model?: string; effort?: string } | null,
  models: readonly HerdrModelChoice[],
  fallbackToSetNotices = false,
): { model: string | null; effort: string | null; mode: null } {
  const screenModel = resolvePiModelId(parsed.model, models)
  const screenExact =
    screenModel !== null &&
    models.some((m) => m.id.toLowerCase() === screenModel.toLowerCase())
  return {
    model: screenExact
      ? screenModel
      : (resolvePiModelId(meta?.model, models) ??
        screenModel ??
        (fallbackToSetNotices
          ? resolvePiModelId(parsed.setModelText, models)
          : null)),
    effort:
      parsed.effort ??
      meta?.effort ??
      (fallbackToSetNotices ? (parsed.setEffortText ?? null) : null),
    mode: null,
  }
}

export const piModelDescriptor: EngineModelDescriptor = {
  catalog: {
    kind: 'cli',
    argv: ['pi', '--list-models'],
    parseModels: parsePiModels,
  },
  persistsDefault: false,
  minEffortsForLive: 1,
  fallbackToFirstModelEfforts: true,
  modes: [],
  usesTranscriptMetaForApply: true,
  effortCommandPrefix: '/thinking',
  resolveModelId: resolvePiModelId,
  resolveCurrentState: ({ parsed, meta, models }) =>
    resolvePiLikeCurrentState(parsed, meta, models),
  detectSelectorOnModel: detectPiModelSelector,
}
