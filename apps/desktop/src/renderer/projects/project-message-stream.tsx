/**
 * Pure `Channel / Thread Message Log` stream for Vela Projects v3 (`1A`):
 * - Renders ONLY canonical `ProjectMessage[]`: human messages (with timestamp)
 *   and Coordinator/Thread `post_message` via `DisplaySegmentsView` (Markdown,
 *   Intelligent UI MDX, clickable `[[thread:<id>]]` pills, inline Proposals /
 *   P2P cards) plus `attached_outputs` cards (`artifact`, `file`, `url`).
 * - ZERO thinking blocks, ZERO tool calls, ZERO raw CLI chatter, ZERO
 *   `no_reply_needed` bubbles.
 */

import {
  ArrowDown,
  ChevronRight,
  ExternalLink,
  FileCode2,
  Globe,
  History,
  Paperclip,
  Sparkles,
} from 'lucide-react'
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { CanonicalDisplaySegment } from '../../shared/display-projection/types.ts'
import {
  isProjectInterAgentMessage,
  normalizeSafeLibraryRelativePath,
  type ProjectAttachedOutput,
  type ProjectMessage,
} from '../../shared/projects.ts'
import { MessageArtifactCards } from '../artifacts/artifact-card.tsx'
import { useSessionArtifactsContext } from '../artifacts/artifact-context.tsx'
import { DisplaySegmentsView } from '../components/display-segments-view.tsx'
import { styles as msgStyles } from '../components/message-styles.ts'
import { formatClock, formatFullTime } from '../format.ts'
import { formatHerdrCwd } from '../herdr/view-helpers.ts'
import { useI18n } from '../i18n.tsx'
import {
  IntelligentUiContext,
  type IntelligentUiContextValue,
  useIntelligentUiScopeCleanup,
} from '../intelligent-ui/index.ts'
import { boundIntelligentUiId } from '../intelligent-ui/intelligent-ui-lifecycle.ts'
import { cn } from '../ui/cn.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import { useRevealableDisclosure } from './project-forwarded-turn.tsx'
import {
  type ProjectInlineContextValue,
  useProjectInlineContext,
} from './project-inline-context.tsx'
import { ProjectQuotedRootBanner } from './project-message-controls.tsx'
import {
  openAttachedOutput,
  parseSafeHttpUrl,
  projectMessageDisplaySegments,
} from './project-message-helpers.ts'
import type { QuotedRootSnapshot } from './project-messages-store.ts'
import { projectStyles as styles } from './project-styles.ts'

function ProjectAttachedOutputs({
  messageId,
  outputs,
  sourceThreadId,
}: {
  messageId?: string
  outputs: readonly ProjectAttachedOutput[]
  sourceThreadId?: string
}) {
  const { t } = useI18n()
  const inlineCtx = useProjectInlineContext()
  const artifactsCtx = useSessionArtifactsContext()
  const [outputError, setOutputError] = useState<string | null>(null)

  const renderedArtifactPaths = useMemo(() => {
    if (!artifactsCtx || !messageId) return null
    const cards = artifactsCtx.workspaceArtifactsForMessage(messageId)
    if (cards.length === 0) return null
    const paths = new Set<string>()
    for (const item of cards) {
      if (item.source.kind === 'project-library') {
        paths.add(item.source.path)
      }
    }
    return paths.size > 0 ? paths : null
  }, [artifactsCtx, messageId])

  const visibleOutputs = useMemo(
    () =>
      renderedArtifactPaths
        ? outputs.filter((output) => {
            if (output.kind !== 'artifact') return true
            const rel = normalizeSafeLibraryRelativePath(output.pathOrUrl)
            return !rel || !renderedArtifactPaths.has(rel)
          })
        : outputs,
    [outputs, renderedArtifactPaths],
  )

  if (visibleOutputs.length === 0) return null

  const handleActivate = async (output: ProjectAttachedOutput) => {
    setOutputError(null)
    const err = await openAttachedOutput(output, {
      sourceThreadId,
      isRemote: inlineCtx?.isRemote,
      invalidUrlMessage: t('projects.v3.outputs.invalidUrl'),
      invalidPathMessage: t('projects.v3.outputs.invalidPath'),
      remoteFileUnavailableMessage: t(
        'projects.v3.outputs.remoteFileUnavailable',
      ),
      onOpenArtifact: inlineCtx?.onOpenArtifact,
    })
    if (err) setOutputError(err)
  }

  return (
    <div className={styles.attachedList} data-project-attached-outputs="true">
      {visibleOutputs.map((output, idx) => {
        const key = `${output.kind}:${output.pathOrUrl}:${idx}`
        const kindLabel =
          output.kind === 'artifact'
            ? t('projects.v3.outputs.artifactKind')
            : output.kind === 'file'
              ? t('projects.v3.outputs.fileKind')
              : t('projects.v3.outputs.urlKind')
        const ariaLabel =
          output.kind === 'artifact'
            ? t('projects.v3.outputs.openArtifact', { label: output.label })
            : output.kind === 'file'
              ? t('projects.v3.outputs.revealFile', { label: output.label })
              : t('projects.v3.outputs.openUrl', { label: output.label })
        const parsedUrl =
          output.kind === 'url' ? parseSafeHttpUrl(output.pathOrUrl) : null
        const detailPath =
          output.kind === 'url'
            ? (parsedUrl?.display ?? output.pathOrUrl)
            : formatHerdrCwd(output.pathOrUrl)

        return (
          <button
            key={key}
            type="button"
            className={styles.attachedCard}
            aria-label={ariaLabel}
            data-attached-output-kind={output.kind}
            data-attached-output-target={output.pathOrUrl}
            onClick={() => void handleActivate(output)}
          >
            <span className={styles.attachedIcon} aria-hidden="true">
              {output.kind === 'artifact' ? (
                <Sparkles size={13} />
              ) : output.kind === 'file' ? (
                <FileCode2 size={13} />
              ) : (
                <Globe size={13} />
              )}
            </span>
            <span className={styles.attachedInfo}>
              <span className={styles.attachedTitleRow}>
                <span className={styles.attachedLabel}>{output.label}</span>
                <span className={styles.attachedKindPill}>{kindLabel}</span>
              </span>
              {output.description ? (
                <span className={styles.attachedDesc}>
                  {output.description}
                </span>
              ) : null}
              <span className={styles.attachedMeta}>{detailPath}</span>
            </span>
            <ExternalLink
              size={12}
              className="text-subtle flex-none mt-0.5"
              aria-hidden="true"
            />
          </button>
        )
      })}
      {outputError ? (
        <p
          className="m-0 text-[11.5px] text-accent-ink"
          role="alert"
          data-attached-output-error="true"
        >
          {outputError}
        </p>
      ) : null}
    </div>
  )
}

function extractRelaySnippet(content: string): string {
  const lines = content.split(/\r?\n/)
  for (const raw of lines) {
    const cleaned = raw
      .replace(/^\s*#{1,6}\s+/, '')
      .replace(/^\s*[-*+]\s+/, '')
      .replace(/^\s*>\s?/, '')
      .replace(/\[\[thread:[^\]|]+(?:\|([^\]]+))?\]\]/g, (_, label) =>
        label ? String(label).trim() : '',
      )
      .replace(/[*_`~]+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (cleaned) {
      return cleaned.length > 140 ? `${cleaned.slice(0, 140)}…` : cleaned
    }
  }
  return ''
}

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
  if (segments.length === 0) return Boolean(message.proposalId)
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
  suppressQuoteId,
}: {
  projectSlug: string
  target: string
  message: ProjectMessage
  suppressQuoteId?: string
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

  const segments = useMemo(
    () =>
      message.author.kind === 'human' || message.author.kind === 'system'
        ? []
        : projectMessageDisplaySegments(message),
    [message],
  )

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
    return (
      <article
        className="flex flex-col items-end gap-1"
        data-project-message={message.id}
        data-project-message-author="human"
      >
        {showInlineQuote && message.quotedMessage ? (
          <div className="max-w-[78%] px-2.5 py-1.5 rounded-[9px] bg-surface-subtle border-l-2 border-l-border-strong text-[12px] text-muted line-clamp-2">
            {message.quotedMessage.content}
          </div>
        ) : null}
        {message.content.trim() ? (
          <div className={msgStyles.bubble}>{message.content}</div>
        ) : null}
        {message.attachedOutputs?.length ? (
          <div className="max-w-[78%] w-full">
            <ProjectAttachedOutputs
              outputs={message.attachedOutputs}
              sourceThreadId={sourceThreadId}
            />
          </div>
        ) : null}
        {clock ? (
          <span
            className={cn(styles.msgTimestamp, 'px-1')}
            title={fullTime}
            data-project-message-time={message.id}
          >
            {clock}
          </span>
        ) : null}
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
        segments={segments}
      />
    )
  }

  if (isHiddenProposalOnlyMessage(message, segments, inlineCtx)) {
    return null
  }

  return (
    <article
      className={msgStyles.assistant}
      data-project-message={message.id}
      data-project-message-author={message.author.kind}
    >
      <header className={msgStyles.turnHeader}>
        <span className="text-[12.5px] font-semibold text-ink">
          {authorLabel}
        </span>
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
  leadSlot,
  footerSlot,
  legacySessionHint,
  onOpenSession,
  onLoadEarlier,
  onSendFollowUp,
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
  leadSlot?: ReactNode
  footerSlot?: ReactNode
  legacySessionHint?: string | null
  onOpenSession?: () => void
  onLoadEarlier?: () => void
  onSendFollowUp?: (text: string) => Promise<void>
}) {
  const { t } = useI18n()
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const followingRef = useRef(true)
  const loadingEarlierRef = useRef(loadingEarlier)
  loadingEarlierRef.current = loadingEarlier
  const [showJump, setShowJump] = useState(false)
  const lastMsgId = messages[messages.length - 1]?.id ?? null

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

  const emptyLabel =
    target === 'channel'
      ? t('projects.v3.messages.emptyChannel')
      : t('projects.v3.messages.emptyThread')

  return (
    <IntelligentUiContext.Provider value={iuiValue}>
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
              compact ? 'gap-3.5' : 'max-w-[720px] gap-4',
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
                    <span className="leading-[1.45]">{legacySessionHint}</span>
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
              messages.map((message, idx) => (
                <ProjectMessageRow
                  key={message.id}
                  projectSlug={projectSlug}
                  target={target}
                  message={message}
                  suppressQuoteId={idx === 0 ? quotedRoot?.id : undefined}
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
    </IntelligentUiContext.Provider>
  )
}
