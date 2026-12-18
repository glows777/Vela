/**
 * Pure Layer 1 live PTY screen preview extractors (`claude`, `codex`, `pi`, `agy`) and commit matching.
 * Node/Electron-safe TypeScript (zero `bun:*`/`electron` imports), aligned with MIT `ovis-sh/ovis`.
 * Unsupported/ambiguous engines fail closed (`null`) so zero chrome leaks into chat.
 */

import { normalizeHerdrEngine } from '../../shared/herdr.ts'
import {
  edgeChar,
  LIVE_PREVIEW_MAX_BYTES,
  previewMatchesCommittedMessage,
  sliceTailSafe,
  truncatePreviewUtf8,
  visualWidth,
} from '../../shared/herdr-live-match.ts'
import { extractAgySnapshot } from './live-preview-agy.ts'
import { extractPiSnapshot } from './live-preview-pi.ts'

export {
  LIVE_PREVIEW_MAX_BYTES,
  previewMatchesCommittedMessage,
  truncatePreviewUtf8,
  visualWidth,
}

/** Default streaming preview cap (64 KiB UTF-8) so long replies stream smoothly with bounded memory. */
export const LIVE_PREVIEW_STREAM_MAX_BYTES = 64 * 1024

export type LivePreviewEngine = 'claude' | 'codex' | 'pi' | 'agy'
export type LivePreviewSnapshot = {
  text: string
  thinking?: string
  tail?: string
  thinkingTail?: string
}
export type ExtractLivePreviewOptions = {
  lastUserPrompt?: string | null
  afterToolStep?: boolean
  maxBytes?: number
  isAltBuffer?: boolean
}

const LIVE_ENGINES = new Set<LivePreviewEngine>([
  'claude',
  'codex',
  'pi',
  'agy',
])
const ANSI_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI CSI/OSC/charset sequences
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][A-Za-z0-9])/g
const SOLID_RULE_RE = /^[─━]{8,}$/
const CLAUDE_TOP_RULE_RE = /^─{2,} .+─$/u
const CLAUDE_WORKING_RE = /^[·✢✳✶✻✽*] \S.*…(?: \(.*\))?$/u
const CLAUDE_QUEUE_RE = /^ {2}⎿ +Queued · ctrl\+enter to send now$/u
const CLAUDE_EFFORT_RE = /^ +\S+ \S+ · \/effort$/u
const CLAUDE_TOOL_RE = /^(?:[\w.:/-]+|\S.* \(MCP\))\(/u
const CLAUDE_REPLY_RE = /^[●⏺]\s+(.+)$/u
const CLAUDE_EXPAND_RE = /\(ctrl\+o\s+to\s+expand\)/iu
const CLAUDE_TRAILING_EXPAND_LINE_RE =
  /^\s*(?:…\s*\+\d+\s+lines?\s*)?\(ctrl\+o\s+to\s+expand\)\s*$/iu
const CJK_RE = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u

const CODEX_STREAMING_RE =
  /^(?:(?:← for agents|tab to queue message) · )?esc to interrupt(?: +⚠ \d+ warnings? · f2 to view)?$/
const CODEX_EDITOR_RE = /^[›»](?: Ask Codex to do anything)?$/
const CODEX_QUEUE_RE = /^(?:•\s*)?Queued follow-up inputs$/
const CODEX_TOOL_RE =
  /^• (?:Ran|You ran|Called|Explored|Searched|Waited|Running|Calling|Exploring|Searching|Waiting)(?:\s|$)/
const CODEX_STATUS_RE =
  /^[•◦] (?:.* \((?:\d+h )?(?:\d+m )?\d+s(?: • .* to interrupt)?\)(?: · .*)?|.*…)$/
const CODEX_MODEL_RE = /^• Model changed to [\w.-]+(?: [\w.-]+)?$/
const CODEX_PANEL_RE =
  /^• (?:Updated Plan$|(?:Edited|Added|Deleted) .+ \(\+\d+ -\d+\)$|Messages to be submitted after next tool call\b|WAITING$)/
const CODEX_TURN_FOOTER_RE =
  /^[ \t]*Worked for <?\d+(?:ms|s|m|h)(?: \d+(?:ms|s|m|h))*(?: • (?:[A-Z][a-z]{2} \d{1,2}(?:, \d{4})? at )?(?:(?:1[0-2]|[1-9]):[0-5]\d [AP]M|(?:[01]\d|2[0-3]):[0-5]\d))?[ \t]*\r?$/
const CODEX_SPLIT_PANE_RE = /│\s*[•›❯»]\s/u
const CODEX_MODAL_HINT_RE =
  /(?:↑\/↓\s*(?:to\s+)?navigate|↑↓\s*(?:to\s+)?navigate|\besc\s+to\s+(?:cancel|close|exit|go back|skip)\b|\benter\s+to\s+(?:confirm|select|submit|accept)\b|\bspace\s+to\s+toggle\b|\bselect\s+(?:a\s+)?(?:model|reasoning|an?\s+option)\b)/i

/** Returns true when `engine` has a verified fail-closed Layer 1 PTY extractor. */
export function supportsLivePreviewEngine(
  engine: string | null | undefined,
): engine is LivePreviewEngine {
  const norm = normalizeHerdrEngine(engine)
  return norm !== null && LIVE_ENGINES.has(norm as LivePreviewEngine)
}

const plainLines = (s: string) =>
  s
    .replace(ANSI_RE, '')
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
const collapseWs = (s: string) => s.replace(/\s+/g, ' ').trim()

function lastIdx<T>(items: readonly T[], fn: (v: T, i: number) => boolean) {
  for (let i = items.length - 1; i >= 0; i--) if (fn(items[i]!, i)) return i
  return -1
}

function aboveNonEmpty(rows: readonly string[], end: number): number {
  let i = end - 1
  while (i >= 0 && !rows[i]) i--
  return i
}

function stitchScrolledText(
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

function capSnapshotText(
  text: string,
  prev: LivePreviewSnapshot | null | undefined,
  maxBytes: number,
): LivePreviewSnapshot {
  if (prev?.tail === undefined && Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text }
  }
  const keepPrev = prev?.tail !== undefined && Boolean(prev.text)
  return {
    text: keepPrev ? prev.text : truncatePreviewUtf8(text, maxBytes),
    tail: sliceTailSafe(text, maxBytes),
  }
}

function extractClaudeText(screen: string, prevText?: string): string | null {
  const rows = plainLines(screen)
  const bottom = lastIdx(rows, (r) => SOLID_RULE_RE.test(r))
  if (
    bottom < 2 ||
    !rows.slice(bottom + 1).some((r) => /\besc to interrupt\b/iu.test(r))
  )
    return null
  const top = lastIdx(
    rows,
    (r, i) =>
      i < bottom && (SOLID_RULE_RE.test(r) || CLAUDE_TOP_RULE_RE.test(r)),
  )
  if (top < 1 || !/^❯(?:\s|$)/u.test(rows[top + 1]!)) return null

  let end = aboveNonEmpty(rows, top)
  if (CLAUDE_EFFORT_RE.test(rows[end] ?? '')) end = aboveNonEmpty(rows, end)
  if (CLAUDE_WORKING_RE.test(rows[end] ?? '')) end = aboveNonEmpty(rows, end)
  if (CLAUDE_QUEUE_RE.test(rows[end] ?? '')) {
    for (let i = end - 1; i >= 0; i--) {
      if (rows[i]!.startsWith('  ')) continue
      if (!/^❯\s/u.test(rows[i]!)) break
      end = aboveNonEmpty(rows, i)
    }
  }

  let start = end
  while (start >= 0 && (!rows[start] || rows[start]!.startsWith('  '))) start--
  const scrolled = start < 0
  if (scrolled) {
    start = 0
    while (start < end && !rows[start]) start++
    if (start >= end) return null
  }
  const first = scrolled
    ? rows[start]!.slice(2)
    : CLAUDE_REPLY_RE.exec(rows[start]!)?.[1]
  if (!first || CLAUDE_TOOL_RE.test(first) || /^\s*⎿/u.test(first)) return null

  const width = rows[bottom]!.length
  let text = first
  let anchorEnd = 0
  for (let i = start + 1; i <= end; i++) {
    const line = rows[i]!.slice(2)
    if (/^\s*⎿/u.test(line)) return null
    const before = rows[i - 1]!
    const wrapped =
      CJK_RE.test(edgeChar(before, true)) &&
      CJK_RE.test(edgeChar(line, false)) &&
      visualWidth(before) >= width - 1
    text += wrapped ? line : `\n${line}`
    if (scrolled && !anchorEnd && line.trim()) anchorEnd = text.length
  }

  // Strip standalone trailing `(ctrl+o to expand)` / `… +N lines (ctrl+o to expand)` hints
  // while still rejecting collapsed tool summaries like `Read 2 files (ctrl+o to expand)`.
  const outLines = text.split('\n')
  while (
    outLines.length > 1 &&
    CLAUDE_TRAILING_EXPAND_LINE_RE.test(outLines.at(-1)!)
  ) {
    outLines.pop()
  }
  text = outLines.join('\n').trimEnd()
  if (!text || CLAUDE_EXPAND_RE.test(text)) return null
  if (!scrolled) return text
  if (!prevText || !anchorEnd) return null

  const beforeFlat = prevText.replaceAll('\n', ' ')
  const visibleFlat = text.replaceAll('\n', ' ')
  const anchor = visibleFlat.slice(0, Math.min(anchorEnd, visibleFlat.length))
  const at = beforeFlat.indexOf(anchor)
  if (
    at < 0 ||
    beforeFlat.indexOf(anchor, at + 1) >= 0 ||
    !visibleFlat.startsWith(beforeFlat.slice(at))
  )
    return null
  return prevText.slice(0, at) + text
}

function extractClaudeSnapshot(
  screen: string,
  prev: LivePreviewSnapshot | null | undefined,
  maxBytes: number,
): LivePreviewSnapshot | null {
  const text = extractClaudeText(screen, prev?.tail ?? prev?.text)
  if (!text) return null
  return capSnapshotText(text, prev, maxBytes)
}

type CodexPart = { prompt: boolean; tool?: true; text: string }

function codexScreenParts(screen: string): CodexPart[] {
  const parts: CodexPart[] = []
  for (const line of screen.split('\n')) {
    const last = parts.at(-1)
    const prompt = /^(?:[›»]|\s*↳(?:\s|$))/.test(line)
    const tool =
      !prompt &&
      (/^\s+└(?:\s|$)/.test(line) ||
        /^ {4,}[▸▾⌕] \S/.test(line) ||
        CODEX_TOOL_RE.test(line))
    if (prompt || tool)
      parts.push({
        prompt,
        ...(tool ? { tool: true as const } : {}),
        text: line,
      })
    else if (last && (last.prompt || last.tool) && /^(?:\s|$)/.test(line))
      last.text += `\n${line}`
    else if (last && !last.prompt && !last.tool) last.text += `\n${line}`
    else parts.push({ prompt: false, text: line })
  }
  return parts
}

function codexShownAnswers(screen: string): string {
  let kept: string[] = []
  let answer = false
  for (const line of screen.split('\n')) {
    if (line.includes('OpenAI Codex (v')) {
      kept = []
      answer = false
    } else if (/^\S/.test(line)) {
      const row = line.trimEnd()
      answer =
        line.startsWith('•') &&
        !CODEX_STATUS_RE.test(row) &&
        !CODEX_MODEL_RE.test(row) &&
        !CODEX_TOOL_RE.test(line)
    } else if (/^\s+(?:[└↳](?:\s|$)|answer: |note: )/.test(line)) {
      answer = false
    }
    if (answer) kept.push(line)
  }
  return kept.join('\n')
}

function completedRowsMatch(
  expectedText: string,
  screenBlock: string,
): boolean {
  const expected = collapseWs(expectedText)
  if (!expected) return false
  let offsets = new Set([0])
  for (const row of screenBlock.split('\n').map(collapseWs).filter(Boolean)) {
    const next = new Set<number>()
    for (const at of offsets) {
      for (const s of at > 0 && expected[at] === ' ' ? [at, at + 1] : [at]) {
        if (expected.startsWith(row, s)) next.add(s + row.length)
      }
    }
    if (next.size === 0) return false
    offsets = next
  }
  return offsets.has(expected.length)
}

function hasCodexSplitPaneOrModal(
  rows: readonly string[],
  composer: number,
): boolean {
  const chromeRows = rows.slice(Math.max(0, composer - 1))
  if (chromeRows.some((r) => r.includes('│') || CODEX_MODAL_HINT_RE.test(r))) {
    return true
  }
  if (rows.some((r) => CODEX_SPLIT_PANE_RE.test(r))) return true
  return false
}

function extractCodexSnapshot(
  screen: string,
  prev: LivePreviewSnapshot | null | undefined,
  opts: ExtractLivePreviewOptions | undefined,
  maxBytes: number,
): LivePreviewSnapshot | null {
  const rows = plainLines(screen.trimEnd())
  if (!CODEX_STREAMING_RE.test(rows.at(-1)?.trim() ?? '')) return null

  const composer = lastIdx(rows, (r) => /^[›»](?: |$)/.test(r))
  if (composer < 2 || composer < rows.length - 8) return null
  if (hasCodexSplitPaneOrModal(rows, composer)) return null
  const top = rows[composer - 1]!
  const ruled = SOLID_RULE_RE.test(top)
  if (ruled) {
    if (rows[composer + 1] !== top || /^[›»] \d+\./.test(rows[composer]!))
      return null
  } else if (
    top ||
    !CODEX_EDITOR_RE.test(rows[composer]!) ||
    SOLID_RULE_RE.test(rows[composer + 1] ?? '')
  ) {
    return null
  }

  const body = rows.slice(0, ruled ? composer - 1 : composer)
  const queue = lastIdx(body, (r) => CODEX_QUEUE_RE.test(r))
  if (
    queue >= 0 &&
    /^ {2}↳ /.test(body[queue + 1] ?? '') &&
    body.slice(queue + 1).every((r) => !r || r.startsWith('  '))
  ) {
    body.length = queue
  }

  const parts = codexScreenParts(body.join('\n'))
  const last = parts.at(-1)
  if (!last || last.prompt || last.tool) return null

  const questionIdx = lastIdx(parts, (p) => p.prompt)
  const question = questionIdx >= 0 ? parts[questionIdx] : undefined
  const promptValid =
    Boolean(question?.text.startsWith('› ') && question.text.slice(2).trim()) &&
    !(
      parts.length === 1 &&
      body[0]?.startsWith('› ') &&
      body[1]?.startsWith('  ') &&
      body[2]?.startsWith('  ')
    ) &&
    (opts?.lastUserPrompt == null ||
      completedRowsMatch(opts.lastUserPrompt, question!.text.slice(2)))

  const block = last.text.trimEnd()
  const lines = block.split('\n')
  const prevRef = prev?.tail ?? prev?.text

  // Case 1: Leading `• ` bullet is visible on screen.
  if (block.startsWith('• ')) {
    if (
      codexShownAnswers(block) !== block ||
      CODEX_QUEUE_RE.test(lines[0]!) ||
      CODEX_PANEL_RE.test(lines[0]!) ||
      lines.some(
        (r, i) =>
          i > 0 && r && (!r.startsWith('  ') || CODEX_TURN_FOOTER_RE.test(r)),
      )
    ) {
      return null
    }
    const text = lines
      .map((r) => r.slice(2))
      .join('\n')
      .trimEnd()
    if (!text) return null
    if (promptValid) return capSnapshotText(text, prev, maxBytes)
    // Only fall back when the user prompt genuinely scrolled off the viewport;
    // a visible mismatched prompt must fail closed.
    if (questionIdx >= 0) return null
    if (prevRef) {
      if (text.startsWith(prevRef)) return capSnapshotText(text, prev, maxBytes)
      const stitched = stitchScrolledText(prevRef, text)
      return stitched ? capSnapshotText(stitched, prev, maxBytes) : null
    }
    if (
      opts?.afterToolStep &&
      parts.length >= 2 &&
      parts[parts.length - 2]?.tool
    ) {
      return capSnapshotText(text, prev, maxBytes)
    }
    return null
  }

  // Case 2: Both user prompt and leading `• ` bullet scrolled off top; stitch 2-space continuation rows.
  if (!prevRef || questionIdx >= 0 || parts.length !== 1) return null
  if (
    lines.every((r) => !r) ||
    lines.some(
      (r) =>
        Boolean(r) &&
        (!r.startsWith('  ') ||
          CODEX_TURN_FOOTER_RE.test(r) ||
          /^\s+(?:[└↳](?:\s|$)|answer: |note: )/.test(r)),
    )
  ) {
    return null
  }
  const visible = lines
    .map((r) => r.slice(2))
    .join('\n')
    .trimEnd()
  const stitched = stitchScrolledText(prevRef, visible)
  return stitched ? capSnapshotText(stitched, prev, maxBytes) : null
}

/**
 * Extracts a fail-closed live reply preview from a PTY screen snapshot.
 * Returns `null` when idle, modal, tool-only, ambiguous, or unsupported.
 */
export function extractHerdrLivePreview(
  engine: string | null | undefined,
  screen: string,
  previous?: LivePreviewSnapshot | null,
  options?: ExtractLivePreviewOptions,
): LivePreviewSnapshot | null {
  if (!screen) return null
  const norm = normalizeHerdrEngine(engine)
  const maxBytes = options?.maxBytes ?? LIVE_PREVIEW_STREAM_MAX_BYTES
  if (norm === 'claude')
    return extractClaudeSnapshot(screen, previous, maxBytes)
  if (norm === 'codex')
    return extractCodexSnapshot(screen, previous, options, maxBytes)
  if (norm === 'pi') {
    return extractPiSnapshot(screen, previous, {
      lastUserPrompt: options?.lastUserPrompt,
      afterToolStep: options?.afterToolStep,
      maxBytes,
    })
  }
  if (norm === 'agy') {
    return extractAgySnapshot(screen, previous, {
      lastUserPrompt: options?.lastUserPrompt,
      afterToolStep: options?.afterToolStep,
      maxBytes,
      isAltBuffer: options?.isAltBuffer,
    })
  }
  return null
}
