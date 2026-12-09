import {
  Bookmark,
  ChevronRight,
  Clock,
  Folder,
  House,
  MessageCircle,
  MessagesSquare,
  PanelLeftClose,
  Plus,
  Search,
  SlidersHorizontal,
  SquarePen,
  Trash2,
} from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { type ReactNode, useState } from 'react'
import type {
  Connection,
  LocalProject,
  Project,
  Session,
  WorkspacePreference,
} from '../../shared/bridge.ts'
import {
  projectIsUnnamed,
  projectName,
  projectTag,
  sessionProjectId,
} from '../format.ts'
import { deleteSession } from '../store.ts'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { velaMotion } from '../ui/motion.ts'
import { vela } from '../vela.ts'
import { RenameSessionDialog } from './rename-session-dialog.tsx'
import styles from './sidebar.module.css'
import {
  groupStandaloneSessions,
  isQuickChatNavCurrent,
  normalizeWorkspacePath,
  type WorkspaceGroup,
} from './workspace-groups.ts'

const disclosureTransition = {
  duration: velaMotion.duration.quick,
  ease: velaMotion.ease.standard,
}

/** A disclosure group's children: they unfold and fold like an outline view. */
function TreeList({ open, children }: { open: boolean; children: ReactNode }) {
  const reduced = useReducedMotion()
  return (
    <AnimatePresence initial={false}>
      {open ? (
        <motion.ul
          className={styles.treeList}
          initial={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
          animate={reduced ? { opacity: 1 } : { height: 'auto', opacity: 1 }}
          exit={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
          transition={disclosureTransition}
          style={{ overflow: 'hidden' }}
        >
          {children}
        </motion.ul>
      ) : null}
    </AnimatePresence>
  )
}

/** A sidebar row that slides in when it is added after the sidebar first renders. */
function TreeItem({ children }: { children: ReactNode }) {
  const reduced = useReducedMotion()
  return (
    <motion.li
      layout={reduced ? false : 'position'}
      initial={reduced ? false : { opacity: 0, x: -6 }}
      animate={{ opacity: 1, x: 0 }}
      transition={disclosureTransition}
    >
      {children}
    </motion.li>
  )
}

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

function sessionDotClass(state: Session['state']): string {
  if (state === 'waiting') return styles.dot_waiting
  if (state === 'running' || state === 'queued') return styles.dot_running
  return styles.dot_idle
}

/** v10 left sidebar: 48px traffic-light header, Search ⌘K + quick-new, nav, projects, workspace-grouped sessions, and compact footer. */
export function Sidebar({
  projects,
  sessions,
  connections,
  pinnedWorkspaces = [],
  workspacePreferences,
  homeDir,
  activeWorkspaceCwd,
  activeSessionId,
  needsCount = 0,
  current,
  collapsed: sidebarCollapsed = false,
  sidebarShortcut,
  onToggleCollapse,
  onHome,
  onQuick,
  onRoutines,
  onMemory,
  onProject,
  onOpenWorkspace,
  onNewWorkspaceSession,
  onOpenQuickChatsGroup,
  onOpenStandaloneSession,
  onSessionDeleted,
  onOpenWorkspaceSettings,
  onAddWorkspace,
  onUnpinWorkspace,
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
}: {
  projects: Project[]
  sessions: Record<string, Session>
  connections: Record<string, Connection>
  pinnedWorkspaces?: readonly string[]
  workspacePreferences?: Record<string, WorkspacePreference>
  homeDir?: string
  activeWorkspaceCwd?: string
  activeSessionId?: string
  needsCount?: number
  current: string
  collapsed?: boolean
  sidebarShortcut?: string
  onToggleCollapse?: () => void
  onHome: () => void
  onQuick: () => void
  onRoutines: () => void
  onMemory: () => void
  onProject: (projectId: string) => void
  onOpenWorkspace: (cwd: string) => void
  onNewWorkspaceSession: (cwd: string) => void
  onOpenQuickChatsGroup?: () => void
  onOpenStandaloneSession: (session: Session) => void
  onSessionDeleted?: (sessionId: string) => void
  onOpenWorkspaceSettings?: (cwd: string) => void
  onAddWorkspace: () => void
  onUnpinWorkspace: (cwd: string) => void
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
}) {
  const lark = connections.lark
  const larkGroupCount = projects.filter((p) => p.channel === 'lark').length
  const { workspaces, quickChats } = groupStandaloneSessions(
    sessions,
    pinnedWorkspaces,
    homeDir,
    workspacePreferences,
  )
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [confirmRemove, setConfirmRemove] = useState<{
    project: LocalProject
    trigger: HTMLButtonElement
  }>()
  const [renamingSession, setRenamingSession] = useState<Session | undefined>()
  const [confirmDeleteSession, setConfirmDeleteSession] = useState<{
    session: Session
    trigger: HTMLButtonElement
  }>()

  const normalizedActiveWorkspace = activeWorkspaceCwd
    ? normalizeWorkspacePath(activeWorkspaceCwd)
    : undefined

  const isExpanded = (key: string) => collapsed[key] !== true
  const toggleGroup = (key: string) =>
    setCollapsed((prev) => ({ ...prev, [key]: prev[key] !== true }))

  const handleWorkspaceContextMenu = async (ws: WorkspaceGroup) => {
    const action = await vela.showContextMenu([
      { id: 'new', label: 'New session' },
      ...(onOpenWorkspaceSettings
        ? [{ id: 'settings', label: 'Workspace Settings…' }]
        : []),
      { id: 'copy-path', label: 'Copy folder path' },
      ...(ws.pinned
        ? [
            { type: 'separator' as const },
            { id: 'unpin', label: 'Unpin workspace' },
          ]
        : []),
    ])
    if (action === 'new') onNewWorkspaceSession(ws.cwd)
    else if (action === 'settings') onOpenWorkspaceSettings?.(ws.cwd)
    else if (action === 'copy-path') void vela.copyMessageCode(ws.cwd)
    else if (action === 'unpin') onUnpinWorkspace(ws.cwd)
  }

  const handleSessionContextMenu = async (
    session: Session,
    trigger: HTMLButtonElement,
  ) => {
    const title = session.task || 'New session'
    const action = await vela.showContextMenu([
      { id: 'open', label: 'Open session' },
      { id: 'rename', label: 'Rename…' },
      { id: 'copy-title', label: 'Copy title' },
      { type: 'separator' },
      { id: 'delete', label: 'Delete session' },
    ])
    if (action === 'open') onOpenStandaloneSession(session)
    else if (action === 'rename') setRenamingSession(session)
    else if (action === 'copy-title') void vela.copyMessageCode(title)
    else if (action === 'delete') {
      const isEmptyUnnamed = !session.task?.trim() && session.state === 'done'
      if (isEmptyUnnamed || session.worktreeId) {
        void deleteSession(session.sessionId).then((deleted) => {
          if (deleted) onSessionDeleted?.(session.sessionId)
        })
      } else {
        setConfirmDeleteSession({ session, trigger })
      }
    }
  }

  const handleProjectContextMenu = async (
    project: Project,
    trigger: HTMLButtonElement,
  ) => {
    if (project.channel === 'local') {
      const action = await vela.showContextMenu([
        { id: 'open', label: 'Open project' },
        ...(onOpenProjectSettings
          ? [{ id: 'settings', label: 'Project Settings…' }]
          : []),
        { type: 'separator' },
        { id: 'copy-path', label: 'Copy folder path' },
        ...(onRemoveProject ? [{ id: 'remove', label: 'Remove project' }] : []),
      ])
      if (action === 'open') onProject(project.id)
      else if (action === 'settings') onOpenProjectSettings?.(project.id)
      else if (action === 'copy-path') void vela.copyMessageCode(project.cwd)
      else if (action === 'remove') setConfirmRemove({ project, trigger })
      return
    }
    const action = await vela.showContextMenu([
      { id: 'open', label: 'Open group' },
      ...(onOpenProjectSettings
        ? [{ id: 'settings', label: 'Project Settings…' }]
        : []),
      { type: 'separator' },
      { id: 'open-lark', label: 'Open in Lark' },
    ])
    if (action === 'open') onProject(project.id)
    else if (action === 'settings') onOpenProjectSettings?.(project.id)
    else if (action === 'open-lark') void vela.openLarkChat(project.id)
  }

  return (
    <aside
      className={styles.sidebar}
      aria-label="Sidebar"
      data-collapsed={sidebarCollapsed ? 'true' : undefined}
      inert={sidebarCollapsed}
    >
      <div className={styles.panel}>
        <div className={styles.windowDrag}>
          {onToggleCollapse ? (
            <button
              type="button"
              className={styles.collapseBtn}
              aria-label="Hide sidebar"
              title={
                sidebarShortcut
                  ? `Hide sidebar (${sidebarShortcut})`
                  : 'Hide sidebar'
              }
              onClick={onToggleCollapse}
            >
              <PanelLeftClose size={15} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <div className={styles.controls}>
          <button
            type="button"
            className={styles.searchTrigger}
            aria-label="Search commands"
            onClick={(event) => {
              event.currentTarget.focus()
              onOpenPalette()
            }}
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
              current={isQuickChatNavCurrent(
                current,
                normalizedActiveWorkspace,
              )}
              onClick={onQuick}
            />
            <Row
              icon={<Clock size={15} />}
              label="Routines"
              current={current === 'routines'}
              onClick={onRoutines}
            />
            <Row
              icon={<Bookmark size={15} />}
              label="Memory"
              current={current === 'memory'}
              onClick={onMemory}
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
                            projectIsUnnamed(project) ? styles.unnamed : '',
                          ]
                            .filter(Boolean)
                            .join(' ')}
                          title={
                            project.channel === 'lark'
                              ? project.id
                              : project.cwd
                          }
                        >
                          {projectName(project)}
                        </span>
                        {/* The icon shows the kind; screen readers hear it with the name. */}
                        <span className={styles.srOnly}>
                          {projectTag(project)}
                        </span>
                        {tone !== 'idle' ? (
                          <span
                            className={[styles.dot, styles[`dot_${tone}`]].join(
                              ' ',
                            )}
                            aria-hidden="true"
                          />
                        ) : null}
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
          <section className={styles.projects} aria-label="Sessions">
            <div className={styles.sectionHead}>
              <h2 className={styles.label}>Sessions</h2>
              <button
                type="button"
                className={styles.add}
                aria-label="Add workspace"
                title="Add workspace"
                onClick={onAddWorkspace}
              >
                <Plus size={14} aria-hidden="true" />
              </button>
            </div>
            {workspaces.length === 0 && quickChats.length === 0 ? (
              <p className={styles.empty}>No workspaces yet.</p>
            ) : (
              <div className={styles.workspaceList}>
                {workspaces.map((ws) => {
                  const wsKey = normalizeWorkspacePath(ws.cwd)
                  const expanded = isExpanded(wsKey)
                  const wsCurrent =
                    current === 'quick' && normalizedActiveWorkspace === wsKey
                  return (
                    <div key={wsKey} className={styles.workspaceGroup}>
                      <div
                        className={styles.workspaceRow}
                        data-current={wsCurrent ? 'true' : undefined}
                      >
                        <button
                          type="button"
                          className={styles.chevronBtn}
                          disabled={ws.sessions.length === 0}
                          aria-label={
                            expanded
                              ? `Collapse ${ws.name}`
                              : `Expand ${ws.name}`
                          }
                          aria-expanded={
                            ws.sessions.length > 0 ? expanded : undefined
                          }
                          onClick={() => toggleGroup(wsKey)}
                        >
                          <ChevronRight
                            size={12}
                            className={styles.chevron}
                            data-open={ws.sessions.length > 0 && expanded}
                            aria-hidden="true"
                          />
                        </button>
                        <button
                          type="button"
                          className={styles.workspaceOpen}
                          title={ws.cwd}
                          onClick={() => onOpenWorkspace(ws.cwd)}
                          onContextMenu={(event) => {
                            event.preventDefault()
                            void handleWorkspaceContextMenu(ws)
                          }}
                        >
                          <Folder
                            size={13}
                            className={styles.workspaceIcon}
                            aria-hidden="true"
                          />
                          <span className={styles.rowLabel}>{ws.name}</span>
                          {ws.sessions.length > 0 ? (
                            <span className={styles.workspaceCount}>
                              {ws.sessions.length}
                            </span>
                          ) : null}
                        </button>
                        <button
                          type="button"
                          className={styles.workspaceAdd}
                          aria-label={`New session in ${ws.name}`}
                          title={`New session in ${ws.name}`}
                          onClick={() => onNewWorkspaceSession(ws.cwd)}
                        >
                          <Plus size={13} aria-hidden="true" />
                        </button>
                      </div>
                      <TreeList open={expanded && ws.sessions.length > 0}>
                        {ws.sessions.map((session) => {
                          const isCurrent =
                            current === 'quick' &&
                            activeSessionId === session.sessionId
                          return (
                            <TreeItem key={session.sessionId}>
                              <button
                                type="button"
                                className={styles.treeRow}
                                title={session.task || 'New session'}
                                aria-current={isCurrent ? 'page' : undefined}
                                onClick={() => onOpenStandaloneSession(session)}
                                onContextMenu={(event) => {
                                  event.preventDefault()
                                  void handleSessionContextMenu(
                                    session,
                                    event.currentTarget,
                                  )
                                }}
                              >
                                <span
                                  className={[
                                    styles.dot,
                                    sessionDotClass(session.state),
                                  ].join(' ')}
                                  aria-hidden="true"
                                />
                                <span className={styles.rowLabel}>
                                  {session.task || 'New session'}
                                </span>
                              </button>
                            </TreeItem>
                          )
                        })}
                      </TreeList>
                    </div>
                  )
                })}
                {quickChats.length > 0 ? (
                  <div className={styles.workspaceGroup}>
                    <div
                      className={styles.workspaceRow}
                      data-current={
                        current === 'quick' && !normalizedActiveWorkspace
                          ? 'true'
                          : undefined
                      }
                    >
                      <button
                        type="button"
                        className={styles.chevronBtn}
                        aria-label={
                          isExpanded('__quick__')
                            ? 'Collapse Quick chats'
                            : 'Expand Quick chats'
                        }
                        aria-expanded={isExpanded('__quick__')}
                        onClick={() => toggleGroup('__quick__')}
                      >
                        <ChevronRight
                          size={12}
                          className={styles.chevron}
                          data-open={isExpanded('__quick__')}
                          aria-hidden="true"
                        />
                      </button>
                      <button
                        type="button"
                        className={styles.workspaceOpen}
                        onClick={onOpenQuickChatsGroup ?? onQuick}
                      >
                        <MessageCircle
                          size={13}
                          className={styles.workspaceIcon}
                          aria-hidden="true"
                        />
                        <span className={styles.rowLabel}>Quick chats</span>
                        <span className={styles.workspaceCount}>
                          {quickChats.length}
                        </span>
                      </button>
                    </div>
                    <TreeList open={isExpanded('__quick__')}>
                      {quickChats.map((session) => {
                        const isCurrent =
                          current === 'quick' &&
                          activeSessionId === session.sessionId
                        return (
                          <TreeItem key={session.sessionId}>
                            <button
                              type="button"
                              className={styles.treeRow}
                              aria-current={isCurrent ? 'page' : undefined}
                              onClick={() => onOpenStandaloneSession(session)}
                              onContextMenu={(event) => {
                                event.preventDefault()
                                void handleSessionContextMenu(
                                  session,
                                  event.currentTarget,
                                )
                              }}
                            >
                              <span
                                className={[
                                  styles.dot,
                                  sessionDotClass(session.state),
                                ].join(' ')}
                                aria-hidden="true"
                              />
                              <span className={styles.rowLabel}>
                                {session.task || 'New session'}
                              </span>
                            </button>
                          </TreeItem>
                        )
                      })}
                    </TreeList>
                  </div>
                ) : null}
              </div>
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
      <RenameSessionDialog
        open={Boolean(renamingSession)}
        session={renamingSession}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setRenamingSession(undefined)
        }}
      />
      {confirmDeleteSession ? (
        <ConfirmDialog
          title="Delete session"
          description={`Delete “${confirmDeleteSession.session.task || 'New session'}”? Its messages will be removed.`}
          trigger={confirmDeleteSession.trigger}
          onCancel={() => setConfirmDeleteSession(undefined)}
          onConfirm={() => {
            const targetId = confirmDeleteSession.session.sessionId
            setConfirmDeleteSession(undefined)
            void deleteSession(targetId).then((deleted) => {
              if (deleted) onSessionDeleted?.(targetId)
            })
          }}
        />
      ) : null}
    </aside>
  )
}
