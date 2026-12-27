import {
  memo,
  type ReactNode,
  type Ref,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { Message } from '../../shared/bridge.ts'
import type { CanonicalDisplaySegment } from '../../shared/display-projection/types.ts'
import { stripUiTurnContract } from '../../shared/intelligent-ui/ui-turn-contract.ts'
import { collectTurnChanges } from '../../shared/turn-changes.ts'
import { MessageArtifactCards } from '../artifacts/artifact-card.tsx'
import { formatClock, formatFullTime } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import type { DisplayMessage } from '../session/native-replies.ts'
import { AssistantBody, advanceBlockCursor } from './assistant-body.tsx'
import { serializeReadingIds } from './conversation.tsx'
import {
  hasAnyMessageAction,
  MessageActionBar,
  type MessageActionHandlers,
  resolveActionHandlers,
} from './message-actions.tsx'
import { styles } from './message-styles.ts'
import { TurnRollup } from './tool-group.tsx'
import { groupCompletedParts } from './tool-summary.ts'
import { TurnChangesPanel, TurnChangesPill } from './turn-changes-footer.tsx'
import { UserImages } from './user-images.tsx'

export { AssistantBody }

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
  displaySegments,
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
  displaySegments?: readonly CanonicalDisplaySegment[]
  /** Marks only the trailing answer prose as actively revealing without unrolling `TurnRollup`. */
  liveAnswer?: boolean
}) {
  const { locale, t } = useI18n()
  const [enteringUser, setEnteringUser] = useState(() =>
    shouldAnimateUserEntrance(message),
  )
  const [changesOpen, setChangesOpen] = useState(false)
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
  const turnChanges = useMemo(
    () =>
      message.role === 'assistant' && !group && !hideActions && !liveAnswer
        ? collectTurnChanges(message.tools, message.parts)
        : null,
    [
      message.role,
      message.tools,
      message.parts,
      group,
      hideActions,
      liveAnswer,
    ],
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
  const hasTurnChanges = Boolean(turnChanges && turnChanges.files.length > 0)
  const changesPill =
    hasTurnChanges && turnChanges ? (
      <TurnChangesPill
        summary={turnChanges}
        open={changesOpen}
        onToggle={() => setChangesOpen((v) => !v)}
      />
    ) : undefined
  const showAssistantBar =
    !hideActions &&
    (hasAnyMessageAction(resolvedActions, undefined, extraActions) ||
      hasTurnChanges)
  const renderPartActionBar = (part: Message, isTurnEnd: boolean) => {
    if (group || hideActions) return null
    const leading = isTurnEnd ? changesPill : undefined
    if (part.id === message.id) {
      return showAssistantBar || leading ? (
        <MessageActionBar
          messageRole="assistant"
          timestampIso={message.createdAt}
          actions={resolvedActions}
          extra={extraActions}
          persistentLeading={leading}
        />
      ) : null
    }
    const subExtra = actionsForPart?.(part.id)
    const sub = partActionHandlers?.(part.id)
    if (!sub && !subExtra && !leading) return null
    const subCopy = part.text.trim() ? part.text.replace(/\n$/, '') : undefined
    const subActions = sub
      ? resolveActionHandlers(sub, undefined, { copyMarkdown: subCopy })
      : undefined
    return hasAnyMessageAction(subActions, undefined, subExtra) || leading ? (
      <MessageActionBar
        messageRole="assistant"
        timestampIso={part.createdAt}
        actions={subActions}
        extra={subExtra}
        persistentLeading={leading}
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
        segments.map((segment, segIdx) => {
          const isLastSegment = segIdx === segments.length - 1
          const renderPart = (
            part: DisplayMessage,
            opts: {
              inStepBlock?: boolean
              live?: boolean
              isTurnEnd?: boolean
            },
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
              {renderPartActionBar(part, Boolean(opts.isTurnEnd))}
            </div>
          )
          if (segment.kind === 'plain') {
            return renderPart(segment.part, {
              live: liveAnswer && isLastSegment,
              isTurnEnd: isLastSegment,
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
                collapsedImages={segment.collapsedImages}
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
                  liveAnswer={liveAnswer && isLastSegment}
                  activeTodoToolId={activeTodoToolId}
                  initialPreviousCall={answerCursor?.previousCall}
                  initialTextOrdinal={answerCursor?.textOrdinal}
                />
                {renderPartActionBar(answerPart, isLastSegment)}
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
            displaySegments={displaySegments}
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
              persistentLeading={changesPill}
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
      {hasTurnChanges && turnChanges ? (
        <TurnChangesPanel
          summary={turnChanges}
          sessionId={message.sessionId}
          open={changesOpen}
        />
      ) : null}
    </article>
  )
})
