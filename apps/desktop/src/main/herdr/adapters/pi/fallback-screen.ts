/**
 * Quarantined Tier 2 TUI screen parser, catalog parser, model matcher, and
 * model-control descriptor for `pi`, backed by `PreparedScreen`.
 */

import type { HerdrModelChoice } from '../../../../shared/herdr.ts'
import { stripAnsi } from '../../ansi.ts'
import {
  type PreparedScreen,
  prepareScreen,
} from '../../screen-state/prepared.ts'
import {
  type ComposerBounds,
  DIVIDER_RE,
  detectBoxedModelSelector,
  type EngineModelDescriptor,
  findComposerBox,
  footerLinesOf,
  MODAL_OVERLAY_HINT_RE,
  makeEngineScreenDescriptor,
  type ParsedScreenModelState,
} from '../fallback-screen-shared.ts'

const PI_FOOTER_MODEL_RE =
  /\(([^()\s]+)\)\s+([A-Za-z0-9._:/-]+)(?:\s+[•·]\s+(?:thinking\s+)?(off|minimal|low|medium|high|xhigh|max))?\s*$/i
const PI_PLACEHOLDER_RE = /^(?:Type\s+a\s+message|Ask\s+anything)/i
const PI_TABLE_HEADER_RE = /^provider\s+model\s+context\b/i
const PI_THINKING_EFFORTS = 'off minimal low medium high xhigh max'.split(' ')

const isPiFooterLine = (t: string) =>
  !t ||
  (!MODAL_OVERLAY_HINT_RE.test(t) &&
    (PI_FOOTER_MODEL_RE.test(t) ||
      /^\s*(?:~\/|\/|[A-Za-z]:\\)/.test(t) ||
      /\d+(?:\.\d+)?%\/|\$\d+\.\d+/.test(t)))

function parsePiScreen(
  prepared: PreparedScreen,
  bounds: ComposerBounds | null,
): ParsedScreenModelState {
  for (const raw of [...footerLinesOf(prepared, bounds)].reverse()) {
    const line = raw.trim()
    if (!line || DIVIDER_RE.test(line)) continue
    const m = PI_FOOTER_MODEL_RE.exec(line)
    if (!m) continue
    const [provider, rawModel] = [m[1]!.trim(), m[2]!.trim()]
    const model = rawModel.startsWith(`${provider}/`)
      ? rawModel
      : `${provider}/${rawModel}`
    return {
      model,
      modelLabel: model,
      effort: m[3]?.trim().toLowerCase() ?? null,
      mode: null,
    }
  }
  return { model: null, modelLabel: null, effort: null, mode: null }
}

const detectPiModelSelectorOn = (p: PreparedScreen) =>
  detectBoxedModelSelector(p, (s) => piScreenDescriptor.findComposerBounds(s))

export const detectPiModelSelector = (raw: string) =>
  detectPiModelSelectorOn(prepareScreen(raw))

export const piScreenDescriptor = makeEngineScreenDescriptor({
  cacheKey: 'pi',
  findComposerBounds: (lines) =>
    findComposerBox(lines, { isFooter: isPiFooterLine }),
  parseScreen: parsePiScreen,
  extraOpenModal: detectPiModelSelectorOn,
  placeholderRe: PI_PLACEHOLDER_RE,
})

export function parsePiModels(stdout: string): HerdrModelChoice[] {
  let headerFound = false
  let thinkingCol = 4
  const seen = new Set<string>()
  const out: HerdrModelChoice[] = []
  for (const rawLine of stripAnsi(stdout, 'basic').split(/\r?\n/)) {
    const t = rawLine.trim()
    if (!t) continue
    if (!headerFound) {
      if (PI_TABLE_HEADER_RE.test(t)) {
        headerFound = true
        const idx = t.toLowerCase().split(/\s+/).indexOf('thinking')
        if (idx >= 2) thinkingCol = idx
      }
      continue
    }
    const cols = t.split(/\s+/)
    const th = cols[thinkingCol]?.toLowerCase()
    if (th !== 'yes' && th !== 'no' && th !== '-') continue
    const id = `${cols[0]!}/${cols[1]!}`
    if (seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      label: id,
      efforts: th === 'no' ? [] : [...PI_THINKING_EFFORTS],
    })
  }
  return out
}

const resolvePiModelId = (
  raw: string | null | undefined,
  models: readonly HerdrModelChoice[],
) => {
  const t = raw?.trim()
  return t
    ? (models.find((m) => m.id.toLowerCase() === t.toLowerCase())?.id ?? t)
    : null
}

/** Shared Pi/Vela model-control descriptor factory. */
export function makePiLineageModelDescriptor(
  bin: 'pi' | 'vela',
  overrides: Partial<EngineModelDescriptor> & {
    minEffortsForLive: 1 | 2
    fallbackToSetNotices?: boolean
  },
): EngineModelDescriptor {
  const { fallbackToSetNotices = false, ...rest } = overrides
  return {
    catalog: {
      kind: 'cli',
      argv: [bin, '--list-models'],
      parseModels: parsePiModels,
      ...(bin === 'vela' ? { preferLocalCallback: true as const } : {}),
    },
    persistsDefault: false,
    fallbackToFirstModelEfforts: true,
    modes: [],
    usesTranscriptMetaForApply: true,
    effortCommandPrefix: '/thinking',
    resolveModelId: resolvePiModelId,
    resolveCurrentState({ parsed, meta, models }) {
      const screenModel = resolvePiModelId(parsed.model, models)
      const exact =
        screenModel !== null &&
        models.some((m) => m.id.toLowerCase() === screenModel.toLowerCase())
      return {
        model: exact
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
    },
    ...rest,
  }
}

export const piModelDescriptor = makePiLineageModelDescriptor('pi', {
  minEffortsForLive: 1,
  detectSelectorOnModel: detectPiModelSelector,
})
