/**
 * Pure `Channel / Thread Message Log` stream for Vela Projects v3 (`1A` + `2A` + `3A`),
 * built on the shared `<Conversation>` scroll-anchoring & Jump-to-Bottom primitive:
 * - Renders ONLY canonical `ProjectMessage[]`: human messages (tightly grouped
 *   bubble + clickable `176px` `<ImagePreview>` Lightbox thumbnails + hover
 *   `MessageActionBar`) and Coordinator/Thread `post_message` (`26px` turn gap,
 *   `text-teal` sender label, quiet `Silent` badge, `border-t-hairline` strictly
 *   between consecutive non-human turns, hover `MessageActionBar`, inline
 *   `2A` Thread Pills, and `3A` compact single-row Link/File chips).
 * - ZERO thinking blocks, ZERO tool calls, ZERO raw CLI chatter, ZERO
 *   `no_reply_needed` bubbles.
 */

import { type ReactNode, useCallback, useEffect, useMemo, useRef } from 'react'
import type { ComposerAttachment } from '../../shared/bridge.ts'
import type { CanonicalDisplaySegment } from '../../shared/display-projection/types.ts'
import {
  isProjectInterAgentMessage,
  type ProjectDecisionSelection,
  type ProjectMessage,
} from '../../shared/projects.ts'
import { MessageArtifactCards } from '../artifacts/artifact-card.tsx'
import {
  composerDraft,
  type ReplyQuote,
} from '../components/composer-drafts.ts'
import { Conversation } from '../components/conversation.tsx'
import { DisplaySegmentsView } from '../components/display-segments-view.tsx'
import { readyFile } from '../components/draft-files.ts'
import {
  ImageAnnotateContext,
  type ImageAnnotateContextValue,
} from '../components/image-annotate-context.ts'
import {
  MessageActionBar,
  type MessageActionHandlers,
} from '../components/message-actions.tsx'
import { styles as msgStyles } from '../components/message-styles.ts'
import { formatClock, formatFullTime } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import {
  IntelligentUiContext,
  type IntelligentUiContextValue,
  useIntelligentUiScopeCleanup,
} from '../intelligent-ui/index.ts'
import { boundIntelligentUiId } from '../intelligent-ui/intelligent-ui-lifecycle.ts'
import { cn } from '../ui/cn.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import { ProjectAttachedOutputs } from './project-attached-outputs.tsx'
import { ProjectDecisionCard } from './project-decision-card.tsx'
import { ProjectErrorAlert } from './project-dialog-footer.tsx'
import {
  type ProjectInlineContextValue,
  useProjectInlineContext,
} from './project-inline-context.tsx'
import {
  ProjectInlineQuotePreview,
  ProjectQuotedRootBanner,
} from './project-message-controls.tsx'
import { projectMessageDisplaySegments } from './project-message-helpers.ts'
import { ProjectCollapsedRelayRow } from './project-message-relay-row.tsx'
import {
  ensureProjectMessageLoaded,
  projectMessageComposerDraftKey,
  type QuotedRootSnapshot,
} from './project-messages-store.ts'
import { projectStyles as styles } from './project-styles.ts'

function isHiddenProposalOnlyMessage(
  message: ProjectMessage,
  segments: readonly CanonicalDisplaySegment[],
  inlineCtx: ProjectInlineContextValue | null,
): boolean {
  if (
    message.content.trim() ||
    (message.attachedOutputs?.length ?? 0) > 0 ||
    (message.decisions?.length ?? 0) > 0
  ) {
    return false
  }
  if (segments.length === 0) return true
  return segments.every((seg) => {
    if (
      seg.kind !== 'project_inline' ||
      seg.inline.kind !== 'propose_threads_card'
    ) {
      return false
    }
    const live = inlineCtx?.proposalsById.get(seg.inline.proposalId)
    return (live ? live.items : seg.inline.items).every(
      (item) => item.status === 'dismissed',
    )
  })
}

function ProjectMessageRow(props: {
  projectSlug: string
  target: string
  message: ProjectMessage
  segments: readonly CanonicalDisplaySegment[]
  compact: boolean
  consecutiveAgent: boolean
  suppressQuoteId?: string
  terminalAddress?: string
  decisionDisabled?: boolean
  decisionSubmitting?: boolean
  onSubmitDecision?: (
    messageId: string,
    selections: ProjectDecisionSelection[],
  ) => Promise<void>
  onQuote?: (quote: ReplyQuote) => void
  getHumanMessageActions?: (
    message: ProjectMessage,
  ) => Partial<MessageActionHandlers> | undefined
}) {
  const { message, target, compact, consecutiveAgent, terminalAddress } = props
  const { t, locale } = useI18n()
  const inlineCtx = useProjectInlineContext()
  const iso = new Date(message.timestamp).toISOString()
  const clock = formatClock(iso, locale)
  const fullTime = formatFullTime(iso, locale)
  const showInlineQuote = Boolean(
    message.quotedMessage && message.quotedMessage.id !== props.suppressQuoteId,
  )
  const sourceThreadId =
    message.author.kind === 'thread'
      ? message.author.threadId
      : target !== 'channel'
        ? target
        : undefined
  const copyText = message.content.trim()
    ? message.content.replace(/\n$/, '')
    : undefined

  const buildCopyReply = (authorLabel: string) =>
    copyText
      ? {
          copyMarkdown: copyText,
          ...(props.onQuote
            ? {
                onReply: () =>
                  props.onQuote!({
                    messageId: message.id,
                    authorLabel,
                    timestamp: clock || undefined,
                    text: copyText,
                  }),
              }
            : {}),
        }
      : undefined

  const timeBadge = clock ? (
    <span
      className={styles.msgTimestamp}
      title={fullTime}
      data-project-message-time={
        message.author.kind === 'system' ? undefined : message.id
      }
    >
      {clock}
    </span>
  ) : null

  if (message.author.kind === 'system') {
    return (
      <div
        className={styles.systemMessageRow}
        data-reading-id={message.id}
        data-project-message={message.id}
        data-project-message-author="system"
      >
        <span>{message.content}</span>
        {timeBadge}
      </div>
    )
  }

  if (message.author.kind === 'human') {
    const baseActions = buildCopyReply(t('projects.v3.author.you'))
    const extraHumanActions = props.getHumanMessageActions?.(message)
    const humanActions: MessageActionHandlers | undefined =
      baseActions || extraHumanActions
        ? { ...baseActions, ...extraHumanActions }
        : undefined

    return (
      <article
        className="group/human flex flex-col items-end gap-1.5 hover:[&_.vela-action-row]:opacity-100 focus-within:[&_.vela-action-row]:opacity-100"
        data-reading-id={message.id}
        data-project-message={message.id}
        data-project-message-author="human"
      >
        {showInlineQuote && message.quotedMessage ? (
          <ProjectInlineQuotePreview
            quoted={message.quotedMessage}
            showLabel={false}
            className="max-w-[78%]"
          />
        ) : null}
        <div className="max-w-[78%] flex flex-col items-end gap-1.5">
          {copyText ? (
            <div className={cn(msgStyles.bubble, 'max-w-full')}>
              {message.content}
            </div>
          ) : null}
          {message.attachedOutputs?.length ? (
            <ProjectAttachedOutputs
              messageId={message.id}
              outputs={message.attachedOutputs}
              sourceThreadId={sourceThreadId}
              terminalAddress={terminalAddress}
              align="end"
            />
          ) : null}
        </div>
        <div className="flex items-center justify-end gap-1.5 px-1">
          {humanActions ? (
            <MessageActionBar
              messageRole="user"
              timestampIso={iso}
              actions={humanActions}
            />
          ) : null}
          {timeBadge}
        </div>
      </article>
    )
  }

  const authorLabel =
    message.author.kind === 'coordinator'
      ? t('projects.v3.author.coordinator')
      : message.author.threadTitle ||
        inlineCtx?.threadsById.get(message.author.threadId)?.title ||
        message.author.threadId

  if (isProjectInterAgentMessage(target, message.author)) {
    const senderLabel =
      message.author.kind === 'coordinator'
        ? t('projects.v3.relay.fromCoordinator')
        : t('projects.v3.relay.fromThread', { title: authorLabel })
    const relayTerminalAddress =
      message.author.kind === 'thread'
        ? (inlineCtx?.threadsById.get(message.author.threadId)
            ?.terminalAddress ?? terminalAddress)
        : terminalAddress
    return (
      <ProjectCollapsedRelayRow
        projectSlug={props.projectSlug}
        target={target}
        message={message}
        senderLabel={senderLabel}
        ariaSenderName={authorLabel}
        clock={clock}
        fullTime={fullTime}
        showInlineQuote={showInlineQuote}
        sourceThreadId={sourceThreadId}
        terminalAddress={relayTerminalAddress}
        segments={props.segments}
      />
    )
  }

  const assistantActions = buildCopyReply(authorLabel)

  return (
    <article
      className={cn(
        msgStyles.assistant,
        consecutiveAgent &&
          (compact
            ? 'border-t border-t-hairline pt-4 -mt-1'
            : 'border-t border-t-hairline pt-5 -mt-1.5'),
      )}
      data-reading-id={message.id}
      data-project-message={message.id}
      data-project-message-author={message.author.kind}
      data-consecutive-agent={consecutiveAgent ? 'true' : undefined}
    >
      <header className={msgStyles.turnHeader}>
        <span className={msgStyles.sender}>{authorLabel}</span>
        {message.notify === false ? (
          <span
            className={styles.silentBadge}
            data-project-message-silent="true"
          >
            {t('projects.v3.messages.silentBadge')}
          </span>
        ) : null}
        {timeBadge}
      </header>
      {showInlineQuote && message.quotedMessage ? (
        <ProjectInlineQuotePreview quoted={message.quotedMessage} />
      ) : null}
      <DisplaySegmentsView
        segments={props.segments}
        sessionId={`project:${props.projectSlug}:${target}`}
        messageId={message.id}
      />
      <MessageArtifactCards messageId={message.id} />
      {message.attachedOutputs?.length ? (
        <ProjectAttachedOutputs
          messageId={message.id}
          outputs={message.attachedOutputs}
          sourceThreadId={sourceThreadId}
          terminalAddress={terminalAddress}
        />
      ) : null}
      {message.decisions?.length ? (
        <ProjectDecisionCard
          messageId={message.id}
          decisions={message.decisions}
          resolution={message.decisionResolution}
          disabled={props.decisionDisabled}
          submitting={props.decisionSubmitting}
          onSubmit={props.onSubmitDecision}
        />
      ) : null}
      {assistantActions ? (
        <MessageActionBar
          messageRole="assistant"
          timestampIso={iso}
          actions={assistantActions}
        />
      ) : null}
    </article>
  )
}

export function ProjectMessageStream(props: {
  projectSlug: string
  target: 'channel' | string
  scrollScope?: 'main' | 'drawer' | 'fullscreen'
  messages: readonly ProjectMessage[]
  hasMore: boolean
  loading: boolean
  loadingEarlier: boolean
  loaded: boolean
  error: string | null
  compact?: boolean
  quotedRoot?: QuotedRootSnapshot | null
  terminalAddress?: string
  composerDraftKey?: string
  leadSlot?: ReactNode
  footerSlot?: ReactNode
  isWorking?: boolean
  decisionDisabled?: boolean
  isDecisionSubmitting?: (messageId: string) => boolean
  jumpMessageRequest?: { messageId: string; seq: number } | null
  onJumpMessageHandled?: (seq: number) => void
  onLoadEarlier?: () => void
  onSendFollowUp?: (text: string) => Promise<void>
  onSubmitDecision?: (
    messageId: string,
    selections: ProjectDecisionSelection[],
  ) => Promise<void>
  onQuoteMessage?: (quote: ReplyQuote) => void
  getHumanMessageActions?: (
    message: ProjectMessage,
  ) => Partial<MessageActionHandlers> | undefined
}) {
  const {
    projectSlug,
    target,
    messages,
    composerDraftKey,
    onSendFollowUp,
    onQuoteMessage,
  } = props
  const compact = props.compact ?? false
  const isWorking = props.isWorking ?? false
  const scrollScope = props.scrollScope ?? 'main'
  const quotedRoot = props.quotedRoot ?? null
  const { t } = useI18n()
  const inlineCtx = useProjectInlineContext()
  const wrapRef = useRef<HTMLDivElement>(null)
  const conversationRef = useRef<Conversation>(null)
  const onJumpMessageHandledRef = useRef(props.onJumpMessageHandled)
  onJumpMessageHandledRef.current = props.onJumpMessageHandled

  useEffect(() => {
    const req = props.jumpMessageRequest
    if (!req) return
    let cancelled = false
    let rafId = 0
    void (async () => {
      await ensureProjectMessageLoaded(projectSlug, target, req.messageId)
      if (cancelled) return
      rafId = requestAnimationFrame(() => {
        if (cancelled) return
        conversationRef.current?.breakFollowForEarlier()
        const escapedId =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(req.messageId)
            : req.messageId
        const node = wrapRef.current?.querySelector<HTMLElement>(
          `[data-project-message="${escapedId}"]`,
        )
        const reducedMotion =
          (typeof window !== 'undefined' &&
            typeof window.matchMedia === 'function' &&
            window.matchMedia('(prefers-reduced-motion: reduce)').matches) ||
          (typeof document !== 'undefined' &&
            document.documentElement.dataset.reducedMotion === 'true')
        node?.scrollIntoView({
          behavior: reducedMotion ? 'auto' : 'smooth',
          block: 'center',
        })
        onJumpMessageHandledRef.current?.(req.seq)
      })
    })()
    return () => {
      cancelled = true
      if (rafId) cancelAnimationFrame(rafId)
    }
  }, [props.jumpMessageRequest, projectSlug, target])

  const focusComposerInput = useCallback(() => {
    wrapRef.current
      ?.closest(
        '[data-project-main-pane], [data-project-thread-drilldown], [role="dialog"]',
      )
      ?.querySelector<HTMLTextAreaElement>('[data-project-msg-input]')
      ?.focus()
  }, [])

  const handleQuote = useMemo(() => {
    if (onQuoteMessage) return onQuoteMessage
    if (!composerDraftKey) return undefined
    return (quote: ReplyQuote) => {
      composerDraft(
        projectMessageComposerDraftKey(composerDraftKey),
      ).addReplyQuote(quote)
      focusComposerInput()
    }
  }, [composerDraftKey, focusComposerInput, onQuoteMessage])

  const preparedRows = useMemo(() => {
    const rows: Array<{
      message: ProjectMessage
      segments: readonly CanonicalDisplaySegment[]
      consecutiveAgent: boolean
    }> = []
    let prevVisibleWasFullAgent = false
    for (const message of messages) {
      const isSimple =
        message.author.kind === 'human' || message.author.kind === 'system'
      const segments = isSimple ? [] : projectMessageDisplaySegments(message)
      const isRelay =
        !isSimple && isProjectInterAgentMessage(target, message.author)
      if (
        !isSimple &&
        !isRelay &&
        isHiddenProposalOnlyMessage(message, segments, inlineCtx)
      ) {
        continue
      }
      const isFullAgent = !isSimple && !isRelay
      rows.push({
        message,
        segments,
        consecutiveAgent: isFullAgent && prevVisibleWasFullAgent,
      })
      prevVisibleWasFullAgent = isFullAgent
    }
    return rows
  }, [inlineCtx, messages, target])

  const iuiScope = useMemo(
    () => boundIntelligentUiId(`project:${projectSlug}:${target}`),
    [projectSlug, target],
  )
  useIntelligentUiScopeCleanup(iuiScope)

  const iuiValue = useMemo<IntelligentUiContextValue>(
    () => ({
      scope: iuiScope,
      sendToAgent: onSendFollowUp
        ? async (text) => {
            await onSendFollowUp(text)
          }
        : undefined,
    }),
    [iuiScope, onSendFollowUp],
  )

  const onAttachAnnotatedImage = useCallback(
    (attachment: ComposerAttachment) => {
      if (!composerDraftKey) return
      composerDraft(projectMessageComposerDraftKey(composerDraftKey)).add([
        readyFile(attachment),
      ])
      focusComposerInput()
    },
    [composerDraftKey, focusComposerInput],
  )

  const imageAnnotateValue = useMemo<ImageAnnotateContextValue>(
    () => (composerDraftKey ? { onAttachAnnotatedImage } : {}),
    [composerDraftKey, onAttachAnnotatedImage],
  )

  const emptyLabel =
    target === 'channel'
      ? t('projects.v3.messages.emptyChannel')
      : t('projects.v3.messages.emptyThread')

  return (
    <IntelligentUiContext.Provider value={iuiValue}>
      <ImageAnnotateContext.Provider value={imageAnnotateValue}>
        <div
          ref={wrapRef}
          className="flex flex-1 flex-col min-h-0"
          data-project-message-stream={`${projectSlug}:${target}`}
        >
          <Conversation
            ref={conversationRef}
            label={t('projects.v3.mode.messages')}
            place={`project-messages:${scrollScope}:${projectSlug}:${target}`}
            compact={compact}
            working={isWorking}
            suppressUnseen={props.loading || props.loadingEarlier}
          >
            <div
              className={cn(
                'w-full mx-auto flex flex-col',
                compact ? 'gap-5' : 'max-w-[720px] px-6 py-2 gap-[26px]',
              )}
            >
              {quotedRoot ? (
                <ProjectQuotedRootBanner
                  key={quotedRoot.id}
                  quoted={quotedRoot}
                />
              ) : null}
              {props.leadSlot}

              <ProjectErrorAlert
                message={props.error}
                className="rounded-[10px]"
                dataAttrs={{ 'data-project-message-stream-error': 'true' }}
              />

              {props.hasMore && props.onLoadEarlier ? (
                <div className="flex justify-center">
                  <button
                    type="button"
                    className={styles.btnOutline}
                    disabled={props.loadingEarlier}
                    data-project-load-earlier="true"
                    onClick={() => {
                      conversationRef.current?.breakFollowForEarlier()
                      props.onLoadEarlier!()
                    }}
                  >
                    {props.loadingEarlier ? (
                      <StatusMark state="loading" size={12} />
                    ) : null}
                    <span>{t('projects.v3.messages.loadEarlier')}</span>
                  </button>
                </div>
              ) : null}

              {props.loading && !props.loaded && messages.length === 0 ? (
                <div className="flex items-center justify-center gap-2 py-8 text-[12.5px] text-subtle">
                  <StatusMark state="loading" size={13} />
                  <span>{t('projects.v3.messages.loading')}</span>
                </div>
              ) : messages.length === 0 ? (
                isWorking ? null : (
                  <p
                    className="m-0 py-8 text-center text-[12.5px] text-subtle"
                    data-project-message-empty="true"
                  >
                    {emptyLabel}
                  </p>
                )
              ) : (
                preparedRows.map((row, idx) => (
                  <ProjectMessageRow
                    key={row.message.id}
                    projectSlug={projectSlug}
                    target={target}
                    message={row.message}
                    segments={row.segments}
                    compact={compact}
                    consecutiveAgent={row.consecutiveAgent}
                    suppressQuoteId={idx === 0 ? quotedRoot?.id : undefined}
                    terminalAddress={props.terminalAddress}
                    decisionDisabled={props.decisionDisabled}
                    decisionSubmitting={props.isDecisionSubmitting?.(
                      row.message.id,
                    )}
                    onSubmitDecision={props.onSubmitDecision}
                    onQuote={handleQuote}
                    getHumanMessageActions={props.getHumanMessageActions}
                  />
                ))
              )}

              <MessageArtifactCards messageId="project:open-artifacts" />
              {props.footerSlot}
            </div>
          </Conversation>
        </div>
      </ImageAnnotateContext.Provider>
    </IntelligentUiContext.Provider>
  )
}
