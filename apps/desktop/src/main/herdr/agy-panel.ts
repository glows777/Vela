/**
 * Extracts Antigravity (`agy`) dynamic bottom panels rendered BELOW its live input box
 * (`/skills`, `/usage`, `/context`, `/mcp`, etc.).
 *
 * - Skips active subagent / swarm / background task work rows between the input box and
 *   the next horizontal rule (`● Swarm(...)`, `● Agent(...)`, `↓ 1 more`, `● [HH:MM:SS] ...`).
 * - Strips footer, status-bar (`accept-edits · Gemini Neon · xhigh`), and navigation key hint rows.
 * - Returns `""` when no input box is present or when an interactive choice/approval dialog is open.
 */

import { stripAnsi } from './ansi.ts'

const HC_NOTE_OPEN_RE = /<hc(?:\s[^>]*)?>/
const BOX_FRAME_EDGE_RE = /^\s*[│┃║]\s?(.*?)\s?[│┃║]\s*$/
const RULE_CHARS_RE = /^[─━═]+$/
const PROMPT_ROW_RE = /^[>❯›](?:\s.*)?$/
const AGY_WORK_ROW_RE =
  /^(?:[\u2800-\u28ff●○◉◌•✳✻✽✶✢·⏳]\s|[↑↓]\s+\d+\s+more\b)/
const AGY_STATUS_ROW_RE = /^(?:\s{16,}\S.*\s·\s|\s*\S.*\s·\s*\d+%\s*context\b)/i
const AGY_FOOTER_RE =
  /^(?:\?\s+for\s+shortcuts|Press\s+up\s+to\s+edit\s+queued\s+messages)\b/i
const AGY_KEYS_RE = /^Keyboard:\s/
const PAREN_RE = /\([^)]*\)/g
const PROMPT_HINT_RE =
  /(?:\b(?:enter|return)\b|⏎|↵)\s*(?:to\s+)?(?:select|confirm|continue|submit|choose|toggle)\b|\besc(?:ape)?\b\s*(?:to\s+)?(?:cancel|go\s+back|back|close|dismiss|exit|skip)\b/i
const DIALOG_CHOICE_ROW_RE =
  /^\s*(?:[❯›>●◉◯○]\s+)?(?:\[\s*[xX✓ ]?\s*\]\s+)?(?:\d+[.)]\s+\S|[❯›]\s+\S)/
const BARE_CURSOR_CHOICE_ROW_RE = /^[❯›>●◉]\s+\S/
const DIALOG_SELECT_HINT_RE =
  /(?:\b(?:enter|return)\b|⏎|↵)\s*(?:to\s+)?(?:select|confirm|continue|submit|choose)\b/i

function trimFrame(line: string): string {
  const m = BOX_FRAME_EDGE_RE.exec(line)
  return (m ? m[1]! : line).trim()
}

function codepointLength(text: string): number {
  let count = 0
  for (const _ of text) count++
  return count
}

function isRule(trimmed: string): boolean {
  return RULE_CHARS_RE.test(trimmed) && codepointLength(trimmed) >= 3
}

function isPromptRow(trimmed: string): boolean {
  return PROMPT_ROW_RE.test(trimmed)
}

function blankHcNotes(lines: readonly string[]): string[] {
  const out: string[] = []
  let insideHc = false
  for (const line of lines) {
    if (insideHc) {
      if (isRule(trimFrame(line))) {
        insideHc = false
        out.push(line)
      } else {
        if (line.includes('</hc>')) insideHc = false
        out.push('')
      }
      continue
    }
    const match = HC_NOTE_OPEN_RE.exec(line)
    if (!match) {
      out.push(line)
      continue
    }
    const before = line.slice(0, match.index)
    const afterOpen = line.slice(match.index + match[0].length)
    const closeIdx = afterOpen.indexOf('</hc>')
    if (closeIdx >= 0) {
      const rest = `${before}${afterOpen.slice(closeIdx + '</hc>'.length)}`
      out.push(rest.trim() ? rest : '')
    } else {
      insideHc = true
      out.push(before.trim() ? before : '')
    }
  }
  return out
}

function isAgyDraftRows(rows: readonly string[]): boolean {
  if (rows.length === 0 || !isPromptRow(trimFrame(rows[0]!))) {
    return false
  }
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]!
    if (row.trim() !== '' && !row.startsWith(' ')) {
      return false
    }
  }
  return true
}

/**
 * Locates the bottom rule index of `agy`'s live input box (`-1` when absent):
 * the lowest prompt row (`>`) framed by two horizontal rules of identical width.
 */
function findAgyInputBoxBottom(lines: readonly string[]): number {
  for (let b = lines.length - 1; b > 0; b--) {
    const edge = trimFrame(lines[b]!)
    if (!isRule(edge)) continue
    const edgeLen = codepointLength(edge)
    for (let t = b - 1; t >= 0 && b - t <= 12; t--) {
      const top = trimFrame(lines[t]!)
      if (!isRule(top)) continue
      if (
        codepointLength(top) === edgeLen &&
        isAgyDraftRows(lines.slice(t + 1, b))
      ) {
        return b
      }
      break
    }
  }
  return -1
}

function isAgyWorkRows(rows: readonly string[]): boolean {
  let count = 0
  for (const row of rows) {
    const t = trimFrame(row)
    if (!t) continue
    if (!AGY_WORK_ROW_RE.test(t)) return false
    count++
  }
  return count > 0
}

function isAgyFootRow(line: string): boolean {
  const t = trimFrame(line)
  return (
    AGY_FOOTER_RE.test(t) ||
    AGY_KEYS_RE.test(t) ||
    AGY_STATUS_ROW_RE.test(line) ||
    PROMPT_HINT_RE.test(t.replace(PAREN_RE, ''))
  )
}

function hasAdjacentDialogRow(rows: readonly string[], index: number): boolean {
  for (const neighbor of [rows[index - 1], rows[index + 1]]) {
    if (!neighbor) continue
    const trimmed = trimFrame(neighbor)
    if (trimmed && !isRule(trimmed)) return true
  }
  return false
}

function isInteractiveDialogPanel(
  rawAfterBox: readonly string[],
  panelRows: readonly string[],
): boolean {
  const rawJoined = rawAfterBox.join('\n')
  if (!DIALOG_SELECT_HINT_RE.test(rawJoined)) return false
  let choiceCount = 0
  for (let i = 0; i < panelRows.length; i++) {
    const trimmed = trimFrame(panelRows[i]!)
    if (DIALOG_CHOICE_ROW_RE.test(trimmed)) {
      choiceCount++
      if (choiceCount >= 2) return true
    }
    if (
      BARE_CURSOR_CHOICE_ROW_RE.test(trimmed) &&
      (panelRows.length === 1 || hasAdjacentDialogRow(panelRows, i))
    ) {
      return true
    }
  }
  return false
}

function dedentCommonIndent(lines: readonly string[]): string[] {
  let minIndent = Infinity
  for (const line of lines) {
    if (!line.trim()) continue
    let spaces = 0
    while (spaces < line.length && line[spaces] === ' ') spaces++
    if (spaces < minIndent) minIndent = spaces
  }
  if (!Number.isFinite(minIndent) || minIndent <= 0) return [...lines]
  return lines.map((line) => (line.trim() ? line.slice(minIndent) : ''))
}

/**
 * Extracts what `agy` renders beneath its input box for built-in local commands
 * (`/skills`, `/usage`, `/context`, etc.), or `""` when no panel is open.
 */
export function extractAgyPanel(screen: string): string {
  if (!screen) return ''
  const clean = stripAnsi(screen, 'screen').replaceAll('\r', '')
  const lines = blankHcNotes(clean.split('\n'))
  const bottom = findAgyInputBoxBottom(lines)
  if (bottom < 0) return ''

  let rest = lines.slice(bottom + 1)
  for (let i = 0; i < rest.length; i++) {
    if (!isRule(trimFrame(rest[i]!))) continue
    if (isAgyWorkRows(rest.slice(0, i))) {
      rest = rest.slice(i + 1)
    }
    break
  }

  const out: string[] = []
  for (const rawLine of rest) {
    const line = rawLine.trimEnd()
    if (line === '' && (out.length === 0 || out.at(-1) === '')) {
      continue
    }
    out.push(line)
  }

  while (out.length > 0 && (out.at(-1) === '' || isAgyFootRow(out.at(-1)!))) {
    out.pop()
  }

  if (out.length === 0) return ''
  if (isInteractiveDialogPanel(rest, out)) return ''
  return dedentCommonIndent(out).join('\n')
}

export type AgyPanelPollStepResult = {
  upsertOutput: string | null
  seenPanel: boolean
  emittedFallback: boolean
  continuePolling: boolean
}

/** Evaluates one dynamic `AgyPanel` polling tick and decides whether to upsert and keep polling. */
export function evaluateAgyPanelPollStep(input: {
  screen: string | null
  beforeScreen: string
  command: string
  seenPanel: boolean
  emittedFallback: boolean
  elapsedMs: number
  fallbackWaitMs: number
  nowMs: number
  deadlineMs: number
  clamp: (text: string) => string
  diffFallback: (before: string, after: string, command: string) => string
}): AgyPanelPollStepResult {
  const panel = input.screen ? input.clamp(extractAgyPanel(input.screen)) : ''
  let { seenPanel, emittedFallback } = input
  let upsertOutput: string | null = null

  if (panel) {
    seenPanel = true
    upsertOutput = panel
  } else if (seenPanel) {
    // Panel closed after displaying its output; keep the last captured output and stop polling.
    return {
      upsertOutput: null,
      seenPanel,
      emittedFallback,
      continuePolling: false,
    }
  } else if (!emittedFallback && input.elapsedMs >= input.fallbackWaitMs) {
    emittedFallback = true
    upsertOutput = input.screen
      ? input.diffFallback(input.beforeScreen, input.screen, input.command)
      : ''
  }

  return {
    upsertOutput,
    seenPanel,
    emittedFallback,
    continuePolling: input.nowMs < input.deadlineMs,
  }
}
