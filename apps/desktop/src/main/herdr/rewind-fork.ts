/**
 * Pure session rewind-point discovery and session JSONL forking for Herdr engines
 * (`claude`, `codex`, `pi`, `vela`). Kept free of `HerdrClient` and `electron`
 * imports so both `rewind.ts` and `branch.ts` share it without cycles.
 */

import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  statSync,
} from 'node:fs'
import { dirname, join, sep } from 'node:path'
import type { Message } from '../../shared/bridge.ts'
import { parseAgyTranscript } from './parsers/agy.ts'
import { parseClaudeTranscript } from './parsers/claude.ts'
import { parseCodexTranscript } from './parsers/codex.ts'
import {
  asRecord,
  assertUnderAllowedRoot,
  isValidSessionId,
} from './parsers/normalize.ts'
import { parsePiTranscript } from './parsers/pi.ts'
import type { IndexedLine, TranscriptEngine } from './parsers/types.ts'
import { writeFileAtomicNoFollow } from './workspace-path-guard.ts'

export type DiscoveredRewindPoint = {
  id: string
  text: string
  time?: string
  /** 1-based line number in JSONL transcript (`-1` for Vela RPC). */
  lineNumber: number
  /** Byte offset in JSONL file where this message's line starts (`-1` for Vela RPC). */
  byteOffset: number
  /** Raw engine entry UUID / ID (Claude `uuid` or `pi` entry `id`). */
  entryId?: string
  /** Timestamp (ms) of agent activity immediately preceding this user turn. */
  activityBeforeMs: number | null
  /** Timestamp (ms) of first agent activity answering this user turn. */
  activityAfterMs: number | null
  /** Index of this user message inside the parsed `messages` array. */
  messageIndex: number
  /** True when remote discovery compacted this prompt's text so callers recover full text before editing. */
  textTruncated?: true
}

export type DiscoveredTranscriptPoints = {
  messages: Message[]
  points: DiscoveredRewindPoint[]
  /** 0-based byte offset of each 1-based line number (index = lineNumber - 1). */
  lineByteOffsets: number[]
  /** Raw text lines without trailing LF. */
  rawLines: string[]
  /** File size in bytes. */
  fileSizeBytes: number
}

export type ForkedSessionFile = {
  /** Session ID (Claude/Codex/pi UUID). */
  sessionId: string
  /** Argument passed to engine resume flag (`sessionId` for Claude/Codex, `file` for `pi`). */
  sessionArg: string
  /** Absolute path to the newly written session JSONL file. */
  file: string
}

const CODEX_ACTIVE_TYPE_RE =
  /"type"\s*:\s*"(?:function_call|custom_tool_call|local_shell_call|reasoning|web_search_call)"/
const CODEX_ASSISTANT_RE = /"role"\s*:\s*"assistant"/
const CODEX_EVENT_MSG_RE = /"type"\s*:\s*"event_msg"/
const FIRST_TURN_LOOKBACK_MS = 5 * 60_000

/** Computes the `[afterMs, beforeMs)` checkpoint time window for a user turn. */
export function checkpointWindowForPoint(
  point: Pick<
    DiscoveredRewindPoint,
    'activityBeforeMs' | 'activityAfterMs' | 'time'
  >,
): { afterMs: number | null; beforeMs: number | null } {
  let afterMs = point.activityBeforeMs
  if (afterMs === null && point.time) {
    const parsed = Date.parse(point.time)
    if (Number.isFinite(parsed)) {
      afterMs = parsed - FIRST_TURN_LOOKBACK_MS
    }
  }
  return { afterMs, beforeMs: point.activityAfterMs }
}

function parseIsoMs(iso?: string): number | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

function readTranscriptFileSafe(filePath: string): {
  buffer: Buffer
  rawLines: string[]
  indexedLines: IndexedLine[]
  lineByteOffsets: number[]
} {
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0)
  const fd = openSync(filePath, flags)
  let buffer: Buffer
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) {
      throw new Error(`Transcript is not a regular file: ${filePath}`)
    }
    buffer = readFileSync(fd)
  } finally {
    closeSync(fd)
  }

  const rawLines: string[] = []
  const indexedLines: IndexedLine[] = []
  const lineByteOffsets: number[] = []
  let start = 0
  let lineNumber = 1
  for (let i = 0; i <= buffer.length; i++) {
    if (i === buffer.length || buffer[i] === 0x0a) {
      if (i === buffer.length && start === i) break
      const end = i > start && buffer[i - 1] === 0x0d ? i - 1 : i
      const text = buffer.subarray(start, end).toString('utf8')
      lineByteOffsets.push(start)
      rawLines.push(text)
      indexedLines.push({ lineNumber, text })
      lineNumber++
      start = i + 1
    }
  }
  return { buffer, rawLines, indexedLines, lineByteOffsets }
}

function extractLineNumberFromMessageId(id: string): number {
  const match = /:L(\d+)$/.exec(id)
  if (!match?.[1]) return -1
  const n = Number.parseInt(match[1], 10)
  return Number.isSafeInteger(n) && n > 0 ? n : -1
}

function buildPointsFromMessages(
  messages: readonly Message[],
  resolveMeta: (msg: Message) => {
    lineNumber: number
    byteOffset: number
    entryId?: string
    textTruncated?: boolean
  },
): DiscoveredRewindPoint[] {
  const points: DiscoveredRewindPoint[] = []
  let lastActiveMs: number | null = null

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!
    if (msg.role === 'user') {
      const meta = resolveMeta(msg)
      points.push({
        id: msg.id,
        text: msg.text,
        ...(msg.createdAt ? { time: msg.createdAt } : {}),
        lineNumber: meta.lineNumber,
        byteOffset: meta.byteOffset,
        ...(meta.entryId ? { entryId: meta.entryId } : {}),
        activityBeforeMs: lastActiveMs,
        activityAfterMs: null,
        messageIndex: i,
        ...(meta.textTruncated ? { textTruncated: true } : {}),
      })
    } else if (msg.role === 'assistant') {
      const ms = parseIsoMs(msg.createdAt)
      if (ms !== null) {
        lastActiveMs = ms
        for (
          let p = points.length - 1;
          p >= 0 && points[p]!.activityAfterMs === null;
          p--
        ) {
          points[p]!.activityAfterMs = ms
        }
      }
    }
  }

  return points
}

/**
 * Parses pre-extracted JSONL transcript lines and byte offsets (`claude` | `codex` | `pi` | `agy`)
 * into ordered user rewind points. Shared by local `discoverFileRewindPoints` and remote
 * `discoverRemoteFileRewindPoints` so ID modes, entry UUIDs, and windows stay identical.
 */
export function buildDiscoveredTranscriptPointsFromLines(input: {
  engine: TranscriptEngine
  sessionId: string
  rawLines: string[]
  lineByteOffsets: number[]
  fileSizeBytes: number
  idMode?: 'byte' | 'line'
  compactedLineNumbers?: ReadonlySet<number>
}): DiscoveredTranscriptPoints {
  const { rawLines, lineByteOffsets, fileSizeBytes, compactedLineNumbers } =
    input
  const isTruncatedLine = (lineNumber: number) =>
    lineNumber > 0 && Boolean(compactedLineNumbers?.has(lineNumber))
  const indexedLines: IndexedLine[] = rawLines.map((text, i) => ({
    lineNumber: i + 1,
    text,
  }))
  const idMode = input.idMode ?? 'line'
  const parseLines: IndexedLine[] =
    idMode === 'byte'
      ? rawLines.map((text, i) => ({
          lineNumber: lineByteOffsets[i]! + 1,
          text,
        }))
      : indexedLines
  const locationByIdNum = new Map<
    number,
    { lineNumber: number; byteOffset: number }
  >()
  for (let i = 0; i < rawLines.length; i++) {
    const lineNumber = i + 1
    const byteOffset = lineByteOffsets[i]!
    locationByIdNum.set(idMode === 'byte' ? byteOffset + 1 : lineNumber, {
      lineNumber,
      byteOffset,
    })
  }
  const resolveLocation = (id: string) => {
    const idNum = extractLineNumberFromMessageId(id)
    const loc = idNum > 0 ? locationByIdNum.get(idNum) : undefined
    return {
      lineNumber: loc?.lineNumber ?? -1,
      byteOffset: loc?.byteOffset ?? -1,
    }
  }

  if (input.engine === 'claude') {
    const parsed = parseClaudeTranscript(parseLines, input.sessionId)
    const uuidByLine = new Map<number, string>()
    for (const line of indexedLines) {
      const trimmed = line.text.trim()
      if (!trimmed?.includes('"uuid"')) continue
      try {
        const rec = asRecord(JSON.parse(trimmed))
        if (typeof rec?.uuid === 'string' && rec.uuid) {
          uuidByLine.set(line.lineNumber, rec.uuid)
        }
      } catch {
        // Skip invalid JSON line.
      }
    }
    const points = buildPointsFromMessages(parsed.messages, (msg) => {
      const { lineNumber, byteOffset } = resolveLocation(msg.id)
      return {
        lineNumber,
        byteOffset,
        entryId: lineNumber > 0 ? uuidByLine.get(lineNumber) : undefined,
        textTruncated: isTruncatedLine(lineNumber),
      }
    })
    return {
      messages: parsed.messages,
      points,
      lineByteOffsets,
      rawLines,
      fileSizeBytes,
    }
  }

  if (input.engine === 'codex' || input.engine === 'agy') {
    const parsed =
      input.engine === 'codex'
        ? parseCodexTranscript(parseLines, input.sessionId)
        : parseAgyTranscript(parseLines, input.sessionId)
    const points = buildPointsFromMessages(parsed.messages, (msg) => {
      const loc = resolveLocation(msg.id)
      return { ...loc, textTruncated: isTruncatedLine(loc.lineNumber) }
    })
    return {
      messages: parsed.messages,
      points,
      lineByteOffsets,
      rawLines,
      fileSizeBytes,
    }
  }

  const parsed = parsePiTranscript(parseLines, input.sessionId)
  const lineByEntryId = new Map<string, number>()
  for (const line of indexedLines) {
    const trimmed = line.text.trim()
    if (!trimmed) continue
    try {
      const rec = asRecord(JSON.parse(trimmed))
      if (typeof rec?.id === 'string' && rec.id) {
        lineByEntryId.set(rec.id, line.lineNumber)
      }
    } catch {
      // Skip invalid JSON line.
    }
  }
  const prefix = `pi:${input.sessionId}:`
  const points = buildPointsFromMessages(parsed.messages, (msg) => {
    const suffix = msg.id.startsWith(prefix) ? msg.id.slice(prefix.length) : ''
    const entryLine = suffix ? (lineByEntryId.get(suffix) ?? -1) : -1
    if (entryLine > 0) {
      return {
        lineNumber: entryLine,
        byteOffset: lineByteOffsets[entryLine - 1] ?? -1,
        entryId: suffix,
        textTruncated: isTruncatedLine(entryLine),
      }
    }
    const loc = resolveLocation(msg.id)
    return { ...loc, textTruncated: isTruncatedLine(loc.lineNumber) }
  })
  return {
    messages: parsed.messages,
    points,
    lineByteOffsets,
    rawLines,
    fileSizeBytes,
  }
}

/** Parses a local file transcript (`claude` | `codex` | `pi` | `agy`) into ordered user rewind points. */
export function discoverFileRewindPoints(input: {
  engine: TranscriptEngine
  sessionId: string
  filePath: string
  homeDir: string
  agyDataDir?: string
  idMode?: 'byte' | 'line'
}): DiscoveredTranscriptPoints {
  const safeFile = assertUnderAllowedRoot(
    input.engine,
    input.filePath,
    input.homeDir,
    {
      ...(input.agyDataDir ? { agyDataDir: input.agyDataDir } : {}),
      verifyLocal: true,
    },
  )
  const { buffer, rawLines, lineByteOffsets } = readTranscriptFileSafe(safeFile)
  return buildDiscoveredTranscriptPointsFromLines({
    engine: input.engine,
    sessionId: input.sessionId,
    rawLines,
    lineByteOffsets,
    fileSizeBytes: buffer.byteLength,
    idMode: input.idMode,
  })
}

/** Builds ordered user rewind points from Vela RPC messages. */
export function discoverVelaRewindPoints(
  messages: readonly Message[],
): DiscoveredTranscriptPoints {
  const points = buildPointsFromMessages(messages, (msg) => ({
    lineNumber: -1,
    byteOffset: -1,
    entryId: msg.id,
  }))
  return {
    messages: [...messages],
    points,
    lineByteOffsets: [],
    rawLines: [],
    fileSizeBytes: 0,
  }
}

function sliceLineSpans(buf: Buffer): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  let pos = 0
  while (pos < buf.length) {
    let nl = buf.indexOf(0x0a, pos)
    if (nl < 0) nl = buf.length
    if (nl > pos) spans.push([pos, nl])
    pos = nl + 1
  }
  return spans
}

/**
 * Forks a Claude Code JSONL file up to `cutByteOffset` into a brand-new session UUID,
 * stripping trailing pre-prompt metadata (`file-history-snapshot`, `queue-operation`,
 * `api-request*`) and rewriting `"sessionId"` to `newSessionId`.
 */
export function forkClaudeJsonl(input: {
  sourcePath: string
  cutByteOffset: number
  homeDir: string
  newSessionId?: string
}): ForkedSessionFile {
  const safeSrc = assertUnderAllowedRoot(
    'claude',
    input.sourcePath,
    input.homeDir,
    { verifyLocal: true },
  )
  const newId = input.newSessionId ?? randomUUID()
  if (!isValidSessionId(newId)) {
    throw new Error(`Invalid new Claude session ID: ${newId}`)
  }
  const full = readFileSync(safeSrc)
  const bounded = Math.max(0, Math.min(full.byteLength, input.cutByteOffset))
  const head = full.subarray(0, bounded)
  const spans = sliceLineSpans(head)

  let cut = spans.length
  while (cut > 0) {
    const [start, end] = spans[cut - 1]!
    const text = head.subarray(start, end).toString('utf8').trim()
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      break
    }
    const rec = asRecord(parsed)
    const type = typeof rec?.type === 'string' ? rec.type : ''
    if (
      type === 'file-history-snapshot' ||
      type === 'queue-operation' ||
      type.startsWith('api-request')
    ) {
      cut--
      continue
    }
    break
  }

  const outLines: string[] = []
  for (let i = 0; i < cut; i++) {
    const [start, end] = spans[i]!
    const rawLine = head.subarray(start, end).toString('utf8')
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed)
      const rec = asRecord(parsed)
      if (rec && typeof rec.sessionId === 'string') {
        rec.sessionId = newId
        outLines.push(JSON.stringify(rec))
        continue
      }
    } catch {
      // Keep non-JSON line verbatim.
    }
    outLines.push(rawLine)
  }
  const rewritten = outLines.length > 0 ? `${outLines.join('\n')}\n` : ''
  const dest = join(dirname(safeSrc), `${newId}.jsonl`)
  const safeDest = assertUnderAllowedRoot('claude', dest, input.homeDir)
  writeFileAtomicNoFollow(safeDest, Buffer.from(rewritten, 'utf8'))
  return { sessionId: newId, sessionArg: newId, file: safeDest }
}

function isCodexActiveLine(line: string): boolean {
  if (!line.includes('"response_item"')) return false
  return CODEX_ACTIVE_TYPE_RE.test(line) || CODEX_ASSISTANT_RE.test(line)
}

export function formatLocalDateSegments(now: Date): {
  yyyy: string
  mm: string
  dd: string
  stamp: string
} {
  const pad = (n: number) => String(n).padStart(2, '0')
  const yyyy = String(now.getFullYear())
  const mm = pad(now.getMonth() + 1)
  const dd = pad(now.getDate())
  const hh = pad(now.getHours())
  const mi = pad(now.getMinutes())
  const ss = pad(now.getSeconds())
  return { yyyy, mm, dd, stamp: `${yyyy}-${mm}-${dd}T${hh}-${mi}-${ss}` }
}

/**
 * Forks a Codex rollout JSONL file up to the `task_started` boundary of the turn
 * starting at `cutByteOffset`, updating `session_meta.payload.id` to `newSessionId`.
 */
export function forkCodexJsonl(input: {
  sourcePath: string
  cutByteOffset: number
  homeDir: string
  newSessionId?: string
  now?: Date
}): ForkedSessionFile {
  const safeSrc = assertUnderAllowedRoot(
    'codex',
    input.sourcePath,
    input.homeDir,
    { verifyLocal: true },
  )
  const newId = input.newSessionId ?? randomUUID()
  if (!isValidSessionId(newId)) {
    throw new Error(`Invalid new Codex session ID: ${newId}`)
  }
  const full = readFileSync(safeSrc)
  const bounded = Math.max(0, Math.min(full.byteLength, input.cutByteOffset))
  const head = full.subarray(0, bounded)
  const spans = sliceLineSpans(head)
  if (spans.length === 0) {
    throw new Error('Codex session has no session_meta header')
  }

  let cut = spans.length
  for (let i = spans.length - 1; i > 0; i--) {
    const line = head.subarray(spans[i]![0], spans[i]![1]).toString('utf8')
    if (isCodexActiveLine(line)) break
    if (line.includes('"task_started"') && CODEX_EVENT_MSG_RE.test(line)) {
      cut = i
      break
    }
  }

  const firstRaw = head.subarray(spans[0]![0], spans[0]![1]).toString('utf8')
  const firstRec = asRecord(JSON.parse(firstRaw))
  const payload = asRecord(firstRec?.payload)
  if (firstRec?.type !== 'session_meta' || !payload) {
    throw new Error('Codex session has no valid session_meta header')
  }
  payload.id = newId
  if (Object.hasOwn(payload, 'session_id')) {
    payload.session_id = newId
  }

  const rest =
    cut > 1
      ? `${head.subarray(spans[1]![0], spans[cut - 1]![1]).toString('utf8')}\n`
      : ''
  const out = `${JSON.stringify(firstRec)}\n${rest}`

  const now = input.now ?? new Date()
  const { yyyy, mm, dd, stamp } = formatLocalDateSegments(now)
  const sessionsToken = `${sep}sessions${sep}`
  const idx = safeSrc.lastIndexOf(sessionsToken)
  const sessionsRoot =
    idx >= 0
      ? safeSrc.slice(0, idx + sessionsToken.length - 1)
      : dirname(safeSrc)
  const dest = join(
    sessionsRoot,
    yyyy,
    mm,
    dd,
    `rollout-${stamp}-${newId}.jsonl`,
  )
  const safeDest = assertUnderAllowedRoot('codex', dest, input.homeDir)
  writeFileAtomicNoFollow(safeDest, Buffer.from(out, 'utf8'))
  return { sessionId: newId, sessionArg: newId, file: safeDest }
}

/**
 * Forks a `pi` tree JSONL session file either right before (`includeTarget: false`)
 * or through (`includeTarget: true`) `targetEntryId` (or the latest entry when omitted).
 */
export function forkPiJsonl(input: {
  sourcePath: string
  targetEntryId?: string
  includeTarget: boolean
  homeDir: string
  newSessionId?: string
  now?: Date
}): ForkedSessionFile {
  const safeSrc = assertUnderAllowedRoot(
    'pi',
    input.sourcePath,
    input.homeDir,
    { verifyLocal: true },
  )
  const newId = input.newSessionId ?? randomUUID()
  if (!isValidSessionId(newId)) {
    throw new Error(`Invalid new pi session ID: ${newId}`)
  }
  const raw = readFileSync(safeSrc, 'utf8')
  const lines = raw.split(/\r?\n/)
  let headerIdx = -1
  let lastId = ''
  const parsedLines: Array<Record<string, unknown> | null> = new Array(
    lines.length,
  ).fill(null)
  const entries = new Map<
    string,
    { lineIndex: number; rec: Record<string, unknown> }
  >()

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (!trimmed) continue
    let val: unknown
    try {
      val = JSON.parse(trimmed)
    } catch {
      continue
    }
    const rec = asRecord(val)
    if (!rec) continue
    parsedLines[i] = rec
    if (rec.type === 'session' && headerIdx < 0) {
      headerIdx = i
    } else if (typeof rec.id === 'string' && rec.id) {
      entries.set(rec.id, { lineIndex: i, rec })
      lastId = rec.id
    }
  }

  if (headerIdx < 0) {
    throw new Error('pi session file has no session header')
  }

  const targetId = input.targetEntryId || lastId
  const includeTarget = input.targetEntryId ? input.includeTarget : true
  if (!targetId) {
    throw new Error('pi session has no entries to branch from')
  }
  const target = entries.get(targetId)
  if (!target) {
    throw new Error(`Entry ${targetId} was not found in pi session`)
  }

  const chain: number[] = []
  if (includeTarget) chain.push(target.lineIndex)
  const seen = new Set<string>([targetId])
  let parentId =
    typeof target.rec.parentId === 'string' ? target.rec.parentId : ''
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId)
    const hit = entries.get(parentId)
    if (!hit) break
    chain.push(hit.lineIndex)
    parentId = typeof hit.rec.parentId === 'string' ? hit.rec.parentId : ''
  }
  chain.sort((a, b) => a - b)

  const now = input.now ?? new Date()
  const iso = now.toISOString()
  const outLines: string[] = []
  for (let i = 0; i < headerIdx; i++) {
    const rec = parsedLines[i]
    if (!rec) continue
    if (!Object.hasOwn(rec, 'parentId') && rec.type !== 'session') {
      outLines.push(lines[i]!)
    }
  }
  const clonedHeader = {
    ...parsedLines[headerIdx]!,
    id: newId,
    timestamp: iso,
    parentSession: safeSrc,
  }
  outLines.push(JSON.stringify(clonedHeader))
  for (const idx of chain) {
    outLines.push(lines[idx]!)
  }

  const stamp = iso.replaceAll(':', '-').replaceAll('.', '-')
  const dest = join(dirname(safeSrc), `${stamp}_${newId}.jsonl`)
  const safeDest = assertUnderAllowedRoot('pi', dest, input.homeDir)
  writeFileAtomicNoFollow(
    safeDest,
    Buffer.from(`${outLines.join('\n')}\n`, 'utf8'),
  )
  return { sessionId: newId, sessionArg: safeDest, file: safeDest }
}

/**
 * Resolves the branch target inside a discovered transcript for `mode: 'before' | 'after'`.
 * Returns `cutBefore` (the next user point to cut before, or `null` to keep to EOF) and
 * `fresh: true` when branching before the very first user turn.
 */
export function resolveBranchCutTarget(input: {
  discovered: DiscoveredTranscriptPoints
  messageId?: string
  mode: 'after' | 'before'
}):
  | {
      ok: true
      fresh: boolean
      cutBefore: DiscoveredRewindPoint | null
      piTargetEntryId?: string
      piIncludeTarget: boolean
      velaEntryId?: string
      velaPosition: 'before' | 'at'
      prefillText?: string
      prefillPoint?: DiscoveredRewindPoint
    }
  | { ok: false; reason: 'message_not_found' } {
  const { discovered, messageId, mode } = input
  const { points, messages } = discovered

  if (mode === 'before') {
    if (!messageId) return { ok: false, reason: 'message_not_found' }
    const idx = points.findIndex((pt) => pt.id === messageId)
    if (idx < 0) return { ok: false, reason: 'message_not_found' }
    const target = points[idx]!
    return {
      ok: true,
      fresh: idx === 0,
      cutBefore: idx === 0 ? null : target,
      piTargetEntryId: target.entryId,
      piIncludeTarget: false,
      velaEntryId: target.entryId ?? target.id,
      velaPosition: 'before',
      prefillText: target.text,
      prefillPoint: target,
    }
  }

  // mode === 'after'
  if (!messageId) {
    return {
      ok: true,
      fresh: false,
      cutBefore: null,
      piIncludeTarget: true,
      velaPosition: 'at',
    }
  }

  const userIdx = points.findIndex((pt) => pt.id === messageId)
  if (userIdx >= 0) {
    const nextUser = userIdx + 1 < points.length ? points[userIdx + 1]! : null
    return {
      ok: true,
      fresh: false,
      cutBefore: nextUser,
      piTargetEntryId: nextUser?.entryId,
      piIncludeTarget: nextUser === null,
      velaEntryId: points[userIdx]!.entryId ?? points[userIdx]!.id,
      velaPosition: 'at',
    }
  }

  // Assistant (or other non-user) message ID: keep through the turn containing `messageId`.
  const msgIdx = messages.findIndex((m) => m.id === messageId)
  if (msgIdx < 0) return { ok: false, reason: 'message_not_found' }
  const nextUser = points.find((pt) => pt.messageIndex > msgIdx) ?? null
  return {
    ok: true,
    fresh: false,
    cutBefore: nextUser,
    piTargetEntryId: nextUser?.entryId,
    piIncludeTarget: nextUser === null,
    velaEntryId: messages[msgIdx]!.id,
    velaPosition: 'at',
  }
}

/** Returns file size in bytes for `safePath`. */
export function statTranscriptSize(safePath: string): number {
  return statSync(safePath).size
}
