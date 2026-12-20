/**
 * Fail-closed Layer 1 live PTY screen preview extractor for Antigravity CLI (`agy`).
 *
 * `agy` flushes tool steps to `transcript.jsonl` as they complete, while assistant prose
 * only persists when `PLANNER_RESPONSE` reaches `status: "DONE"`. On the terminal screen
 * (normal buffer), active streaming shows `esc to cancel` below the bottom composer divider,
 * a Braille spinner line (and optional `└ Tip:` row) above the top composer divider, and
 * 2-space-indented assistant prose below `> <prompt>`, `● <tool>`, or `▸/▾ Thought ...`.
 */

import {
  edgeChar,
  markdownAlnumForms,
  sliceTailSafe,
  truncatePreviewUtf8,
  visualWidth,
} from '../../shared/herdr-live-match.ts'

export type AgyLivePreviewSnapshot = {
  text: string
  thinking?: string
  tail?: string
  thinkingTail?: string
}

export type AgyExtractOptions = {
  lastUserPrompt?: string | null
  afterToolStep?: boolean
  maxBytes?: number
  isAltBuffer?: boolean
}

const DEFAULT_AGY_MAX_BYTES = 64 * 1024

const ANSI_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ECMA-48 CSI/OSC/charset sequences and CAN control
  /\x18|\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b\r\n]*(?:\x07|\x1b\\)|[()][A-Za-z0-9])/g
const SGR_AT_START_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: inspect SGR styling for expanded dim/italic thinking lines
  /^\x1b\[([0-9;]*)m/
const OTHER_ANSI_AT_START_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: skip non-SGR ECMA-48 CSI/OSC/CAN sequences
  /^(?:\x18|\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b\r\n]*(?:\x07|\x1b\\)|[()][A-Za-z0-9]))/

const SOLID_RULE_RE = /^[─━]{8,}$/
const AGY_SPINNER_RE = /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣷⣯⣟⡿⢿⣻⣽⣾]\s+\S/u
const AGY_TIP_RE = /^└\s+Tip:\s/u
const AGY_TOOL_ROW_RE = /^[●○✗✓]\s+\S/u
const AGY_THOUGHT_COLLAPSED_RE = /^▸\s+Thought\b/u
const AGY_THOUGHT_EXPANDED_RE = /^▾\s+Thought\b/u
const AGY_PROMPT_LINE_RE = /^>(?:\s|$)/
const AGY_NUMBERED_PROMPT_RE = /^>\s*\d+\.\s/
const AGY_WORKING_FOOTER_RE = /\besc\s+to\s+cancel\b/i
const AGY_IDLE_FOOTER_RE = /\?\s+for\s+shortcuts\b/i
const AGY_MODAL_HINT_RE =
  /(?:↑\/↓\s*(?:to\s+)?navigate|↑↓\s*(?:to\s+)?navigate|(?:←\/→|←\s*→)\s*(?:to\s+)?(?:adjust|navigate|switch|move)|\benter\s+to\s+(?:confirm|select|submit|accept)\b|\bpress\s+(?:enter|esc|a key|any key)\b|\bspace\s+to\s+toggle\b|\bselect\s+(?:a\s+)?(?:model|reasoning|an?\s+option)\b|\bsearch\s+models\b|\bfilter\s+models\b|\btype\s+to\s+filter\b|\bswitch\s+model\?|\bdo\s+you\s+trust\b|\(reverse-i-search\)|\bbck-i-search:)/i
const AGY_BANNER_RE = /\bAntigravity\s+CLI\b/i
const AGY_EXPAND_RE = /\(ctrl\+o\s+to\s+expand\)/iu
const AGY_PROSE_TOOL_LINE_RE = /^\s*[└⎿]/u
const AGY_TOOL_CONNECTOR_LINE_RE = /^\s*[└⎿├│]/u
const CJK_RE = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u
const NON_ALNUM_RE = /[^\p{L}\p{N}]/gu
const ALNUM_CHAR_RE = /[\p{L}\p{N}]/u
const MD_LINK_RE = /\[([^\]]+)\]\([^)\s\n]+\)/g
const FENCE_OPEN_LINE_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/
const FENCE_CLOSE_LINE_RE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/

function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '')
}

function collapseWs(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

function toAlnum(s: string): string {
  return s.normalize('NFKC').toLowerCase().replace(NON_ALNUM_RE, '')
}

function analyzeAgyRowStyle(rawLine: string): {
  isMutedThinking: boolean
  hasPlainDefaultProse: boolean
} {
  let faint = false
  let italic = false
  let fg = false
  let mutedChars = 0
  let plainDefaultChars = 0
  let pos = 0

  while (pos < rawLine.length) {
    if (rawLine[pos] === '\x1b' || rawLine[pos] === '\x18') {
      const sgr = SGR_AT_START_RE.exec(rawLine.slice(pos))
      if (sgr) {
        const codes = sgr[1] ? sgr[1].split(';').map(Number) : [0]
        for (let i = 0; i < codes.length; i++) {
          const c = codes[i]!
          if (c === 0) {
            faint = false
            italic = false
            fg = false
          } else if (c === 2) {
            faint = true
          } else if (c === 22) {
            faint = false
          } else if (c === 3) {
            italic = true
          } else if (c === 23) {
            italic = false
          } else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) {
            fg = true
          } else if (c === 39) {
            fg = false
          } else if (c === 38 || c === 48 || c === 58) {
            if (codes[i + 1] === 5 && codes[i + 2] !== undefined) {
              if (c === 38) fg = true
              i += 2
            } else if (codes[i + 1] === 2 && codes[i + 4] !== undefined) {
              if (c === 38) fg = true
              i += 4
            }
          }
        }
        pos += sgr[0].length
        continue
      }
      const other = OTHER_ANSI_AT_START_RE.exec(rawLine.slice(pos))
      if (other) {
        pos += other[0].length
        continue
      }
    }
    const ch = rawLine[pos]!
    if (!/\s/.test(ch)) {
      if (italic || faint) mutedChars++
      else if (!fg) plainDefaultChars++
    }
    pos++
  }

  return {
    isMutedThinking: mutedChars > 0 && plainDefaultChars === 0,
    hasPlainDefaultProse: plainDefaultChars > 0,
  }
}

function isPromptBarrier(line: string): boolean {
  const trimmed = line.trim()
  return (
    SOLID_RULE_RE.test(trimmed) ||
    AGY_TOOL_ROW_RE.test(line) ||
    AGY_THOUGHT_COLLAPSED_RE.test(line) ||
    AGY_THOUGHT_EXPANDED_RE.test(line) ||
    AGY_PROMPT_LINE_RE.test(line) ||
    AGY_BANNER_RE.test(line) ||
    AGY_SPINNER_RE.test(line) ||
    AGY_TIP_RE.test(line)
  )
}

function trailingAfterLastAlnum(s: string): string {
  const norm = s.normalize('NFKC')
  let lastEnd = 0
  let offset = 0
  for (const ch of norm) {
    const next = offset + ch.length
    if (ALNUM_CHAR_RE.test(ch)) lastEnd = next
    offset = next
  }
  return norm.slice(lastEnd)
}

function stripFenceLines(text: string): string {
  const lines = text.split(/\r?\n/)
  const kept: string[] = []
  let fence: { char: '`' | '~'; len: number } | null = null
  for (const line of lines) {
    if (fence) {
      const close = FENCE_CLOSE_LINE_RE.exec(line)
      if (
        close &&
        close[1]![0] === fence.char &&
        close[1]!.length >= fence.len
      ) {
        fence = null
        continue
      }
      kept.push(line)
      continue
    }
    const open = FENCE_OPEN_LINE_RE.exec(line)
    if (open && (open[1]![0] !== '`' || !(open[2] ?? '').includes('`'))) {
      fence = { char: open[1]![0] as '`' | '~', len: open[1]!.length }
      continue
    }
    kept.push(line)
  }
  return kept.join('\n')
}

function advanceCollapsedOffsets(
  expected: string,
  offsets: ReadonlySet<number>,
  row: string,
): Set<number> {
  const part = collapseWs(row.normalize('NFKC'))
  if (!part) return new Set(offsets)
  const next = new Set<number>()
  for (const at of offsets) {
    const starts = at > 0 && expected[at] === ' ' ? [at, at + 1] : [at]
    for (const s of starts) {
      if (expected.startsWith(part, s)) next.add(s + part.length)
    }
  }
  return next
}

type AlnumPromptTarget = {
  alnum: string
  tailFull: string
  hasTrailingSymbolLine: boolean
  tailOffsets: Set<number> | null
  sawBlankAfterAlnum: boolean
}

function makeAlnumTarget(text: string, alnum: string): AlnumPromptTarget {
  const rawTail = trailingAfterLastAlnum(text)
  const nlIdx = rawTail.indexOf('\n')
  const tailNextLines = nlIdx >= 0 ? collapseWs(rawTail.slice(nlIdx + 1)) : ''
  return {
    alnum,
    tailFull: collapseWs(rawTail),
    hasTrailingSymbolLine: tailNextLines.length > 0,
    tailOffsets: null,
    sawBlankAfterAlnum: false,
  }
}

function buildAlnumTargets(trimmedExpected: string): AlnumPromptTarget[] {
  const expectedForms = markdownAlnumForms(trimmedExpected)
  const rawAlnum = toAlnum(trimmedExpected)
  const noFences = stripFenceLines(trimmedExpected)
  const strippedMd = noFences.replace(MD_LINK_RE, '$1')

  const candidates: [string, string][] = [
    [trimmedExpected, rawAlnum],
    [noFences, expectedForms.withUrls],
    [strippedMd, expectedForms.stripped],
  ]
  const seen = new Set<string>()
  const targets: AlnumPromptTarget[] = []
  for (const [text, alnum] of candidates) {
    if (!alnum) continue
    const target = makeAlnumTarget(text, alnum)
    const key = `${target.alnum}\0${target.tailFull}\0${target.hasTrailingSymbolLine ? '1' : '0'}`
    if (seen.has(key)) continue
    seen.add(key)
    targets.push(target)
  }
  return targets
}

/**
 * Finds the `> ...` prompt start row at or directly above `endIdx` across col-0
 * hard-wrapped lines, skipping numbered pickers (`> 1. ...`).
 */
function findUserPromptStartAt(
  cleanLines: readonly string[],
  endIdx: number,
): number {
  for (let start = endIdx; start >= 0; start--) {
    const line = cleanLines[start]!
    if (AGY_PROMPT_LINE_RE.test(line)) {
      return AGY_NUMBERED_PROMPT_RE.test(line) ? -1 : start
    }
    if (!line.trim() || line.startsWith('  ') || isPromptBarrier(line)) {
      return -1
    }
  }
  return -1
}

function extractPromptRowText(line: string, isFirst: boolean): string | null {
  if (isFirst) return line.replace(/^>\s*/, '')
  if (line.startsWith('  ')) return line.slice(2)
  return isPromptBarrier(line) ? null : line
}

/**
 * Consumes a full single-line or multi-line `agy` user prompt starting at `promptStartIdx`
 * across col-0 wraps, internal blank lines, and 2-space-indented continuation rows up to
 * `maxIdx`. Returns the inclusive final prompt row (`>= minEndIdx`) when the FULL
 * `expectedPrompt` matches, or `null` on partial/mismatched prompts.
 */
function consumeUserPromptAt(
  cleanLines: readonly string[],
  promptStartIdx: number,
  maxIdx: number,
  expectedPrompt: string,
  minEndIdx = promptStartIdx,
): number | null {
  const firstLine = cleanLines[promptStartIdx]
  if (
    !firstLine ||
    !AGY_PROMPT_LINE_RE.test(firstLine) ||
    AGY_NUMBERED_PROMPT_RE.test(firstLine)
  ) {
    return null
  }
  const trimmedExpected = expectedPrompt.trim()
  if (!trimmedExpected) return null

  const isPromptEndBoundary = (i: number): boolean => {
    if (i < minEndIdx) return false
    if (i === maxIdx) return true
    const next = cleanLines[i + 1]!
    return !next.trim() || (!next.startsWith('  ') && isPromptBarrier(next))
  }

  const targets = buildAlnumTargets(trimmedExpected)
  if (targets.length === 0) {
    const expectedWs = collapseWs(trimmedExpected.normalize('NFKC'))
    if (!expectedWs) return null
    let offsets = new Set([0])
    for (let i = promptStartIdx; i <= maxIdx; i++) {
      const line = cleanLines[i]!
      if (i > promptStartIdx && !line.trim()) continue
      const rowText = extractPromptRowText(line, i === promptStartIdx)
      if (rowText === null) break
      offsets = advanceCollapsedOffsets(expectedWs, offsets, rowText)
      if (offsets.size === 0) break
      if (offsets.has(expectedWs.length)) {
        return isPromptEndBoundary(i) ? i : null
      }
    }
    return null
  }

  let accAlnum = ''
  let matchedEnd: number | null = null
  let activeTargets = targets

  for (let i = promptStartIdx; i <= maxIdx; i++) {
    const line = cleanLines[i]!
    if (i > promptStartIdx && !line.trim()) {
      for (const target of activeTargets) {
        if (target.tailOffsets !== null) target.sawBlankAfterAlnum = true
      }
      continue
    }

    const rowText = extractPromptRowText(line, i === promptStartIdx)
    if (rowText === null) break

    const rowAlnum = toAlnum(rowText)
    if (rowAlnum.length > 0) {
      accAlnum += rowAlnum
      const nextTargets: AlnumPromptTarget[] = []
      for (const target of activeTargets) {
        if (!target.alnum.startsWith(accAlnum)) continue
        if (accAlnum.length === target.alnum.length) {
          const rowTail = trailingAfterLastAlnum(rowText)
          const offsets = advanceCollapsedOffsets(
            target.tailFull,
            new Set([0]),
            rowTail,
          )
          target.tailOffsets = offsets
          target.sawBlankAfterAlnum = false
          if (
            isPromptEndBoundary(i) &&
            (offsets.has(target.tailFull.length) ||
              !target.hasTrailingSymbolLine)
          ) {
            matchedEnd = i
          }
          if (offsets.size > 0 && !offsets.has(target.tailFull.length)) {
            nextTargets.push(target)
          }
        } else {
          nextTargets.push(target)
        }
      }
      activeTargets = nextTargets
      if (activeTargets.length === 0) break
    } else {
      const nextTargets: AlnumPromptTarget[] = []
      for (const target of activeTargets) {
        if (target.tailOffsets === null) {
          nextTargets.push(target)
          continue
        }
        if (!target.hasTrailingSymbolLine && target.sawBlankAfterAlnum) {
          continue
        }
        const offsets = advanceCollapsedOffsets(
          target.tailFull,
          target.tailOffsets,
          rowText,
        )
        if (offsets.size === 0) continue
        target.tailOffsets = offsets
        if (isPromptEndBoundary(i) && offsets.has(target.tailFull.length)) {
          matchedEnd = i
        }
        if (!offsets.has(target.tailFull.length)) {
          nextTargets.push(target)
        }
      }
      activeTargets = nextTargets
      if (activeTargets.length === 0) break
    }
  }

  return matchedEnd
}

function hasLatestVisiblePromptMatching(
  cleanLines: readonly string[],
  maxIdx: number,
  expectedPrompt: string,
  allowProseBeforeAnchor: boolean,
): boolean {
  for (let i = maxIdx; i >= 0; i--) {
    const line = cleanLines[i]!
    if (!AGY_PROMPT_LINE_RE.test(line) || AGY_NUMBERED_PROMPT_RE.test(line)) {
      continue
    }
    let minEndIdx = i
    while (minEndIdx + 1 <= maxIdx) {
      const next = cleanLines[minEndIdx + 1]!
      if (!next.trim() || next.startsWith('  ') || isPromptBarrier(next)) {
        break
      }
      minEndIdx++
    }
    const promptEndIdx = consumeUserPromptAt(
      cleanLines,
      i,
      maxIdx,
      expectedPrompt,
      minEndIdx,
    )
    if (promptEndIdx === null) return false
    if (!allowProseBeforeAnchor) {
      let hasNonBlank = false
      let hasStepRow = false
      for (let k = promptEndIdx + 1; k <= maxIdx; k++) {
        const between = cleanLines[k]!
        if (!between.trim()) continue
        hasNonBlank = true
        if (
          AGY_TOOL_ROW_RE.test(between) ||
          AGY_THOUGHT_COLLAPSED_RE.test(between) ||
          AGY_THOUGHT_EXPANDED_RE.test(between)
        ) {
          hasStepRow = true
          break
        }
      }
      if (hasNonBlank && !hasStepRow) return false
    }
    return true
  }
  return false
}

function joinAgyLines(
  entries: readonly { text: string; rawClean: string }[],
  width: number,
): string {
  if (entries.length === 0) return ''
  let out = entries[0]!.text
  for (let i = 1; i < entries.length; i++) {
    const cur = entries[i]!.text
    const before = entries[i - 1]!.rawClean
    const wrapped =
      cur.length > 0 &&
      before.length > 0 &&
      CJK_RE.test(edgeChar(before, true)) &&
      CJK_RE.test(edgeChar(cur, false)) &&
      visualWidth(before) >= width - 2
    out += wrapped ? cur : `\n${cur}`
  }
  return out.trimEnd()
}

function stitchScrolled(
  prevText: string | undefined,
  visibleText: string,
): string | null {
  if (!prevText || !visibleText) return null
  const normalized = visibleText.replace(/^\n+/, '')
  const firstNonEmpty = normalized.split('\n').find((l) => l.trim())
  if (!firstNonEmpty || firstNonEmpty.trim().length < 4) return null
  const beforeFlat = prevText.replaceAll('\n', ' ')
  const visibleFlat = normalized.replaceAll('\n', ' ')
  const anchor = firstNonEmpty
  const at = beforeFlat.indexOf(anchor)
  if (
    at < 0 ||
    beforeFlat.indexOf(anchor, at + 1) >= 0 ||
    !visibleFlat.startsWith(beforeFlat.slice(at))
  ) {
    return null
  }
  return prevText.slice(0, at) + normalized
}

function capTextWithTail(
  full: string,
  prevText: string | undefined,
  prevTail: string | undefined,
  maxBytes: number,
): { text: string; tail?: string } {
  if (!full) return { text: '' }
  if (prevTail === undefined && Buffer.byteLength(full, 'utf8') <= maxBytes) {
    return { text: full }
  }
  const keepPrev = prevTail !== undefined && Boolean(prevText)
  return {
    text: keepPrev ? prevText! : truncatePreviewUtf8(full, maxBytes),
    tail: sliceTailSafe(full, maxBytes),
  }
}

/**
 * Extracts fail-closed live streaming prose (and expanded thinking) from an `agy`
 * terminal screen snapshot (plain or ANSI-styled).
 */
export function extractAgySnapshot(
  rawScreen: string,
  previous?: AgyLivePreviewSnapshot | null,
  options?: AgyExtractOptions,
): AgyLivePreviewSnapshot | null {
  if (!rawScreen || options?.isAltBuffer) return null
  const maxBytes = options?.maxBytes ?? DEFAULT_AGY_MAX_BYTES
  const rawLines = rawScreen.split(/\r?\n/).map((l) => l.trimEnd())
  const cleanLines = rawLines.map((l) => stripAnsi(l).trimEnd())
  while (cleanLines.length > 0 && !cleanLines.at(-1)!.trim()) {
    cleanLines.pop()
    rawLines.pop()
  }
  if (cleanLines.length < 4) return null

  // 1. Anchor bottom composer rule and active working footer (`esc to cancel`).
  let bottomDiv = -1
  let footerRows = 0
  const footerLines: string[] = []
  for (let i = cleanLines.length - 1; i >= 0 && footerRows <= 4; i--) {
    const trimmed = cleanLines[i]!.trim()
    if (!trimmed) continue
    if (SOLID_RULE_RE.test(trimmed)) {
      bottomDiv = i
      break
    }
    if (AGY_MODAL_HINT_RE.test(trimmed) || AGY_IDLE_FOOTER_RE.test(trimmed)) {
      return null
    }
    footerLines.push(trimmed)
    footerRows++
  }
  if (bottomDiv < 2 || footerRows === 0) return null
  if (!AGY_WORKING_FOOTER_RE.test(footerLines.join(' '))) return null
  const screenWidth = cleanLines[bottomDiv]!.trim().length

  // 2. Anchor top composer rule and verify composer contains a valid `>` prompt (no modal/picker).
  let topDiv = -1
  for (let i = bottomDiv - 1; i >= Math.max(0, bottomDiv - 12); i--) {
    const trimmed = cleanLines[i]!.trim()
    if (!trimmed) continue
    if (
      AGY_MODAL_HINT_RE.test(trimmed) ||
      AGY_NUMBERED_PROMPT_RE.test(trimmed)
    ) {
      return null
    }
    if (SOLID_RULE_RE.test(trimmed)) {
      topDiv = i
      break
    }
  }
  if (topDiv < 1) return null
  const composerBody = cleanLines
    .slice(topDiv + 1, bottomDiv)
    .map((l) => l.trim())
    .filter(Boolean)
  if (
    composerBody.length === 0 ||
    !AGY_PROMPT_LINE_RE.test(composerBody[0]!) ||
    AGY_NUMBERED_PROMPT_RE.test(composerBody[0]!)
  ) {
    return null
  }

  // 3. Strip active status/spinner and `└ Tip:` lines immediately above the composer.
  let chatEnd = topDiv - 1
  while (chatEnd >= 0 && !cleanLines[chatEnd]!.trim()) chatEnd--
  if (chatEnd < 0) return null
  if (AGY_TIP_RE.test(cleanLines[chatEnd]!)) {
    chatEnd--
    while (chatEnd >= 0 && !cleanLines[chatEnd]!.trim()) chatEnd--
  }
  if (chatEnd < 0) return null
  if (AGY_SPINNER_RE.test(cleanLines[chatEnd]!)) {
    chatEnd--
  } else if (
    chatEnd >= 1 &&
    !cleanLines[chatEnd]!.startsWith('  ') &&
    AGY_SPINNER_RE.test(cleanLines[chatEnd - 1]!)
  ) {
    chatEnd -= 2
  }
  while (chatEnd >= 0 && !cleanLines[chatEnd]!.trim()) chatEnd--
  if (chatEnd < 0) return null

  // 4. Current assistant output in `agy` is always 2-space indented.
  if (!cleanLines[chatEnd]!.startsWith('  ')) return null

  let anchorIdx = chatEnd
  while (
    anchorIdx >= 0 &&
    (!cleanLines[anchorIdx]!.trim() || cleanLines[anchorIdx]!.startsWith('  '))
  ) {
    anchorIdx--
  }

  let scrolled = false
  let expandedThinking = false
  let anchoredToTool = false
  let startIdx = 0
  if (anchorIdx < 0) {
    if (!previous || (!previous.text && !previous.thinking)) return null
    scrolled = true
  } else {
    const anchorLine = cleanLines[anchorIdx]!
    if (
      AGY_THOUGHT_EXPANDED_RE.test(anchorLine) ||
      AGY_THOUGHT_COLLAPSED_RE.test(anchorLine) ||
      AGY_TOOL_ROW_RE.test(anchorLine)
    ) {
      expandedThinking = AGY_THOUGHT_EXPANDED_RE.test(anchorLine)
      anchoredToTool = AGY_TOOL_ROW_RE.test(anchorLine)
      if (
        !previous &&
        !options?.afterToolStep &&
        options?.lastUserPrompt &&
        !hasLatestVisiblePromptMatching(
          cleanLines,
          anchorIdx - 1,
          options.lastUserPrompt,
          anchoredToTool,
        )
      ) {
        return null
      }
      startIdx = anchorIdx + 1
    } else {
      // Direct-prompt branch: without `lastUserPrompt`, 2-space-indented prompt
      // continuations are indistinguishable from assistant prose, so fail closed.
      if (!options?.lastUserPrompt) return null
      const promptStartIdx = findUserPromptStartAt(cleanLines, anchorIdx)
      if (promptStartIdx < 0) return null
      const promptEndIdx = consumeUserPromptAt(
        cleanLines,
        promptStartIdx,
        chatEnd,
        options.lastUserPrompt,
        anchorIdx,
      )
      if (promptEndIdx === null) return null
      startIdx = promptEndIdx + 1
    }
  }

  while (startIdx <= chatEnd && !cleanLines[startIdx]!.trim()) startIdx++
  if (startIdx > chatEnd) return null

  // 5. Partition expanded thinking (if under `▾ Thought` or continuing scrolled thinking)
  //    vs normal 2-space-indented prose.
  const thinkingEntries: { text: string; rawClean: string }[] = []
  const proseEntries: { text: string; rawClean: string }[] = []
  const pendingBlanks: { text: string; rawClean: string }[] = []
  let inProse = scrolled
    ? Boolean(previous?.text && !previous.thinking)
    : !expandedThinking

  for (let i = startIdx; i <= chatEnd; i++) {
    const clean = cleanLines[i]!
    if (!clean.trim()) {
      if (inProse) proseEntries.push({ text: '', rawClean: '' })
      else if (thinkingEntries.length > 0) {
        pendingBlanks.push({ text: '', rawClean: '' })
      }
      continue
    }
    const unindented = clean.startsWith('  ') ? clean.slice(2) : clean
    if (!inProse) {
      const style = analyzeAgyRowStyle(rawLines[i]!)
      if (
        style.isMutedThinking ||
        (thinkingEntries.length > 0 &&
          pendingBlanks.length === 0 &&
          !style.hasPlainDefaultProse)
      ) {
        if (pendingBlanks.length > 0) {
          thinkingEntries.push(...pendingBlanks)
          pendingBlanks.length = 0
        }
        thinkingEntries.push({ text: unindented, rawClean: clean })
        continue
      }
      inProse = true
      pendingBlanks.length = 0
    }
    if (
      AGY_PROSE_TOOL_LINE_RE.test(unindented) ||
      (anchoredToTool && AGY_TOOL_CONNECTOR_LINE_RE.test(unindented))
    ) {
      return null
    }
    proseEntries.push({ text: unindented, rawClean: clean })
  }

  if (expandedThinking && thinkingEntries.length === 0) return null

  let visibleThinking = joinAgyLines(thinkingEntries, screenWidth)
  let visibleProse = joinAgyLines(proseEntries, screenWidth)
  if (visibleProse && AGY_EXPAND_RE.test(visibleProse)) {
    return null
  }
  if (!visibleThinking && !visibleProse) return null

  if (scrolled) {
    if (visibleThinking && visibleProse) {
      const stitchedThinking = stitchScrolled(
        previous?.thinkingTail ?? previous?.thinking,
        visibleThinking,
      )
      visibleThinking =
        stitchedThinking ?? previous?.thinking ?? visibleThinking
    } else if (visibleThinking) {
      const stitched = stitchScrolled(
        previous?.thinkingTail ?? previous?.thinking,
        visibleThinking,
      )
      if (!stitched) return null
      visibleThinking = stitched
    } else {
      const stitched = stitchScrolled(
        previous?.tail ?? previous?.text,
        visibleProse,
      )
      if (!stitched) return null
      visibleProse = stitched
      if (previous?.thinking) visibleThinking = previous.thinking
    }
  }

  const proseCapped = capTextWithTail(
    visibleProse,
    previous?.text,
    previous?.tail,
    maxBytes,
  )
  const thinkingCapped = capTextWithTail(
    visibleThinking,
    previous?.thinking,
    previous?.thinkingTail,
    maxBytes,
  )
  if (!proseCapped.text && !thinkingCapped.text) return null

  return {
    text: proseCapped.text,
    ...(thinkingCapped.text ? { thinking: thinkingCapped.text } : {}),
    ...(proseCapped.tail ? { tail: proseCapped.tail } : {}),
    ...(thinkingCapped.tail ? { thinkingTail: thinkingCapped.tail } : {}),
  }
}
