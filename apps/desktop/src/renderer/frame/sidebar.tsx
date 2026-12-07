import {
  Clock,
  House,
  MessageCircle,
  Plus,
  Search,
  SlidersHorizontal,
  SquarePen,
  Trash2,
} from 'lucide-react'
import { type ReactNode, useState } from 'react'
import type {
  Connection,
  LocalProject,
  Project,
  Session,
} from '../../shared/bridge.ts'
import {
  projectName,
  projectNameIsId,
  projectTag,
  sessionProjectId,
} from '../format.ts'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { vela } from '../vela.ts'
import styles from './sidebar.module.css'
import { Wordmark } from './wordmark.tsx'

function Row({
  icon,
  label,
  current = false,
  disabled = false,
  badge,
  hint,
  onClick,
}: {
  icon: ReactNode
  label: string
  current?: boolean
  disabled?: boolean
  badge?: number
  hint?: string
  onClick?: () => void
}) {
  return (
    <button
      type="button"
      className={styles.row}
      aria-current={current ? 'page' : undefined}
      disabled={disabled}
      onClick={onClick}
    >
      <span className={styles.icon} aria-hidden="true">
        {icon}
      </span>
      <span className={styles.rowLabel}>{label}</span>
      {badge ? (
        <span className={styles.badge} aria-hidden="true">
          {badge}
        </span>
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
    if (session.channel !== project.channel) continue
    if (sessionProjectId(session) !== project.id) continue
    if (session.channel !== 'local' && session.topic === undefined) continue
    if (session.state === 'waiting') return 'waiting'
    if (session.state === 'running' || session.state === 'queued') {
      tone = 'running'
    }
  }
  return tone
}

/** v10 left sidebar: 48px traffic-light header, Search ⌘K + quick-new, nav, projects, and compact footer. */
export function Sidebar({
  projects,
  sessions,
  connections,
  needsCount = 0,
  current,
  onHome,
  onQuick,
  onRoutines,
  onProject,
  onSettings,
  onLarkSettings,
  onRemoveProject,
  newSessionShortcut,
  paletteShortcut,
  settingsShortcut,
  onNewSession,
  onOpenPalette,
  onNewProject,
}: {
  projects: Project[]
  sessions: Record<string, Session>
  connections: Record<string, Connection>
  needsCount?: number
  current: string
  onHome: () => void
  onQuick: () => void
  onRoutines: () => void
  onProject: (projectId: string) => void
  onSettings: () => void
  onLarkSettings: () => void
  onRemoveProject?: (projectId: string) => void
  newSessionShortcut: string
  paletteShortcut: string
  settingsShortcut: string
  onNewSession: () => void
  onOpenPalette: () => void
  onNewProject: () => void
}) {
  const lark = connections.lark
  const larkGroupCount = projects.filter((p) => p.channel === 'lark').length
  const [confirmRemove, setConfirmRemove] = useState<{
    project: LocalProject
    trigger: HTMLButtonElement
  }>()

  const handleProjectContextMenu = async (
    project: Project,
    trigger: HTMLButtonElement,
  ) => {
    if (project.channel === 'local') {
      const action = await vela.showContextMenu([
        { id: 'open', label: 'Open project' },
        { type: 'separator' },
        { id: 'copy-path', label: 'Copy folder path' },
        ...(onRemoveProject ? [{ id: 'remove', label: 'Remove project' }] : []),
      ])
      if (action === 'open') onProject(project.id)
      else if (action === 'copy-path') void vela.copyMessageCode(project.cwd)
      else if (action === 'remove') setConfirmRemove({ project, trigger })
      return
    }
    const action = await vela.showContextMenu([
      { id: 'open', label: 'Open group' },
      { type: 'separator' },
      { id: 'open-lark', label: 'Open in Lark' },
    ])
    if (action === 'open') onProject(project.id)
    else if (action === 'open-lark') void vela.openLarkChat(project.id)
  }

  return (
    <aside className={styles.sidebar} aria-label="Sidebar">
      <div className={styles.windowDrag}>
        <Wordmark heading />
      </div>
      <div className={styles.controls}>
        <button
          type="button"
          className={styles.searchTrigger}
          aria-label="Search commands"
          onClick={onOpenPalette}
        >
          <Search size={13} aria-hidden="true" />
          <span className={styles.searchLabel}>Search…</span>
          <span className={styles.searchShortcut} aria-hidden="true">
            {paletteShortcut}
          </span>
        </button>
        <button
          type="button"
          className={styles.newIconBtn}
          aria-label="New session"
          title={`New session (${newSessionShortcut})`}
          onClick={onNewSession}
        >
          <SquarePen size={14} aria-hidden="true" />
        </button>
      </div>
      <div className={styles.inner}>
        <nav className={styles.nav} aria-label="Pages">
          <Row
            icon={<House size={15} />}
            label="Home"
            current={current === 'home'}
            badge={needsCount}
            onClick={onHome}
          />
          <Row
            icon={<MessageCircle size={15} />}
            label="Quick chat"
            current={current === 'quick'}
            onClick={onQuick}
          />
          <Row
            icon={<Clock size={15} />}
            label="Routines"
            current={current === 'routines'}
            onClick={onRoutines}
          />
        </nav>
        <section className={styles.projects} aria-label="Projects">
          <div className={styles.sectionHead}>
            <h2 className={styles.label}>Projects</h2>
            <button
              type="button"
              className={styles.add}
              aria-label="New project"
              onClick={onNewProject}
            >
              <Plus size={14} aria-hidden="true" />
            </button>
          </div>
          {projects.length === 0 ? (
            <p className={styles.empty}>No projects yet.</p>
          ) : (
            <ul className={styles.list}>
              {projects.map((project) => {
                const tone = projectTone(project, sessions)
                const activeLocal =
                  current === project.id &&
                  project.channel === 'local' &&
                  Boolean(onRemoveProject)
                return (
                  <li key={project.id} className={styles.projectItem}>
                    <button
                      type="button"
                      className={styles.row}
                      aria-current={current === project.id ? 'page' : undefined}
                      onClick={() => onProject(project.id)}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        void handleProjectContextMenu(
                          project,
                          event.currentTarget,
                        )
                      }}
                    >
                      <span
                        className={[styles.dot, styles[`dot_${tone}`]].join(
                          ' ',
                        )}
                        aria-hidden="true"
                      />
                      <span
                        className={[
                          styles.rowLabel,
                          projectNameIsId(project) ? styles.mono : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                      >
                        {projectName(project)}
                      </span>
                      <span
                        className={[
                          styles.tag,
                          project.channel === 'lark'
                            ? styles.tagLark
                            : styles.tagLocal,
                        ].join(' ')}
                      >
                        {projectTag(project)}
                      </span>
                    </button>
                    {activeLocal ? (
                      <button
                        type="button"
                        className={styles.removeBtn}
                        aria-label="Remove project"
                        title="Remove project"
                        onClick={(event) =>
                          setConfirmRemove({
                            project,
                            trigger: event.currentTarget,
                          })
                        }
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      </div>
      <div className={styles.footer}>
        {lark ? (
          <>
            <button
              type="button"
              className={styles.larkRow}
              data-connected={lark.connected}
              title={lark.error || 'Open Lark settings'}
              onClick={onLarkSettings}
            >
              <span className={styles.connectionDot} aria-hidden="true" />
              <span className={styles.larkText}>
                Lark · {lark.connected ? 'on' : 'off'}
              </span>
              {larkGroupCount > 0 ? (
                <span className={styles.larkGroups}>
                  {larkGroupCount} {larkGroupCount === 1 ? 'group' : 'groups'}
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
        <Row
          icon={<SlidersHorizontal size={15} />}
          label="Settings"
          hint={settingsShortcut}
          current={current === 'settings'}
          onClick={onSettings}
        />
      </div>
      {confirmRemove && onRemoveProject ? (
        <ConfirmDialog
          title="Remove project"
          description={`Remove “${projectName(confirmRemove.project)}” from Vela? Its Vela chat history will be deleted; files in ${confirmRemove.project.cwd} stay on this computer.`}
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
