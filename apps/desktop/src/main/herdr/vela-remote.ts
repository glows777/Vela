/**
 * Remote Vela CLI transcript & session candidate adapter over `herdr-core` `machine.exec`.
 * Uses the `vela sessions read|list --json` wire contract without importing Electron.
 */

import type { Message, MessageToolCall } from '../../shared/bridge.ts'
import { normalizeUserTurnDisplay } from '../../shared/display-projection/plain-preview.ts'
import type {
  HerdrContextUsage,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { withCanonicalTurns } from '../../shared/herdr-projectors/turn-merge.ts'
import {
  asRecord,
  isMissingTranscriptError,
  isValidVelaSessionId,
  normalizeSessionTitle,
} from './parsers/normalize.ts'
import type {
  SessionBinding,
  SessionCandidate,
  TranscriptExecResult,
  TranscriptIO,
} from './parsers/types.ts'
import {
  type BridgedMessage,
  compareMessagesChronological,
  foldToolResults,
  toDesktopMessage,
} from './vela-message-helpers.ts'
import {
  applyVelaRpcEarlierPage,
  foldPendingRemoteToolRows,
  hasUnmatchedToolResult,
  mergeVelaRpcRefresh,
  type RemoteVelaSessionResult,
  type RemoteVelaToolRow,
} from './vela-rpc-merge.ts'

export { foldPendingRemoteToolRows }

const REMOTE_VELA_TIMEOUT_SEC = 10
const DEFAULT_READ_LIMIT = 80
const MAX_READ_LIMIT = 500
const MAX_CANDIDATE_LIMIT = 50
const MAX_CANDIDATE_TITLE_CHARS = 120
const MAX_VELA_NOTICES = 50

const NUMERIC_CURSOR_RE = /^\d+$/
const COMMAND_NOT_FOUND_RE = /(?:command not found|executable file not found)/i
const SPAWN_BINARY_MISSING_RE =
  /(?:executable file not found|command not found|spawn\s+\S*vela\S*\s+enoent|no such file or directory)/i
const MISSING_SESSION_RE =
  /\bSession\s+\S+\s+(?:not found|has no saved history)\b/i
const VELA_SESSIONS_VALIDATION_RE =
  /(?:invalid session id|unknown sessions\b|usage:\s*vela\s+sessions\b|--(?:cwd|limit|before|recent)\b[^\n]*(?:requires|must be|cannot be|invalid)|invalid\s+--(?:cwd|limit|before|recent)\b)/i
const LEGACY_VELA_CLI_RE =
  /(?:\bunknown option\b|\bunrecognized option\b|\bno prompt\b|usage:\s*vela(?:\s+\[(?:options|prompt)|\s*$))/im

/** Derives optional Herdr context usage metrics from Vela `inspect.usage` or remote `session.usage`. */
export function parseVelaContextUsage(
  raw: unknown,
): HerdrContextUsage | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const tokens = rec.tokens
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) {
    return undefined
  }
  const maxTokens =
    typeof rec.contextWindow === 'number' &&
    Number.isFinite(rec.contextWindow) &&
    rec.contextWindow > 0
      ? Math.round(rec.contextWindow)
      : null
  const percent =
    maxTokens !== null &&
    typeof rec.percent === 'number' &&
    Number.isFinite(rec.percent)
      ? Math.max(0, Math.min(100, Math.round(rec.percent)))
      : null
  return {
    usedTokens: Math.round(tokens),
    maxTokens,
    percent,
  }
}

/** Merges ordered Vela `role: 'system'` notices chronologically into an ordered message list. */
function mergeVelaNotices(
  messages: readonly Message[],
  notices: readonly Message[],
  options?: { minCreatedAt?: string },
): Message[] {
  if (notices.length === 0) return [...messages]
  const minCreatedAt = options?.minCreatedAt
  const existingIds = new Set(messages.map((msg) => msg.id))
  const uniqueNotices = notices.filter(
    (notice) =>
      !existingIds.has(notice.id) &&
      (!minCreatedAt || notice.createdAt.localeCompare(minCreatedAt) >= 0),
  )
  if (uniqueNotices.length === 0) return [...messages]
  const merged: Message[] = []
  let mi = 0
  let ni = 0
  while (mi < messages.length || ni < uniqueNotices.length) {
    const msg = messages[mi]
    const notice = uniqueNotices[ni]
    if (msg && (!notice || compareMessagesChronological(msg, notice) <= 0)) {
      merged.push(msg)
      mi += 1
    } else if (notice) {
      merged.push(notice)
      ni += 1
    }
  }
  return merged
}

function parseRemoteNotices(raw: unknown, sessionId: string): Message[] {
  if (!Array.isArray(raw) || raw.length === 0) return []
  const bySeq = new Map<number, Message>()
  for (const item of raw) {
    const rec = asRecord(item)
    if (!rec) continue
    const seq = rec.seq
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
      continue
    }
    const message = rec.message
    if (typeof message !== 'string' || !message.trim()) continue
    const createdAt = typeof rec.createdAt === 'string' ? rec.createdAt : ''
    bySeq.set(seq, {
      id: `notify:${seq}`,
      sessionId,
      role: 'system',
      text: message,
      createdAt,
    })
  }
  const ordered = [...bySeq.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, msg]) => msg)
  return ordered.length > MAX_VELA_NOTICES
    ? ordered.slice(ordered.length - MAX_VELA_NOTICES)
    : ordered
}

/** Explicit error thrown only when remote `vela sessions read` reports the session row does not exist yet. */
export class RemoteVelaSessionMissingError extends Error {
  readonly code = 'VELA_SESSION_MISSING' as const
  constructor(sessionId: string, on: string) {
    super(`Remote Vela session ${sessionId} not found on ${on}`)
    this.name = 'RemoteVelaSessionMissingError'
  }
}

export function isRemoteVelaSessionMissingError(
  error: unknown,
): error is RemoteVelaSessionMissingError {
  return (
    error instanceof RemoteVelaSessionMissingError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === 'VELA_SESSION_MISSING')
  )
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

export function summarizeVelaCandidateTitle(
  raw: string | undefined,
): string | undefined {
  if (!raw) return undefined
  const single = normalizeUserTurnDisplay(raw)
    .displayText.replace(/\s+/g, ' ')
    .trim()
  if (!single) return undefined
  return single.length <= MAX_CANDIDATE_TITLE_CHARS
    ? single
    : `${single.slice(0, MAX_CANDIDATE_TITLE_CHARS - 1)}…`
}

export function validateVelaReadParams(input: {
  sessionId: string
  before?: string
  limit?: number
}): { limit: number } {
  if (!isValidVelaSessionId(input.sessionId)) {
    throw new TypeError(`Invalid Vela sessionId: ${input.sessionId}`)
  }
  if (input.before !== undefined && !NUMERIC_CURSOR_RE.test(input.before)) {
    throw new TypeError(`Invalid Vela session cursor: ${input.before}`)
  }
  const limit = Math.max(
    1,
    Math.min(MAX_READ_LIMIT, Math.trunc(input.limit ?? DEFAULT_READ_LIMIT)),
  )
  return { limit }
}

export function foldBridgedVelaRows(rows: readonly BridgedMessage[]): {
  messages: Message[]
  unmatchedToolRows: RemoteVelaToolRow[]
} {
  const messages: Message[] = []
  const toolCallsById = new Map<string, MessageToolCall>()
  const unmatchedToolRows: RemoteVelaToolRow[] = []
  for (const row of rows) {
    if (row.role === 'tool') {
      if (hasUnmatchedToolResult(row.content, toolCallsById)) {
        unmatchedToolRows.push(row)
      }
      foldToolResults(row.content, toolCallsById, row)
      continue
    }
    const mapped = toDesktopMessage(row)
    if (!mapped) continue
    if (mapped.tools?.length) {
      for (const tool of mapped.tools) {
        toolCallsById.set(tool.id, tool)
      }
    }
    messages.push(mapped)
  }
  return { messages, unmatchedToolRows }
}

export function assembleVelaSessionResult(input: {
  messages: Message[]
  notices: readonly Message[]
  prevCursor?: string
  model?: string
  effort?: string
  contextUsage?: HerdrContextUsage
  title?: string
  unmatchedToolRows: RemoteVelaToolRow[]
}): RemoteVelaSessionResult {
  const mergedMessages = mergeVelaNotices(input.messages, input.notices, {
    minCreatedAt: input.prevCursor
      ? input.messages[0]?.createdAt || undefined
      : undefined,
  })
  return {
    messages: mergedMessages,
    ...(input.prevCursor ? { prevCursor: input.prevCursor } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
    ...(input.contextUsage ? { contextUsage: input.contextUsage } : {}),
    ...(input.title ? { title: input.title } : {}),
    ...(input.unmatchedToolRows.length > 0
      ? { unmatchedToolRows: input.unmatchedToolRows }
      : {}),
  }
}

function unavailableRemoteVelaError(on: string): Error {
  return new Error(
    `Remote Vela CLI is unavailable on ${on}. Install @glows777/vela v0.13.3+ and ensure "vela" is in PATH.`,
  )
}

function legacyRemoteVelaError(on: string, subcmd: 'read' | 'list'): Error {
  return new Error(
    `Remote Vela CLI on ${on} does not support "vela sessions ${subcmd}". Upgrade @glows777/vela to v0.13.3+ on that machine.`,
  )
}

async function execRemoteVela(
  io: Pick<TranscriptIO, 'exec'>,
  on: string,
  argv: string[],
  subcmd: 'read' | 'list',
): Promise<TranscriptExecResult> {
  try {
    return await io.exec({ on, argv, timeout: REMOTE_VELA_TIMEOUT_SEC })
  } catch (error) {
    const rec =
      typeof error === 'object' && error !== null
        ? (error as { code?: unknown; kind?: unknown })
        : null
    const detail = error instanceof Error ? error.message : String(error)
    if (
      SPAWN_BINARY_MISSING_RE.test(detail) ||
      (rec?.code === 'ENOENT' && !rec?.kind)
    ) {
      throw unavailableRemoteVelaError(on)
    }
    throw new Error(
      `Failed to run remote "vela sessions ${subcmd}" on ${on}: ${detail}`,
    )
  }
}

function isMissingBinaryExit(
  res: TranscriptExecResult,
  combined: string,
): boolean {
  if (res.code === 127) return true
  return COMMAND_NOT_FOUND_RE.test(combined)
}

function isLegacyCliOutput(combined: string): boolean {
  if (VELA_SESSIONS_VALIDATION_RE.test(combined)) return false
  return LEGACY_VELA_CLI_RE.test(combined)
}

function parseRemoteJson(
  res: TranscriptExecResult,
  on: string,
  subcmd: 'read' | 'list',
  sessionId?: string,
): Record<string, unknown> {
  if (res.timedOut) {
    throw new Error(
      `Timed out running remote "vela sessions ${subcmd}" on ${on}`,
    )
  }
  const combined = `${res.stderr}\n${res.stdout}`.trim()
  if (res.code !== 0) {
    if (isMissingBinaryExit(res, combined)) {
      throw unavailableRemoteVelaError(on)
    }
    if (subcmd === 'read' && sessionId && MISSING_SESSION_RE.test(res.stderr)) {
      throw new RemoteVelaSessionMissingError(sessionId, on)
    }
    if (isLegacyCliOutput(combined)) {
      throw legacyRemoteVelaError(on, subcmd)
    }
    const detail = res.stderr.trim() || res.stdout.trim()
    throw new Error(
      `Remote "vela sessions ${subcmd}" failed on ${on} (exit ${res.code ?? 'null'}): ${detail || 'unknown error'}`,
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(res.stdout.trim())
  } catch {
    if (res.truncated) {
      throw new Error(
        `Remote "vela sessions ${subcmd}" output on ${on} was truncated.`,
      )
    }
    if (isLegacyCliOutput(res.stdout)) {
      throw legacyRemoteVelaError(on, subcmd)
    }
    throw new Error(
      `Invalid JSON from remote "vela sessions ${subcmd}" on ${on}.`,
    )
  }

  const root = asRecord(parsed)
  if (!root) {
    throw new Error(
      `Unexpected response from remote "vela sessions ${subcmd}" on ${on}.`,
    )
  }
  return root
}

function parseRole(value: unknown): BridgedMessage['role'] {
  if (
    value === 'user' ||
    value === 'assistant' ||
    value === 'tool' ||
    value === 'system'
  ) {
    return value
  }
  return null
}

function toBridgedMessage(
  raw: unknown,
  fallbackSessionId: string,
): BridgedMessage | null {
  const rec = asRecord(raw)
  if (!rec || typeof rec.id !== 'string' || !rec.id) return null
  const deliveryRec = asRecord(rec.delivery)
  const clientMessageIds = Array.isArray(rec.clientMessageIds)
    ? rec.clientMessageIds.filter((id): id is string => typeof id === 'string')
    : undefined
  return {
    id: rec.id,
    sessionId:
      typeof rec.sessionId === 'string' && rec.sessionId
        ? rec.sessionId
        : fallbackSessionId,
    runId: typeof rec.runId === 'string' ? rec.runId : null,
    kind: typeof rec.kind === 'string' ? rec.kind : 'message',
    role: parseRole(rec.role),
    text: typeof rec.text === 'string' ? rec.text : '',
    content: rec.content,
    ...(typeof rec.senderName === 'string'
      ? { senderName: rec.senderName }
      : {}),
    ...(typeof rec.senderId === 'string' ? { senderId: rec.senderId } : {}),
    ...(typeof rec.display === 'boolean' ? { display: rec.display } : {}),
    ...(clientMessageIds?.length ? { clientMessageIds } : {}),
    ...(deliveryRec
      ? {
          delivery:
            typeof deliveryRec.messageId === 'string'
              ? { messageId: deliveryRec.messageId }
              : {},
        }
      : {}),
    ...(rec.details !== undefined ? { details: rec.details } : {}),
    createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : '',
  }
}

/** Reads a remote Vela CLI session page via `vela sessions read --json` and folds tool results. */
export async function fetchRemoteVelaSession(
  io: Pick<TranscriptIO, 'exec'>,
  on: string,
  input: {
    sessionId: string
    before?: string
    recent?: boolean
    limit?: number
  },
): Promise<RemoteVelaSessionResult> {
  const { limit } = validateVelaReadParams(input)
  const argv = [
    'vela',
    'sessions',
    'read',
    input.sessionId,
    ...(input.before !== undefined ? ['--before', input.before] : ['--recent']),
    '--limit',
    String(limit),
    '--json',
  ]
  const res = await execRemoteVela(io, on, argv, 'read')
  const root = parseRemoteJson(res, on, 'read', input.sessionId)
  if (!Array.isArray(root.messages)) {
    throw new Error(
      `Unexpected response from remote "vela sessions read" on ${on}.`,
    )
  }

  const rows: BridgedMessage[] = []
  for (const raw of root.messages) {
    const row = toBridgedMessage(raw, input.sessionId)
    if (row) rows.push(row)
  }
  const { messages, unmatchedToolRows } = foldBridgedVelaRows(rows)

  const sessionRec = asRecord(root.session)
  const model = nonEmptyString(sessionRec?.model)
  const effort = nonEmptyString(sessionRec?.thinkingLevel)
  const contextUsage = parseVelaContextUsage(sessionRec?.usage)
  const rawTitle =
    nonEmptyString(sessionRec?.title) ?? nonEmptyString(sessionRec?.name)
  const title = rawTitle ? normalizeSessionTitle(rawTitle) : undefined
  const rawPrevCursor = nonEmptyString(root.prevCursor)
  const prevCursor =
    rawPrevCursor && NUMERIC_CURSOR_RE.test(rawPrevCursor)
      ? rawPrevCursor
      : undefined
  const notices =
    input.before === undefined
      ? parseRemoteNotices(root.notices, input.sessionId)
      : []

  return assembleVelaSessionResult({
    messages,
    notices,
    prevCursor,
    model,
    effort,
    contextUsage,
    title,
    unmatchedToolRows,
  })
}

/** Lists recent remote standalone Vela CLI sessions via `vela sessions list --json`. */
export async function listRemoteVelaCandidates(
  io: Pick<TranscriptIO, 'exec'>,
  on: string,
  cwd: string,
  limit: number,
): Promise<SessionCandidate[]> {
  if (limit <= 0) return []
  const clamped = Math.max(1, Math.min(MAX_CANDIDATE_LIMIT, Math.trunc(limit)))
  const trimmedCwd = cwd.trim()
  const argv = [
    'vela',
    'sessions',
    'list',
    ...(trimmedCwd ? ['--cwd', trimmedCwd] : []),
    '--limit',
    String(clamped),
    '--json',
  ]
  const res = await execRemoteVela(io, on, argv, 'list')
  const root = parseRemoteJson(res, on, 'list')
  if (!Array.isArray(root.sessions)) {
    throw new Error(
      `Unexpected response from remote "vela sessions list" on ${on}.`,
    )
  }

  const out: SessionCandidate[] = []
  for (const raw of root.sessions) {
    const item = asRecord(raw)
    if (
      !item ||
      typeof item.id !== 'string' ||
      !isValidVelaSessionId(item.id)
    ) {
      continue
    }
    const title = summarizeVelaCandidateTitle(
      nonEmptyString(item.name) ?? nonEmptyString(item.firstMessage),
    )
    const parsedMs =
      typeof item.updatedAt === 'string'
        ? Date.parse(item.updatedAt)
        : Number.NaN
    out.push({
      engine: 'vela',
      sessionId: item.id,
      path: item.id,
      ...(title ? { title } : {}),
      ...(Number.isFinite(parsedMs) ? { updatedAtMs: parsedMs } : {}),
    })
  }
  return out
}

/** Fetches and normalizes a remote Vela session's display title via `vela sessions read --limit 1`. */
export async function fetchRemoteVelaTitle(
  io: Pick<TranscriptIO, 'exec'>,
  on: string,
  sessionId: string,
): Promise<string | undefined> {
  const res = await fetchRemoteVelaSession(io, on, {
    sessionId,
    recent: true,
    limit: 1,
  })
  return res.title
}

export type VelaMessagesFetcher = (input: {
  sessionId: string
  before?: string
  recent?: boolean
  limit?: number
}) => Promise<RemoteVelaSessionResult>

async function fetchVelaRpcPage(input: {
  terminal: HerdrTerminal
  sessionId: string
  io: TranscriptIO
  fetchLocal?: VelaMessagesFetcher
  before?: string
  recent?: boolean
  limit: number
}): Promise<RemoteVelaSessionResult> {
  const { terminal, sessionId, io, fetchLocal, before, recent, limit } = input
  if (io.isLocal(terminal.machine)) {
    if (!fetchLocal) throw new Error('Vela daemon is unavailable')
    return fetchLocal({
      sessionId,
      ...(before !== undefined ? { before } : { recent: recent ?? true }),
      limit,
    })
  }
  if (terminal.machine === null) {
    throw new Error('Vela daemon is unavailable')
  }
  return fetchRemoteVelaSession(io, terminal.machine, {
    sessionId,
    ...(before !== undefined ? { before } : { recent: recent ?? true }),
    limit,
  })
}

type CachedVelaRpcSnapshot = {
  state: HerdrTranscriptState<Message>
  prevCursor?: string
  pendingRemoteToolRows?: readonly RemoteVelaToolRow[]
}

export async function loadVelaRpcState(input: {
  address: string
  terminal: HerdrTerminal
  binding: Extract<SessionBinding, { kind: 'vela-rpc' }>
  io: TranscriptIO
  fetchVelaMessages?: VelaMessagesFetcher
  cachedState?: HerdrTranscriptState<Message>
  getCached?: () => CachedVelaRpcSnapshot | undefined
}): Promise<{
  state: HerdrTranscriptState<Message>
  prevCursor?: string
  pendingRemoteToolRows?: RemoteVelaToolRow[]
}> {
  const { address, terminal, binding, io, fetchVelaMessages } = input
  try {
    const page = await fetchVelaRpcPage({
      terminal,
      sessionId: binding.sessionId,
      io,
      fetchLocal: fetchVelaMessages,
      recent: true,
      limit: DEFAULT_READ_LIMIT,
    })
    const latest = input.getCached?.()
    const sameSession =
      latest !== undefined &&
      latest.state.binding.kind === 'vela-rpc' &&
      latest.state.binding.sessionId === binding.sessionId
    const merged = sameSession
      ? mergeVelaRpcRefresh({
          cachedMessages: latest.state.messages,
          cachedPrevCursor: latest.prevCursor,
          cachedPendingRemoteToolRows: latest.pendingRemoteToolRows,
          page,
        })
      : {
          messages: page.messages,
          prevCursor: page.prevCursor,
          pendingRemoteToolRows: page.unmatchedToolRows,
        }
    const workspaceCwd = terminal.cwd?.trim() || undefined
    return {
      state: withCanonicalTurns(
        {
          terminal: address,
          binding,
          messages: merged.messages,
          ...(page.model ? { model: page.model } : {}),
          ...(page.effort ? { effort: page.effort } : {}),
          ...(page.contextUsage ? { contextUsage: page.contextUsage } : {}),
          ...(page.title ? { sessionTitle: page.title } : {}),
          hasEarlier: Boolean(merged.prevCursor),
          totalLines: merged.messages.length,
        },
        workspaceCwd ? { workspaceCwd } : undefined,
      ),
      prevCursor: merged.prevCursor,
      pendingRemoteToolRows: merged.pendingRemoteToolRows,
    }
  } catch (error) {
    const latest = input.getCached?.()
    const cachedState = latest?.state ?? input.cachedState
    const isMissing = io.isLocal(terminal.machine)
      ? isMissingTranscriptError(error)
      : isRemoteVelaSessionMissingError(error)
    if (isMissing && !cachedState?.messages.length) {
      return {
        state: withCanonicalTurns({
          terminal: address,
          binding,
          messages: [],
          hasEarlier: false,
          totalLines: 0,
        }),
      }
    }
    return {
      state: withCanonicalTurns({
        terminal: address,
        binding,
        messages: cachedState?.messages ?? [],
        ...(cachedState?.model ? { model: cachedState.model } : {}),
        ...(cachedState?.effort ? { effort: cachedState.effort } : {}),
        ...(cachedState?.permissionMode
          ? { permissionMode: cachedState.permissionMode }
          : {}),
        ...(cachedState?.contextUsage
          ? { contextUsage: cachedState.contextUsage }
          : {}),
        ...(cachedState?.sessionTitle
          ? { sessionTitle: cachedState.sessionTitle }
          : {}),
        hasEarlier: cachedState?.hasEarlier ?? false,
        totalLines: cachedState?.totalLines ?? 0,
        error: error instanceof Error ? error.message : String(error),
      }),
      prevCursor: latest?.prevCursor,
      pendingRemoteToolRows: latest?.pendingRemoteToolRows
        ? [...latest.pendingRemoteToolRows]
        : undefined,
    }
  }
}

export async function fetchVelaRpcEarlierPage(input: {
  terminal: HerdrTerminal
  binding: Extract<SessionBinding, { kind: 'vela-rpc' }>
  prevCursor: string
  io: TranscriptIO
  fetchVelaMessages?: VelaMessagesFetcher
}): Promise<RemoteVelaSessionResult> {
  return fetchVelaRpcPage({
    terminal: input.terminal,
    sessionId: input.binding.sessionId,
    io: input.io,
    fetchLocal: input.fetchVelaMessages,
    before: input.prevCursor,
    limit: DEFAULT_READ_LIMIT,
  })
}

export async function loadVelaRpcEarlierState(input: {
  address: string
  terminal: HerdrTerminal
  binding: Extract<SessionBinding, { kind: 'vela-rpc' }>
  prevCursor: string
  cached: HerdrTranscriptState<Message>
  pendingRemoteToolRows?: readonly RemoteVelaToolRow[]
  io: TranscriptIO
  fetchVelaMessages?: VelaMessagesFetcher
}): Promise<{
  state: HerdrTranscriptState<Message>
  prevCursor?: string
  pendingRemoteToolRows?: RemoteVelaToolRow[]
}> {
  const page = await fetchVelaRpcEarlierPage(input)
  const applied = applyVelaRpcEarlierPage({
    address: input.address,
    binding: input.binding,
    cached: input.cached,
    pendingRemoteToolRows: input.pendingRemoteToolRows,
    page,
  })
  const workspaceCwd = input.terminal.cwd?.trim() || undefined
  return {
    ...applied,
    state: withCanonicalTurns(
      applied.state,
      workspaceCwd ? { workspaceCwd } : undefined,
    ),
  }
}
