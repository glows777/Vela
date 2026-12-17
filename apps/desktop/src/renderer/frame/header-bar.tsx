import {
  History,
  Info,
  MessageSquarePlus,
  PanelLeft,
  PanelRight,
  Settings,
} from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import type { Project, WorkspacePreference } from '../../shared/bridge.ts'
import { projectName, projectTag, shortHomePath } from '../format.ts'
import { velaMotion } from '../ui/motion.ts'
import { Select } from '../ui/select.tsx'
import { styles } from './header-bar-styles.ts'
import {
  type WorkspaceGroup,
  workspaceDisplayName,
} from './workspace-groups.ts'

export type WorkspaceSwitcher = {
  activeCwd?: string
  hideQuickOption?: boolean
  workspaces: readonly WorkspaceGroup[]
  workspacePreferences?: Record<string, WorkspacePreference>
  onSelectWorkspace: (cwd?: string, preserveNoWorkspace?: boolean) => void
  onAddWorkspace: () => void
  onOpenWorkspaceSettings?: (cwd: string) => void
}

const QUICK_OPTION = '__quick__'
const ADD_WORKSPACE_OPTION = '__add_workspace__'

/**
 * 52px conversation bar: optional sidebar expand toggle, page/workspace title
 * (clickable switcher only when sidebar is collapsed), and right actions.
 */
export function HeaderBar({
  project,
  homeDir,
  title,
  subtitle,
  fullViewTitle,
  sidebarCollapsed = false,
  isMac = false,
  panelOpen,
  panelCount,
  panelKind = 'sessions',
  inspectorOpen,
  workspaceSwitcher,
  onToggleSidebar,
  onTogglePanel,
  onToggleInspector,
  onHistory,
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
  /** Optional quiet subtitle for non-project views without a workspace path (e.g. Quick chat). */
  subtitle?: string
  /** Active thread title when a Local project thread is open in Full view. */
  fullViewTitle?: string
  sidebarCollapsed?: boolean
  isMac?: boolean
  panelOpen?: boolean
  /** Active thread count shown on the collapsed threads toggle when greater than zero. */
  panelCount?: number
  panelKind?: 'threads' | 'sessions'
  inspectorOpen?: boolean
  workspaceSwitcher?: WorkspaceSwitcher
  onToggleSidebar?: () => void
  onTogglePanel?: () => void
  onToggleInspector?: () => void
  onHistory?: () => void
  onNewMainSession?: () => void
  previousMainCount?: number
  previousMainOpen?: boolean
  onTogglePreviousMain?: () => void
  onOpenProjectSettings?: (projectId: string) => void
}) {
  const reduced = useReducedMotion() ?? false
  const fullDetail =
    project?.channel === 'lark'
      ? project.id
      : (project?.cwd ?? workspaceSwitcher?.activeCwd)
  const detail = project
    ? project.channel === 'local'
      ? shortHomePath(
          project.cwd,
          (project.location?.environment ?? 'local') === 'local'
            ? homeDir
            : undefined,
        )
      : undefined
    : workspaceSwitcher?.activeCwd
      ? shortHomePath(workspaceSwitcher.activeCwd, homeDir)
      : undefined
  const heading = project
    ? projectName(project)
    : workspaceSwitcher?.activeCwd
      ? workspaceDisplayName(
          workspaceSwitcher.activeCwd,
          workspaceSwitcher.workspacePreferences,
        )
      : (title ?? 'Home')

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
          aria-label="Show sidebar"
          title={`Show sidebar (${isMac ? '⌘\\' : 'Ctrl+\\'})`}
          onClick={onToggleSidebar}
        >
          <PanelLeft size={15} aria-hidden="true" />
        </button>
      ) : null}
      <div className={styles.titles}>
        {!project && workspaceSwitcher && sidebarCollapsed ? (
          <div className={styles.switcher} title={fullDetail}>
            <Select
              compact
              hideDot
              className={styles.titleSelect}
              label="Workspace directory"
              displayLabel={heading}
              value={workspaceSwitcher.activeCwd ?? QUICK_OPTION}
              options={[
                ...(workspaceSwitcher.hideQuickOption
                  ? []
                  : [{ value: QUICK_OPTION, label: 'Quick chat (no folder)' }]),
                ...workspaceSwitcher.workspaces.map((ws) => ({
                  value: ws.cwd,
                  label: `${ws.name} · ${shortHomePath(ws.cwd, homeDir)}`,
                })),
                { value: ADD_WORKSPACE_OPTION, label: 'Add workspace…' },
              ]}
              onChange={(value) => {
                if (value === ADD_WORKSPACE_OPTION) {
                  workspaceSwitcher.onAddWorkspace()
                  return
                }
                if (value === QUICK_OPTION) {
                  workspaceSwitcher.onSelectWorkspace(undefined, true)
                  return
                }
                workspaceSwitcher.onSelectWorkspace(value)
              }}
            />
          </div>
        ) : (
          <AnimatePresence mode="wait" initial={false}>
            <motion.h2
              key={heading}
              className={styles.title}
              title={fullDetail ?? (subtitle ? heading : undefined)}
              initial={reduced ? false : { opacity: 0, y: 2 }}
              animate={{ opacity: 1, y: 0 }}
              exit={
                reduced
                  ? { opacity: 0, transition: velaMotion.instant }
                  : { opacity: 0, y: -2, transition: { duration: 0.08 } }
              }
              transition={
                reduced
                  ? velaMotion.instant
                  : { duration: 0.12, ease: [...velaMotion.ease.out] }
              }
            >
              {heading}
            </motion.h2>
          </AnimatePresence>
        )}
        {project ? (
          <div className={styles.subtitle}>
            {project.channel === 'local' || fullViewTitle ? (
              <span className={styles.breadcrumb}>
                {fullViewTitle ?? 'Main session'}
              </span>
            ) : null}
            <span className={styles.tag}>{projectTag(project)}</span>
            {detail ? (
              <span className={styles.path} title={fullDetail}>
                {detail}
              </span>
            ) : null}
          </div>
        ) : detail ? (
          <div className={styles.subtitle}>
            <span className={styles.path} title={fullDetail}>
              {detail}
            </span>
          </div>
        ) : subtitle ? (
          <div className={styles.subtitle}>
            <span className={styles.breadcrumb}>{subtitle}</span>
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
            Previous Main conversations ({previousMainCount})
          </button>
        ) : null}
        {onNewMainSession ? (
          <button
            type="button"
            onClick={onNewMainSession}
            className={styles.history}
          >
            <MessageSquarePlus size={14} aria-hidden="true" />
            New Main session…
          </button>
        ) : null}
        {onHistory && (
          <button type="button" onClick={onHistory} className={styles.history}>
            <History size={15} />
            View all
          </button>
        )}
        <div className={styles.group}>
          {workspaceSwitcher?.activeCwd &&
          workspaceSwitcher.onOpenWorkspaceSettings ? (
            <button
              type="button"
              className={styles.toggle}
              aria-label="Workspace Settings"
              title="Workspace Settings"
              onClick={() =>
                workspaceSwitcher.onOpenWorkspaceSettings?.(
                  workspaceSwitcher.activeCwd!,
                )
              }
            >
              <Settings size={15} aria-hidden="true" />
            </button>
          ) : null}
          {project && onOpenProjectSettings ? (
            <button
              type="button"
              className={styles.toggle}
              aria-label="Project Settings"
              title="Project Settings"
              onClick={() => onOpenProjectSettings(project.id)}
            >
              <Settings size={15} aria-hidden="true" />
            </button>
          ) : null}
          {onToggleInspector ? (
            <button
              type="button"
              className={styles.toggle}
              aria-label="Toggle Inspector"
              title={`Inspector (${isMac ? '⌘I' : 'Ctrl+I'})`}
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
              aria-label={
                panelKind === 'threads'
                  ? panelOpen
                    ? 'Hide threads'
                    : 'Show threads'
                  : panelOpen
                    ? 'Hide sessions'
                    : 'Show sessions'
              }
              title={`${
                panelKind === 'threads'
                  ? panelOpen
                    ? 'Hide threads'
                    : 'Show threads'
                  : panelOpen
                    ? 'Hide sessions'
                    : 'Show sessions'
              } (${isMac ? '⇧⌘I' : 'Ctrl+Shift+I'})`}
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
