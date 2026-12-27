import {
  Bookmark,
  Clock,
  Folder,
  House,
  MessagesSquare,
  PanelLeftClose,
  Plus,
  Search,
  SlidersHorizontal,
  SquarePen,
} from 'lucide-react'
import { LayoutGroup, motion } from 'motion/react'
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import velaFaceUrl from '../../assets/vela-icon-180.png'
import type {
  Connection,
  LocalProject,
  Project,
  Session,
  ThemeAppearance,
} from '../../shared/bridge.ts'
import type { LocalePreference } from '../../shared/i18n/index.ts'
import {
  projectIsUnnamed,
  projectName,
  projectTag,
  sessionProjectId,
} from '../format.ts'
import { useI18n } from '../i18n.tsx'
import {
  getIntegrationsAttentionCount,
  useIntegrationsBadge,
  useIntegrationsBadgePolling,
} from '../settings/integrations-badge-store.ts'
import { UpdateNotice } from '../settings/updates.tsx'
import { cn } from '../ui/cn.ts'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { NavPill } from '../ui/nav-pill.tsx'
import { TurningText } from '../ui/turning-text.tsx'
import { vela } from '../vela.ts'
import {
  MAX_SIDEBAR_JUMP_TARGETS,
  registerSidebarJumpTargets,
  SidebarJumpContext,
} from './sidebar-jump.ts'
import { styles } from './sidebar-styles.ts'
import { ThemePopover } from './theme-popover.tsx'
import {
  clampSidebarWidth,
  defaultSidebarWidth,
  loadSidebarWidth,
  maxSidebarWidth,
  SIDEBAR_MIN_WIDTH,
  saveSidebarWidth,
} from './ui-persistence.ts'
import { Wordmark } from './wordmark.tsx'

const SIDEBAR_PILL_ID = 'sidebar-nav-pill'

/** Manages persisted left sidebar width, viewport clamping, and active drag state for `App`. */
export function useSidebarWidth() {
  const [savedWidth, setSavedWidth] = useState<number | null>(() =>
    loadSidebarWidth(),
  )
  const [resizing, setResizing] = useState(false)
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  )

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const onResizeWidth = useCallback((next: number | null, commit: boolean) => {
    setSavedWidth(next)
    if (commit) saveSidebarWidth(next)
  }, [])

  const effectiveWidth =
    savedWidth === null ? null : clampSidebarWidth(savedWidth, viewportWidth)

  const appStyle: CSSProperties | undefined =
    effectiveWidth !== null
      ? ({ '--vela-sidebar-width': `${effectiveWidth}px` } as CSSProperties)
      : undefined

  return {
    effectiveWidth,
    viewportWidth,
    resizing,
    appStyle,
    onResizeWidth,
    onResizingChange: setResizing,
  }
}

function Row({
  icon,
  label,
  labelDelayMs,
  current = false,
  pill = false,
  pillDependency,
  disabled = false,
  badge,
  attentionDot = false,
  title,
  hint,
  onClick,
}: {
  icon: ReactNode
  label: string
  labelDelayMs?: number
  current?: boolean
  pill?: boolean
  pillDependency?: string
  disabled?: boolean
  badge?: number
  attentionDot?: boolean
  title?: string
  hint?: string
  onClick?: () => void
}) {
  return (
    <button
      type="button"
      className={cn(styles.row, pill && styles.rowPill)}
      aria-current={current ? 'page' : undefined}
      disabled={disabled}
      title={title}
      onClick={onClick}
    >
      {pill && current ? (
        <NavPill
          layoutId={SIDEBAR_PILL_ID}
          dependency={pillDependency}
          className={styles.navPill}
        />
      ) : null}
      <span className={styles.icon} aria-hidden="true">
        {icon}
      </span>
      <span className={styles.rowLabel}>
        {labelDelayMs !== undefined ? (
          <TurningText text={label} delayMs={labelDelayMs} />
        ) : (
          label
        )}
      </span>
      {badge ? (
        <span className={styles.badge} aria-hidden="true">
          {badge}
        </span>
      ) : null}
      {attentionDot ? (
        <span
          className={cn(styles.dot, styles.dot_waiting)}
          data-settings-integrations-dot="true"
          aria-hidden="true"
        />
      ) : null}
      {hint ? (
        <span className={styles.rowHint} aria-hidden="true">
          {hint}
        </span>
      ) : null}
    </button>
  )
}

function projectTone(
  project: Project,
  sessions: Record<string, Session>,
): 'waiting' | 'running' | 'idle' {
  let tone: 'waiting' | 'running' | 'idle' = 'idle'
  for (const session of Object.values(sessions)) {
    if (session.archived) continue
    if (session.channel !== project.channel) continue
    if (sessionProjectId(session) !== project.id) continue
    if (session.state === 'waiting') return 'waiting'
    if (session.state === 'running' || session.state === 'queued') {
      tone = 'running'
    }
  }
  return tone
}

/** Left sidebar: 48px traffic-light header, Search ⌘K + quick-new, nav, projects, agents slot, and compact footer. */
export function Sidebar({
  projects,
  sessions,
  connections,
  needsCount = 0,
  current,
  collapsed: sidebarCollapsed = false,
  showJumpBadges = false,
  sidebarWidth = null,
  viewportWidth,
  resizing = false,
  onResizeWidth,
  onResizingChange,
  sidebarShortcut,
  onToggleCollapse,
  onHome,
  onRoutines,
  onMemory,
  onProject,
  onSettings,
  onLarkSettings,
  onOpenProjectSettings,
  onRemoveProject,
  newSessionShortcut,
  paletteShortcut,
  settingsShortcut,
  onNewSession,
  onOpenPalette,
  onNewProject,
  projectsSection,
  projectsJumpCount,
  agentsSection,
  footerExtra,
  appearance,
  localePreference,
  onUpdateAppearance,
  onUpdateLocale,
  onCheckUpdates,
}: {
  projects: Project[]
  sessions: Record<string, Session>
  connections: Record<string, Connection>
  needsCount?: number
  current: string
  collapsed?: boolean
  showJumpBadges?: boolean
  sidebarWidth?: number | null
  viewportWidth?: number
  resizing?: boolean
  onResizeWidth?: (width: number | null, commit: boolean) => void
  onResizingChange?: (resizing: boolean) => void
  sidebarShortcut?: string
  onToggleCollapse?: () => void
  onHome: () => void
  onRoutines: () => void
  onMemory: () => void
  onProject: (projectId: string) => void
  onSettings: () => void
  onLarkSettings: () => void
  onOpenProjectSettings?: (projectId: string) => void
  onRemoveProject?: (projectId: string) => void
  newSessionShortcut: string
  paletteShortcut: string
  settingsShortcut: string
  onNewSession: () => void
  onOpenPalette: () => void
  onNewProject: () => void
  /** Optional Projects v2 sidebar section replacing legacy Projects when enabled. */
  projectsSection?: ReactNode
  /** Number of visible project jump slots when `projectsSection` overrides legacy `projects`. */
  projectsJumpCount?: number
  /** Mount point between Projects and the footer for the Agents section. */
  agentsSection?: ReactNode
  /** Optional extra footer status row rendered below Lark and above Settings. */
  footerExtra?: ReactNode
  /** Current theme appearance for the compact sidebar footer quick menu. */
  appearance?: ThemeAppearance
  /** Active locale preference surfaced in the compact quick menu. */
  localePreference?: LocalePreference
  /** Persists updates made from the sidebar footer quick menu. */
  onUpdateAppearance?: (patch: Partial<ThemeAppearance>) => unknown
  /** Persists display language updates from the compact quick menu. */
  onUpdateLocale?: (locale: LocalePreference) => unknown
  /** Triggers an immediate Desktop update check from the quick menu. */
  onCheckUpdates?: () => unknown
}) {
  const { locale, t } = useI18n()
  useIntegrationsBadgePolling()
  const integrationsAttention = getIntegrationsAttentionCount(
    useIntegrationsBadge(),
  )
  const lark = connections.lark
  const larkGroupCount = projects.filter((p) => p.channel === 'lark').length
  const [confirmRemove, setConfirmRemove] = useState<{
    project: LocalProject
    trigger: HTMLButtonElement
  }>()
  const asideRef = useRef<HTMLElement>(null)
  const dragCleanupRef = useRef<(() => void) | undefined>(undefined)

  useEffect(() => {
    if (sidebarCollapsed) {
      dragCleanupRef.current?.()
      onResizingChange?.(false)
    }
  }, [sidebarCollapsed, onResizingChange])

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  useEffect(() => {
    if (projectsSection !== undefined) return
    registerSidebarJumpTargets(
      'projects',
      projects.slice(0, MAX_SIDEBAR_JUMP_TARGETS).map((project) => ({
        key: `project:${project.id}`,
        activate: () => onProject(project.id),
      })),
    )
    return () => registerSidebarJumpTargets('projects', [])
  }, [projectsSection, projects, onProject])

  const projectJumpCount = Math.min(
    MAX_SIDEBAR_JUMP_TARGETS,
    projectsJumpCount ?? projects.length,
  )
  const effectiveShowJumpBadges = Boolean(showJumpBadges && !sidebarCollapsed)

  const resolvedWidth =
    sidebarWidth !== null
      ? clampSidebarWidth(sidebarWidth, viewportWidth)
      : defaultSidebarWidth(viewportWidth)
  const upperWidth = maxSidebarWidth(viewportWidth)

  const resetWidth = () => {
    onResizeWidth?.(null, true)
  }

  const beginDrag = (event: ReactPointerEvent<HTMLHRElement>) => {
    if (sidebarCollapsed || !onResizeWidth || event.button !== 0) return
    event.preventDefault()
    dragCleanupRef.current?.()
    const startX = event.clientX
    const measured = asideRef.current?.getBoundingClientRect().width
    const startWidth =
      measured && measured > 0 ? Math.round(measured) : resolvedWidth
    let latestWidth = startWidth
    let moved = false
    onResizingChange?.(true)

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.clientX === startX && !moved) return
      moved = true
      const vw =
        typeof window !== 'undefined' ? window.innerWidth : viewportWidth
      latestWidth = clampSidebarWidth(
        startWidth + (moveEvent.clientX - startX),
        vw,
      )
      onResizeWidth(latestWidth, false)
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      dragCleanupRef.current = undefined
    }

    const onUp = () => {
      cleanup()
      onResizingChange?.(false)
      if (moved) onResizeWidth(latestWidth, true)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    dragCleanupRef.current = cleanup
  }

  const handleResizerKeyDown = (event: ReactKeyboardEvent<HTMLHRElement>) => {
    if (sidebarCollapsed || !onResizeWidth) return
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const delta = event.key === 'ArrowRight' ? 16 : -16
      const next = clampSidebarWidth(resolvedWidth + delta, viewportWidth)
      onResizeWidth(next, true)
    } else if (event.key === 'Home') {
      event.preventDefault()
      resetWidth()
    }
  }

  const handleProjectContextMenu = async (
    project: Project,
    trigger: HTMLButtonElement,
  ) => {
    if (project.channel === 'local') {
      const action = await vela.showContextMenu([
        { id: 'open', label: t('nav.sidebar.contextOpenProject') },
        ...(onOpenProjectSettings
          ? [{ id: 'settings', label: t('nav.sidebar.contextProjectSettings') }]
          : []),
        { type: 'separator' },
        { id: 'copy-path', label: t('nav.sidebar.contextCopyPath') },
        ...(onRemoveProject
          ? [{ id: 'remove', label: t('nav.sidebar.contextRemoveProject') }]
          : []),
      ])
      if (action === 'open') onProject(project.id)
      else if (action === 'settings') onOpenProjectSettings?.(project.id)
      else if (action === 'copy-path') void vela.copyMessageCode(project.cwd)
      else if (action === 'remove') setConfirmRemove({ project, trigger })
      return
    }
    const action = await vela.showContextMenu([
      { id: 'open', label: t('nav.sidebar.contextOpenGroup') },
      ...(onOpenProjectSettings
        ? [{ id: 'settings', label: t('nav.sidebar.contextProjectSettings') }]
        : []),
      { type: 'separator' },
      { id: 'open-lark', label: t('nav.sidebar.contextOpenInLark') },
    ])
    if (action === 'open') onProject(project.id)
    else if (action === 'settings') onOpenProjectSettings?.(project.id)
    else if (action === 'open-lark') void vela.openLarkChat(project.id)
  }

  return (
    <aside
      ref={asideRef}
      className={styles.sidebar}
      data-vela-sidebar="true"
      aria-label={t('nav.sidebar.aria')}
      data-collapsed={sidebarCollapsed ? 'true' : undefined}
      inert={sidebarCollapsed}
    >
      <div className={styles.panel}>
        <div className={styles.windowDrag}>
          {onToggleCollapse ? (
            <button
              type="button"
              className={styles.collapseBtn}
              aria-label={t('nav.sidebar.hide')}
              title={
                sidebarShortcut
                  ? t('nav.sidebar.hideTitle', { shortcut: sidebarShortcut })
                  : t('nav.sidebar.hide')
              }
              onClick={onToggleCollapse}
            >
              <PanelLeftClose size={15} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <div className={styles.brand}>
          <img className={styles.brandFace} src={velaFaceUrl} alt="" />
          <Wordmark />
        </div>
        <div className={styles.controls}>
          <button
            type="button"
            className={styles.searchTrigger}
            aria-label={t('nav.sidebar.searchAria')}
            onClick={(event) => {
              event.currentTarget.focus()
              onOpenPalette()
            }}
          >
            <Search size={13} aria-hidden="true" />
            <span className={styles.searchLabel}>
              <TurningText text={t('nav.sidebar.searchLabel')} delayMs={25} />
            </span>
            <span className={styles.searchShortcut} aria-hidden="true">
              {paletteShortcut}
            </span>
          </button>
          <button
            type="button"
            className={styles.newIconBtn}
            aria-label={t('nav.sidebar.newSession')}
            title={t('nav.sidebar.newSessionTitle', {
              shortcut: newSessionShortcut,
            })}
            onClick={onNewSession}
          >
            <SquarePen size={14} aria-hidden="true" />
          </button>
        </div>
        <LayoutGroup id="sidebar-nav">
          <SidebarJumpContext.Provider
            value={{
              showBadges: effectiveShowJumpBadges,
              projectJumpCount,
            }}
          >
            <motion.div layoutScroll className={styles.inner}>
              <nav
                className={styles.nav}
                aria-label={t('nav.sidebar.pagesAria')}
              >
                <Row
                  icon={<House size={15} />}
                  label={t('nav.page.home')}
                  labelDelayMs={40}
                  current={current === 'home'}
                  pill
                  pillDependency={current}
                  badge={needsCount}
                  onClick={onHome}
                />
                <Row
                  icon={<Clock size={15} />}
                  label={t('nav.page.routines')}
                  labelDelayMs={70}
                  current={current === 'routines'}
                  pill
                  pillDependency={current}
                  onClick={onRoutines}
                />
                <Row
                  icon={<Bookmark size={15} />}
                  label={t('nav.page.memory')}
                  labelDelayMs={100}
                  current={current === 'memory'}
                  pill
                  pillDependency={current}
                  onClick={onMemory}
                />
              </nav>
              {projectsSection ?? (
                <section
                  className={styles.projects}
                  aria-label={t('nav.sidebar.projects')}
                >
                  <div
                    className={styles.sectionHead}
                    data-empty={projects.length === 0 ? 'true' : undefined}
                  >
                    <h2 className={styles.label}>
                      {t('nav.sidebar.projects')}
                    </h2>
                    <button
                      type="button"
                      className={styles.add}
                      aria-label={t('nav.sidebar.newProject')}
                      onClick={onNewProject}
                    >
                      <Plus size={14} aria-hidden="true" />
                    </button>
                  </div>
                  {projects.length === 0 ? (
                    <p className={styles.empty}>
                      {t('nav.sidebar.noProjects')}
                    </p>
                  ) : (
                    <ul className={styles.list}>
                      {projects.map((project, index) => {
                        const tone = projectTone(project, sessions)
                        const jumpIndex =
                          index < MAX_SIDEBAR_JUMP_TARGETS
                            ? index + 1
                            : undefined
                        const showJump =
                          effectiveShowJumpBadges && jumpIndex !== undefined
                        return (
                          <li key={project.id}>
                            <button
                              type="button"
                              className={cn(styles.row, styles.rowPill)}
                              data-sidebar-jump-index={jumpIndex}
                              aria-current={
                                current === project.id ? 'page' : undefined
                              }
                              onClick={() => onProject(project.id)}
                              onContextMenu={(event) => {
                                event.preventDefault()
                                void handleProjectContextMenu(
                                  project,
                                  event.currentTarget,
                                )
                              }}
                            >
                              {current === project.id ? (
                                <NavPill
                                  layoutId={SIDEBAR_PILL_ID}
                                  dependency={current}
                                  className={styles.navPill}
                                />
                              ) : null}
                              <span className={styles.icon} aria-hidden="true">
                                {project.channel === 'lark' ? (
                                  <MessagesSquare size={15} />
                                ) : (
                                  <Folder size={15} />
                                )}
                              </span>
                              <span
                                className={[
                                  styles.rowLabel,
                                  projectIsUnnamed(project)
                                    ? styles.unnamed
                                    : '',
                                ]
                                  .filter(Boolean)
                                  .join(' ')}
                                title={
                                  project.channel === 'lark'
                                    ? project.id
                                    : project.cwd
                                }
                              >
                                {projectName(project, locale)}
                              </span>
                              {/* The icon shows the kind; screen readers hear it with the name. */}
                              <span className={styles.srOnly}>
                                {projectTag(project, locale)}
                              </span>
                              {showJump ? (
                                <span
                                  className={styles.jumpBadge}
                                  data-sidebar-jump-badge={jumpIndex}
                                  aria-hidden="true"
                                >
                                  {jumpIndex}
                                </span>
                              ) : tone !== 'idle' ? (
                                <span
                                  className={[
                                    styles.dot,
                                    styles[`dot_${tone}`],
                                  ].join(' ')}
                                  aria-hidden="true"
                                />
                              ) : null}
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </section>
              )}
              {agentsSection}
            </motion.div>
          </SidebarJumpContext.Provider>
        </LayoutGroup>
        <div className={styles.footer}>
          <UpdateNotice className={styles.larkRow} />
          {lark ? (
            <>
              <button
                type="button"
                className={styles.larkRow}
                data-connected={lark.connected}
                title={lark.error || t('nav.sidebar.larkSettingsTitle')}
                onClick={onLarkSettings}
              >
                <span className={styles.connectionDot} aria-hidden="true" />
                <span className={styles.larkText}>
                  {lark.connected
                    ? t('nav.sidebar.larkOn')
                    : t('nav.sidebar.larkOff')}
                </span>
                {larkGroupCount > 0 ? (
                  <span className={styles.larkGroups}>
                    {t('nav.sidebar.larkGroups', { count: larkGroupCount })}
                  </span>
                ) : null}
              </button>
              {!lark.connected && lark.error ? (
                <p className={styles.connectionError} title={lark.error}>
                  {lark.error}
                </p>
              ) : null}
            </>
          ) : null}
          {footerExtra}
          <div className={styles.footerBottom}>
            <Row
              icon={<SlidersHorizontal size={15} />}
              label={t('nav.page.settings')}
              labelDelayMs={135}
              attentionDot={integrationsAttention > 0}
              title={
                integrationsAttention > 0
                  ? t('nav.sidebar.settingsUpdatesAvailable', {
                      count: integrationsAttention,
                    })
                  : undefined
              }
              hint={settingsShortcut}
              current={current === 'settings'}
              onClick={onSettings}
            />
            {appearance && onUpdateAppearance ? (
              <ThemePopover
                appearance={appearance}
                localePreference={localePreference}
                collapsed={sidebarCollapsed}
                settingsShortcut={settingsShortcut}
                paletteShortcut={paletteShortcut}
                onUpdate={onUpdateAppearance}
                onUpdateLocale={onUpdateLocale}
                onOpenSettings={onSettings}
                onOpenPalette={onOpenPalette}
                onCheckUpdates={onCheckUpdates}
              />
            ) : null}
          </div>
        </div>
      </div>
      {!sidebarCollapsed && onResizeWidth ? (
        <hr
          className={cn(styles.resizer, resizing && styles.resizerDragging)}
          aria-label={t('nav.sidebar.resizeAria')}
          aria-orientation="vertical"
          aria-valuemin={SIDEBAR_MIN_WIDTH}
          aria-valuemax={upperWidth}
          aria-valuenow={resolvedWidth}
          title={t('common.drawer.resizeTitle')}
          tabIndex={0}
          onPointerDown={beginDrag}
          onDoubleClick={resetWidth}
          onKeyDown={handleResizerKeyDown}
        />
      ) : null}
      {confirmRemove && onRemoveProject ? (
        <ConfirmDialog
          title={t('nav.sidebar.removeProjectTitle')}
          description={t('nav.sidebar.removeProjectConfirm', {
            name: projectName(confirmRemove.project, locale),
            cwd: confirmRemove.project.cwd,
          })}
          trigger={confirmRemove.trigger}
          onCancel={() => setConfirmRemove(undefined)}
          onConfirm={() => {
            const id = confirmRemove.project.id
            setConfirmRemove(undefined)
            onRemoveProject(id)
          }}
        />
      ) : null}
    </aside>
  )
}
