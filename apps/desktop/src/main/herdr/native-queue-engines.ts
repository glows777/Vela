/**
 * Native TUI waiting-queue parsers and `↑` take-back editors for Antigravity
 * (`agy 1.6.4`) and Claude Code (`claude 2.1.358`), unified onto `PreparedScreen`,
 * `pollScreenUntil<T>()`, `pollUntil<T>()`, and `retryScreenAction()`.
 */

import { createHash } from 'node:crypto'
import type { HerdrClient } from './client.ts'
import { asRecord, assertUnderAllowedRoot } from './parsers/normalize.ts'
import type { SessionBinding } from './parsers/types.ts'
import { readLocalBoundedNoFollow } from './safe-fs.ts'
import {
  defaultScreenSleep,
  inspectTerminalScreen,
  pollScreenUntil,
  pollUntil,
  prepareScreen,
  retryScreenAction,
} from './screen-state/index.ts'
import { AGY_WORK_ROW_RE, trimFrame } from './screen-state/prepared.ts'
import { clearDraftBytes } from './submit-guard.ts'

export const PLAIN_MARK = '\u200b'
export const NATIVE_QUEUE_TAKE_STEP_MS = 100
export const NATIVE_QUEUE_TAKE_WAIT_MS = 3_000

const AGY_QUEUED_FOOTER_RE = /^Press up to edit queued messages\b/
const AGY_QUEUED_KEY_RE = /\s*\(((?:ctrl|alt)\+[a-z0-9]) to send immediately\)$/
const AGY_MORE_LINES_RE = /^↑ \d+ more lines?$/
const AGY_PASTE_MARK_RE = /\[(?:Image|Pasted text) #?\d+/
const AGY_SHORTCUTS_FOOTER_RE =
  /^(?:\? for shortcuts|esc(?:ape)?\b\s*(?:to\s+)?(?:cancel|interrupt|stop|close|go back)\b)/i
const HC_OPEN_RE = /<hc(?:\s[^>]*)?>/
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g
const LEADING_MACHINE_TAG_RE = /^\s*<([a-z][a-z0-9_-]*)[\s>]/u
const NON_HUMAN_RE =
  /^(?:Another Claude session sent a message:\s*)?<teammate-message[\s>]|<command-name>[\s\S]*?<\/command-name>|<local-command-(?:stdout|stderr)>[\s\S]*?<\/local-command-(?:stdout|stderr)>|^<skill name="[^"]+" location="[^"]*">\r?\n[\s\S]*?\r?\n<\/skill>|<task-notification>[\s\S]*?<summary>[\s\S]*?<\/summary>/u
const ANY_SIMPLE_TAG_RE = /^\s*<([a-z][a-z0-9-]*)>/u
const CLAUDE_IMAGE_MARK_RE = /\[Image #\d+\]/g
const IMAGE_PATH_TOKEN_RE =
  /"[^"\n]+\.(?:png|jpe?g|gif|webp|heic|heif)"|'[^'\n]+\.(?:png|jpe?g|gif|webp|heic|heif)'|\S+\.(?:png|jpe?g|gif|webp|heic|heif)/gi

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
type Withdrawn = { id: string; text: string; raw: string; human: boolean }
type QueueEntry = { timestamp: string; content: string; human: boolean }
type ClaudeQueueReplay = {
  waiting: NativeQueuedMessage[]
  withdrawn: Withdrawn[]
  activeTotal: number
}
type ClaudeTakeQueueIO = BaseTakeQueueIO & {
  readQueue(): Promise<ClaudeQueueReplay>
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

const makeErr = (
  code: HerdrNativeQueueErrorCode,
  messages?: Partial<Record<HerdrNativeQueueErrorCode, string>>,
) =>
  new HerdrNativeQueueError(
    code,
    messages?.[code] ?? DEFAULT_NATIVE_QUEUE_MESSAGES[code],
  )

export function stripLeadingPlainMark(text: string): string {
  const m = /^\s*\u200b([!$])/.exec(text)
  return m
    ? text.slice(m.index + m[0].length - 1)
    : text.startsWith(PLAIN_MARK)
      ? text.slice(1)
      : text
}

const collapseWords = (v: string) => v.trim().replace(/\s+/gu, ' ')
const flatWords = (v: string) => collapseWords(stripLeadingPlainMark(v))
const bareText = (v: string) => v.replace(/[\s\u200b]+/gu, '')

// --- Antigravity (`agy 1.6.4`) screen queue parser & take-back ---

const isAgyRule = (l: string) => /^─{6,}$/u.test(l.trim())
const isAgyPrompt = (l: string) => {
  const t = trimFrame(l)
  return (
    t === '>' ||
    /^>\s/u.test(t) ||
    (t.startsWith('>') && !/^>\s*\d+[.)]/.test(t))
  )
}
const hasPromptFirst = (
  lines: readonly string[],
  top: number,
  bottom: number,
) => {
  if (top < 0 || bottom - top > 16) return false
  const first = lines.slice(top + 1, bottom).find((l) => trimFrame(l))
  return Boolean(first && isAgyPrompt(first))
}

function findAgyBoxEdges(
  lines: readonly string[],
  maxBottom = lines.length - 1,
): [number, number] {
  let bottom = Math.min(maxBottom, lines.length - 1)
  while (bottom >= 0 && !isAgyRule(lines[bottom]!)) bottom--
  for (let top = bottom - 1, skipped = 0; top >= 0; top--) {
    if (!isAgyRule(lines[top]!)) continue
    const hasWork = lines
      .slice(top + 1, bottom)
      .some((l) => AGY_WORK_ROW_RE.test(trimFrame(l)))
    if (
      hasPromptFirst(lines, top, bottom) &&
      (!hasWork || isAgyPrompt(lines[top + 1] ?? ''))
    )
      return [top, bottom]
    if (++skipped > 6) break
    bottom = top
  }
  return [-1, bottom]
}

function agyQueuedId(index: number, row: string): string {
  let h = 0x811c9dc5
  for (const b of Buffer.from(
    [...row.replace(/\.+$/u, '')].slice(0, 6).join(''),
    'utf8',
  ))
    h = Math.imul(h ^ b, 0x01000193) >>> 0
  return `agy-queued-${index}-${(h >>> 0).toString(36)}`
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
    const cand = stripLeadingPlainMark(asked[i]!)
    const all = collapseWords(cand)
    if (all === start || all === row) {
      used[i] = true
      return { text: cand, whole: true }
    }
  }
  if (!cut) return { text: row, whole: true }
  const matches = asked.flatMap((a, i) => {
    if (used[i] || !start) return []
    const cand = stripLeadingPlainMark(a)
    return collapseWords(cand).startsWith(start) &&
      countAgyTakenIn(absorbed, cand).count === 0
      ? [i]
      : []
  })
  const distinct = new Set(matches.map((i) => flatWords(asked[i]!)))
  const pick = matches.at(-1)
  if (distinct.size !== 1 || pick === undefined)
    return { text: `${start.trimEnd()}…`, whole: false }
  used[pick] = true
  return { text: stripLeadingPlainMark(asked[pick]!), whole: true }
}

export function parseAgyQueuedOn(
  screen: string,
  asked: readonly string[] = [],
): { items: NativeQueuedMessage[]; ok: boolean } {
  const p = prepareScreen(screen)
  const [raw, lines] = [p.cleanRows, p.ownRows]
  const end = p.trimmedOwnRows.length - 1
  if (end < 0) return { items: [], ok: false }
  const isQueuedFooter = AGY_QUEUED_FOOTER_RE.test(lines[end]!.trim())
  if (!isQueuedFooter) {
    const foot = p.framedOwnRows[end]!
    if (
      p.agySubagentRowIndex >= 0 ||
      (!AGY_SHORTCUTS_FOOTER_RE.test(foot) && !isAgyRule(lines[end]!))
    )
      return { items: [], ok: false }
    let rb = isAgyRule(lines[end]!) ? end : end - 1
    for (let seen = 0; rb >= 0 && seen < 3; rb--) {
      if (!lines[rb]!.trim()) continue
      if (isAgyRule(lines[rb]!)) break
      seen++
    }
    if (rb < 0 || !isAgyRule(lines[rb]!)) return { items: [], ok: false }
    const [top, bottom] = findAgyBoxEdges(lines, rb)
    return { items: [], ok: hasPromptFirst(lines, top, bottom) }
  }

  let bottom = end - 1
  while (bottom >= 0 && !lines[bottom]!.trim()) bottom--
  if (bottom < 0 || !isAgyRule(lines[bottom]!)) return { items: [], ok: false }
  const [top, boxBottom] = findAgyBoxEdges(lines, bottom)
  if (top < 0) return { items: [], ok: false }

  const draft = lines
    .slice(top + 1, boxBottom)
    .join('\n')
    .trim()
    .replace(/^>/, '')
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
    if (rows.length === 0 && t.startsWith('⎿')) editable = false
    if (t.startsWith('▸ ') && !t.slice(2).startsWith('Thought for ')) {
      rows.push(t.slice(2))
      continue
    }
    if (rows.length > 0 || (t !== '' && !t.startsWith('⎿'))) break
  }

  const absorbed = lines.slice(0, top)
  const used = new Array<boolean>(asked.length).fill(false)
  const items: NativeQueuedMessage[] = []
  for (let i = rows.length - 1; i >= 0; i--) {
    let row = rows[i]!
    let sendKeys: string[] | undefined
    if (i === 0) {
      const m = AGY_QUEUED_KEY_RE.exec(row)
      if (m) {
        row = row.slice(0, row.length - m[0].length)
        if (!draft.trim()) sendKeys = [m[1]!]
      }
    }
    const { text, whole } = resolveAgyQueuedText(row, asked, used, absorbed)
    if (!whole || text.startsWith('<hc')) editable = false
    items.push({
      id: agyQueuedId(items.length, row),
      text,
      editable: false,
      ...(sendKeys ? { sendKeys } : {}),
    })
  }
  for (const item of items) item.editable = editable
  return { items, ok: true }
}

export function extractAgyBox(screen: string): {
  box: string[]
  above: string[]
  ok: boolean
} {
  const p = prepareScreen(screen)
  const [top, bottom] = findAgyBoxEdges(p.cleanRows)
  const firstRow = top >= 0 ? (p.cleanRows[top + 1]?.trim() ?? '') : ''
  if (top < 0 || top + 1 >= bottom || !firstRow.startsWith('>'))
    return { box: [], above: [], ok: false }
  const box = [
    firstRow.slice(1).trim(),
    ...p.cleanRows.slice(top + 2, bottom).map((l) => l.trim()),
  ]
  while (box.at(-1) === '') box.pop()
  return { box, above: p.ownRows.slice(0, top) as string[], ok: true }
}

export function countAgyTakenIn(
  rows: readonly string[],
  text: string,
): { count: number; last: boolean } {
  const first = flatWords(text.trim().split('\n', 1)[0]!)
  let count = 0
  let last = false
  for (const line of rows) {
    if (!line.startsWith('> ')) continue
    const row = flatWords(line.slice(2))
    last = row !== '' && first.startsWith(row)
    if (last) count++
  }
  return { count, last }
}

export function agyBoxHolds(box: readonly string[], words: string): boolean {
  if (box.length === 0) return false
  if (AGY_MORE_LINES_RE.test(box[0]!)) {
    const rest = bareText(box.slice(1).join(''))
    return rest !== '' && bareText(words).endsWith(rest)
  }
  return bareText(box.join('')) === bareText(words)
}

export async function takeAgyNativeQueue(
  io: BaseTakeQueueIO,
  asked: readonly string[],
): Promise<string[]> {
  const sleep = io.sleep ?? defaultScreenSleep
  const err = (code: HerdrNativeQueueErrorCode) => makeErr(code, io.messages)
  const clearBox = async (sc: string, minLines: number) => {
    const res = await retryScreenAction({
      read: () => io.readScreen(),
      initialScreen: sc,
      hasInitialScreen: true,
      maxAttempts: 4,
      settleMs: 120,
      sleep,
      needsAction: (s) => {
        const p = extractAgyBox(s)
        return p.ok && p.box.length > 0
      },
      act: async (s) => {
        const n = 2 * Math.max(minLines, extractAgyBox(s).box.length) + 4
        await io.sendText(`${'\x15'.repeat(n)}${'\x0b'.repeat(n)}`)
      },
    })
    const chk = res.screen ? extractAgyBox(res.screen) : { ok: false, box: [] }
    if (chk.ok && chk.box.length > 0) throw err('queue_kept')
  }

  let sc = await io.readScreen()
  const init = parseAgyQueuedOn(sc, asked)
  if (
    !init.ok ||
    inspectTerminalScreen({ screen: sc, engine: 'agy' }).facts.blockedOrModal
  )
    throw err('agent_blocked')
  if (init.items.length === 0) throw err('queue_empty')
  if (!init.items[0]!.editable) throw err('queue_cut')

  const words = init.items.map((m) => m.text)
  const all = words.join('\n')
  await clearBox(sc, 0)
  sc = await io.readScreen()
  const recheck = parseAgyQueuedOn(sc, [])
  if (recheck.ok && recheck.items.length === 0) throw err('queue_empty')

  let { above } = extractAgyBox(sc)
  const before = countAgyTakenIn(above, words[0]!)
  await io.sendKeys(['up'])

  let box: string[] = []
  const given = await pollScreenUntil<boolean>({
    read: () => io.readScreen(),
    timeoutMs: NATIVE_QUEUE_TAKE_WAIT_MS,
    intervalMs: NATIVE_QUEUE_TAKE_STEP_MS,
    delayFirst: true,
    clockMode: 'steps',
    ignoreReadErrors: true,
    sleep,
    check: ({ screen }) => {
      const p = extractAgyBox(screen)
      if (!p.ok) return { done: false }
      sc = screen
      box = p.box
      above = p.above
      return box.length > 0 && parseAgyQueuedOn(screen, []).items.length === 0
        ? { done: true, value: true }
        : { done: false }
    },
    fallback: () => false,
  })

  const after = countAgyTakenIn(above, words[0]!)
  const taken = after.count > before.count || (after.last && !before.last)
  await clearBox(sc, all.split('\n').length).catch(() => {})
  if (taken) throw err('queue_empty')
  if (!given) throw err('queue_kept')
  return agyBoxHolds(box, all) ||
    AGY_MORE_LINES_RE.test(box[0] ?? '') ||
    AGY_PASTE_MARK_RE.test(box.join('\n'))
    ? words
    : [box.join('\n')]
}

// --- Claude Code (`claude 2.1.358`) JSONL queue replay & take-back ---

const emptyQueue = (): ClaudeQueueReplay => ({
  waiting: [],
  withdrawn: [],
  activeTotal: 0,
})
const cleanClaudeText = (raw: string) =>
  stripLeadingPlainMark(raw.replace(SYSTEM_REMINDER_RE, '')).trim()

export function isHumanClaudeQueueContent(content: string): boolean {
  const m = LEADING_MACHINE_TAG_RE.exec(content)
  if (m && m[1] !== 'pasted_content' && content.includes(`</${m[1]}>`))
    return false
  const cleaned = cleanClaudeText(content)
  if (
    !cleaned ||
    NON_HUMAN_RE.test(cleaned) ||
    cleaned.startsWith('[Request interrupted')
  )
    return false
  const tag = ANY_SIMPLE_TAG_RE.exec(cleaned)
  return !(tag && cleaned.includes(`</${tag[1]}>`))
}

const toClaudeQueued = (e: QueueEntry): NativeQueuedMessage => ({
  id: `claude-queued-${createHash('sha1').update(`${e.timestamp}\0${e.content}`).digest('hex').slice(0, 16)}`,
  text: cleanClaudeText(e.content),
  editable: false,
})

export function replayClaudeQueue(
  jsonlTail: string,
  options?: { requireTrailingNewline?: boolean },
): ClaudeQueueReplay {
  if (!jsonlTail?.includes('"queue-operation"')) return emptyQueue()
  let src = jsonlTail
  if (options?.requireTrailingNewline && !src.endsWith('\n')) {
    const nl = src.lastIndexOf('\n')
    if (nl < 0) return emptyQueue()
    src = src.slice(0, nl + 1)
  }

  const [queue, popped]: [QueueEntry[], QueueEntry[]] = [[], []]
  for (const line of src.split('\n')) {
    if (!line.includes('"queue-operation"')) continue
    let rec: Record<string, unknown> | null = null
    try {
      rec = asRecord(JSON.parse(line))
    } catch {
      continue
    }
    if (rec?.type !== 'queue-operation') continue
    const content = typeof rec.content === 'string' ? rec.content : ''
    const timestamp = rec.timestamp == null ? '' : String(rec.timestamp)
    if (rec.operation === 'enqueue')
      queue.push({
        timestamp,
        content,
        human: isHumanClaudeQueueContent(content),
      })
    else if (rec.operation === 'dequeue')
      queue.splice(
        Math.max(
          0,
          queue.findIndex((e) => e.human),
        ),
        1,
      )
    else if (rec.operation === 'remove' || rec.operation === 'popAll') {
      const idx = queue.findIndex((e) => e.content === content)
      if (idx >= 0) {
        if (rec.operation === 'popAll') popped.push(queue[idx]!)
        queue.splice(idx, 1)
      }
    }
  }
  return {
    waiting: queue.filter((e) => e.human).map(toClaudeQueued),
    withdrawn: popped.map((e) => ({
      ...toClaudeQueued(e),
      raw: e.content,
      human: e.human,
    })),
    activeTotal: queue.length,
  }
}

export function restoreClaudeImagePaths(
  queued: readonly string[],
  asked: readonly string[],
): { texts: string[]; ok: boolean } {
  const texts = [...queued]
  let next = asked.length - 1
  for (let i = queued.length - 1; i >= 0; i--) {
    CLAUDE_IMAGE_MARK_RE.lastIndex = 0
    if (!CLAUDE_IMAGE_MARK_RE.test(queued[i]!)) continue
    const want = flatWords(queued[i]!.replace(CLAUDE_IMAGE_MARK_RE, '\x00'))
    while (
      next >= 0 &&
      flatWords(asked[next]!.replace(IMAGE_PATH_TOKEN_RE, '\x00')) !== want
    )
      next--
    if (next < 0) return { texts: [], ok: false }
    texts[i] = stripLeadingPlainMark(asked[next--]!)
  }
  return { texts, ok: true }
}

export function enrichClaudeWaitingQueue(
  waiting: readonly NativeQueuedMessage[],
  asked: readonly string[],
): NativeQueuedMessage[] {
  if (waiting.length === 0) return []
  const restored = restoreClaudeImagePaths(
    waiting.map((i) => i.text),
    asked,
  )
  return waiting.map((item, idx) => ({
    ...item,
    text: restored.ok ? restored.texts[idx]! : item.text,
    editable: restored.ok,
  }))
}

export async function readBoundClaudeSessionQueue(params: {
  binding: SessionBinding | null | undefined
  machine: string | null
  homeDir: string
  fileRead?: HerdrClient['fileRead']
}): Promise<ClaudeQueueReplay | null> {
  const { binding, machine, homeDir, fileRead } = params
  if (binding?.kind !== 'file' || binding.engine !== 'claude') return null
  if (machine === null) {
    let validPath: string
    try {
      validPath = assertUnderAllowedRoot('claude', binding.path, homeDir, {
        verifyLocal: true,
      })
    } catch {
      return null
    }
    const tail = readLocalBoundedNoFollow(validPath, 512 * 1024, {
      fromTail: true,
    })
    return tail === null
      ? null
      : replayClaudeQueue(tail, { requireTrailingNewline: true })
  }
  if (!fileRead) return null
  const probe = await fileRead({
    on: machine,
    path: binding.path,
    offset: 1,
    limit: 1,
  }).catch(() => null)
  if (!probe || probe.lines <= 0) return emptyQueue()
  const page = await fileRead({
    on: machine,
    path: binding.path,
    offset: Math.max(1, probe.lines - 399),
    limit: 400,
  }).catch(() => null)
  return !page || page.last < page.first
    ? null
    : replayClaudeQueue(page.text, { requireTrailingNewline: false })
}

export async function takeClaudeNativeQueue(
  io: ClaudeTakeQueueIO,
  asked: readonly string[],
): Promise<{ words: string[]; notes: string[] }> {
  const sleep = io.sleep ?? defaultScreenSleep
  const err = (code: HerdrNativeQueueErrorCode) => makeErr(code, io.messages)
  const draftOn = (s: string) =>
    s ? inspectTerminalScreen({ screen: s, engine: 'claude' }).facts.draft : ''
  const clearBox = async () =>
    (
      await retryScreenAction({
        read: () => io.readScreen(),
        maxAttempts: 4,
        settleMs: 80,
        sleep,
        needsAction: (s) => Boolean(draftOn(s)),
        act: (s) => io.sendText(clearDraftBytes(draftOn(s), false)),
      })
    ).acted

  const init = await io.readQueue()
  if (init.waiting.length === 0) throw err('queue_empty')
  if (
    !restoreClaudeImagePaths(
      init.waiting.map((m) => m.text),
      asked,
    ).ok
  )
    throw err('queue_image')

  const sc = await io.readScreen()
  const { facts } = inspectTerminalScreen({ screen: sc, engine: 'claude' })
  if (!sc || facts.composer === null || facts.blockedOrModal)
    throw err('agent_blocked')

  await clearBox()
  await io.sendKeys(['up'])

  const oldCounts = new Map<string, number>()
  for (const m of init.withdrawn)
    oldCounts.set(m.id, (oldCounts.get(m.id) ?? 0) + 1)

  let back: Withdrawn[] = []
  let waiting = init.waiting
  await pollUntil<void>({
    timeoutMs: NATIVE_QUEUE_TAKE_WAIT_MS,
    intervalMs: NATIVE_QUEUE_TAKE_STEP_MS,
    delayFirst: true,
    clockMode: 'steps',
    sleep,
    step: async () => {
      const latest = await io.readQueue().catch(() => null)
      if (!latest) return { done: false }
      waiting = latest.waiting
      const rem = new Map(oldCounts)
      back = []
      for (const item of latest.withdrawn) {
        const prev = rem.get(item.id) ?? 0
        if (prev > 0) rem.set(item.id, prev - 1)
        else back.push(item)
      }
      return latest.activeTotal === 0
        ? { done: true, value: undefined }
        : { done: false }
    },
    fallback: () => undefined,
  })

  if (back.length === 0 && waiting.length === 0) await sleep(150)
  const held = await clearBox().catch(() => false)

  let words: string[] = []
  const notes: string[] = []
  if (back.length > 0) {
    for (const m of back)
      (m.human ? words : notes).push(m.human ? m.text : m.raw)
  } else if (waiting.length === 0) throw err('queue_empty')
  else if (held) words = waiting.map((m) => m.text)
  else throw err('queue_kept')

  const restored = restoreClaudeImagePaths(words, asked)
  return { words: restored.ok ? restored.texts : words, notes }
}
