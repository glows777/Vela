import type { VelaRuntime } from '@glows777/vela'
import type { Message, MessageToolCall } from '../shared/bridge.ts'
import {
  compareMessagesChronological,
  listAllSessionFailureMessages,
} from './runtime-session-history.ts'
import { foldToolResults } from './runtime-stream.ts'

const DEFAULT_TAIL_LIMIT = 60
const MAX_TAIL_LIMIT = 500
const MIN_RAW_CHUNK = 20

type RuntimeMessageRecord = Awaited<
  ReturnType<VelaRuntime['sessions']['messages']>
>['messages'][number]

type FoldAcrossPagesFn = (params: {
  read: (
    cursor: string,
    limit: number,
  ) => Promise<{ messages: RuntimeMessageRecord[]; nextCursor?: string }>
  cursor: string | undefined
  messages: readonly Message[]
  byId: ReadonlyMap<string, MessageToolCall>
}) => Promise<void>

function parseBeforeSeq(value: unknown): number {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new Error(`Invalid messages before: "${String(value)}"`)
  }
  const seq = Number(value)
  if (!Number.isSafeInteger(seq)) {
    throw new Error(`Invalid messages before: "${value}"`)
  }
  return seq
}

/**
 * Reads a tail-first or backward page of local session history targeting `limit` visible rows.
 *
 * Raw rows are buffered across chunks and projected chronologically so `role: 'tool'` rows fold
 * into the assistant `tool_call` rows they answer even when a chunk splits them. `prevCursor` is
 * anchored to the first drawn row's `seq` (never a skipped leading `role: 'tool'` row), and older
 * pages look forward from their newest raw row so a trailing `tool_call` whose result sits in the
 * already-loaded newer page still arrives folded.
 */
export async function fetchLocalTailMessages(params: {
  runtime: VelaRuntime
  sessionId: string
  sessionCreatedAt: string
  after?: string
  cursor?: string
  before?: string
  recent?: boolean
  limit?: number
  getClientId: (messageId: string) => string | undefined
  toDesktopMessage: (
    msg: RuntimeMessageRecord,
    clientMessageId?: string,
  ) => Message | undefined
  foldToolResultsAcrossPages: FoldAcrossPagesFn
}): Promise<{ messages: Message[]; prevCursor?: string }> {
  const {
    runtime,
    sessionId,
    sessionCreatedAt,
    after,
    cursor,
    before,
    recent,
    limit,
    getClientId,
    toDesktopMessage,
    foldToolResultsAcrossPages,
  } = params

  let beforeSeq: number | undefined
  if (before !== undefined) {
    if (after !== undefined || cursor !== undefined || recent !== undefined) {
      throw new Error('before cannot be combined with after, cursor, or recent')
    }
    beforeSeq = parseBeforeSeq(before)
  } else if (after !== undefined || cursor !== undefined) {
    throw new Error('recent cannot be combined with after or cursor')
  }

  const rawLimit = limit ?? DEFAULT_TAIL_LIMIT
  if (!Number.isFinite(rawLimit) || rawLimit < 1) {
    throw new Error(`Invalid messages limit: "${limit}"`)
  }
  const want = Math.max(1, Math.min(MAX_TAIL_LIMIT, Math.trunc(rawLimit)))

  const rawChunks: RuntimeMessageRecord[][] = []
  const mappedBySeq = new Map<number, Message | undefined>()
  const seenCursors = new Set<string>(before !== undefined ? [before] : [])
  let visibleCount = 0
  let chunkBefore: string | undefined = before
  let reachedStart = false

  while (!reachedStart && visibleCount <= want) {
    const chunkLimit = Math.min(
      MAX_TAIL_LIMIT,
      Math.max(want - visibleCount + 1, MIN_RAW_CHUNK),
    )
    const page = await runtime.sessions.messages({
      sessionId,
      ...(chunkBefore !== undefined
        ? { before: chunkBefore }
        : { recent: true }),
      limit: chunkLimit,
    })
    const rows = page.messages as RuntimeMessageRecord[]
    if (rows.length === 0) {
      reachedStart = true
      break
    }
    rawChunks.push(rows)
    for (const row of rows) {
      if (row.role === 'tool' || !row.role) continue
      const mapped = toDesktopMessage(row, getClientId(row.id))
      mappedBySeq.set(row.seq, mapped)
      if (mapped) visibleCount += 1
    }
    if (!page.prevCursor || seenCursors.has(page.prevCursor)) {
      reachedStart = true
      break
    }
    seenCursors.add(page.prevCursor)
    chunkBefore = page.prevCursor
  }

  const rawRows = rawChunks.reverse().flat()
  const visible: Array<{ msg: Message; seq: number }> = []
  const toolCallsById = new Map<string, MessageToolCall>()
  for (const row of rawRows) {
    if (row.role === 'tool') {
      foldToolResults(row.content, toolCallsById, row)
      continue
    }
    const mapped = mappedBySeq.get(row.seq)
    if (!mapped) continue
    if (mapped.tools?.length) {
      for (const tool of mapped.tools) toolCallsById.set(tool.id, tool)
    }
    visible.push({ msg: mapped, seq: row.seq })
  }

  const hasMore = visible.length > want || !reachedStart
  const kept =
    visible.length > want ? visible.slice(visible.length - want) : visible
  const keptMessages = kept.map((entry) => entry.msg)
  const prevCursor =
    hasMore && kept.length > 0 ? String(kept[0]!.seq) : undefined

  const newestRawSeq = rawRows.at(-1)?.seq
  if (beforeSeq !== undefined && newestRawSeq !== undefined) {
    await foldToolResultsAcrossPages({
      read: (nextCursor, nextLimit) =>
        runtime.sessions.messages({
          sessionId,
          cursor: nextCursor,
          limit: nextLimit,
        }) as Promise<{
          messages: RuntimeMessageRecord[]
          nextCursor?: string
        }>,
      cursor: String(newestRawSeq),
      messages: keptMessages,
      byId: toolCallsById,
    })
  }

  const allFailures = await listAllSessionFailureMessages(
    runtime,
    sessionId,
    sessionCreatedAt,
  )
  let windowFailures: Message[] = []
  if (allFailures.length > 0) {
    let prevOldest: string | undefined
    if (beforeSeq !== undefined) {
      const anchor = await runtime.sessions.messages({
        sessionId,
        ...(beforeSeq > 0 ? { cursor: String(beforeSeq - 1) } : {}),
        limit: 1,
      })
      prevOldest = (anchor.messages as RuntimeMessageRecord[])[0]?.createdAt
    }
    const oldest = keptMessages[0]?.createdAt
    windowFailures = allFailures.filter((failure) => {
      if (prevOldest !== undefined) {
        if (failure.createdAt.localeCompare(prevOldest) >= 0) return false
      } else if (beforeSeq !== undefined) {
        const newest = keptMessages.at(-1)?.createdAt
        if (
          newest !== undefined &&
          failure.createdAt.localeCompare(newest) > 0
        ) {
          return false
        }
      }
      if (!prevCursor || oldest === undefined) return true
      return failure.createdAt.localeCompare(oldest) >= 0
    })
  }

  const messages =
    windowFailures.length > 0
      ? [...keptMessages, ...windowFailures].sort(compareMessagesChronological)
      : keptMessages

  return prevCursor !== undefined ? { messages, prevCursor } : { messages }
}
