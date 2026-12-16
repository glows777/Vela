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
} from 'lucide-react'
import { LayoutGroup, motion } from 'motion/react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import velaFaceUrl from '../../assets/vela-icon-180.png'
import type {
  Connection,
  LocalProject,
  Project,
  Session,
} from '../../shared/bridge.ts'
import {
  projectIsUnnamed,
  projectName,
  projectTag,
  sessionProjectId,
} from '../format.ts'
import { UpdateNotice } from '../settings/updates.tsx'
import { cn } from '../ui/cn.ts'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { NavPill } from '../ui/nav-pill.tsx'
import { vela } from '../vela.ts'
import { RenameSessionDialog } from './rename-session-dialog.tsx'
import { SessionTree } from './session-tree.tsx'
import { styles } from './sidebar-styles.ts'
import { loadCollapsedGroups, saveCollapsedGroups } from './ui-persistence.ts'
import { Wordmark } from './wordmark.tsx'
import {
  canArchiveStandaloneSession,
  isQuickChatNavCurrent,
  normalizeWorkspacePath,
  QUICK_CHATS_HISTORY_KEY,
  type WorkspaceGroup,
} from './workspace-groups.ts'

const SIDEBAR_PILL_ID = 'sidebar-nav-pill'

function Row({
  icon,
  label,
  current = false,
  pill = false,
  pillDependency,
  disabled = false,
  badge,
  hint,
  onClick,
}: {
  icon: ReactNode
  label: string
  current?: boolean
  pill?: boolean
  pillDependency?: string
  disabled?: boolean
  badge?: number
  hint?: string
  onClick?: () => void
}) {
  return (
    <button
      type="button"
      className={cn(styles.row, pill && styles.rowPill)}
      aria-current={current ? 'page' : undefined}
      disabled={disabled}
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

/** v10 left sidebar: 48px traffic-light header, Search ⌘K + quick-new, nav, projects, workspace-grouped sessions, and compact footer. */
export function Sidebar({
  projects,
  sessions,
  connections,
  workspaces,
  quickChats,
  onHistory,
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
  onNewQuickChat,
  onOpenQuickChatsGroup,
  onOpenStandaloneSession,
  onArchiveSession,
  onDeleteSession,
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
  workspaces: WorkspaceGroup[]
  quickChats: Session[]
  onHistory: (cwd: string) => void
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
  onNewQuickChat?: () => void
  onOpenQuickChatsGroup?: () => void
  onOpenStandaloneSession: (session: Session) => void
  onArchiveSession?: (session: Session) => void
  onDeleteSession: (session: Session, trigger: HTMLButtonElement) => void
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
  const [collapsed, setCollapsed] =
    useState<Record<string, boolean>>(loadCollapsedGroups)
  const mountedRef = useRef(false)
  const [confirmRemove, setConfirmRemove] = useState<{
    project: LocalProject
    trigger: HTMLButtonElement
  }>()
  const [renamingSession, setRenamingSession] = useState<Session | undefined>()

  const normalizedActiveWorkspace = activeWorkspaceCwd
    ? normalizeWorkspacePath(activeWorkspaceCwd)
    : undefined
  const navDependency = [
    current,
    normalizedActiveWorkspace ?? '',
    activeSessionId ?? '',
  ].join('|')

  useEffect(() => {
    if (!activeSessionId) return
    const key =
      normalizedActiveWorkspace ??
      (current === 'quick' ? QUICK_CHATS_HISTORY_KEY : undefined)
    if (!key) return
    setCollapsed((previous) =>
      previous[key] ? { ...previous, [key]: false } : previous,
    )
  }, [activeSessionId, current, normalizedActiveWorkspace])

  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true
      return
    }
    saveCollapsedGroups(collapsed)
  }, [collapsed])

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
      ...(onArchiveSession && canArchiveStandaloneSession(session)
        ? [{ id: 'archive', label: 'Archive session' }]
        : []),
      { type: 'separator' },
      { id: 'delete', label: 'Delete session' },
    ])
    if (action === 'open') onOpenStandaloneSession(session)
    else if (action === 'rename') setRenamingSession(session)
    else if (action === 'copy-title') void vela.copyMessageCode(title)
    else if (action === 'archive') onArchiveSession?.(session)
    else if (action === 'delete') onDeleteSession(session, trigger)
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
        <div className={styles.brand}>
          <img className={styles.brandFace} src={velaFaceUrl} alt="" />
          <Wordmark />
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
        <LayoutGroup id="sidebar-nav">
          <motion.div layoutScroll className={styles.inner}>
            <nav className={styles.nav} aria-label="Pages">
              <Row
                icon={<House size={15} />}
                label="Home"
                current={current === 'home'}
                pill
                pillDependency={navDependency}
                badge={needsCount}
                onClick={onHome}
              />
              <Row
                icon={<MessageCircle size={15} />}
                label="Quick chat"
                current={isQuickChatNavCurrent(
                  current,
                  normalizedActiveWorkspace,
                  activeSessionId,
                )}
                pill
                pillDependency={navDependency}
                onClick={onQuick}
              />
              <Row
                icon={<Clock size={15} />}
                label="Routines"
                current={current === 'routines'}
                pill
                pillDependency={navDependency}
                onClick={onRoutines}
              />
              <Row
                icon={<Bookmark size={15} />}
                label="Memory"
                current={current === 'memory'}
                pill
                pillDependency={navDependency}
                onClick={onMemory}
              />
            </nav>
            <section className={styles.projects} aria-label="Projects">
              <div
                className={styles.sectionHead}
                data-empty={projects.length === 0 ? 'true' : undefined}
              >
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
                    return (
                      <li key={project.id}>
                        <button
                          type="button"
                          className={cn(styles.row, styles.rowPill)}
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
                              dependency={navDependency}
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
            <section className={styles.projects} aria-label="Sessions">
              <div
                className={styles.sectionHead}
                data-empty={
                  workspaces.length === 0 && quickChats.length === 0
                    ? 'true'
                    : undefined
                }
              >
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
                          </button>
                          {ws.sessions.length > 0 && (
                            <button
                              type="button"
                              className={styles.workspaceCount}
                              title={`View all sessions in ${ws.name}`}
                              aria-label={`View all ${ws.sessions.length} ${ws.sessions.length === 1 ? 'session' : 'sessions'} in ${ws.name}`}
                              onClick={() => onHistory(ws.cwd)}
                            >
                              {ws.sessions.length}
                            </button>
                          )}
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
                        <SessionTree
                          expanded={expanded}
                          sessions={ws.sessions}
                          activeId={wsCurrent ? activeSessionId : undefined}
                          pillDependency={navDependency}
                          onHistory={() => onHistory(ws.cwd)}
                          onOpen={onOpenStandaloneSession}
                          onContext={handleSessionContextMenu}
                        />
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
                            isExpanded(QUICK_CHATS_HISTORY_KEY)
                              ? 'Collapse Quick chats'
                              : 'Expand Quick chats'
                          }
                          aria-expanded={isExpanded(QUICK_CHATS_HISTORY_KEY)}
                          onClick={() => toggleGroup(QUICK_CHATS_HISTORY_KEY)}
                        >
                          <ChevronRight
                            size={12}
                            className={styles.chevron}
                            data-open={isExpanded(QUICK_CHATS_HISTORY_KEY)}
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
                        </button>
                        <button
                          type="button"
                          className={styles.workspaceCount}
                          title="View all quick chats"
                          aria-label={`View all ${quickChats.length} quick ${quickChats.length === 1 ? 'chat' : 'chats'}`}
                          onClick={() => onHistory(QUICK_CHATS_HISTORY_KEY)}
                        >
                          {quickChats.length}
                        </button>
                        <button
                          type="button"
                          className={styles.workspaceAdd}
                          aria-label="New quick chat"
                          title="New quick chat"
                          onClick={onNewQuickChat ?? onQuick}
                        >
                          <Plus size={13} aria-hidden="true" />
                        </button>
                      </div>
                      <SessionTree
                        expanded={isExpanded(QUICK_CHATS_HISTORY_KEY)}
                        sessions={quickChats}
                        activeId={
                          current === 'quick' && !normalizedActiveWorkspace
                            ? activeSessionId
                            : undefined
                        }
                        pillDependency={navDependency}
                        onHistory={() => onHistory(QUICK_CHATS_HISTORY_KEY)}
                        onOpen={onOpenStandaloneSession}
                        onContext={handleSessionContextMenu}
                      />
                    </div>
                  ) : null}
                </div>
              )}
            </section>
          </motion.div>
        </LayoutGroup>
        <div className={styles.footer}>
          <UpdateNotice className={styles.larkRow} />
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
    </aside>
  )
}
