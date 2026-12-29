import type { Message, MessageToolCall } from '../../../shared/bridge.ts'
import type { HerdrContextUsage } from '../../../shared/herdr.ts'
import { buildCompactedMessage } from '../../../shared/herdr-compaction.ts'
import { buildPersistedLocalCommandMessage } from '../../../shared/herdr-slash-echo.ts'
import {
  extractClaudeCommandXml,
  extractScriptedBashFallback,
  type ParsedClaudeCommandXml,
  parseClaudeLocalStdout,
  type RunningClaudeBgTool,
  settleClaudeTaskNotification,
} from './claude-xml.ts'
import {
  asRecord,
  extractTextContent,
  formatHcText,
  isOneMillionModel,
  parseIndexedLineRecord,
  readNonNegativeNumber,
  readPositiveNumber,
  readTimestamp,
  sanitizeInput,
  sanitizeText,
  sanitizeToolOutput,
} from './normalize.ts'
import {
  type AssistantDraft,
  appendAssistantText,
  appendAssistantThinking,
  appendAssistantToolCall,
  computeAdditiveContextUsage,
  createAssistantDraft,
  hasAssistantBody,
  hasAssistantMessageBody,
  PendingToolTracker,
  retainParallelToolResultSiblings,
  syncAssistantDraft,
  walkActiveParentChain,
} from './turn-reducer.ts'
import type { EngineParseResult, IndexedLine } from './types.ts'

const SKIPPED_TYPES = new Set([
  'summary',
  'file-history-snapshot',
  'progress',
  'queue-operation',
  'custom-title',
  'agent-name',
])

const AGENT_ID_TEXT_RE = /\bagentId\s*[:=]\s*([A-Za-z0-9_-]{1,128})/i

type ParsedEntry = {
  lineNumber: number
  type: string
  uuid: string | null
  parentUuid: string | null
  hasParentField: boolean
  raw: Record<string, unknown>
}

function extractToolUseIds(raw: Record<string, unknown>): string[] {
  const msg = asRecord(raw.message)
  const content = msg?.content
  if (!Array.isArray(content)) return []
  const ids: string[] = []
  for (const item of content) {
    const block = asRecord(item)
    if (
      block?.type === 'tool_use' &&
      typeof block.id === 'string' &&
      block.id
    ) {
      ids.push(block.id)
    }
  }
  return ids
}

function extractToolResultIds(raw: Record<string, unknown>): string[] {
  const msg = asRecord(raw.message)
  const content = msg?.content
  if (!Array.isArray(content)) return []
  const ids: string[] = []
  for (const item of content) {
    const block = asRecord(item)
    if (
      block?.type === 'tool_result' &&
      typeof block.tool_use_id === 'string' &&
      block.tool_use_id
    ) {
      ids.push(block.tool_use_id)
    }
  }
  return ids
}

function extractPureToolResultIds(raw: Record<string, unknown>): string[] {
  const msg = asRecord(raw.message)
  const content = msg?.content
  if (!Array.isArray(content) || content.length === 0) return []
  const ids = extractToolResultIds(raw)
  return ids.length === content.length ? ids : []
}

function selectActiveBranch(entries: readonly ParsedEntry[]): ParsedEntry[] {
  return walkActiveParentChain(entries, {
    getId: (entry) => entry.uuid,
    getParentId: (entry) => entry.parentUuid,
    isLeafCandidate: (entry) =>
      entry.type === 'user' ||
      entry.type === 'assistant' ||
      (entry.type === 'system' && entry.raw.subtype === 'local_command'),
    hasParentLinks: (list) =>
      list.some(
        (entry) =>
          Boolean(entry.parentUuid) ||
          (Boolean(entry.uuid) && entry.hasParentField),
      ),
    expandActiveIds: (list, activeIds) => {
      retainParallelToolResultSiblings(list, activeIds, {
        getId: (entry) => entry.uuid,
        getParentId: (entry) => entry.parentUuid,
        isAssistant: (entry) => entry.type === 'assistant',
        isUser: (entry) => entry.type === 'user',
        getToolUseIds: (entry) => extractToolUseIds(entry.raw),
        getToolResultIds: (entry) => extractToolResultIds(entry.raw),
        getPureToolResultIds: (entry) => extractPureToolResultIds(entry.raw),
      })
    },
    keepEntry: (entry) => !entry.uuid,
  })
}

/** Parse Claude Code JSONL lines into Vela `Message` rows along the active `parentUuid` branch. */
export function parseClaudeTranscript(
  lines: readonly IndexedLine[],
  sessionId: string,
  options?: { includeSidechain?: boolean },
): EngineParseResult {
  const includeSidechain = options?.includeSidechain === true
  const parsed: ParsedEntry[] = []
  for (const line of lines) {
    const raw = parseIndexedLineRecord(line)
    if (!raw || (!includeSidechain && raw.isSidechain === true)) continue
    const type = typeof raw.type === 'string' ? raw.type : ''
    parsed.push({
      lineNumber: line.lineNumber,
      type,
      uuid: typeof raw.uuid === 'string' && raw.uuid ? raw.uuid : null,
      parentUuid:
        typeof raw.parentUuid === 'string' && raw.parentUuid
          ? raw.parentUuid
          : null,
      hasParentField: Object.hasOwn(raw, 'parentUuid'),
      raw,
    })
  }

  const active = selectActiveBranch(parsed)
  const messages: Message[] = []
  const assistantByApiId = new Map<string, AssistantDraft>()
  const pendingTools = new PendingToolTracker()
  const backgroundIntentIds = new Set<string>()
  const runningBgTools = new Map<string, RunningClaudeBgTool>()
  const runningBgOrder: string[] = []
  let model: string | undefined
  let effort: string | undefined
  let permissionMode: string | undefined
  let contextUsage: HerdrContextUsage | undefined
  let sessionOneMillion = false
  let pendingLocalCmd: {
    message: Message
    command: string
    output: string
    kind: 'slash' | 'bash'
  } | null = null

  const emitOrMergeLocalCommand = (
    parsedCmd: ParsedClaudeCommandXml,
    lineNumber: number,
    createdAt: string,
  ): void => {
    if (!parsedCmd.matched) return
    const kind = parsedCmd.kind ?? 'slash'
    if (parsedCmd.command) {
      const msg = buildPersistedLocalCommandMessage({
        baseId: `claude:${sessionId}:L${lineNumber}`,
        sessionId,
        command: parsedCmd.command,
        output: parsedCmd.output,
        createdAt,
      })
      messages.push(msg)
      pendingLocalCmd = {
        message: msg,
        command: parsedCmd.command,
        output: parsedCmd.output,
        kind,
      }
      return
    }
    if (!parsedCmd.output) return
    if (pendingLocalCmd && pendingLocalCmd.kind === kind) {
      const mergedOut = pendingLocalCmd.output
        ? `${pendingLocalCmd.output}\n${parsedCmd.output}`
        : parsedCmd.output
      const updated = buildPersistedLocalCommandMessage({
        baseId: pendingLocalCmd.message.id,
        sessionId,
        command: pendingLocalCmd.command,
        output: mergedOut,
        createdAt: pendingLocalCmd.message.createdAt || createdAt,
      })
      pendingLocalCmd.message.text = updated.text
      pendingLocalCmd.output = mergedOut
      return
    }
    const fallbackCommand = kind === 'bash' ? '!bash' : '/command'
    messages.push(
      buildPersistedLocalCommandMessage({
        baseId: `claude:${sessionId}:L${lineNumber}`,
        sessionId,
        command: fallbackCommand,
        output: parsedCmd.output,
        createdAt,
      }),
    )
  }

  const getOrCreateAssistant = (
    apiId: string | null,
    lineNumber: number,
    createdAt: string,
  ): AssistantDraft => {
    if (apiId) {
      const existing = assistantByApiId.get(apiId)
      if (existing) {
        if (createdAt) existing.message.createdAt = createdAt
        return existing
      }
    }
    const draft = createAssistantDraft(
      apiId
        ? `claude:${sessionId}:${apiId}`
        : `claude:${sessionId}:L${lineNumber}`,
      sessionId,
      createdAt,
    )
    if (apiId) assistantByApiId.set(apiId, draft)
    messages.push(draft.message)
    return draft
  }

  for (const entry of active) {
    if (SKIPPED_TYPES.has(entry.type)) continue
    if (entry.type === 'system') {
      if (entry.raw.subtype === 'local_command') {
        const sysMeta = parseClaudeLocalStdout(entry.raw.content)
        if (sysMeta.model) {
          model = sysMeta.model
          sessionOneMillion = isOneMillionModel(sysMeta.model)
        }
        if (sysMeta.effort) effort = sysMeta.effort
        if (entry.raw.isMeta !== true) {
          const rawSys = extractTextContent(entry.raw.content)
          const parsedCmd = extractClaudeCommandXml(rawSys)
          if (parsedCmd.matched) {
            emitOrMergeLocalCommand(
              parsedCmd,
              entry.lineNumber,
              readTimestamp(entry.raw.timestamp),
            )
          }
        }
      }
      continue
    }
    if (entry.type === 'permission-mode') {
      const modeVal =
        typeof entry.raw.permissionMode === 'string'
          ? entry.raw.permissionMode.trim()
          : typeof entry.raw.mode === 'string'
            ? entry.raw.mode.trim()
            : ''
      if (modeVal) permissionMode = modeVal
      continue
    }
    if (typeof entry.raw.effort === 'string' && entry.raw.effort.trim()) {
      effort = entry.raw.effort.trim().toLowerCase()
    }
    if (
      typeof entry.raw.permissionMode === 'string' &&
      entry.raw.permissionMode.trim()
    ) {
      permissionMode = entry.raw.permissionMode.trim()
    }
    if (entry.type === 'attachment') {
      const attachment = asRecord(entry.raw.attachment)
      if (attachment?.type === 'queued_command') {
        const promptText = extractTextContent(attachment.prompt)
        if (promptText) {
          settleClaudeTaskNotification(
            promptText,
            runningBgTools,
            runningBgOrder,
          )
        }
      }
      continue
    }
    const createdAt = readTimestamp(entry.raw.timestamp)
    const msg = asRecord(entry.raw.message)
    if (!msg) continue

    if (entry.type === 'assistant') {
      pendingLocalCmd = null
      const rawModel =
        typeof msg.model === 'string' && msg.model.trim()
          ? msg.model.trim()
          : undefined
      const rowModel =
        rawModel && rawModel.toLowerCase() !== '<synthetic>'
          ? rawModel
          : undefined
      if (rowModel) {
        model = rowModel
        if (isOneMillionModel(rowModel)) sessionOneMillion = true
      }
      const usage = asRecord(msg.usage)
      if (usage) {
        const nextUsage = computeAdditiveContextUsage({
          input: readNonNegativeNumber(usage.input_tokens) ?? 0,
          cacheRead: readNonNegativeNumber(usage.cache_read_input_tokens) ?? 0,
          cacheWrite:
            readNonNegativeNumber(usage.cache_creation_input_tokens) ?? 0,
          explicitMax: readPositiveNumber(usage.context_window),
          model: rowModel ?? model,
          fallbackMax: 200_000,
          forceOneMillion: sessionOneMillion,
          promoteToOneMillionOver200k: true,
        })
        if (nextUsage) contextUsage = nextUsage
      }
      const apiId = typeof msg.id === 'string' && msg.id ? msg.id : null
      const draft = getOrCreateAssistant(apiId, entry.lineNumber, createdAt)
      const content = msg.content

      if (typeof content === 'string') {
        appendAssistantText(draft, sanitizeText(content))
      } else if (Array.isArray(content)) {
        for (let idx = 0; idx < content.length; idx++) {
          const block = asRecord(content[idx])
          if (!block) continue
          if (block.type === 'thinking') {
            const rawThinking =
              typeof block.thinking === 'string'
                ? block.thinking
                : typeof block.text === 'string'
                  ? block.text
                  : ''
            appendAssistantThinking(draft, sanitizeText(rawThinking))
          } else if (block.type === 'text' && typeof block.text === 'string') {
            appendAssistantText(draft, sanitizeText(block.text))
          } else if (
            block.type === 'tool_use' &&
            typeof block.name === 'string' &&
            block.name
          ) {
            const id =
              typeof block.id === 'string' && block.id
                ? block.id
                : `claude:${sessionId}:L${entry.lineNumber}:t${idx}`
            const call: MessageToolCall = {
              id,
              name: block.name,
              input: sanitizeInput(block.input),
              status: 'pending',
            }
            if (block.name === 'Agent' || block.name === 'Task') {
              const inRec = asRecord(block.input)
              if (
                inRec?.run_in_background === true ||
                inRec?.background === true
              ) {
                call.background = true
                backgroundIntentIds.add(id)
              }
            }
            if (appendAssistantToolCall(draft, call, { dedupeById: true })) {
              pendingTools.register(call)
            }
          }
        }
      }
      syncAssistantDraft(draft)
      continue
    }

    if (entry.type === 'user') {
      const cmdMeta = parseClaudeLocalStdout(msg.content)
      if (cmdMeta.model) {
        model = cmdMeta.model
        sessionOneMillion = isOneMillionModel(cmdMeta.model)
      }
      if (cmdMeta.effort) effort = cmdMeta.effort
      if (
        entry.raw.isMeta === true ||
        entry.raw.isVisibleInTranscriptOnly === true
      ) {
        continue
      }
      if (entry.raw.isCompactSummary === true) {
        pendingLocalCmd = null
        const summaryText = sanitizeText(extractTextContent(msg.content)).trim()
        messages.push(
          buildCompactedMessage({
            id: `claude:${sessionId}:L${entry.lineNumber}`,
            sessionId,
            summary: summaryText,
            createdAt,
          }),
        )
        continue
      }
      const content = msg.content
      const textParts: string[] = []
      const rawNotificationTexts: string[] = []
      const toolUseResult = asRecord(entry.raw.toolUseResult)
      const trStatus =
        typeof toolUseResult?.status === 'string' ? toolUseResult.status : ''
      const trAsync =
        toolUseResult?.isAsync === true || trStatus === 'async_launched'

      if (typeof content === 'string') {
        if (content.includes('<task-notification>')) {
          rawNotificationTexts.push(content)
        }
        const parsedCmd = extractClaudeCommandXml(content)
        if (parsedCmd.matched) {
          emitOrMergeLocalCommand(parsedCmd, entry.lineNumber, createdAt)
          if (parsedCmd.remainingText) {
            const cleaned = formatHcText(sanitizeText(parsedCmd.remainingText))
            if (cleaned.trim()) textParts.push(cleaned)
          }
        } else {
          const cleaned = formatHcText(sanitizeText(content))
          if (cleaned.trim()) textParts.push(cleaned)
        }
      } else if (Array.isArray(content)) {
        for (const item of content) {
          const block = asRecord(item)
          if (!block) continue
          if (block.type === 'tool_result') {
            const toolId =
              typeof block.tool_use_id === 'string' ? block.tool_use_id : ''
            const rawOutput = extractTextContent(block.content)
            const isError = block.is_error === true
            const target = pendingTools.settle(toolId, {
              output: rawOutput,
              isError,
            })
            if (!target) continue
            if (!rawOutput && target.name === 'Bash') {
              const scripted = extractScriptedBashFallback(
                content,
                toolUseResult,
              )
              if (scripted) {
                target.output = sanitizeToolOutput(scripted)
              }
            }
            const isAsyncSubagent =
              !target.isError &&
              (target.name === 'Agent' || target.name === 'Task') &&
              (trAsync || backgroundIntentIds.has(toolId))
            if (isAsyncSubagent) {
              target.background = true
              target.status = 'running'
              const agentId =
                AGENT_ID_TEXT_RE.exec(rawOutput)?.[1]?.trim() ||
                (typeof toolUseResult?.agentId === 'string' &&
                  toolUseResult.agentId.trim()) ||
                ''
              if (!runningBgTools.has(toolId)) runningBgOrder.push(toolId)
              runningBgTools.set(toolId, { call: target, agentId })
            }
          } else if (block.type === 'text' && typeof block.text === 'string') {
            if (block.text.includes('<task-notification>')) {
              rawNotificationTexts.push(block.text)
            }
            const parsedCmd = extractClaudeCommandXml(block.text)
            if (parsedCmd.matched) {
              emitOrMergeLocalCommand(parsedCmd, entry.lineNumber, createdAt)
              if (parsedCmd.remainingText) {
                const cleaned = formatHcText(
                  sanitizeText(parsedCmd.remainingText),
                )
                if (cleaned.trim()) textParts.push(cleaned)
              }
            } else {
              const cleaned = formatHcText(sanitizeText(block.text))
              if (cleaned.trim()) textParts.push(cleaned)
            }
          }
        }
      }

      if (rawNotificationTexts.length > 0) {
        settleClaudeTaskNotification(
          rawNotificationTexts.join('\n'),
          runningBgTools,
          runningBgOrder,
        )
      }

      const text = textParts.join('\n\n')
      if (text.trim()) {
        pendingLocalCmd = null
        messages.push({
          id: `claude:${sessionId}:L${entry.lineNumber}`,
          sessionId,
          role: 'user',
          text,
          createdAt,
        })
      }
    }
  }

  const draftSet = new Set(assistantByApiId.values())
  const emptyIds = new Set<string>()
  for (const draft of draftSet) {
    if (!hasAssistantBody(draft)) emptyIds.add(draft.message.id)
  }
  const filtered = messages.filter((message) => {
    if (emptyIds.has(message.id)) return false
    if (message.role === 'assistant') {
      return hasAssistantMessageBody(message)
    }
    return true
  })

  return {
    messages: filtered,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(contextUsage ? { contextUsage } : {}),
  }
}
