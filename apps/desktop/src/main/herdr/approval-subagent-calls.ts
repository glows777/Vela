/**
 * Pending transcript & Claude subagent tool-call collector for `alignApprovalPrompt`.
 * Reads active pending tool calls from the main transcript plus up to 8 local Claude
 * subagent JSONL files (`<session>/subagents/*.meta.json`) when subagents are pending.
 */

import {
  closeSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs'
import { join } from 'node:path'
import type { Message } from '../../shared/bridge.ts'
import type { HerdrTranscriptState } from '../../shared/herdr.ts'
import {
  extractPendingToolCalls,
  type PendingApprovalToolCall,
} from './approval-prompt-align.ts'
import { parseClaudeTranscript } from './parsers/claude.ts'
import type { IndexedLine, SessionBinding } from './parsers/types.ts'

const SUBAGENT_TOOL_NAMES = new Set(['Agent', 'Task', 'dispatch_agent'])
const SAFE_TOOL_USE_ID_RE = /^[A-Za-z0-9_-]{1,100}$/
const MAX_SUBAGENT_LOOKUPS = 8
const MAX_SUBAGENT_TAIL_BYTES = 64 * 1024

export type ApprovalTranscriptLookup = {
  getTranscript(
    address: string,
    watch?: boolean,
    fresh?: boolean,
  ): Promise<HerdrTranscriptState<Message>>
  getCachedBinding?(address: string): SessionBinding | null
}

function readTailLines(filePath: string, maxBytes: number): IndexedLine[] {
  let fd: number | undefined
  try {
    const st = statSync(filePath)
    if (!st.isFile() || st.size === 0) return []
    const size = st.size
    const start = Math.max(0, size - maxBytes)
    const length = size - start
    fd = openSync(filePath, 'r')
    const buf = Buffer.alloc(length)
    const bytesRead = readSync(fd, buf, 0, length, start)
    let raw = buf.subarray(0, bytesRead).toString('utf8')
    if (start > 0) {
      const nl = raw.indexOf('\n')
      if (nl < 0) return []
      raw = raw.slice(nl + 1)
    }
    const out: IndexedLine[] = []
    const lines = raw.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i]!
      if (text.trim()) out.push({ lineNumber: i + 1, text })
    }
    return out
  } catch {
    return []
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/**
 * Reads pending tool calls from local Claude subagent JSONL transcripts located beside
 * `sessionFile` (`<sessionFile without .jsonl>/subagents/<agent>.meta.json`).
 */
export function readLocalClaudeSubagentPendingCalls(
  sessionFile: string,
  pendingSubagentIds: readonly string[],
): PendingApprovalToolCall[] {
  const validIds = new Set(
    pendingSubagentIds
      .slice(-MAX_SUBAGENT_LOOKUPS)
      .filter((id) => SAFE_TOOL_USE_ID_RE.test(id)),
  )
  if (validIds.size === 0 || !sessionFile.endsWith('.jsonl')) return []

  const dir = join(sessionFile.slice(0, -'.jsonl'.length), 'subagents')
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }

  const out: PendingApprovalToolCall[] = []
  for (const name of entries) {
    if (!name.endsWith('.meta.json')) continue
    let meta: Record<string, unknown> | null = null
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        meta = parsed as Record<string, unknown>
      }
    } catch {
      continue
    }
    const toolUseId = typeof meta?.toolUseId === 'string' ? meta.toolUseId : ''
    if (!toolUseId || !validIds.has(toolUseId)) continue
    if (meta?.finished === true) continue

    const stem = name.slice(0, -'.meta.json'.length)
    const jsonlPath = join(dir, `${stem}.jsonl`)
    const lines = readTailLines(jsonlPath, MAX_SUBAGENT_TAIL_BYTES)
    if (lines.length === 0) continue

    // Subagent JSONL files mark lines `isSidechain: true`; strip that flag so
    // `parseClaudeTranscript` extracts the subagent's own pending tool calls.
    const normalizedLines: IndexedLine[] = lines.map((line) => ({
      lineNumber: line.lineNumber,
      text: line.text.includes('"isSidechain"')
        ? line.text.replace(/"isSidechain"\s*:\s*true/g, '"isSidechain":false')
        : line.text,
    }))
    const parsed = parseClaudeTranscript(normalizedLines, stem)
    out.push(...extractPendingToolCalls(parsed.messages))
  }
  return out
}

/**
 * Collects pending tool calls for `address` from its active transcript plus any active
 * local Claude subagent transcripts when `Agent` / `Task` calls are pending.
 */
export async function readPendingApprovalToolCalls(
  transcriptService: ApprovalTranscriptLookup | undefined,
  address: string,
): Promise<PendingApprovalToolCall[]> {
  if (!transcriptService) return []
  try {
    const state = await transcriptService.getTranscript(address, false, false)
    const mainCalls = extractPendingToolCalls(state.messages)
    const subagentIds = mainCalls
      .filter((call) => SUBAGENT_TOOL_NAMES.has(call.name))
      .map((call) => call.id)

    if (subagentIds.length === 0) return mainCalls

    const binding = transcriptService.getCachedBinding?.(address)
    if (
      binding?.kind === 'file' &&
      binding.engine === 'claude' &&
      !address.includes('/')
    ) {
      const subCalls = readLocalClaudeSubagentPendingCalls(
        binding.path,
        subagentIds,
      )
      if (subCalls.length > 0) return [...mainCalls, ...subCalls]
    }
    return mainCalls
  } catch {
    return []
  }
}
