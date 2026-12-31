/**
 * Main-stage composer dock & live footer components for `HerdrChatView`:
 * `HerdrChatComposerDock` (live GUI `Composer`, side chat, model/effort/mode
 * picker, disconnected recovery banner, finished read-only bar, or sleeping bar)
 * and shared `HerdrChatViewProps`.
 */

import { Paperclip } from 'lucide-react'
import {
  type ReactNode,
  type RefObject,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { ComposerAttachment } from '../../shared/bridge.ts'
import type {
  HerdrDisconnectedInfo,
  HerdrScheduledSend,
  HerdrSnapshot,
  HerdrSnoozeState,
  HerdrTerminal,
  HerdrTerminalQueueState,
  HerdrTranscriptSearchAnchor,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { normalizeHerdrEngine } from '../../shared/herdr.ts'
import type { SessionArtifactsContextValue } from '../artifacts/artifact-context.tsx'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { Composer } from '../components/composer.tsx'
import {
  composerDraft,
  transferComposerDraft,
} from '../components/composer-drafts.ts'
import { HERDR_STOP_PATIENCE_MS } from '../components/composer-stop-guard.ts'
import type { ComposerSkillItem } from '../components/mention-trigger.ts'
import type { SlashCommandItem } from '../components/slash-commands.ts'
import { useI18n } from '../i18n.tsx'
import type { InlineCardIdSets } from '../projects/project-inline-context.tsx'
import { useHerdrCompactAndContinue } from './herdr-chat-hooks.ts'
import { chatStyles as styles } from './herdr-chat-styles.ts'
import { resolveHerdrComposerHints } from './herdr-composer-hints.ts'
import { HerdrContextRing } from './herdr-context-ring.tsx'
import { HerdrDisconnectedBanner } from './herdr-disconnected-banner.tsx'
import { HerdrFinishedBar, HerdrSleepingBar } from './herdr-finished-bar.tsx'
import { HerdrChatLiveFooter } from './herdr-live-preview-turn.tsx'
import { HerdrEditResendBanner } from './herdr-message-actions.tsx'
import {
  HerdrModelControl,
  type HerdrModelControlHandle,
} from './herdr-model-picker.tsx'
import { HerdrPermissionChip } from './herdr-permission-chip.tsx'
import { HerdrQueueDock } from './herdr-queue-dock.tsx'
import {
  HerdrScheduledSendBanner,
  HerdrScheduledSendButton,
  HerdrScheduledSendDialog,
} from './herdr-scheduled-send.tsx'
import { HerdrSideChatButton, HerdrSideChatStack } from './herdr-side-chat.tsx'
import { HerdrSnoozeBanner } from './herdr-snooze-shelf.tsx'
import { HerdrSuggestionChip } from './herdr-suggestion-chip.tsx'
import type { HerdrTopbarSlotCtx } from './herdr-topbar.tsx'
import {
  detectHerdrStatusError,
  HerdrErrorBanner,
  HerdrUsageLimitBanner,
} from './herdr-usage-limit.tsx'
import type { NewAgentPrefill } from './new-agent-dialog.tsx'
import type { ActiveHerdrStartup } from './use-herdr-launch.ts'
import { useHerdrQueueHotkeys } from './use-herdr-queue-hotkeys.ts'
import { useReplySuggestions } from './use-reply-suggestions.ts'
import type { HerdrDrawerTab, HerdrViewMode } from './view-helpers.ts'

export type HerdrChatViewProps = {
  terminal: HerdrTerminal
  herdrAppAvailable?: boolean
  snapshot?: HerdrSnapshot
  onSelectTerminal?: (address: string) => void
  onResumeTerminal?: (
    terminal: HerdrTerminal,
    reused: boolean,
    options?: { notice?: string; autoFocusComposer?: boolean },
  ) => void
  onNewAgent?: (prefill?: NewAgentPrefill) => void
  tier1Content?: ReactNode
  approvalSlot?: ReactNode
  bannerSlot?: ReactNode
  topbarSlot?: (ctx: HerdrTopbarSlotCtx) => ReactNode
  topbarExtraRight?: ReactNode
  streamFooterSlot?: ReactNode | ((ctx: InlineCardIdSets) => ReactNode)
  composerTopSlot?: ReactNode
  disableDrawer?: boolean
  onOpenArtifactExternal?: (artifactId: string) => void
  onCloseArtifactExternal?: () => void
  externalArtifactPanelOpen?: boolean
  onSessionArtifactsChange?: (ctx: SessionArtifactsContextValue | null) => void
  foldLeadingForwardedPrompt?: boolean | 'auto'
  shortcutsDisabled?: boolean
  allowShortcutsInDialog?: boolean
  sidebarCollapsed?: boolean
  isMac?: boolean
  onToggleSidebar?: () => void
  initialViewMode?: HerdrViewMode
  initialDrawer?: HerdrDrawerTab | null
  initialNotice?: string | null
  initialPendingMessage?: string | null
  initialFind?: {
    query: string
    seq: number
    anchor?: HerdrTranscriptSearchAnchor
  } | null
  autoFocusComposer?: boolean
  startupLaunch?: ActiveHerdrStartup | null
  onStartupComplete?: () => void
  onRemoved?: () => void
}

function StageNotice({ notice }: { notice: string | null }) {
  if (!notice) return null
  return (
    <div className={styles.noticeRow} role="alert">
      {notice}
    </div>
  )
}

export function HerdrChatComposerDock({
  terminal,
  snapshot,
  title,
  isLive,
  isGuiChat,
  isWorking,
  isMac = false,
  supportsSideChat,
  queue,
  queueBusy = false,
  scheduledSend,
  snooze,
  disconnected,
  notice,
  boundTranscript,
  detectedEngine,
  engineLabel,
  composerFocusSignal,
  slashCommands,
  engineSkills,
  supportsCompact = false,
  stageContainerRef,
  modelControlRef,
  modelErrorSlot,
  onSetModelErrorSlot,
  onAddSideQuote,
  onFocusComposer,
  onConfirmSend,
  onSend,
  onSteer,
  onQueueSendNow,
  onQueueEdit,
  onQueueRemove,
  onQueueClear,
  onStop,
  interruptedLocally = false,
  onOpenTerminal,
  editingResend = false,
  onCancelEdit,
  isFreshEmpty = false,
  showSubagents = false,
  showLiveStatus = false,
  onRefreshTranscript,
  onSelectTerminal,
  onResumeTerminal,
  onNewAgent,
  onRemoved,
  onScheduleError,
  composerTopSlot,
}: {
  terminal: HerdrTerminal
  snapshot?: HerdrSnapshot
  title: string
  isLive: boolean
  isGuiChat: boolean
  isWorking: boolean
  isMac?: boolean
  supportsSideChat: boolean
  queue?: HerdrTerminalQueueState
  queueBusy?: boolean
  scheduledSend?: HerdrScheduledSend
  snooze?: HerdrSnoozeState
  disconnected?: HerdrDisconnectedInfo
  notice: string | null
  boundTranscript: HerdrTranscriptState | null
  detectedEngine?: string
  engineLabel: string
  composerFocusSignal: number
  slashCommands?: readonly SlashCommandItem[]
  engineSkills?: readonly ComposerSkillItem[]
  supportsCompact?: boolean
  stageContainerRef?: RefObject<HTMLElement | null>
  modelControlRef: RefObject<HerdrModelControlHandle | null>
  modelErrorSlot: HTMLDivElement | null
  onSetModelErrorSlot: (el: HTMLDivElement | null) => void
  onAddSideQuote: (quoted: string) => void
  onFocusComposer: () => void
  onConfirmSend: () => void
  onSend: (
    text: string,
    attachments: ComposerAttachment[] | undefined,
    isCurrent: () => boolean,
  ) => Promise<boolean>
  onSteer: (
    text: string,
    attachments: ComposerAttachment[] | undefined,
    isCurrent: () => boolean,
  ) => Promise<boolean>
  onQueueSendNow: (id?: string) => void
  onQueueEdit: (id: string) => void
  onQueueRemove: (id: string) => void
  onQueueClear: () => void
  onStop: () => void
  interruptedLocally?: boolean
  onOpenTerminal: () => void
  editingResend?: boolean
  onCancelEdit?: () => void
  isFreshEmpty?: boolean
  showSubagents?: boolean
  showLiveStatus?: boolean
  onRefreshTranscript?: () => Promise<void>
  onSelectTerminal?: (address: string) => void
  onResumeTerminal?: (terminal: HerdrTerminal, reused: boolean) => void
  onNewAgent?: (prefill?: NewAgentPrefill) => void
  onRemoved?: () => void
  onScheduleError?: (message: string) => void
  composerTopSlot?: ReactNode
}): ReactNode {
  const { t } = useI18n()
  const [scheduleOpen, setScheduleOpen] = useState(false)
  const [scheduleSeedDraft, setScheduleSeedDraft] = useState(true)
  const [dismissedError, setDismissedError] = useState<{
    address: string
    signature: string
  } | null>(null)
  const activeAddressRef = useRef(terminal.address)
  activeAddressRef.current = terminal.address
  const draftKey = `herdr:${terminal.address}`
  const draft = composerDraft(draftKey)
  useSyncExternalStore(draft.subscribe, draft.snapshot)
  const isBlocked = terminal.status?.state === 'blocked'
  const liveFooter = (
    <HerdrChatLiveFooter
      terminal={terminal}
      boundTranscript={boundTranscript}
      snapshot={snapshot}
      isGuiChat={isGuiChat}
      isWorking={isWorking}
      showSubagents={showSubagents}
      showLiveStatus={showLiveStatus}
      onRefreshTranscript={onRefreshTranscript}
      onSelectTerminal={onSelectTerminal}
    />
  )
  const compactAndContinue = useHerdrCompactAndContinue({
    terminal,
    boundTranscript,
    isLive,
    isWorking,
    supportsCompact,
    handleSend: onSend,
    modelControlRef,
  })
  const queueHotkeys = useHerdrQueueHotkeys({
    enabled: isLive && isGuiChat,
    isMac,
    queue,
    isWorking,
    isBlocked,
    queueBusy,
    stageContainerRef,
    onQueueEdit,
    onQueueSendNow,
  })
  const {
    chips: replyChips,
    primaryIsClaude,
    dismissSuggestions,
  } = useReplySuggestions({
    address: terminal.address,
    engine: detectedEngine,
    isLive,
    isGuiChat,
    isWorking,
    isBlocked,
    isFreshEmpty,
    messages: boundTranscript?.messages,
    turn: terminal.turn,
    statusMs: terminal.status_ms,
  })
  const composerEmpty =
    !draft.text.trim() &&
    draft.files.length === 0 &&
    draft.replyQuotes.length === 0 &&
    !draft.waiting &&
    !editingResend
  const statusError = detectHerdrStatusError(terminal)
  const visibleStatusError =
    statusError &&
    !snooze &&
    !compactAndContinue?.usageLimit &&
    !(
      dismissedError?.address === terminal.address &&
      dismissedError.signature === statusError.signature
    )
      ? statusError
      : null
  const isSleeping = Boolean(snapshot?.sleeping?.[terminal.address])
  const effectiveDisconnected = isSleeping
    ? undefined
    : (disconnected ?? snapshot?.disconnected?.[terminal.address])
  const composerHints = resolveHerdrComposerHints({
    terminal,
    isLive,
    isGuiChat,
    isWorking,
    isBlocked,
    isSleeping,
    editingResend,
    composerEmpty,
    boundTranscript,
    queue,
    transportRetry: snapshot?.transportRetries?.[terminal.address],
    hasUsageLimit: Boolean(compactAndContinue?.usageLimit),
    interruptedLocally,
    replyChips,
  })
  const visibleReplyChips =
    composerEmpty && !composerHints.canEnterContinue ? replyChips : []
  if (!isLive) {
    const canResume = Boolean(
      boundTranscript &&
        (boundTranscript.binding.kind === 'file' ||
          boundTranscript.binding.kind === 'vela-rpc'),
    )
    return (
      <>
        {liveFooter}
        <div className={styles.composerDock}>
          <div className={styles.composerInner}>
            <StageNotice notice={notice} />
            {isSleeping ? (
              <HerdrSleepingBar
                terminal={terminal}
                onWakeTerminal={onResumeTerminal}
              />
            ) : (
              <HerdrFinishedBar
                terminal={terminal}
                snapshot={snapshot}
                canResume={canResume || undefined}
                onResumeTerminal={onResumeTerminal}
                onNewAgent={onNewAgent}
                onRemoved={onRemoved}
              />
            )}
          </div>
        </div>
      </>
    )
  }

  if (effectiveDisconnected) {
    return (
      <>
        {liveFooter}
        <div className={styles.composerDock}>
          <div className={styles.composerInner}>
            <StageNotice notice={notice} />
            <HerdrDisconnectedBanner
              terminal={terminal}
              disconnected={effectiveDisconnected}
              onOpenTerminal={isGuiChat ? onOpenTerminal : undefined}
              onReconnected={onResumeTerminal}
            />
          </div>
        </div>
      </>
    )
  }

  if (!isGuiChat) {
    if (!notice && !isSleeping) return null
    return (
      <div className={styles.composerDock}>
        <div className={styles.composerInner}>
          <StageNotice notice={notice} />
          {isSleeping ? (
            <HerdrSleepingBar
              terminal={terminal}
              onWakeTerminal={onResumeTerminal}
            />
          ) : null}
        </div>
      </div>
    )
  }

  const mentionSkills =
    normalizeHerdrEngine(detectedEngine) === 'codex' &&
    engineSkills &&
    engineSkills.length > 0
      ? engineSkills
      : undefined
  const steerShortcut = isMac ? '⌘↩' : 'Ctrl+Enter'
  const compactModelText = boundTranscript?.model || ''
  const detectedEngineName = agentDisplayName(detectedEngine)
  const modelFallback = (
    <span className={styles.engineBadge} title={engineLabel}>
      <AgentIcon engine={detectedEngine} size={compactModelText ? 13 : 14} />
      <span className={compactModelText ? 'truncate' : 'sr-only'}>
        {compactModelText || detectedEngineName}
      </span>
    </span>
  )

  return (
    <>
      {liveFooter}
      <div className={styles.composerDock}>
        <div className={styles.composerInner}>
          <StageNotice notice={notice} />
          {isSleeping ? (
            <div className="mb-2">
              <HerdrSleepingBar
                terminal={terminal}
                onWakeTerminal={onResumeTerminal}
              />
            </div>
          ) : null}
          <HerdrSideChatStack
            key={terminal.address}
            terminalAddress={terminal.address}
            onAddToMessage={onAddSideQuote}
          />
          {compactAndContinue?.usageLimit && !snooze ? (
            <HerdrUsageLimitBanner
              detail={compactAndContinue.usageLimit.detail}
              disabled={isWorking || isBlocked}
              onSwitchAndContinue={compactAndContinue.onSwitchAndContinue}
              onDismiss={compactAndContinue.onDismissUsageLimit}
            />
          ) : visibleStatusError ? (
            <HerdrErrorBanner
              detail={visibleStatusError.detail}
              onOpenTerminal={onOpenTerminal}
              onDismiss={() =>
                setDismissedError({
                  address: terminal.address,
                  signature: visibleStatusError.signature,
                })
              }
            />
          ) : null}
          <HerdrSnoozeBanner snooze={snooze} onError={onScheduleError} />
          <div ref={onSetModelErrorSlot} className="mb-2 empty:hidden" />
          {composerTopSlot}
          <HerdrQueueDock
            queue={queue}
            isWorking={isWorking}
            isBlocked={isBlocked}
            isMac={isMac}
            busy={queueBusy}
            onSendNow={onQueueSendNow}
            onEdit={onQueueEdit}
            onRemove={onQueueRemove}
            onClear={onQueueClear}
          />
          <HerdrScheduledSendBanner
            scheduled={scheduledSend}
            onEdit={() => {
              setScheduleSeedDraft(false)
              setScheduleOpen(true)
            }}
            onError={onScheduleError}
          />
          <HerdrScheduledSendDialog
            open={scheduleOpen}
            terminalAddress={terminal.address}
            existing={scheduledSend}
            seedFromDraft={scheduleSeedDraft}
            onOpenChange={setScheduleOpen}
          />
          <HerdrSuggestionChip
            suggestions={visibleReplyChips}
            primaryIsClaude={primaryIsClaude}
            disabled={isWorking || isBlocked}
            onSend={(text) => {
              dismissSuggestions()
              const targetAddress = terminal.address
              void onSend(
                text,
                undefined,
                () => activeAddressRef.current === targetAddress,
              )
            }}
            onEdit={(text) => {
              draft.write(text)
              onFocusComposer()
            }}
          />
          <Composer
            label={t('herdr.composer.label', { title })}
            runningPlaceholder={t('herdr.composer.runningPlaceholder', {
              shortcut: steerShortcut,
            })}
            ghostSuggestion={composerHints.ghostSuggestion}
            emptyEnterContinue={
              composerHints.canEnterContinue
                ? {
                    placeholder: t('chat.composer.enterToContinue'),
                    message: 'Continue',
                  }
                : undefined
            }
            draftKey={draftKey}
            focusSignal={composerFocusSignal}
            running={isWorking}
            allowAttachments
            slashCommands={slashCommands}
            mentionTarget={{ kind: 'herdr', address: terminal.address }}
            mentionSkills={mentionSkills}
            typeFocusContainerRef={stageContainerRef}
            enableTypeFocus
            onQueuePopLast={queueHotkeys.popLastQueued}
            onQueueSteerFirst={queueHotkeys.steerFirstQueued}
            sendLabel={
              isWorking
                ? t('herdr.composer.queueFollowUp')
                : t('herdr.composer.send')
            }
            sendTitle={
              isWorking
                ? t('herdr.composer.queueFollowUpTitle')
                : t('herdr.composer.sendTitle')
            }
            steerLabel={t('herdr.composer.steerNow')}
            steerTitle={
              isMac
                ? t('herdr.composer.steerTitleMac')
                : t('herdr.composer.steerTitleOther')
            }
            headerSlot={
              editingResend && onCancelEdit ? (
                <HerdrEditResendBanner onCancel={onCancelEdit} />
              ) : undefined
            }
            toolbarEnd={
              <HerdrContextRing
                usage={boundTranscript?.contextUsage}
                onCompact={compactAndContinue?.onCompact}
                compactDisabled={compactAndContinue?.compactDisabled}
              />
            }
            onConfirm={onConfirmSend}
            onSend={onSend}
            onSteer={isWorking ? onSteer : undefined}
            onStop={isWorking ? onStop : undefined}
            stopPatienceMs={HERDR_STOP_PATIENCE_MS}
            renderToolbar={({ pickFiles }) => (
              <>
                <button
                  type="button"
                  className={styles.attachBtn}
                  aria-label={t('herdr.composer.attachAria')}
                  title={t('herdr.composer.attachTitle')}
                  onClick={pickFiles}
                >
                  <Paperclip size={15} aria-hidden="true" />
                </button>
                {supportsSideChat ? (
                  <HerdrSideChatButton
                    terminalAddress={terminal.address}
                    className={styles.attachBtn}
                    onFocus={onFocusComposer}
                  />
                ) : null}
                <HerdrScheduledSendButton
                  active={Boolean(scheduledSend)}
                  className={styles.attachBtn}
                  onClick={() => {
                    setScheduleSeedDraft(true)
                    setScheduleOpen(true)
                  }}
                />
                <HerdrModelControl
                  controlRef={modelControlRef}
                  terminal={terminal}
                  transcriptModel={boundTranscript?.model}
                  transcriptEffort={boundTranscript?.effort}
                  transcriptMode={boundTranscript?.permissionMode}
                  fallbackLabel={engineLabel}
                  fallbackClassName={styles.engineBadge}
                  onOpenTerminal={onOpenTerminal}
                  onContinue={compactAndContinue?.onContinue}
                  errorContainer={modelErrorSlot}
                  fallback={modelFallback}
                />
                <HerdrPermissionChip
                  terminal={terminal}
                  transcriptPermissionMode={boundTranscript?.permissionMode}
                  isFreshEmpty={isFreshEmpty}
                  disabled={isBlocked}
                  onTerminalReplaced={
                    onResumeTerminal
                      ? (next) => {
                          if (next.address !== terminal.address) {
                            transferComposerDraft(
                              `herdr:${terminal.address}`,
                              `herdr:${next.address}`,
                            )
                          }
                          onResumeTerminal(next, false)
                        }
                      : undefined
                  }
                  onError={onScheduleError}
                />
              </>
            )}
          />
        </div>
      </div>
    </>
  )
}
