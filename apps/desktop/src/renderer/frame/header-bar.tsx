import {
  History,
  Info,
  MessageSquarePlus,
  PanelLeft,
  PanelRight,
  Settings,
} from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import type { Project } from '../../shared/bridge.ts'
import { projectName, projectTag, shortHomePath } from '../format.ts'
import { velaMotion } from '../ui/motion.ts'
import { styles } from './header-bar-styles.ts'

/** 52px conversation bar: optional sidebar expand toggle, page/project title, and right actions. */
export function HeaderBar({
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
  const reduced = useReducedMotion() ?? false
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
  const heading = project ? projectName(project) : (title ?? 'Home')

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
        <AnimatePresence mode="wait" initial={false}>
          <motion.h2
            key={heading}
            className={styles.title}
            title={fullDetail}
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
        <div className={styles.group}>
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
