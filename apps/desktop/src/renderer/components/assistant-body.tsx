import { memo, type ReactNode } from 'react'
import type { Message, ReplyBlock } from '../../shared/bridge.ts'
import type { CanonicalDisplaySegment } from '../../shared/display-projection/types.ts'
import { useI18n } from '../i18n.tsx'
import {
  hasProjectInlineSegment,
  useProjectInlineContext,
} from '../projects/project-inline-context.tsx'
import {
  canRenderDisplaySegments,
  DisplaySegmentsView,
  hasVisibleDisplaySegment,
} from './display-segments-view.tsx'
import { TranscriptImage } from './image-preview.tsx'
import { useStepSummaryMap } from './step-summary-context.ts'
import { ReplyText } from './streaming-markdown.tsx'
import { ThinkingBlock } from './thinking-block.tsx'
import { LIVE_THINKING_BLOCK } from './thinking-state.ts'
import { ToolCard } from './tool-card.tsx'
import { ActivityStepBlock } from './tool-group.tsx'
import { styles as stepStyles } from './tool-group-styles.ts'
import {
  collectCollapsedStepImages,
  collectProcessStepMetrics,
  formatStepBlockLabel,
  pickStepBlockIcon,
  resolveMessageBlocks,
  resolveSettledStepSummaryLabel,
  type StepGroupSummaryMeta,
  splitCompletedBlocks,
} from './tool-summary.ts'

export function advanceBlockCursor(
  list: readonly ReplyBlock[],
  initialPreviousCall = '',
  initialTextOrdinal = 0,
): { previousCall: string; textOrdinal: number } {
  let previousCall = initialPreviousCall
  let textOrdinal = initialTextOrdinal
  for (const block of list) {
    if (block.type === 'tool') {
      previousCall = block.id
      textOrdinal = 0
    } else if (block.type === 'text' && block.text.trim()) {
      textOrdinal++
    }
  }
  return { previousCall, textOrdinal }
}

export const AssistantBody = memo(function AssistantBody({
  message,
  active = false,
  live = false,
  liveAnswer = false,
  suppressRollup = false,
  inStepBlock = false,
  defaultRollupOpen = false,
  activeTodoToolId,
  displaySegments,
  stepGroupMeta,
  initialPreviousCall,
  initialTextOrdinal,
}: {
  message: Pick<
    Message,
    | 'sessionId'
    | 'text'
    | 'thinking'
    | 'tools'
    | 'blocks'
    | 'durationMs'
    | 'runId'
    | 'nativePart'
  > & { id?: string }
  active?: boolean
  live?: boolean
  liveAnswer?: boolean
  suppressRollup?: boolean
  inStepBlock?: boolean
  defaultRollupOpen?: boolean
  activeTodoToolId?: string | null
  displaySegments?: readonly CanonicalDisplaySegment[]
  stepGroupMeta?: StepGroupSummaryMeta
  initialPreviousCall?: string
  initialTextOrdinal?: number
}) {
  const { locale } = useI18n()
  const stepSummaryMap = useStepSummaryMap()
  const projectInlineCtx = useProjectInlineContext()
  const hasProjectCtx = Boolean(projectInlineCtx)
  const useProjectedDisplay = Boolean(
    !inStepBlock &&
      canRenderDisplaySegments(displaySegments) &&
      hasVisibleDisplaySegment(displaySegments, hasProjectCtx),
  )
  const runId = message.runId ?? message.nativePart?.runId
  const tools = new Map(message.tools?.map((t) => [t.id, t]))
  const blocks = resolveMessageBlocks(message)

  const renderBlocks = (
    list: readonly ReplyBlock[],
    opts: {
      isLiveTurn: boolean
      thinkingActive?: boolean
      lastBlockIsTyping: boolean
      flatInStepBlock: boolean
      initialPreviousCall?: string
      initialTextOrdinal?: number
    },
  ): ReactNode[] => {
    const lastThinking = list.findLastIndex((b) => b.type === 'thinking')
    let previousCall = opts.initialPreviousCall ?? ''
    let textOrdinal = opts.initialTextOrdinal ?? 0
    const keys = new Set<string>()
    const nodes: ReactNode[] = []

    for (let i = 0; i < list.length; i++) {
      const block = list[i]!
      if (block.type === 'tool') {
        previousCall = block.id
        textOrdinal = 0
        const tool = tools.get(block.id)
        if (!tool) continue
        nodes.push(
          <ToolCard
            key={`call-${block.id}`}
            tool={tool}
            sessionId={message.sessionId}
            active={
              tool.name === 'todo' && activeTodoToolId !== undefined
                ? tool.id === activeTodoToolId
                : opts.isLiveTurn
            }
          />,
        )
        continue
      }
      if (block.type === 'image') {
        nodes.push(
          <TranscriptImage
            key={`image-${block.index}`}
            sessionId={message.sessionId}
            image={block.image}
          />,
        )
        continue
      }
      if (!block.text.trim()) continue
      const source = JSON.stringify([
        message.sessionId,
        previousCall,
        block.type,
        block.index,
      ])
      const key = keys.has(source) ? `${source}-${i}` : source
      keys.add(source)
      if (block.type === 'thinking') {
        const isThinkingActive =
          (opts.thinkingActive ?? active) &&
          opts.isLiveTurn &&
          i === lastThinking
        const thinkingBlockKey = `th:${previousCall}:${i}`
        if (opts.flatInStepBlock) {
          nodes.push(
            <div
              key={key}
              className={stepStyles.thoughtProse}
              data-step-thought="true"
            >
              <ReplyText
                text={block.text.trim()}
                live={isThinkingActive}
                inLiveTurn={opts.isLiveTurn}
                blockKey={thinkingBlockKey}
                allowMdx={false}
              />
            </div>,
          )
        } else {
          nodes.push(
            <ThinkingBlock
              key={key}
              text={block.text}
              active={isThinkingActive}
              sessionId={message.sessionId}
              blockId={
                i === lastThinking
                  ? (message.id ?? LIVE_THINKING_BLOCK)
                  : `${message.id ?? 'live'}:${i}`
              }
            />,
          )
        }
        continue
      }
      const blockKey = JSON.stringify([previousCall, textOrdinal++])
      nodes.push(
        <ReplyText
          key={key}
          text={block.text}
          index={block.index}
          live={opts.lastBlockIsTyping && i === list.length - 1}
          inLiveTurn={opts.isLiveTurn}
          sessionId={message.sessionId}
          runId={runId}
          messageId={message.id}
          blockKey={blockKey}
        />,
      )
    }
    return nodes
  }

  const renderProjectedSegments = (isLiveAnswer: boolean) =>
    useProjectedDisplay && displaySegments ? (
      <DisplaySegmentsView
        segments={displaySegments}
        sessionId={message.sessionId}
        runId={runId}
        messageId={message.id}
        live={isLiveAnswer}
        inLiveTurn={live || liveAnswer}
      />
    ) : null

  if (inStepBlock || suppressRollup) {
    const hasOnlyTextBlocks = blocks.every((b) => b.type === 'text')
    if (hasOnlyTextBlocks) {
      const projected = renderProjectedSegments(
        (live && !message.id) || liveAnswer,
      )
      if (projected) return projected
    }
    return renderBlocks(blocks, {
      isLiveTurn: live || active || liveAnswer,
      lastBlockIsTyping: (live && !message.id) || liveAnswer,
      flatInStepBlock: inStepBlock,
      initialPreviousCall,
      initialTextOrdinal,
    })
  }

  const split = splitCompletedBlocks(blocks, tools)
  const processBlocks = split.shouldRollup ? split.processBlocks : blocks
  const answerBlocks = split.shouldRollup ? split.answerBlocks : []

  const {
    stepTools,
    failedCount,
    summedDuration,
    hasToolDuration,
    hasCommentary,
    nonEmptyThinkingCount,
    hasRunningTool,
    hasBashRunning,
    nonTodoToolCount,
  } = collectProcessStepMetrics(processBlocks, tools, split.shouldRollup)

  const hasProcessStepWave = split.shouldRollup
    ? true
    : nonTodoToolCount > 0 || hasCommentary || nonEmptyThinkingCount > 1

  if (hasProcessStepWave) {
    const hasThinking = nonEmptyThinkingCount > 0
    const stepLive =
      hasRunningTool || ((live || active) && answerBlocks.length === 0)
    const isAnswerlessSettled = !stepLive && answerBlocks.length === 0
    const hasLiveNonCommentaryReply =
      live &&
      processBlocks.some(
        (b) => b.type === 'text' && !b.commentary && b.text.trim().length > 0,
      )
    const durationMs =
      message.durationMs ?? (hasToolDuration ? summedDuration : undefined)
    const isCollapsedRollup = !stepLive && answerBlocks.length > 0
    const llmSummary = resolveSettledStepSummaryLabel({
      meta: stepGroupMeta,
      summaryMap: stepSummaryMap,
      locale,
      live: stepLive,
      isCollapsedRollup,
    })
    const label =
      llmSummary ??
      formatStepBlockLabel(
        {
          tools: stepTools,
          hasThinking,
          hasCommentary,
          durationMs: stepLive ? undefined : durationMs,
          live: stepLive,
        },
        locale,
      )
    const processCursor = advanceBlockCursor(
      processBlocks,
      initialPreviousCall,
      initialTextOrdinal,
    )
    const itemCount =
      stepTools.length + nonEmptyThinkingCount + (hasCommentary ? 1 : 0)
    const collapsedImages = collectCollapsedStepImages(
      message.sessionId,
      processBlocks,
      tools,
    )

    const hasProcessNonCommentaryText = processBlocks.some(
      (b) => b.type === 'text' && !b.commentary && b.text.trim().length > 0,
    )
    const nonTextAnswerBlocks = answerBlocks.filter(
      (b) => b.type === 'image' || b.type === 'tool',
    )
    const canProjectAnswer =
      useProjectedDisplay &&
      !hasProcessNonCommentaryText &&
      (answerBlocks.length > 0 ||
        (hasProjectCtx && hasProjectInlineSegment(displaySegments))) &&
      (nonTextAnswerBlocks.length === 0 ||
        hasProjectInlineSegment(displaySegments))
    const isAnswerTyping = (live && !message.id) || liveAnswer

    return (
      <>
        <ActivityStepBlock
          key="step-block"
          label={label}
          icon={pickStepBlockIcon(stepTools, hasThinking)}
          live={stepLive}
          failedCount={failedCount}
          defaultOpen={
            defaultRollupOpen ||
            isAnswerlessSettled ||
            hasLiveNonCommentaryReply
          }
          hasBashRunning={hasBashRunning}
          itemCount={itemCount}
          thinkingSessionId={hasThinking ? message.sessionId : undefined}
          collapsedImages={collapsedImages}
          rollup={!stepLive && answerBlocks.length > 0}
        >
          {renderBlocks(processBlocks, {
            isLiveTurn: live || stepLive,
            thinkingActive: stepLive,
            lastBlockIsTyping: false,
            flatInStepBlock: true,
            initialPreviousCall,
            initialTextOrdinal,
          })}
        </ActivityStepBlock>
        {canProjectAnswer ? (
          <>
            {renderProjectedSegments(isAnswerTyping)}
            {nonTextAnswerBlocks.length > 0
              ? renderBlocks(nonTextAnswerBlocks, {
                  isLiveTurn: live || liveAnswer,
                  thinkingActive: false,
                  lastBlockIsTyping: false,
                  flatInStepBlock: false,
                  initialPreviousCall: processCursor.previousCall,
                  initialTextOrdinal: processCursor.textOrdinal,
                })
              : null}
          </>
        ) : answerBlocks.length > 0 ? (
          renderBlocks(answerBlocks, {
            isLiveTurn: live || liveAnswer,
            thinkingActive: false,
            lastBlockIsTyping: isAnswerTyping,
            flatInStepBlock: false,
            initialPreviousCall: processCursor.previousCall,
            initialTextOrdinal: processCursor.textOrdinal,
          })
        ) : null}
      </>
    )
  }

  let seenTextBlock = false
  let hasNonTextAfterText = false
  for (const block of blocks) {
    if (block.type === 'text' && block.text.trim()) {
      seenTextBlock = true
    } else if (
      seenTextBlock &&
      (block.type === 'image' ||
        block.type === 'tool' ||
        (block.type === 'thinking' && block.text.trim().length > 0))
    ) {
      hasNonTextAfterText = true
      break
    }
  }
  if (
    useProjectedDisplay &&
    (!hasNonTextAfterText || hasProjectInlineSegment(displaySegments))
  ) {
    const nonTextBlocks = blocks.filter((b) => b.type !== 'text')
    const projected = renderProjectedSegments(
      (live && !message.id) || liveAnswer,
    )
    if (nonTextBlocks.length === 0) return projected
    return (
      <>
        {renderBlocks(nonTextBlocks, {
          isLiveTurn: live || liveAnswer,
          thinkingActive: live,
          lastBlockIsTyping: false,
          flatInStepBlock: false,
          initialPreviousCall,
          initialTextOrdinal,
        })}
        {projected}
      </>
    )
  }

  return renderBlocks(blocks, {
    isLiveTurn: live || liveAnswer,
    thinkingActive: live,
    lastBlockIsTyping: (live && !message.id) || liveAnswer,
    flatInStepBlock: false,
    initialPreviousCall,
    initialTextOrdinal,
  })
})
