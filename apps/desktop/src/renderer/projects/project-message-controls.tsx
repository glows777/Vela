/**
 * Shared Projects v3 (`1A`) conversation controls:
 * - Quiet `[ Messages | Session ]` segmented toggle (`MacSegmented`)
 * - Shared `Artifacts · N` topbar trigger (`ProjectArtifactsTriggerButton`)
 * - Active PR / URL Subscriptions badge strip & Quoted Root banner
 * - Clean Message Composer wired to `sendMessage` with draft presence hook
 */

import {
  AppWindow,
  ChevronDown,
  ChevronUp,
  GitPullRequest,
  Globe,
  Paperclip,
  Quote,
} from 'lucide-react'
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { ComposerAttachment, Message } from '../../shared/bridge.ts'
import type {
  HerdrQueueAttachmentInput,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import type {
  ProjectMessage,
  ProjectSubscriptionSummary,
  ProjectTurnStatus,
} from '../../shared/projects.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { Composer } from '../components/composer.tsx'
import { composerDraft } from '../components/composer-drafts.ts'
import { HERDR_STOP_PATIENCE_MS } from '../components/composer-stop-guard.ts'
import { errorMessage } from '../errors.ts'
import { formatClock, formatFullTime } from '../format.ts'
import {
  prepareHerdrSendAttachments,
  toHerdrQueueAttachments,
} from '../herdr/herdr-chat-hooks.ts'
import { chatStyles } from '../herdr/herdr-chat-styles.ts'
import { HerdrContextRing } from '../herdr/herdr-context-ring.tsx'
import {
  HerdrModelControl,
  type HerdrModelControlHandle,
} from '../herdr/herdr-model-picker.tsx'
import { HerdrPermissionChip } from '../herdr/herdr-permission-chip.tsx'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { vela } from '../vela.ts'
import {
  buildSafePrUrl,
  formatSubscriptionUrlLabel,
  getDesktopBridge,
  parseSafeHttpUrl,
} from './project-message-helpers.ts'
import {
  projectMessageComposerDraftKey,
  type QuotedRootSnapshot,
  trackProjectMessageDraftKey,
} from './project-messages-store.ts'
import { projectStyles as styles } from './project-styles.ts'
import {
  findRetryableHumanPrompt,
  isProjectTurnActive,
  ProjectTurnStatusBar,
} from './project-turn-status-bar.tsx'

export type ProjectConversationViewMode = 'messages' | 'session'

export function ProjectArtifactsTriggerButton({
  count,
  active = false,
  responsiveLabel = false,
  dataAttr,
  onClick,
}: {
  count: number
  active?: boolean
  responsiveLabel?: boolean
  dataAttr: 'project' | 'fullscreen'
  onClick: () => void
}) {
  const { t } = useI18n()
  if (count <= 0) return null
  const label = t('projects.topbar.artifactsCountAria', { count })
  const attr =
    dataAttr === 'project'
      ? { 'data-project-artifacts-btn': 'true' }
      : { 'data-fullscreen-artifacts-btn': 'true' }
  return (
    <button
      type="button"
      className={styles.overviewToggle}
      data-active={active ? 'true' : undefined}
      aria-pressed={dataAttr === 'project' ? active : undefined}
      aria-label={label}
      title={label}
      data-artifact-count={count}
      {...attr}
      onClick={onClick}
    >
      <AppWindow size={14} aria-hidden="true" />
      <span className={responsiveLabel ? 'hidden @[620px]:inline' : undefined}>
        {t('projects.topbar.artifacts')}
      </span>
      <span
        className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-fill-quiet font-mono text-[11px] font-medium leading-none text-muted tabular-nums"
        aria-hidden="true"
      >
        {count}
      </span>
    </button>
  )
}

export function ProjectInlineQuotePreview({
  quoted,
  showLabel = true,
  className,
}: {
  quoted: NonNullable<ProjectMessage['quotedMessage']>
  showLabel?: boolean
  className?: string
}) {
  const { t } = useI18n()
  return (
    <div
      className={cn(
        'px-2.5 py-1.5 rounded-[9px] bg-surface-subtle border-l-2 border-l-border-strong text-[12px] text-muted line-clamp-2',
        className,
      )}
      data-project-message-quote={showLabel ? quoted.id : undefined}
    >
      {showLabel ? (
        <span className="text-subtle mr-1.5">
          {t('projects.v3.messages.quotedReply')}:
        </span>
      ) : null}
      {quoted.content}
    </div>
  )
}

export function ProjectMessageModeSwitch({
  value,
  onChange,
  sessionDisabled = false,
  compact = false,
  dataAttr,
}: {
  value: ProjectConversationViewMode
  onChange: (next: ProjectConversationViewMode) => void
  sessionDisabled?: boolean
  compact?: boolean
  dataAttr: string
}) {
  const { t } = useI18n()
  return (
    <div data-project-mode-switch={dataAttr} className="flex-none">
      <MacSegmented<ProjectConversationViewMode>
        label={t('projects.v3.mode.aria')}
        value={value}
        onChange={onChange}
        className={
          compact ? '[&_label]:h-[22px] [&_label]:px-[8px]' : undefined
        }
        options={[
          { value: 'messages', label: t('projects.v3.mode.messages') },
          {
            value: 'session',
            label: t('projects.v3.mode.session'),
            disabled: sessionDisabled,
            title: sessionDisabled
              ? t('projects.v3.mode.sessionUnavailable')
              : undefined,
          },
        ]}
      />
    </div>
  )
}

export function ProjectSubscriptionBadges({
  threadId,
  subscriptions,
}: {
  threadId: string
  subscriptions: readonly ProjectSubscriptionSummary[]
}) {
  const { t } = useI18n()
  if (subscriptions.length === 0) return null

  const openUrl = (rawUrl: string) => {
    const parsed = parseSafeHttpUrl(rawUrl)
    const bridge = getDesktopBridge()
    if (parsed && bridge?.openMessageLink) {
      void bridge.openMessageLink(parsed.href).catch(() => {})
    }
  }

  return (
    <section
      className={styles.subscriptionBar}
      aria-label={t('projects.v3.subscriptions.aria')}
      data-thread-subscriptions={threadId}
    >
      {subscriptions.map((sub) => {
        if (sub.kind === 'pr') {
          const ci = sub.ciStatus?.toLowerCase() ?? ''
          const prUrl = buildSafePrUrl(sub.repo, sub.prNumber)
          const dotClass =
            ci === 'failing' || ci === 'failure' || ci === 'error'
              ? 'bg-accent'
              : sub.merged || ci === 'passing' || ci === 'success'
                ? 'bg-done'
                : 'bg-subtle'
          return (
            <button
              key={sub.id}
              type="button"
              className={styles.subscriptionBadge}
              disabled={!prUrl}
              data-thread-sub-pr={`${sub.repo}#${sub.prNumber}`}
              title={t('projects.v3.subscriptions.prTitle', {
                repo: sub.repo,
                number: sub.prNumber,
                state: sub.merged ? 'merged' : sub.state,
              })}
              onClick={() => {
                if (prUrl) openUrl(prUrl)
              }}
            >
              <GitPullRequest size={11} aria-hidden="true" />
              <span>#{sub.prNumber}</span>
              <span
                className={cn('size-[6px] rounded-full flex-none', dotClass)}
                aria-hidden="true"
              />
            </button>
          )
        }
        return (
          <button
            key={sub.id}
            type="button"
            className={styles.subscriptionBadge}
            data-thread-sub-url={sub.id}
            title={t('projects.v3.subscriptions.urlTitle', { url: sub.url })}
            onClick={() => openUrl(sub.url)}
          >
            <Globe size={11} aria-hidden="true" />
            <span className="truncate max-w-[160px]">
              {formatSubscriptionUrlLabel(sub.url)}
            </span>
            {sub.lastStatus > 0 ? (
              <span className="text-subtle tabular-nums">{sub.lastStatus}</span>
            ) : null}
          </button>
        )
      })}
    </section>
  )
}

export function ProjectQuotedRootBanner({
  quoted,
}: {
  quoted: QuotedRootSnapshot
}) {
  const { t, locale } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const iso = new Date(quoted.timestamp).toISOString()
  const clock = formatClock(iso, locale)
  const fullTime = formatFullTime(iso, locale)
  const isLong =
    quoted.content.length > 220 || quoted.content.split('\n').length > 3

  return (
    <section
      className={styles.quotedRootBanner}
      aria-label={t('projects.v3.thread.quotedRootLabel')}
      data-thread-quoted-root={quoted.id}
    >
      <div className={styles.quotedRootHead}>
        <span className="inline-flex items-center gap-1.5">
          <Quote size={11} aria-hidden="true" />
          <span>{t('projects.v3.thread.quotedRootLabel')}</span>
        </span>
        {clock ? (
          <span className={styles.msgTimestamp} title={fullTime}>
            {clock}
          </span>
        ) : null}
      </div>
      <p
        className={cn(
          styles.quotedRootText,
          isLong && !expanded && 'line-clamp-3',
        )}
      >
        {quoted.content}
      </p>
      {isLong ? (
        <button
          type="button"
          className={styles.quotedRootToggle}
          aria-expanded={expanded}
          data-thread-quoted-root-toggle="true"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? (
            <>
              <ChevronUp size={11} aria-hidden="true" />
              <span>{t('projects.v3.thread.showLess')}</span>
            </>
          ) : (
            <>
              <ChevronDown size={11} aria-hidden="true" />
              <span>{t('projects.v3.thread.showMore')}</span>
            </>
          )}
        </button>
      ) : null}
    </section>
  )
}

export function ProjectMessageComposer(props: {
  draftKey?: string
  target?: 'channel' | string
  messages?: readonly ProjectMessage[]
  turnStatus?: ProjectTurnStatus | null
  herdrSnapshot?: HerdrSnapshot
  placeholder: string
  sendAria: string
  disabled?: boolean
  compact?: boolean
  running?: boolean
  terminal?: HerdrTerminal
  boundTranscript?: HerdrTranscriptState<Message> | null
  fallbackEngine?: string
  fallbackModel?: string
  typeFocusContainerRef?: RefObject<HTMLElement | null>
  inputDataAttr: string
  sendDataAttr: string
  statusSlot?: ReactNode
  queueSlot?: ReactNode
  editBannerSlot?: ReactNode
  toolbarExtraRight?: ReactNode
  hint?: ReactNode
  onSend: (
    text: string,
    attachments?: HerdrQueueAttachmentInput[],
  ) => Promise<void>
  onSteer?: (
    text: string,
    attachments?: HerdrQueueAttachmentInput[],
  ) => Promise<void>
  onQueuePopLast?: () => boolean
  onQueueSteerFirst?: () => boolean
  onStop?: () => void
  onOpenSession?: () => void
  onOpenTerminal?: () => void
  onOpenSettings?: () => void
  onDraftChange?: (hasDraft: boolean) => void
}) {
  const {
    draftKey,
    target,
    messages,
    turnStatus,
    terminal,
    boundTranscript,
    onSend,
    onSteer,
    onStop,
  } = props
  const disabled = props.disabled ?? false
  const compact = props.compact ?? false
  const { t } = useI18n()
  const effectiveKey = draftKey
    ? projectMessageComposerDraftKey(draftKey)
    : `project-msg:ephemeral:${props.inputDataAttr}`
  useEffect(() => {
    if (draftKey) trackProjectMessageDraftKey(draftKey)
  }, [draftKey])

  const draft = composerDraft(effectiveKey)
  useSyncExternalStore(draft.subscribe, draft.snapshot, draft.snapshot)
  const [sendError, setSendError] = useState<string | null>(null)
  const [modelErrorSlot, setModelErrorSlot] = useState<HTMLDivElement | null>(
    null,
  )
  const internalModelRef = useRef<HerdrModelControlHandle>(null)
  const onDraftChangeRef = useRef(props.onDraftChange)
  onDraftChangeRef.current = props.onDraftChange

  const isLiveTerminal = terminal?.state === 'live'
  const isTurnRunning =
    props.running ?? isProjectTurnActive(turnStatus, terminal)
  const retryableHumanPrompt =
    target !== undefined && messages
      ? findRetryableHumanPrompt(target, messages, turnStatus)
      : null
  const lastMsg = messages?.[messages.length - 1]
  const lastMessageIsAgent = Boolean(
    lastMsg &&
      (target === 'channel'
        ? lastMsg.author.kind === 'coordinator'
        : lastMsg.author.kind === 'thread'),
  )

  const hasDraft =
    draft.text.trim().length > 0 ||
    draft.files.length > 0 ||
    draft.replyQuotes.length > 0
  useEffect(() => {
    onDraftChangeRef.current?.(hasDraft)
  }, [hasDraft])
  useEffect(
    () => () => {
      onDraftChangeRef.current?.(false)
    },
    [],
  )

  const isBlocked = terminal?.status?.state === 'blocked'
  const resolvedEngine =
    props.fallbackEngine || terminal?.engine || terminal?.argv[0] || 'claude'
  const resolvedModelText =
    boundTranscript?.model ||
    props.fallbackModel ||
    agentDisplayName(resolvedEngine)

  const handleStop = useCallback(() => {
    if (onStop) {
      onStop()
      return
    }
    if (terminal?.state !== 'live') return
    void vela.herdr
      .interrupt(terminal.address)
      .catch((cause) => setSendError(errorMessage(cause)))
  }, [onStop, terminal])

  const submitPayload = useCallback(
    async (
      handler:
        | ((
            text: string,
            attachments?: HerdrQueueAttachmentInput[],
          ) => Promise<void>)
        | undefined,
      text: string,
      attachments: ComposerAttachment[] | undefined,
    ): Promise<boolean> => {
      if (disabled || !handler) return false
      const prepared = prepareHerdrSendAttachments(attachments, t)
      if (!prepared.ok) {
        setSendError(prepared.error)
        return false
      }
      const queueAttachments = toHerdrQueueAttachments(attachments)
      if (!text.trim() && !queueAttachments?.length) return false
      setSendError(null)
      try {
        await handler(text, queueAttachments)
        return true
      } catch (cause) {
        setSendError(errorMessage(cause))
        return false
      }
    },
    [disabled, t],
  )

  const handleComposerSend = useCallback(
    (text: string, attachments: ComposerAttachment[] | undefined) =>
      submitPayload(onSend, text, attachments),
    [onSend, submitPayload],
  )
  const handleComposerSteer = useCallback(
    (text: string, attachments: ComposerAttachment[] | undefined) =>
      submitPayload(onSteer, text, attachments),
    [onSteer, submitPayload],
  )

  const staticEngineChip =
    props.onOpenSettings && !disabled ? (
      <button
        type="button"
        className={cn(
          chatStyles.engineBadge,
          'vela-tactile border-0 bg-transparent cursor-default hover:bg-fill-quiet hover:text-ink',
        )}
        title={t('projects.v3.composer.modelSettingsTitle')}
        data-project-composer-model-fallback="true"
        onClick={props.onOpenSettings}
      >
        <AgentIcon engine={resolvedEngine} size={13} />
        <span className="truncate">{resolvedModelText}</span>
      </button>
    ) : (
      <span
        className={chatStyles.engineBadge}
        title={resolvedModelText}
        data-project-composer-model-fallback="true"
      >
        <AgentIcon engine={resolvedEngine} size={13} />
        <span className="truncate">{resolvedModelText}</span>
      </span>
    )

  return (
    <div
      className={
        compact
          ? 'flex-none px-3 pt-2 pb-3 border-t border-t-hairline bg-paper flex flex-col gap-1.5'
          : 'flex-none px-6 pb-4 pt-1.5 bg-canvas'
      }
    >
      <div
        className={cn(
          'flex flex-col gap-1.5',
          !compact && 'max-w-[720px] mx-auto w-full',
        )}
      >
        {target !== undefined ? (
          <ProjectTurnStatusBar
            target={target}
            turnStatus={turnStatus ?? null}
            terminal={terminal}
            herdrSnapshot={props.herdrSnapshot}
            boundTranscript={boundTranscript}
            lastMessageIsAgent={lastMessageIsAgent}
            compact={compact}
            disabled={disabled}
            onRetry={
              !disabled && retryableHumanPrompt
                ? () =>
                    void onSend(retryableHumanPrompt).catch((cause) =>
                      setSendError(errorMessage(cause)),
                    )
                : undefined
            }
            onSwitchModel={
              !disabled && isLiveTerminal
                ? () => internalModelRef.current?.openModel()
                : undefined
            }
            onOpenSession={props.onOpenSession}
            onOpenTerminal={props.onOpenTerminal}
          />
        ) : null}
        {props.statusSlot}
        {sendError ? (
          <p className="m-0 px-1 text-[11.5px] text-accent-ink" role="alert">
            {sendError}
          </p>
        ) : null}
        <div ref={setModelErrorSlot} className="empty:hidden" />
        {props.queueSlot}
        <Composer
          label={props.placeholder}
          runningPlaceholder={props.placeholder}
          draftKey={effectiveKey}
          running={isTurnRunning}
          disabled={disabled}
          allowAttachments={!disabled}
          inputDataAttr={props.inputDataAttr}
          sendDataAttr={props.sendDataAttr}
          mentionTarget={
            isLiveTerminal && terminal && !disabled
              ? { kind: 'herdr', address: terminal.address }
              : null
          }
          typeFocusContainerRef={props.typeFocusContainerRef}
          enableTypeFocus={!compact && !disabled}
          sendLabel={props.sendAria}
          sendTitle={props.sendAria}
          onSend={handleComposerSend}
          onSteer={
            isTurnRunning && !disabled && onSteer
              ? handleComposerSteer
              : undefined
          }
          onQueuePopLast={disabled ? undefined : props.onQueuePopLast}
          onQueueSteerFirst={disabled ? undefined : props.onQueueSteerFirst}
          onStop={
            isTurnRunning && !disabled && (onStop || isLiveTerminal)
              ? handleStop
              : undefined
          }
          stopPatienceMs={HERDR_STOP_PATIENCE_MS}
          headerSlot={props.editBannerSlot}
          hint={props.hint}
          toolbarEnd={
            <>
              <HerdrContextRing usage={boundTranscript?.contextUsage} />
              {props.toolbarExtraRight}
            </>
          }
          renderToolbar={({ pickFiles }) => (
            <>
              <button
                type="button"
                className={chatStyles.attachBtn}
                disabled={disabled}
                aria-label={t('herdr.composer.attachAria')}
                title={t('herdr.composer.attachTitle')}
                data-project-composer-attach="true"
                onClick={pickFiles}
              >
                <Paperclip size={15} aria-hidden="true" />
              </button>
              {!disabled && isLiveTerminal && terminal ? (
                <HerdrModelControl
                  controlRef={internalModelRef}
                  terminal={terminal}
                  transcriptModel={boundTranscript?.model}
                  transcriptEffort={boundTranscript?.effort}
                  transcriptMode={boundTranscript?.permissionMode}
                  fallbackLabel={resolvedModelText}
                  fallbackClassName={chatStyles.engineBadge}
                  onOpenTerminal={props.onOpenTerminal ?? props.onOpenSession}
                  errorContainer={modelErrorSlot}
                  fallback={staticEngineChip}
                />
              ) : (
                staticEngineChip
              )}
              {!compact && isLiveTerminal && terminal ? (
                <HerdrPermissionChip
                  terminal={terminal}
                  transcriptPermissionMode={boundTranscript?.permissionMode}
                  disabled={disabled || isBlocked}
                  onError={setSendError}
                />
              ) : null}
            </>
          )}
        />
      </div>
    </div>
  )
}
