/**
 * Claude Code (`claude 2.1.358`) standalone bounded JSONL `queue-operation`
 * reader and `↑` take-back editor.
 *
 * Kept standalone from `parsers/claude.ts` (`transcripts` slice) and free of
 * `electron` imports so Desktop IPC, Mobile Bridge, and Bun unit tests share it.
 */

import { createHash } from 'node:crypto'
import type { HerdrClient } from './client.ts'
import {
  type BaseTakeQueueIO,
  createNativeQueueError,
  defaultNativeQueueSleep,
  type HerdrNativeQueueError,
  type HerdrNativeQueueErrorCode,
  NATIVE_QUEUE_TAKE_STEP_MS,
  NATIVE_QUEUE_TAKE_WAIT_MS,
  type NativeQueuedMessage,
  stripLeadingPlainMark,
} from './native-queue-agy.ts'
import { asRecord, assertUnderAllowedRoot } from './parsers/normalize.ts'
import type { SessionBinding } from './parsers/types.ts'
import { readLocalBoundedNoFollow } from './safe-fs.ts'
import { inspectTerminalScreen } from './screen-state/index.ts'
import { clearDraftBytes } from './submit-guard.ts'

const CLAUDE_QUEUE_TAIL_BYTES = 512 * 1024
const CLAUDE_REMOTE_TAIL_LINES = 400
const CLAUDE_CLEAR_DRAFT_PAUSE_MS = 80
const CLAUDE_CLEAR_DRAFT_ATTEMPTS = 4
const CLAUDE_LATE_RECALL_SETTLE_MS = 150

const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g
const LEADING_MACHINE_TAG_RE = /^\s*<([a-z][a-z0-9_-]*)[\s>]/u
const TEAMMATE_START_RE =
  /^(?:Another Claude session sent a message:\s*)?<teammate-message[\s>]/u
const COMMAND_TAG_RE =
  /<command-name>[\s\S]*?<\/command-name>|<local-command-(?:stdout|stderr)>[\s\S]*?<\/local-command-(?:stdout|stderr)>/
const PI_SKILL_TAG_RE =
  /^<skill name="[^"]+" location="[^"]*">\r?\n[\s\S]*?\r?\n<\/skill>/
const TASK_NOTIFICATION_SUMMARY_RE =
  /<task-notification>[\s\S]*?<summary>[\s\S]*?<\/summary>/
const ANY_SIMPLE_TAG_RE = /^\s*<([a-z][a-z0-9-]*)>/u
const CLAUDE_IMAGE_MARK_RE = /\[Image #\d+\]/g
const IMAGE_PATH_TOKEN_RE =
  /"[^"\n]+\.(?:png|jpe?g|gif|webp|heic|heif)"|'[^'\n]+\.(?:png|jpe?g|gif|webp|heic|heif)'|\S+\.(?:png|jpe?g|gif|webp|heic|heif)/gi

type ClaudeWithdrawnMessage = {
  id: string
  text: string
  raw: string
  human: boolean
}

type ClaudeQueueEntry = {
  timestamp: string
  content: string
  human: boolean
}

/**
 * `activeTotal` counts every entry still queued (human and non-human), so a take can
 * tell a partially flushed `popAll` batch apart from a fully withdrawn queue.
 */
export type ClaudeQueueReplay = {
  waiting: NativeQueuedMessage[]
  withdrawn: ClaudeWithdrawnMessage[]
  activeTotal: number
}

const EMPTY_CLAUDE_QUEUE: ClaudeQueueReplay = {
  waiting: [],
  withdrawn: [],
  activeTotal: 0,
}

export type ClaudeTakeQueueIO = BaseTakeQueueIO & {
  readQueue(): Promise<ClaudeQueueReplay>
}

function stripSystemReminders(text: string): string {
  return text.replace(SYSTEM_REMINDER_RE, '')
}

function cleanClaudeQueuedText(raw: string): string {
  return stripLeadingPlainMark(stripSystemReminders(raw)).trim()
}

function isMachineMessage(raw: string): boolean {
  const m = LEADING_MACHINE_TAG_RE.exec(raw)
  return Boolean(m && m[1] !== 'pasted_content' && raw.includes(`</${m[1]}>`))
}

/**
 * Mirrors Alma `herdrtranscript/queue.go` + `items.go`: true only for genuine
 * human user messages (excluding `<hc>`, `<task-notification>`, `<teammate-message>`,
 * `<command-name>`/`<local-command-*>`, `[Request interrupted...`, etc.).
 */
export function isHumanClaudeQueueContent(content: string): boolean {
  if (isMachineMessage(content)) return false
  const cleaned = cleanClaudeQueuedText(content)
  if (!cleaned) return false
  if (TEAMMATE_START_RE.test(cleaned)) return false
  if (COMMAND_TAG_RE.test(cleaned)) return false
  if (PI_SKILL_TAG_RE.test(cleaned)) return false
  if (TASK_NOTIFICATION_SUMMARY_RE.test(cleaned)) return false
  const tag = ANY_SIMPLE_TAG_RE.exec(cleaned)
  if (tag && cleaned.includes(`</${tag[1]}>`)) return false
  if (cleaned.startsWith('[Request interrupted')) return false
  return true
}

function claudeQueueItemId(timestamp: string, content: string): string {
  const digest = createHash('sha1')
    .update(timestamp)
    .update('\0')
    .update(content)
    .digest('hex')
    .slice(0, 16)
  return `claude-queued-${digest}`
}

function toQueuedMessage(entry: ClaudeQueueEntry): NativeQueuedMessage {
  return {
    id: claudeQueueItemId(entry.timestamp, entry.content),
    text: cleanClaudeQueuedText(entry.content),
    editable: false,
  }
}

/**
 * Replays `queue-operation` (`enqueue`, `dequeue`, `remove`, `popAll`) records
 * from a Claude Code JSONL tail buffer, returning active human `waiting` items
 * and `popAll` `withdrawn` items (oldest first).
 */
export function replayClaudeQueue(
  jsonlTail: string,
  options?: { requireTrailingNewline?: boolean },
): ClaudeQueueReplay {
  if (!jsonlTail?.includes('"queue-operation"')) {
    return { ...EMPTY_CLAUDE_QUEUE }
  }
  let source = jsonlTail
  if (options?.requireTrailingNewline && !source.endsWith('\n')) {
    const lastNl = source.lastIndexOf('\n')
    if (lastNl < 0) return { ...EMPTY_CLAUDE_QUEUE }
    source = source.slice(0, lastNl + 1)
  }

  const queue: ClaudeQueueEntry[] = []
  const popped: ClaudeQueueEntry[] = []

  for (const rawLine of source.split('\n')) {
    if (!rawLine.includes('"queue-operation"')) continue
    let parsed: Record<string, unknown> | null = null
    try {
      parsed = asRecord(JSON.parse(rawLine))
    } catch {
      continue
    }
    if (parsed?.type !== 'queue-operation') continue
    const content = typeof parsed.content === 'string' ? parsed.content : ''
    const tsRaw = parsed.timestamp
    const timestamp =
      typeof tsRaw === 'string'
        ? tsRaw
        : tsRaw === undefined || tsRaw === null
          ? ''
          : String(tsRaw)

    switch (parsed.operation) {
      case 'enqueue': {
        queue.push({
          timestamp,
          content,
          human: isHumanClaudeQueueContent(content),
        })
        break
      }
      case 'dequeue': {
        let idx = 0
        for (let j = 0; j < queue.length; j++) {
          if (queue[j]!.human) {
            idx = j
            break
          }
        }
        if (idx < queue.length) {
          queue.splice(idx, 1)
        }
        break
      }
      case 'remove':
      case 'popAll': {
        for (let j = 0; j < queue.length; j++) {
          if (queue[j]!.content === content) {
            if (parsed.operation === 'popAll') {
              popped.push(queue[j]!)
            }
            queue.splice(j, 1)
            break
          }
        }
        break
      }
    }
  }

  const waiting = queue
    .filter((entry) => entry.human)
    .map((entry) => toQueuedMessage(entry))
  const withdrawn = popped.map((entry) => ({
    ...toQueuedMessage(entry),
    raw: entry.content,
    human: entry.human,
  }))
  return { waiting, withdrawn, activeTotal: queue.length }
}

function flatWords(value: string): string {
  return stripLeadingPlainMark(value).trim().replace(/\s+/gu, ' ')
}

/**
 * Restores image file paths behind Claude Code's `[Image #N]` placeholders by
 * matching against recently prompted messages (`asked`), newest-last.
 * Returns `ok: false` when any `[Image #N]` came from outside Vela (e.g. terminal clipboard paste).
 */
export function restoreClaudeImagePaths(
  queued: readonly string[],
  asked: readonly string[],
): { texts: string[]; ok: boolean } {
  const placeholder = '\x00'
  const texts = [...queued]
  let next = asked.length - 1
  for (let i = queued.length - 1; i >= 0; i--) {
    CLAUDE_IMAGE_MARK_RE.lastIndex = 0
    if (!CLAUDE_IMAGE_MARK_RE.test(queued[i]!)) continue
    const want = flatWords(
      queued[i]!.replace(CLAUDE_IMAGE_MARK_RE, placeholder),
    )
    while (
      next >= 0 &&
      flatWords(asked[next]!.replace(IMAGE_PATH_TOKEN_RE, placeholder)) !== want
    ) {
      next--
    }
    if (next < 0) return { texts: [], ok: false }
    texts[i] = stripLeadingPlainMark(asked[next]!)
    next--
  }
  return { texts, ok: true }
}

/**
 * Restores known image paths on Claude's waiting queue items and marks them all
 * `editable: true` iff every `[Image #N]` placeholder can be losslessly restored.
 */
export function enrichClaudeWaitingQueue(
  waiting: readonly NativeQueuedMessage[],
  asked: readonly string[],
): NativeQueuedMessage[] {
  if (waiting.length === 0) return []
  const restored = restoreClaudeImagePaths(
    waiting.map((item) => item.text),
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
  if (binding?.kind !== 'file' || binding.engine !== 'claude') {
    return null
  }
  if (machine === null) {
    let validatedPath: string
    try {
      validatedPath = assertUnderAllowedRoot('claude', binding.path, homeDir, {
        verifyLocal: true,
      })
    } catch {
      return null
    }
    const tail = readLocalBoundedNoFollow(
      validatedPath,
      CLAUDE_QUEUE_TAIL_BYTES,
      { fromTail: true },
    )
    if (tail === null) return null
    return replayClaudeQueue(tail, { requireTrailingNewline: true })
  }

  if (!fileRead) return null
  const probe = await fileRead({
    on: machine,
    path: binding.path,
    offset: 1,
    limit: 1,
  }).catch(() => null)
  if (!probe || probe.lines <= 0) return { ...EMPTY_CLAUDE_QUEUE }
  const start = Math.max(1, probe.lines - CLAUDE_REMOTE_TAIL_LINES + 1)
  const page = await fileRead({
    on: machine,
    path: binding.path,
    offset: start,
    limit: CLAUDE_REMOTE_TAIL_LINES,
  }).catch(() => null)
  if (!page || page.last < page.first) return null
  return replayClaudeQueue(page.text, { requireTrailingNewline: false })
}

/**
 * Pulls all waiting native messages out of `claude 2.1.358`'s TUI queue via `↑`,
 * clears the CLI `❯` input box, separates any non-human `<hc>` / `<task-notification>`
 * notes so the caller can re-send them immediately, and restores `[Image #N]` paths.
 */
export async function takeClaudeNativeQueue(
  io: ClaudeTakeQueueIO,
  asked: readonly string[],
): Promise<{ words: string[]; notes: string[] }> {
  const sleep = io.sleep ?? defaultNativeQueueSleep
  const msg = (code: HerdrNativeQueueErrorCode): HerdrNativeQueueError =>
    createNativeQueueError(code, io.messages)

  const clearBox = async (): Promise<boolean> => {
    let held = false
    for (let attempt = 0; attempt < CLAUDE_CLEAR_DRAFT_ATTEMPTS; attempt++) {
      const sc = await io.readScreen()
      const draft = sc
        ? inspectTerminalScreen({ screen: sc, engine: 'claude' }).facts.draft
        : ''
      if (!draft) return held
      held = true
      await io.sendText(clearDraftBytes(draft, false))
      await sleep(CLAUDE_CLEAR_DRAFT_PAUSE_MS)
    }
    return held
  }

  const initial = await io.readQueue()
  if (initial.waiting.length === 0) {
    throw msg('queue_empty')
  }
  const imageCheck = restoreClaudeImagePaths(
    initial.waiting.map((m) => m.text),
    asked,
  )
  if (!imageCheck.ok) {
    throw msg('queue_image')
  }

  const sc = await io.readScreen()
  const { facts } = inspectTerminalScreen({ screen: sc, engine: 'claude' })
  if (!sc || facts.composer === null || facts.blockedOrModal) {
    throw msg('agent_blocked')
  }

  await clearBox()
  await io.sendKeys(['up'])

  const oldCounts = new Map<string, number>()
  for (const m of initial.withdrawn) {
    oldCounts.set(m.id, (oldCounts.get(m.id) ?? 0) + 1)
  }

  let back: ClaudeWithdrawnMessage[] = []
  let waiting = initial.waiting
  for (
    let waited = 0;
    waited < NATIVE_QUEUE_TAKE_WAIT_MS;
    waited += NATIVE_QUEUE_TAKE_STEP_MS
  ) {
    await sleep(NATIVE_QUEUE_TAKE_STEP_MS)
    let latest: ClaudeQueueReplay
    try {
      latest = await io.readQueue()
    } catch {
      continue
    }
    waiting = latest.waiting
    const remainingOld = new Map(oldCounts)
    back = []
    for (const item of latest.withdrawn) {
      const prev = remainingOld.get(item.id) ?? 0
      if (prev > 0) {
        remainingOld.set(item.id, prev - 1)
      } else {
        back.push(item)
      }
    }
    // `↑` writes one `popAll` line per queued entry; wait until all queued
    // entries (human + non-human) have flushed so a partial batch is never lost.
    if (latest.activeTotal === 0) break
  }

  if (back.length === 0 && waiting.length === 0) {
    await sleep(CLAUDE_LATE_RECALL_SETTLE_MS)
  }

  let held = false
  try {
    held = await clearBox()
  } catch {
    // Best-effort post-withdrawal cleanup.
  }

  let words: string[] = []
  const notes: string[] = []
  if (back.length > 0) {
    for (const m of back) {
      if (m.human) words.push(m.text)
      else notes.push(m.raw)
    }
  } else if (waiting.length === 0) {
    throw msg('queue_empty')
  } else if (held) {
    for (const m of waiting) words.push(m.text)
  } else {
    throw msg('queue_kept')
  }

  const restored = restoreClaudeImagePaths(words, asked)
  if (restored.ok) {
    words = restored.texts
  }
  return { words, notes }
}
