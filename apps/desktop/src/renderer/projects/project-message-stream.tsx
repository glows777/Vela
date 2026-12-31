/**
 * Pure `Channel / Thread Message Log` stream for Vela Projects v3 (`1A` + `2A` + `3A`):
 * - Renders ONLY canonical `ProjectMessage[]`: human messages (tightly grouped
 *   bubble + clickable `176px` `<ImagePreview>` Lightbox thumbnails + hover
 *   `MessageActionBar`) and Coordinator/Thread `post_message` (`26px` turn gap,
 *   `text-teal` sender label, quiet `Silent` badge, `border-t-hairline` strictly
 *   between consecutive non-human turns, hover `MessageActionBar`, inline
 *   `2A` Thread Pills, and `3A` compact single-row Link/File chips).
 * - ZERO thinking blocks, ZERO tool calls, ZERO raw CLI chatter, ZERO
 *   `no_reply_needed` bubbles.
 */

import { ArrowDown, ChevronRight, History, Paperclip } from 'lucide-react'
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ComposerAttachment } from '../../shared/bridge.ts'
import type { CanonicalDisplaySegment } from '../../shared/display-projection/types.ts'
import {
  isProjectInterAgentMessage,
  type ProjectMessage,
} from '../../shared/projects.ts'
import { MessageArtifactCards } from '../artifacts/artifact-card.tsx'
import {
  composerDraft,
  type ReplyQuote,
} from '../components/composer-drafts.ts'
import { DisplaySegmentsView } from '../components/display-segments-view.tsx'
import { readyFile } from '../components/draft-files.ts'
import {
  ImageAnnotateContext,
  type ImageAnnotateContextValue,
} from '../components/image-annotate-context.ts'
import { ImageViewerScope } from '../components/image-preview.tsx'
import { MessageActionBar } from '../components/message-actions.tsx'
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
import { useRevealableDisclosure } from './project-forwarded-turn.tsx'
import {
  type ProjectInlineContextValue,
  useProjectInlineContext,
} from './project-inline-context.tsx'
import { ProjectQuotedRootBanner } from './project-message-controls.tsx'
import {
  extractRelaySnippet,
  projectMessageDisplaySegments,
} from './project-message-helpers.ts'
import {
  projectMessageComposerDraftKey,
  type QuotedRootSnapshot,
} from './project-messages-store.ts'
import { projectStyles as styles } from './project-styles.ts'

function ProjectCollapsedRelayRow({
  projectSlug,
  target,
  message,
  senderLabel,
  ariaSenderName,
  clock,
  fullTime,
  showInlineQuote,
  sourceThreadId,
  terminalAddress,
  segments,
}: {
  projectSlug: string
  target: string
  message: ProjectMessage
  senderLabel: string
  ariaSenderName: string
  clock: string
  fullTime?: string
  showInlineQuote: boolean
  sourceThreadId?: string
  terminalAddress?: string
  segments: ReturnType<typeof projectMessageDisplaySegments>
}) {
  const { t } = useI18n()
  const { open, setOpen, settledClosed, bodyRef, handleTransitionEnd } =
    useRevealableDisclosure()

  const snippet = useMemo(
    () => extractRelaySnippet(message.content),
    [message.content],
  )
  const attachmentCount = message.attachedOutputs?.length ?? 0
  const attachmentBadge =
    attachmentCount === 1
      ? t('projects.v3.relay.attachmentOne')
      : attachmentCount > 1
        ? t('projects.v3.relay.attachmentsCount', { count: attachmentCount })
        : null

  return (
    <article
      className="min-w-0 flex flex-col"
      data-project-message={message.id}
      data-project-message-author={message.author.kind}
      data-project-relay-collapsed={open ? 'false' : 'true'}
    >
      <button
        type="button"
        className="vela-tactile w-full flex items-center gap-1.5 px-2.5 py-1.5 rounded-[9px] bg-surface-subtle/75 border border-hairline/80 text-left cursor-default transition-[background-color,border-color] duration-120 hover:bg-surface-subtle hover:border-hairline"
        aria-expanded={open}
        aria-label={
          open
            ? t('projects.v3.relay.collapseAria', { sender: ariaSenderName })
            : t('projects.v3.relay.expandAria', { sender: ariaSenderName })
        }
        data-project-relay-toggle={message.id}
        onClick={() => setOpen((prev) => !prev)}
      >
        <ChevronRight
          size={13}
          aria-hidden="true"
          className={cn(
            'flex-none text-subtle transition-transform duration-150',
            open && 'rotate-90',
          )}
        />
        <span className="flex-none text-[12px] font-medium text-muted">
          {senderLabel}
        </span>
        {!open && snippet ? (
          <span className="min-w-0 flex-1 truncate text-[12px] text-subtle">
            {snippet}
          </span>
        ) : (
          <span className="flex-1" />
        )}
        {attachmentBadge ? (
          <span className="flex-none inline-flex items-center gap-1 px-1.5 py-px rounded-[5px] bg-fill-quiet text-[10.5px] text-subtle">
            <Paperclip size={10} aria-hidden="true" />
            <span>{attachmentBadge}</span>
          </span>
        ) : null}
        {clock ? (
          <span
            className={cn(styles.msgTimestamp, 'flex-none')}
            title={fullTime}
            data-project-message-time={message.id}
          >
            {clock}
          </span>
        ) : null}
      </button>

      <div
        className={cn(
          'grid transition-[grid-template-rows,opacity] duration-[140ms] ease-standard',
          open ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0',
        )}
        onTransitionEnd={handleTransitionEnd}
      >
        <div
          ref={bodyRef}
          className="overflow-hidden min-h-0"
          hidden={!open && settledClosed}
          aria-hidden={!open || undefined}
          data-open={open ? 'true' : 'false'}
          data-find-revealable="true"
          data-project-relay-body={message.id}
        >
          <div className="mt-1.5 pl-3 border-l-2 border-l-border-strong flex flex-col gap-2">
            {showInlineQuote && message.quotedMessage ? (
              <div
                className="px-2.5 py-1.5 rounded-[9px] bg-surface-subtle border-l-2 border-l-border-strong text-[12px] text-muted line-clamp-2"
                data-project-message-quote={message.quotedMessage.id}
              >
                <span className="text-subtle mr-1.5">
                  {t('projects.v3.messages.quotedReply')}:
                </span>
                {message.quotedMessage.content}
              </div>
            ) : null}
            {message.content.trim() ? (
              <DisplaySegmentsView
                segments={segments}
                sessionId={`project:${projectSlug}:${target}`}
                messageId={message.id}
              />
            ) : null}
            <MessageArtifactCards messageId={message.id} />
            {message.attachedOutputs?.length ? (
              <ProjectAttachedOutputs
                messageId={message.id}
                outputs={message.attachedOutputs}
                sourceThreadId={sourceThreadId}
                terminalAddress={terminalAddress}
              />
            ) : null}
          </div>
        </div>
      </div>
    </article>
  )
}

function isHiddenProposalOnlyMessage(
  message: ProjectMessage,
  segments: readonly CanonicalDisplaySegment[],
  inlineCtx: ProjectInlineContextValue | null,
): boolean {
  if (message.content.trim() || (message.attachedOutputs?.length ?? 0) > 0) {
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
    const items = live ? live.items : seg.inline.items
    return items.every((item) => item.status === 'dismissed')
  })
}

function ProjectMessageRow({
  projectSlug,
  target,
  message,
  segments,
  compact,
  consecutiveAgent,
  suppressQuoteId,
  terminalAddress,
  onQuote,
}: {
  projectSlug: string
  target: string
  message: ProjectMessage
  segments: readonly CanonicalDisplaySegment[]
  compact: boolean
  consecutiveAgent: boolean
  suppressQuoteId?: string
  terminalAddress?: string
  onQuote?: (quote: ReplyQuote) => void
}) {
  const { t, locale } = useI18n()
  const inlineCtx = useProjectInlineContext()
  const iso = new Date(message.timestamp).toISOString()
  const clock = formatClock(iso, locale)
  const fullTime = formatFullTime(iso, locale)
  const showInlineQuote = Boolean(
    message.quotedMessage && message.quotedMessage.id !== suppressQuoteId,
  )
  const sourceThreadId =
    message.author.kind === 'thread'
      ? message.author.threadId
      : target !== 'channel'
        ? target
        : undefined
  const trimmedContent = message.content.trim()
  const copyText = trimmedContent
    ? message.content.replace(/\n$/, '')
    : undefined

  if (message.author.kind === 'system') {
    return (
      <div
        className={styles.systemMessageRow}
        data-project-message={message.id}
        data-project-message-author="system"
      >
        <span>{message.content}</span>
        {clock ? (
          <span className={styles.msgTimestamp} title={fullTime}>
            {clock}
          </span>
        ) : null}
      </div>
    )
  }

  if (message.author.kind === 'human') {
    const humanQuoteLabel = t('projects.v3.author.you')
    const humanActions = copyText
      ? {
          copyMarkdown: copyText,
          ...(onQuote
            ? {
                onReply: () =>
                  onQuote({
                    messageId: message.id,
                    authorLabel: humanQuoteLabel,
                    timestamp: clock || undefined,
                    text: copyText,
                  }),
              }
            : {}),
        }
      : undefined

    return (
      <article
        className="group/human flex flex-col items-end gap-1.5 hover:[&_.vela-action-row]:opacity-100 focus-within:[&_.vela-action-row]:opacity-100"
        data-project-message={message.id}
        data-project-message-author="human"
      >
        {showInlineQuote && message.quotedMessage ? (
          <div className="max-w-[78%] px-2.5 py-1.5 rounded-[9px] bg-surface-subtle border-l-2 border-l-border-strong text-[12px] text-muted line-clamp-2">
            {message.quotedMessage.content}
          </div>
        ) : null}
        <div className="max-w-[78%] flex flex-col items-end gap-1.5">
          {trimmedContent ? (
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
          {clock ? (
            <span
              className={styles.msgTimestamp}
              title={fullTime}
              data-project-message-time={message.id}
            >
              {clock}
            </span>
          ) : null}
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
        projectSlug={projectSlug}
        target={target}
        message={message}
        senderLabel={senderLabel}
        ariaSenderName={authorLabel}
        clock={clock}
        fullTime={fullTime}
        showInlineQuote={showInlineQuote}
        sourceThreadId={sourceThreadId}
        terminalAddress={relayTerminalAddress}
        segments={segments}
      />
    )
  }

  const assistantActions = copyText
    ? {
        copyMarkdown: copyText,
        ...(onQuote
          ? {
              onReply: () =>
                onQuote({
                  messageId: message.id,
                  authorLabel,
                  timestamp: clock || undefined,
                  text: copyText,
                }),
            }
          : {}),
      }
    : undefined

  return (
    <article
      className={cn(
        msgStyles.assistant,
        consecutiveAgent &&
          (compact
            ? 'border-t border-t-hairline pt-4 -mt-1'
            : 'border-t border-t-hairline pt-5 -mt-1.5'),
      )}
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
        {clock ? (
          <span
            className={styles.msgTimestamp}
            title={fullTime}
            data-project-message-time={message.id}
          >
            {clock}
          </span>
        ) : null}
      </header>
      {showInlineQuote && message.quotedMessage ? (
        <div
          className="px-2.5 py-1.5 rounded-[9px] bg-surface-subtle border-l-2 border-l-border-strong text-[12px] text-muted line-clamp-2"
          data-project-message-quote={message.quotedMessage.id}
        >
          <span className="text-subtle mr-1.5">
            {t('projects.v3.messages.quotedReply')}:
          </span>
          {message.quotedMessage.content}
        </div>
      ) : null}
      <DisplaySegmentsView
        segments={segments}
        sessionId={`project:${projectSlug}:${target}`}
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

export function ProjectMessageStream({
  projectSlug,
  target,
  messages,
  hasMore,
  loading,
  loadingEarlier,
  loaded,
  error,
  compact = false,
  quotedRoot = null,
  terminalAddress,
  composerDraftKey,
  leadSlot,
  footerSlot,
  legacySessionHint,
  onOpenSession,
  onLoadEarlier,
  onSendFollowUp,
  onQuoteMessage,
}: {
  projectSlug: string
  target: 'channel' | string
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
  legacySessionHint?: string | null
  onOpenSession?: () => void
  onLoadEarlier?: () => void
  onSendFollowUp?: (text: string) => Promise<void>
  onQuoteMessage?: (quote: ReplyQuote) => void
}) {
  const { t } = useI18n()
  const inlineCtx = useProjectInlineContext()
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const followingRef = useRef(true)
  const loadingEarlierRef = useRef(loadingEarlier)
  loadingEarlierRef.current = loadingEarlier
  const [showJump, setShowJump] = useState(false)
  const lastMsgId = messages[messages.length - 1]?.id ?? null

  const focusTranscript = useCallback(() => {
    scrollRef.current?.focus({ preventScroll: true })
  }, [])

  const focusComposerInput = useCallback(() => {
    const root = scrollRef.current?.closest(
      '[data-project-main-pane], [data-project-thread-drilldown], [role="dialog"]',
    )
    root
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

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    followingRef.current = true
    setShowJump(false)
  }, [])

  useEffect(() => {
    if (lastMsgId && followingRef.current && !loadingEarlierRef.current) {
      scrollToBottom()
    }
  }, [lastMsgId, scrollToBottom])

  useEffect(() => {
    const contentEl = contentRef.current
    if (!contentEl || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (followingRef.current && !loadingEarlierRef.current) {
        scrollToBottom()
      }
    })
    observer.observe(contentEl)
    return () => observer.disconnect()
  }, [scrollToBottom])

  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = dist <= 48
    followingRef.current = nearBottom
    setShowJump(!nearBottom && messages.length > 0)
  }, [messages.length])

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
        <ImageViewerScope focusTranscript={focusTranscript}>
          <div className="relative flex flex-1 flex-col min-h-0">
            <div
              ref={scrollRef}
              className={cn(
                'flex-1 min-h-0 overflow-y-auto flex flex-col',
                compact ? 'px-3.5 py-3' : 'px-6 py-4',
              )}
              data-project-message-stream={`${projectSlug}:${target}`}
              onScroll={handleScroll}
            >
              <div
                ref={contentRef}
                className={cn(
                  'w-full mx-auto flex flex-col',
                  compact ? 'gap-5' : 'max-w-[720px] gap-[26px]',
                )}
              >
                {quotedRoot ? (
                  <ProjectQuotedRootBanner
                    key={quotedRoot.id}
                    quoted={quotedRoot}
                  />
                ) : null}
                {leadSlot}

                {error ? (
                  <div
                    className="px-3 py-2 rounded-[10px] border border-need-ring bg-need-soft text-accent-ink text-[12px]"
                    role="alert"
                    data-project-message-stream-error="true"
                  >
                    {error}
                  </div>
                ) : null}

                {hasMore && onLoadEarlier ? (
                  <div className="flex justify-center">
                    <button
                      type="button"
                      className={styles.btnOutline}
                      disabled={loadingEarlier}
                      data-project-load-earlier="true"
                      onClick={onLoadEarlier}
                    >
                      {loadingEarlier ? (
                        <StatusMark state="loading" size={12} />
                      ) : null}
                      <span>{t('projects.v3.messages.loadEarlier')}</span>
                    </button>
                  </div>
                ) : null}

                {loading && !loaded && messages.length === 0 ? (
                  <div className="flex items-center justify-center gap-2 py-8 text-[12.5px] text-subtle">
                    <StatusMark state="loading" size={13} />
                    <span>{t('projects.v3.messages.loading')}</span>
                  </div>
                ) : messages.length === 0 ? (
                  legacySessionHint && onOpenSession ? (
                    <div
                      className={styles.legacyHintCard}
                      data-project-legacy-history-hint={projectSlug}
                    >
                      <div className="flex items-start gap-2.5 min-w-0">
                        <History
                          size={14}
                          className="text-muted flex-none mt-0.5"
                          aria-hidden="true"
                        />
                        <span className="leading-[1.45]">
                          {legacySessionHint}
                        </span>
                      </div>
                      <button
                        type="button"
                        className={cn(styles.btnOutline, 'flex-none')}
                        data-project-legacy-open-session="true"
                        onClick={onOpenSession}
                      >
                        {t('projects.v3.messages.openSession')}
                      </button>
                    </div>
                  ) : (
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
                      terminalAddress={terminalAddress}
                      onQuote={handleQuote}
                    />
                  ))
                )}

                <MessageArtifactCards messageId="project:open-artifacts" />
                {footerSlot}
              </div>
            </div>

            {showJump ? (
              <button
                type="button"
                className="vela-tactile absolute bottom-3 left-1/2 -translate-x-1/2 z-10 inline-flex items-center gap-1.5 h-[28px] px-3 rounded-full border border-paper-edge bg-paper text-ink text-[12px] font-medium shadow-popover cursor-default hover:bg-surface-subtle"
                data-project-jump-latest="true"
                onClick={scrollToBottom}
              >
                <ArrowDown size={12} aria-hidden="true" />
                <span>{t('projects.v3.messages.jumpToBottom')}</span>
              </button>
            ) : null}
          </div>
        </ImageViewerScope>
      </ImageAnnotateContext.Provider>
    </IntelligentUiContext.Provider>
  )
}
