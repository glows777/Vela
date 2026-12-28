/**
 * Pure incremental transcript fold scanners for pending background subagents in
 * Antigravity (`agy`) and Codex (`codex`) transcripts.
 */

import { asRecord, extractTextContent } from './parsers/normalize.ts'
import {
  createOrderedRecordMap,
  type PendingSubagentRecord,
  parseJsonObj,
  readStr,
  timestampMs,
} from './subagent-active-liveness.ts'

const AGY_CONV_ID_JSON_RE =
  /"conversation(?:Id|_id)"\s*:\s*"([A-Za-z0-9_-]{1,128})"/
const AGY_CONV_ID_TEXT_RE =
  /\bconversation(?:[ _]?id)\s*[:=]\s*([A-Za-z0-9_-]{1,128})/i
const AGY_MESSAGE_RE =
  /\[Message\] timestamp=(\S+) sender=(\S+) [^\n]*?content=([^\n]*)/g
const AGY_IDLE_RE =
  /Subagent ([^\n]{1,200}?) (?:has been explicitly cancell?ed|has gone idle|went idle)/g
const AGY_RESTARTED =
  '[Notice] All your subagents and background tasks have been stopped'

const CODEX_SUBAGENT_NOTIF_RE =
  /<subagent_notification>([\s\S]*?)<\/subagent_notification>/g
const CODEX_TERMINAL_STATUSES = new Set([
  'completed',
  'done',
  'errored',
  'error',
  'failed',
  'shutdown',
  'interrupted',
  'not_found',
  'cancelled',
  'canceled',
])
const CODEX_TERMINAL_KEYS = [
  'completed',
  'errored',
  'failed',
  'shutdown',
  'interrupted',
  'not_found',
] as const

function unwrapAgyArg(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

function extractAgyConvId(content: string): string {
  const m1 = AGY_CONV_ID_JSON_RE.exec(content)
  if (m1?.[1]) return m1[1]
  const m2 = AGY_CONV_ID_TEXT_RE.exec(content)
  if (m2?.[1]) return m2[1]
  return ''
}

type AgyPendingCall = {
  name: string
  recipient: string
  action: string
  killIds: string[]
}

type AgyCompactEvent = {
  step: number
  typ: 'PLANNER_RESPONSE' | 'GENERIC' | 'SYSTEM_MESSAGE'
  at: number
  calls?: AgyPendingCall[]
  isError?: boolean
  content?: string
}

export type AgyPendingFoldState = {
  kind: 'agy'
  events: AgyCompactEvent[]
}

export function createAgyPendingFoldState(): AgyPendingFoldState {
  return { kind: 'agy', events: [] }
}

export function foldAgyPendingLine(
  state: AgyPendingFoldState,
  raw: string,
  fallbackMs: number,
): void {
  const e = parseJsonObj(raw)
  if (!e) return
  if (
    typeof e.step_index !== 'number' ||
    !Number.isFinite(e.step_index) ||
    e.step_index < 0
  ) {
    return
  }
  const step = e.step_index
  // Rewind pruning: drop any previously observed step >= incoming step_index.
  while (
    state.events.length > 0 &&
    state.events[state.events.length - 1]!.step >= step
  ) {
    state.events.pop()
  }
  const typ = readStr(e.type)
  const at = timestampMs(e.created_at, fallbackMs)

  if (typ === 'PLANNER_RESPONSE') {
    const rawCalls = Array.isArray(e.tool_calls) ? e.tool_calls : []
    const calls: AgyPendingCall[] = []
    for (const rawCall of rawCalls) {
      const c = asRecord(rawCall)
      if (!c) continue
      const name = readStr(c.name)
      const args = asRecord(c.args)
      const pc: AgyPendingCall = {
        name,
        recipient: '',
        action: '',
        killIds: [],
      }
      if (name === 'send_message') {
        const rec = unwrapAgyArg(args?.Recipient)
        if (typeof rec === 'string') pc.recipient = rec.trim()
      } else if (name === 'manage_subagents') {
        const act = unwrapAgyArg(args?.Action)
        if (typeof act === 'string') pc.action = act.trim()
        const list = unwrapAgyArg(args?.ConversationIds)
        if (Array.isArray(list)) {
          for (const x of list) {
            if (typeof x === 'string' && x.trim()) pc.killIds.push(x.trim())
          }
        }
      }
      calls.push(pc)
    }
    state.events.push({ step, typ: 'PLANNER_RESPONSE', at, calls })
  } else if (typ === 'GENERIC') {
    const content = typeof e.content === 'string' ? e.content : ''
    state.events.push({
      step,
      typ: 'GENERIC',
      at,
      isError: e.status === 'ERROR',
      content,
    })
  } else if (typ === 'SYSTEM_MESSAGE') {
    const content = typeof e.content === 'string' ? e.content : ''
    if (!content) return
    if (
      step === 0 ||
      content.includes(AGY_RESTARTED) ||
      content.includes('[Message] timestamp=') ||
      content.includes('Subagent ')
    ) {
      state.events.push({ step, typ: 'SYSTEM_MESSAGE', at, content })
    }
  }
}

export function snapshotAgyPending(
  state: AgyPendingFoldState,
): PendingSubagentRecord[] {
  const active = createOrderedRecordMap<PendingSubagentRecord>()
  const upsert = (id: string, at: number) => {
    if (!id) return
    const existing = active.get(id)
    if (existing) {
      existing.launchedAtMs = at
      return
    }
    active.set(id, { kind: 'agy', agentId: id, launchedAtMs: at })
  }

  let parent = ''
  let waiting: AgyPendingCall[] = []

  for (const item of state.events) {
    if (item.typ === 'PLANNER_RESPONSE') {
      waiting = [...(item.calls ?? [])]
    } else if (item.typ === 'GENERIC') {
      if (waiting.length === 0) continue
      const pc = waiting.shift()!
      if (item.isError) continue
      const content = item.content ?? ''
      if (pc.name === 'invoke_subagent') {
        const cid = extractAgyConvId(content)
        if (cid) upsert(cid, item.at)
      } else if (pc.name === 'send_message') {
        if (pc.recipient && pc.recipient !== parent) {
          upsert(pc.recipient, item.at)
        }
      } else if (pc.name === 'manage_subagents') {
        if (pc.action === 'kill_all') active.clear()
        else if (pc.action === 'kill') {
          for (const id of pc.killIds) active.delete(id)
        }
      }
    } else if (item.typ === 'SYSTEM_MESSAGE') {
      const content = item.content ?? ''
      if (!content) continue
      if (content.includes(AGY_RESTARTED)) {
        active.clear()
        continue
      }
      AGY_MESSAGE_RE.lastIndex = 0
      for (
        let m = AGY_MESSAGE_RE.exec(content);
        m;
        m = AGY_MESSAGE_RE.exec(content)
      ) {
        const sender = m[2]!
        active.delete(sender)
        if (item.step === 0 && sender !== 'system') {
          parent = sender
        }
      }
      AGY_IDLE_RE.lastIndex = 0
      for (
        let m = AGY_IDLE_RE.exec(content);
        m;
        m = AGY_IDLE_RE.exec(content)
      ) {
        for (const id of active.keys()) {
          if (m[1]!.includes(id)) active.delete(id)
        }
      }
    }
  }

  return active.values()
}

function codexAgentIdFromObj(v: Record<string, unknown> | null): string {
  if (!v) return ''
  for (const key of ['agent_id', 'thread_id', 'id'] as const) {
    const s = readStr(v[key])
    if (s) return s
  }
  return ''
}

function codexStatusTerminal(st: unknown): boolean {
  if (typeof st === 'string') {
    return CODEX_TERMINAL_STATUSES.has(st.trim().toLowerCase())
  }
  const obj = asRecord(st)
  if (obj) {
    return CODEX_TERMINAL_KEYS.some((k) => Object.hasOwn(obj, k))
  }
  return false
}

function codexOutputText(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) {
    const parts: string[] = []
    for (const item of raw) {
      const rec = asRecord(item)
      if (
        rec &&
        typeof rec.text === 'string' &&
        (rec.type === 'text' ||
          rec.type === 'input_text' ||
          rec.type === 'output_text' ||
          rec.type === undefined)
      ) {
        parts.push(rec.text)
      }
    }
    if (parts.length > 0) return parts.join('\n')
  }
  return extractTextContent(raw)
}

export type CodexPendingFoldState = {
  kind: 'codex'
  calls: Map<
    string,
    { kind: 'spawn' | 'send' | 'wait' | 'close'; agentId: string }
  >
  active: ReturnType<typeof createOrderedRecordMap<PendingSubagentRecord>>
}

export function createCodexPendingFoldState(): CodexPendingFoldState {
  return {
    kind: 'codex',
    calls: new Map(),
    active: createOrderedRecordMap<PendingSubagentRecord>(),
  }
}

export function foldCodexPendingLine(
  state: CodexPendingFoldState,
  raw: string,
  fallbackMs: number,
): void {
  if (!raw.includes('"response_item"')) return
  if (
    !raw.includes('spawn_agent') &&
    !raw.includes('close_agent') &&
    !raw.includes('send_input') &&
    !raw.includes('wait') &&
    !raw.includes('subagent_notification') &&
    !raw.includes('"function_call_output"') &&
    !raw.includes('"custom_tool_call_output"')
  ) {
    return
  }
  const e = parseJsonObj(raw)
  if (e?.type !== 'response_item') return
  const pl = asRecord(e.payload)
  if (!pl) return
  const at = timestampMs(e.timestamp, fallbackMs)
  const ptype = readStr(pl.type)

  const upsert = (id: string, callId: string) => {
    if (!id) return
    const existing = state.active.get(id)
    if (existing) {
      existing.launchedAtMs = at
      if (callId) existing.callId = callId
      return
    }
    state.active.set(id, {
      kind: 'codex',
      ...(callId ? { callId } : {}),
      agentId: id,
      launchedAtMs: at,
    })
  }

  if (ptype === 'function_call' || ptype === 'custom_tool_call') {
    const name = readStr(pl.name)
    const callId = readStr(pl.call_id)
    const rawArgs = readStr(pl.arguments) || readStr(pl.input)
    const args = rawArgs ? parseJsonObj(rawArgs) : null
    if (name === 'spawn_agent' && callId) {
      state.calls.set(callId, { kind: 'spawn', agentId: '' })
    } else if (name === 'close_agent') {
      const aid = codexAgentIdFromObj(args)
      if (aid) state.active.delete(aid)
      if (callId) state.calls.set(callId, { kind: 'close', agentId: aid })
    } else if (name === 'send_input' && callId) {
      state.calls.set(callId, {
        kind: 'send',
        agentId: codexAgentIdFromObj(args),
      })
    } else if ((name === 'wait' || name === 'wait_agent') && callId) {
      state.calls.set(callId, { kind: 'wait', agentId: '' })
    }
  } else if (
    ptype === 'function_call_output' ||
    ptype === 'custom_tool_call_output'
  ) {
    const callId = readStr(pl.call_id)
    const ck = state.calls.get(callId)
    if (!ck) return
    const outStr = codexOutputText(pl.output)
    if (ck.kind === 'spawn') {
      const aid = codexAgentIdFromObj(parseJsonObj(outStr))
      if (aid) upsert(aid, callId)
    } else if (ck.kind === 'send') {
      if (ck.agentId && !outStr.toLowerCase().includes('"error"')) {
        upsert(ck.agentId, callId)
      }
    } else if (ck.kind === 'close') {
      if (ck.agentId) state.active.delete(ck.agentId)
    } else if (ck.kind === 'wait') {
      const statusMap = asRecord(parseJsonObj(outStr)?.status)
      if (statusMap) {
        for (const [aid, statusVal] of Object.entries(statusMap)) {
          if (codexStatusTerminal(statusVal)) state.active.delete(aid)
        }
      }
    }
  } else if (ptype === 'message' && pl.role === 'user') {
    const text = codexOutputText(pl.content)
    if (!text.includes('<subagent_notification>')) return
    CODEX_SUBAGENT_NOTIF_RE.lastIndex = 0
    for (
      let m = CODEX_SUBAGENT_NOTIF_RE.exec(text);
      m;
      m = CODEX_SUBAGENT_NOTIF_RE.exec(text)
    ) {
      const payload = parseJsonObj((m[1] ?? '').trim())
      const aid = codexAgentIdFromObj(payload)
      if (aid && codexStatusTerminal(payload?.status)) state.active.delete(aid)
    }
  }
}

export function snapshotCodexPending(
  state: CodexPendingFoldState,
): PendingSubagentRecord[] {
  return state.active.values()
}
