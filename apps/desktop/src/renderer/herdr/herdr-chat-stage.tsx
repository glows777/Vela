/**
 * Main-stage rendering components for `HerdrChatView`:
 * - `HerdrTerminalStage`: Space Terminals tab strip (`Agent PTY | nr dev | zsh | +`)
 *   plus full-stage interactive `<TerminalPane>` when `viewMode === 'terminal'`
 *   (strictly omitting `Composer`, `HerdrLiveStatusRow`, and starter pills).
 * - `HerdrChatComposerDock`: bottom dock for live GUI chat (`Composer`, side chat,
 *   model/effort/mode picker), finished read-only bar, or Tier 2 notice banner.
 */

import { Paperclip } from 'lucide-react'
import {
  type ReactNode,
  type RefObject,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { ComposerAttachment, Message } from '../../shared/bridge.ts'
import type {
  HerdrLivePreview,
  HerdrScheduledSend,
  HerdrSnapshot,
  HerdrSnoozeState,
  HerdrTerminal,
  HerdrTerminalQueueState,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { normalizeHerdrEngine } from '../../shared/herdr.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { Composer } from '../components/composer.tsx'
import {
  composerDraft,
  transferComposerDraft,
} from '../components/composer-drafts.ts'
import { HERDR_STOP_PATIENCE_MS } from '../components/composer-stop-guard.ts'
import type { ScrollAnchor } from '../components/conversation-stage.tsx'
import type { ComposerSkillItem } from '../components/mention-trigger.ts'
import type { SlashCommandItem } from '../components/slash-commands.ts'
import { useI18n } from '../i18n.tsx'
import type { InlineCardIdSets } from '../projects/project-inline-context.tsx'
import { cn } from '../ui/cn.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import type { HerdrMessageAttachment } from './herdr-attachment-chips.tsx'
import { useHerdrCompactAndContinue } from './herdr-chat-hooks.ts'
import { chatStyles as styles } from './herdr-chat-styles.ts'
import { HerdrContextRing } from './herdr-context-ring.tsx'
import type { HerdrDrawerController } from './herdr-drawer-controller.ts'
import { HerdrDrawerTerminalTabs } from './herdr-drawer-terminal-tabs.tsx'
import { HerdrEmptyStageHero } from './herdr-empty-stage.tsx'
import {
  HerdrFinishedBar,
  HerdrFinishedScreen,
  HerdrSleepingBar,
} from './herdr-finished-bar.tsx'
import { HerdrLiveStatusRow } from './herdr-live-preview-turn.tsx'
import {
  HerdrEditResendBanner,
  type HerdrMessageActionCallbacks,
} from './herdr-message-actions.tsx'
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
import {
  HerdrStartupBody,
  type HerdrStartupState,
} from './herdr-startup-card.tsx'
import { HerdrSubagentPill } from './herdr-subagent-pill.tsx'
import { HerdrSuggestionChip } from './herdr-suggestion-chip.tsx'
import type { HerdrTopbarSlotCtx } from './herdr-topbar.tsx'
import {
  HerdrTranscriptBody,
  herdrAssistantLabel,
} from './herdr-transcript.tsx'
import { HerdrUsageLimitBanner } from './herdr-usage-limit.tsx'
import type { NewAgentPrefill } from './new-agent-dialog.tsx'
import { TerminalPane } from './terminal-pane.tsx'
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
  disableDrawer?: boolean
  shortcutsDisabled?: boolean
  allowShortcutsInDialog?: boolean
  sidebarCollapsed?: boolean
  isMac?: boolean
  onToggleSidebar?: () => void
  initialViewMode?: HerdrViewMode
  initialDrawer?: HerdrDrawerTab | null
  initialNotice?: string | null
  initialPendingMessage?: string | null
  initialFind?: { query: string; seq: number } | null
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

function HerdrChatLiveFooter({
  terminal,
  boundTranscript,
  snapshot,
  isGuiChat,
  isWorking,
  showSubagents,
  showLiveStatus,
  onRefreshTranscript,
  onSelectTerminal,
}: {
  terminal: HerdrTerminal
  boundTranscript: HerdrTranscriptState | null
  snapshot?: HerdrSnapshot
  isGuiChat: boolean
  isWorking: boolean
  showSubagents: boolean
  showLiveStatus: boolean
  onRefreshTranscript?: () => Promise<void>
  onSelectTerminal?: (address: string) => void
}) {
  return (
    <>
      {isGuiChat && showSubagents ? (
        <HerdrSubagentPill
          terminal={terminal}
          messages={boundTranscript?.messages ?? []}
          isWorking={isWorking}
          snapshot={snapshot}
          onRefreshTranscript={onRefreshTranscript}
          onSelectTerminal={onSelectTerminal}
        />
      ) : null}
      <HerdrLiveStatusRow
        terminal={terminal}
        visible={isGuiChat && showLiveStatus}
      />
    </>
  )
}

export function HerdrTerminalStage({
  terminal,
  drawerCtrl,
  notice,
  visible = true,
}: {
  terminal: HerdrTerminal
  drawerCtrl: HerdrDrawerController
  notice: string | null
  visible?: boolean
}) {
  return (
    <div
      className={cn(
        styles.terminalStage,
        !visible && styles.terminalStageHidden,
      )}
      data-herdr-terminal-stage="true"
      data-terminal-stage-visible={visible ? 'true' : 'false'}
      aria-hidden={!visible || undefined}
      inert={!visible || undefined}
    >
      {visible && notice ? (
        <div className={styles.terminalNoticeSlot}>
          <div className={styles.noticeRow} role="alert">
            {notice}
          </div>
        </div>
      ) : null}
      <HerdrDrawerTerminalTabs
        terminal={terminal}
        spaceContext={drawerCtrl.spaceContext}
        activeAddress={drawerCtrl.activeTerminalAddress}
        pendingSpawn={drawerCtrl.pendingSpawn}
        visible={visible}
        onSelectAddress={drawerCtrl.selectTerminalTab}
        onSpawnedTerminal={drawerCtrl.onSpawnedTerminal}
        onKilledAddress={drawerCtrl.onKilledAddress}
      />
      <div className={styles.terminalStagePane}>
        <TerminalPane
          key={drawerCtrl.activeTerminalAddress}
          address={drawerCtrl.activeTerminalAddress}
          autoFocus={visible && drawerCtrl.terminalAutoFocus}
          visible={visible}
        />
      </div>
    </div>
  )
}

function HerdrChatFallbackBody({
  address,
  awaitingTranscript,
  showColdLoading,
  isLive,
}: {
  address: string
  awaitingTranscript: boolean
  showColdLoading: boolean
  isLive: boolean
}): ReactNode {
  const { t } = useI18n()
  if (awaitingTranscript) {
    return showColdLoading ? (
      <div className={styles.loadingBody} role="status" aria-busy="true">
        <StatusMark state="loading" size={15} />
        <span>{t('herdr.stage.loadingTranscript')}</span>
      </div>
    ) : (
      <div className={styles.loadingBody} aria-busy="true" />
    )
  }
  if (isLive) {
    return (
      <div className={styles.tier2Body}>
        <TerminalPane address={address} />
      </div>
    )
  }
  return <HerdrFinishedScreen address={address} />
}

export function HerdrChatStageBody({
  terminal,
  title,
  detectedEngine,
  cwd,
  branch,
  isLive,
  isEmptyLaunch,
  isStartingLaunch,
  tier1Content,
  startupState,
  activeStartup,
  effectiveTranscript,
  livePreview,
  loading,
  revalidating,
  silentSyncSeq,
  optimisticMessages,
  optimisticAttachments,
  loadingEarlier,
  loadEarlierError,
  awaitingTranscript,
  showColdLoading,
  onLoadEarlier,
  onSelectTerminal,
  onOpenTerminal,
  onOpenWorkspaceFile,
  messageActionCallbacks,
  conversationRef,
}: {
  terminal: HerdrTerminal
  title: string
  detectedEngine?: string
  cwd: string
  branch: string
  isLive: boolean
  isEmptyLaunch: boolean
  isStartingLaunch: boolean
  tier1Content?: ReactNode
  startupState: HerdrStartupState | null
  activeStartup: ActiveHerdrStartup | null
  effectiveTranscript: HerdrTranscriptState | null
  livePreview: HerdrLivePreview | null
  loading: boolean
  revalidating: boolean
  silentSyncSeq: number
  optimisticMessages: Message[]
  optimisticAttachments: ReadonlyMap<string, readonly HerdrMessageAttachment[]>
  loadingEarlier: boolean
  loadEarlierError: string | null
  awaitingTranscript: boolean
  showColdLoading: boolean
  onLoadEarlier: () => Promise<void>
  onSelectTerminal?: (address: string) => void
  onOpenTerminal: () => void
  onOpenWorkspaceFile?: (path: string, line?: number) => void
  messageActionCallbacks: HerdrMessageActionCallbacks
  conversationRef: RefObject<ScrollAnchor | null>
}): ReactNode {
  if (isEmptyLaunch && effectiveTranscript) {
    return (
      <HerdrEmptyStageHero
        terminal={terminal}
        engine={detectedEngine ?? 'agent'}
        assistantLabel={herdrAssistantLabel(effectiveTranscript.binding.engine)}
        starting={isStartingLaunch}
        cwd={cwd}
        branch={branch}
      />
    )
  }
  return (
    <div className={styles.body}>
      {tier1Content ? (
        tier1Content
      ) : startupState && activeStartup ? (
        <HerdrStartupBody
          firstMessage={activeStartup.request.firstMessage}
          state={startupState}
          startedAtMs={activeStartup.startedAtMs}
          onOpenTerminal={onOpenTerminal}
        />
      ) : effectiveTranscript ? (
        <HerdrTranscriptBody
          terminal={terminal}
          title={title}
          state={effectiveTranscript}
          livePreview={livePreview}
          loading={loading}
          revalidating={revalidating}
          silentSyncSeq={silentSyncSeq}
          optimisticMessages={optimisticMessages}
          optimisticAttachments={optimisticAttachments}
          loadingEarlier={loadingEarlier}
          loadEarlierError={loadEarlierError}
          onLoadEarlier={onLoadEarlier}
          onSelectTerminal={onSelectTerminal}
          onOpenTerminal={onOpenTerminal}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
          messageActionCallbacks={messageActionCallbacks}
          conversationRef={conversationRef}
        />
      ) : (
        <HerdrChatFallbackBody
          address={terminal.address}
          awaitingTranscript={awaitingTranscript}
          showColdLoading={showColdLoading}
          isLive={isLive}
        />
      )}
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
}): ReactNode {
  const { t } = useI18n()
  const [scheduleOpen, setScheduleOpen] = useState(false)
  const [scheduleSeedDraft, setScheduleSeedDraft] = useState(true)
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
  const visibleReplyChips = composerEmpty ? replyChips : []
  const isSleeping = Boolean(snapshot?.sleeping?.[terminal.address])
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
          ) : null}
          <HerdrSnoozeBanner snooze={snooze} onError={onScheduleError} />
          <div ref={onSetModelErrorSlot} className="mb-2 empty:hidden" />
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
