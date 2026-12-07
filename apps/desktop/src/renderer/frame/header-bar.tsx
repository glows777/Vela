import { Info, PanelRight, Settings } from 'lucide-react'
import type { Project, WorkspacePreference } from '../../shared/bridge.ts'
import { projectName, projectTag, shortHomePath } from '../format.ts'
import { Select } from '../ui/select.tsx'
import styles from './header-bar.module.css'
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
 * 48px conversation bar: page name, source and folder or Lark chat ID, a waiting
 * indicator, optional standalone Workspace switcher, and the right-side sessions toggle.
 */
export function HeaderBar({
  project,
  homeDir,
  title,
  waiting = false,
  panelOpen,
  panelKind = 'sessions',
  inspectorOpen,
  workspaceSwitcher,
  onTogglePanel,
  onToggleInspector,
  onOpenProjectSettings,
}: {
  project?: Project
  homeDir?: string
  /** The page name when no project is open; Home otherwise. */
  title?: string
  waiting?: boolean
  panelOpen?: boolean
  panelKind?: 'threads' | 'sessions'
  inspectorOpen?: boolean
  workspaceSwitcher?: WorkspaceSwitcher
  onTogglePanel?: () => void
  onToggleInspector?: () => void
  onOpenProjectSettings?: (projectId: string) => void
}) {
  const fullDetail =
    project?.channel === 'lark'
      ? project.name
        ? project.id
        : undefined
      : (project?.cwd ?? workspaceSwitcher?.activeCwd)
  const detail = project
    ? project.channel === 'local'
      ? shortHomePath(
          project.cwd,
          (project.location?.environment ?? 'local') === 'local'
            ? homeDir
            : undefined,
        )
      : fullDetail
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
    <header className={styles.bar}>
      <h2 className={styles.title}>{heading}</h2>
      {project ? (
        <>
          {project.channel === 'local' ? (
            <span className={styles.breadcrumb}>· Main session</span>
          ) : null}
          <span
            className={[
              styles.tag,
              project.channel === 'lark' ? styles.tagLark : styles.tagLocal,
            ].join(' ')}
          >
            {projectTag(project)}
          </span>
          {detail ? (
            <span className={styles.path} title={fullDetail}>
              {detail}
            </span>
          ) : null}
        </>
      ) : workspaceSwitcher ? (
        <>
          <div className={styles.switcher}>
            <Select
              compact
              label="Workspace directory"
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
          {detail ? (
            <span className={styles.path} title={fullDetail}>
              {detail}
            </span>
          ) : null}
        </>
      ) : null}
      <div className={styles.right}>
        {waiting ? (
          <p className={styles.waiting}>
            <span className={styles.dot} aria-hidden="true" />
            Waiting for you
          </p>
        ) : null}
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
            title="Inspector"
            aria-pressed={inspectorOpen}
            onClick={onToggleInspector}
          >
            <Info size={15} aria-hidden="true" />
          </button>
        ) : null}
        {onTogglePanel ? (
          <button
            type="button"
            className={styles.toggle}
            aria-label={
              panelKind === 'threads'
                ? panelOpen
                  ? 'Hide threads'
                  : 'Show threads'
                : panelOpen
                  ? 'Hide sessions'
                  : 'Show sessions'
            }
            aria-pressed={panelOpen}
            onClick={onTogglePanel}
          >
            <PanelRight size={15} aria-hidden="true" />
          </button>
        ) : null}
      </div>
    </header>
  )
}
