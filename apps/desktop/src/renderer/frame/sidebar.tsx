import {
  Clock,
  House,
  MessageCircle,
  Plus,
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
import styles from './sidebar.module.css'
import { Wordmark } from './wordmark.tsx'

function Row({
  icon,
  label,
  current = false,
  disabled = false,
  badge,
  onClick,
}: {
  icon: ReactNode
  label: string
  current?: boolean
  disabled?: boolean
  badge?: number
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
    </button>
  )
}

/** The inline Lark connection status beside the wordmark: on, or off with an optional reason below. */
function LarkState({ connection }: { connection: Connection }) {
  return (
    <p
      className={styles.connectionLine}
      title={connection.error}
      data-connected={connection.connected}
    >
      <span className={styles.connectionDot} aria-hidden="true" />
      Lark · {connection.connected ? 'on' : 'off'}
    </p>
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

/** Fixed frame: macOS traffic-light top strip, wordmark, primary CTA, nav, projects, and Settings. */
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
  onRemoveProject,
  newSessionShortcut,
  onNewSession,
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
  onRemoveProject?: (projectId: string) => void
  newSessionShortcut: string
  onNewSession: () => void
  onNewProject: () => void
}) {
  const lark = connections.lark
  const [confirmRemove, setConfirmRemove] = useState<{
    project: LocalProject
    trigger: HTMLButtonElement
  }>()
  return (
    <aside className={styles.sidebar} aria-label="Sidebar">
      <div className={styles.windowDrag} />
      <div className={styles.inner}>
        <div className={styles.brandBlock}>
          <div className={styles.brand}>
            <Wordmark heading />
            {lark ? <LarkState connection={lark} /> : null}
          </div>
          {lark && !lark.connected && lark.error ? (
            <p className={styles.connectionError} title={lark.error}>
              {lark.error}
            </p>
          ) : null}
        </div>
        <nav className={styles.nav} aria-label="Pages">
          <button
            type="button"
            className={styles.newSession}
            aria-label="New session"
            onClick={onNewSession}
          >
            <span className={styles.newSessionIcon} aria-hidden="true">
              <SquarePen size={16} />
            </span>
            <span className={styles.rowLabel}>New session</span>
            <kbd className={styles.shortcut}>{newSessionShortcut}</kbd>
          </button>
          <Row
            icon={<House size={16} />}
            label="Home"
            current={current === 'home'}
            badge={needsCount}
            onClick={onHome}
          />
          <Row
            icon={<MessageCircle size={16} />}
            label="Quick chat"
            current={current === 'quick'}
            onClick={onQuick}
          />
          <Row
            icon={<Clock size={16} />}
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
              <Plus size={15} aria-hidden="true" />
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
        <div className={styles.footer}>
          <Row
            icon={<SlidersHorizontal size={16} />}
            label="Settings"
            current={current === 'settings'}
            onClick={onSettings}
          />
        </div>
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
