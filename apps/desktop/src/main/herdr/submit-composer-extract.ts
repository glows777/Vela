/**
 * Pure CLI composer box extraction, ANSI SGR dim-placeholder detection, and
 * compact draft/paste matching helpers for `submit-screen.ts`.
 *
 * Leaf module (zero imports from `submit-screen.ts` or Electron) to avoid circular dependencies.
 */

import { PLAIN_MARK } from '../../shared/herdr-plain-prompt.ts'
import { stripAnsi } from './ansi.ts'
import { NUMBERED_ROW_EXT_RE } from './approval-prompt-helpers.ts'

export type SubmitGuardEngine = 'claude' | 'codex' | 'pi' | 'grok'

export type ExtractedComposer = {
  engine: SubmitGuardEngine
  text: string
  dimmed: boolean
}

export const PI_MAX_COMPOSER_SPAN = 16
export const RULE_ROW_RE = /^\s*[─━]{3,}/
export const PI_RULE_ROW_RE = /^\s*(?:[─━]{3,}|[─━]{1,2} [⠀-⣿] .*[─━]{3,}$)/

const PASTED_CONTENT_TAG_RE = /<\/?pasted_content[^>]*>/g
const PASTED_PLACEHOLDER_RE =
  /\[(?:Image #\d+|Pasted (?:text #\d+|Content(?: \d+ chars)?))/i
const PI_PASTED_PLACEHOLDER_RE = /\[paste #\d+(?: (?:\+\d+ lines|\d+ chars))?\]/

const CLAUDE_PROMPT_ROW_RE = /^\s*❯\s?(.*)$/
const CODEX_PROMPT_ROW_RE = /^\s*›\s?(.*)$/
const CODEX_FOOTER_LINE_RE =
  /^(?:\s|[─━]{3,}|\?\s+for\s+shortcuts|shift\+tab\b|\bplan\s+mode\b|[A-Za-z0-9._:/-]+\s+(?:none|minimal|low|medium|high|xhigh|max|ultra|persistent)\s*·)/i
const GROK_TOP_RE = /^\s*╭─/
const GROK_SIDE_RE = /^\s*│/
const GROK_BOTTOM_RE = /^\s*╰─/
const GROK_LEFT_RE = /^\s*│ ?/
const GROK_RIGHT_RE = /\s*│$/
const GROK_FIRST_RE = /^❯\s?(.*)$/

const CLAUDE_PLACEHOLDER_RE =
  /^(?:try\s+["'“]|press up to edit queued messages|ask anything\.\.\.|type a message\.\.\.)/i
const CODEX_PLACEHOLDER_RE =
  /^(?:ask codex\b|explain this codebase|find and fix a bug in @|summarize recent commits|implement \{feature\}|write tests for @|improve documentation in @|use \/skills to\b)/i
const PI_PLACEHOLDER_RE = /^(?:type a message|ask anything)/i
const GROK_PLACEHOLDER_RE = /^(?:ask anything|type a message)/i

// biome-ignore lint/suspicious/noControlCharactersInRegex: inspect SGR dim attributes on raw ANSI composer lines
const SGR_DIM_RE = /\x1b\[(?:[0-9;]*;)?(?:2|90|38;[25];)/
// biome-ignore lint/suspicious/noControlCharactersInRegex: split raw ANSI stream around SGR sequences
const SGR_SEQ_RE = /\x1b\[([0-9;]*)m/g

function applyDimCodes(rawParams: string, current: boolean): boolean {
  if (!rawParams) return false
  const codes = rawParams.split(';').map(Number)
  let dim = current
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i]!
    if (code === 0 || code === 22 || code === 39) dim = false
    else if (code === 2 || code === 90) dim = true
    else if ((code >= 30 && code <= 37) || (code >= 91 && code <= 97)) {
      dim = false
    } else if (
      code === 38 &&
      codes[i + 1] === 5 &&
      codes[i + 2] !== undefined
    ) {
      const idx = codes[i + 2]!
      dim = idx === 8 || (idx >= 238 && idx <= 250)
      i += 2
    } else if (
      code === 38 &&
      codes[i + 1] === 2 &&
      codes[i + 4] !== undefined
    ) {
      const r = codes[i + 2]!
      const g = codes[i + 3]!
      const b = codes[i + 4]!
      dim =
        Math.abs(r - g) <= 10 && Math.abs(g - b) <= 10 && r >= 80 && r <= 185
      i += 4
    }
  }
  return dim
}

function isDimmedRawLine(rawLine: string | undefined, glyph?: string): boolean {
  if (!rawLine || !SGR_DIM_RE.test(rawLine)) return false
  const startIdx = glyph ? rawLine.indexOf(glyph) : -1
  const slice =
    startIdx >= 0 ? rawLine.slice(startIdx + glyph!.length) : rawLine
  let dim = false
  if (startIdx >= 0) {
    SGR_SEQ_RE.lastIndex = 0
    const prefix = rawLine.slice(0, startIdx + glyph!.length)
    for (let m = SGR_SEQ_RE.exec(prefix); m; m = SGR_SEQ_RE.exec(prefix)) {
      dim = applyDimCodes(m[1] ?? '', dim)
    }
  }
  let sawVisible = false
  let lastIdx = 0
  SGR_SEQ_RE.lastIndex = 0
  for (let m = SGR_SEQ_RE.exec(slice); m; m = SGR_SEQ_RE.exec(slice)) {
    const chunk = stripAnsi(slice.slice(lastIdx, m.index), 'screen').trim()
    if (chunk) {
      sawVisible = true
      if (!dim) return false
    }
    dim = applyDimCodes(m[1] ?? '', dim)
    lastIdx = m.index + m[0].length
  }
  const tail = stripAnsi(slice.slice(lastIdx), 'screen').trim()
  if (tail) {
    sawVisible = true
    if (!dim) return false
  }
  return sawVisible
}

export function extractClaudeBox(
  cleanRows: readonly string[],
  rawRows: readonly string[],
): ExtractedComposer | null {
  for (let end = cleanRows.length - 1; end > 0; end--) {
    if (!RULE_ROW_RE.test(cleanRows[end]!)) continue
    let start = end - 1
    while (start >= 0 && !RULE_ROW_RE.test(cleanRows[start]!)) start--
    if (start < 0) return null
    const box = cleanRows.slice(start + 1, end)
    const first = box.length > 0 ? CLAUDE_PROMPT_ROW_RE.exec(box[0]!) : null
    if (!first) {
      end = start + 1
      continue
    }
    const parts = [first[1]!, ...box.slice(1).map((line) => line.trim())]
    const text = parts.join('\n').trim()
    const dimmed =
      text !== '' &&
      isDimmedRawLine(rawRows[start + 1], '❯') &&
      box
        .slice(1)
        .every(
          (line, idx) =>
            !line.trim() || isDimmedRawLine(rawRows[start + 2 + idx]),
        )
    return { engine: 'claude', text, dimmed }
  }
  return null
}

export function extractCodexBox(
  cleanRows: readonly string[],
  rawRows: readonly string[],
): ExtractedComposer | null {
  for (let i = cleanRows.length - 1; i >= 0; i--) {
    const first = CODEX_PROMPT_ROW_RE.exec(cleanRows[i]!)
    if (!first || NUMBERED_ROW_EXT_RE.test(cleanRows[i]!.trim())) continue
    let end = i + 1
    while (
      end < cleanRows.length &&
      cleanRows[end] !== '' &&
      !RULE_ROW_RE.test(cleanRows[end]!)
    ) {
      end++
    }
    let validFooter = true
    for (let j = end; j < cleanRows.length; j++) {
      const row = cleanRows[j]!
      if (row !== '' && !CODEX_FOOTER_LINE_RE.test(row)) {
        validFooter = false
        break
      }
    }
    if (!validFooter) return null
    const parts = [
      first[1]!,
      ...cleanRows.slice(i + 1, end).map((line) => line.trim()),
    ]
    const text = parts.join('\n').trim()
    const dimmed =
      text !== '' &&
      isDimmedRawLine(rawRows[i], '›') &&
      cleanRows
        .slice(i + 1, end)
        .every(
          (line, idx) => !line.trim() || isDimmedRawLine(rawRows[i + 1 + idx]),
        )
    return { engine: 'codex', text, dimmed }
  }
  return null
}

export function extractGrokBox(
  cleanRows: readonly string[],
  rawRows: readonly string[],
): ExtractedComposer | null {
  for (let end = cleanRows.length - 1; end > 0; end--) {
    if (!GROK_BOTTOM_RE.test(cleanRows[end]!)) continue
    let start = end - 1
    while (start >= 0 && GROK_SIDE_RE.test(cleanRows[start]!)) start--
    if (start < 0 || !GROK_TOP_RE.test(cleanRows[start]!)) return null
    const inner = cleanRows
      .slice(start + 1, end)
      .map((line) => line.replace(GROK_LEFT_RE, '').replace(GROK_RIGHT_RE, ''))
    const first = inner.length > 0 ? GROK_FIRST_RE.exec(inner[0]!) : null
    if (!first) return null
    const parts = [first[1]!, ...inner.slice(1).map((line) => line.trim())]
    const text = parts.join('\n').trim()
    const dimmed =
      text !== '' &&
      isDimmedRawLine(rawRows[start + 1], '❯') &&
      inner
        .slice(1)
        .every(
          (line, idx) =>
            !line.trim() || isDimmedRawLine(rawRows[start + 2 + idx]),
        )
    return { engine: 'grok', text, dimmed }
  }
  return null
}

export function extractPiBoxUnchecked(
  cleanRows: readonly string[],
  rawRows: readonly string[],
): ExtractedComposer | null {
  for (let end = cleanRows.length - 1; end > 0; end--) {
    if (!PI_RULE_ROW_RE.test(cleanRows[end]!)) continue
    let start = end - 1
    while (start >= 0 && !PI_RULE_ROW_RE.test(cleanRows[start]!)) start--
    if (start < 0 || end - start > PI_MAX_COMPOSER_SPAN) return null
    const box = cleanRows.slice(start + 1, end)
    const text = box
      .map((line) => line.trim())
      .join('\n')
      .trim()
    const dimmed =
      text !== '' &&
      box.every(
        (line, idx) =>
          !line.trim() || isDimmedRawLine(rawRows[start + 1 + idx]),
      )
    return { engine: 'pi', text, dimmed }
  }
  return null
}

export function isPlaceholderForEngine(
  text: string,
  engine: SubmitGuardEngine,
): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  switch (engine) {
    case 'claude':
      return CLAUDE_PLACEHOLDER_RE.test(trimmed)
    case 'codex':
      return CODEX_PLACEHOLDER_RE.test(trimmed)
    case 'pi':
      return (
        trimmed === '>' ||
        trimmed === '❯' ||
        trimmed === '›' ||
        PI_PLACEHOLDER_RE.test(trimmed)
      )
    case 'grok':
      return GROK_PLACEHOLDER_RE.test(trimmed)
  }
}

export function matchesComposerHeldText(
  box: ExtractedComposer,
  sentText: string,
): boolean {
  if (
    box.engine === 'pi'
      ? PI_PASTED_PLACEHOLDER_RE.test(box.text)
      : PASTED_PLACEHOLDER_RE.test(box.text)
  ) {
    return true
  }
  const compact = (value: string) =>
    value
      .replace(PASTED_CONTENT_TAG_RE, '')
      .replaceAll(PLAIN_MARK, '')
      .replace(/\s+/g, '')
  const held = compact(box.text)
  const sent = compact(sentText)
  if (!held || !sent) return false
  const head = sent.slice(0, 40)
  return (
    held.includes(head) ||
    (held.length >= Math.min(sent.length, 12) && sent.includes(held))
  )
}
