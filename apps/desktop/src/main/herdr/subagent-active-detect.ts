/**
 * Pure multi-engine transcript tail scanner for active background subagents and
 * teammates across `claude`, `pi`, `agy`, and `codex`.
 */

import { asRecord, extractTextContent } from './parsers/normalize.ts'
import type { TranscriptEngine } from './parsers/types.ts'
import {
  parseAgyPendingSubagents,
  parseCodexPendingSubagents,
} from './subagent-active-extra-parsers.ts'
import {
  createOrderedRecordMap,
  filterLivePendingSubagents,
  type PendingSubagentRecord,
  parseJsonObj,
  readStr,
  timestampMs,
} from './subagent-active-liveness.ts'

export { filterLivePendingSubagents, type PendingSubagentRecord }

const AGENT_ID_TEXT_RE = /\bagentId\s*[:=]\s*([A-Za-z0-9_-]{1,128})/i
const TASK_TOOL_USE_ID_RE =
  /<tool-use-id>\s*([A-Za-z0-9_-]{1,128})\s*<\/tool-use-id>/
const TASK_ID_RE = /<task-id>\s*([A-Za-z0-9_-]{1,64})\s*<\/task-id>/
const TASK_SUMMARY_RE =
  /<task-notification>[\s\S]*?<summary>([\s\S]*?)<\/summary>/
const TASK_OUTPUT_FILE_RE = /<output-file>\s*([^<\n]+?)\s*<\/output-file>/
const TEAMMATE_MSG_RE =
  /<teammate-message\b([^>]*)>([\s\S]*?)<\/teammate-message>/g
const ATTR_RE = /([a-zA-Z_][\w-]*)="([^"]*)"/g

function unescapeXml(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
}

function isClaudeSubagentNotif(summary: string, outputFile: string): boolean {
  if (summary.startsWith('Agent ') || summary.startsWith('Subagent ')) {
    return true
  }
  return outputFile.replaceAll('\\', '/').includes('/subagents/')
}

function blocksOfContent(content: unknown): unknown[] {
  if (Array.isArray(content)) return content
  if (typeof content === 'string' && content) {
    return [{ type: 'text', text: content }]
  }
  return []
}

type ClaudeLaunch = {
  name: string
  runInBg: boolean
  teamName: string
  teammateName: string
  description: string
  recipient: string
  isShutdown: boolean
  at: number
}

function parseClaudePendingSubagents(
  lines: readonly string[],
  fallbackMs: number,
): PendingSubagentRecord[] {
  const launches = new Map<string, ClaudeLaunch>()
  const bgByCall = new Map<string, PendingSubagentRecord>()
  const bgOrder: string[] = []
  const teammates = new Map<string, PendingSubagentRecord>()
  const tmOrder: string[] = []

  const removeBg = (callId: string) => {
    if (!bgByCall.delete(callId)) return
    const idx = bgOrder.indexOf(callId)
    if (idx >= 0) bgOrder.splice(idx, 1)
  }

  const setTeammate = (name: string, at: number, description?: string) => {
    if (!name) return
    const existing = teammates.get(name)
    if (existing) {
      existing.launchedAtMs = at
      if (description && !existing.description) {
        existing.description = description
      }
      return
    }
    teammates.set(name, {
      kind: 'claude_teammate',
      name,
      ...(description ? { description } : {}),
      launchedAtMs: at,
    })
    tmOrder.push(name)
  }

  const removeTeammate = (name: string) => {
    if (!teammates.delete(name)) return
    const idx = tmOrder.indexOf(name)
    if (idx >= 0) tmOrder.splice(idx, 1)
  }

  for (const raw of lines) {
    if (
      !raw.includes('"tool_use"') &&
      !raw.includes('"tool_result"') &&
      !raw.includes('task-notification') &&
      !raw.includes('teammate-message')
    ) {
      continue
    }
    const e = parseJsonObj(raw)
    if (!e || e.isSidechain === true) continue
    const typ = readStr(e.type)
    const attachment = asRecord(e.attachment)
    const queued =
      typ === 'attachment' && readStr(attachment?.type) === 'queued_command'
    if (typ !== 'assistant' && typ !== 'user' && !queued) continue

    const at = timestampMs(e.timestamp, fallbackMs)
    const blocks = queued
      ? blocksOfContent(attachment?.prompt)
      : blocksOfContent(asRecord(e.message)?.content)
    const userTyp = queued ? 'user' : typ
    const userTexts: string[] = []

    for (const rawBlock of blocks) {
      const b = asRecord(rawBlock)
      if (!b) continue
      const btype = readStr(b.type)
      if (typ === 'assistant' && btype === 'tool_use') {
        const name = readStr(b.name)
        const callId = readStr(b.id)
        if (!callId) continue
        const inp = asRecord(b.input)
        if (name === 'Agent' || name === 'Task') {
          launches.set(callId, {
            name,
            runInBg:
              inp?.run_in_background === true || inp?.background === true,
            teamName: readStr(inp?.team_name),
            teammateName: readStr(inp?.name),
            description: readStr(inp?.description),
            recipient: '',
            isShutdown: false,
            at,
          })
        } else if (name === 'SendMessage') {
          const rec = readStr(inp?.recipient) || readStr(inp?.to)
          const msgType =
            readStr(inp?.type) || readStr(asRecord(inp?.message)?.type)
          launches.set(callId, {
            name,
            runInBg: false,
            teamName: '',
            teammateName: '',
            description: '',
            recipient: rec,
            isShutdown: msgType === 'shutdown_request',
            at,
          })
        } else if (name === 'TeamDelete') {
          launches.set(callId, {
            name,
            runInBg: false,
            teamName: '',
            teammateName: '',
            description: '',
            recipient: '',
            isShutdown: false,
            at,
          })
        }
      } else if (typ === 'user' && btype === 'tool_result') {
        const callId = readStr(b.tool_use_id)
        if (!callId || b.is_error === true) continue
        const launch = launches.get(callId)
        const tr = asRecord(e.toolUseResult)
        const trStatus = readStr(tr?.status)
        const trAsync = tr?.isAsync === true || trStatus === 'async_launched'
        const trTeammate = trStatus === 'teammate_spawned'

        if (launch?.name === 'TeamDelete') {
          teammates.clear()
          tmOrder.length = 0
          continue
        }
        if (launch?.name === 'SendMessage') {
          if (launch.recipient && !launch.isShutdown) {
            setTeammate(launch.recipient, at)
          }
          continue
        }
        if (
          trTeammate ||
          (launch &&
            (launch.name === 'Agent' || launch.name === 'Task') &&
            launch.teamName &&
            launch.teammateName)
        ) {
          const tmName = launch?.teammateName || readStr(tr?.name)
          setTeammate(tmName, at, launch?.description || undefined)
          continue
        }
        if (
          (!launch || launch.name === 'Agent' || launch.name === 'Task') &&
          (trAsync || launch?.runInBg)
        ) {
          const textContent = extractTextContent(b.content)
          const agentId =
            AGENT_ID_TEXT_RE.exec(textContent)?.[1]?.trim() ||
            readStr(tr?.agentId) ||
            ''
          if (!bgByCall.has(callId)) bgOrder.push(callId)
          bgByCall.set(callId, {
            kind: 'claude_bg',
            callId,
            ...(agentId ? { agentId } : {}),
            ...(launch?.description ? { description: launch.description } : {}),
            launchedAtMs: at || launch?.at || fallbackMs,
          })
        }
      } else if (userTyp === 'user' && btype === 'text') {
        if (typeof b.text === 'string' && b.text) userTexts.push(b.text)
      }
    }

    if (userTexts.length === 0) continue
    const joined = userTexts.join('\n')
    if (joined.includes('<task-notification>')) {
      const notifToolUseId = TASK_TOOL_USE_ID_RE.exec(joined)?.[1] ?? ''
      const notifTaskId = TASK_ID_RE.exec(joined)?.[1] ?? ''
      const notifSummary = unescapeXml(
        TASK_SUMMARY_RE.exec(joined)?.[1] ?? '',
      ).trim()
      const notifOut = TASK_OUTPUT_FILE_RE.exec(joined)?.[1] ?? ''
      let matched = false
      if (notifToolUseId && bgByCall.has(notifToolUseId)) {
        removeBg(notifToolUseId)
        matched = true
      }
      if (!matched && notifTaskId) {
        for (const cid of [...bgOrder]) {
          const p = bgByCall.get(cid)
          if (p && (p.agentId === notifTaskId || p.callId === notifTaskId)) {
            removeBg(cid)
            matched = true
            break
          }
        }
      }
      if (
        !matched &&
        !notifToolUseId &&
        isClaudeSubagentNotif(notifSummary, notifOut)
      ) {
        for (const cid of bgOrder) {
          const p = bgByCall.get(cid)
          if (p && !p.agentId) {
            removeBg(cid)
            break
          }
        }
      }
    }
    if (joined.includes('<teammate-message')) {
      TEAMMATE_MSG_RE.lastIndex = 0
      for (
        let m = TEAMMATE_MSG_RE.exec(joined);
        m;
        m = TEAMMATE_MSG_RE.exec(joined)
      ) {
        const attrs: Record<string, string> = {}
        ATTR_RE.lastIndex = 0
        for (
          let a = ATTR_RE.exec(m[1] ?? '');
          a;
          a = ATTR_RE.exec(m[1] ?? '')
        ) {
          attrs[a[1]!] = a[2]!
        }
        const body = (m[2] ?? '').trim()
        if (!body.startsWith('{')) continue
        const payload = parseJsonObj(body)
        const mt = readStr(payload?.type)
        if (
          mt !== 'idle_notification' &&
          mt !== 'shutdown_approved' &&
          mt !== 'shutdown_response'
        ) {
          continue
        }
        const from = (attrs.teammate_id ?? '').trim() || readStr(payload?.from)
        if (from) removeTeammate(from)
      }
    }
  }

  const out: PendingSubagentRecord[] = []
  for (const cid of bgOrder) {
    const p = bgByCall.get(cid)
    if (p) out.push(p)
  }
  for (const name of tmOrder) {
    const p = teammates.get(name)
    if (p) out.push(p)
  }
  return out
}

function parsePiPendingSubagents(
  lines: readonly string[],
  fallbackMs: number,
): PendingSubagentRecord[] {
  const active = createOrderedRecordMap<PendingSubagentRecord>()

  for (const raw of lines) {
    if (!raw.includes('"subagents:record"') && !raw.includes('"background"')) {
      continue
    }
    const e = parseJsonObj(raw)
    if (!e) continue
    const at = timestampMs(e.timestamp, fallbackMs)
    if (e.type === 'custom' && e.customType === 'subagents:record') {
      const data = asRecord(e.data)
      const id = readStr(data?.id)
      if (!id) continue
      const status = readStr(data?.status).toLowerCase()
      if (status === 'queued' || status === 'running') {
        const sf = readStr(data?.sessionFile)
        const desc = readStr(data?.description)
        const existing = active.get(id)
        active.set(id, {
          kind: 'pi',
          ...(existing?.callId ? { callId: existing.callId } : {}),
          agentId: id,
          ...(desc ? { description: desc } : {}),
          ...(sf ? { sessionFile: sf } : {}),
          launchedAtMs: timestampMs(data?.startedAt, at),
        })
      } else {
        active.delete(id)
      }
      continue
    }
    if (e.type === 'message') {
      const m = asRecord(e.message)
      if (m?.role !== 'toolResult' || m.isError === true) continue
      const details = asRecord(m.details)
      if (details?.status !== 'background') continue
      const callId = readStr(m.toolCallId) || readStr(m.tool_use_id)
      const id = readStr(details.agentId) || callId
      if (!id) continue
      const existing = active.get(id)
      active.set(id, {
        kind: 'pi',
        ...(callId ? { callId } : {}),
        agentId: id,
        ...(existing?.description ? { description: existing.description } : {}),
        ...(existing?.sessionFile ? { sessionFile: existing.sessionFile } : {}),
        launchedAtMs: timestampMs(m.timestamp, at),
      })
    }
  }

  return active.values()
}

/**
 * Scans parent transcript tail lines across `claude`, `pi`, `agy`, and `codex`
 * and returns pending unfinished background subagents or teammates.
 */
export function parsePendingSubagents(
  engine: TranscriptEngine,
  lines: readonly string[],
  fallbackMs: number,
): PendingSubagentRecord[] {
  switch (engine) {
    case 'claude':
      return parseClaudePendingSubagents(lines, fallbackMs)
    case 'pi':
      return parsePiPendingSubagents(lines, fallbackMs)
    case 'agy':
      return parseAgyPendingSubagents(lines, fallbackMs)
    case 'codex':
      return parseCodexPendingSubagents(lines, fallbackMs)
  }
}
