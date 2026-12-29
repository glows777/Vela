/**
 * Center Main Conversation pane for Vela Projects v2:
 * - Minimal `52px` topbar: project name (`15px/600`), primary repo monospace
 *   subtitle (auto-hidden narrow), `[Chat | Terminal]` (`⌘J`), `Overview` pill
 *   toggle (quiet red accent dot when collapsed & `Waiting on you > 0`), `⚙`
 *   Settings button (clean slot for E3), and `⋯` menu (`Handoff Main`,
 *   `Previous main sessions`, `Message another project…`).
 * - Mounts REAL `<HerdrChatView />` directly for the live Main Coordinator
 *   terminal (full `HerdrChatComposerDock`, `TerminalPane`, `HerdrApprovalCard`,
 *   and host-projected `CanonicalDisplaySegment` inline pills/cards).
 * - For newly created empty Projects whose Main Coordinator has not launched
 *   yet, provides a calm first-message composer that starts Main on send.
 */

import {
  CornerDownLeft,
  Folder,
  MoreVertical,
  PanelLeft,
  PanelRight,
  Settings,
} from 'lucide-react'
import { AnimatePresence } from 'motion/react'
import { useCallback, useState } from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type {
  P2PApprovalRequest,
  ProjectPendingMainUpdate,
  ProjectRecord,
  ProjectThreadProposal,
} from '../../shared/projects.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { errorMessage } from '../errors.ts'
import { HerdrChatView } from '../herdr/herdr-chat-view.tsx'
import { HerdrViewModeSwitch } from '../herdr/herdr-topbar.tsx'
import { formatHerdrCwd, type HerdrViewMode } from '../herdr/view-helpers.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { useAnchoredPopover } from '../ui/dialog.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { P2PApprovalCard } from './p2p-approval-card.tsx'
import type { ProjectCardCallbacks } from './project-inline-context.tsx'
import { ProjectPendingUpdatesBar } from './project-pending-updates-bar.tsx'
import { projectStyles as styles } from './project-styles.ts'
import { launchProjectMain } from './projects-actions.ts'
import { ProposeThreadsCard } from './propose-threads-card.tsx'

function ProjectMainTopbar({
  project,
  sidebarCollapsed,
  isMac,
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
  sidebarCollapsed: boolean
  isMac: boolean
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
  onOpenSettings?: (slug: string) => void
  onHandoffMain: () => void
  onOpenPreviousMains: () => void
  onOpenSendP2P: () => void
}) {
  const { t } = useI18n()
  const menu = useAnchoredPopover()
  const primaryRepo = project.repos[0]
  const repoSubtitle = primaryRepo ? formatHerdrCwd(primaryRepo.path) : ''
  const shortcutHint = isMac ? '⌘J' : 'Ctrl+J'

  return (
    <header
      className={styles.mainHeader}
      data-project-main-topbar={project.slug}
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
          {repoSubtitle ? (
            <span className={styles.projectSubtitle} title={primaryRepo?.path}>
              {repoSubtitle}
            </span>
          ) : null}
        </div>
      </div>

      <div className={styles.headerRight}>
        {canToggleViewMode ? (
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
          data-project-settings-btn={project.slug}
          onClick={() => onOpenSettings?.(project.slug)}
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
                disabled={handoffBusy}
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
                disabled={!hasOtherProjects}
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

export function ProjectMainPane({
  project,
  mainTerminal,
  herdrSnapshot,
  proposals,
  p2pApprovals,
  pendingMainUpdates,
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
  onHandoffMain,
  onOpenPreviousMains,
  onOpenSendP2P,
  onOpenThread,
  onStartProposalItem,
  onDismissProposalItem,
  onStartAllProposal,
  onResolveP2P,
}: ProjectCardCallbacks & {
  project: ProjectRecord
  mainTerminal?: HerdrTerminal
  herdrSnapshot?: HerdrSnapshot
  proposals: readonly ProjectThreadProposal[]
  p2pApprovals: readonly P2PApprovalRequest[]
  pendingMainUpdates: readonly ProjectPendingMainUpdate[]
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
  onOpenSettings?: (slug: string) => void
  onHandoffMain: () => void
  onOpenPreviousMains: () => void
  onOpenSendP2P: () => void
}) {
  const { t } = useI18n()
  const [draft, setDraft] = useState('')
  const [launching, setLaunching] = useState(false)
  const [launchError, setLaunchError] = useState<string | null>(null)
  const previousMainCount = project.previousMainSessions?.length ?? 0

  const handleLaunchFirstPrompt = useCallback(async () => {
    const trimmed = draft.trim()
    if (launching) return
    setLaunching(true)
    setLaunchError(null)
    try {
      await launchProjectMain(project.slug, {
        ...(trimmed ? { initialPrompt: trimmed } : {}),
      })
      setDraft('')
    } catch (cause) {
      setLaunchError(errorMessage(cause))
    } finally {
      setLaunching(false)
    }
  }, [draft, launching, project.slug])

  const renderLiveCards = useCallback(
    (
      excludeProposalIds?: ReadonlySet<string>,
      excludeP2PIds?: ReadonlySet<string>,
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
          className="w-full max-w-[720px] mx-auto px-6 pb-2 flex flex-col gap-2"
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

  const combinedError = bannerError || launchError
  const pendingUpdatesBar = (
    <AnimatePresence key={project.slug} initial={false}>
      {pendingMainUpdates.length > 0 ? (
        <ProjectPendingUpdatesBar
          key="pending-updates"
          projectSlug={project.slug}
          updates={pendingMainUpdates}
        />
      ) : null}
    </AnimatePresence>
  )
  const sharedTopbarProps = {
    project,
    sidebarCollapsed,
    isMac,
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

  if (mainTerminal) {
    return (
      <div className={styles.mainCol} data-project-main-pane={project.slug}>
        <HerdrChatView
          terminal={mainTerminal}
          snapshot={herdrSnapshot}
          herdrAppAvailable={herdrSnapshot?.herdrAppAvailable}
          sidebarCollapsed={sidebarCollapsed}
          isMac={isMac}
          onToggleSidebar={onToggleSidebar}
          disableDrawer
          shortcutsDisabled={shortcutsDisabled}
          bannerSlot={
            combinedError ? (
              <div
                className="px-3 py-2 rounded-[10px] border border-need-ring bg-need-soft text-accent-ink text-[12px]"
                role="alert"
              >
                {combinedError}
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
            renderLiveCards(inlineProposalIds, inlineP2PIds)
          }
          composerTopSlot={pendingUpdatesBar}
        />
      </div>
    )
  }

  const coordEngine = project.engineDefaults.coordinator.engine

  return (
    <main className={styles.mainCol} data-project-main-pane={project.slug}>
      <ProjectMainTopbar
        {...sharedTopbarProps}
        canToggleViewMode={false}
        viewMode="chat"
        onChangeViewMode={() => {}}
      />

      <div className="flex-1 min-h-0 overflow-y-auto px-6 py-4 flex flex-col">
        <div className="w-full max-w-[720px] mx-auto my-auto flex flex-col gap-5">
          {combinedError ? (
            <div
              className="px-3 py-2 rounded-[10px] border border-need-ring bg-need-soft text-accent-ink text-[12px]"
              role="alert"
            >
              {combinedError}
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

          {renderLiveCards() ? (
            <div className="-mx-6">{renderLiveCards()}</div>
          ) : null}
        </div>
      </div>

      <div className="flex-none px-6 pb-4 pt-2">
        <div className="max-w-[720px] mx-auto flex flex-col gap-2">
          {pendingUpdatesBar}
          <div className="flex items-end gap-2 py-2.5 pr-3 pl-4 rounded-[16px] bg-paper border border-paper-edge shadow-paper focus-within:border-border-strong focus-within:shadow-[0_0_0_3px_var(--vela-focus-ring)]">
            <textarea
              rows={1}
              className="flex-1 min-w-0 border-0 outline-none bg-transparent text-ink text-[14px] leading-[1.45] resize-none max-h-[120px] py-px placeholder:text-subtle"
              aria-label={t('projects.v2.main.composerPlaceholder')}
              placeholder={t('projects.v2.main.composerPlaceholder')}
              value={draft}
              disabled={launching}
              data-project-initial-composer={project.slug}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing
                ) {
                  e.preventDefault()
                  void handleLaunchFirstPrompt()
                }
              }}
            />
            <button
              type="button"
              className={styles.sendBtn}
              data-ready={draft.trim().length > 0 ? 'true' : undefined}
              disabled={launching}
              aria-label={t('projects.v2.main.startCoordinator')}
              title={t('projects.v2.main.startCoordinator')}
              data-project-launch-main-btn={project.slug}
              onClick={() => void handleLaunchFirstPrompt()}
            >
              {launching ? (
                <StatusMark
                  state="loading"
                  size={14}
                  className="text-current"
                />
              ) : (
                <CornerDownLeft size={15} aria-hidden="true" />
              )}
            </button>
          </div>
          <div className="flex items-center justify-between px-1.5 text-[12px] text-subtle">
            <span>{t('projects.v2.main.startHint')}</span>
            <span className="inline-flex items-center gap-1.5 font-mono text-[11.5px] text-muted">
              <AgentIcon engine={coordEngine} size={12} />
              <span>
                {project.engineDefaults.coordinator.model ||
                  agentDisplayName(coordEngine)}
              </span>
            </span>
          </div>
        </div>
      </div>
    </main>
  )
}
