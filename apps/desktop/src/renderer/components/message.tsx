import {
  memo,
  type ReactNode,
  type Ref,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { Message, ReplyBlock } from '../../shared/bridge.ts'
import { stripUiTurnContract } from '../../shared/intelligent-ui/ui-turn-contract.ts'
import { MessageArtifactCards } from '../artifacts/artifact-card.tsx'
import { formatClock, formatFullTime } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import type { DisplayMessage } from '../session/native-replies.ts'
import { committedTextStarts } from '../session/reply-blocks.ts'
import { serializeReadingIds } from './conversation.tsx'
import { TranscriptImage } from './image-preview.tsx'
import {
  hasAnyMessageAction,
  MessageActionBar,
  type MessageActionHandlers,
  resolveActionHandlers,
} from './message-actions.tsx'
import { styles } from './message-styles.ts'
import { ReplyText } from './streaming-markdown.tsx'
import { ThinkingBlock } from './thinking-block.tsx'
import { LIVE_THINKING_BLOCK } from './thinking-state.ts'
import { ToolCard } from './tool-card.tsx'
import { ActivityStepBlock, TurnRollup } from './tool-group.tsx'
import { styles as stepStyles } from './tool-group-styles.ts'
import {
  collectProcessStepMetrics,
  formatStepBlockLabel,
  groupCompletedParts,
  pickStepBlockIcon,
  resolveMessageBlocks,
  splitCompletedBlocks,
} from './tool-summary.ts'
import { UserImages } from './user-images.tsx'

type UserIdentity = Pick<
  Message,
  'id' | 'role' | 'clientMessageId' | 'clientMessageIds'
>

const MAX_ANIMATED_USERS = 128
const animatedUserTokens = new Set<string>()

/** Stable React key so optimistic user sends stay mounted when their persisted row replaces them. */
export function messageRenderKey(message: UserIdentity): string {
  if (message.role === 'user') {
    const clientId = message.clientMessageIds?.[0] ?? message.clientMessageId
    if (clientId) return `client:${clientId}`
  }
  return message.id
}

function userEntranceToken(message: UserIdentity): string {
  return message.clientMessageIds?.[0] ?? message.clientMessageId ?? message.id
}

function shouldAnimateUserEntrance(message: UserIdentity): boolean {
  if (
    message.role !== 'user' ||
    (!message.id.startsWith('pending:') &&
      !message.id.startsWith('optimistic-lark-'))
  ) {
    return false
  }
  if (
    typeof window === 'undefined' ||
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  ) {
    return false
  }
  return !animatedUserTokens.has(userEntranceToken(message))
}

function markUserEntranceAnimated(token: string): void {
  animatedUserTokens.delete(token)
  animatedUserTokens.add(token)
  if (animatedUserTokens.size <= MAX_ANIMATED_USERS) return
  const oldest = animatedUserTokens.keys().next().value
  if (oldest !== undefined) animatedUserTokens.delete(oldest)
}

function advanceBlockCursor(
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

/**
 * A person's message is a plain-text bubble; Vela answers in Markdown under its turn label.
 * In a Lark group every person keeps their name and timestamp, and the app's own posts
 * render as right-aligned bubbles signed as the bot.
 */
export const MessageView = memo(function MessageView({
  message,
  group = false,
  actionsForPart,
  partActionHandlers,
  messageActions,
  retryPrompt,
  onRetry,
  onReply,
  hideActions = false,
  assistantLabel = 'Vela',
  partAnchor,
  activeTodoToolId,
  liveAnswer = false,
}: {
  message: DisplayMessage
  group?: boolean
  actionsForPart?: (id: string) => ReactNode
  partActionHandlers?: (id: string) => MessageActionHandlers | undefined
  messageActions?: MessageActionHandlers
  retryPrompt?: string
  onRetry?: (prompt: string, messageId: string) => void
  onReply?: (message: DisplayMessage) => void
  hideActions?: boolean
  assistantLabel?: string
  partAnchor?: { id: string; ref: Ref<HTMLDivElement> }
  activeTodoToolId?: string | null
  /** Marks only the trailing answer prose as actively revealing without unrolling `TurnRollup`. */
  liveAnswer?: boolean
}) {
  const { locale, t } = useI18n()
  const [enteringUser, setEnteringUser] = useState(() =>
    shouldAnimateUserEntrance(message),
  )
  const userNodeRef = useRef<HTMLDivElement>(null)
  const entranceToken =
    message.role === 'user' ? userEntranceToken(message) : undefined
  useEffect(() => {
    if (!enteringUser) return
    if (entranceToken) markUserEntranceAnimated(entranceToken)
    // React has no synthetic onAnimationCancel prop; listen directly so theme-switching releases data-enter.
    const node = userNodeRef.current
    if (!node) return
    const onCancel = (event: AnimationEvent) => {
      if (event.animationName === 'vela-message-in') setEnteringUser(false)
    }
    node.addEventListener('animationcancel', onCancel)
    return () => node.removeEventListener('animationcancel', onCancel)
  }, [enteringUser, entranceToken])

  let extraActions = actionsForPart?.(message.id)
  let partActions = partActionHandlers?.(message.id)
  if (!message.parts && message.mergedMessageIds) {
    if (!extraActions && actionsForPart) {
      for (const id of message.mergedMessageIds) {
        if (id === message.id) continue
        extraActions = actionsForPart(id)
        if (extraActions) break
      }
    }
    if (!partActions && partActionHandlers) {
      for (const id of message.mergedMessageIds) {
        if (id === message.id) continue
        const fallback = partActionHandlers(id)
        if (!fallback) continue
        // Never inherit `onRewind` or `onEdit` from an earlier merged step;
        // rewinding a tip turn to an intermediate tool step would drop the final answer.
        if (fallback.branches || fallback.onFork) {
          partActions = {
            ...(fallback.branches ? { branches: fallback.branches } : {}),
            ...(fallback.onFork
              ? { onFork: fallback.onFork, forkDisabled: fallback.forkDisabled }
              : {}),
          }
          break
        }
      }
    }
  }
  const time = formatClock(message.createdAt, locale)
  const visibleText =
    message.role === 'user' || message.postedByApp
      ? stripUiTurnContract(message.text)
      : message.text
  const copyText =
    !group && visibleText.trim() ? visibleText.replace(/\n$/, '') : undefined
  const hasRetry = !group && retryPrompt !== undefined && Boolean(onRetry)
  const resolvedActions =
    group || hideActions
      ? undefined
      : resolveActionHandlers(partActions, messageActions, {
          copyMarkdown: copyText,
          onReply:
            onReply && copyText
              ? () =>
                  onReply(
                    visibleText === message.text
                      ? message
                      : { ...message, text: visibleText },
                  )
              : undefined,
          onRetry: hasRetry
            ? () => onRetry?.(retryPrompt!, message.id)
            : undefined,
        })
  const segments = useMemo(
    () =>
      message.parts
        ? groupCompletedParts(message.parts).map((segment) => {
            if (segment.kind === 'plain') return segment
            const { answerPart, answerProcessBlocks, answerBlocks } = segment
            const hasSplitProcess = answerProcessBlocks.length > 0
            const answerHasTool = answerBlocks.some((b) => b.type === 'tool')
            return {
              ...segment,
              processMessage: hasSplitProcess
                ? { ...answerPart, blocks: answerProcessBlocks }
                : undefined,
              answerMessage: hasSplitProcess
                ? {
                    ...answerPart,
                    blocks: answerBlocks,
                    ...(answerHasTool ? {} : { tools: undefined }),
                  }
                : answerPart,
              answerCursor: hasSplitProcess
                ? advanceBlockCursor(answerProcessBlocks)
                : undefined,
            }
          })
        : undefined,
    [message.parts],
  )
  if (message.role === 'system')
    return (
      <p
        className={styles.system}
        data-role="system"
        data-reading-id={message.id}
      >
        {message.text}
      </p>
    )
  if (message.role === 'user') {
    const onUserAnimationEnd = enteringUser
      ? (event: { animationName: string }) => {
          if (event.animationName === 'vela-message-in') setEnteringUser(false)
        }
      : undefined
    const showUserBar =
      !hideActions &&
      hasAnyMessageAction(resolvedActions, time || undefined, extraActions)
    return group ? (
      <div
        ref={enteringUser ? userNodeRef : undefined}
        className={styles.person}
        data-role="user"
        data-reading-id={message.id}
        data-enter={enteringUser ? 'true' : undefined}
        onAnimationEnd={onUserAnimationEnd}
      >
        <div className={styles.metaLine}>
          <span className={styles.name}>
            {message.senderName ?? t('chat.message.someone')}
          </span>
          {time ? <time className={styles.time}>{time}</time> : null}
        </div>
        <p className={styles.personBubble}>
          <UserImages message={message} />
          {visibleText}
        </p>
      </div>
    ) : (
      <div
        ref={enteringUser ? userNodeRef : undefined}
        className={styles.user}
        data-role="user"
        data-reading-id={message.id}
        data-enter={enteringUser ? 'true' : undefined}
        data-actions={showUserBar ? true : undefined}
        onAnimationEnd={onUserAnimationEnd}
      >
        <p className={styles.bubble}>
          <UserImages message={message} />
          {visibleText}
        </p>
        {showUserBar ? (
          <MessageActionBar
            messageRole="user"
            timestamp={time || undefined}
            timestampIso={message.createdAt}
            actions={resolvedActions}
            extra={extraActions}
          />
        ) : null}
      </div>
    )
  }
  if (group && message.postedByApp) {
    return (
      <div
        className={styles.user}
        data-role="assistant"
        data-reading-id={message.id}
      >
        <div className={styles.appPost}>
          <p className={styles.bubble}>
            <UserImages message={message} />
            {visibleText}
          </p>
          <p className={styles.appCaption}>
            {time
              ? t('chat.message.postedAsBotWithTime', { time })
              : t('chat.message.postedAsBot')}
          </p>
        </div>
      </div>
    )
  }
  if (
    !message.text.trim() &&
    !message.thinking?.trim() &&
    !message.tools?.length &&
    !message.blocks?.some((block) => block.type === 'image')
  ) {
    return null
  }
  const showAssistantBar =
    !hideActions &&
    hasAnyMessageAction(resolvedActions, undefined, extraActions)
  const renderPartActionBar = (part: Message) => {
    if (group || hideActions) return null
    if (part.id === message.id) {
      return showAssistantBar ? (
        <MessageActionBar
          messageRole="assistant"
          timestampIso={message.createdAt}
          actions={resolvedActions}
          extra={extraActions}
        />
      ) : null
    }
    const subExtra = actionsForPart?.(part.id)
    const sub = partActionHandlers?.(part.id)
    if (!sub && !subExtra) return null
    const subCopy = part.text.trim() ? part.text.replace(/\n$/, '') : undefined
    const subActions = sub
      ? resolveActionHandlers(sub, undefined, { copyMarkdown: subCopy })
      : undefined
    return hasAnyMessageAction(subActions, undefined, subExtra) ? (
      <MessageActionBar
        messageRole="assistant"
        timestampIso={part.createdAt}
        actions={subActions}
        extra={subExtra}
      />
    ) : null
  }
  const primaryInSegments = segments?.some((segment) =>
    segment.kind === 'plain'
      ? segment.part.id === message.id
      : segment.answerPart.id === message.id ||
        segment.processParts.some((p) => p.id === message.id),
  )
  return (
    <article
      className={styles.assistant}
      data-role="assistant"
      data-reading-id={message.parts ? undefined : message.id}
      data-reading-ids={
        message.parts
          ? undefined
          : serializeReadingIds(message.mergedMessageIds)
      }
      data-run={message.parts ? undefined : message.runId}
    >
      <div className={styles.turnHeader} data-turn-header>
        <span className={styles.sender} aria-hidden="true">
          {assistantLabel}
        </span>
        {time ? (
          <time
            className={styles.time}
            dateTime={message.createdAt}
            title={formatFullTime(message.createdAt, locale)}
          >
            {time}
          </time>
        ) : null}
      </div>
      {segments ? (
        segments.map((segment) => {
          const renderPart = (
            part: DisplayMessage,
            opts: { inStepBlock?: boolean; live?: boolean },
          ) => (
            <div
              key={part.id}
              data-message-id={part.id}
              data-reading-id={part.id}
              data-run={part.runId}
              className={styles.assistant}
              ref={partAnchor?.id === part.id ? partAnchor.ref : undefined}
            >
              <AssistantBody
                message={part}
                suppressRollup
                inStepBlock={opts.inStepBlock}
                liveAnswer={opts.live}
                activeTodoToolId={activeTodoToolId}
              />
              {renderPartActionBar(part)}
            </div>
          )
          if (segment.kind === 'plain') {
            return renderPart(segment.part, {
              live: liveAnswer && segment === segments.at(-1),
            })
          }
          const {
            answerPart,
            processParts,
            processMessage,
            answerMessage,
            answerCursor,
          } = segment
          const anchorInRollup = processParts.some(
            (p) => partAnchor?.id === p.id,
          )
          return (
            <div key={answerPart.id} className={styles.assistant}>
              <TurnRollup
                durationMs={segment.durationMs}
                toolCount={segment.toolCount}
                failedCount={segment.failedCount}
                hasCommentary={segment.hasCommentary}
                hasThinking={segment.hasThinking}
                tools={segment.tools}
                thinkingSessionId={
                  segment.hasThinking ? answerPart.sessionId : undefined
                }
                defaultOpen={anchorInRollup}
              >
                {processParts.map((part) =>
                  renderPart(part, { inStepBlock: true }),
                )}
                {processMessage ? (
                  <AssistantBody
                    message={processMessage}
                    suppressRollup
                    inStepBlock
                    activeTodoToolId={activeTodoToolId}
                  />
                ) : null}
              </TurnRollup>
              <div
                data-message-id={answerPart.id}
                data-reading-id={answerPart.id}
                data-run={answerPart.runId}
                className={styles.assistant}
                ref={
                  partAnchor?.id === answerPart.id ? partAnchor.ref : undefined
                }
              >
                <AssistantBody
                  message={answerMessage}
                  suppressRollup
                  liveAnswer={liveAnswer && segment === segments.at(-1)}
                  activeTodoToolId={activeTodoToolId}
                  initialPreviousCall={answerCursor?.previousCall}
                  initialTextOrdinal={answerCursor?.textOrdinal}
                />
                {renderPartActionBar(answerPart)}
              </div>
            </div>
          )
        })
      ) : (
        <>
          <AssistantBody
            message={message}
            liveAnswer={liveAnswer}
            activeTodoToolId={activeTodoToolId}
            defaultRollupOpen={Boolean(
              partAnchor &&
                partAnchor.id !== message.id &&
                message.mergedMessageIds?.includes(partAnchor.id),
            )}
          />
          <MessageArtifactCards
            messageId={message.id}
            mergedMessageIds={message.mergedMessageIds}
          />
          {showAssistantBar ? (
            <MessageActionBar
              messageRole="assistant"
              timestampIso={message.createdAt}
              actions={resolvedActions}
              extra={extraActions}
            />
          ) : null}
        </>
      )}
      {segments ? (
        <MessageArtifactCards
          messageId={message.id}
          mergedMessageIds={message.mergedMessageIds}
        />
      ) : null}
      {segments && !primaryInSegments && showAssistantBar ? (
        <MessageActionBar
          messageRole="assistant"
          timestampIso={message.createdAt}
          actions={resolvedActions}
          extra={extraActions}
        />
      ) : null}
    </article>
  )
})

export const AssistantBody = memo(function AssistantBody({
  message,
  active = false,
  live = false,
  liveAnswer = false,
  suppressRollup = false,
  inStepBlock = false,
  defaultRollupOpen = false,
  activeTodoToolId,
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
  initialPreviousCall?: string
  initialTextOrdinal?: number
}) {
  const { locale } = useI18n()
  const runId = message.runId ?? message.nativePart?.runId
  const tools = new Map(message.tools?.map((t) => [t.id, t]))
  const blocks = resolveMessageBlocks(message)

  const renderBlocks = (
    list: readonly ReplyBlock[],
    opts: {
      isLiveTurn: boolean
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
        if (opts.flatInStepBlock) {
          nodes.push(
            <p key={key} className={stepStyles.thoughtProse}>
              {block.text.trim()}
            </p>,
          )
        } else {
          nodes.push(
            <ThinkingBlock
              key={key}
              text={block.text}
              active={active && opts.isLiveTurn && i === lastThinking}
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
          starts={committedTextStarts.get(message)}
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

  if (inStepBlock || suppressRollup) {
    return renderBlocks(blocks, {
      isLiveTurn: live || active || liveAnswer,
      lastBlockIsTyping: (live && !message.id) || liveAnswer,
      flatInStepBlock: inStepBlock,
      initialPreviousCall,
      initialTextOrdinal,
    })
  }

  const split = splitCompletedBlocks(blocks)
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
    const label = formatStepBlockLabel(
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
          rollup={!stepLive && answerBlocks.length > 0}
        >
          {renderBlocks(processBlocks, {
            isLiveTurn: live || active || hasRunningTool,
            lastBlockIsTyping: false,
            flatInStepBlock: true,
            initialPreviousCall,
            initialTextOrdinal,
          })}
        </ActivityStepBlock>
        {answerBlocks.length > 0
          ? renderBlocks(answerBlocks, {
              isLiveTurn: live || liveAnswer,
              lastBlockIsTyping: (live && !message.id) || liveAnswer,
              flatInStepBlock: false,
              initialPreviousCall: processCursor.previousCall,
              initialTextOrdinal: processCursor.textOrdinal,
            })
          : null}
      </>
    )
  }

  return renderBlocks(blocks, {
    isLiveTurn: live || active || liveAnswer,
    lastBlockIsTyping: (live && !message.id) || liveAnswer,
    flatInStepBlock: false,
    initialPreviousCall,
    initialTextOrdinal,
  })
})
