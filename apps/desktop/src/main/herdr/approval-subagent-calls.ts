/**
 * Pending transcript & Claude subagent tool-call collector for `alignApprovalPrompt`.
 * Reuses `readLocalBoundedNoFollow` for symlink-safe bounded JSONL tail reads.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Message } from '../../shared/bridge.ts'
import type { HerdrTranscriptState } from '../../shared/herdr.ts'
import {
  extractPendingToolCalls,
  type PendingApprovalToolCall,
} from './approval-prompt-align.ts'
import { parseClaudeTranscript } from './parsers/claude.ts'
import { asRecord } from './parsers/normalize.ts'
import type { IndexedLine, SessionBinding } from './parsers/types.ts'
import { readLocalBoundedNoFollow } from './safe-fs.ts'

const SUBAGENT_TOOL_NAMES = new Set(['Agent', 'Task', 'dispatch_agent'])
const SAFE_TOOL_USE_ID_RE = /^[A-Za-z0-9_-]{1,100}$/

export type ApprovalTranscriptLookup = {
  getTranscript(
    address: string,
    watch?: boolean,
    fresh?: boolean,
  ): Promise<HerdrTranscriptState<Message>>
  getCachedBinding?(address: string): SessionBinding | null
}

function readTailLines(filePath: string): IndexedLine[] {
  const raw = readLocalBoundedNoFollow(filePath, 64 * 1024, {
    fromTail: true,
    emptyAsNull: true,
  })
  if (!raw) return []
  const out: IndexedLine[] = []
  const lines = raw.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim()) out.push({ lineNumber: i + 1, text: lines[i]! })
  }
  return out
}

export function readLocalClaudeSubagentPendingCalls(
  sessionFile: string,
  pendingSubagentIds: readonly string[],
): PendingApprovalToolCall[] {
  const validIds = new Set(
    pendingSubagentIds.slice(-8).filter((id) => SAFE_TOOL_USE_ID_RE.test(id)),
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
      meta = asRecord(JSON.parse(readFileSync(join(dir, name), 'utf8')))
    } catch {
      continue
    }
    const toolUseId = typeof meta?.toolUseId === 'string' ? meta.toolUseId : ''
    if (!toolUseId || !validIds.has(toolUseId) || meta?.finished === true)
      continue
    const stem = name.slice(0, -'.meta.json'.length)
    const lines = readTailLines(join(dir, `${stem}.jsonl`))
    if (lines.length > 0) {
      out.push(
        ...extractPendingToolCalls(
          parseClaudeTranscript(lines, stem, { includeSidechain: true })
            .messages,
        ),
      )
    }
  }
  return out
}

export async function readPendingApprovalToolCalls(
  transcriptService: ApprovalTranscriptLookup | undefined,
  address: string,
): Promise<PendingApprovalToolCall[]> {
  if (!transcriptService) return []
  try {
    const mainCalls = extractPendingToolCalls(
      (await transcriptService.getTranscript(address, false, false)).messages,
    )
    const subagentIds = mainCalls
      .filter((c) => SUBAGENT_TOOL_NAMES.has(c.name))
      .map((c) => c.id)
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
