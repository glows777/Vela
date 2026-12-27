import {
  History,
  Info,
  MessageSquarePlus,
  PanelLeft,
  PanelRight,
  Settings,
} from 'lucide-react'
import type { Project, Session } from '../../shared/bridge.ts'
import { projectName, projectTag, shortHomePath } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import type { useMainSession } from '../project/use-main-session.ts'
import { TurningText } from '../ui/turning-text.tsx'
import { styles } from './header-bar-styles.ts'

/** 52px conversation bar: optional sidebar expand toggle, page/project title, and right actions. */
function HeaderBar({
  project,
  homeDir,
  title,
  fullViewTitle,
  sidebarCollapsed = false,
  isMac = false,
  panelOpen,
  panelCount,
  panelKind = 'sessions',
  inspectorOpen,
  onToggleSidebar,
  onTogglePanel,
  onToggleInspector,
  onNewMainSession,
  previousMainCount = 0,
  previousMainOpen = false,
  onTogglePreviousMain,
  onOpenProjectSettings,
}: {
  project?: Project
  homeDir?: string
  /** The page name when no project is open; Home otherwise. */
  title?: string
  /** Active thread title when a Local project thread is open in Full view. */
  fullViewTitle?: string
  sidebarCollapsed?: boolean
  isMac?: boolean
  panelOpen?: boolean
  /** Active thread count shown on the collapsed threads toggle when greater than zero. */
  panelCount?: number
  panelKind?: 'threads' | 'sessions'
  inspectorOpen?: boolean
  onToggleSidebar?: () => void
  onTogglePanel?: () => void
  onToggleInspector?: () => void
  onNewMainSession?: () => void
  previousMainCount?: number
  previousMainOpen?: boolean
  onTogglePreviousMain?: () => void
  onOpenProjectSettings?: (projectId: string) => void
}) {
  const { locale, t } = useI18n()
  const fullDetail = project?.channel === 'lark' ? project.id : project?.cwd
  const detail =
    project?.channel === 'local'
      ? shortHomePath(
          project.cwd,
          (project.location?.environment ?? 'local') === 'local'
            ? homeDir
            : undefined,
        )
      : undefined
  const heading = project
    ? projectName(project, locale)
    : (title ?? t('nav.page.home'))
  const panelActionLabel =
    panelKind === 'threads'
      ? panelOpen
        ? t('nav.header.hideThreads')
        : t('nav.header.showThreads')
      : panelOpen
        ? t('nav.header.hideSessions')
        : t('nav.header.showSessions')

  return (
    <header
      className={styles.bar}
      data-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
      data-mac={isMac ? 'true' : undefined}
    >
      {sidebarCollapsed && onToggleSidebar ? (
        <button
          type="button"
          className={`${styles.toggle} ${styles.noDrag}`}
          aria-label={t('nav.header.showSidebar')}
          title={t('nav.header.showSidebarTitle', {
            shortcut: isMac ? '⌘\\' : 'Ctrl+\\',
          })}
          onClick={onToggleSidebar}
        >
          <PanelLeft size={15} aria-hidden="true" />
        </button>
      ) : null}
      <div className={styles.titles}>
        <h2 className={styles.title} title={fullDetail}>
          {project ? heading : <TurningText text={heading} delayMs={25} />}
        </h2>
        {project ? (
          <div className={styles.subtitle}>
            {project.channel === 'local' || fullViewTitle ? (
              <span className={styles.breadcrumb}>
                {fullViewTitle ?? (
                  <TurningText text={t('common.session.main')} delayMs={55} />
                )}
              </span>
            ) : null}
            <span className={styles.tag}>{projectTag(project, locale)}</span>
            {detail ? (
              <span className={styles.path} title={fullDetail}>
                {detail}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className={styles.right}>
        {previousMainCount > 0 && onTogglePreviousMain ? (
          <button
            type="button"
            onClick={onTogglePreviousMain}
            aria-pressed={previousMainOpen}
            className={styles.history}
          >
            <History size={14} aria-hidden="true" />
            {t('nav.header.previousMainConversations', {
              count: previousMainCount,
            })}
          </button>
        ) : null}
        {onNewMainSession ? (
          <button
            type="button"
            onClick={onNewMainSession}
            className={styles.history}
          >
            <MessageSquarePlus size={14} aria-hidden="true" />
            {t('nav.header.newMainSession')}
          </button>
        ) : null}
        <div className={styles.group}>
          {project && onOpenProjectSettings ? (
            <button
              type="button"
              className={styles.toggle}
              aria-label={t('nav.header.projectSettings')}
              title={t('nav.header.projectSettings')}
              onClick={() => onOpenProjectSettings(project.id)}
            >
              <Settings size={15} aria-hidden="true" />
            </button>
          ) : null}
          {onToggleInspector ? (
            <button
              type="button"
              className={styles.toggle}
              aria-label={t('nav.header.toggleInspector')}
              title={t('nav.header.inspectorTitle', {
                shortcut: isMac ? '⌘I' : 'Ctrl+I',
              })}
              aria-pressed={inspectorOpen}
              onClick={onToggleInspector}
            >
              <Info size={15} aria-hidden="true" />
            </button>
          ) : null}
          {onTogglePanel ? (
            <button
              type="button"
              className={
                !panelOpen && panelCount && panelCount > 0
                  ? `${styles.toggle} ${styles.toggleCount}`
                  : styles.toggle
              }
              aria-label={panelActionLabel}
              title={t('nav.header.togglePanelTitle', {
                action: panelActionLabel,
                shortcut: isMac ? '⇧⌘I' : 'Ctrl+Shift+I',
              })}
              aria-pressed={panelOpen}
              onClick={onTogglePanel}
            >
              <PanelRight size={15} aria-hidden="true" />
              {!panelOpen && panelCount && panelCount > 0 ? (
                <span className={styles.panelCount} aria-hidden="true">
                  {panelCount}
                </span>
              ) : null}
            </button>
          ) : null}
        </div>
      </div>
    </header>
  )
}

/** App-level `HeaderBar` adapter keeping `app.tsx` concise and within size budget. */
export function AppHeaderBar({
  project,
  homeDir,
  title,
  fullViewSession,
  sidebarCollapsed,
  isMac,
  hasSessionsRail,
  threadsOpen,
  activeThreadCount,
  inspectable,
  inspectorOpen,
  mainSession,
  onToggleSidebar,
  onTogglePanel,
  onToggleInspector,
  onOpenProjectSettings,
}: {
  project?: Project
  homeDir?: string
  title?: string
  fullViewSession?: Session
  sidebarCollapsed: boolean
  isMac: boolean
  hasSessionsRail: boolean
  threadsOpen: boolean
  activeThreadCount: number
  inspectable: boolean
  inspectorOpen: boolean
  mainSession: ReturnType<typeof useMainSession>
  onToggleSidebar: () => void
  onTogglePanel: () => void
  onToggleInspector: () => void
  onOpenProjectSettings: (projectId: string) => void
}) {
  const { t } = useI18n()
  const inFullView = Boolean(fullViewSession)
  return (
    <HeaderBar
      project={project}
      homeDir={homeDir}
      title={title}
      fullViewTitle={
        inFullView
          ? fullViewSession?.task || t('common.session.newThread')
          : undefined
      }
      sidebarCollapsed={sidebarCollapsed}
      isMac={isMac}
      panelOpen={hasSessionsRail ? threadsOpen && !inFullView : undefined}
      panelCount={hasSessionsRail ? activeThreadCount : undefined}
      panelKind="threads"
      inspectorOpen={inspectable ? inspectorOpen : undefined}
      onToggleSidebar={onToggleSidebar}
      onTogglePanel={hasSessionsRail ? onTogglePanel : undefined}
      onToggleInspector={inspectable ? onToggleInspector : undefined}
      onNewMainSession={
        project && mainSession.sessionId && !inFullView
          ? () => mainSession.openDialog(project)
          : undefined
      }
      previousMainCount={!inFullView ? mainSession.previousCount : 0}
      previousMainOpen={mainSession.historyOpen}
      onTogglePreviousMain={mainSession.controller?.toggleHistory}
      onOpenProjectSettings={project ? onOpenProjectSettings : undefined}
    />
  )
}
