/**
 * Pure fail-closed detector that masks:
 * 1. Legacy fence-stripped `vela-ui` code blocks in external CLI Herdr PTY live
 *    previews (`agy`, `claude`, `codex`, `pi`) before `transcript.jsonl` commits.
 * 2. Verified `agy 1.6.3` PTY stripped-MDX naked JS lines (`engine === 'agy' && source === 'pty'`),
 *    where Antigravity's TUI strips `<vela-js>` / `<Slider />` tags and leaks raw JS lines.
 *
 * Passes through `source === 'structured'` (`vela` / `pi`) AND `claude`/`codex` full-message
 * MDX (`<vela-js>` / allowlisted primitives) untouched so MDX streams live.
 *
 * Zero imports to guarantee an acyclic dependency graph.
 */

export type MaskedIntelligentUiPreview = {
  readonly prose: string
  readonly maskedIntelligentUi: boolean
}

export type MaskIntelligentUiOptions = {
  readonly engine?: string | null
  readonly source?: 'structured' | 'pty'
}

const FENCED_VELA_UI_RE =
  /(?:^|\r?\n)[ \t]*(?:`{3,}|~{3,})[ \t]*vela-ui(?:\s|$)/i
const FENCE_DELIM_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/

const IMPORT_STMT_RE =
  /^[ \t]*import\s+(?:type\s+)?(?:[\w*{}\s,]+\s+from\s+['"`]|['"`])/
const LOWERCASE_HTML_TAG_RE =
  /<(?:div|span|p|a|ul|ol|li|h[1-6]|section|article|main|header|footer|nav|aside|form|button|input|label|select|option|textarea|table|thead|tbody|tr|td|th|img|svg|rect|circle|path|br|hr|pre|code)(?=[\s/>]|$)/

const JSX_PRIMITIVE_LINE_RE =
  /^[ \t]*(?:return\s*\(?|\{[^`\n]*(?:&&|\|\||\?|:|=>)\s*\(?|\(?)\s*<(?:Stack|Row|Grid|Divider|Card|Heading|Text|Metric|Badge|Table|Chart|Diff|Steps|Tabs|Slider|Toggle|Input|Select|Choice|Markdown|Button|Svg)(?=[\s/>]|$)/

const VELA_ACTION_CALL_RE = /(?:^|[^\w$`])(?:sendToAgent|copyText)\s*\(/

const LABEL_FOLLOWUP_RE =
  /^(?:(?:const|let|var)\s+(?:\[|\{|[A-Za-z_$][\w$]*\s*(?::[^=\n]+)?=)|export\s+default\b|function\s+[A-Za-z_$]|return\s*(?:\(|<)|\/\/)/
const LABEL_HOOK_RE =
  /\b(?:useState|useMemo|useRef|useEffect)\s*(?:<[^>\n]+>)?\(/

const ANCHOR_USESTATE_RE =
  /^[ \t]*(?:const|let)\s+\[\s*[A-Za-z_$][\w$]*\s*,\s*[A-Za-z_$][\w$]*\s*\]\s*=\s*useState\s*(?:<[^>\n]+>)?\s*\(/
const ANCHOR_HOOK_RE =
  /^[ \t]*(?:const|let)\s+[A-Za-z_$][\w$]*\s*=\s*(?:useMemo|useRef)\s*(?:<[^>\n]+>)?\s*\(/
const ANCHOR_USEEFFECT_RE = /^[ \t]*useEffect\s*\(/
const ANCHOR_HOOK_CONTINUATION_RE =
  /^[ \t]*(?:useState|useMemo|useRef)\s*(?:<[^>\n]+>)?\s*\(/
const ANCHOR_VELA_ACTION_LINE_RE =
  /^[ \t]*(?:(?:const|let|var)\s+[^=\n]+=\s*.*)?(?:sendToAgent|copyText)\s*\(/
const ANCHOR_EXPORT_RE = /^[ \t]*export\s+default\s+(?:function\b|\()/
const ANCHOR_RETURN_RE =
  /^[ \t]*return\s*(?:\(\s*$|\(?\s*<(?:Stack|Row|Grid|Divider|Card|Heading|Text|Metric|Badge|Table|Chart|Diff|Steps|Tabs|Slider|Toggle|Input|Select|Choice|Markdown|Button|Svg)(?=[\s/>]|$))/

const PREAMBLE_DECL_START_RE =
  /^(?:(?:const|let|var)\s+(?:[A-Za-z_$][\w$]*|\{|\[)|(?:function|type|interface)\s+[A-Za-z_$][\w$]*|export\s+default\b)/
const NON_VELA_UI_LANG_HEADER_RE =
  /^(?:tsx|jsx|ts|typescript|js|javascript|html|vue|svelte)$/i
const CLOSING_DELIM_TAIL_RE = /[}\])];?$/
const MAX_PREAMBLE_WALK_LINES = 40

function computeFenceMask(lines: readonly string[]): boolean[] {
  const inFence = new Array<boolean>(lines.length).fill(false)
  let openChar: '`' | '~' | null = null
  let openLen = 0
  for (let i = 0; i < lines.length; i++) {
    const match = FENCE_DELIM_RE.exec(lines[i]!)
    if (match) {
      const ticks = match[1]!
      const rest = match[2]!
      inFence[i] = true
      if (openChar === null) {
        openChar = ticks[0] as '`' | '~'
        openLen = ticks.length
      } else if (
        ticks[0] === openChar &&
        ticks.length >= openLen &&
        rest.trim() === ''
      ) {
        openChar = null
        openLen = 0
      }
      continue
    }
    inFence[i] = openChar !== null
  }
  return inFence
}

function hasDisqualifierInTail(
  lines: readonly string[],
  inFence: readonly boolean[],
  startIdx: number,
): boolean {
  for (let i = startIdx; i < lines.length; i++) {
    if (inFence[i]) continue
    const line = lines[i]!
    if (IMPORT_STMT_RE.test(line) || LOWERCASE_HTML_TAG_RE.test(line)) {
      return true
    }
  }
  return false
}

function hasAnyUnfencedImport(
  lines: readonly string[],
  inFence: readonly boolean[],
): boolean {
  for (let i = 0; i < lines.length; i++) {
    if (!inFence[i] && IMPORT_STMT_RE.test(lines[i]!)) return true
  }
  return false
}

function delimiterDelta(line: string): number {
  let delta = 0
  let quote: '"' | "'" | '`' | null = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (quote !== null) {
      if (ch === '\\') {
        i++
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '/' && line[i + 1] === '/') break
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '{' || ch === '[' || ch === '(') delta++
    else if (ch === '}' || ch === ']' || ch === ')') delta--
  }
  return delta
}

function findPrecedingBlockDeclStart(
  lines: readonly string[],
  inFence: readonly boolean[],
  closeIdx: number,
): number | null {
  let balance = 0
  const floor = Math.max(0, closeIdx - MAX_PREAMBLE_WALK_LINES)
  for (let k = closeIdx; k >= floor; k--) {
    if (inFence[k]) return null
    balance += delimiterDelta(lines[k]!)
    if (balance >= 0) {
      return PREAMBLE_DECL_START_RE.test(lines[k]!.trim()) ? k : null
    }
  }
  return null
}

function walkBackPreambleStart(
  lines: readonly string[],
  inFence: readonly boolean[],
  anchorIdx: number,
): number {
  let codeStart = anchorIdx
  let i = anchorIdx - 1
  while (i >= 0) {
    let j = i
    while (j >= 0 && !inFence[j] && lines[j]!.trim() === '') j--
    if (j < 0 || inFence[j]) break
    const trimmed = lines[j]!.trim()
    if (trimmed.toLowerCase() === 'vela-ui') {
      codeStart = j
      break
    }
    if (trimmed.startsWith('//') || PREAMBLE_DECL_START_RE.test(trimmed)) {
      codeStart = j
      i = j - 1
      continue
    }
    if (CLOSING_DELIM_TAIL_RE.test(trimmed)) {
      const openIdx = findPrecedingBlockDeclStart(lines, inFence, j)
      if (openIdx !== null) {
        codeStart = openIdx
        i = openIdx - 1
        continue
      }
      if (
        j > 0 &&
        !inFence[j - 1] &&
        /=\s*$/.test(lines[j - 1]!.trim()) &&
        PREAMBLE_DECL_START_RE.test(lines[j - 1]!.trim())
      ) {
        codeStart = j - 1
        i = j - 2
        continue
      }
    }
    break
  }
  return codeStart
}

function hasNonVelaUiLanguageHeaderAbove(
  lines: readonly string[],
  inFence: readonly boolean[],
  codeStart: number,
): boolean {
  let prev = codeStart - 1
  while (prev >= 0 && !inFence[prev] && lines[prev]!.trim() === '') prev--
  if (prev < 0 || inFence[prev]) return false
  return NON_VELA_UI_LANG_HEADER_RE.test(lines[prev]!.trim())
}

function skipDelimitedBlockEnd(
  lines: readonly string[],
  inFence: readonly boolean[],
  startIdx: number,
): number {
  let balance = delimiterDelta(lines[startIdx]!)
  if (balance <= 0) return startIdx
  for (let k = startIdx + 1; k < lines.length; k++) {
    if (inFence[k]) return k - 1
    balance += delimiterDelta(lines[k]!)
    if (balance <= 0) return k
  }
  return lines.length - 1
}

/**
 * Removes the standalone `vela-ui` language header line from a scraped preview so
 * commit reconciliation aligns cleanly against committed text whose fenced
 * ```` ```vela-ui ```` opener is skipped during markdown matching.
 */
export function stripScrapedVelaUiHeader(text: string): string | null {
  const lines = text.split(/\r?\n/)
  const inFence = computeFenceMask(lines)
  for (let i = 0; i < lines.length; i++) {
    if (inFence[i]) continue
    if (lines[i]!.trim().toLowerCase() !== 'vela-ui') continue
    return [...lines.slice(0, i), ...lines.slice(i + 1)].join('\n')
  }
  return null
}

function isAnchorCodeLine(line: string): boolean {
  return (
    ANCHOR_USESTATE_RE.test(line) ||
    ANCHOR_HOOK_RE.test(line) ||
    ANCHOR_EXPORT_RE.test(line) ||
    ANCHOR_RETURN_RE.test(line)
  )
}

function hasVelaUiBodySignal(
  lines: readonly string[],
  inFence: readonly boolean[],
  startIdx: number,
): boolean {
  for (let i = startIdx; i < lines.length; i++) {
    if (inFence[i]) continue
    const line = lines[i]!
    if (JSX_PRIMITIVE_LINE_RE.test(line) || VELA_ACTION_CALL_RE.test(line)) {
      return true
    }
  }
  return false
}

function isIdentChar(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch)
}

/**
 * Returns true when `text` contains an unfenced, non-inline-code `<vela-js`
 * opening tag — confirming full-message MDX (`claude` / `codex`) rather than
 * a fence-stripped legacy ```` ```vela-ui ```` block.
 */
function hasUnfencedVelaJsTag(text: string): boolean {
  if (!text.includes('<vela-js')) return false
  const len = text.length
  let openFence: { char: '`' | '~'; len: number } | null = null
  let pos = 0

  while (pos < len) {
    let lineEnd = text.indexOf('\n', pos)
    if (lineEnd < 0) lineEnd = len
    const line = text.slice(pos, lineEnd)
    const fence = FENCE_DELIM_RE.exec(line)
    if (fence) {
      const ticks = fence[1]!
      const rest = fence[2]!
      if (openFence === null) {
        if (ticks[0] !== '`' || !rest.includes('`')) {
          openFence = { char: ticks[0] as '`' | '~', len: ticks.length }
          pos = lineEnd + 1
          continue
        }
      } else if (
        ticks[0] === openFence.char &&
        ticks.length >= openFence.len &&
        rest.trim() === ''
      ) {
        openFence = null
        pos = lineEnd + 1
        continue
      }
    }
    if (openFence) {
      pos = lineEnd + 1
      continue
    }

    let i = pos
    let curEnd = lineEnd
    while (i < curEnd) {
      const ch = text[i]!
      if (ch === '`') {
        let tickLen = 1
        while (i + tickLen < len && text[i + tickLen] === '`') tickLen++
        let close = i + tickLen
        let found = -1
        while (close < len) {
          if (
            text[close] === '\n' &&
            (text[close + 1] === '\n' ||
              (text[close + 1] === '\r' && text[close + 2] === '\n'))
          ) {
            break
          }
          if (text[close] === '`') {
            let run = 1
            while (close + run < len && text[close + run] === '`') run++
            if (run === tickLen) {
              found = close + run
              break
            }
            close += run
            continue
          }
          close++
        }
        i = found >= 0 ? found : i + tickLen
        if (i > curEnd) {
          const nl = text.indexOf('\n', i)
          curEnd = nl < 0 ? len : nl
        }
        continue
      }
      if (
        ch === '<' &&
        (i === 0 || !isIdentChar(text[i - 1]!)) &&
        text.startsWith('<vela-js', i)
      ) {
        const after = i + '<vela-js'.length
        if (after >= len) return true
        const boundary = text[after]!
        if (
          boundary === '>' ||
          boundary === ' ' ||
          boundary === '\t' ||
          boundary === '\r' ||
          boundary === '\n'
        ) {
          return true
        }
      }
      i++
    }
    pos = curEnd < len ? curEnd + 1 : len
  }

  return false
}

function isAgyPty(options: MaskIntelligentUiOptions | undefined): boolean {
  if (options?.source !== 'pty') return false
  const raw = options.engine?.trim().toLowerCase()
  return raw === 'agy' || raw === 'antigravity'
}

function isAgyStrippedMdxJsAnchor(
  lines: readonly string[],
  inFence: readonly boolean[],
  idx: number,
): boolean {
  const line = lines[idx]!
  if (
    ANCHOR_USESTATE_RE.test(line) ||
    ANCHOR_HOOK_RE.test(line) ||
    ANCHOR_USEEFFECT_RE.test(line) ||
    ANCHOR_VELA_ACTION_LINE_RE.test(line)
  ) {
    return true
  }
  if (ANCHOR_HOOK_CONTINUATION_RE.test(line) && idx > 0 && !inFence[idx - 1]) {
    const prev = lines[idx - 1]!.trim()
    return /=\s*$/.test(prev) && PREAMBLE_DECL_START_RE.test(prev)
  }
  return false
}

function maskFromAnchor(
  lines: readonly string[],
  inFence: readonly boolean[],
  matchAnchor: (index: number) => boolean,
): MaskedIntelligentUiPreview | null {
  for (let i = 0; i < lines.length; i++) {
    if (inFence[i] || !matchAnchor(i)) continue
    const codeStart = walkBackPreambleStart(lines, inFence, i)
    if (hasNonVelaUiLanguageHeaderAbove(lines, inFence, codeStart)) {
      i = Math.max(i, skipDelimitedBlockEnd(lines, inFence, codeStart))
      continue
    }
    if (hasDisqualifierInTail(lines, inFence, codeStart)) continue
    return {
      prose: lines.slice(0, codeStart).join('\n').trimEnd(),
      maskedIntelligentUi: true,
    }
  }
  return null
}

/**
 * Masks fence-stripped legacy `vela-ui` code (and `agy` PTY stripped-MDX naked JS
 * lines) in Layer 1 PTY live previews while leaving structured streams, full-message
 * MDX (`<vela-js>` / allowlisted primitives), real fenced blocks, React/HTML
 * tutorials, and plain prose untouched.
 */
export function maskScrapedIntelligentUiPreview(
  text: string,
  options?: MaskIntelligentUiOptions,
): MaskedIntelligentUiPreview {
  if (
    !text ||
    options?.source === 'structured' ||
    FENCED_VELA_UI_RE.test(text) ||
    hasUnfencedVelaJsTag(text)
  ) {
    return { prose: text, maskedIntelligentUi: false }
  }

  const lines = text.split(/\r?\n/)
  const inFence = computeFenceMask(lines)

  if (hasAnyUnfencedImport(lines, inFence)) {
    return { prose: text, maskedIntelligentUi: false }
  }

  // Rule (a): Standalone `vela-ui` language header line followed by `vela-ui` JS/JSX.
  for (let i = 0; i < lines.length; i++) {
    if (inFence[i]) continue
    if (lines[i]!.trim().toLowerCase() !== 'vela-ui') continue
    let nextIdx = i + 1
    while (
      nextIdx < lines.length &&
      nextIdx <= i + 2 &&
      !inFence[nextIdx] &&
      lines[nextIdx]!.trim() === ''
    ) {
      nextIdx++
    }
    if (nextIdx >= lines.length || inFence[nextIdx]) continue
    const nextLine = lines[nextIdx]!
    const nextTrimmed = nextLine.trim()
    const looksLikeVelaUiCode =
      LABEL_FOLLOWUP_RE.test(nextTrimmed) ||
      LABEL_HOOK_RE.test(nextTrimmed) ||
      JSX_PRIMITIVE_LINE_RE.test(nextLine) ||
      VELA_ACTION_CALL_RE.test(nextLine)
    if (
      looksLikeVelaUiCode &&
      !hasDisqualifierInTail(lines, inFence, nextIdx)
    ) {
      return {
        prose: lines.slice(0, i).join('\n').trimEnd(),
        maskedIntelligentUi: true,
      }
    }
  }

  // Rule (b): Unfenced legacy `vela-ui` entry lines accompanied by capitalized Vela primitives or actions.
  const legacyMatch = maskFromAnchor(
    lines,
    inFence,
    (i) =>
      isAnchorCodeLine(lines[i]!) && hasVelaUiBodySignal(lines, inFence, i),
  )
  if (legacyMatch) return legacyMatch

  // Rule (c): Verified Agy 1.6.3 PTY safeguard — Antigravity's TUI strips `<vela-js>`,
  // `</vela-js>`, and allowlisted primitive tags, leaving naked hook/action JS lines.
  if (isAgyPty(options)) {
    const agyMatch = maskFromAnchor(lines, inFence, (i) =>
      isAgyStrippedMdxJsAnchor(lines, inFence, i),
    )
    if (agyMatch) return agyMatch
  }

  return { prose: text, maskedIntelligentUi: false }
}
