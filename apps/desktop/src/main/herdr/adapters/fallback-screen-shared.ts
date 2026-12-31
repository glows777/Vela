/**
 * Shared Tier 2 terminal screen parsing and write-safety primitives quarantined
 * inside `adapters/`, unified onto a single `makeEngineScreenDescriptor` factory
 * and `findComposerBox` over `PreparedScreen`.
 */

import type {
  HerdrModelChangeErrorCode,
  HerdrModelChoice,
  HerdrModelState,
} from '../../../shared/herdr.ts'
import { findVisibleCharOffset } from '../ansi.ts'
import { extractAttachFirstPaint } from '../attach-snapshot.ts'
import {
  BOX_DIVIDER_RE,
  CONFIRM_SUFFIX_RE,
  countRegexMatches,
  DIVIDER_RE,
  findLastRegexMatch,
  getOrComputePrepared,
  isRawLineDimmed,
  MODAL_FOOTER_LINE_RE,
  type PreparedScreen,
  prepareScreen,
  stripBoxBorders,
} from '../screen-state/prepared.ts'

export {
  BOX_DIVIDER_RE,
  CONFIRM_SUFFIX_RE as MODAL_CONFIRM_RE,
  DIVIDER_RE,
  extractAttachFirstPaint,
  findLastRegexMatch,
  MODAL_FOOTER_LINE_RE,
}

export const NUMBERED_OPTION_RE = /^\s*(?:([❯›>▸•])\s+)?(\d+)\.\s+(.+)$/
export const PROMPT_QUESTION_RE =
  /^(?:do you want|would you like|allow|approve|run|proceed|confirm|switch model\?|select|choose)\b/i
export const MODAL_OVERLAY_HINT_RE =
  /(?:↑\/↓\s*(?:to\s+)?navigate|↑↓\s*(?:to\s+)?navigate|(?:←\/→|←\s*→)\s*(?:to\s+)?(?:adjust|navigate|switch|move)|\besc\s+to\s+(?:cancel|close|exit|go back|skip)\b|\benter\s+to\s+(?:confirm|select|submit|accept)\b|\bpress\s+(?:enter|esc|a key|any key)\b|\bspace\s+to\s+toggle\b|\bselect\s+(?:a\s+)?(?:model|reasoning|an?\s+option)\b|\bsearch\s+models\b|\bfilter\s+models\b|\btype\s+to\s+(?:filter|search)\b|\bswitch\s+model\?|\brewind\b.*\bcheckpoint\b|\(reverse-i-search\)|\bbck-i-search:)/i
export const AGY_EFFORT_TOKEN_RE =
  /^(extra[\s-]low|none|minimal|low|medium|high|xhigh|max)$/i

const PI_SELECTOR_NAV_RE =
  /(?:↑↓\s*(?:to\s+)?navigate|↑\/↓\s*(?:to\s+)?navigate|select\s+(?:a\s+)?model|search\s+models|filter\s+models|type\s+to\s+(?:filter|search))/i
const PI_SELECTOR_HINT_RE = /\besc\b.*(?:cancel|close|back)|enter\b.*select/i
const NUMBERED_PROMPT_ROW_RE = /^\s*(?:[│┃]\s*)?[❯›>▸•]\s*\d+\.\s+/

export type ParsedScreenModelState = {
  model: string | null
  modelLabel: string | null
  effort: string | null
  mode: string | null
  setModelText?: string | null
  setEffortText?: string | null
}
export type ComposerBounds = {
  bodyStart: number
  bodyEnd: number
  promptIdx: number | null
  footerStart: number
}
export type TranscriptModelMeta = {
  model?: string
  effort?: string
  permissionMode?: string
}

type ModeLabelKey =
  | 'main.herdr.model.mode.default'
  | 'main.herdr.model.mode.acceptEdits'
  | 'main.herdr.model.mode.plan'
  | 'main.herdr.model.mode.auto'
  | 'main.herdr.model.mode.bypass'
  | 'main.herdr.model.mode.bestOfN'

type EngineModeSpec = {
  readonly id: string
  readonly labelKey: ModeLabelKey
  readonly onlyWhenCurrent?: true
  readonly terminalOnlyReason?: string
}

export type EngineScreenDescriptor = {
  findComposerBounds(prepared: PreparedScreen): ComposerBounds | null
  parseScreen(prepared: PreparedScreen): ParsedScreenModelState
  detectOpenModal(prepared: PreparedScreen): boolean
  hasComposerDraft(prepared: PreparedScreen, bounds: ComposerBounds): boolean
}

type ScreenBaselineCtx = {
  screen: string
  baselineScreen: string
  baselineParsed: ParsedScreenModelState
  parsed: ParsedScreenModelState
}

export type EngineModelDescriptor = {
  readonly catalog:
    | {
        readonly kind: 'cli'
        readonly argv: readonly string[]
        readonly stdin?: string
        readonly parseModels: (stdout: string) => HerdrModelChoice[]
        readonly preferLocalCallback?: true
      }
    | { readonly kind: 'codex-files' }
  readonly persistsDefault: boolean
  readonly minEffortsForLive: 1 | 2
  readonly defaultEfforts?: readonly string[]
  readonly fallbackToFirstModelEfforts?: boolean
  readonly modes: readonly EngineModeSpec[]
  readonly maxModeCycleSteps?: number
  readonly directModeCommands?: Readonly<Record<string, string>>
  readonly autoDismissLimitMenu?: boolean
  readonly usesTranscriptMetaForApply: boolean
  readonly propagateMetaEffortOnModelSwitch?: boolean
  readonly skipGenericScreenConfirm?: boolean
  readonly footerEffortRequiresChange?: boolean
  readonly effortCommandPrefix?: '/effort' | '/thinking'
  resolveModelId(
    raw: string | null | undefined,
    models: readonly HerdrModelChoice[],
    activeConfigModel?: string | null,
  ): string | null
  resolveCurrentState(input: {
    parsed: ParsedScreenModelState
    meta: TranscriptModelMeta | null
    models: readonly HerdrModelChoice[]
    activeConfigModel?: string
  }): { model: string | null; effort: string | null; mode: string | null }
  readonly countSetModelLines?: (rawScreen: string) => number
  readonly countSetEffortLines?: (rawScreen: string) => number
  readonly detectSelectorOnModel?: (rawScreen: string) => boolean
  readonly detectSelectorOnEffort?: (rawScreen: string) => boolean
  readonly matchesModelText?: (
    candidate: string | null | undefined,
    targetModel: string,
    targetChoice: HerdrModelChoice | undefined,
    models: readonly HerdrModelChoice[],
  ) => boolean
  readonly buildEffortCommand?: (
    targetEffort: string,
    initialState: HerdrModelState,
  ) => { ok: true; command: string } | { ok: false; error: string }
  readonly checkSwitchBlocker?: (input: {
    kind: 'model' | 'effort'
    screen: string
    baselineScreen: string
    target: string
    targetLabel: string
  }) => {
    code: HerdrModelChangeErrorCode
    message: string
    sendEsc?: boolean
    freshTranscript?: boolean
  } | null
  readonly checkModelConfirmExtra?: (
    input: ScreenBaselineCtx & {
      targetModel: string
      models: readonly HerdrModelChoice[]
    },
  ) => { effort?: string } | null
  readonly checkEffortConfirmExtra?: (
    input: ScreenBaselineCtx & { targetEffort: string },
  ) =>
    | { ok: true }
    | { ok: false; code: HerdrModelChangeErrorCode; message: string }
    | null
  readonly parseConfirmDialog?: (
    screen: string,
    targetModel: string,
    targetChoice: HerdrModelChoice | undefined,
    models: readonly HerdrModelChoice[],
  ) => { confirmLabel: string; matched: boolean; noSelected: boolean } | null
}

const EFFORT_RANK = new Map(
  'off none minimal extra-low low medium high xhigh max ultra persistent'
    .split(' ')
    .map((lvl, idx) => [lvl, idx]),
)

export const sortEfforts = (efforts: readonly string[]): string[] =>
  [...new Set(efforts.map((r) => r.trim().toLowerCase()).filter(Boolean))].sort(
    (a, b) =>
      (EFFORT_RANK.get(a) ?? Infinity) - (EFFORT_RANK.get(b) ?? Infinity),
  )

export const countStyledMatches = (rawScreen: string, re: RegExp): number =>
  countRegexMatches(prepareScreen(rawScreen).styledText, re)

export const footerLinesOf = (
  prepared: PreparedScreen,
  bounds: ComposerBounds | null,
  fallbackTail = 6,
): readonly string[] =>
  bounds
    ? prepared.styledCleanRows.slice(bounds.footerStart)
    : prepared.styledCleanRows.slice(-fallbackTail)

export function detectBoxedModelSelector(
  prepared: PreparedScreen,
  findBounds: (p: PreparedScreen) => ComposerBounds | null,
  extraTestRe?: RegExp,
  hintContextRe = /\(active\)|provider/i,
): boolean {
  if (prepared.styledCleanRows.length === 0) return false
  const text = footerLinesOf(prepared, findBounds(prepared), 20).join('\n')
  return Boolean(
    extraTestRe?.test(text) ||
      PI_SELECTOR_NAV_RE.test(text) ||
      (PI_SELECTOR_HINT_RE.test(text) && hintContextRe.test(text)),
  )
}

export function findComposerBox(
  lines: readonly string[],
  opts: {
    isFooter: (t: string) => boolean
    promptRe?: RegExp
    isExtraBoxedFooter?: (t: string) => boolean
  },
): ComposerBounds | null {
  let [bottomDiv, footerStart, skipped] = [-1, lines.length, 0]
  let usedExtra = false
  for (
    let i = lines.length - 1;
    i >= 0 && skipped <= (opts.promptRe ? 6 : 4);
    i--
  ) {
    const t = lines[i]!.trim()
    if (!t) {
      if (bottomDiv < 0) footerStart = i
      continue
    }
    if (BOX_DIVIDER_RE.test(t)) {
      bottomDiv = i
      break
    }
    if (opts.isFooter(t)) {
      skipped++
      footerStart = i
    } else if (opts.isExtraBoxedFooter?.(t)) {
      usedExtra = true
      skipped++
    } else break
  }

  if (bottomDiv >= 0) {
    let topDiv = -1
    for (let i = bottomDiv - 1; i >= 0; i--) {
      if (BOX_DIVIDER_RE.test(lines[i]!)) {
        topDiv = i
        break
      }
    }
    if (topDiv < 0 && (!opts.promptRe || usedExtra)) return null
    const start = topDiv >= 0 ? topDiv + 1 : 0
    if (topDiv >= 0) {
      const box = lines.slice(start, bottomDiv).join('\n')
      if (
        MODAL_OVERLAY_HINT_RE.test(box) ||
        (!opts.promptRe &&
          PI_SELECTOR_HINT_RE.test(box) &&
          /\(active\)|provider|Search:/i.test(box))
      )
        return null
    }
    if (!opts.promptRe)
      return {
        bodyStart: start,
        bodyEnd: bottomDiv - 1,
        promptIdx: null,
        footerStart: bottomDiv + 1,
      }
    for (let i = start; i < bottomDiv; i++) {
      const l = lines[i]!
      if (!opts.promptRe.test(l) || NUMBERED_PROMPT_ROW_RE.test(l)) continue
      if (
        (topDiv >= 0 &&
          lines
            .slice(start, i)
            .some(
              (a) => stripBoxBorders(a) && !DIVIDER_RE.test(stripBoxBorders(a)),
            )) ||
        MODAL_OVERLAY_HINT_RE.test(lines.slice(i, bottomDiv).join('\n'))
      )
        return null
      return {
        bodyStart: i,
        bodyEnd: bottomDiv - 1,
        promptIdx: i,
        footerStart: bottomDiv + 1,
      }
    }
    return null
  }

  if (!opts.promptRe || usedExtra || skipped === 0 || skipped > 5) return null
  for (let i = footerStart - 1; i >= 0; i--) {
    if (BOX_DIVIDER_RE.test(lines[i]!)) return null
    if (
      opts.promptRe.test(lines[i]!) &&
      !NUMBERED_PROMPT_ROW_RE.test(lines[i]!)
    )
      return {
        bodyStart: i,
        bodyEnd: footerStart - 1,
        promptIdx: i,
        footerStart,
      }
  }
  return null
}

function detectGenericOpenModal(
  lines: readonly string[],
  bounds: ComposerBounds | null,
): boolean {
  const region = bounds ? lines.slice(bounds.footerStart) : lines.slice(-16)
  if (
    MODAL_OVERLAY_HINT_RE.test(region.join('\n')) ||
    region.slice(-4).some((r) => CONFIRM_SUFFIX_RE.test(r.trim()))
  )
    return true
  if (bounds !== null) return false

  let end = region.length - 1
  for (let skipped = 0; end >= 0 && skipped <= 4; end--) {
    const t = region[end]!.trim()
    if (!t || DIVIDER_RE.test(t)) continue
    if (
      MODAL_FOOTER_LINE_RE.test(t) ||
      AGY_EFFORT_TOKEN_RE.test(t.split(/\s*·\s*/).at(-1) ?? '')
    ) {
      skipped++
      continue
    }
    break
  }
  let [numbered, firstIdx] = [0, -1]
  let hasCursor = false
  for (let i = end; i >= 0; i--) {
    const m = NUMBERED_OPTION_RE.exec(region[i]!)
    if (!m) break
    numbered++
    hasCursor ||= Boolean(m[1])
    firstIdx = i
  }
  if (numbered < 2) return false
  if (hasCursor) return true
  const heading = region
    .slice(Math.max(0, firstIdx - 5), firstIdx)
    .reverse()
    .map((l) => l.trim())
    .find((h) => h && !DIVIDER_RE.test(h))
  return Boolean(
    heading && (heading.endsWith('?') || PROMPT_QUESTION_RE.test(heading)),
  )
}

export function makeEngineScreenDescriptor(spec: {
  cacheKey: string
  findComposerBounds: (lines: readonly string[]) => ComposerBounds | null
  parseScreen: (
    prepared: PreparedScreen,
    bounds: ComposerBounds | null,
  ) => ParsedScreenModelState
  placeholderRe: RegExp
  promptRe?: RegExp
  extraOpenModal?: (prepared: PreparedScreen) => boolean
  preprocessLine?: (line: string) => string
}): EngineScreenDescriptor {
  const cachedBounds = (prepared: PreparedScreen) =>
    getOrComputePrepared(prepared, `bounds:${spec.cacheKey}`, (p) =>
      spec.findComposerBounds(p.styledCleanRows),
    )
  return {
    findComposerBounds: cachedBounds,
    parseScreen: (p) => spec.parseScreen(p, cachedBounds(p)),
    detectOpenModal: (p) =>
      Boolean(spec.extraOpenModal?.(p)) ||
      detectGenericOpenModal(p.styledCleanRows, cachedBounds(p)),
    hasComposerDraft(prepared, bounds) {
      const prep = spec.preprocessLine
      const at = (arr: readonly string[], i: number) =>
        prep ? prep(arr[i] ?? '') : (arr[i] ?? '')
      const start = spec.promptRe ? bounds.promptIdx : bounds.bodyStart
      if (start === null) return false
      for (let i = start; i <= bounds.bodyEnd; i++) {
        const [clean, raw] = [
          at(prepared.styledCleanRows, i),
          at(prepared.trimmedRawRows, i),
        ]
        let text: string
        let dimOffset = 0
        if (spec.promptRe && i === start) {
          const m = spec.promptRe.exec(clean)
          if (!m) return false
          text = m[2]!.trim()
          if (!text) continue
          const g = findVisibleCharOffset(raw, (ch) => ch === m[1])
          if (g < 0) return !spec.placeholderRe.test(text)
          dimOffset = g + m[1]!.length
        } else if (spec.promptRe) {
          text = stripBoxBorders(clean)
          if (!text) continue
          const off = findVisibleCharOffset(
            raw,
            (ch) => ch !== '│' && ch !== '┃' && !/\s/.test(ch),
          )
          dimOffset = off >= 0 ? off : raw.length
        } else {
          text = clean.trim()
          if (!text) continue
        }
        if (!isRawLineDimmed(raw, dimOffset) && !spec.placeholderRe.test(text))
          return true
      }
      return false
    },
  }
}
