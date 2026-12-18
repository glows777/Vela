/**
 * Pure terminal screen (`terminal.read({ lines: 0 })`) parsers and safety checks
 * for Herdr model/effort/mode switching (`claude`, `agy`, `pi`, `codex`).
 * Kept free of `electron` imports so unit tests can exercise every parser directly under Bun.
 */

import type { HerdrModelVia } from '../../shared/herdr.ts'

const ANSI_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI CSI/OSC/charset sequences from screen snapshots
  /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][A-Za-z0-9])/g
// biome-ignore lint/suspicious/noControlCharactersInRegex: detect dim/muted SGR placeholder styling
const DIM_SGR_RE = /\x1b\[(?:[0-9;]*;)?(?:2|90|38;5;24[0-9]|38;5;23[6-9])m/

const DIVIDER_RE = /^[\s─━═\-_*·╭╮╰╯┌┐└┘┬┴┼]+$/
const BOX_DIVIDER_RE = /[─━═]{8,}/

// Claude footer / command confirmations / switch dialog
const CLAUDE_BYPASS_RE = /\bbypass\s+permissions\s+on\b/i
const CLAUDE_ACCEPT_EDITS_RE = /\baccept\s+edits\s+on\b/i
const CLAUDE_PLAN_RE = /\bplan\s+mode\s+on\b/i
const CLAUDE_AUTO_RE = /\bauto\s+mode\s+on\b/i
const CLAUDE_SET_MODEL_LINE_RE =
  /\bSet model to\s+(?:`([^`]+)`|"([^"]+)"|([^\r\n.]+))/gi
const CLAUDE_SET_EFFORT_LINE_RE =
  /\b(?:Set effort(?: level)? to|Effort(?: level)? set to)\s+(off|none|minimal|extra-low|low|medium|high|xhigh|max)\b/gi
const CLAUDE_BANNER_HEADER_RE = /\bClaude Code\s+v[\d.]+/i
const CLAUDE_EFFORT_HINT_RE =
  /(?:\beffort(?:\s+level)?\s*[:=]\s*|\b(low|medium|high|xhigh|max)\s+effort\b)/i
const CLAUDE_SWITCH_HEADING_RE = /\bSwitch model\?/i
const CLAUDE_SWITCH_YES_RE =
  /^\s*([❯›>▸•])?\s*1\.\s+Yes,\s+switch\s+to\s+(.+?)\s*$/i
const CLAUDE_SWITCH_NO_RE =
  /^\s*([❯›>▸•])?\s*2\.\s+No,\s+(?:go\s+back|keep|cancel)/i

// Agy footer / mode cleaning
const AGY_TASKS_SUFFIX_RE = /\s*·\s*(?:\d+\s+tasks?\s*·\s*)?\/tasks\b.*$/i
const AGY_USAGE_SUFFIX_RE =
  /\s*(?:·\s*)?(?:[▁▂▃▄▅▆▇█]+\s*\d+%.*|\d+%\s*(?:left|used|ctx|context)\b.*|resets\s+\d+[hm]\b.*)$/i
const AGY_EFFORT_TOKEN_RE =
  /^(none|minimal|extra-low|low|medium|high|xhigh|max)$/i

// Pi footer / unexpected selector
const PI_FOOTER_MODEL_RE =
  /\(([^()\s]+)\)\s+([A-Za-z0-9._:/-]+)(?:\s+[•·]\s+(?:thinking\s+)?(off|minimal|low|medium|high|xhigh|max))?\s*$/i
const PI_SELECTOR_NAV_RE =
  /(?:↑↓\s*(?:to\s+)?navigate|↑\/↓\s*(?:to\s+)?navigate|select\s+(?:a\s+)?model|search\s+models|filter\s+models|type\s+to\s+filter)/i
const PI_SELECTOR_HINT_RE = /\besc\b.*(?:cancel|close|back)|enter\b.*select/i

// Codex footer / mode
const CODEX_FOOTER_MODEL_RE =
  /^([A-Za-z0-9._:/-]+)\s+(none|minimal|low|medium|high|xhigh|max|ultra|persistent)\s*·/i
const CODEX_PLAN_MODE_RE = /(?:\bplan\s+mode\b|\bmode:\s*plan\b|\[plan\])/i

// Modal / approval / picker detection
const MODAL_CONFIRM_RE =
  /(?:\[(?:Y\/n|y\/N|y\/n|Y\/N)\]|\((?:Y\/n|y\/N|y\/n|Y\/N)\))\s*[:?]?\s*$/
const MODAL_HINT_RE =
  /(?:↑\/↓\s*(?:to\s+)?navigate|↑↓\s*(?:to\s+)?navigate|\besc\s+to\s+(?:cancel|close|go back|skip)\b|\benter\s+to\s+(?:confirm|select)\b|\bspace\s+to\s+toggle\b|\bselect\s+(?:model|reasoning|an?\s+option)\b|\bswitch\s+model\?|\brewind\b.*\bcheckpoint\b)/i
const MODAL_FOOTER_LINE_RE =
  /^(?:↑\/↓\s|↑↓\s|esc\s+to\s+(?:cancel|close|skip|go back)|enter\s+to\s+(?:confirm|select|submit)|press\s+(?:enter|esc|a key)|ctrl\+[a-z]\b|shift\+tab\b|use\s+(?:arrow|up\/down)|navigate\b|select\s+an?\s+option|\?\s+for\s+shortcuts)/i
const NUMBERED_OPTION_RE = /^\s*(?:([❯›>▸•])\s+)?(\d+)\.\s+(.+)$/
const PROMPT_QUESTION_RE =
  /^(?:do you want|would you like|allow|approve|run|proceed|confirm|switch model\?|select|choose)\b/i

// Known empty-prompt placeholders (when ANSI dim styling isn't preserved)
const CLAUDE_PLACEHOLDER_RE =
  /^(?:Try\s+".*"|Ask\s+anything\.\.\.|Type\s+a\s+message\.\.\.)$/i
const AGY_PLACEHOLDER_RE =
  /^(?:Ask\s+anything|Type\s+(?:a\s+|your\s+)?message|Describe\s+a\s+task|Message\s+Antigravity|Press\s+\/|What\s+would\s+you\s+like\s+to|shift\+tab\s+to\s+(?:cycle|switch)|(?:plan|auto|accept\s+edits)\s+mode\s*[—–-])/i
const CODEX_PLACEHOLDER_RE =
  /^(?:Ask\s+Codex|Explain\s+this\s+codebase|Improve\s+documentation\s+in\s+@|Find\s+and\s+fix\s+a\s+bug\s+in\s+@|Summarize\s+recent\s+commits|Write\s+tests\s+for\s+@|Implement\s+\{feature\})/i
const PI_PLACEHOLDER_RE = /^(?:Type\s+a\s+message|Ask\s+anything)/i

export type ParsedScreenModelState = {
  model: string | null
  modelLabel: string | null
  effort: string | null
  mode: string | null
  setModelText?: string | null
  setEffortText?: string | null
}

export type ClaudeSwitchConfirmDialog = {
  confirmLabel: string
  yesSelected: boolean
  noSelected: boolean
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '')
}

function splitCleanLines(rawScreen: string): string[] {
  const lines = stripAnsi(rawScreen)
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
  while (lines.length > 0 && !lines.at(-1)!.trim()) lines.pop()
  return lines
}

function splitRawLines(rawScreen: string): string[] {
  const lines = rawScreen.split(/\r?\n/).map((line) => line.trimEnd())
  while (lines.length > 0 && !stripAnsi(lines.at(-1)!).trim()) lines.pop()
  return lines
}

function extractSetModelTarget(rawMatch: RegExpExecArray): string | null {
  const quoted = (rawMatch[1] ?? rawMatch[2])?.trim()
  if (quoted) return quoted
  const rest = rawMatch[3]?.trim() ?? ''
  if (!rest) return null
  const paren = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(rest)
  if (paren) {
    const head = paren[1]!.trim()
    const inner = paren[2]!.trim()
    if (
      /^(?:default|opus|sonnet|haiku)$/i.test(head) &&
      /[/-]/.test(inner) &&
      !/\s/.test(inner)
    ) {
      return inner
    }
    return head
  }
  return rest
}

export function countClaudeSetModelLines(rawScreen: string): number {
  const plain = stripAnsi(rawScreen)
  let count = 0
  CLAUDE_SET_MODEL_LINE_RE.lastIndex = 0
  while (CLAUDE_SET_MODEL_LINE_RE.exec(plain)) count++
  return count
}

export function countClaudeSetEffortLines(rawScreen: string): number {
  const plain = stripAnsi(rawScreen)
  let count = 0
  CLAUDE_SET_EFFORT_LINE_RE.lastIndex = 0
  while (CLAUDE_SET_EFFORT_LINE_RE.exec(plain)) count++
  return count
}

function parseClaudeScreen(lines: readonly string[]): ParsedScreenModelState {
  const tail = lines.slice(-10)
  const tailText = tail.join('\n')

  let mode: string | null = null
  if (CLAUDE_BYPASS_RE.test(tailText)) mode = 'bypassPermissions'
  else if (CLAUDE_ACCEPT_EDITS_RE.test(tailText)) mode = 'acceptEdits'
  else if (CLAUDE_PLAN_RE.test(tailText)) mode = 'plan'
  else if (CLAUDE_AUTO_RE.test(tailText)) mode = 'auto'
  else if (
    tail.some(
      (line) =>
        /^\s*❯/.test(line) ||
        /\?\s+for\s+shortcuts/i.test(line) ||
        /shift\+tab/i.test(line) ||
        BOX_DIVIDER_RE.test(line),
    )
  ) {
    mode = 'default'
  }

  const fullText = lines.join('\n')
  let setModelText: string | null = null
  CLAUDE_SET_MODEL_LINE_RE.lastIndex = 0
  for (
    let m = CLAUDE_SET_MODEL_LINE_RE.exec(fullText);
    m;
    m = CLAUDE_SET_MODEL_LINE_RE.exec(fullText)
  ) {
    const target = extractSetModelTarget(m)
    if (target) setModelText = target
  }

  let setEffortText: string | null = null
  CLAUDE_SET_EFFORT_LINE_RE.lastIndex = 0
  for (
    let m = CLAUDE_SET_EFFORT_LINE_RE.exec(fullText);
    m;
    m = CLAUDE_SET_EFFORT_LINE_RE.exec(fullText)
  ) {
    if (m[1]) setEffortText = m[1].toLowerCase()
  }

  let modelLabel: string | null = null
  let effort: string | null = setEffortText

  // Inspect Claude start banner for pre-first-turn model label (line right below "Claude Code v...")
  for (let i = 0; i < Math.min(lines.length, 15); i++) {
    if (!CLAUDE_BANNER_HEADER_RE.test(lines[i]!)) continue
    for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
      const candidate = lines[j]!.replace(/^[\s│┃▐▛▜▝▘█▀▄]+/, '').trim()
      if (!candidate || DIVIDER_RE.test(candidate)) continue
      const parts = candidate
        .split(/\s*·\s*/)
        .map((p) => p.trim())
        .filter(Boolean)
      if (parts.length >= 2) {
        const first = parts[0]!.replace(/\s*\([^)]*context\)\s*$/i, '').trim()
        if (first && !first.startsWith('/') && !first.startsWith('~')) {
          // Preserve gateway label like "Claude Opus 5.5 · Flashway" if 2nd part isn't plan/account
          const second = parts[1]!
          if (
            /^Claude\b/i.test(first) &&
            !/^Claude\s+(?:Max|Pro|Team|Enterprise|API)/i.test(second) &&
            !AGY_EFFORT_TOKEN_RE.test(second)
          ) {
            modelLabel = `${first} · ${second}`
          } else {
            modelLabel = first
          }
          break
        }
      }
    }
    break
  }

  if (!effort) {
    for (let i = tail.length - 1; i >= 0; i--) {
      const line = tail[i]!
      const match = CLAUDE_EFFORT_HINT_RE.exec(line)
      if (match) {
        const direct = match[1]?.toLowerCase()
        if (direct) {
          effort = direct
          break
        }
        const afterColon =
          /\beffort(?:\s+level)?\s*[:=]\s*(low|medium|high|xhigh|max)\b/i.exec(
            line,
          )
        if (afterColon?.[1]) {
          effort = afterColon[1].toLowerCase()
          break
        }
      }
    }
  }

  return {
    model: null,
    modelLabel,
    effort,
    mode,
    setModelText,
    setEffortText,
  }
}

function normalizeAgyMode(raw: string): string | null {
  const lower = raw.trim().toLowerCase()
  if (/^accept[\s-]?edits(?:\s+mode)?$/.test(lower)) return 'accept-edits'
  if (/^plan(?:\s+mode)?$/.test(lower)) return 'plan'
  if (/^auto(?:\s+mode)?$/.test(lower)) return 'auto'
  if (/^(?:default|normal|ask)(?:\s+mode)?$/.test(lower)) return 'default'
  return null
}

function parseAgyScreen(lines: readonly string[]): ParsedScreenModelState {
  const tail = lines.slice(-8)
  let modelLabel: string | null = null
  let effort: string | null = null
  let mode: string | null = null

  for (let i = tail.length - 1; i >= 0; i--) {
    let cleaned = tail[i]!.trim()
    if (!cleaned || DIVIDER_RE.test(cleaned)) continue
    cleaned = cleaned.replace(AGY_TASKS_SUFFIX_RE, '').trim()
    cleaned = cleaned.replace(AGY_USAGE_SUFFIX_RE, '').trim()
    cleaned = cleaned.replace(/\s*·\s*$/, '').trim()
    if (!cleaned) continue

    // Right-aligned status segment follows 2+ spaces from left workspace/branch text.
    const wideParts = cleaned.split(/\s{2,}/)
    const rightSegment = wideParts.at(-1)!.trim()
    const dotParts = rightSegment
      .split(/\s*·\s*/)
      .map((part) => part.trim())
      .filter(Boolean)

    if (dotParts.length >= 2) {
      const last = dotParts.at(-1)!
      if (AGY_EFFORT_TOKEN_RE.test(last)) {
        effort = last.toLowerCase()
        modelLabel = dotParts.at(-2)!
        if (dotParts.length >= 3) {
          const maybeMode = normalizeAgyMode(dotParts.at(-3)!)
          mode = maybeMode ?? 'default'
        } else {
          mode = 'default'
        }
        break
      }
      // Standalone Agy model with explicit mode prefix (e.g. "plan · Orchestrator (Neon)")
      if (dotParts.length === 2) {
        const maybeMode = normalizeAgyMode(dotParts[0]!)
        if (maybeMode && !/shift\+tab|for shortcuts/i.test(dotParts[1]!)) {
          mode = maybeMode
          modelLabel = dotParts[1]!
          break
        }
      }
    } else if (
      dotParts.length === 1 &&
      wideParts.length >= 2 &&
      !/shift\+tab|for shortcuts|ctrl\+|esc\b/i.test(dotParts[0]!) &&
      !/^[>❯›]/.test(dotParts[0]!)
    ) {
      // Standalone Agy model on default mode (e.g. "~/repo     Orchestrator (Neon)")
      modelLabel = dotParts[0]!
      mode = 'default'
      break
    }
  }

  // Fallback mode detection from Agy composer hint lines if status row omitted mode prefix.
  if (mode === null || mode === 'default') {
    for (let i = tail.length - 1; i >= 0; i--) {
      const line = tail[i]!
      if (/\baccept[\s-]?edits\b/i.test(line)) {
        mode = 'accept-edits'
        break
      }
      if (/\bplan\s+mode\b/i.test(line)) {
        mode = 'plan'
        break
      }
      if (/\bauto\s+mode\b/i.test(line)) {
        mode = 'auto'
        break
      }
    }
  }

  return { model: null, modelLabel, effort, mode }
}

function parsePiScreen(lines: readonly string[]): ParsedScreenModelState {
  const tail = lines.slice(-6)
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i]!.trim()
    if (!line || DIVIDER_RE.test(line)) continue
    const match = PI_FOOTER_MODEL_RE.exec(line)
    if (!match) continue
    const provider = match[1]!.trim()
    const rawModel = match[2]!.trim()
    const effort = match[3]?.trim().toLowerCase() ?? null
    const model = rawModel.startsWith(`${provider}/`)
      ? rawModel
      : `${provider}/${rawModel}`
    return { model, modelLabel: model, effort, mode: null }
  }
  return { model: null, modelLabel: null, effort: null, mode: null }
}

function parseCodexScreen(lines: readonly string[]): ParsedScreenModelState {
  const tail = lines.slice(-10)
  let model: string | null = null
  let effort: string | null = null
  let mode: string | null = null
  let sawCodexFooter = false

  for (let i = tail.length - 1; i >= 0; i--) {
    const trimmed = tail[i]!.trim()
    if (!trimmed || DIVIDER_RE.test(trimmed)) continue
    if (
      /\?\s+for\s+shortcuts/i.test(trimmed) ||
      /^\s*›/.test(tail[i]!) ||
      /\bcontext\s+left\b|\d+%\s+left\b/i.test(trimmed)
    ) {
      sawCodexFooter = true
    }
    if (CODEX_PLAN_MODE_RE.test(trimmed)) {
      mode = 'plan'
      sawCodexFooter = true
    }
    if (!model) {
      const match = CODEX_FOOTER_MODEL_RE.exec(trimmed)
      if (match && match[1]!.toLowerCase() !== 'plan') {
        const rawModel = match[1]!.trim()
        model = /^GPT-/i.test(rawModel) ? `gpt-${rawModel.slice(4)}` : rawModel
        effort = match[2]!.toLowerCase()
        sawCodexFooter = true
      }
    }
  }

  if (mode === null && sawCodexFooter) mode = 'default'
  return { model, modelLabel: model, effort, mode }
}

export function parseModelScreen(
  via: HerdrModelVia,
  rawScreen: string,
): ParsedScreenModelState {
  const lines = splitCleanLines(rawScreen)
  switch (via) {
    case 'claude':
      return parseClaudeScreen(lines)
    case 'agy':
      return parseAgyScreen(lines)
    case 'pi':
      return parsePiScreen(lines)
    case 'codex':
      return parseCodexScreen(lines)
  }
}

/**
 * Detect Claude Code's `Switch model?` confirmation dialog on cached conversations:
 * `1. Yes, switch to <label>` / `2. No, go back`.
 */
export function parseClaudeSwitchConfirmDialog(
  rawScreen: string,
): ClaudeSwitchConfirmDialog | null {
  const lines = splitCleanLines(rawScreen)
  const headingIdx = lines.findIndex((line) =>
    CLAUDE_SWITCH_HEADING_RE.test(line),
  )
  if (headingIdx < 0) return null

  let confirmLabel: string | null = null
  let yesSelected = false
  let noSelected = false
  let foundNo = false

  for (
    let i = headingIdx + 1;
    i < Math.min(lines.length, headingIdx + 16);
    i++
  ) {
    const line = lines[i]!
    const yesMatch = CLAUDE_SWITCH_YES_RE.exec(line)
    if (yesMatch) {
      confirmLabel = yesMatch[2]!.trim()
      if (yesMatch[1]) yesSelected = true
      continue
    }
    const noMatch = CLAUDE_SWITCH_NO_RE.exec(line)
    if (noMatch) {
      foundNo = true
      if (noMatch[1]) noSelected = true
    }
  }

  if (!confirmLabel || !foundNo) return null
  return { confirmLabel, yesSelected, noSelected }
}

/** Detect an unexpected `pi` interactive model selector so callers can immediately bail out with `Esc`. */
export function detectPiModelSelector(rawScreen: string): boolean {
  const lines = splitCleanLines(rawScreen)
  const tail = lines.slice(-20).join('\n')
  if (PI_SELECTOR_NAV_RE.test(tail)) return true
  if (PI_SELECTOR_HINT_RE.test(tail) && /\(active\)|provider/i.test(tail)) {
    return true
  }
  return false
}

/**
 * Return true when an interactive approval, confirmation, rewind, or picker modal
 * is visible on the screen (requiring the write gate to refuse mutations).
 */
export function detectOpenModal(
  via: HerdrModelVia,
  rawScreen: string,
): boolean {
  const lines = splitCleanLines(rawScreen)
  if (lines.length === 0) return false
  if (via === 'claude' && parseClaudeSwitchConfirmDialog(rawScreen) !== null) {
    return true
  }
  if (via === 'pi' && detectPiModelSelector(rawScreen)) return true

  const tail = lines.slice(-16)
  const tailText = tail.join('\n')
  if (MODAL_HINT_RE.test(tailText)) return true

  // Check for [Y/n] / (y/N) confirmation prompt near bottom.
  for (let i = tail.length - 1; i >= Math.max(0, tail.length - 4); i--) {
    if (MODAL_CONFIRM_RE.test(tail[i]!.trim())) return true
  }

  // Check for a numbered approval/choice menu sitting directly at the bottom (above optional footer hints).
  let end = tail.length - 1
  let skippedFooters = 0
  while (end >= 0 && skippedFooters <= 4) {
    const trimmed = tail[end]!.trim()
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
    const m = NUMBERED_OPTION_RE.exec(tail[i]!)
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
      const header = tail[i]!.trim()
      if (!header || DIVIDER_RE.test(header)) continue
      if (header.endsWith('?') || PROMPT_QUESTION_RE.test(header)) return true
      break
    }
  }
  return false
}

function isDimPlaceholder(rawLine: string, promptGlyph: string): boolean {
  const idx = rawLine.indexOf(promptGlyph)
  if (idx < 0) return false
  const afterGlyph = rawLine.slice(idx + promptGlyph.length)
  return DIM_SGR_RE.test(afterGlyph)
}

function checkPromptLineDraft(
  rawLines: readonly string[],
  cleanLines: readonly string[],
  promptRe: RegExp,
  placeholderRe: RegExp,
): boolean {
  const start = Math.max(0, cleanLines.length - 14)
  let promptIdx = -1
  let promptGlyph = ''
  let afterText = ''

  for (let i = cleanLines.length - 1; i >= start; i--) {
    const m = promptRe.exec(cleanLines[i]!)
    if (m) {
      promptIdx = i
      promptGlyph = m[1]!
      afterText = m[2]!.trim()
      break
    }
  }
  if (promptIdx < 0) return false

  if (afterText) {
    const rawLine = rawLines[promptIdx] ?? ''
    if (
      !isDimPlaceholder(rawLine, promptGlyph) &&
      !placeholderRe.test(afterText)
    ) {
      return true
    }
  }

  // Check continuation lines inside the same boxed composer (before closing divider).
  for (let i = promptIdx + 1; i < cleanLines.length; i++) {
    const line = cleanLines[i]!.trim()
    if (!line) continue
    if (BOX_DIVIDER_RE.test(line) || DIVIDER_RE.test(line)) break
    // Stop at known footer lines when there is no bottom divider (e.g. Codex or compact footers).
    if (
      /\?\s+for\s+shortcuts/i.test(line) ||
      /shift\+tab/i.test(line) ||
      CLAUDE_ACCEPT_EDITS_RE.test(line) ||
      CLAUDE_PLAN_RE.test(line) ||
      CLAUDE_AUTO_RE.test(line) ||
      CLAUDE_BYPASS_RE.test(line) ||
      CODEX_FOOTER_MODEL_RE.test(line) ||
      CODEX_PLAN_MODE_RE.test(line) ||
      AGY_EFFORT_TOKEN_RE.test(line.split(/\s*·\s*/).at(-1) ?? '')
    ) {
      break
    }
    const strippedBox = line.replace(/^[│┃]\s*|\s*[│┃]$/g, '').trim()
    if (strippedBox && !placeholderRe.test(strippedBox)) return true
  }

  return false
}

function checkPiEditorDraft(
  rawLines: readonly string[],
  cleanLines: readonly string[],
): boolean {
  // Pi renders its editor between two horizontal divider lines immediately above the status footer.
  const dividers: number[] = []
  const start = Math.max(0, cleanLines.length - 16)
  for (let i = start; i < cleanLines.length; i++) {
    if (BOX_DIVIDER_RE.test(cleanLines[i]!)) dividers.push(i)
  }
  if (dividers.length < 2) return false
  const bottom = dividers.at(-1)!
  const top = dividers.at(-2)!
  if (bottom - top > 12) return false

  for (let i = top + 1; i < bottom; i++) {
    const text = cleanLines[i]!.trim()
    if (!text) continue
    const raw = rawLines[i] ?? ''
    if (DIM_SGR_RE.test(raw) || PI_PLACEHOLDER_RE.test(text)) continue
    return true
  }
  return false
}

/**
 * Return true if the terminal's composer box currently contains user-typed unsent text.
 * Allows empty prompts and known CLI placeholder suggestions.
 */
export function hasComposerDraft(
  via: HerdrModelVia,
  rawScreen: string,
): boolean {
  const cleanLines = splitCleanLines(rawScreen)
  if (cleanLines.length === 0) return false
  const rawLines = splitRawLines(rawScreen)

  switch (via) {
    case 'claude':
      return checkPromptLineDraft(
        rawLines,
        cleanLines,
        /^\s*(❯)\s*(.*)$/,
        CLAUDE_PLACEHOLDER_RE,
      )
    case 'agy':
      return checkPromptLineDraft(
        rawLines,
        cleanLines,
        /^\s*(?:[│┃]\s*)?([>❯›])\s*(.*?)(?:\s*[│┃])?$/,
        AGY_PLACEHOLDER_RE,
      )
    case 'codex':
      return checkPromptLineDraft(
        rawLines,
        cleanLines,
        /^\s*(›)\s*(.*)$/,
        CODEX_PLACEHOLDER_RE,
      )
    case 'pi':
      return checkPiEditorDraft(rawLines, cleanLines)
  }
}
