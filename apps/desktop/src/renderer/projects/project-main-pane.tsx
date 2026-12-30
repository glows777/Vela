/**
 * Center Main Conversation pane for Vela Projects v3 (`1A`):
 * - Minimal `52px` topbar: project name (`15px/600`), primary repo monospace
 *   subtitle (auto-hidden narrow), restrained `[ Messages | Session ]` switcher
 *   (defaulting to `Messages`), conditional `[ Chat | Terminal ]` in `Session`
 *   mode, `Overview` pill toggle (quiet vermilion dot when collapsed &
 *   `Waiting on you > 0`), `⚙` Settings button, and `⋯` menu.
 * - `Messages` mode (default): renders ONLY the pure `Channel Message Log`
 *   (`ProjectMessageStream`) with clean composer wired to `sendMessage` and
 *   draft presence sync for `Quiet Wake`.
 * - `Session` mode: mounts REAL `<HerdrChatView />` directly for live Main
 *   debugging / terminal access.
 */

import {
  Folder,
  MoreVertical,
  PanelLeft,
  PanelRight,
  Settings,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  HerdrQueueAttachmentInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import type {
  P2PApprovalRequest,
  ProjectRecord,
  ProjectThreadProposal,
} from '../../shared/projects.ts'
import {
  isBridgeTerminalAddress,
  isLocalProjectHostId,
  type ProjectKey,
  type RemoteHostSummary,
} from '../../shared/remote-hosts.ts'
import { useHerdrApprovalSlot } from '../herdr/herdr-approval.tsx'
import { HerdrChatView } from '../herdr/herdr-chat-view.tsx'
import { HerdrViewModeSwitch } from '../herdr/herdr-topbar.tsx'
import { formatHerdrCwd, type HerdrViewMode } from '../herdr/view-helpers.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { useAnchoredPopover } from '../ui/dialog.tsx'
import { P2PApprovalCard } from './p2p-approval-card.tsx'
import type { ProjectCardCallbacks } from './project-inline-context.tsx'
import {
  type ProjectConversationViewMode,
  ProjectMessageComposer,
  ProjectMessageModeSwitch,
} from './project-message-controls.tsx'
import { collectProjectMessagesInlineCardIds } from './project-message-helpers.ts'
import { ProjectMessageStream } from './project-message-stream.tsx'
import {
  EMPTY_MESSAGE_FEED,
  loadProjectMessages,
  projectMessageFeedKey,
  sendProjectMessageV3,
  useProjectMessagesSelector,
} from './project-messages-store.ts'
import { projectStyles as styles } from './project-styles.ts'
import { useOptionalHerdrTranscript } from './project-turn-status-bar.tsx'
import { projectRecordKey } from './projects-store.ts'
import { ProposeThreadsCard } from './propose-threads-card.tsx'
import { RemoteHostStatusDot, RemoteHostStrip } from './remote-host-strip.tsx'

function ProjectMainTopbar({
  project,
  projectKey,
  remoteHost,
  isRemoteOffline,
  sidebarCollapsed,
  isMac,
  paneMode,
  onChangePaneMode,
  canInspectSession,
  canToggleViewMode,
  viewMode,
  onChangeViewMode,
  overviewOpen,
  waitingCount,
  previousMainCount,
  hasOtherProjects,
  handoffBusy,
  onToggleSidebar,
  onToggleOverview,
  onOpenSettings,
  onHandoffMain,
  onOpenPreviousMains,
  onOpenSendP2P,
}: {
  project: ProjectRecord
  projectKey: ProjectKey
  remoteHost?: RemoteHostSummary
  isRemoteOffline: boolean
  sidebarCollapsed: boolean
  isMac: boolean
  paneMode: ProjectConversationViewMode
  onChangePaneMode: (mode: ProjectConversationViewMode) => void
  canInspectSession: boolean
  canToggleViewMode: boolean
  viewMode: HerdrViewMode
  onChangeViewMode: (mode: HerdrViewMode) => void
  overviewOpen: boolean
  waitingCount: number
  previousMainCount: number
  hasOtherProjects: boolean
  handoffBusy: boolean
  onToggleSidebar?: () => void
  onToggleOverview: () => void
  onOpenSettings?: (projectKey: ProjectKey) => void
  onHandoffMain: () => void
  onOpenPreviousMains: () => void
  onOpenSendP2P: () => void
}) {
  const { t } = useI18n()
  const menu = useAnchoredPopover()
  const primaryRepo = project.repos[0]
  const repoSubtitle = primaryRepo ? formatHerdrCwd(primaryRepo.path) : ''
  const shortcutHint = isMac ? '⌘J' : 'Ctrl+J'
  const isRemote = !isLocalProjectHostId(project.hostId)
  const hostChipLabel = isRemote
    ? remoteHost?.name || project.hostName || project.hostId
    : null

  return (
    <header
      className={styles.mainHeader}
      data-project-main-topbar={projectKey}
      data-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
      data-mac={isMac ? 'true' : undefined}
    >
      <div className={styles.headerLeft}>
        {sidebarCollapsed && onToggleSidebar ? (
          <button
            type="button"
            className={styles.iconBtn}
            aria-label={t('nav.header.showSidebar')}
            title={t('nav.header.showSidebarTitle', {
              shortcut: isMac ? '⌘\\' : 'Ctrl+\\',
            })}
            onClick={onToggleSidebar}
          >
            <PanelLeft size={15} aria-hidden="true" />
          </button>
        ) : null}
        <div className={styles.titleWrap}>
          <h1 className={styles.projectTitle}>{project.name}</h1>
          {hostChipLabel ? (
            <span
              className={styles.hostChip}
              data-project-host-chip={project.hostId}
              title={remoteHost?.baseUrl || hostChipLabel}
            >
              <RemoteHostStatusDot
                state={remoteHost?.status.state ?? 'connected'}
              />
              <span className="truncate">{hostChipLabel}</span>
            </span>
          ) : null}
          {repoSubtitle ? (
            <span className={styles.projectSubtitle} title={primaryRepo?.path}>
              {repoSubtitle}
            </span>
          ) : null}
        </div>
      </div>

      <div className={styles.headerRight}>
        <ProjectMessageModeSwitch
          value={paneMode}
          onChange={onChangePaneMode}
          sessionDisabled={!canInspectSession}
          dataAttr={`main:${projectKey}`}
        />

        {paneMode === 'session' && canToggleViewMode ? (
          <HerdrViewModeSwitch
            viewMode={viewMode}
            onChangeViewMode={onChangeViewMode}
            shortcutHint={shortcutHint}
          />
        ) : null}

        <button
          type="button"
          className={styles.overviewToggle}
          data-active={overviewOpen ? 'true' : undefined}
          aria-pressed={overviewOpen}
          data-project-overview-toggle="true"
          title={t('projects.v2.topbar.overviewToggleTitle')}
          onClick={onToggleOverview}
        >
          <PanelRight size={14} aria-hidden="true" />
          <span>{t('projects.v2.topbar.overview')}</span>
          {!overviewOpen && waitingCount > 0 ? (
            <span
              className={styles.overviewDot}
              data-overview-waiting-dot="true"
              aria-hidden="true"
            />
          ) : null}
        </button>

        <button
          type="button"
          className={styles.iconBtn}
          aria-label={t('projects.v2.topbar.settingsAria')}
          title={t('projects.v2.topbar.settingsAria')}
          data-project-settings-btn={projectKey}
          onClick={() => onOpenSettings?.(projectKey)}
        >
          <Settings size={15} aria-hidden="true" />
        </button>

        <div ref={menu.wrapRef} className={styles.menuWrap}>
          <button
            type="button"
            className={styles.iconBtn}
            data-active={menu.open ? 'true' : undefined}
            aria-haspopup="menu"
            aria-expanded={menu.open}
            aria-label={t('projects.v2.topbar.moreAria')}
            title={t('projects.v2.topbar.moreAria')}
            data-project-more-btn="true"
            onClick={() => menu.setOpen((prev) => !prev)}
          >
            <MoreVertical size={15} aria-hidden="true" />
          </button>
          {menu.present ? (
            <div
              ref={menu.contentRef}
              role="menu"
              data-overlay-layer="popover"
              data-state={menu.open ? 'open' : 'closed'}
              aria-hidden={!menu.open || undefined}
              inert={!menu.open}
              className={cn(
                'vela-dropdown origin-top-right',
                styles.dropdownMenu,
              )}
            >
              <button
                type="button"
                role="menuitem"
                className={styles.dropdownItem}
                disabled={handoffBusy || isRemoteOffline}
                data-project-menu-handoff="true"
                onClick={() => {
                  menu.setOpen(false)
                  onHandoffMain()
                }}
              >
                <span>{t('projects.v2.topbar.handoffMain')}</span>
                <span className={styles.dropdownHint}>
                  {t('projects.v2.topbar.handoffHint')}
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={styles.dropdownItem}
                data-project-menu-prev-mains="true"
                onClick={() => {
                  menu.setOpen(false)
                  onOpenPreviousMains()
                }}
              >
                <span>{t('projects.v2.topbar.previousMains')}</span>
                <span className={styles.dropdownHint}>{previousMainCount}</span>
              </button>
              <hr className={styles.dropdownSep} />
              <button
                type="button"
                role="menuitem"
                className={styles.dropdownItem}
                disabled={!hasOtherProjects || isRemoteOffline}
                data-project-menu-p2p="true"
                onClick={() => {
                  menu.setOpen(false)
                  onOpenSendP2P()
                }}
              >
                <span>{t('projects.v2.topbar.messageAnotherProject')}</span>
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </header>
  )
}

const NOOP_NOTICE = () => {}

function ProjectMainApprovalSlot({
  projectSlug,
  terminal,
  queue,
  onOpenSessionTerminal,
  onFocusComposer,
}: {
  projectSlug: string
  terminal: HerdrTerminal
  queue?: { paused?: boolean; pausedReason?: string | null }
  onOpenSessionTerminal: () => void
  onFocusComposer: () => void
}) {
  const approval = useHerdrApprovalSlot({
    approvalSlot: undefined,
    terminal,
    isAgent: true,
    isGuiChat: true,
    isTerminalMode: false,
    queue,
    setNotice: NOOP_NOTICE,
    onExpandTerminal: onOpenSessionTerminal,
    onFocusComposer,
  })
  if (!approval.node) return null
  return (
    <div
      className="flex-none max-w-[720px] w-full mx-auto px-6 pb-2 max-h-[45%] overflow-y-auto"
      data-project-main-approval={projectSlug}
    >
      {approval.node}
    </div>
  )
}

export function ProjectMainPane({
  project,
  remoteHost,
  hostRefreshError,
  onRetryRemoteRefresh,
  mainTerminal,
  herdrSnapshot,
  proposals,
  p2pApprovals,
  projectNameBySlug,
  sidebarCollapsed,
  isMac,
  overviewOpen,
  waitingCount,
  hasOtherProjects,
  shortcutsDisabled,
  handoffBusy,
  bannerError,
  onToggleSidebar,
  onToggleOverview,
  onOpenSettings,
  onOpenRemoteHostsSettings,
  onHandoffMain,
  onOpenPreviousMains,
  onOpenSendP2P,
  onMainDraftChange,
  onOpenThread,
  onStartProposalItem,
  onDismissProposalItem,
  onStartAllProposal,
  onResolveP2P,
}: ProjectCardCallbacks & {
  project: ProjectRecord
  remoteHost?: RemoteHostSummary
  hostRefreshError?: string | null
  onRetryRemoteRefresh?: () => Promise<unknown>
  mainTerminal?: HerdrTerminal
  herdrSnapshot?: HerdrSnapshot
  proposals: readonly ProjectThreadProposal[]
  p2pApprovals: readonly P2PApprovalRequest[]
  projectNameBySlug: ReadonlyMap<string, string>
  sidebarCollapsed: boolean
  isMac: boolean
  overviewOpen: boolean
  waitingCount: number
  hasOtherProjects: boolean
  shortcutsDisabled: boolean
  handoffBusy: boolean
  bannerError: string | null
  onToggleSidebar?: () => void
  onToggleOverview: () => void
  onOpenSettings?: (projectKey: ProjectKey) => void
  onOpenRemoteHostsSettings?: () => void
  onHandoffMain: () => void
  onOpenPreviousMains: () => void
  onOpenSendP2P: () => void
  onMainDraftChange?: (hasDraft: boolean) => void
}) {
  const { t } = useI18n()
  const mainRef = useRef<HTMLElement | null>(null)
  const projectKey = projectRecordKey(project)
  const isRemote = !isLocalProjectHostId(project.hostId)
  const isRemoteOffline = Boolean(
    isRemote && remoteHost && remoteHost.status.state !== 'connected',
  )
  const [paneMode, setPaneMode] =
    useState<ProjectConversationViewMode>('messages')
  const [sessionInitialView, setSessionInitialView] =
    useState<HerdrViewMode>('chat')
  const [trackedKey, setTrackedKey] = useState(projectKey)
  if (trackedKey !== projectKey) {
    setTrackedKey(projectKey)
    setPaneMode('messages')
    setSessionInitialView('chat')
  }

  const handleChangePaneMode = useCallback(
    (next: ProjectConversationViewMode) => {
      if (next === 'session') setSessionInitialView('chat')
      setPaneMode(next)
    },
    [],
  )

  const handleOpenSessionTerminal = useCallback(() => {
    setSessionInitialView('terminal')
    setPaneMode('session')
  }, [])

  const handleFocusMainComposer = useCallback(() => {
    mainRef.current
      ?.querySelector<HTMLTextAreaElement>('[data-project-msg-input]')
      ?.focus()
  }, [])

  const feedKey = projectMessageFeedKey(projectKey, 'channel')
  const { feed, turnStatus } = useProjectMessagesSelector((snap) => ({
    feed: snap.feedsByKey[feedKey] ?? EMPTY_MESSAGE_FEED,
    turnStatus: snap.turnStatusByKey[feedKey] ?? null,
  }))

  useEffect(() => {
    void loadProjectMessages(projectKey, 'channel')
  }, [projectKey])

  const effectivePaneMode: ProjectConversationViewMode =
    paneMode === 'session' && mainTerminal ? 'session' : 'messages'
  const previousMainCount = project.previousMainSessions?.length ?? 0
  const mainTranscript = useOptionalHerdrTranscript(
    mainTerminal,
    !isRemoteOffline && effectivePaneMode === 'messages',
  )

  const handleSendChannelMessage = useCallback(
    async (text: string, attachments?: HerdrQueueAttachmentInput[]) => {
      await sendProjectMessageV3(
        projectKey,
        'channel',
        text,
        attachments && attachments.length > 0 ? { attachments } : undefined,
      )
    },
    [projectKey],
  )

  const handleLoadEarlier = useCallback(() => {
    const first = feed.messages[0]
    if (!first || feed.loadingEarlier) return
    void loadProjectMessages(projectKey, 'channel', {
      beforeMessageId: first.id,
    })
  }, [feed.messages, feed.loadingEarlier, projectKey])

  const inlineCardIds = useMemo(
    () => collectProjectMessagesInlineCardIds(feed.messages),
    [feed.messages],
  )

  const renderLiveCards = useCallback(
    (
      excludeProposalIds?: ReadonlySet<string>,
      excludeP2PIds?: ReadonlySet<string>,
      padded = false,
    ) => {
      const extraProposals = excludeProposalIds
        ? proposals.filter((p) => !excludeProposalIds.has(p.id))
        : proposals
      const extraP2P = excludeP2PIds
        ? p2pApprovals.filter((r) => !excludeP2PIds.has(r.id))
        : p2pApprovals
      if (extraProposals.length === 0 && extraP2P.length === 0) return null
      return (
        <div
          className={cn(
            'w-full flex flex-col gap-2',
            padded && 'max-w-[720px] mx-auto px-6 pb-2',
          )}
          data-project-main-cards="true"
        >
          {extraProposals.map((proposal) => (
            <ProposeThreadsCard
              key={proposal.id}
              proposal={proposal}
              defaultEngine={project.engineDefaults.defaultThread.engine}
              onStartItem={onStartProposalItem}
              onDismissItem={onDismissProposalItem}
              onStartAll={onStartAllProposal}
              onOpenThread={onOpenThread}
            />
          ))}
          {extraP2P.map((req) => (
            <P2PApprovalCard
              key={req.id}
              request={req}
              fromName={
                projectNameBySlug.get(req.fromProjectSlug) ??
                req.fromProjectSlug
              }
              toName={
                projectNameBySlug.get(req.toProjectSlug) ?? req.toProjectSlug
              }
              onResolve={onResolveP2P}
            />
          ))}
        </div>
      )
    },
    [
      proposals,
      p2pApprovals,
      project.engineDefaults.defaultThread.engine,
      projectNameBySlug,
      onStartProposalItem,
      onDismissProposalItem,
      onStartAllProposal,
      onOpenThread,
      onResolveP2P,
    ],
  )

  const sharedTopbarProps = {
    project,
    projectKey,
    remoteHost,
    isRemoteOffline,
    sidebarCollapsed,
    isMac,
    paneMode: effectivePaneMode,
    onChangePaneMode: handleChangePaneMode,
    canInspectSession: Boolean(mainTerminal),
    overviewOpen,
    waitingCount,
    previousMainCount,
    hasOtherProjects,
    handoffBusy,
    onToggleSidebar,
    onToggleOverview,
    onOpenSettings,
    onHandoffMain,
    onOpenPreviousMains,
    onOpenSendP2P,
  }

  const remoteStrip = isRemote ? (
    <RemoteHostStrip
      host={remoteHost}
      refreshError={hostRefreshError}
      onRetryRefresh={onRetryRemoteRefresh}
      onOpenSettings={onOpenRemoteHostsSettings}
    />
  ) : null

  if (effectivePaneMode === 'session' && mainTerminal) {
    const canOpenInHerdr =
      isRemote || isBridgeTerminalAddress(mainTerminal.address)
        ? false
        : herdrSnapshot?.herdrAppAvailable
    return (
      <div
        className={styles.mainCol}
        data-project-main-pane={projectKey}
        data-project-main-mode="session"
      >
        <HerdrChatView
          terminal={mainTerminal}
          snapshot={herdrSnapshot}
          herdrAppAvailable={canOpenInHerdr}
          sidebarCollapsed={sidebarCollapsed}
          isMac={isMac}
          onToggleSidebar={onToggleSidebar}
          initialViewMode={sessionInitialView}
          disableDrawer
          shortcutsDisabled={shortcutsDisabled}
          bannerSlot={
            remoteStrip || bannerError ? (
              <div className="flex flex-col gap-2">
                {remoteStrip}
                {bannerError ? (
                  <div
                    className="px-3 py-2 rounded-[10px] border border-need-ring bg-need-soft text-accent-ink text-[12px]"
                    role="alert"
                  >
                    {bannerError}
                  </div>
                ) : null}
              </div>
            ) : undefined
          }
          topbarSlot={({ viewMode, setViewMode, isLive, isGuiChat }) => (
            <ProjectMainTopbar
              {...sharedTopbarProps}
              canToggleViewMode={isLive && isGuiChat}
              viewMode={viewMode}
              onChangeViewMode={setViewMode}
            />
          )}
          streamFooterSlot={({ inlineProposalIds, inlineP2PIds }) =>
            renderLiveCards(inlineProposalIds, inlineP2PIds, true)
          }
        />
      </div>
    )
  }

  const coordEngine = project.engineDefaults.coordinator.engine
  const hasLegacyMain = Boolean(
    mainTerminal ||
      project.mainTerminalAddress ||
      (project.previousMainSessions?.length ?? 0) > 0,
  )
  const isFreshEmptyProject =
    feed.loaded && feed.messages.length === 0 && !hasLegacyMain
  const liveCards = renderLiveCards(
    inlineCardIds.inlineProposalIds,
    inlineCardIds.inlineP2PIds,
    false,
  )

  return (
    <main
      ref={mainRef}
      className={styles.mainCol}
      data-project-main-pane={projectKey}
      data-project-main-mode="messages"
    >
      <ProjectMainTopbar
        {...sharedTopbarProps}
        canToggleViewMode={false}
        viewMode="chat"
        onChangeViewMode={() => {}}
      />

      {remoteStrip}

      {isFreshEmptyProject ? (
        <div className="flex-1 min-h-0 overflow-y-auto px-6 py-4 flex flex-col">
          <div className="w-full max-w-[720px] mx-auto my-auto flex flex-col gap-5">
            {bannerError || feed.error ? (
              <div
                className="px-3 py-2 rounded-[10px] border border-need-ring bg-need-soft text-accent-ink text-[12px]"
                role="alert"
              >
                {bannerError || feed.error}
              </div>
            ) : null}

            <div className="flex flex-col gap-2">
              <h2 className="m-0 text-[20px] font-semibold tracking-[-0.02em] text-ink">
                {project.name}
              </h2>
              <p className="m-0 text-[13.5px] text-muted leading-[1.55]">
                {project.goal || t('projects.v2.main.emptySubtitle')}
              </p>
              {project.repos.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  {project.repos.map((repo) => (
                    <span
                      key={repo.id}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[8px] bg-fill-quiet text-muted font-mono text-[11.5px]"
                    >
                      <Folder size={12} aria-hidden="true" />
                      <span>{formatHerdrCwd(repo.path)}</span>
                      {repo.machine ? (
                        <span className="text-subtle">
                          {t('projects.v2.main.sshRepoTag', {
                            machine: repo.machine,
                          })}
                        </span>
                      ) : null}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>

            {liveCards}
          </div>
        </div>
      ) : (
        <ProjectMessageStream
          projectSlug={projectKey}
          target="channel"
          messages={feed.messages}
          hasMore={feed.hasMore}
          loading={feed.loading}
          loadingEarlier={feed.loadingEarlier}
          loaded={feed.loaded}
          error={isRemoteOffline ? null : bannerError || feed.error}
          legacySessionHint={
            hasLegacyMain && mainTerminal
              ? t('projects.v3.messages.legacyMainHint')
              : null
          }
          onOpenSession={
            mainTerminal ? () => handleChangePaneMode('session') : undefined
          }
          onLoadEarlier={handleLoadEarlier}
          onSendFollowUp={
            isRemoteOffline ? undefined : handleSendChannelMessage
          }
          footerSlot={liveCards}
        />
      )}

      {mainTerminal && mainTerminal.state === 'live' && !isRemoteOffline ? (
        <ProjectMainApprovalSlot
          projectSlug={projectKey}
          terminal={mainTerminal}
          queue={herdrSnapshot?.queues?.[mainTerminal.address]}
          onOpenSessionTerminal={handleOpenSessionTerminal}
          onFocusComposer={handleFocusMainComposer}
        />
      ) : null}

      <ProjectMessageComposer
        key={`channel:${projectKey}`}
        draftKey={`${projectKey}:channel`}
        target="channel"
        messages={feed.messages}
        turnStatus={turnStatus}
        herdrSnapshot={herdrSnapshot}
        placeholder={t('projects.v3.messages.sendPlaceholderChannel')}
        sendAria={t('projects.v3.messages.sendAria')}
        disabled={isRemoteOffline}
        terminal={mainTerminal}
        boundTranscript={mainTranscript}
        fallbackEngine={coordEngine}
        fallbackModel={project.engineDefaults.coordinator.model}
        typeFocusContainerRef={mainRef}
        inputDataAttr={`channel:${projectKey}`}
        sendDataAttr={`channel:${projectKey}`}
        onSend={handleSendChannelMessage}
        onDraftChange={onMainDraftChange}
        onOpenSession={
          mainTerminal ? () => handleChangePaneMode('session') : undefined
        }
        onOpenTerminal={mainTerminal ? handleOpenSessionTerminal : undefined}
        onOpenSettings={
          onOpenSettings ? () => onOpenSettings(projectKey) : undefined
        }
        hint={!mainTerminal ? t('projects.v2.main.startHint') : undefined}
      />
    </main>
  )
}
