/**
 * Minimal `52px` topbar for `ProjectMainPane`:
 * - Project title, optional remote host chip, and primary repository subtitle
 * - Restrained `[ Messages | Session ]` switcher + conditional `[ Chat | Terminal ]`
 * - Quiet `Artifacts · N` trigger (when active Main view has ≥1 artifacts)
 * - `Overview` toggle pill (vermilion dot when collapsed with waiting threads),
 *   `⚙` Project Settings, and `⋯` overflow menu.
 */

import {
  AppWindow,
  MoreVertical,
  PanelLeft,
  PanelRight,
  Settings,
} from 'lucide-react'
import type { ProjectRecord } from '../../shared/projects.ts'
import {
  isLocalProjectHostId,
  type ProjectKey,
  type RemoteHostSummary,
} from '../../shared/remote-hosts.ts'
import { HerdrViewModeSwitch } from '../herdr/herdr-topbar.tsx'
import { formatHerdrCwd, type HerdrViewMode } from '../herdr/view-helpers.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { useAnchoredPopover } from '../ui/dialog.tsx'
import {
  type ProjectConversationViewMode,
  ProjectMessageModeSwitch,
} from './project-message-controls.tsx'
import { projectStyles as styles } from './project-styles.ts'
import { RemoteHostStatusDot } from './remote-host-strip.tsx'

export function ProjectMainTopbar({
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
  artifactCount,
  artifactsOpen,
  onOpenArtifacts,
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
  artifactCount: number
  artifactsOpen: boolean
  onOpenArtifacts: () => void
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

        {artifactCount > 0 ? (
          <button
            type="button"
            className={styles.overviewToggle}
            data-active={artifactsOpen ? 'true' : undefined}
            aria-pressed={artifactsOpen}
            aria-label={t('projects.topbar.artifactsCountAria', {
              count: artifactCount,
            })}
            title={t('projects.topbar.artifactsCountAria', {
              count: artifactCount,
            })}
            data-project-artifacts-btn="true"
            data-artifact-count={artifactCount}
            onClick={onOpenArtifacts}
          >
            <AppWindow size={14} aria-hidden="true" />
            <span className="hidden @[620px]:inline">
              {t('projects.topbar.artifacts')}
            </span>
            <span
              className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-fill-quiet font-mono text-[11px] font-medium leading-none text-muted tabular-nums"
              aria-hidden="true"
            >
              {artifactCount}
            </span>
          </button>
        ) : null}

        <button
          type="button"
          className={styles.overviewToggle}
          data-active={overviewOpen ? 'true' : undefined}
          aria-pressed={overviewOpen}
          data-project-overview-toggle="true"
          title={t('projects.topbar.overviewToggleTitle')}
          onClick={onToggleOverview}
        >
          <PanelRight size={14} aria-hidden="true" />
          <span>{t('projects.topbar.overview')}</span>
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
          aria-label={t('projects.topbar.settingsAria')}
          title={t('projects.topbar.settingsAria')}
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
            aria-label={t('projects.topbar.moreAria')}
            title={t('projects.topbar.moreAria')}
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
                <span>{t('projects.topbar.handoffMain')}</span>
                <span className={styles.dropdownHint}>
                  {t('projects.topbar.handoffHint')}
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
                <span>{t('projects.topbar.previousMains')}</span>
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
                <span>{t('projects.topbar.messageAnotherProject')}</span>
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </header>
  )
}
