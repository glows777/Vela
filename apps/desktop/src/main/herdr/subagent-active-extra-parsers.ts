/**
 * Pure transcript tail scanners for pending background subagents in Antigravity
 * (`agy`) and Codex (`codex`) transcripts.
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

export function parseAgyPendingSubagents(
  lines: readonly string[],
  fallbackMs: number,
): PendingSubagentRecord[] {
  const parsed: Array<{ step: number; obj: Record<string, unknown> }> = []
  for (const raw of lines) {
    const e = parseJsonObj(raw)
    if (!e) continue
    if (
      typeof e.step_index !== 'number' ||
      !Number.isFinite(e.step_index) ||
      e.step_index < 0
    ) {
      continue
    }
    parsed.push({ step: e.step_index, obj: e })
  }

  let floor = Number.POSITIVE_INFINITY
  const keep = new Array<boolean>(parsed.length).fill(false)
  for (let i = parsed.length - 1; i >= 0; i--) {
    const step = parsed[i]!.step
    keep[i] = step < floor
    if (step < floor) floor = step
  }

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

  for (let i = 0; i < parsed.length; i++) {
    if (!keep[i]) continue
    const item = parsed[i]!
    const e = item.obj
    const at = timestampMs(e.created_at, fallbackMs)
    const typ = readStr(e.type)

    if (typ === 'PLANNER_RESPONSE') {
      waiting = []
      const calls = Array.isArray(e.tool_calls) ? e.tool_calls : []
      for (const rawCall of calls) {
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
        waiting.push(pc)
      }
    } else if (typ === 'GENERIC') {
      if (waiting.length === 0) continue
      const pc = waiting.shift()!
      if (e.status === 'ERROR') continue
      const content = typeof e.content === 'string' ? e.content : ''
      if (pc.name === 'invoke_subagent') {
        const cid = extractAgyConvId(content)
        if (cid) upsert(cid, at)
      } else if (pc.name === 'send_message') {
        if (pc.recipient && pc.recipient !== parent) {
          upsert(pc.recipient, at)
        }
      } else if (pc.name === 'manage_subagents') {
        if (pc.action === 'kill_all') active.clear()
        else if (pc.action === 'kill') {
          for (const id of pc.killIds) active.delete(id)
        }
      }
    } else if (typ === 'SYSTEM_MESSAGE') {
      const content = typeof e.content === 'string' ? e.content : ''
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

export function parseCodexPendingSubagents(
  lines: readonly string[],
  fallbackMs: number,
): PendingSubagentRecord[] {
  const calls = new Map<
    string,
    { kind: 'spawn' | 'send' | 'wait' | 'close'; agentId: string }
  >()
  const active = createOrderedRecordMap<PendingSubagentRecord>()

  const upsert = (id: string, callId: string, at: number) => {
    if (!id) return
    const existing = active.get(id)
    if (existing) {
      existing.launchedAtMs = at
      if (callId) existing.callId = callId
      return
    }
    active.set(id, {
      kind: 'codex',
      ...(callId ? { callId } : {}),
      agentId: id,
      launchedAtMs: at,
    })
  }

  for (const raw of lines) {
    if (!raw.includes('"response_item"')) continue
    if (
      !raw.includes('spawn_agent') &&
      !raw.includes('close_agent') &&
      !raw.includes('send_input') &&
      !raw.includes('wait') &&
      !raw.includes('subagent_notification') &&
      !raw.includes('"function_call_output"') &&
      !raw.includes('"custom_tool_call_output"')
    ) {
      continue
    }
    const e = parseJsonObj(raw)
    if (e?.type !== 'response_item') continue
    const pl = asRecord(e.payload)
    if (!pl) continue
    const at = timestampMs(e.timestamp, fallbackMs)
    const ptype = readStr(pl.type)

    if (ptype === 'function_call' || ptype === 'custom_tool_call') {
      const name = readStr(pl.name)
      const callId = readStr(pl.call_id)
      const rawArgs = readStr(pl.arguments) || readStr(pl.input)
      const args = rawArgs ? parseJsonObj(rawArgs) : null
      if (name === 'spawn_agent' && callId) {
        calls.set(callId, { kind: 'spawn', agentId: '' })
      } else if (name === 'close_agent') {
        const aid = codexAgentIdFromObj(args)
        if (aid) active.delete(aid)
        if (callId) calls.set(callId, { kind: 'close', agentId: aid })
      } else if (name === 'send_input' && callId) {
        calls.set(callId, { kind: 'send', agentId: codexAgentIdFromObj(args) })
      } else if ((name === 'wait' || name === 'wait_agent') && callId) {
        calls.set(callId, { kind: 'wait', agentId: '' })
      }
    } else if (
      ptype === 'function_call_output' ||
      ptype === 'custom_tool_call_output'
    ) {
      const callId = readStr(pl.call_id)
      const ck = calls.get(callId)
      if (!ck) continue
      const outStr = codexOutputText(pl.output)
      if (ck.kind === 'spawn') {
        const aid = codexAgentIdFromObj(parseJsonObj(outStr))
        if (aid) upsert(aid, callId, at)
      } else if (ck.kind === 'send') {
        if (ck.agentId && !outStr.toLowerCase().includes('"error"')) {
          upsert(ck.agentId, callId, at)
        }
      } else if (ck.kind === 'close') {
        if (ck.agentId) active.delete(ck.agentId)
      } else if (ck.kind === 'wait') {
        const statusMap = asRecord(parseJsonObj(outStr)?.status)
        if (statusMap) {
          for (const [aid, statusVal] of Object.entries(statusMap)) {
            if (codexStatusTerminal(statusVal)) active.delete(aid)
          }
        }
      }
    } else if (ptype === 'message' && pl.role === 'user') {
      const text = codexOutputText(pl.content)
      if (!text.includes('<subagent_notification>')) continue
      CODEX_SUBAGENT_NOTIF_RE.lastIndex = 0
      for (
        let m = CODEX_SUBAGENT_NOTIF_RE.exec(text);
        m;
        m = CODEX_SUBAGENT_NOTIF_RE.exec(text)
      ) {
        const payload = parseJsonObj((m[1] ?? '').trim())
        const aid = codexAgentIdFromObj(payload)
        if (aid && codexStatusTerminal(payload?.status)) active.delete(aid)
      }
    }
  }

  return active.values()
}
