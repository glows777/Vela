/**
 * Fail-closed Layer 1 ANSI-styled PTY preview extractor and bounded observe-only
 * `terminal.attach` snapshot reader for `pi` (`@earendil-works/pi-coding-agent`).
 *
 * `pi` only writes `.jsonl` at `message_end`, so live thinking and prose exist solely
 * on its alternate-screen TUI while streaming. Using `herdr-core`'s observe-only
 * first-paint ANSI stream lets us separate full-row background-filled user/tool boxes
 * (`48;...`), italic reasoning rows (`SGR 3`), and normal assistant prose deterministically.
 */

import type { HerdrTerminal } from '../../shared/herdr.ts'
import {
  edgeChar,
  LIVE_PREVIEW_MAX_BYTES,
  markdownAlnumForms,
  sliceTailSafe,
  truncatePreviewUtf8,
  visualWidth,
} from '../../shared/herdr-live-match.ts'
import type { HerdrClient } from './client.ts'

const STYLED_SCREEN_MAX_BYTES = 256 * 1024
const DEFAULT_LOCAL_IDLE_MS = 30
const DEFAULT_LOCAL_TIMEOUT_MS = 600
const DEFAULT_REMOTE_TIMEOUT_MS = 1500
const SYNC_UPDATE_START = '\x1b[?2026h'
const ALT_SCREEN_ENTER_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: locate alternate-screen enter escape in attach first paint
  /\x1b\[\?(?:1049|1047|47)h/g
const ANSI_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ECMA-48 CSI/OSC/charset sequences and CAN control
  /\x18|\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b\r\n]*(?:\x07|\x1b\\)|[()][A-Za-z0-9])/g
const SGR_AT_START_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: parse SGR sequences for bg-fill and italic classification
  /^\x1b\[([0-9;]*)m/
const OTHER_ANSI_AT_START_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: skip non-SGR ECMA-48 CSI/OSC/CAN sequences
  /^(?:\x18|\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b\r\n]*(?:\x07|\x1b\\)|[()][A-Za-z0-9]))/

const SOLID_RULE_RE = /^[─━]{8,}$/
const PI_WORKING_TOP_BORDER_RE =
  /^─{1,3}\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏](?:\s+Working(?:\.\.\.)?|\s*(?:─|$))/u
const PI_NON_STREAM_STATUS_RE =
  /\b(?:retrying|compacting|auto-compacting|summarizing)\b/i
const PI_STANDALONE_WORKING_RE =
  /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+Working(?:\.\.\.)?(?:\s|$)/u
const PI_MODAL_HINT_RE =
  /(?:↑\/↓\s*(?:to\s+)?navigate|↑↓\s*(?:to\s+)?navigate|\besc\s+to\s+(?:cancel|close|back|exit|go back)\b|\benter\s+to\s+(?:select|confirm|submit)\b|\bsearch\s+models\b|\bfilter\s+models\b|\btype\s+to\s+filter\b|\bselect\s+(?:a\s+)?(?:model|thinking|session)\b|\(reverse-i-search\)|\bbck-i-search:)/i
const PI_DEQUEUE_HINT_RE = /^\s*↳\s+.+\s+to edit all queued messages\s*$/iu
const PI_QUEUED_ROW_RE = /^\s*(?:Steering|Follow-up):\s/i
const PI_BANNER_CHROME_RE =
  /^\s*(?:▀▀█\s+v[\d.]+|█▀\s*█\s+escape\s+interrupt|Press\s+ctrl\+o\s+to\s+show|Pi\s+can\s+explain\s+its\s+own\s+features|\[(?:Context|Skills|Extensions)\]\s*$)/i
const CJK_RE = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u

export type PiLivePreviewSnapshot = {
  text: string
  thinking?: string
  tail?: string
  thinkingTail?: string
}

export type PiExtractOptions = {
  lastUserPrompt?: string | null
  afterToolStep?: boolean
  maxBytes?: number
}

function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '')
}

function collapseWs(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

function sliceAfterAltScreen(rawAttach: string): string {
  let screen = rawAttach
  ALT_SCREEN_ENTER_RE.lastIndex = 0
  let lastAltEnd = -1
  for (
    let m = ALT_SCREEN_ENTER_RE.exec(screen);
    m;
    m = ALT_SCREEN_ENTER_RE.exec(screen)
  ) {
    lastAltEnd = m.index + m[0].length
  }
  if (lastAltEnd >= 0) {
    screen = screen.slice(lastAltEnd)
    // Strip mode/tab-stop setup sequences up to the initial cursor-home before row 0.
    const homeIdx = screen.indexOf('\x1b[H')
    if (homeIdx >= 0 && homeIdx < 1024) {
      screen = screen.slice(homeIdx + 3)
    }
  }
  return screen
}

function hasPostAltSyncBoundary(rawAttach: string): boolean {
  const screen = sliceAfterAltScreen(rawAttach)
  const firstNewline = screen.indexOf('\n')
  return (
    firstNewline >= 0 && screen.indexOf(SYNC_UPDATE_START, firstNewline) >= 0
  )
}

function isolatePiAttachScreen(rawAttach: string): string {
  const screen = sliceAfterAltScreen(rawAttach)
  const firstNewline = screen.indexOf('\n')
  if (firstNewline >= 0) {
    const syncIdx = screen.indexOf(SYNC_UPDATE_START, firstNewline)
    if (syncIdx >= 0) return screen.slice(0, syncIdx)
  }
  return screen
}

type PiRowStyle = {
  startsWithBg: boolean
  isThinkingRow: boolean
  hasPlainDefaultProse: boolean
  hasVisible: boolean
}

function analyzePiRowStyle(rawLine: string): PiRowStyle {
  let bg = false
  let fg = false
  let faint = false
  let italic = false
  let sawFirstCell = false
  let startsWithBg = false
  let hasVisible = false
  let italicStyledChars = 0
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
            bg = false
            fg = false
            faint = false
            italic = false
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
          } else if ((c >= 40 && c <= 47) || (c >= 100 && c <= 107)) {
            bg = true
          } else if (c === 49) {
            bg = false
          } else if (c === 48 || c === 38 || c === 58) {
            if (codes[i + 1] === 5 && codes[i + 2] !== undefined) {
              if (c === 48) bg = true
              else if (c === 38) fg = true
              i += 2
            } else if (codes[i + 1] === 2 && codes[i + 4] !== undefined) {
              if (c === 48) bg = true
              else if (c === 38) fg = true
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
    if (!sawFirstCell) {
      sawFirstCell = true
      startsWithBg = bg
    }
    if (!/\s/.test(ch)) {
      hasVisible = true
      if (italic && (fg || faint)) italicStyledChars++
      else if (!italic && !fg && !faint) plainDefaultChars++
    }
    pos++
  }

  return {
    startsWithBg,
    // `pi` renders thinking via Markdown with `{ color: fg("thinkingText"), italic: true }`.
    // Inline `codespan` and `listBullet` omit SGR 3 while keeping explicit fg, so a thinking
    // line has styled italic words (`italicStyledChars > 0`) and zero default-fg prose chars.
    isThinkingRow:
      hasVisible && italicStyledChars > 0 && plainDefaultChars === 0,
    hasPlainDefaultProse: plainDefaultChars > 0,
    hasVisible,
  }
}

function boxMatchesPrompt(
  boxText: string,
  lastUserPrompt: string,
  clippedTop: boolean,
): boolean {
  const promptForms = markdownAlnumForms(lastUserPrompt)
  if (!promptForms.stripped) {
    const wsBox = collapseWs(boxText.normalize('NFKC'))
    const wsPrompt = collapseWs(lastUserPrompt.normalize('NFKC'))
    if (!wsBox || !wsPrompt) return false
    return wsBox === wsPrompt || (clippedTop && wsPrompt.endsWith(wsBox))
  }
  const boxForms = markdownAlnumForms(boxText)
  if (!boxForms.stripped) return false
  if (
    boxForms.stripped === promptForms.stripped ||
    boxForms.stripped === promptForms.withUrls ||
    boxForms.withUrls === promptForms.withUrls
  ) {
    return true
  }
  if (clippedTop && boxForms.stripped.length >= 12) {
    return (
      promptForms.stripped.endsWith(boxForms.stripped) ||
      promptForms.withUrls.endsWith(boxForms.stripped) ||
      promptForms.withUrls.endsWith(boxForms.withUrls)
    )
  }
  return false
}

function hasMatchingUserBox(
  rawLines: readonly string[],
  cleanLines: readonly string[],
  styles: PiRowStyle[],
  boxedBoundary: number,
  lastUserPrompt: string,
): boolean {
  let i = boxedBoundary
  while (i >= 0) {
    styles[i] ??= analyzePiRowStyle(rawLines[i]!)
    if (!styles[i]!.startsWithBg) {
      i--
      continue
    }
    const boxEnd = i
    let boxStart = i
    while (boxStart > 0) {
      styles[boxStart - 1] ??= analyzePiRowStyle(rawLines[boxStart - 1]!)
      if (!styles[boxStart - 1]!.startsWithBg) break
      boxStart--
    }
    const boxText = cleanLines.slice(boxStart, boxEnd + 1).join('\n')
    if (boxMatchesPrompt(boxText, lastUserPrompt, boxStart === 0)) return true
    i = boxStart - 1
  }
  return false
}

function matchPromptEndRow(
  cleanLines: readonly string[],
  startRow: number,
  endRow: number,
  lastUserPrompt: string | null | undefined,
): number {
  if (!lastUserPrompt) return -1
  const expected = markdownAlnumForms(lastUserPrompt)
  const useAlnum = Boolean(expected.stripped)
  const targets = useAlnum
    ? expected.withUrls !== expected.stripped
      ? [expected.stripped, expected.withUrls]
      : [expected.stripped]
    : [collapseWs(lastUserPrompt.normalize('NFKC'))].filter(Boolean)
  if (targets.length === 0) return -1
  const norm = (line: string) =>
    useAlnum
      ? markdownAlnumForms(line).stripped
      : collapseWs(line.normalize('NFKC'))
  const sep = useAlnum ? '' : ' '

  for (let i = endRow; i >= startRow; i--) {
    const row = norm(cleanLines[i]!)
    if (!row) continue
    for (const target of targets) {
      if (!target.endsWith(row)) continue
      let acc = row
      if (acc === target) return i
      for (let s = i - 1; s >= startRow; s--) {
        const prev = norm(cleanLines[s]!)
        if (!prev) continue
        acc = prev + sep + acc
        if (acc === target) return i
        if (acc.length >= target.length || !target.endsWith(acc)) break
      }
    }
  }
  return -1
}

function joinPiLines(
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
  const normalizedVisible = visibleText.replace(/^\n+/, '')
  const firstNonEmpty = normalizedVisible.split('\n').find((l) => l.trim())
  if (!firstNonEmpty || firstNonEmpty.trim().length < 4) return null
  const beforeFlat = prevText.replaceAll('\n', ' ')
  const visibleFlat = normalizedVisible.replaceAll('\n', ' ')
  const anchor = firstNonEmpty
  const at = beforeFlat.indexOf(anchor)
  if (
    at < 0 ||
    beforeFlat.indexOf(anchor, at + 1) >= 0 ||
    !visibleFlat.startsWith(beforeFlat.slice(at))
  ) {
    return null
  }
  return prevText.slice(0, at) + normalizedVisible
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
  return {
    text:
      prevTail !== undefined && prevText
        ? prevText
        : truncatePreviewUtf8(full, maxBytes),
    tail: sliceTailSafe(full, maxBytes),
  }
}

/**
 * Extracts fail-closed live streaming `thinking` and `text` from an ANSI-styled `pi`
 * alternate-screen snapshot (`terminal.attach({ observe: true, history: 0 })`).
 * Returns `null` when idle, compacting/retrying, showing a modal/selector, tool-only, or unanchored.
 */
export function extractPiSnapshot(
  rawStyledScreen: string,
  previous?: PiLivePreviewSnapshot | null,
  options?: PiExtractOptions,
): PiLivePreviewSnapshot | null {
  if (!rawStyledScreen) return null
  const maxBytes = options?.maxBytes ?? LIVE_PREVIEW_MAX_BYTES
  const screen = isolatePiAttachScreen(rawStyledScreen)
  const rawLines = screen.split(/\r?\n/).map((l) => l.trimEnd())
  const cleanLines = rawLines.map((l) => stripAnsi(l).trimEnd())
  while (cleanLines.length > 0 && !cleanLines.at(-1)!.trim()) {
    cleanLines.pop()
    rawLines.pop()
  }
  if (cleanLines.length < 4) return null

  // 1. Anchor bottom editor rule + footer (fail closed on modal/selector hints).
  let bottomDiv = -1
  let footerRows = 0
  for (let i = cleanLines.length - 1; i >= 0 && footerRows <= 4; i--) {
    const trimmed = cleanLines[i]!.trim()
    if (!trimmed) continue
    if (SOLID_RULE_RE.test(trimmed)) {
      bottomDiv = i
      break
    }
    if (PI_MODAL_HINT_RE.test(trimmed)) return null
    footerRows++
  }
  if (bottomDiv < 2 || footerRows === 0) return null
  const screenWidth = cleanLines[bottomDiv]!.trim().length

  // 2. Anchor active working top rule (embedded `── ⠋ Working ──` or standalone `⠋ Working`).
  let topDiv = -1
  let chatEnd = -1
  for (let i = bottomDiv - 1; i >= Math.max(0, bottomDiv - 20); i--) {
    const trimmed = cleanLines[i]!.trim()
    if (!trimmed) continue
    if (PI_MODAL_HINT_RE.test(trimmed) || /\(active\)\s*$/i.test(trimmed)) {
      return null
    }
    if (PI_WORKING_TOP_BORDER_RE.test(trimmed)) {
      if (PI_NON_STREAM_STATUS_RE.test(trimmed)) return null
      topDiv = i
      chatEnd = i - 1
      break
    }
    if (SOLID_RULE_RE.test(trimmed)) {
      // Fallback for non-embedded status indicator right above top border.
      let statusIdx = -1
      for (let j = i - 1; j >= Math.max(0, i - 3); j--) {
        const st = cleanLines[j]!.trim()
        if (!st) continue
        if (
          PI_STANDALONE_WORKING_RE.test(st) &&
          !PI_NON_STREAM_STATUS_RE.test(st)
        ) {
          statusIdx = j
        }
        break
      }
      if (statusIdx < 0) return null
      topDiv = i
      chatEnd = statusIdx - 1
      break
    }
  }
  if (topDiv < 1 || chatEnd < 0) return null

  // 3. Trim trailing blanks and any queued Steering/Follow-up block above the editor.
  while (chatEnd >= 0 && !cleanLines[chatEnd]!.trim()) chatEnd--
  if (chatEnd < 0) return null
  if (PI_DEQUEUE_HINT_RE.test(cleanLines[chatEnd]!)) {
    chatEnd--
    while (
      chatEnd >= 0 &&
      (!cleanLines[chatEnd]!.trim() ||
        PI_QUEUED_ROW_RE.test(cleanLines[chatEnd]!))
    ) {
      chatEnd--
    }
    if (chatEnd < 0) return null
  }

  // 4. Classify rows in `0..chatEnd` to locate the latest boxed user/tool boundary.
  const styles: PiRowStyle[] = new Array(chatEnd + 1)
  let boxedBoundary = -1
  let bannerBoundary = -1
  for (let i = chatEnd; i >= 0; i--) {
    const style = analyzePiRowStyle(rawLines[i]!)
    styles[i] = style
    if (boxedBoundary < 0 && style.startsWithBg) {
      boxedBoundary = i
      break
    }
    if (bannerBoundary < 0 && PI_BANNER_CHROME_RE.test(cleanLines[i]!)) {
      bannerBoundary = i
    }
  }

  let startIdx = -1
  let scrolled = false
  if (boxedBoundary >= 0) {
    // On Frame 0 (`!previous`) before any tool step has committed, verify the active
    // turn's `lastUserPrompt` is already rendered inside a boxed user message so a
    // previous turn's completed answer never leaks before `pi-tui` paints the new prompt.
    if (
      !previous &&
      !options?.afterToolStep &&
      options?.lastUserPrompt &&
      !hasMatchingUserBox(
        rawLines,
        cleanLines,
        styles,
        boxedBoundary,
        options.lastUserPrompt,
      )
    ) {
      return null
    }
    startIdx = boxedBoundary + 1
  } else {
    const searchStart = bannerBoundary >= 0 ? bannerBoundary + 1 : 0
    const promptEnd = matchPromptEndRow(
      cleanLines,
      searchStart,
      chatEnd,
      options?.lastUserPrompt,
    )
    if (promptEnd >= 0) {
      startIdx = promptEnd + 1
    } else if (bannerBoundary >= 0) {
      // Startup banner is still visible with no user prompt box beneath it: fail closed.
      return null
    } else if (previous && (previous.text || previous.thinking)) {
      startIdx = 0
      scrolled = true
    } else {
      return null
    }
  }

  while (startIdx <= chatEnd && !cleanLines[startIdx]!.trim()) startIdx++
  if (startIdx > chatEnd) return null

  // Ensure row styles are populated for `startIdx..chatEnd` when loop broke early.
  for (let i = startIdx; i <= chatEnd; i++) {
    styles[i] ??= analyzePiRowStyle(rawLines[i]!)
  }

  // 5. Partition current assistant message into leading italic thinking vs prose.
  const thinkingEntries: { text: string; rawClean: string }[] = []
  const proseEntries: { text: string; rawClean: string }[] = []
  const pendingBlanks: { text: string; rawClean: string }[] = []
  // When continuing scrolled-off prose that had no thinking block, stay in prose mode.
  let inProse = Boolean(scrolled && previous?.text && !previous.thinking)

  for (let i = startIdx; i <= chatEnd; i++) {
    const clean = cleanLines[i]!
    const style = styles[i]!
    if (!clean.trim()) {
      if (inProse) proseEntries.push({ text: '', rawClean: '' })
      else if (thinkingEntries.length > 0)
        pendingBlanks.push({ text: '', rawClean: '' })
      continue
    }
    // Strip `pi`'s standard 1-space `outputPad` left margin while keeping deeper indents.
    const unpadded = clean.startsWith(' ') ? clean.slice(1) : clean
    const continuesStyledThinkingWrap =
      !inProse &&
      thinkingEntries.length > 0 &&
      pendingBlanks.length === 0 &&
      !style.hasPlainDefaultProse
    if (!inProse && (style.isThinkingRow || continuesStyledThinkingWrap)) {
      if (pendingBlanks.length > 0) {
        thinkingEntries.push(...pendingBlanks)
        pendingBlanks.length = 0
      }
      thinkingEntries.push({ text: unpadded, rawClean: clean })
    } else {
      inProse = true
      pendingBlanks.length = 0
      proseEntries.push({ text: unpadded, rawClean: clean })
    }
  }

  let visibleThinking = joinPiLines(thinkingEntries, screenWidth)
  let visibleProse = joinPiLines(proseEntries, screenWidth)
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

export type StyledScreenReader = {
  read: (address: string) => Promise<{ text: string; complete: boolean }>
  abortAll: () => void
}

/**
 * Creates a bounded observe-only `terminal.attach({ observe: true, history: 0 })` reader
 * for `HerdrLivePreviewPoller` (`pi`), racing `attach()` against timeout/abort, closing
 * late-resolving handles, and failing closed on 256 KiB cap truncation before sync boundary.
 */
export function createStyledScreenReader(input: {
  attach: HerdrClient['attach']
  findTerminal: (address: string) => HerdrTerminal | undefined
  isLocal: (machine: string | null) => boolean
  isStopped: () => boolean
  idleMs?: number
  localTimeoutMs?: number
  remoteTimeoutMs?: number
}): StyledScreenReader {
  const activeAborts = new Set<() => void>()
  const idleMs = Math.max(5, input.idleMs ?? DEFAULT_LOCAL_IDLE_MS)
  const localTimeoutMs = Math.max(
    20,
    input.localTimeoutMs ?? DEFAULT_LOCAL_TIMEOUT_MS,
  )
  const remoteTimeoutMs = Math.max(
    20,
    input.remoteTimeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS,
  )

  return {
    abortAll() {
      for (const abort of [...activeAborts]) abort()
      activeAborts.clear()
    },
    async read(address: string): Promise<{ text: string; complete: boolean }> {
      if (input.isStopped()) return { text: '', complete: false }
      const terminal = input.findTerminal(address)
      if (terminal?.state !== 'live') {
        return { text: '', complete: false }
      }
      const timeoutMs = input.isLocal(terminal.machine)
        ? localTimeoutMs
        : remoteTimeoutMs
      const chunks: Uint8Array[] = []
      let totalBytes = 0
      let unackedBytes = 0
      let hitByteCap = false
      let settled = false
      let aborted = false
      let settleReason: 'idle' | 'close' | 'sync' | 'cap' | 'abort' | null =
        null
      let settleResolve: (() => void) | null = null
      let abortResolve: (() => void) | null = null
      let idleTimer: ReturnType<typeof setTimeout> | undefined
      let hardTimer: ReturnType<typeof setTimeout> | undefined

      const finish = (reason: 'idle' | 'close' | 'sync' | 'cap' | 'abort') => {
        if (settled) return
        settled = true
        settleReason = reason
        activeAborts.delete(abort)
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer)
          idleTimer = undefined
        }
        if (hardTimer !== undefined) {
          clearTimeout(hardTimer)
          hardTimer = undefined
        }
        settleResolve?.()
      }
      const abort = () => {
        aborted = true
        abortResolve?.()
        finish('abort')
      }
      activeAborts.add(abort)

      let handle: Awaited<ReturnType<HerdrClient['attach']>> | null = null
      try {
        const done = new Promise<void>((resolve) => {
          settleResolve = resolve
        })
        const abortedSignal = new Promise<void>((resolve) => {
          abortResolve = resolve
        })
        hardTimer = setTimeout(abort, timeoutMs)
        hardTimer.unref?.()
        const attachPromise = input.attach(
          {
            terminal: terminal.address,
            cols: terminal.cols > 0 ? terminal.cols : 120,
            rows: terminal.rows > 0 ? terminal.rows : 40,
            observe: true,
            history: 0,
          },
          {
            onData: (data) => {
              if (settled || input.isStopped()) return
              const remaining = STYLED_SCREEN_MAX_BYTES - totalBytes
              if (remaining > 0) {
                const truncated = data.byteLength > remaining
                const slice = truncated ? data.subarray(0, remaining) : data
                chunks.push(slice)
                totalBytes += slice.byteLength
                if (truncated) hitByteCap = true
                if (handle) {
                  handle.ack(data.byteLength)
                } else {
                  unackedBytes += data.byteLength
                }
              }
              if (totalBytes >= STYLED_SCREEN_MAX_BYTES) {
                hitByteCap = true
                finish('cap')
                return
              }
              // Finish immediately once a live sync-update frame begins after the alt-screen first paint
              // so fast token streams (>35 tok/s) never starve the idle timer until `hardTimer`.
              if (
                data.includes(0x1b) &&
                hasPostAltSyncBoundary(Buffer.concat(chunks).toString('utf8'))
              ) {
                finish('sync')
                return
              }
              if (idleTimer !== undefined) clearTimeout(idleTimer)
              idleTimer = setTimeout(() => finish('idle'), idleMs)
              idleTimer.unref?.()
            },
            onClose: () => finish('close'),
          },
        )
        const raced = await Promise.race([
          attachPromise.then(
            (attached) => ({ kind: 'attached' as const, handle: attached }),
            (error) => ({ kind: 'error' as const, error }),
          ),
          abortedSignal.then(() => ({ kind: 'aborted' as const })),
        ])
        if (raced.kind === 'error') {
          if (!input.isStopped() && !aborted) throw raced.error
          return { text: '', complete: false }
        }
        if (raced.kind !== 'attached') {
          void attachPromise.then(
            (late) => late.close().catch(() => {}),
            () => {},
          )
          return { text: '', complete: false }
        }
        handle = raced.handle
        if (input.isStopped() || aborted) {
          finish('abort')
          return { text: '', complete: false }
        }
        if (unackedBytes > 0) {
          handle.ack(unackedBytes)
          unackedBytes = 0
        }
        await done
        if (input.isStopped() || totalBytes === 0) {
          return { text: '', complete: false }
        }
        const raw = Buffer.concat(chunks).toString('utf8')
        const hasSync = hasPostAltSyncBoundary(raw)
        if ((settleReason === 'abort' || hitByteCap) && !hasSync) {
          return { text: '', complete: false }
        }
        return { text: raw, complete: true }
      } finally {
        finish('abort')
        await handle?.close().catch(() => {})
      }
    },
  }
}
