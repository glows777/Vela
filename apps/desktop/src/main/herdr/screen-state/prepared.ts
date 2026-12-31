/**
 * Single authoritative `PreparedScreen` AST and shared terminal-screen primitives
 * (ANSI stripping, `<hc>` note blanking, border/frame trimming, rule/hint/subagent
 * indexing, SGR dim detection, WeakMap row lookup, and bounded LRU memoization).
 */

import {
  applySgrDimCodes,
  type SgrDimState,
} from '../../../shared/claude-suggestion.ts'
import { skipStyledAnsi, stripAnsi } from '../ansi.ts'

export type NonEmptyRow = { readonly text: string; readonly index: number }

export const RULE_ROW_RE = /^\s*[─━]{3,}/
export const PI_SPINNER_RULE_RE = /^\s*[─━]{1,2} [⠀-⣿] .*[─━]{3,}$/
export const PI_RULE_ROW_RE = /^\s*(?:[─━]{3,}|[─━]{1,2} [⠀-⣿] .*[─━]{3,}$)/
export const AGY_RULE_ONLY_RE = /^[─━═]{3,}$/
export const DIVIDER_RE = /^[\s─━═\-_*·╭╮╰╯┌┐└┘┬┴┼]+$/
export const BOX_DIVIDER_RE = /[─━═]{8,}/
export const AGY_WORK_ROW_RE =
  /^(?:[\u2800-\u28ff●○◉◌•✳✻✽✶✢·⏳](?:\s|\s*\[\d{1,2}:\d{2}(?::\d{2})?\]\s)|[↑↓]\s+\d+\s+more\b)/u
export const PROMPT_HINT_RE =
  /(?:(?:\b(?:enter|return)\b|⏎|↵)\s*(?:to\s+)?(?:select|confirm|continue|submit|choose|toggle)\b|\besc(?:ape)?\b\s*(?:to\s+)?(?:cancel|go back|back|close|dismiss|exit|skip)\b)/i
export const DIALOG_ACTION_HINT_RE =
  /(?:(?:\b(?:enter|return)\b|⏎|↵)\s*(?:to\s+)?(?:select|confirm|continue|submit|choose|toggle|accept)\b|\bspace\s+(?:to\s+)?toggle\b|↑\/↓\s*(?:to\s+)?navigate|↑↓\s*(?:to\s+)?navigate)/i
export const STANDALONE_DIALOG_HINT_RE =
  /^(?:↑\/↓\s|↑↓\s|←\/→\s|keyboard:\s|(?:\b(?:enter|return)\b|⏎|↵)\s*(?:to\s+)?(?:select|confirm|continue|submit|choose|toggle|accept)\b|\bspace\s+(?:to\s+)?toggle\b|\besc(?:ape)?\b\s*(?:to\s+)?(?:cancel|go back|back|close|dismiss|exit|skip)\b)/i
export const MODAL_FOOTER_LINE_RE =
  /^(?:↑\/↓\s|↑↓\s|esc\s+to\s+(?:cancel|close|skip|go back)|enter\s+to\s+(?:confirm|select|submit)|press\s+(?:enter|esc|a key)|ctrl\+[a-z]\b|shift\+tab\b|use\s+(?:arrow|up\/down)|navigate\b|select\s+an?\s+option|\?\s+for\s+shortcuts)/i
export const ESC_RE = /\besc(?:ape)?\b/i
export const PAREN_RE = /\([^()]*\)/g
export const SPACE_TOGGLE_RE = /\bspace\s+(?:to\s+)?toggle\b/i
export const QUESTION_HEADER_RE = /^Question \d+\/\d+\b/
export const NUMBERED_ROW_EXT_RE =
  /^([❯›>▸•]\s*)?([↑↓]\s*)?(\d{1,3})[.)](?:\s+(.+))?$/
export const PICKER_CLOSE_HINT_RE = /(?:⎋|\besc)\s+close\b/i
export const CONFIRM_SUFFIX_RE =
  /(?:\[(?:Y\/n|y\/N|y\/n|Y\/N)\]|\((?:Y\/n|y\/N|y\/n|Y\/N)\))\s*[:?]?\s*$/
export const MODAL_OVERLAY_RE =
  /(?:↑\/↓\s*(?:to\s+)?navigate|↑↓\s*(?:to\s+)?navigate|\besc(?:ape)?\s+(?:to\s+)?(?:cancel|close|exit|go back|skip)\b|\b(?:enter|return)\s+(?:to\s+)?(?:confirm|select|submit|accept)\b|\bspace\s+(?:to\s+)?toggle\b|\bswitch\s+model\?|\bselect\s+(?:a\s+)?(?:model|reasoning|an?\s+option)\b|\bsearch\s+models\b|\bfilter\s+models\b|\btype\s+to\s+(?:filter|search)\b)/i
export const CODEX_PLACEHOLDER_RE =
  /^(?:ask codex\b|explain this codebase|find and fix a bug in @|summarize recent commits|implement \{feature\}|write tests for @|improve documentation in @|use \/skills to\b)/i

const CHOICE_CURSOR_RE = /^(\s*)(?:[❯›→▶]|>)\s+(\S.*)$/u
const BARE_BOX_BORDER_CHARS = '─━═╭╮╰╯├┤┌┐└┘┬┴┼╌┄┈╍▔▁'
const HC_OPEN_RE = /<hc(\s[^>]*)?>/
const AGY_BAR_RE = /^\s*┃/
const AGY_SUBAGENT_KEYS_RE = /^ctrl\+k approve\b.*\balt\+j manage\b/i
const TRAILING_BOX_BORDER_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip optional ANSI-styled trailing vertical box border
  /(?:\s|\x1b\[[0-9;]*m)*[│┃](?:\s|\x1b\[[0-9;]*m)*$/
// biome-ignore lint/suspicious/noControlCharactersInRegex: parse SGR style sequence for dim placeholder detection
const SGR_AT_START_RE = /^\x1b\[([0-9;]*)m/

export type BareChoiceBlock = {
  readonly cur: number
  readonly first: number
  readonly last: number
  readonly rows: Array<{ i: number; label: string; marked: boolean }>
}

export const trimFrame = (line: string): string =>
  line.replace(/^[\s│┃║]+|[\s│┃║]+$/gu, '')

export function stripFrameLeft(line: string): string {
  const t = line.replace(/^ +/, '')
  return t[0] === '│' || t[0] === '┃' || t[0] === '║' ? t.slice(1) : line
}

export const stripBoxBorders = (line: string): string =>
  line
    .trim()
    .replace(/^[│┃]\s*|\s*[│┃]$/g, '')
    .trim()

export function allIn(str: string, chars: string): boolean {
  for (const ch of str) if (!chars.includes(ch)) return false
  return true
}

export function codepointLength(text: string): number {
  let n = 0
  for (const _ of text) n++
  return n
}

export const isRule = (trimmed: string): boolean =>
  codepointLength(trimmed) >= 3 && allIn(trimmed, '─━═')

export function isBoxEdge(trimmed: string): boolean {
  if (isRule(trimmed)) return true
  const runes = [...trimmed]
  return (
    runes.length >= 3 &&
    (runes[0] === '╭' || runes[0] === '╰') &&
    (runes.at(-1) === '╮' || runes.at(-1) === '╯') &&
    allIn(runes.slice(1, -1).join(''), '─━')
  )
}

export const isPromptRow = (trimmed: string): boolean =>
  (trimmed[0] === '>' || trimmed[0] === '❯' || trimmed[0] === '›') &&
  (trimmed.length === 1 || /^\s/u.test(trimmed.slice(1)))

/** Shared unnumbered/bare cursor choice-list block locator on `PreparedScreen`. */
export function scanBareChoiceBlock(
  raw: readonly string[],
  framed: readonly string[],
  h: number,
  options: { markRe: RegExp; allowIndentedCont?: boolean },
): BareChoiceBlock | null {
  let [cur, col] = [-1, 0]
  for (let i = h - 1; i >= 0 && h - i <= 24; i--) {
    const line = stripFrameLeft(raw[i]!)
    const m = CHOICE_CURSOR_RE.exec(line)
    if (!m) continue
    cur = i
    col =
      codepointLength(line) - codepointLength(m[2]!.replace(options.markRe, ''))
    break
  }
  if (cur < 0) return null

  const leadLen = (s: string) => codepointLength(s.match(/^\s*/)?.[0] ?? '')
  const rowAt = (i: number): { label: string; marked: boolean } | null => {
    const line = stripFrameLeft(raw[i]!).replace(/[ │┃║]+$/u, '')
    let text = ''
    if (i === cur) {
      const m = CHOICE_CURSOR_RE.exec(line)
      if (!m) return null
      text = m[2]!
    } else {
      const lead = leadLen(line)
      text = line.trim()
      if (!text) return null
      const mark = options.markRe.exec(text)
      if (mark && lead + codepointLength(mark[0]) === col)
        return { label: text.slice(mark[0].length).trim(), marked: true }
      if (lead !== col) return null
    }
    const mark = options.markRe.exec(text)
    return mark
      ? { label: text.slice(mark[0].length).trim(), marked: true }
      : { label: text.trim(), marked: false }
  }

  const isCont = (i: number): boolean => {
    if (i <= 0 || !framed[i] || !framed[i - 1] || rowAt(i) !== null)
      return false
    const lead = leadLen(stripFrameLeft(raw[i]!))
    return options.allowIndentedCont
      ? (col >= 2 && lead === 0) || lead > col
      : col >= 2 && lead === 0 && !allIn(framed[i]!, BARE_BOX_BORDER_CHARS)
  }

  let [first, last] = [cur, cur]
  for (let i = cur - 1; i >= 0; i--) {
    if (!framed[i]) continue
    if (isCont(i)) {
      while (i > 0 && isCont(i)) i--
      if (!rowAt(i)) break
    } else if (!rowAt(i)) break
    first = i
  }
  for (let i = cur + 1; i < h; i++) {
    if (!framed[i]) continue
    if (!rowAt(i) && !isCont(i)) break
    last = i
  }

  const rows: Array<{ i: number; label: string; marked: boolean }> = []
  for (let i = first; i <= last; i++) {
    const r = rowAt(i)
    if (r) rows.push({ i, ...r })
    else if (isCont(i) && rows.length > 0)
      rows.at(-1)!.label += ` ${framed[i]!}`
  }
  return { cur, first, last, rows }
}

function blankHcNotes(lines: readonly string[]): string[] {
  let out: string[] | null = null
  let inside = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    let blank = false
    if (inside) {
      if (isRule(trimFrame(line))) inside = false
      else {
        blank = true
        inside = !line.includes('</hc>')
      }
    } else if (line.includes('<hc')) {
      const m = HC_OPEN_RE.exec(line)
      if (m) {
        blank = true
        inside = !line.slice(m.index + m[0].length).includes('</hc>')
      }
    }
    if (blank) {
      out ??= [...lines]
      out[i] = ''
    }
  }
  return out ?? [...lines]
}

function findHintRow(framed: readonly string[]): number {
  for (let i = framed.length - 1, seen = 0; i >= 0 && seen < 6; i--) {
    const t = framed[i]!
    if (!t) continue
    if (++seen && PROMPT_HINT_RE.test(t.replace(PAREN_RE, ''))) return i
  }
  return -1
}

function findAgySubagentRow(
  lines: readonly string[],
  framed: readonly string[],
): number {
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 40); i--) {
    if (!AGY_BAR_RE.test(lines[i]!) || !AGY_SUBAGENT_KEYS_RE.test(framed[i]!))
      continue
    const next = framed.slice(i + 1).find(Boolean)
    return next && AGY_RULE_ONLY_RE.test(next) ? i : -1
  }
  return -1
}

function scanSgrRange(
  text: string,
  end: number,
  style: SgrDimState,
  checkVisible: boolean,
) {
  let cur = style
  let sawVisible = false
  for (let pos = 0; pos < end; ) {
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
      if (!cur.faint && !cur.mutedFg)
        return { style: cur, sawVisible: true, allDim: false }
    }
    pos++
  }
  return { style: cur, sawVisible, allDim: true }
}

export function isRawLineDimmed(
  rawLine: string | undefined,
  contentStartIdx = 0,
): boolean {
  if (!rawLine?.includes('\x1b')) return false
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

export function countRegexMatches(text: string, re: RegExp): number {
  let count = 0
  re.lastIndex = 0
  while (re.exec(text)) count++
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

export type PreparedScreen = {
  readonly raw: string
  readonly cleanText: string
  readonly cleanRows: readonly string[]
  readonly trimmedCleanRows: readonly string[]
  readonly styledCleanRows: readonly string[]
  readonly styledText: string
  readonly rawRows: readonly string[]
  readonly trimmedRawRows: readonly string[]
  readonly ownRows: readonly string[]
  readonly trimmedOwnRows: readonly string[]
  readonly framedOwnRows: readonly string[]
  readonly nonEmptyOwn: readonly NonEmptyRow[]
  readonly hintRowIndex: number
  readonly agySubagentRowIndex: number
  readonly cache: Map<string, unknown>
}

const preparedCache = new Map<string, PreparedScreen>()
const preparedByOwnRows = new WeakMap<readonly string[], PreparedScreen>()

const EMPTY_PREPARED: PreparedScreen = {
  raw: '',
  cleanText: '',
  cleanRows: [],
  trimmedCleanRows: [],
  styledCleanRows: [],
  styledText: '',
  rawRows: [],
  trimmedRawRows: [],
  ownRows: [],
  trimmedOwnRows: [],
  framedOwnRows: [],
  nonEmptyOwn: [],
  hintRowIndex: -1,
  agySubagentRowIndex: -1,
  cache: new Map(),
}
preparedByOwnRows.set(EMPTY_PREPARED.ownRows, EMPTY_PREPARED)

;(globalThis as Record<symbol, Set<() => void> | undefined>)[
  Symbol.for('vela.test.afterEachResetHooks')
]?.add(() => preparedCache.clear())

export const clearPreparedScreenCache = (): void => preparedCache.clear()
export const preparedForOwnRows = (rows: readonly string[]) =>
  preparedByOwnRows.get(rows)

export function getOrComputePrepared<T>(
  prepared: PreparedScreen,
  key: string,
  compute: (screen: PreparedScreen) => T,
): T {
  if (prepared.cache.has(key)) return prepared.cache.get(key) as T
  const value = compute(prepared)
  prepared.cache.set(key, value)
  return value
}

const splitRightTrimmed = (text: string): string[] =>
  text.split(/\r?\n/).map((line) => line.trimEnd())

function trimTrailingBlankRows(rows: readonly string[]): readonly string[] {
  let end = rows.length
  while (end > 0 && rows[end - 1]!.trim() === '') end--
  return end === rows.length ? rows : rows.slice(0, end)
}

export function prepareScreen(raw: string): PreparedScreen {
  if (!raw) return EMPTY_PREPARED
  const cached = preparedCache.get(raw)
  if (cached) {
    preparedCache.delete(raw)
    preparedCache.set(raw, cached)
    return cached
  }

  const hasEsc = raw.includes('\x1b')
  const cleanText = hasEsc ? stripAnsi(raw, 'screen') : raw
  const cleanRows = splitRightTrimmed(cleanText)
  const rawRows = hasEsc ? splitRightTrimmed(raw) : cleanRows
  const ownRows = cleanText.includes('<hc')
    ? blankHcNotes(cleanRows)
    : cleanRows

  const framedOwnRows = new Array<string>(ownRows.length)
  const nonEmptyOwn: NonEmptyRow[] = []
  let lastOwnNonBlank = -1
  for (let i = 0; i < ownRows.length; i++) {
    const row = ownRows[i]!
    framedOwnRows[i] = trimFrame(row)
    if (row.trim() !== '') {
      nonEmptyOwn.push({ text: row, index: i })
      lastOwnNonBlank = i
    }
  }

  const trimmedOwnRows =
    lastOwnNonBlank + 1 === ownRows.length
      ? ownRows
      : ownRows.slice(0, lastOwnNonBlank + 1)
  const trimmedCleanRows =
    ownRows === cleanRows ? trimmedOwnRows : trimTrailingBlankRows(cleanRows)

  const needsStyled = raw.includes('\x18') || (hasEsc && raw.includes('\x1b]'))
  let styledTextCache: string | null = needsStyled ? null : cleanText
  let styledRowsCache: readonly string[] | null = needsStyled
    ? null
    : trimmedCleanRows
  let trimmedRawCache: readonly string[] | null = null
  const getStyledText = () => (styledTextCache ??= stripAnsi(raw, 'styled'))
  const getStyledRows = () =>
    (styledRowsCache ??= trimTrailingBlankRows(
      splitRightTrimmed(getStyledText()),
    ))

  const prepared: PreparedScreen = {
    raw,
    cleanText,
    cleanRows,
    trimmedCleanRows,
    get styledText() {
      return getStyledText()
    },
    get styledCleanRows() {
      return getStyledRows()
    },
    rawRows,
    get trimmedRawRows() {
      if (trimmedRawCache === null) {
        const len = getStyledRows().length
        trimmedRawCache =
          len === rawRows.length ? rawRows : rawRows.slice(0, len)
      }
      return trimmedRawCache
    },
    ownRows,
    trimmedOwnRows,
    framedOwnRows,
    nonEmptyOwn,
    hintRowIndex: findHintRow(framedOwnRows),
    agySubagentRowIndex: findAgySubagentRow(ownRows, framedOwnRows),
    cache: new Map(),
  }

  preparedByOwnRows.set(ownRows, prepared)
  if (trimmedOwnRows !== ownRows)
    preparedByOwnRows.set(trimmedOwnRows, prepared)
  if (preparedCache.size >= 64) {
    const oldest = preparedCache.keys().next().value
    if (oldest !== undefined) preparedCache.delete(oldest)
  }
  preparedCache.set(raw, prepared)
  return prepared
}
