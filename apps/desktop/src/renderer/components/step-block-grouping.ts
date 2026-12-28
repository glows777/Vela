/**
 * Completed-turn block splitting, process metrics, collapsed tool-result image
 * collection, and split native-reply part grouping for `MessageView`.
 */

import type {
  Message,
  MessageToolCall,
  ReplyBlock,
} from '../../shared/bridge.ts'
import type { CanonicalTurnSegment } from '../../shared/herdr-canonical.ts'
import { isInteractiveQuestionToolName } from '../../shared/herdr-projectors/turn-merge.ts'
import {
  type HerdrLocalizedSummary,
  pickLocalizedStepSummary,
} from '../../shared/herdr-step-summary.ts'
import type { SupportedLocale } from '../../shared/i18n/index.ts'
import type { OutputImage } from '../../shared/images.ts'

export type StepGroupSummaryMeta = {
  segmentKey?: string
  localizedSummary?: HerdrLocalizedSummary
}

/** Extracts the primary settled step-group fingerprint & cached summary from host-projected turn segments. */
export function findTurnStepGroupMeta(
  segments: readonly CanonicalTurnSegment[] | undefined,
): StepGroupSummaryMeta | undefined {
  if (!segments?.length) return undefined
  for (const seg of segments) {
    if (seg.kind !== 'steps') continue
    if (seg.group.segmentKey || seg.group.localizedSummary) {
      return {
        ...(seg.group.segmentKey ? { segmentKey: seg.group.segmentKey } : {}),
        ...(seg.group.localizedSummary
          ? { localizedSummary: seg.group.localizedSummary }
          : {}),
      }
    }
  }
  return undefined
}

/**
 * Resolves a localized 1-line LLM summary ONLY for settled collapsed step groups
 * (`!live && isCollapsedRollup`), returning `null` to keep deterministic labels when absent.
 */
export function resolveSettledStepSummaryLabel(opts: {
  meta?: StepGroupSummaryMeta
  summaryMap?: ReadonlyMap<string, HerdrLocalizedSummary>
  locale: SupportedLocale
  live: boolean
  isCollapsedRollup: boolean
}): string | null {
  if (opts.live || !opts.isCollapsedRollup || !opts.meta) return null
  const fromLiveMap = opts.meta.segmentKey
    ? opts.summaryMap?.get(opts.meta.segmentKey)
    : undefined
  const summary = fromLiveMap ?? opts.meta.localizedSummary
  return pickLocalizedStepSummary(summary, opts.locale)
}

export type CollapsedStepImage = {
  key: string
  sessionId: string
  image: OutputImage
}

/** Collects tool-result and inline process images to preview beneath a collapsed settled step run. */
export function collectCollapsedStepImages(
  sessionId: string,
  processBlocks: readonly ReplyBlock[],
  tools: ReadonlyMap<string, MessageToolCall>,
): CollapsedStepImage[] {
  const out: CollapsedStepImage[] = []
  const seen = new Set<string>()
  const push = (key: string, image: OutputImage) => {
    if (seen.has(key)) return
    seen.add(key)
    out.push({ key, sessionId, image })
  }
  for (const block of processBlocks) {
    if (block.type === 'tool') {
      const tool = tools.get(block.id)
      for (const res of tool?.resultBlocks ?? []) {
        if (res.type === 'image') {
          push(`tool:${block.id}:${res.index}`, res.image)
        }
      }
    } else if (block.type === 'image') {
      push(`block:${block.index}:${block.image.name}`, block.image)
    }
  }
  return out
}

export type ProcessStepMetrics = {
  stepTools: MessageToolCall[]
  failedCount: number
  summedDuration: number
  hasToolDuration: boolean
  hasCommentary: boolean
  nonEmptyThinkingCount: number
  hasRunningTool: boolean
  hasBashRunning: boolean
  nonTodoToolCount: number
}

/** Collects display metrics for a unified flat `ActivityStepBlock` from process blocks. */
export function collectProcessStepMetrics(
  processBlocks: readonly ReplyBlock[],
  tools: ReadonlyMap<string, MessageToolCall>,
  treatAllTextAsCommentary: boolean,
): ProcessStepMetrics {
  const stepTools: MessageToolCall[] = []
  let failedCount = 0
  let summedDuration = 0
  let hasToolDuration = false
  let hasCommentary = false
  let nonEmptyThinkingCount = 0
  let hasRunningTool = false
  let hasBashRunning = false
  let nonTodoToolCount = 0

  for (const block of processBlocks) {
    if (block.type === 'tool') {
      const tool = tools.get(block.id)
      if (!tool) continue
      stepTools.push(tool)
      if (tool.status === 'error' || tool.isError) failedCount++
      if (tool.status === 'running' || tool.status === 'pending') {
        hasRunningTool = true
        const lower = tool.name.toLowerCase()
        if (
          tool.status === 'running' &&
          (lower === 'bash' ||
            lower === 'commandexecution' ||
            lower === 'run_command')
        ) {
          hasBashRunning = true
        }
      }
      if (
        !isInteractiveQuestionToolName(tool.name) &&
        (tool.name !== 'todo' || tool.isError || tool.status === 'error')
      ) {
        nonTodoToolCount++
      }
      if (tool.durationMs !== undefined && Number.isFinite(tool.durationMs)) {
        summedDuration += tool.durationMs
        hasToolDuration = true
      }
    } else if (block.type === 'thinking' && block.text.trim()) {
      nonEmptyThinkingCount++
    } else if (block.type === 'text' && block.text.trim()) {
      if (treatAllTextAsCommentary || block.commentary) hasCommentary = true
    }
  }

  return {
    stepTools,
    failedCount,
    summedDuration,
    hasToolDuration,
    hasCommentary,
    nonEmptyThinkingCount,
    hasRunningTool,
    hasBashRunning,
    nonTodoToolCount,
  }
}

export type CompletedSplit = {
  shouldRollup: boolean
  processBlocks: ReplyBlock[]
  answerBlocks: ReplyBlock[]
}

function isInteractiveQuestionBlock(
  block: ReplyBlock,
  tools?: ReadonlyMap<string, MessageToolCall>,
): boolean {
  return (
    block.type === 'tool' &&
    Boolean(tools && isInteractiveQuestionToolName(tools.get(block.id)?.name))
  )
}

function trailingAnswerStart(
  blocks: readonly ReplyBlock[],
  tools?: ReadonlyMap<string, MessageToolCall>,
): number {
  let split = blocks.length
  while (split > 0) {
    const prev = blocks[split - 1]!
    if (
      prev.type === 'image' ||
      (prev.type === 'text' && (!prev.commentary || !prev.text.trim())) ||
      isInteractiveQuestionBlock(prev, tools)
    ) {
      split--
    } else {
      break
    }
  }
  return split
}

/**
 * Splits a completed turn's chronological blocks into intermediate process
 * (thinking, commentary, and tool waves) vs. the trailing final answer
 * (including any trailing interactive user-question tool boundary such as
 * `AskUserQuestion` and its preceding explanatory prose).
 *
 * Returns `shouldRollup: false` when there is no final answer (e.g. interrupted
 * or error-only turn) or when the only process is a single thinking block with
 * no tools/commentary (ThinkingBlock already renders as a single quiet line).
 */
export function splitCompletedBlocks(
  blocks: readonly ReplyBlock[],
  tools?: ReadonlyMap<string, MessageToolCall>,
): CompletedSplit {
  if (blocks.length === 0) {
    return { shouldRollup: false, processBlocks: [], answerBlocks: [] }
  }
  const split = trailingAnswerStart(blocks, tools)
  const processBlocks = blocks.slice(0, split)
  const answerBlocks = blocks.slice(split)

  const hasAnswer = answerBlocks.some(
    (b) =>
      b.type === 'image' ||
      (b.type === 'text' && b.text.trim().length > 0) ||
      isInteractiveQuestionBlock(b, tools),
  )
  if (!hasAnswer || processBlocks.length === 0) {
    return {
      shouldRollup: false,
      processBlocks: [],
      answerBlocks: [...blocks],
    }
  }

  const hasTool = processBlocks.some((b) => b.type === 'tool')
  const hasCommentary = processBlocks.some(
    (b) => b.type === 'text' && b.text.trim().length > 0,
  )
  const nonEmptyThinking = processBlocks.filter(
    (b) => b.type === 'thinking' && b.text.trim().length > 0,
  ).length

  const shouldRollup = hasTool || hasCommentary || nonEmptyThinking > 1
  if (!shouldRollup) {
    return {
      shouldRollup: false,
      processBlocks: [],
      answerBlocks: [...blocks],
    }
  }

  return { shouldRollup: true, processBlocks, answerBlocks }
}

/** Builds chronological ReplyBlocks for a message, placing any unplaced tools before the answer. */
export function resolveMessageBlocks(
  message: Pick<Message, 'text' | 'thinking' | 'tools' | 'blocks'>,
): ReplyBlock[] {
  const tools = new Map(message.tools?.map((t) => [t.id, t]))
  const blocks: ReplyBlock[] = message.blocks?.length ? [...message.blocks] : []
  if (!blocks.length) {
    if (message.thinking)
      blocks.push({ type: 'thinking', text: message.thinking })
    if (message.text) blocks.push({ type: 'text', text: message.text })
  }
  const placed = new Set(
    blocks.flatMap((b) => (b.type === 'tool' ? [b.id] : [])),
  )
  const remaining = [...tools.keys()].filter((id) => !placed.has(id))
  const answer = blocks.findIndex(
    (b) => b.type === 'image' || (b.type === 'text' && !b.commentary),
  )
  blocks.splice(
    answer < 0 ? blocks.length : answer,
    0,
    ...remaining.map((id) => ({ type: 'tool' as const, id })),
  )
  return blocks
}

export type PartSegment =
  | {
      kind: 'rollup'
      processParts: Message[]
      answerPart: Message
      answerProcessBlocks: ReplyBlock[]
      answerBlocks: ReplyBlock[]
      durationMs?: number
      toolCount: number
      failedCount: number
      hasCommentary: boolean
      hasThinking: boolean
      tools: MessageToolCall[]
      collapsedImages: CollapsedStepImage[]
    }
  | {
      kind: 'plain'
      part: Message
    }

function finiteDuration(ms: number | undefined): number | undefined {
  return ms !== undefined && Number.isFinite(ms) && ms >= 0 ? ms : undefined
}

function summarizeProcessMetrics(
  parts: readonly Message[],
  extraBlocks: readonly ReplyBlock[],
  extraTools: ReadonlyMap<string, MessageToolCall>,
  answerPart: Message,
) {
  let toolCount = 0
  let failedCount = 0
  let totalDuration = 0
  let hasDuration = false
  let hasCommentary = false
  let hasThinking = false
  const collectedTools: MessageToolCall[] = []
  const collapsedImages: CollapsedStepImage[] = []
  const seenImgKeys = new Set<string>()

  const pushImages = (imgs: readonly CollapsedStepImage[]) => {
    for (const img of imgs) {
      if (seenImgKeys.has(img.key)) continue
      seenImgKeys.add(img.key)
      collapsedImages.push(img)
    }
  }

  const visit = (
    sessionId: string,
    blocks: readonly ReplyBlock[],
    tools: ReadonlyMap<string, MessageToolCall>,
  ) => {
    let toolDuration = 0
    let hasToolDuration = false
    for (const block of blocks) {
      if (block.type === 'tool') {
        const tool = tools.get(block.id)
        if (tool) {
          toolCount++
          collectedTools.push(tool)
          if (tool.status === 'error' || tool.isError) failedCount++
          const dur = finiteDuration(tool.durationMs)
          if (dur !== undefined) {
            toolDuration += dur
            hasToolDuration = true
          }
        }
      } else if (block.type === 'thinking' && block.text.trim()) {
        hasThinking = true
      } else if (block.type === 'text' && block.text.trim()) {
        hasCommentary = true
      }
    }
    pushImages(collectCollapsedStepImages(sessionId, blocks, tools))
    return hasToolDuration ? toolDuration : undefined
  }

  const addDuration = (ms: number | undefined) => {
    if (ms !== undefined) {
      totalDuration += ms
      hasDuration = true
    }
  }

  for (const part of parts) {
    const toolDur = visit(
      part.sessionId,
      resolveMessageBlocks(part),
      new Map(part.tools?.map((t) => [t.id, t])),
    )
    addDuration(finiteDuration(part.durationMs) ?? toolDur)
  }
  const extraToolDur = visit(answerPart.sessionId, extraBlocks, extraTools)
  addDuration(finiteDuration(answerPart.durationMs) ?? extraToolDur)

  return {
    toolCount,
    failedCount,
    hasCommentary,
    hasThinking,
    tools: collectedTools,
    collapsedImages,
    durationMs: hasDuration ? totalDuration : undefined,
  }
}

/**
 * Groups split native-reply parts so intermediate process receipts (commentary,
 * thinking, tools) fold once at the completed answer boundary while preserving
 * each part's identity and keeping incomplete or answerless tails inspectable.
 */
export function groupCompletedParts(parts: readonly Message[]): PartSegment[] {
  const hasActiveTool = parts.some((p) =>
    p.tools?.some((t) => t.status === 'running' || t.status === 'pending'),
  )
  const hasNative = parts.some((p) => p.nativePart)
  const isIncomplete = hasNative && !parts.at(-1)?.nativePart?.final
  if (hasActiveTool || isIncomplete) {
    return parts.map((part) => ({ kind: 'plain', part }))
  }

  const segments: PartSegment[] = []
  let pending: Message[] = []

  for (const part of parts) {
    const partTools = new Map(part.tools?.map((t) => [t.id, t]))
    const blocks = resolveMessageBlocks(part)
    const split = splitCompletedBlocks(blocks, partTools)
    const answerStart = trailingAnswerStart(blocks, partTools)
    const hasTrailingAnswer = blocks
      .slice(answerStart)
      .some(
        (b) =>
          b.type === 'image' ||
          (b.type === 'text' && b.text.trim().length > 0) ||
          isInteractiveQuestionBlock(b, partTools),
      )

    if (!hasTrailingAnswer) {
      pending.push(part)
      continue
    }

    if (pending.length > 0 || split.shouldRollup) {
      const answerProcessBlocks = split.shouldRollup ? split.processBlocks : []
      const answerBlocks = split.shouldRollup ? split.answerBlocks : blocks
      const metrics = summarizeProcessMetrics(
        pending,
        answerProcessBlocks,
        new Map(part.tools?.map((t) => [t.id, t])),
        part,
      )
      segments.push({
        kind: 'rollup',
        processParts: pending,
        answerPart: part,
        answerProcessBlocks,
        answerBlocks,
        durationMs: metrics.durationMs,
        toolCount: metrics.toolCount,
        failedCount: metrics.failedCount,
        hasCommentary: metrics.hasCommentary,
        hasThinking: metrics.hasThinking,
        tools: metrics.tools,
        collapsedImages: metrics.collapsedImages,
      })
      pending = []
      continue
    }

    segments.push({ kind: 'plain', part })
  }

  for (const leftover of pending) {
    segments.push({ kind: 'plain', part: leftover })
  }

  return segments
}
