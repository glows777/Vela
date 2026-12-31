/**
 * Remote Vela CLI transcript & session candidate adapter over `herdr-core` `machine.exec`.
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
  buildVelaMessageDelivery,
  compareMessagesChronological,
  foldToolResults,
  toDesktopMessage,
} from './vela-message-helpers.ts'
import {
  foldPendingRemoteToolRows,
  hasUnmatchedToolResult,
  mergeVelaRpcRefresh,
  type RemoteVelaSessionResult,
  type RemoteVelaToolRow,
} from './vela-rpc-merge.ts'

export { foldPendingRemoteToolRows }

const [TIMEOUT_SEC, DEF_LIM, MAX_LIM, MAX_CAND, MAX_TTL, MAX_NOT] = [
  10, 80, 500, 50, 120, 50,
]
const NUM_CUR_RE = /^\d+$/
const CMD_NF_RE = /(?:command not found|executable file not found)/i
const SPAWN_NF_RE =
  /(?:executable file not found|command not found|spawn\s+\S*vela\S*\s+enoent|no such file or directory)/i
const MISS_RE = /\bSession\s+\S+\s+(?:not found|has no saved history)\b/i
const VAL_RE =
  /(?:invalid session id|unknown sessions\b|usage:\s*vela\s+sessions\b|--(?:cwd|limit|before|recent)\b[^\n]*(?:requires|must be|cannot be|invalid)|invalid\s+--(?:cwd|limit|before|recent)\b)/i
const LEGACY_RE =
  /(?:\bunknown option\b|\bunrecognized option\b|\bno prompt\b|usage:\s*vela(?:\s+\[(?:options|prompt)|\s*$))/im

const nonEmpty = (v: unknown) =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined

export function parseVelaContextUsage(
  raw: unknown,
): HerdrContextUsage | undefined {
  const r = asRecord(raw)
  const tok = r?.tokens
  if (typeof tok !== 'number' || !Number.isFinite(tok) || tok <= 0)
    return undefined
  const cw = r?.contextWindow
  const maxTokens =
    typeof cw === 'number' && Number.isFinite(cw) && cw > 0
      ? Math.round(cw)
      : null
  const pct = r?.percent
  const percent =
    maxTokens !== null && typeof pct === 'number' && Number.isFinite(pct)
      ? Math.max(0, Math.min(100, Math.round(pct)))
      : null
  return { usedTokens: Math.round(tok), maxTokens, percent }
}

function mergeNotices(
  msgs: readonly Message[],
  notices: readonly Message[],
  minAt?: string,
): Message[] {
  if (!notices.length) return [...msgs]
  const seen = new Set(msgs.map((m) => m.id))
  const uniq = notices.filter(
    (n) => !seen.has(n.id) && (!minAt || n.createdAt.localeCompare(minAt) >= 0),
  )
  if (!uniq.length) return [...msgs]
  const out: Message[] = []
  for (let i = 0, j = 0; i < msgs.length || j < uniq.length; ) {
    const [m, n] = [msgs[i], uniq[j]]
    if (m && (!n || compareMessagesChronological(m, n) <= 0)) {
      out.push(m)
      i++
    } else if (n) {
      out.push(n)
      j++
    }
  }
  return out
}

function parseNotices(raw: unknown, sessionId: string): Message[] {
  if (!Array.isArray(raw) || !raw.length) return []
  const bySeq = new Map<number, Message>()
  for (const item of raw) {
    const r = asRecord(item)
    if (!r) continue
    const seq = r.seq
    const text = r.message
    if (
      typeof seq !== 'number' ||
      !Number.isSafeInteger(seq) ||
      seq < 0 ||
      typeof text !== 'string' ||
      !text.trim()
    )
      continue
    bySeq.set(seq, {
      id: `notify:${seq}`,
      sessionId,
      role: 'system',
      text,
      createdAt: typeof r.createdAt === 'string' ? r.createdAt : '',
    })
  }
  return [...bySeq.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, m]) => m)
    .slice(-MAX_NOT)
}

export class RemoteVelaSessionMissingError extends Error {
  readonly code = 'VELA_SESSION_MISSING' as const
  constructor(sessionId: string, on: string) {
    super(`Remote Vela session ${sessionId} not found on ${on}`)
    this.name = 'RemoteVelaSessionMissingError'
  }
}

export const isRemoteVelaSessionMissingError = (
  err: unknown,
): err is RemoteVelaSessionMissingError =>
  err instanceof RemoteVelaSessionMissingError ||
  (typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'VELA_SESSION_MISSING')

export function summarizeVelaCandidateTitle(
  raw: string | undefined,
): string | undefined {
  if (!raw) return undefined
  const s = normalizeUserTurnDisplay(raw)
    .displayText.replace(/\s+/g, ' ')
    .trim()
  return !s
    ? undefined
    : s.length <= MAX_TTL
      ? s
      : `${s.slice(0, MAX_TTL - 1)}…`
}

export function validateVelaReadParams(input: {
  sessionId: string
  before?: string
  limit?: number
}): { limit: number } {
  if (!isValidVelaSessionId(input.sessionId))
    throw new TypeError(`Invalid Vela sessionId: ${input.sessionId}`)
  if (input.before !== undefined && !NUM_CUR_RE.test(input.before))
    throw new TypeError(`Invalid Vela session cursor: ${input.before}`)
  return {
    limit: Math.max(1, Math.min(MAX_LIM, Math.trunc(input.limit ?? DEF_LIM))),
  }
}

export function foldBridgedVelaRows(rows: readonly BridgedMessage[]): {
  messages: Message[]
  unmatchedToolRows: RemoteVelaToolRow[]
} {
  const messages: Message[] = []
  const tools = new Map<string, MessageToolCall>()
  const unmatchedToolRows: RemoteVelaToolRow[] = []
  for (const row of rows) {
    if (row.role === 'tool') {
      if (hasUnmatchedToolResult(row.content, tools))
        unmatchedToolRows.push(row)
      foldToolResults(row.content, tools, row)
      continue
    }
    const mapped = toDesktopMessage(row)
    if (!mapped) continue
    for (const t of mapped.tools ?? []) tools.set(t.id, t)
    messages.push(mapped)
  }
  return { messages, unmatchedToolRows }
}

export const assembleVelaSessionResult = (input: {
  messages: Message[]
  notices: readonly Message[]
  prevCursor?: string
  model?: string
  effort?: string
  contextUsage?: HerdrContextUsage
  title?: string
  unmatchedToolRows: RemoteVelaToolRow[]
}): RemoteVelaSessionResult => ({
  messages: mergeNotices(
    input.messages,
    input.notices,
    input.prevCursor ? input.messages[0]?.createdAt || undefined : undefined,
  ),
  ...(input.prevCursor ? { prevCursor: input.prevCursor } : {}),
  ...(input.model ? { model: input.model } : {}),
  ...(input.effort ? { effort: input.effort } : {}),
  ...(input.contextUsage ? { contextUsage: input.contextUsage } : {}),
  ...(input.title ? { title: input.title } : {}),
  ...(input.unmatchedToolRows.length
    ? { unmatchedToolRows: input.unmatchedToolRows }
    : {}),
})

const unavailErr = (on: string) =>
  new Error(
    `Remote Vela CLI is unavailable on ${on}. Install @glows777/vela v0.13.3+ and ensure "vela" is in PATH.`,
  )
const legacyErr = (on: string, sub: 'read' | 'list') =>
  new Error(
    `Remote Vela CLI on ${on} does not support "vela sessions ${sub}". Upgrade @glows777/vela to v0.13.3+ on that machine.`,
  )
const isLegacy = (t: string) => !VAL_RE.test(t) && LEGACY_RE.test(t)

async function execVelaJson(
  io: Pick<TranscriptIO, 'exec'>,
  on: string,
  argv: string[],
  sub: 'read' | 'list',
  sid?: string,
): Promise<Record<string, unknown>> {
  let res: TranscriptExecResult
  try {
    res = await io.exec({ on, argv, timeout: TIMEOUT_SEC })
  } catch (err) {
    const rec = asRecord(err)
    const d = err instanceof Error ? err.message : String(err)
    if (SPAWN_NF_RE.test(d) || (rec?.code === 'ENOENT' && !rec?.kind))
      throw unavailErr(on)
    throw new Error(
      `Failed to run remote "vela sessions ${sub}" on ${on}: ${d}`,
    )
  }
  if (res.timedOut)
    throw new Error(`Timed out running remote "vela sessions ${sub}" on ${on}`)
  const comb = `${res.stderr}\n${res.stdout}`.trim()
  if (res.code !== 0) {
    if (res.code === 127 || CMD_NF_RE.test(comb)) throw unavailErr(on)
    if (sub === 'read' && sid && MISS_RE.test(res.stderr))
      throw new RemoteVelaSessionMissingError(sid, on)
    if (isLegacy(comb)) throw legacyErr(on, sub)
    throw new Error(
      `Remote "vela sessions ${sub}" failed on ${on} (exit ${res.code ?? 'null'}): ${res.stderr.trim() || res.stdout.trim() || 'unknown error'}`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(res.stdout.trim())
  } catch {
    if (res.truncated)
      throw new Error(
        `Remote "vela sessions ${sub}" output on ${on} was truncated.`,
      )
    if (isLegacy(res.stdout)) throw legacyErr(on, sub)
    throw new Error(`Invalid JSON from remote "vela sessions ${sub}" on ${on}.`)
  }
  const root = asRecord(parsed)
  if (!root)
    throw new Error(
      `Unexpected response from remote "vela sessions ${sub}" on ${on}.`,
    )
  return root
}

function toBridged(raw: unknown, fbSid: string): BridgedMessage | null {
  const r = asRecord(raw)
  if (!r || typeof r.id !== 'string' || !r.id) return null
  const role =
    r.role === 'user' ||
    r.role === 'assistant' ||
    r.role === 'tool' ||
    r.role === 'system'
      ? r.role
      : null
  const cids = Array.isArray(r.clientMessageIds)
    ? r.clientMessageIds.filter((x): x is string => typeof x === 'string')
    : undefined
  return {
    id: r.id,
    sessionId:
      typeof r.sessionId === 'string' && r.sessionId ? r.sessionId : fbSid,
    runId: typeof r.runId === 'string' ? r.runId : null,
    kind: typeof r.kind === 'string' ? r.kind : 'message',
    role,
    text: typeof r.text === 'string' ? r.text : '',
    content: r.content,
    ...(typeof r.senderName === 'string' ? { senderName: r.senderName } : {}),
    ...(typeof r.senderId === 'string' ? { senderId: r.senderId } : {}),
    ...(typeof r.display === 'boolean' ? { display: r.display } : {}),
    ...(cids?.length ? { clientMessageIds: cids } : {}),
    ...buildVelaMessageDelivery(asRecord(r.delivery)),
    ...(r.details !== undefined ? { details: r.details } : {}),
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : '',
  }
}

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
  const root = await execVelaJson(
    io,
    on,
    [
      'vela',
      'sessions',
      'read',
      input.sessionId,
      ...(input.before !== undefined
        ? ['--before', input.before]
        : ['--recent']),
      '--limit',
      String(limit),
      '--json',
    ],
    'read',
    input.sessionId,
  )
  if (!Array.isArray(root.messages))
    throw new Error(
      `Unexpected response from remote "vela sessions read" on ${on}.`,
    )
  const { messages, unmatchedToolRows } = foldBridgedVelaRows(
    root.messages
      .map((x) => toBridged(x, input.sessionId))
      .filter((x): x is BridgedMessage => x !== null),
  )
  const s = asRecord(root.session)
  const rawTitle = nonEmpty(s?.title) ?? nonEmpty(s?.name)
  const rawPrev = nonEmpty(root.prevCursor)
  return assembleVelaSessionResult({
    messages,
    notices:
      input.before === undefined
        ? parseNotices(root.notices, input.sessionId)
        : [],
    prevCursor: rawPrev && NUM_CUR_RE.test(rawPrev) ? rawPrev : undefined,
    model: nonEmpty(s?.model),
    effort: nonEmpty(s?.thinkingLevel),
    contextUsage: parseVelaContextUsage(s?.usage),
    title: rawTitle ? normalizeSessionTitle(rawTitle) : undefined,
    unmatchedToolRows,
  })
}

export async function listRemoteVelaCandidates(
  io: Pick<TranscriptIO, 'exec'>,
  on: string,
  cwd: string,
  limit: number,
): Promise<SessionCandidate[]> {
  if (limit <= 0) return []
  const c = cwd.trim()
  const root = await execVelaJson(
    io,
    on,
    [
      'vela',
      'sessions',
      'list',
      ...(c ? ['--cwd', c] : []),
      '--limit',
      String(Math.max(1, Math.min(MAX_CAND, Math.trunc(limit)))),
      '--json',
    ],
    'list',
  )
  if (!Array.isArray(root.sessions))
    throw new Error(
      `Unexpected response from remote "vela sessions list" on ${on}.`,
    )
  return root.sessions.flatMap((raw) => {
    const it = asRecord(raw)
    if (!it || typeof it.id !== 'string' || !isValidVelaSessionId(it.id))
      return []
    const title = summarizeVelaCandidateTitle(
      nonEmpty(it.name) ?? nonEmpty(it.firstMessage),
    )
    const ms =
      typeof it.updatedAt === 'string' ? Date.parse(it.updatedAt) : Number.NaN
    return [
      {
        engine: 'vela' as const,
        sessionId: it.id,
        path: it.id,
        ...(title ? { title } : {}),
        ...(Number.isFinite(ms) ? { updatedAtMs: ms } : {}),
      },
    ]
  })
}

export async function fetchRemoteVelaTitle(
  io: Pick<TranscriptIO, 'exec'>,
  on: string,
  sessionId: string,
): Promise<string | undefined> {
  return (
    await fetchRemoteVelaSession(io, on, { sessionId, recent: true, limit: 1 })
  ).title
}

export type VelaMessagesFetcher = (input: {
  sessionId: string
  before?: string
  recent?: boolean
  limit?: number
}) => Promise<RemoteVelaSessionResult>

function fetchPage(input: {
  terminal: HerdrTerminal
  sessionId: string
  io: TranscriptIO
  fetchLocal?: VelaMessagesFetcher
  before?: string
  limit: number
}): Promise<RemoteVelaSessionResult> {
  const req = {
    sessionId: input.sessionId,
    ...(input.before !== undefined
      ? { before: input.before }
      : { recent: true }),
    limit: input.limit,
  }
  if (input.io.isLocal(input.terminal.machine))
    return input.fetchLocal
      ? input.fetchLocal(req)
      : Promise.reject(new Error('Vela daemon is unavailable'))
  return input.terminal.machine === null
    ? Promise.reject(new Error('Vela daemon is unavailable'))
    : fetchRemoteVelaSession(input.io, input.terminal.machine, req)
}

type CachedSnap = {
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
  getCached?: () => CachedSnap | undefined
}): Promise<{
  state: HerdrTranscriptState<Message>
  prevCursor?: string
  pendingRemoteToolRows?: RemoteVelaToolRow[]
}> {
  const { address, terminal, binding, io, fetchVelaMessages } = input
  try {
    const page = await fetchPage({
      terminal,
      sessionId: binding.sessionId,
      io,
      fetchLocal: fetchVelaMessages,
      limit: DEF_LIM,
    })
    const latest = input.getCached?.()
    const merged =
      latest?.state.binding.kind === 'vela-rpc' &&
      latest.state.binding.sessionId === binding.sessionId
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
    const cwd = terminal.cwd?.trim() || undefined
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
        cwd ? { workspaceCwd: cwd } : undefined,
      ),
      prevCursor: merged.prevCursor,
      pendingRemoteToolRows: merged.pendingRemoteToolRows,
    }
  } catch (err) {
    const latest = input.getCached?.()
    const c = latest?.state ?? input.cachedState
    const missing = io.isLocal(terminal.machine)
      ? isMissingTranscriptError(err)
      : isRemoteVelaSessionMissingError(err)
    if (missing && !c?.messages.length)
      return {
        state: withCanonicalTurns({
          terminal: address,
          binding,
          messages: [],
          hasEarlier: false,
          totalLines: 0,
        }),
      }
    return {
      state: withCanonicalTurns({
        terminal: address,
        binding,
        messages: c?.messages ?? [],
        ...(c?.model ? { model: c.model } : {}),
        ...(c?.effort ? { effort: c.effort } : {}),
        ...(c?.permissionMode ? { permissionMode: c.permissionMode } : {}),
        ...(c?.contextUsage ? { contextUsage: c.contextUsage } : {}),
        ...(c?.sessionTitle ? { sessionTitle: c.sessionTitle } : {}),
        hasEarlier: c?.hasEarlier ?? false,
        totalLines: c?.totalLines ?? 0,
        error: err instanceof Error ? err.message : String(err),
      }),
      prevCursor: latest?.prevCursor,
      pendingRemoteToolRows: latest?.pendingRemoteToolRows
        ? [...latest.pendingRemoteToolRows]
        : undefined,
    }
  }
}

export const fetchVelaRpcEarlierPage = (input: {
  terminal: HerdrTerminal
  binding: Extract<SessionBinding, { kind: 'vela-rpc' }>
  prevCursor: string
  io: TranscriptIO
  fetchVelaMessages?: VelaMessagesFetcher
}) =>
  fetchPage({
    terminal: input.terminal,
    sessionId: input.binding.sessionId,
    io: input.io,
    fetchLocal: input.fetchVelaMessages,
    before: input.prevCursor,
    limit: DEF_LIM,
  })
