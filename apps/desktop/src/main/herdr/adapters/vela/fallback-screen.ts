/**
 * Quarantined Tier 2 TUI screen parser and slash-confirmation model-control
 * descriptor for `vela`, backed by `PreparedScreen`.
 */

import {
  type PreparedScreen,
  prepareScreen,
} from '../../screen-state/prepared.ts'
import {
  type ComposerBounds,
  countStyledMatches,
  DIVIDER_RE,
  detectBoxedModelSelector,
  findComposerBox,
  findLastRegexMatch,
  footerLinesOf,
  MODAL_OVERLAY_HINT_RE,
  makeEngineScreenDescriptor,
  type ParsedScreenModelState,
} from '../fallback-screen-shared.ts'
import { makePiLineageModelDescriptor } from '../pi/fallback-screen.ts'

const VELA_FOOTER_MODEL_RE =
  /(?:^|\s)(\(no model\)|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._:@-]+)+)\s*·\s*(off|minimal|low|medium|high|xhigh|max)(?:\s*·\s*[^·\r\n]+)?\s*$/i
const VELA_SET_MODEL_RE = /\[model\]\s+Session\s+now\s+uses\s+([^\s\r\n]+)/gi
const VELA_SET_EFFORT_RE =
  /\[thinking\]\s+Session\s+now\s+uses:\s*(off|minimal|low|medium|high|xhigh|max)\b/gi
const VELA_UNSUPPORTED_EFFORT_RE =
  /\[thinking\]\s+((?:current\s+model|[^\s[\]]+)\s+does\s+not\s+support\s+(off|minimal|low|medium|high|xhigh|max);\s+using\s+(?:off|minimal|low|medium|high|xhigh|max)(?:\s*\([^)]*\))?)/gi
const VELA_SEARCH_SELECT_RE = /^\s*(?:>\s*)?Search:\s*/m
const VELA_PLACEHOLDER_RE = /^(?:Type\s+a\s+message|Ask\s+anything)/i

const isVelaFooterLine = (t: string) =>
  !t ||
  (!MODAL_OVERLAY_HINT_RE.test(t) &&
    (VELA_FOOTER_MODEL_RE.test(t) ||
      /^\s*(?:~(?:\/|\s*·|\s|$)|\/|[A-Za-z]:\\)/.test(t) ||
      /(?:↑\d|↓\d|\d+%)/.test(t) ||
      /^\d+\s+background\s+tasks?\b/i.test(t)))

function parseVelaScreen(
  prepared: PreparedScreen,
  bounds: ComposerBounds | null,
): ParsedScreenModelState {
  let model: string | null = null
  let effort: string | null = null
  for (const raw of [...footerLinesOf(prepared, bounds)].reverse()) {
    const line = raw.trim()
    if (!line || DIVIDER_RE.test(line)) continue
    const m = VELA_FOOTER_MODEL_RE.exec(line)
    if (!m) continue
    const rawModel = m[1]!.trim()
    model = rawModel.toLowerCase() === '(no model)' ? null : rawModel
    effort = m[2]!.trim().toLowerCase()
    break
  }
  return {
    model,
    modelLabel: model,
    effort,
    mode: null,
    setModelText: findLastRegexMatch(
      prepared.styledText,
      VELA_SET_MODEL_RE,
      (m) => m[1]?.trim() || null,
    ),
    setEffortText: findLastRegexMatch(
      prepared.styledText,
      VELA_SET_EFFORT_RE,
      (m) => m[1]?.toLowerCase() ?? null,
    ),
  }
}

const detectVelaModelSelectorOn = (p: PreparedScreen) =>
  detectBoxedModelSelector(
    p,
    (s) => velaScreenDescriptor.findComposerBounds(s),
    VELA_SEARCH_SELECT_RE,
    /\(active\)|provider|✓/i,
  )

export const detectVelaModelSelector = (raw: string) =>
  detectVelaModelSelectorOn(prepareScreen(raw))
export const countVelaSetModelLines = (raw: string) =>
  countStyledMatches(raw, VELA_SET_MODEL_RE)
export const countVelaSetEffortLines = (raw: string) =>
  countStyledMatches(raw, VELA_SET_EFFORT_RE)

export function readVelaUnsupportedEffortLines(rawScreen: string) {
  let count = 0
  let lastMessage: string | null = null
  let lastTarget: string | null = null
  for (const m of prepareScreen(rawScreen).styledText.matchAll(
    VELA_UNSUPPORTED_EFFORT_RE,
  )) {
    count++
    lastMessage = m[1]?.replace(/\s+/g, ' ').trim() ?? null
    lastTarget = m[2]?.toLowerCase() ?? null
  }
  return { count, lastMessage, lastTarget }
}

export const velaScreenDescriptor = makeEngineScreenDescriptor({
  cacheKey: 'vela',
  findComposerBounds: (lines) =>
    findComposerBox(lines, { isFooter: isVelaFooterLine }),
  parseScreen: parseVelaScreen,
  extraOpenModal: detectVelaModelSelectorOn,
  placeholderRe: VELA_PLACEHOLDER_RE,
})

export const velaModelDescriptor = makePiLineageModelDescriptor('vela', {
  minEffortsForLive: 2,
  fallbackToSetNotices: true,
  countSetModelLines: countVelaSetModelLines,
  countSetEffortLines: countVelaSetEffortLines,
  detectSelectorOnModel: detectVelaModelSelector,
  detectSelectorOnEffort: detectVelaModelSelector,
  checkSwitchBlocker({ kind, screen, baselineScreen, target }) {
    if (kind !== 'effort') return null
    const u = readVelaUnsupportedEffortLines(screen)
    const b = readVelaUnsupportedEffortLines(baselineScreen)
    return u.count > b.count && u.lastTarget === target
      ? {
          code: 'unsupported',
          message:
            u.lastMessage ??
            `Effort "${target}" is not supported by the current vela model.`,
          freshTranscript: true,
        }
      : null
  },
})
