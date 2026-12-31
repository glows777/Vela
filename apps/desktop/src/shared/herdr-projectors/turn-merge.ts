/**
 * Host-canonical assistant turn merger and segment projector shared by Host and Renderer.
 * Owns `#1074` final-answer sealing, multi-step tool/thought/commentary collapsing,
 * and flat `steps` / `markdown` / `image` segment projection for Desktop and VelaMobile.
 */

import type { Message, MessageToolCall, ReplyBlock } from '../bridge.ts'
import {
  collectTurnTools,
  type ProjectMessageDisplayOptions,
  projectMessageDisplayTurn,
} from '../display-projection/index.ts'
import type { HerdrTranscriptState } from '../herdr.ts'
import { transcriptChatBusyUntilMs } from '../herdr-approval-scroll.ts'
import { parseAskCardData } from '../herdr-ask-card.ts'
import type {
  CanonicalAskCard,
  CanonicalStepItem,
  CanonicalSystemNotice,
  CanonicalTurn,
  CanonicalTurnSegment,
  CanonicalTurnStepGroup,
} from '../herdr-canonical.ts'
import { parseCompactedMessage } from '../herdr-compaction.ts'
import { parseSlashEchoMessage } from '../herdr-slash-echo.ts'
import { extractTranscriptSubagents } from '../herdr-subagent-projection.ts'
import { projectCanonicalTurnChanges } from '../turn-changes.ts'

export type CanonicalDisplayMessage = Message & {
  mergedMessageIds?: string[]
}

function toolStatusRank(status: MessageToolCall['status']): number {
  switch (status) {
    case 'pending':
      return 0
    case 'running':
      return 1
    case 'done':
    case 'error':
      return 2
  }
}

function stepHasNonEmptyText(msg: Message): boolean {
  if (msg.blocks?.length) {
    return msg.blocks.some(
      (block) => block.type === 'text' && Boolean(block.text.trim()),
    )
  }
  return Boolean(msg.text.trim())
}

function stepHasNonEmptyThinking(msg: Message): boolean {
  if (msg.blocks?.length) {
    return msg.blocks.some(
      (block) => block.type === 'thinking' && Boolean(block.text.trim()),
    )
  }
  return Boolean(msg.thinking?.trim())
}

function collectStepToolIds(msg: Message, out: Set<string>): void {
  for (const block of msg.blocks ?? []) {
    if (block.type === 'tool') out.add(block.id)
  }
  for (const tool of msg.tools ?? []) {
    out.add(tool.id)
  }
}

function stepHasUnseenTool(
  msg: Message,
  seenToolIds: ReadonlySet<string>,
): boolean {
  for (const block of msg.blocks ?? []) {
    if (block.type === 'tool' && !seenToolIds.has(block.id)) return true
  }
  for (const tool of msg.tools ?? []) {
    if (!seenToolIds.has(tool.id)) return true
  }
  return false
}

function isPureTrailingReceipt(
  msg: Message,
  seenToolIds: ReadonlySet<string>,
): boolean {
  return (
    !stepHasNonEmptyText(msg) &&
    !stepHasNonEmptyThinking(msg) &&
    !stepHasUnseenTool(msg, seenToolIds)
  )
}

const INTERACTIVE_QUESTION_TOOL_NAMES = new Set([
  'AskUserQuestion',
  'ask_user_question',
  'ask_question',
  'ask',
])

/** True when `name` is an interactive user-question tool that pauses for a human answer. */
export function isInteractiveQuestionToolName(
  name: string | undefined,
): boolean {
  return Boolean(name && INTERACTIVE_QUESTION_TOOL_NAMES.has(name))
}

function endsWithInteractiveQuestion(msg: Message): boolean {
  const tools = new Map(msg.tools?.map((t) => [t.id, t]))
  if (msg.blocks?.length) {
    for (let idx = msg.blocks.length - 1; idx >= 0; idx--) {
      const block = msg.blocks[idx]!
      if (block.type === 'image') continue
      if (block.type === 'text' && !block.text.trim()) continue
      return (
        block.type === 'tool' &&
        isInteractiveQuestionToolName(tools.get(block.id)?.name)
      )
    }
    return false
  }
  const lastTool = msg.tools?.at(-1)
  return Boolean(
    lastTool &&
      isInteractiveQuestionToolName(lastTool.name) &&
      !msg.text.trim(),
  )
}

function endsWithFinalAnswer(msg: Message): boolean {
  if (msg.blocks?.length) {
    for (let idx = msg.blocks.length - 1; idx >= 0; idx--) {
      const block = msg.blocks[idx]!
      if (block.type === 'image') continue
      if (block.type === 'text') {
        if (!block.text.trim()) continue
        return block.commentary !== true
      }
      return false
    }
    return false
  }
  return !msg.tools?.length && Boolean(msg.text.trim())
}

function endsWithTurnSeal(msg: Message): boolean {
  return endsWithFinalAnswer(msg) || endsWithInteractiveQuestion(msg)
}

function blocksOfMessage(
  msg: Message,
  treatTextAsCommentary: boolean,
): ReplyBlock[] {
  if (msg.blocks?.length) {
    return treatTextAsCommentary
      ? msg.blocks.map((block) =>
          block.type === 'text' ? { ...block, commentary: true } : block,
        )
      : [...msg.blocks]
  }
  const out: ReplyBlock[] = []
  if (msg.thinking?.trim()) {
    out.push({ type: 'thinking', text: msg.thinking })
  }
  if (msg.text.trim() && treatTextAsCommentary) {
    out.push({ type: 'text', text: msg.text, commentary: true })
  }
  if (msg.tools?.length) {
    const seenToolIds = new Set<string>()
    for (const tool of msg.tools) {
      if (seenToolIds.has(tool.id)) continue
      seenToolIds.add(tool.id)
      out.push({ type: 'tool', id: tool.id })
    }
  }
  if (msg.text.trim() && !treatTextAsCommentary) {
    out.push({ type: 'text', text: msg.text })
  }
  return out
}

function mergeSpanDuration(
  span: readonly Message[],
  spanDuration: number | undefined,
): number | undefined {
  let sum = 0
  let count = 0
  for (const msg of span) {
    if (
      msg.durationMs !== undefined &&
      Number.isFinite(msg.durationMs) &&
      msg.durationMs >= 0
    ) {
      sum += msg.durationMs
      count++
    }
  }
  if (count === span.length) return sum
  if (count > 0 && spanDuration !== undefined) {
    return Math.max(sum, spanDuration)
  }
  return count > 0 ? sum : spanDuration
}

function mergeToolCallEntry(
  existing: MessageToolCall,
  incoming: MessageToolCall,
): MessageToolCall {
  if (toolStatusRank(incoming.status) > toolStatusRank(existing.status)) {
    const input = incoming.input ?? existing.input
    const resultBlocks = incoming.resultBlocks ?? existing.resultBlocks
    return {
      ...existing,
      ...incoming,
      ...(input !== undefined ? { input } : {}),
      ...(resultBlocks !== undefined ? { resultBlocks } : {}),
    }
  }
  const patchInput =
    existing.input === undefined && incoming.input !== undefined
  const patchBlocks =
    existing.resultBlocks === undefined && incoming.resultBlocks !== undefined
  if (!patchInput && !patchBlocks) return existing
  return {
    ...existing,
    ...(patchInput ? { input: incoming.input } : {}),
    ...(patchBlocks ? { resultBlocks: incoming.resultBlocks } : {}),
  }
}

function mergeAssistantSpan(span: readonly Message[]): CanonicalDisplayMessage {
  const first = span[0]!
  const last = span.at(-1)!

  const toolIndex = new Map<string, number>()
  const tools: MessageToolCall[] = []
  for (const msg of span) {
    for (const tool of msg.tools ?? []) {
      const existingIdx = toolIndex.get(tool.id)
      if (existingIdx !== undefined) {
        tools[existingIdx] = mergeToolCallEntry(tools[existingIdx]!, tool)
      } else {
        toolIndex.set(tool.id, tools.length)
        tools.push(tool)
      }
    }
  }

  const seenToolIds = new Set<string>()
  const stepHasNewTool = span.map((msg) => {
    let added = false
    for (const block of msg.blocks ?? []) {
      if (block.type === 'tool' && !seenToolIds.has(block.id)) {
        seenToolIds.add(block.id)
        added = true
      }
    }
    for (const tool of msg.tools ?? []) {
      if (!seenToolIds.has(tool.id)) {
        seenToolIds.add(tool.id)
        added = true
      }
    }
    return added
  })

  const hasLaterTextOrTool = new Array<boolean>(span.length).fill(false)
  let seenLater = false
  for (let idx = span.length - 1; idx >= 0; idx--) {
    hasLaterTextOrTool[idx] = seenLater
    if (stepHasNonEmptyText(span[idx]!) || stepHasNewTool[idx]) {
      seenLater = true
    }
  }

  let nextImageIndex = 0
  const seenToolBlocks = new Set<string>()
  const blocks: ReplyBlock[] = []
  for (let idx = 0; idx < span.length; idx++) {
    const stepBlocks = blocksOfMessage(span[idx]!, hasLaterTextOrTool[idx]!)
    for (const block of stepBlocks) {
      if (block.type === 'tool') {
        if (seenToolBlocks.has(block.id)) continue
        seenToolBlocks.add(block.id)
        blocks.push(block)
      } else if (block.type === 'image') {
        blocks.push({ ...block, index: nextImageIndex })
        nextImageIndex++
      } else {
        blocks.push(block)
      }
    }
  }

  let finalText = ''
  for (let idx = span.length - 1; idx >= 0; idx--) {
    const candidate = span[idx]!.text
    if (candidate.trim()) {
      finalText = candidate
      break
    }
  }

  const thinking = span
    .map((msg) => msg.thinking)
    .filter((t): t is string => Boolean(t?.trim()))
    .join('\n\n')

  const createdAt =
    first.createdAt || span.find((msg) => msg.createdAt)?.createdAt || ''
  const lastCreatedAt =
    last.createdAt ||
    [...span].reverse().find((msg) => msg.createdAt)?.createdAt ||
    ''
  const startMs = Date.parse(createdAt)
  const endMs = Date.parse(lastCreatedAt)
  const spanDuration =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
      ? endMs - startMs
      : undefined
  const durationMs = mergeSpanDuration(span, spanDuration)

  const {
    blocks: _blocks,
    thinking: _thinking,
    tools: _tools,
    durationMs: _durationMs,
    ...base
  } = first

  return {
    ...base,
    createdAt,
    text: finalText,
    mergedMessageIds: span.map((msg) => msg.id),
    ...(blocks.length > 0 ? { blocks } : {}),
    ...(thinking ? { thinking } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
}

export function mergeCanonicalDisplayMessages(
  messages: readonly Message[],
): CanonicalDisplayMessage[] {
  const result: CanonicalDisplayMessage[] = []
  let i = 0
  while (i < messages.length) {
    const first = messages[i]!
    if (first.role !== 'assistant') {
      result.push(first)
      i++
      continue
    }
    const seenToolIds = new Set<string>()
    collectStepToolIds(first, seenToolIds)
    let j = i + 1
    let sealed = endsWithTurnSeal(first)
    while (j < messages.length && messages[j]!.role === 'assistant') {
      const candidate = messages[j]!
      if (sealed && !isPureTrailingReceipt(candidate, seenToolIds)) {
        break
      }
      collectStepToolIds(candidate, seenToolIds)
      if (!sealed && endsWithTurnSeal(candidate)) {
        sealed = true
      }
      j++
    }
    if (j - i === 1) {
      result.push(first)
    } else {
      result.push(mergeAssistantSpan(messages.slice(i, j)))
    }
    i = j
  }
  return result
}

function buildStepGroup(
  id: string,
  items: CanonicalStepItem[],
): CanonicalTurnStepGroup {
  let thoughtCount = 0
  let commandCount = 0
  let runningCount = 0
  let errorCount = 0
  const askCards: CanonicalAskCard[] = []
  for (const item of items) {
    if (item.kind === 'thought' || item.kind === 'commentary') {
      thoughtCount++
    } else {
      commandCount++
      if (item.tool.status === 'running' || item.tool.status === 'pending') {
        runningCount++
      } else if (item.tool.status === 'error' || item.tool.isError) {
        errorCount++
      }
      const parsedAsk = parseAskCardData(item.tool)
      if (parsedAsk) {
        askCards.push({
          id: item.tool.id,
          toolName: item.tool.name,
          ...parsedAsk,
        })
      }
    }
  }
  const parts: string[] = []
  if (thoughtCount > 0) {
    parts.push(thoughtCount === 1 ? 'Thought' : `${thoughtCount} thoughts`)
  }
  if (commandCount > 0) {
    parts.push(commandCount === 1 ? '1 command' : `${commandCount} commands`)
  }
  return {
    id,
    items,
    thoughtCount,
    commandCount,
    runningCount,
    errorCount,
    summaryLabel: parts.length ? parts.join(' · ') : 'Steps',
    ...(askCards.length > 0 ? { askCards } : {}),
  }
}

function projectCanonicalTurnSegments(msg: Message): CanonicalTurnSegment[] {
  const blocks = blocksOfMessage(msg, false)
  const toolMap = new Map<string, MessageToolCall>()
  for (const tool of msg.tools ?? []) {
    const existing = toolMap.get(tool.id)
    toolMap.set(tool.id, existing ? mergeToolCallEntry(existing, tool) : tool)
  }

  const out: CanonicalTurnSegment[] = []
  let pendingSteps: CanonicalStepItem[] = []
  const seenToolBlockIds = new Set<string>()
  let segCounter = 0

  const flushSteps = () => {
    if (pendingSteps.length === 0) return
    out.push({
      kind: 'steps',
      id: `${msg.id}:steps:${segCounter}`,
      group: buildStepGroup(`${msg.id}:steps:${segCounter}`, pendingSteps),
    })
    segCounter++
    pendingSteps = []
  }

  for (let idx = 0; idx < blocks.length; idx++) {
    const block = blocks[idx]!
    if (block.type === 'thinking') {
      const trimmed = block.text.trim()
      if (trimmed) {
        pendingSteps.push({
          kind: 'thought',
          id: `${msg.id}:th:${idx}`,
          text: trimmed,
        })
      }
    } else if (block.type === 'text') {
      const trimmed = block.text.trim()
      if (!trimmed) continue
      if (block.commentary) {
        pendingSteps.push({
          kind: 'commentary',
          id: `${msg.id}:cm:${idx}`,
          text: trimmed,
        })
      } else {
        flushSteps()
        out.push({
          kind: 'markdown',
          id: `${msg.id}:md:${segCounter}`,
          text: block.text,
        })
        segCounter++
      }
    } else if (block.type === 'tool') {
      if (!seenToolBlockIds.has(block.id)) {
        seenToolBlockIds.add(block.id)
        const call = toolMap.get(block.id)
        if (call) {
          pendingSteps.push({
            kind: 'tool',
            id: `tool:${call.id}`,
            tool: call,
          })
        }
      }
    } else if (block.type === 'image') {
      flushSteps()
      out.push({
        kind: 'image',
        id: `${msg.id}:img:${block.index}:${segCounter}`,
        image: block.image,
      })
      segCounter++
    }
  }
  flushSteps()

  if (out.length === 0 && msg.text.trim()) {
    out.push({
      kind: 'markdown',
      id: `${msg.id}:md:0`,
      text: msg.text,
    })
  }
  return out
}

function projectSystemNotice(msg: Message): CanonicalSystemNotice | undefined {
  if (msg.role !== 'system') return undefined
  const compacted = parseCompactedMessage(msg)
  if (compacted) {
    return { kind: 'compacted', summary: compacted.summary }
  }
  const echo = parseSlashEchoMessage(msg)
  if (echo) {
    return {
      kind: 'command_echo',
      command: echo.command,
      output: echo.output,
      isEphemeral: echo.ephemeral !== false,
    }
  }
  return undefined
}

export function projectCanonicalTurns(
  messages: readonly Message[],
  options?: ProjectMessageDisplayOptions,
): CanonicalTurn[] {
  return mergeCanonicalDisplayMessages(messages).map((msg) => {
    const segments =
      msg.role === 'assistant' ? projectCanonicalTurnSegments(msg) : []
    const display = projectMessageDisplayTurn(msg, segments, options)
    const turnChanges =
      msg.role === 'assistant'
        ? projectCanonicalTurnChanges(
            collectTurnTools(msg, segments),
            options?.workspaceCwd,
          )
        : undefined
    const systemNotice = projectSystemNotice(msg)
    return {
      id: msg.id,
      message: msg,
      mergedMessageIds: msg.mergedMessageIds ?? [msg.id],
      segments,
      ...(display.displayText !== undefined
        ? { displayText: display.displayText }
        : {}),
      ...(display.displaySegments !== undefined
        ? { displaySegments: display.displaySegments }
        : {}),
      plainPreview: display.plainPreview,
      ...(turnChanges ? { turnChanges } : {}),
      ...(systemNotice ? { systemNotice } : {}),
    }
  })
}

export function withCanonicalTurns(
  state: HerdrTranscriptState<Message>,
  options?: ProjectMessageDisplayOptions,
): HerdrTranscriptState<Message> {
  const canonicalTurns = projectCanonicalTurns(state.messages, options)
  const chatBusyUntilMs = transcriptChatBusyUntilMs(state.messages)
  const subagents = extractTranscriptSubagents(
    canonicalTurns.map((turn) => turn.message),
  )
  return {
    ...state,
    canonicalTurns,
    ...(chatBusyUntilMs !== undefined ? { chatBusyUntilMs } : {}),
    ...(subagents.length > 0 ? { subagents } : {}),
  }
}
