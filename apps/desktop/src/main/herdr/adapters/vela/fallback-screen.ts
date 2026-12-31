/**
 * Quarantined Tier 2 TUI screen parser and slash-confirmation model-control
 * descriptor for `vela`.
 */

import { stripAnsi } from '../../ansi.ts'
import {
  countRegexMatches,
  DIVIDER_RE,
  detectBoxedModelSelector,
  type EngineModelDescriptor,
  findBoxedEditorComposer,
  findLastRegexMatch,
  MODAL_OVERLAY_HINT_RE,
  makeBoxedEditorScreen,
  type ParsedScreenModelState,
} from '../fallback-screen-shared.ts'
import {
  parsePiModels,
  resolvePiLikeCurrentState,
  resolvePiModelId,
} from '../pi/fallback-screen.ts'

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

const findVelaComposerBounds = (cleanLines: readonly string[]) =>
  findBoxedEditorComposer(cleanLines, isVelaFooterLine)

function parseVelaScreen(lines: readonly string[]): ParsedScreenModelState {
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
  return {
    model,
    modelLabel: model,
    effort,
    mode: null,
    setModelText: findLastRegexMatch(
      fullText,
      VELA_SET_MODEL_LINE_RE,
      (m) => m[1]?.trim() || null,
    ),
    setEffortText: findLastRegexMatch(fullText, VELA_SET_EFFORT_LINE_RE, (m) =>
      m[1] ? m[1].toLowerCase() : null,
    ),
  }
}

export const detectVelaModelSelector = (rawScreen: string): boolean =>
  detectBoxedModelSelector(
    rawScreen,
    findVelaComposerBounds,
    VELA_SEARCH_SELECT_RE,
    /\(active\)|provider|✓/i,
  )

export const countVelaSetModelLines = (rawScreen: string): number =>
  countRegexMatches(rawScreen, VELA_SET_MODEL_LINE_RE)

export const countVelaSetEffortLines = (rawScreen: string): number =>
  countRegexMatches(rawScreen, VELA_SET_EFFORT_LINE_RE)

export function readVelaUnsupportedEffortLines(rawScreen: string): {
  count: number
  lastMessage: string | null
  lastTarget: string | null
} {
  let count = 0
  let lastMessage: string | null = null
  let lastTarget: string | null = null
  for (const m of stripAnsi(rawScreen).matchAll(VELA_UNSUPPORTED_EFFORT_RE)) {
    count++
    lastMessage = m[1]?.replace(/\s+/g, ' ').trim() ?? null
    lastTarget = m[2]?.toLowerCase() ?? null
  }
  return { count, lastMessage, lastTarget }
}

export const velaScreenDescriptor = makeBoxedEditorScreen({
  findComposerBounds: findVelaComposerBounds,
  parseScreen: parseVelaScreen,
  detectSelector: detectVelaModelSelector,
  placeholderRe: VELA_PLACEHOLDER_RE,
})

export const velaModelDescriptor: EngineModelDescriptor = {
  catalog: {
    kind: 'cli',
    argv: ['vela', '--list-models'],
    parseModels: parsePiModels,
    preferLocalCallback: true,
  },
  persistsDefault: false,
  minEffortsForLive: 2,
  fallbackToFirstModelEfforts: true,
  modes: [],
  usesTranscriptMetaForApply: true,
  effortCommandPrefix: '/thinking',
  resolveModelId: resolvePiModelId,
  resolveCurrentState: ({ parsed, meta, models }) =>
    resolvePiLikeCurrentState(parsed, meta, models, true),
  countSetModelLines: countVelaSetModelLines,
  countSetEffortLines: countVelaSetEffortLines,
  detectSelectorOnModel: detectVelaModelSelector,
  detectSelectorOnEffort: detectVelaModelSelector,
  checkSwitchBlocker({ kind, screen, baselineScreen, target }) {
    if (kind !== 'effort') return null
    const unsupported = readVelaUnsupportedEffortLines(screen)
    const base = readVelaUnsupportedEffortLines(baselineScreen)
    return unsupported.count > base.count && unsupported.lastTarget === target
      ? {
          code: 'unsupported',
          message:
            unsupported.lastMessage ??
            `Effort "${target}" is not supported by the current vela model.`,
          freshTranscript: true,
        }
      : null
  },
}
