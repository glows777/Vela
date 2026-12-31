/**
 * Sidechain subagent JSONL drill-down service and stale background subagent
 * settlement for live and archived Claude Code and `pi-subagents` sessions.
 */

import type { Message, MessageToolCall } from '../../shared/bridge.ts'
import type {
  HerdrSubagentTranscriptInput,
  HerdrSubagentTranscriptResult,
} from '../../shared/herdr.ts'
import { projectCanonicalTurns } from '../../shared/herdr-projectors/turn-merge.ts'
import {
  countSubagentToolCalls,
  formatSubagentTranscriptForCopy,
} from '../../shared/herdr-subagent-projection.ts'
import { parseClaudeTranscript } from './parsers/claude.ts'
import { parsePiTranscript } from './parsers/pi.ts'
import type {
  FileSessionBinding,
  SessionBinding,
  TranscriptIO,
} from './parsers/types.ts'
import {
  findPiSubagent,
  isValidClaudeToolUseId,
  isValidPiToolCallId,
  isWithinLaunchGrace,
  isWithinStaleWindow,
  listPiSubagentRecords,
  readClaudeSubagentMetas,
  readSubagentJsonlTail,
} from './subagent-transcript-io.ts'

const DEFAULT_SUBAGENT_LINE_LIMIT = 400
const ARCHIVED_PREFIX = 'archived:'

function hasPendingBackgroundSubagent(messages: readonly Message[]): boolean {
  for (const msg of messages) {
    if (msg.role !== 'assistant' || !msg.tools?.length) continue
    for (const tool of msg.tools) {
      if (
        tool.background === true &&
        (tool.status === 'running' || tool.status === 'pending')
      ) {
        return true
      }
    }
  }
  return false
}

function parseMessageTimeMs(createdAt: string): number | undefined {
  const ms = Date.parse(createdAt)
  return Number.isFinite(ms) ? ms : undefined
}

function cloneSettledMessages(
  messages: readonly Message[],
  settledStatusByToolId: ReadonlyMap<string, 'done' | 'error'>,
): Message[] {
  if (settledStatusByToolId.size === 0) return [...messages]
  let anyChanged = false
  const out = messages.map((msg) => {
    if (msg.role !== 'assistant' || !msg.tools?.length) return msg
    let msgChanged = false
    const nextTools = msg.tools.map((tool): MessageToolCall => {
      const nextStatus = settledStatusByToolId.get(tool.id)
      if (!nextStatus || tool.status === nextStatus) return tool
      msgChanged = true
      return {
        ...tool,
        status: nextStatus,
        isError: nextStatus === 'error',
      }
    })
    if (!msgChanged) return msg
    anyChanged = true
    return { ...msg, tools: nextTools }
  })
  return anyChanged ? out : [...messages]
}

/**
 * Settles finished or stale background subagent tool calls (`30s` launch grace,
 * `.meta.json` `finished: true` / terminal `subagents:record`, or `30m` stale
 * mtime fallback) so killed or completed background subagents never stay stuck
 * `running` forever in live or archived transcripts.
 */
export async function settleBackgroundSubagents(input: {
  binding: FileSessionBinding
  on: string | null
  io: TranscriptIO
  messages: readonly Message[]
  nowMs?: number
}): Promise<Message[]> {
  const { binding, on, io, messages } = input
  if (binding.engine !== 'claude' && binding.engine !== 'pi') {
    return [...messages]
  }
  if (!hasPendingBackgroundSubagent(messages)) {
    return [...messages]
  }

  const nowMs = input.nowMs ?? Date.now()
  const settled = new Map<string, 'done' | 'error'>()

  function forEachPendingBackgroundTool(
    messages: readonly Message[],
    visit: (tool: MessageToolCall, launchedAtMs: number | undefined) => void,
  ): void {
    for (const msg of messages) {
      if (msg.role !== 'assistant' || !msg.tools?.length) continue
      const launchedAtMs = parseMessageTimeMs(msg.createdAt)
      for (const tool of msg.tools) {
        if (
          tool.background === true &&
          (tool.status === 'running' || tool.status === 'pending')
        ) {
          visit(tool, launchedAtMs)
        }
      }
    }
  }

  if (binding.engine === 'claude') {
    let metas: Awaited<ReturnType<typeof readClaudeSubagentMetas>>
    try {
      metas = await readClaudeSubagentMetas(binding.path, on, io)
    } catch {
      return [...messages]
    }
    forEachPendingBackgroundTool(messages, (tool, launchedAtMs) => {
      const meta = metas.get(tool.id)
      const done = !meta?.hasJsonl
        ? !isWithinLaunchGrace(launchedAtMs, nowMs)
        : meta.finished || !isWithinStaleWindow(meta.mtimeMs, nowMs)
      if (done) settled.set(tool.id, 'done')
    })
    return cloneSettledMessages(messages, settled)
  }

  // binding.engine === 'pi'
  let records: Awaited<ReturnType<typeof listPiSubagentRecords>>
  try {
    records = await listPiSubagentRecords(binding.path, on, io)
  } catch {
    return [...messages]
  }
  const recordByCallId = new Map<string, (typeof records)[number]>()
  for (const rec of records) {
    recordByCallId.set(rec.id, rec)
    for (const cid of rec.callIds) recordByCallId.set(cid, rec)
  }

  forEachPendingBackgroundTool(messages, (tool, launchedAtMs) => {
    const rec = recordByCallId.get(tool.id)
    if (!rec) {
      if (!isWithinLaunchGrace(launchedAtMs, nowMs)) {
        settled.set(tool.id, 'done')
      }
      return
    }
    if (rec.status && rec.status !== 'queued' && rec.status !== 'running') {
      settled.set(
        tool.id,
        rec.status === 'failed' || rec.status === 'error' ? 'error' : 'done',
      )
      return
    }
    if (rec.sessionFile) {
      const alive = rec.exists
        ? isWithinStaleWindow(rec.mtimeMs, nowMs)
        : isWithinLaunchGrace(launchedAtMs, nowMs)
      if (!alive) settled.set(tool.id, 'done')
    } else if (!isWithinStaleWindow(launchedAtMs, nowMs)) {
      settled.set(tool.id, 'done')
    }
  })
  return cloneSettledMessages(messages, settled)
}

export async function settleParsedTranscript<T extends { messages: Message[] }>(
  parsed: T,
  binding: FileSessionBinding,
  on: string | null,
  io: TranscriptIO,
): Promise<T> {
  const messages = await settleBackgroundSubagents({
    binding,
    on,
    io,
    messages: parsed.messages,
  })
  return messages === parsed.messages ? parsed : { ...parsed, messages }
}

type SubagentTranscriptTarget = {
  engine: string
  binding: SessionBinding
  machine: string | null
  cwd?: string
  isArchived: boolean
}

/**
 * Discovers, validates, reads, and parses a sidechain subagent JSONL transcript
 * (`claude` or `pi-subagents`) into canonical turns/steps for Desktop and iOS 26.
 */
export async function readSubagentTranscript(input: {
  target: SubagentTranscriptTarget
  toolUseId: string
  io: TranscriptIO
  limit?: number
  nowMs?: number
}): Promise<HerdrSubagentTranscriptResult<Message>> {
  const { target, toolUseId, io } = input
  const limit = input.limit ?? DEFAULT_SUBAGENT_LINE_LIMIT
  const nowMs = input.nowMs ?? Date.now()

  if (target.binding.kind !== 'file') {
    return {
      status: 'unsupported',
      toolUseId,
      engine: target.engine,
      finished: true,
      messages: [],
      canonicalTurns: [],
      totalLines: 0,
      hasEarlier: false,
    }
  }

  const engine = target.binding.engine
  if (engine !== 'claude' && engine !== 'pi') {
    return {
      status: 'unsupported',
      toolUseId,
      engine,
      finished: true,
      messages: [],
      canonicalTurns: [],
      totalLines: 0,
      hasEarlier: false,
    }
  }

  if (
    (engine === 'claude' && !isValidClaudeToolUseId(toolUseId)) ||
    (engine === 'pi' && !isValidPiToolCallId(toolUseId))
  ) {
    return {
      status: 'error',
      toolUseId,
      engine,
      finished: true,
      messages: [],
      canonicalTurns: [],
      totalLines: 0,
      hasEarlier: false,
      error: 'Invalid subagent toolUseId',
    }
  }

  try {
    let subFile: string
    let agentType: string | undefined
    let description: string | undefined
    let metaFinished: boolean
    let mtimeMs: number | null

    if (engine === 'claude') {
      const metas = await readClaudeSubagentMetas(
        target.binding.path,
        target.machine,
        io,
      )
      const meta = metas.get(toolUseId)
      if (!meta?.hasJsonl) {
        return {
          status: 'missing',
          toolUseId,
          engine,
          finished: target.isArchived || Boolean(meta?.finished),
          messages: [],
          canonicalTurns: [],
          totalLines: 0,
          hasEarlier: false,
        }
      }
      subFile = meta.file
      agentType = meta.agentType
      description = meta.description
      metaFinished = meta.finished
      mtimeMs = meta.mtimeMs
    } else {
      const found = await findPiSubagent(
        target.binding.path,
        toolUseId,
        target.machine,
        io,
      )
      if (!found) {
        return {
          status: 'missing',
          toolUseId,
          engine,
          finished: target.isArchived,
          messages: [],
          canonicalTurns: [],
          totalLines: 0,
          hasEarlier: false,
        }
      }
      subFile = found.file
      agentType = found.agentType
      description = found.description
      metaFinished = found.finished
      mtimeMs = found.mtimeMs
    }

    const tail = await readSubagentJsonlTail({
      engine,
      filePath: subFile,
      on: target.machine,
      io,
      limit,
    })

    const subSessionId = `${target.binding.sessionId}:sub:${toolUseId}`
    const parsed =
      engine === 'claude'
        ? parseClaudeTranscript(tail.lines, subSessionId, {
            includeSidechain: true,
          })
        : parsePiTranscript(tail.lines, subSessionId)

    const canonicalTurns = projectCanonicalTurns(
      parsed.messages,
      target.cwd ? { workspaceCwd: target.cwd } : undefined,
    )
    const stale = mtimeMs !== null && !isWithinStaleWindow(mtimeMs, nowMs)
    const finished = target.isArchived || metaFinished || stale
    const toolCallCount = countSubagentToolCalls(canonicalTurns)
    const copyText = formatSubagentTranscriptForCopy(
      { status: 'ready', canonicalTurns },
      '',
      canonicalTurns,
    )

    return {
      status: 'ready',
      toolUseId,
      engine,
      ...(agentType ? { agentType } : {}),
      ...(description ? { description } : {}),
      finished,
      messages: parsed.messages,
      canonicalTurns,
      totalLines: tail.totalLines,
      hasEarlier: tail.hasEarlier,
      toolCallCount,
      ...(copyText ? { copyText } : {}),
    }
  } catch (error) {
    return {
      status: 'error',
      toolUseId,
      engine,
      finished: true,
      messages: [],
      canonicalTurns: [],
      totalLines: 0,
      hasEarlier: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export type HerdrSubagentTranscriptServiceOptions = {
  io: TranscriptIO
  resolveLiveTarget: (
    address: string,
  ) => Promise<SubagentTranscriptTarget | null>
  resolveArchivedTarget?: (
    archiveId: string,
  ) =>
    | SubagentTranscriptTarget
    | null
    | Promise<SubagentTranscriptTarget | null>
  now?: () => number
}

export type HerdrSubagentTranscriptServiceLike = Pick<
  HerdrSubagentTranscriptService,
  'getSubagentTranscript'
>

export class HerdrSubagentTranscriptService {
  private readonly io: TranscriptIO
  private readonly resolveLiveTarget: HerdrSubagentTranscriptServiceOptions['resolveLiveTarget']
  private readonly resolveArchivedTarget?: HerdrSubagentTranscriptServiceOptions['resolveArchivedTarget']
  private readonly now: () => number

  constructor(options: HerdrSubagentTranscriptServiceOptions) {
    this.io = options.io
    this.resolveLiveTarget = options.resolveLiveTarget
    this.resolveArchivedTarget = options.resolveArchivedTarget
    this.now = options.now ?? (() => Date.now())
  }

  async getSubagentTranscript(
    input: HerdrSubagentTranscriptInput,
  ): Promise<HerdrSubagentTranscriptResult<Message>> {
    const isArchived = input.terminal.startsWith(ARCHIVED_PREFIX)
    const target = isArchived
      ? ((await this.resolveArchivedTarget?.(
          input.terminal.slice(ARCHIVED_PREFIX.length),
        )) ?? null)
      : await this.resolveLiveTarget(input.terminal)

    if (!target) {
      return {
        status: 'missing',
        toolUseId: input.toolUseId,
        finished: isArchived,
        messages: [],
        canonicalTurns: [],
        totalLines: 0,
        hasEarlier: false,
      }
    }

    return readSubagentTranscript({
      target,
      toolUseId: input.toolUseId,
      io: this.io,
      limit: input.limit,
      nowMs: this.now(),
    })
  }
}
