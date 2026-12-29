/**
 * Antigravity (`agy`) native TUI waiting-queue screen parser and `↑` take-back
 * editor (`agy 1.6.4`), kept strictly Electron-free for main-process & Bun tests.
 *
 * Invariants:
 * - Reads `▸ <row>` lines above `agy`'s live input box while skipping any bottom
 *   background-task / subagent / swarm / overflow rows between the input box and
 *   the `Press up to edit queued messages` footer.
 * - Exposes `sendKeys` (e.g. `['alt+m']`) from the trailing `(alt+m to send immediately)`
 *   chord ONLY when `agy`'s input box draft is empty and not `"Sending to agent..."` (`⎿`).
 * - Matches truncated `...` lines against `asked` to restore full text; marks
 *   `editable: true` only when all waiting items are human (no `<hc>` notes),
 *   not `"Sending to agent..."`, and known whole.
 * - Clears CLI drafts and recalled input-box text exclusively with `\x15` (`Ctrl+U`)
 *   and `\x0b` (`Ctrl+K`) — NEVER `Esc` (which interrupts `agy`'s running turn!).
 */

import { stripAnsi } from './ansi.ts'
import { blankHcNotes } from './approval-prompt-helpers.ts'
import { isScreenBlockedOrModal } from './submit-screen.ts'

export const PLAIN_MARK = '\u200b'

export const NATIVE_QUEUE_TAKE_STEP_MS = 100
export const NATIVE_QUEUE_TAKE_WAIT_MS = 3_000
const AGY_CLEAR_BOX_PAUSE_MS = 120
const AGY_CLEAR_BOX_MAX_ATTEMPTS = 4

const AGY_QUEUED_FOOTER_RE = /^Press up to edit queued messages\b/
const AGY_QUEUED_KEY_RE = /\s*\(((?:ctrl|alt)\+[a-z0-9]) to send immediately\)$/
const AGY_MORE_LINES_RE = /^↑ \d+ more lines?$/
const AGY_PASTE_MARK_RE = /\[(?:Image|Pasted text) #?\d+/
const AGY_WORK_ROW_RE =
  /^(?:[●○◉◌•](?:\s|\[\d{1,2}:\d{2}(?::\d{2})?\]\s)|[↑↓]\s+\d+\s+more\b)/u
const AGY_SHORTCUTS_FOOTER_RE =
  /^(?:\? for shortcuts|esc(?:ape)?\b\s*(?:to\s+)?(?:cancel|interrupt|stop|close|go back)\b)/i
const AGY_BAR_RE = /^\s*┃/
const AGY_SUBAGENT_KEYS_RE = /^ctrl\+k approve\b.*\balt\+j manage\b/i
const HC_OPEN_RE = /<hc(?:\s[^>]*)?>/

export type HerdrNativeQueueErrorCode =
  | 'queue_empty'
  | 'queue_kept'
  | 'queue_cut'
  | 'queue_image'
  | 'agent_blocked'
  | 'agent_busy'
  | 'cli_draft'
  | 'not_supported'

export class HerdrNativeQueueError extends Error {
  readonly code: HerdrNativeQueueErrorCode

  constructor(code: HerdrNativeQueueErrorCode, message: string) {
    super(message)
    this.name = 'HerdrNativeQueueError'
    this.code = code
  }
}

export type NativeQueuedMessage = {
  id: string
  text: string
  editable: boolean
  sendKeys?: string[]
}

export type BaseTakeQueueIO = {
  readScreen(): Promise<string>
  sendText(text: string): Promise<void>
  sendKeys(keys: string[]): Promise<void>
  sleep?: (ms: number) => Promise<void>
  messages?: Partial<Record<HerdrNativeQueueErrorCode, string>>
}

export type AgyTakeQueueIO = BaseTakeQueueIO

export const defaultNativeQueueSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

export function createNativeQueueError(
  code: HerdrNativeQueueErrorCode,
  messages?: Partial<Record<HerdrNativeQueueErrorCode, string>>,
): HerdrNativeQueueError {
  return new HerdrNativeQueueError(
    code,
    messages?.[code] ?? DEFAULT_NATIVE_QUEUE_MESSAGES[code],
  )
}

export const DEFAULT_NATIVE_QUEUE_MESSAGES: Readonly<
  Record<HerdrNativeQueueErrorCode, string>
> = {
  queue_empty:
    'The agent has already absorbed this message, so it can no longer be edited.',
  queue_kept: 'The agent did not return the queued message for editing.',
  queue_cut:
    'Waiting messages cannot be edited because one is truncated or from another terminal.',
  queue_image:
    'A waiting message contains an image pasted in the terminal that would be lost.',
  agent_blocked:
    'The agent is waiting on a prompt — answer the question on screen first.',
  agent_busy: 'Another message is currently on its way to the agent.',
  cli_draft:
    'Clear the unfinished draft in the terminal input box before sending queued messages immediately.',
  not_supported: 'This agent does not support withdrawing its native queue.',
}

export function stripLeadingPlainMark(text: string): string {
  let start = 0
  while (start < text.length && /\s/u.test(text[start]!)) start++
  if (text[start] === PLAIN_MARK) {
    const rest = text.slice(start + 1)
    if (rest.startsWith('!') || rest.startsWith('$')) return rest
  }
  return text.startsWith(PLAIN_MARK) ? text.slice(1) : text
}

function trimAgyFrame(line: string): string {
  return line.replace(/^[\s│┃║]+|[\s│┃║]+$/gu, '')
}

function isAgyRule(line: string): boolean {
  const t = line.trim()
  return t.startsWith('──────') && /^─+$/u.test(t)
}

function isAnyRule(trimmed: string): boolean {
  return [...trimmed].length >= 3 && /^[─━═]+$/u.test(trimmed)
}

function isAgyPanelRow(line: string): boolean {
  return AGY_WORK_ROW_RE.test(trimAgyFrame(line))
}

/**
 * Locates the top and bottom `──────` border rows of `agy`'s live input box,
 * stepping above any bottom background-task / subagent / swarm panel.
 */
function findAgyBoxEdges(
  lines: readonly string[],
): [top: number, bottom: number] {
  let bottom = lines.length - 1
  while (bottom >= 0 && !isAgyRule(lines[bottom]!)) bottom--
  for (let top = bottom - 1; top >= 0; top--) {
    if (!isAgyRule(lines[top]!)) continue
    const inner = lines.slice(top + 1, bottom)
    const firstTrimmed = lines[top + 1]?.trim() ?? ''
    if (!inner.some(isAgyPanelRow) || firstTrimmed.startsWith('>')) {
      return [top, bottom]
    }
    bottom = top
  }
  return [-1, bottom]
}

function hasSubagentApprovalBar(lines: readonly string[]): boolean {
  const floor = Math.max(0, lines.length - 40)
  for (let i = lines.length - 1; i >= floor; i--) {
    if (
      !AGY_BAR_RE.test(lines[i]!) ||
      !AGY_SUBAGENT_KEYS_RE.test(trimAgyFrame(lines[i]!))
    ) {
      continue
    }
    for (let j = i + 1; j < lines.length; j++) {
      const next = trimAgyFrame(lines[j]!)
      if (!next) continue
      if (isAnyRule(next)) return true
      break
    }
    return false
  }
  return false
}

function agyInputBoxShows(lines: readonly string[], end: number): boolean {
  if (end < 0 || hasSubagentApprovalBar(lines)) return false
  const footer = trimAgyFrame(lines[end]!)
  if (
    !AGY_SHORTCUTS_FOOTER_RE.test(footer) &&
    !AGY_QUEUED_FOOTER_RE.test(footer) &&
    !isAgyRule(lines[end]!)
  ) {
    return false
  }
  const searchEnd = isAgyRule(lines[end]!) ? end : end - 1
  let ruleBottom = searchEnd
  let seenNonEmpty = 0
  while (ruleBottom >= 0 && seenNonEmpty < 3) {
    const t = lines[ruleBottom]!.trim()
    if (!t) {
      ruleBottom--
      continue
    }
    if (isAgyRule(lines[ruleBottom]!)) break
    seenNonEmpty++
    ruleBottom--
  }
  if (ruleBottom < 0 || !isAgyRule(lines[ruleBottom]!)) return false
  const [top, bottom] = findAgyBoxEdges(lines.slice(0, ruleBottom + 1))
  if (top < 0 || bottom - top > 16) return false
  for (let j = top + 1; j < bottom; j++) {
    const t = trimAgyFrame(lines[j]!)
    if (!t) continue
    return (
      t === '>' ||
      /^>\s/u.test(t) ||
      (t.startsWith('>') && !/^>\s*\d+[.)]/.test(t))
    )
  }
  return false
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5
  const bytes = Buffer.from(input, 'utf8')
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i]!
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

function agyQueuedId(index: number, row: string): string {
  const start = [...row.replace(/\.+$/u, '')].slice(0, 6).join('')
  return `agy-queued-${index}-${fnv1a32(start).toString(36)}`
}

function collapseWords(value: string): string {
  return value.trim().replace(/\s+/gu, ' ')
}

function resolveAgyQueuedText(
  rawRow: string,
  asked: readonly string[],
  used: boolean[],
  absorbed: readonly string[],
): { text: string; whole: boolean } {
  const row = rawRow.startsWith(PLAIN_MARK) ? rawRow.slice(1) : rawRow
  const cut = row.endsWith('...')
  const start = collapseWords(cut ? row.slice(0, -3) : row)
  for (let i = 0; i < asked.length; i++) {
    if (used[i]) continue
    const candidate = stripLeadingPlainMark(asked[i]!)
    const all = collapseWords(candidate)
    if (all === start || all === row) {
      used[i] = true
      return { text: candidate, whole: true }
    }
  }
  if (!cut) return { text: row, whole: true }
  // A truncated row only restores when exactly one distinct remembered prompt
  // still fits it; prompts already absorbed into the chat above the box are not
  // waiting. Anything ambiguous stays uneditable instead of guessing old text.
  const matches: number[] = []
  for (let i = 0; i < asked.length; i++) {
    if (used[i] || start === '') continue
    const candidate = stripLeadingPlainMark(asked[i]!)
    if (!collapseWords(candidate).startsWith(start)) continue
    if (countAgyTakenIn(absorbed, candidate).count > 0) continue
    matches.push(i)
  }
  const distinct = new Set(
    matches.map((i) => collapseWords(stripLeadingPlainMark(asked[i]!))),
  )
  const pick = matches.at(-1)
  if (distinct.size !== 1 || pick === undefined) {
    return { text: `${start.trimEnd()}…`, whole: false }
  }
  used[pick] = true
  return { text: stripLeadingPlainMark(asked[pick]!), whole: true }
}

/**
 * Parses waiting native messages from an `agy 1.6.4` terminal screen, oldest first.
 * `ok` is `false` when a dialog/panel covers the input box so the queue state is unknown.
 */
export function parseAgyQueuedOn(
  screen: string,
  asked: readonly string[] = [],
): { items: NativeQueuedMessage[]; ok: boolean } {
  const plain = stripAnsi(screen, 'screen')
  const raw = plain.split(/\r?\n/)
  const lines = blankHcNotes(raw)
  let end = lines.length - 1
  while (end >= 0 && lines[end]!.trim() === '') end--
  if (end < 0) return { items: [], ok: false }

  if (!AGY_QUEUED_FOOTER_RE.test(lines[end]!.trim())) {
    return { items: [], ok: agyInputBoxShows(lines, end) }
  }

  let bottom = end - 1
  while (bottom >= 0 && lines[bottom]!.trim() === '') bottom--
  if (bottom < 0 || !isAgyRule(lines[bottom]!)) {
    return { items: [], ok: false }
  }

  const [top, boxBottom] = findAgyBoxEdges(lines.slice(0, bottom + 1))
  if (top < 0) return { items: [], ok: false }

  const rawDraft = lines
    .slice(top + 1, boxBottom)
    .join('\n')
    .trim()
  const draft = rawDraft.startsWith('>') ? rawDraft.slice(1) : rawDraft

  const rows: string[] = []
  let editable = true
  for (let i = top - 1; i >= 0; i--) {
    let t = lines[i]!.trim()
    const w = raw[i]!.trim()
    if (w.startsWith('▸ ')) {
      if (HC_OPEN_RE.test(w)) {
        editable = false
        continue
      }
      t = w
    }
    if (rows.length === 0 && t.startsWith('⎿')) {
      editable = false
    }
    if (t.startsWith('▸ ')) {
      const row = t.slice(2)
      if (!row.startsWith('Thought for ')) {
        rows.push(row)
        continue
      }
    }
    if (rows.length > 0 || (t !== '' && !t.startsWith('⎿'))) {
      break
    }
  }

  const absorbed = lines.slice(0, top)
  const used = new Array<boolean>(asked.length).fill(false)
  const items: NativeQueuedMessage[] = []
  for (let i = rows.length - 1; i >= 0; i--) {
    let row = rows[i]!
    const n = items.length
    let sendKeys: string[] | undefined
    if (i === 0) {
      const match = AGY_QUEUED_KEY_RE.exec(row)
      if (match) {
        row = row.slice(0, row.length - match[0].length)
        if (draft.trim() === '') {
          sendKeys = [match[1]!]
        }
      }
    }
    const { text, whole } = resolveAgyQueuedText(row, asked, used, absorbed)
    if (!whole || text.startsWith('<hc')) {
      editable = false
    }
    items.push({
      id: agyQueuedId(n, row),
      text,
      editable: false,
      ...(sendKeys ? { sendKeys } : {}),
    })
  }
  for (const item of items) {
    item.editable = editable
  }
  return { items, ok: true }
}

/** Extracts text rows inside `agy`'s bottom input box and the blanked chat rows above it. */
export function extractAgyBox(screen: string): {
  box: string[]
  above: string[]
  ok: boolean
} {
  const plain = stripAnsi(screen, 'screen')
  const lines = plain.split(/\r?\n/)
  const [top, bottom] = findAgyBoxEdges(lines)
  const firstRow = top >= 0 ? (lines[top + 1]?.trim() ?? '') : ''
  if (top < 0 || top + 1 >= bottom || !firstRow.startsWith('>')) {
    return { box: [], above: [], ok: false }
  }
  const box: string[] = [firstRow.slice(1).trim()]
  for (let i = top + 2; i < bottom; i++) {
    box.push(lines[i]!.trim())
  }
  while (box.length > 0 && box[box.length - 1] === '') {
    box.pop()
  }
  return { box, above: blankHcNotes(lines.slice(0, top)), ok: true }
}

/**
 * Counts how many `> ...` chat rows above `agy`'s box start with `text`'s first line,
 * and whether the most recent `> ` row matches, distinguishing `↑` queue withdrawal
 * from `agy` having just absorbed the queued messages right before `↑` landed.
 */
export function countAgyTakenIn(
  rows: readonly string[],
  text: string,
): { count: number; last: boolean } {
  const cleaned = stripLeadingPlainMark(text).trim()
  const nl = cleaned.indexOf('\n')
  const first = collapseWords(nl >= 0 ? cleaned.slice(0, nl) : cleaned)
  let count = 0
  let last = false
  for (const line of rows) {
    if (!line.startsWith('> ')) continue
    const row = collapseWords(stripLeadingPlainMark(line.slice(2)))
    last = row !== '' && first.startsWith(row)
    if (last) count++
  }
  return { count, last }
}

function bareText(value: string): string {
  return value.replace(/[\s\u200b]+/gu, '')
}

export function agyBoxHolds(box: readonly string[], words: string): boolean {
  if (box.length === 0) return false
  if (AGY_MORE_LINES_RE.test(box[0]!)) {
    const rest = bareText(box.slice(1).join(''))
    return rest !== '' && bareText(words).endsWith(rest)
  }
  return bareText(box.join('')) === bareText(words)
}

/**
 * Pulls all waiting native messages out of `agy 1.6.4`'s TUI queue via `↑`,
 * clears the CLI input box with `\x15`/`\x0b` (never `Esc`), and returns restored texts.
 */
export async function takeAgyNativeQueue(
  io: AgyTakeQueueIO,
  asked: readonly string[],
): Promise<string[]> {
  const sleep = io.sleep ?? defaultNativeQueueSleep
  const msg = (code: HerdrNativeQueueErrorCode): HerdrNativeQueueError =>
    createNativeQueueError(code, io.messages)

  const clearBox = async (sc: string, minLines: number): Promise<void> => {
    let current = sc
    for (let attempt = 0; attempt < AGY_CLEAR_BOX_MAX_ATTEMPTS; attempt++) {
      const parsed = extractAgyBox(current)
      if (!parsed.ok || parsed.box.length === 0) return
      const n = 2 * Math.max(minLines, parsed.box.length) + 4
      await io.sendText(`${'\x15'.repeat(n)}${'\x0b'.repeat(n)}`)
      await sleep(AGY_CLEAR_BOX_PAUSE_MS)
      current = await io.readScreen()
    }
    const check = extractAgyBox(current)
    if (!check.ok || check.box.length === 0) return
    throw msg('queue_kept')
  }

  let sc = await io.readScreen()
  const initial = parseAgyQueuedOn(sc, asked)
  if (!initial.ok || isScreenBlockedOrModal(sc)) {
    throw msg('agent_blocked')
  }
  if (initial.items.length === 0) {
    throw msg('queue_empty')
  }
  if (!initial.items[0]!.editable) {
    throw msg('queue_cut')
  }

  const words = initial.items.map((m) => m.text)
  const all = words.join('\n')
  const lineCount = all.split('\n').length

  await clearBox(sc, 0)
  sc = await io.readScreen()
  const recheck = parseAgyQueuedOn(sc, [])
  if (recheck.ok && recheck.items.length === 0) {
    throw msg('queue_empty')
  }

  let { above } = extractAgyBox(sc)
  const beforeTaken = countAgyTakenIn(above, words[0]!)
  await io.sendKeys(['up'])

  let box: string[] = []
  let given = false
  for (
    let waited = 0;
    waited < NATIVE_QUEUE_TAKE_WAIT_MS && !given;
    waited += NATIVE_QUEUE_TAKE_STEP_MS
  ) {
    await sleep(NATIVE_QUEUE_TAKE_STEP_MS)
    let now: string
    try {
      now = await io.readScreen()
    } catch {
      continue
    }
    const parsed = extractAgyBox(now)
    if (!parsed.ok) continue
    sc = now
    box = parsed.box
    above = parsed.above
    const waiting = parseAgyQueuedOn(now, [])
    given = box.length > 0 && waiting.items.length === 0
  }

  const afterTaken = countAgyTakenIn(above, words[0]!)
  const taken =
    afterTaken.count > beforeTaken.count ||
    (afterTaken.last && !beforeTaken.last)

  try {
    await clearBox(sc, lineCount)
  } catch {
    // Best-effort post-withdrawal cleanup; surface the primary outcome below.
  }

  if (taken) throw msg('queue_empty')
  if (!given) throw msg('queue_kept')
  if (agyBoxHolds(box, all)) return words
  if (
    AGY_MORE_LINES_RE.test(box[0] ?? '') ||
    AGY_PASTE_MARK_RE.test(box.join('\n'))
  ) {
    return words
  }
  return [box.join('\n')]
}
