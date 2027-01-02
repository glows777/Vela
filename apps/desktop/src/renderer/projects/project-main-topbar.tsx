/**
 * Minimal `52px` topbar for `ProjectMainPane`:
 * - Project title, optional remote host chip, and primary repository subtitle
 * - Restrained `[ Messages | Session ]` switcher + conditional `[ Chat | Terminal ]`
 * - Quiet `Artifacts · N` trigger (when active Main view has ≥1 artifacts)
 * - `Overview` toggle pill (vermilion dot when collapsed with waiting threads),
 *   `⚙` Project Settings, and `⋯` overflow menu.
 */

import { MoreVertical, PanelLeft, PanelRight, Settings } from 'lucide-react'
import type { ProjectRecord } from '../../shared/projects.ts'
import {
  isLocalProjectHostId,
  type ProjectKey,
  type RemoteHostSummary,
} from '../../shared/remote-hosts.ts'
import { HerdrViewModeSwitch } from '../conversation-chrome/conversation-chrome.tsx'
import {
  formatHerdrCwd,
  type HerdrViewMode,
} from '../conversation-chrome/helpers.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { useAnchoredPopover } from '../ui/dialog.tsx'
import {
  ProjectArtifactsTriggerButton,
  type ProjectConversationViewMode,
  ProjectMessageModeSwitch,
} from './project-message-controls.tsx'
import { projectStyles as styles } from './project-styles.ts'
import { RemoteHostStatusDot } from './remote-host-strip.tsx'

export function ProjectMainTopbar(props: {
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
  flushMemoryBusy?: boolean
  onToggleSidebar?: () => void
  onToggleOverview: () => void
  onOpenSettings?: (projectKey: ProjectKey) => void
  onHandoffMain: () => void
  onFlushMemoryAndCompact?: () => void
  onOpenPreviousMains: () => void
  onOpenSendP2P: () => void
}) {
  const { project, projectKey, remoteHost, isMac, paneMode, overviewOpen } =
    props
  const { t } = useI18n()
  const menu = useAnchoredPopover()
  const primaryRepo = project.repos[0]
  const repoSubtitle = primaryRepo ? formatHerdrCwd(primaryRepo.path) : ''
  const isRemote = !isLocalProjectHostId(project.hostId)
  const hostChipLabel = isRemote
    ? remoteHost?.name || project.hostName || project.hostId
    : null

  return (
    <header
      className={styles.mainHeader}
      data-project-main-topbar={projectKey}
      data-sidebar-collapsed={props.sidebarCollapsed ? 'true' : undefined}
      data-mac={isMac ? 'true' : undefined}
    >
      <div className={styles.headerLeft}>
        {props.sidebarCollapsed && props.onToggleSidebar ? (
          <button
            type="button"
            className={styles.iconBtn}
            aria-label={t('nav.header.showSidebar')}
            title={t('nav.header.showSidebarTitle', {
              shortcut: isMac ? '⌘\\' : 'Ctrl+\\',
            })}
            onClick={props.onToggleSidebar}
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
          onChange={props.onChangePaneMode}
          sessionDisabled={!props.canInspectSession}
          dataAttr={`main:${projectKey}`}
        />

        {paneMode === 'session' && props.canToggleViewMode ? (
          <HerdrViewModeSwitch
            viewMode={props.viewMode}
            onChangeViewMode={props.onChangeViewMode}
            shortcutHint={isMac ? '⌘J' : 'Ctrl+J'}
          />
        ) : null}

        <ProjectArtifactsTriggerButton
          count={props.artifactCount}
          active={props.artifactsOpen}
          responsiveLabel
          dataAttr="project"
          onClick={props.onOpenArtifacts}
        />

        <button
          type="button"
          className={styles.overviewToggle}
          data-active={overviewOpen ? 'true' : undefined}
          aria-pressed={overviewOpen}
          data-project-overview-toggle="true"
          title={t('projects.topbar.overviewToggleTitle')}
          onClick={props.onToggleOverview}
        >
          <PanelRight size={14} aria-hidden="true" />
          <span>{t('projects.topbar.overview')}</span>
          {!overviewOpen && props.waitingCount > 0 ? (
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
          onClick={() => props.onOpenSettings?.(projectKey)}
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
                disabled={props.handoffBusy || props.isRemoteOffline}
                data-project-menu-handoff="true"
                onClick={() => {
                  menu.setOpen(false)
                  props.onHandoffMain()
                }}
              >
                <span>{t('projects.topbar.handoffMain')}</span>
                <span className={styles.dropdownHint}>
                  {t('projects.topbar.handoffHint')}
                </span>
              </button>
              {props.onFlushMemoryAndCompact ? (
                <button
                  type="button"
                  role="menuitem"
                  className={styles.dropdownItem}
                  disabled={props.flushMemoryBusy || props.isRemoteOffline}
                  data-project-menu-flush-memory="true"
                  onClick={() => {
                    menu.setOpen(false)
                    props.onFlushMemoryAndCompact?.()
                  }}
                >
                  <span>
                    {props.flushMemoryBusy
                      ? t('projects.topbar.flushingMemory')
                      : t('projects.topbar.flushMemoryCompact')}
                  </span>
                  <span className={styles.dropdownHint}>
                    {t('projects.topbar.flushMemoryHint')}
                  </span>
                </button>
              ) : null}
              <button
                type="button"
                role="menuitem"
                className={styles.dropdownItem}
                data-project-menu-prev-mains="true"
                onClick={() => {
                  menu.setOpen(false)
                  props.onOpenPreviousMains()
                }}
              >
                <span>{t('projects.topbar.previousMains')}</span>
                <span className={styles.dropdownHint}>
                  {props.previousMainCount}
                </span>
              </button>
              <hr className={styles.dropdownSep} />
              <button
                type="button"
                role="menuitem"
                className={styles.dropdownItem}
                disabled={!props.hasOtherProjects || props.isRemoteOffline}
                data-project-menu-p2p="true"
                onClick={() => {
                  menu.setOpen(false)
                  props.onOpenSendP2P()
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
