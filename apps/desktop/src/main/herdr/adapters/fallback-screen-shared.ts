/**
 * Shared Tier 2 terminal screen parsing and write-safety primitives quarantined
 * inside `adapters/` (never imported directly by `runtime.ts` or UI).
 */

import {
  applySgrDimCodes,
  type SgrDimState,
} from '../../../shared/claude-suggestion.ts'
import type {
  HerdrModelChangeErrorCode,
  HerdrModelChoice,
  HerdrModelState,
} from '../../../shared/herdr.ts'
import { findVisibleCharOffset, skipStyledAnsi, stripAnsi } from '../ansi.ts'
import { extractAttachFirstPaint } from '../attach-snapshot.ts'

export { extractAttachFirstPaint }

export const DIVIDER_RE = /^[\s─━═\-_*·╭╮╰╯┌┐└┘┬┴┼]+$/
export const BOX_DIVIDER_RE = /[─━═]{8,}/
export const NUMBERED_OPTION_RE = /^\s*(?:([❯›>▸•])\s+)?(\d+)\.\s+(.+)$/
export const MODAL_CONFIRM_RE =
  /(?:\[(?:Y\/n|y\/N|y\/n|Y\/N)\]|\((?:Y\/n|y\/N|y\/n|Y\/N)\))\s*[:?]?\s*$/
export const PROMPT_QUESTION_RE =
  /^(?:do you want|would you like|allow|approve|run|proceed|confirm|switch model\?|select|choose)\b/i
export const MODAL_FOOTER_LINE_RE =
  /^(?:↑\/↓\s|↑↓\s|esc\s+to\s+(?:cancel|close|skip|go back)|enter\s+to\s+(?:confirm|select|submit)|press\s+(?:enter|esc|a key)|ctrl\+[a-z]\b|shift\+tab\b|use\s+(?:arrow|up\/down)|navigate\b|select\s+an?\s+option|\?\s+for\s+shortcuts)/i
export const MODAL_OVERLAY_HINT_RE =
  /(?:↑\/↓\s*(?:to\s+)?navigate|↑↓\s*(?:to\s+)?navigate|(?:←\/→|←\s*→)\s*(?:to\s+)?(?:adjust|navigate|switch|move)|\besc\s+to\s+(?:cancel|close|exit|go back|skip)\b|\benter\s+to\s+(?:confirm|select|submit|accept)\b|\bpress\s+(?:enter|esc|a key|any key)\b|\bspace\s+to\s+toggle\b|\bselect\s+(?:a\s+)?(?:model|reasoning|an?\s+option)\b|\bsearch\s+models\b|\bfilter\s+models\b|\btype\s+to\s+(?:filter|search)\b|\bswitch\s+model\?|\brewind\b.*\bcheckpoint\b|\(reverse-i-search\)|\bbck-i-search:)/i
export const AGY_EFFORT_TOKEN_RE =
  /^(extra[\s-]low|none|minimal|low|medium|high|xhigh|max)$/i
const PI_SELECTOR_NAV_RE =
  /(?:↑↓\s*(?:to\s+)?navigate|↑\/↓\s*(?:to\s+)?navigate|select\s+(?:a\s+)?model|search\s+models|filter\s+models|type\s+to\s+(?:filter|search))/i
const PI_SELECTOR_HINT_RE = /\besc\b.*(?:cancel|close|back)|enter\b.*select/i
const TRAILING_BOX_BORDER_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip optional ANSI-styled trailing vertical box border
  /(?:\s|\x1b\[[0-9;]*m)*[│┃](?:\s|\x1b\[[0-9;]*m)*$/
const SGR_AT_START_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: parse SGR style sequence for dim placeholder detection
  /^\x1b\[([0-9;]*)m/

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

type EngineModeSpec = {
  readonly id: string
  readonly labelKey:
    | 'main.herdr.model.mode.default'
    | 'main.herdr.model.mode.acceptEdits'
    | 'main.herdr.model.mode.plan'
    | 'main.herdr.model.mode.auto'
    | 'main.herdr.model.mode.bypass'
    | 'main.herdr.model.mode.bestOfN'
  readonly onlyWhenCurrent?: true
  readonly terminalOnlyReason?: string
}

type EngineModelCatalogSpec =
  | {
      readonly kind: 'cli'
      readonly argv: readonly string[]
      readonly stdin?: string
      readonly parseModels: (stdout: string) => HerdrModelChoice[]
      readonly preferLocalCallback?: true
    }
  | { readonly kind: 'codex-files' }

export type EngineScreenDescriptor = {
  findComposerBounds(cleanLines: readonly string[]): ComposerBounds | null
  parseScreen(lines: readonly string[]): ParsedScreenModelState
  detectOpenModal(cleanLines: readonly string[], rawScreen: string): boolean
  hasComposerDraft(
    cleanLines: readonly string[],
    rawLines: readonly string[],
    bounds: ComposerBounds,
  ): boolean
}

export type EngineModelDescriptor = {
  readonly catalog: EngineModelCatalogSpec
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
  readonly checkModelConfirmExtra?: (input: {
    screen: string
    baselineScreen: string
    baselineParsed: ParsedScreenModelState
    parsed: ParsedScreenModelState
    targetModel: string
    models: readonly HerdrModelChoice[]
  }) => { effort?: string } | null
  readonly checkEffortConfirmExtra?: (input: {
    screen: string
    baselineScreen: string
    baselineParsed: ParsedScreenModelState
    parsed: ParsedScreenModelState
    targetEffort: string
  }) =>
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

const EFFORT_RANK = new Map<string, number>(
  [
    'off',
    'none',
    'minimal',
    'extra-low',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
    'ultra',
    'persistent',
  ].map((level, index) => [level, index]),
)

export function sortEfforts(efforts: readonly string[]): string[] {
  const unique = [
    ...new Set(efforts.map((r) => r.trim().toLowerCase()).filter(Boolean)),
  ]
  return unique.sort((a, b) => {
    const ra = EFFORT_RANK.get(a)
    const rb = EFFORT_RANK.get(b)
    if (ra !== undefined && rb !== undefined) return ra - rb
    return ra !== undefined ? -1 : rb !== undefined ? 1 : 0
  })
}

export function countRegexMatches(rawScreen: string, re: RegExp): number {
  const plain = stripAnsi(rawScreen)
  let count = 0
  re.lastIndex = 0
  while (re.exec(plain)) count++
  return count
}

export function findLastRegexMatch<T>(
  text: string,
  re: RegExp,
  map: (match: RegExpExecArray) => T | null,
): T | null {
  let last: T | null = null
  re.lastIndex = 0
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const mapped = map(m)
    if (mapped !== null) last = mapped
  }
  return last
}

export function detectBoxedModelSelector(
  rawScreen: string,
  findBounds: (lines: readonly string[]) => ComposerBounds | null,
  extraTestRe?: RegExp,
  hintContextRe = /\(active\)|provider/i,
): boolean {
  const lines = splitCleanLines(rawScreen)
  if (lines.length === 0) return false
  const bounds = findBounds(lines)
  const text = (
    bounds ? lines.slice(bounds.footerStart) : lines.slice(-20)
  ).join('\n')
  return Boolean(
    extraTestRe?.test(text) ||
      PI_SELECTOR_NAV_RE.test(text) ||
      (PI_SELECTOR_HINT_RE.test(text) && hintContextRe.test(text)),
  )
}

function splitTrimmedLines(text: string, isBlank: (line: string) => boolean) {
  const lines = text.split(/\r?\n/).map((line) => line.trimEnd())
  while (lines.length > 0 && isBlank(lines.at(-1)!)) lines.pop()
  return lines
}

export const splitCleanLines = (rawScreen: string): string[] =>
  splitTrimmedLines(stripAnsi(rawScreen), (l) => !l.trim())

export const splitRawLines = (rawScreen: string): string[] =>
  splitTrimmedLines(rawScreen, (l) => !stripAnsi(l).trim())

const isNumberedPromptRow = (line: string) =>
  /^\s*(?:[│┃]\s*)?[❯›>▸•]\s*\d+\.\s+/.test(line)

const stripBoxBorders = (line: string) =>
  line
    .trim()
    .replace(/^[│┃]\s*|\s*[│┃]$/g, '')
    .trim()

function findTopDivider(lines: readonly string[], bottomDiv: number): number {
  for (let i = bottomDiv - 1; i >= 0; i--) {
    if (BOX_DIVIDER_RE.test(lines[i]!)) return i
  }
  return -1
}

function findBottomDivider(
  lines: readonly string[],
  maxFooters: number,
  isFooter: (trimmed: string) => boolean,
  isExtraFooter?: (trimmed: string) => boolean,
): { bottomDiv: number; usedExtraFooter: boolean } {
  let nonEmptyAfter = 0
  let usedExtraFooter = false
  for (let i = lines.length - 1; i >= 0 && nonEmptyAfter <= maxFooters; i--) {
    const trimmed = lines[i]!.trim()
    if (!trimmed) continue
    if (BOX_DIVIDER_RE.test(trimmed)) {
      return { bottomDiv: i, usedExtraFooter }
    }
    if (isFooter(trimmed)) {
      nonEmptyAfter++
    } else if (isExtraFooter?.(trimmed)) {
      usedExtraFooter = true
      nonEmptyAfter++
    } else {
      break
    }
  }
  return { bottomDiv: -1, usedExtraFooter }
}

export function findBoxedPromptComposer(
  lines: readonly string[],
  promptRe: RegExp,
  isFooter: (trimmed: string) => boolean,
  isExtraBoxedFooter?: (trimmed: string) => boolean,
): ComposerBounds | null {
  const { bottomDiv, usedExtraFooter } = findBottomDivider(
    lines,
    6,
    isFooter,
    isExtraBoxedFooter,
  )

  if (bottomDiv >= 0) {
    const topDiv = findTopDivider(lines, bottomDiv)
    if (usedExtraFooter && topDiv < 0) return null
    const searchStart = topDiv >= 0 ? topDiv + 1 : 0
    if (
      topDiv >= 0 &&
      MODAL_OVERLAY_HINT_RE.test(lines.slice(searchStart, bottomDiv).join('\n'))
    ) {
      return null
    }
    for (let i = searchStart; i < bottomDiv; i++) {
      const line = lines[i]!
      if (!promptRe.test(line) || isNumberedPromptRow(line)) continue
      if (
        topDiv >= 0 &&
        lines.slice(searchStart, i).some((above) => {
          const inner = stripBoxBorders(above)
          return Boolean(inner && !DIVIDER_RE.test(inner))
        })
      ) {
        return null
      }
      if (MODAL_OVERLAY_HINT_RE.test(lines.slice(i, bottomDiv).join('\n'))) {
        return null
      }
      return {
        bodyStart: i,
        bodyEnd: bottomDiv - 1,
        promptIdx: i,
        footerStart: bottomDiv + 1,
      }
    }
    return null
  }

  let footerStart = lines.length
  let skipped = 0
  for (let i = lines.length - 1; i >= 0 && skipped <= 5; i--) {
    const trimmed = lines[i]!.trim()
    if (!trimmed) {
      footerStart = i
    } else if (isFooter(trimmed)) {
      footerStart = i
      skipped++
    } else {
      break
    }
  }
  if (skipped === 0) return null
  for (let i = footerStart - 1; i >= 0; i--) {
    const line = lines[i]!
    if (BOX_DIVIDER_RE.test(line)) return null
    if (promptRe.test(line) && !isNumberedPromptRow(line)) {
      return {
        bodyStart: i,
        bodyEnd: footerStart - 1,
        promptIdx: i,
        footerStart,
      }
    }
  }
  return null
}

export function findBoxedEditorComposer(
  lines: readonly string[],
  isFooter: (trimmed: string) => boolean,
): ComposerBounds | null {
  const { bottomDiv } = findBottomDivider(lines, 4, isFooter)
  if (bottomDiv < 1) return null
  const topDiv = findTopDivider(lines, bottomDiv)
  if (topDiv < 0) return null
  const boxText = lines.slice(topDiv + 1, bottomDiv).join('\n')
  if (
    MODAL_OVERLAY_HINT_RE.test(boxText) ||
    (PI_SELECTOR_HINT_RE.test(boxText) &&
      /\(active\)|provider|Search:/i.test(boxText))
  ) {
    return null
  }
  return {
    bodyStart: topDiv + 1,
    bodyEnd: bottomDiv - 1,
    promptIdx: null,
    footerStart: bottomDiv + 1,
  }
}

function scanSgrRange(
  text: string,
  end: number,
  style: SgrDimState,
  checkVisible: boolean,
): { style: SgrDimState; sawVisible: boolean; allDim: boolean } {
  let cur = style
  let sawVisible = false
  let pos = 0
  while (pos < end) {
    if (text[pos] === '\x1b' || text[pos] === '\x18') {
      const sgr = SGR_AT_START_RE.exec(text.slice(pos))
      if (sgr) {
        cur = applySgrDimCodes(
          sgr[1] ? sgr[1].split(';').map(Number) : [0],
          cur,
        )
        pos += sgr[0].length
        continue
      }
      const otherLen = skipStyledAnsi(text, pos)
      if (otherLen > 0) {
        pos += otherLen
        continue
      }
    }
    if (checkVisible && !/\s/.test(text[pos]!)) {
      sawVisible = true
      if (!cur.faint && !cur.mutedFg) {
        return { style: cur, sawVisible: true, allDim: false }
      }
    }
    pos++
  }
  return { style: cur, sawVisible, allDim: true }
}

function isAllVisibleTextDim(
  rawLine: string,
  contentStartIdx: number,
): boolean {
  const prefix = scanSgrRange(
    rawLine,
    contentStartIdx,
    { faint: false, mutedFg: false },
    false,
  )
  const tail = rawLine
    .slice(contentStartIdx)
    .replace(TRAILING_BOX_BORDER_RE, '')
  const body = scanSgrRange(tail, tail.length, prefix.style, true)
  return body.sawVisible && body.allDim
}

function detectGenericOpenModal(
  lines: readonly string[],
  bounds: ComposerBounds | null,
): boolean {
  const region = bounds ? lines.slice(bounds.footerStart) : lines.slice(-16)
  if (MODAL_OVERLAY_HINT_RE.test(region.join('\n'))) return true
  for (let i = region.length - 1; i >= Math.max(0, region.length - 4); i--) {
    if (MODAL_CONFIRM_RE.test(region[i]!.trim())) return true
  }
  if (bounds !== null) return false

  let end = region.length - 1
  let skippedFooters = 0
  while (end >= 0 && skippedFooters <= 4) {
    const trimmed = region[end]!.trim()
    if (!trimmed || DIVIDER_RE.test(trimmed)) {
      end--
      continue
    }
    if (
      MODAL_FOOTER_LINE_RE.test(trimmed) ||
      AGY_EFFORT_TOKEN_RE.test(trimmed.split(/\s*·\s*/).at(-1) ?? '')
    ) {
      skippedFooters++
      end--
      continue
    }
    break
  }

  let numberedCount = 0
  let hasCursor = false
  let firstNumberedIdx = -1
  for (let i = end; i >= 0; i--) {
    const m = NUMBERED_OPTION_RE.exec(region[i]!)
    if (!m) break
    numberedCount++
    if (m[1]) hasCursor = true
    firstNumberedIdx = i
  }
  if (numberedCount >= 2) {
    if (hasCursor) return true
    for (
      let i = firstNumberedIdx - 1;
      i >= Math.max(0, firstNumberedIdx - 5);
      i--
    ) {
      const header = region[i]!.trim()
      if (!header || DIVIDER_RE.test(header)) continue
      return header.endsWith('?') || PROMPT_QUESTION_RE.test(header)
    }
  }
  return false
}

export function makeBoxedEditorScreen(spec: {
  findComposerBounds: (lines: readonly string[]) => ComposerBounds | null
  parseScreen: (lines: readonly string[]) => ParsedScreenModelState
  detectSelector: (rawScreen: string) => boolean
  placeholderRe: RegExp
}): EngineScreenDescriptor {
  return {
    findComposerBounds: spec.findComposerBounds,
    parseScreen: spec.parseScreen,
    detectOpenModal: (cleanLines, rawScreen) =>
      spec.detectSelector(rawScreen) ||
      detectGenericOpenModal(cleanLines, spec.findComposerBounds(cleanLines)),
    hasComposerDraft(cleanLines, rawLines, bounds) {
      for (let i = bounds.bodyStart; i <= bounds.bodyEnd; i++) {
        const text = cleanLines[i]!.trim()
        if (
          text &&
          !isAllVisibleTextDim(rawLines[i] ?? '', 0) &&
          !spec.placeholderRe.test(text)
        ) {
          return true
        }
      }
      return false
    },
  }
}

export function makePromptBoxScreen(spec: {
  findComposerBounds: (lines: readonly string[]) => ComposerBounds | null
  parseScreen: (lines: readonly string[]) => ParsedScreenModelState
  promptRe: RegExp
  placeholderRe: RegExp
  extraOpenModal?: (rawScreen: string) => boolean
  preprocessLine?: (line: string) => string
}): EngineScreenDescriptor {
  return {
    findComposerBounds: spec.findComposerBounds,
    parseScreen: spec.parseScreen,
    detectOpenModal: (cleanLines, rawScreen) =>
      Boolean(spec.extraOpenModal?.(rawScreen)) ||
      detectGenericOpenModal(cleanLines, spec.findComposerBounds(cleanLines)),
    hasComposerDraft: (cleanLines, rawLines, bounds) =>
      checkPromptBoxDraft(
        spec.preprocessLine ? cleanLines.map(spec.preprocessLine) : cleanLines,
        spec.preprocessLine ? rawLines.map(spec.preprocessLine) : rawLines,
        bounds,
        spec.promptRe,
        spec.placeholderRe,
      ),
  }
}

function checkPromptBoxDraft(
  cleanLines: readonly string[],
  rawLines: readonly string[],
  bounds: ComposerBounds,
  promptRe: RegExp,
  placeholderRe: RegExp,
): boolean {
  const promptIdx = bounds.promptIdx
  if (promptIdx === null) return false
  const match = promptRe.exec(cleanLines[promptIdx]!)
  if (!match) return false

  const afterText = match[2]!.trim()
  if (afterText) {
    const rawLine = rawLines[promptIdx] ?? ''
    const glyphOffset = findVisibleCharOffset(rawLine, (ch) => ch === match[1])
    const isDim =
      glyphOffset >= 0 &&
      isAllVisibleTextDim(rawLine, glyphOffset + match[1]!.length)
    if (!isDim && !placeholderRe.test(afterText)) return true
  }

  for (let i = promptIdx + 1; i <= bounds.bodyEnd; i++) {
    const strippedBox = stripBoxBorders(cleanLines[i]!)
    if (!strippedBox) continue
    const rawLine = rawLines[i] ?? ''
    const offset = findVisibleCharOffset(
      rawLine,
      (ch) => ch !== '│' && ch !== '┃' && !/\s/.test(ch),
    )
    if (
      !isAllVisibleTextDim(rawLine, offset >= 0 ? offset : rawLine.length) &&
      !placeholderRe.test(strippedBox)
    ) {
      return true
    }
  }
  return false
}
