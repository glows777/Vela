import { Maximize2, Minimize2, X } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type {
  Project,
  Session,
  SessionInspectionSummary,
} from '../../shared/bridge.ts'
import type {
  WorkspaceFileStatusCode,
  WorkspaceGitStatus,
} from '../../shared/workspace-inspector.ts'
import type { SessionDiffOptions } from '../../shared/worktree.ts'
import { appendSessionFileMention } from '../components/composer-drafts.ts'
import { TodoCard } from '../components/todo-card.tsx'
import { extractLatestSessionTodos } from '../components/todo-model.ts'
import { shortHomePath, visibleMessages } from '../format.ts'
import { ChangePanel } from '../inspector/change-panel.tsx'
import { CommitPanel } from '../inspector/commit-panel.tsx'
import { FilesPanel } from '../inspector/files-panel.tsx'
import { compactDesktopSession, inspectDesktopSession } from '../owner-api.ts'
import type { Snapshot } from '../store.ts'
import { errorMessage, shallowEqual, useStoreSelector } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { velaMotion } from '../ui/motion.ts'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs.tsx'
import { vela } from '../vela.ts'
import { BranchTree } from './branch-tree.tsx'
import { ChangesView } from './changes-view.tsx'
import {
  InspectorNavigation,
  type InspectorTab,
} from './inspector-navigation.ts'
import {
  INSPECTOR_MIN_WIDTH,
  INSPECTOR_WIDE_BREAKPOINT,
  loadSavedInspectorWidth,
  maxInspectorWidth,
  RAIL_OVERLAY_BREAKPOINT,
  resolveInspectorWidth,
  saveInspectorWidth,
} from './panel-width.ts'
import { styles } from './session-inspector-styles.ts'
import type { SessionBranches } from './use-session-branches.ts'

function formatTokenShort(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(value)
}

function parseInspectorTab(value: string): InspectorTab {
  switch (value) {
    case 'Changes':
    case 'Commits':
    case 'Files':
      return value
    case 'tree':
    case 'Branch Tree':
      return 'Branch Tree'
    default:
      return 'Overview'
  }
}

function buildGitStatusMap(
  status: WorkspaceGitStatus,
): ReadonlyMap<string, WorkspaceFileStatusCode> {
  const map = new Map<string, WorkspaceFileStatusCode>()
  for (const file of status.files) {
    if (!map.has(file.path) || !file.staged) {
      map.set(file.path, file.status)
    }
  }
  return map
}

/** On-demand session inspector (`⌘I`) displaying real context usage, compaction, todo tasks, and boundary. */
export function SessionInspector({
  snapshot,
  session,
  project,
  branches,
  inFullViewThread = false,
  refreshKey = 0,
  onClose,
  onOpenProjectSettings,
  onBackToMain,
  onMentionFile,
}: {
  snapshot: Snapshot
  session: Session
  project?: Project
  branches?: SessionBranches
  inFullViewThread?: boolean
  refreshKey?: number
  onClose: () => void
  onOpenProjectSettings?: (projectId: string) => void
  onBackToMain?: () => void
  onMentionFile?: (relPath: string) => void
}) {
  const navigation = useContext(InspectorNavigation)
  const [localTab, setLocalTab] = useState<InspectorTab>('Overview')
  const tab = navigation?.tab ?? localTab
  const selectTab = useCallback(
    (next: InspectorTab) => {
      if (navigation) navigation.select(next)
      else setLocalTab(next)
    },
    [navigation],
  )
  const reduced = useReducedMotion() ?? false
  const [info, setInfo] = useState<SessionInspectionSummary | undefined>()
  const [loading, setLoading] = useState(true)
  const [compacting, setCompacting] = useState(false)
  const [compactNote, setCompactNote] = useState('')
  const [error, setError] = useState('')
  const [maximized, setMaximized] = useState(false)
  const [gitStatusMap, setGitStatusMap] = useState<
    ReadonlyMap<string, WorkspaceFileStatusCode>
  >(() => new Map())
  const [selectedChangePath, setSelectedChangePath] = useState<
    string | undefined
  >()
  const [selectedFilePath, setSelectedFilePath] = useState<string | undefined>()
  const [committedSha, setCommittedSha] = useState<string | undefined>()
  const [commitNonce, setCommitNonce] = useState(0)
  const reqSeqRef = useRef(0)
  const activeSessionRef = useRef(session.sessionId)
  const lastResetIdRef = useRef<string | undefined>(undefined)
  activeSessionRef.current = session.sessionId
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  )
  const [initialSaved] = useState(() => loadSavedInspectorWidth())
  const [savedWidth, setSavedWidth] = useState<number | null>(
    initialSaved.width,
  )
  const [storageError, setStorageError] = useState<string | null>(
    initialSaved.error,
  )
  const [dragging, setDragging] = useState(false)
  const dragCleanupRef = useRef<(() => void) | undefined>(undefined)

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      dragCleanupRef.current?.()
    }
  }, [])

  useEffect(() => {
    if (maximized) {
      dragCleanupRef.current?.()
      setDragging(false)
    }
  }, [maximized])

  const isOverlay = viewportWidth <= RAIL_OVERLAY_BREAKPOINT
  const resolvedWidth = resolveInspectorWidth(savedWidth, viewportWidth)
  const upperWidth = maxInspectorWidth(viewportWidth)
  const isWide =
    maximized || (!isOverlay && resolvedWidth >= INSPECTOR_WIDE_BREAKPOINT)

  const beginDrag = (event: ReactPointerEvent<HTMLHRElement>) => {
    if (isOverlay || maximized || event.button !== 0) return
    event.preventDefault()
    dragCleanupRef.current?.()
    const startX = event.clientX
    const startWidth = resolvedWidth
    let latestWidth = startWidth
    setDragging(true)

    const onMove = (moveEvent: PointerEvent) => {
      latestWidth = resolveInspectorWidth(
        startWidth + (startX - moveEvent.clientX),
        window.innerWidth,
      )
      setSavedWidth(latestWidth)
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      dragCleanupRef.current = undefined
    }

    const onUp = () => {
      cleanup()
      setDragging(false)
      setStorageError(saveInspectorWidth(latestWidth))
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    dragCleanupRef.current = cleanup
  }

  const resetWidth = () => {
    setSavedWidth(null)
    setStorageError(saveInspectorWidth(null))
  }

  const handleResizerKeyDown = (event: ReactKeyboardEvent<HTMLHRElement>) => {
    if (isOverlay || maximized) return
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const delta = event.key === 'ArrowLeft' ? 24 : -24
      const next = resolveInspectorWidth(resolvedWidth + delta, viewportWidth)
      setSavedWidth(next)
      setStorageError(saveInspectorWidth(next))
    } else if (event.key === 'Home') {
      event.preventDefault()
      resetWidth()
    }
  }

  const refreshSignal = `${session.sessionId}:${session.updatedAt}:${session.state}:${refreshKey}`

  const refresh = useCallback(async () => {
    const seq = ++reqSeqRef.current
    const targetId = session.sessionId
    setLoading(true)
    setError('')
    try {
      const next = await inspectDesktopSession(targetId)
      if (reqSeqRef.current !== seq || activeSessionRef.current !== targetId) {
        return
      }
      setInfo(next)
    } catch (cause) {
      if (reqSeqRef.current !== seq || activeSessionRef.current !== targetId) {
        return
      }
      setError(errorMessage(cause))
    } finally {
      if (reqSeqRef.current === seq && activeSessionRef.current === targetId) {
        setLoading(false)
      }
    }
  }, [session.sessionId])

  useEffect(() => {
    if (lastResetIdRef.current !== session.sessionId) {
      lastResetIdRef.current = session.sessionId
      setInfo(undefined)
      setCompactNote('')
      setSelectedChangePath(undefined)
      setSelectedFilePath(undefined)
      setCommittedSha(undefined)
      setGitStatusMap(new Map())
    }
    if (refreshSignal && tab === 'Overview' && session.channel === 'local') {
      void refresh()
    }
  }, [refresh, session.sessionId, session.channel, refreshSignal, tab])

  const live = useStoreSelector(
    (state) => ({
      messages: state.messages[session.sessionId],
      hidden: state.hidden,
      tools: state.streams[session.sessionId]?.tools,
    }),
    shallowEqual,
  )
  const { messages: sessionMessages, hidden, tools: liveTools } = live
  const todos = useMemo(
    () =>
      extractLatestSessionTodos(
        sessionMessages
          ? visibleMessages(
              { messages: { [session.sessionId]: sessionMessages }, hidden },
              session.sessionId,
            )
          : [],
        liveTools,
      ),
    [sessionMessages, hidden, session.sessionId, liveTools],
  )

  const handleCompact = async () => {
    if (compacting) return
    if (info && info.usage.tokens === 0) {
      setError('')
      setCompactNote('Nothing to compact')
      return
    }
    const targetId = session.sessionId
    setCompacting(true)
    setCompactNote('')
    setError('')
    try {
      const compacted = await compactDesktopSession(targetId)
      if (activeSessionRef.current !== targetId) return
      setCompactNote(compacted ? '✓ Compacted' : 'Nothing to compact')
      await refresh()
    } catch (cause) {
      if (activeSessionRef.current === targetId) {
        setError(errorMessage(cause))
      }
    } finally {
      setCompacting(false)
    }
  }

  const homeDir = snapshot.settings?.homeDir
  const envName =
    session.location?.environment ??
    (project?.channel === 'local'
      ? project.location?.environment
      : undefined) ??
    'local'
  const envLabel = envName === 'local' ? 'Local' : `Docker · ${envName}`
  const isLocalWorkspace = session.channel === 'local' && envName === 'local'
  const workspaceTarget = useMemo(
    () => ({ kind: 'session' as const, sessionId: session.sessionId }),
    [session.sessionId],
  )
  const commitRevision = `${refreshSignal}:${commitNonce}`

  const loadBranchDiff = useCallback(
    (opts: SessionDiffOptions) => vela.sessionDiff(session.sessionId, opts),
    [session.sessionId],
  )

  const handleStatusChange = useCallback((status: WorkspaceGitStatus) => {
    setGitStatusMap(buildGitStatusMap(status))
  }, [])

  const handleOpenFile = useCallback(
    (relPath: string) => {
      setSelectedFilePath(relPath)
      selectTab('Files')
    },
    [selectTab],
  )

  const handleViewDiff = useCallback(
    (relPath: string) => {
      setSelectedChangePath(relPath)
      selectTab('Changes')
    },
    [selectTab],
  )

  const handleCommitted = useCallback(
    (sha: string) => {
      setCommittedSha(sha)
      setCommitNonce((n) => n + 1)
      selectTab('Commits')
    },
    [selectTab],
  )

  const handleMentionFile = useCallback(
    (relPath: string) => {
      if (onMentionFile) onMentionFile(relPath)
      else appendSessionFileMention(session.sessionId, relPath)
      setMaximized(false)
    },
    [onMentionFile, session.sessionId],
  )

  useEffect(() => {
    void refreshSignal
    if (!isLocalWorkspace || tab !== 'Files') return
    if (!vela?.workspaceInspector?.gitStatus) return
    let active = true
    void vela.workspaceInspector.gitStatus(workspaceTarget).then(
      (status) => {
        if (active) setGitStatusMap(buildGitStatusMap(status))
      },
      () => {
        // FilesPanel surfaces workspace errors via listDir; omit dirty badges if status fails.
      },
    )
    return () => {
      active = false
    }
  }, [isLocalWorkspace, tab, workspaceTarget, refreshSignal])

  const pct = info
    ? Math.min(100, Math.max(0, Math.round(info.usage.percent)))
    : 0

  const treeBranches =
    session.channel === 'local' && !session.archived ? branches : undefined

  return (
    <Tabs
      asChild
      value={tab === 'Branch Tree' ? (treeBranches ? 'tree' : 'Overview') : tab}
      onValueChange={(value) => selectTab(parseInspectorTab(value))}
    >
      <motion.aside
        className={cn(styles.inspector, maximized && styles.inspectorMaximized)}
        style={maximized || isOverlay ? undefined : { width: resolvedWidth }}
        data-inspector-maximized={maximized ? 'true' : undefined}
        aria-label="Inspector"
        initial={reduced ? { opacity: 0 } : { opacity: 0, x: 20 }}
        animate={{ opacity: 1, x: 0, pointerEvents: 'unset' }}
        exit={
          reduced
            ? {
                opacity: 0,
                pointerEvents: 'none',
                transition: velaMotion.instant,
              }
            : {
                opacity: 0,
                x: 14,
                pointerEvents: 'none',
                transition: {
                  duration: velaMotion.duration.exit,
                  ease: [...velaMotion.ease.standard],
                },
              }
        }
        transition={
          reduced
            ? velaMotion.instant
            : {
                opacity: { duration: 0.15, ease: [...velaMotion.ease.calm] },
                x: velaMotion.spring.smooth,
              }
        }
      >
        {!isOverlay && !maximized ? (
          <hr
            tabIndex={0}
            aria-orientation="vertical"
            aria-label="Resize inspector panel"
            aria-valuemin={INSPECTOR_MIN_WIDTH}
            aria-valuemax={upperWidth}
            aria-valuenow={resolvedWidth}
            title="Drag to resize · Double-click to reset"
            className={
              dragging ? `${styles.resizer} ${styles.dragging}` : styles.resizer
            }
            onPointerDown={beginDrag}
            onDoubleClick={resetWidth}
            onKeyDown={handleResizerKeyDown}
          />
        ) : null}

        <header className={styles.head}>
          <h2 className={styles.title}>Inspector</h2>
          <div className={styles.headActions}>
            <button
              type="button"
              className={styles.closeBtn}
              aria-label={maximized ? 'Restore inspector' : 'Expand inspector'}
              aria-pressed={maximized}
              title={maximized ? 'Restore split' : 'Expand'}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setMaximized((prev) => !prev)}
            >
              {maximized ? (
                <Minimize2 size={13.5} aria-hidden="true" />
              ) : (
                <Maximize2 size={13.5} aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              className={styles.closeBtn}
              aria-label="Close inspector"
              title="Close inspector"
              onClick={onClose}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        </header>

        {storageError ? (
          <div role="alert" className={styles.storageError}>
            <span className={styles.storageErrorText}>{storageError}</span>
            <button
              type="button"
              className={styles.storageErrorDismiss}
              aria-label="Dismiss inspector width error"
              onClick={() => setStorageError(null)}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        ) : null}

        <TabsList className={styles.tabs} aria-label="Inspector view">
          <TabsTrigger value="Overview">Overview</TabsTrigger>
          <TabsTrigger value="Changes">Changes</TabsTrigger>
          <TabsTrigger value="Commits">Commits</TabsTrigger>
          <TabsTrigger value="Files">Files</TabsTrigger>
          {treeBranches && <TabsTrigger value="tree">Branch Tree</TabsTrigger>}
        </TabsList>
        <TabsContent value="tree" className={styles.tabContent}>
          {tab === 'Branch Tree' && treeBranches && (
            <BranchTree sessionId={session.sessionId} branches={treeBranches} />
          )}
        </TabsContent>
        <TabsContent value="Changes" className={styles.tabContent}>
          {tab === 'Changes' ? (
            isLocalWorkspace ? (
              <ChangePanel
                key={session.sessionId}
                target={workspaceTarget}
                revision={refreshSignal}
                wide={isWide}
                initialPath={selectedChangePath}
                hasWorktree={Boolean(session.worktreeId)}
                loadBranchDiff={loadBranchDiff}
                onOpenFile={handleOpenFile}
                onStatusChange={handleStatusChange}
                onCommitted={handleCommitted}
              />
            ) : (
              <ChangesView
                key={`${session.sessionId}:${session.worktreeId ?? ''}`}
                session={session}
              />
            )
          ) : null}
        </TabsContent>
        <TabsContent value="Commits" className={styles.tabContent}>
          {tab === 'Commits' ? (
            isLocalWorkspace ? (
              <CommitPanel
                key={session.sessionId}
                target={workspaceTarget}
                revision={commitRevision}
                wide={isWide}
                initialSha={committedSha}
                onOpenFile={handleOpenFile}
              />
            ) : (
              <p className={styles.scroll}>
                Commits are available for local sessions.
              </p>
            )
          ) : null}
        </TabsContent>
        <TabsContent value="Files" className={styles.tabContent}>
          {tab === 'Files' ? (
            isLocalWorkspace ? (
              <FilesPanel
                key={session.sessionId}
                target={workspaceTarget}
                revision={refreshSignal}
                wide={isWide}
                initialPath={selectedFilePath}
                gitStatusMap={gitStatusMap}
                onMentionFile={handleMentionFile}
                onViewDiff={handleViewDiff}
              />
            ) : (
              <p className={styles.scroll}>
                Workspace files are available for local sessions.
              </p>
            )
          ) : null}
        </TabsContent>
        <TabsContent value="Overview" className={styles.tabContent}>
          {session.channel === 'lark' ? (
            <p className={styles.scroll}>
              Session overview is available for local sessions.
            </p>
          ) : (
            <div className={styles.scroll}>
              {error ? (
                <p className={styles.error} role="alert">
                  {error}
                </p>
              ) : null}

              <section className={styles.section} aria-label="Context window">
                <div className={styles.secHead}>
                  <span className={styles.secTitle}>Context Window</span>
                  <span className={styles.secMetric}>
                    {info
                      ? `${formatTokenShort(info.usage.tokens)} / ${formatTokenShort(info.usage.contextWindow)}`
                      : loading
                        ? 'Loading…'
                        : '—'}
                  </span>
                </div>
                <div className={styles.barTrack} aria-hidden="true">
                  <div
                    className={styles.barFill}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <div className={styles.actionRow}>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={compacting || !info}
                    onClick={() => void handleCompact()}
                  >
                    {compacting ? 'Compacting…' : 'Compact now'}
                  </Button>
                  {compactNote ? (
                    <span className={styles.notice}>{compactNote}</span>
                  ) : null}
                </div>
              </section>

              {todos !== null && todos.length > 0 ? (
                <section className={styles.section} aria-label="Session tasks">
                  <TodoCard
                    items={todos}
                    compact
                    active={session.state === 'running'}
                  />
                </section>
              ) : null}

              <section
                className={styles.section}
                aria-label="Session and boundary"
              >
                <span className={styles.secTitle}>Session &amp; Boundary</span>
                <div className={styles.card}>
                  <div className={styles.kvRow}>
                    <span className={styles.k}>Model</span>
                    <span className={`${styles.v} ${styles.mono}`}>
                      {info?.modelLabel ?? 'Default'}
                    </span>
                  </div>
                  <div className={styles.kvRow}>
                    <span className={styles.k}>Thinking</span>
                    <span className={styles.v}>
                      {info?.thinkingLevel ?? '—'}
                    </span>
                  </div>
                  <div className={styles.kvRow}>
                    <span className={styles.k}>Environment</span>
                    <span className={styles.v}>{envLabel}</span>
                  </div>
                  <div className={styles.kvRow}>
                    <span className={styles.k}>Path</span>
                    <span
                      className={`${styles.v} ${styles.mono}`}
                      title={info?.cwd}
                    >
                      {info?.cwd ? shortHomePath(info.cwd, homeDir) : '—'}
                    </span>
                  </div>
                  <div className={styles.kvRow}>
                    <span className={styles.k}>Skills</span>
                    <span className={styles.v}>
                      {info
                        ? info.skills.length > 0
                          ? info.skills.map((s) => s.name).join(', ')
                          : 'none'
                        : '—'}
                    </span>
                  </div>
                  <div className={styles.kvRow}>
                    <span className={styles.k}>Tools</span>
                    <span className={styles.v}>
                      {info ? `${info.activeTools.length} active` : '—'}
                    </span>
                  </div>
                  <div className={styles.kvRow}>
                    <span className={styles.k}>Running jobs</span>
                    <span className={styles.v}>
                      {info ? String(info.runningJobs.length) : '—'}
                    </span>
                  </div>
                  <div className={styles.kvRow}>
                    <span className={styles.k}>Cost</span>
                    <span className={`${styles.v} ${styles.mono}`}>
                      {info ? `$${info.usage.costTotal.toFixed(4)}` : '—'}
                    </span>
                  </div>
                </div>
              </section>

              {(project && onOpenProjectSettings) ||
              (inFullViewThread && onBackToMain) ? (
                <section className={styles.section} aria-label="Quick actions">
                  <span className={styles.secTitle}>Actions</span>
                  <div className={styles.actionList}>
                    {inFullViewThread && onBackToMain ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={onBackToMain}
                      >
                        Back to Main session
                      </Button>
                    ) : null}
                    {project && onOpenProjectSettings ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => onOpenProjectSettings(project.id)}
                      >
                        Project Settings…
                      </Button>
                    ) : null}
                  </div>
                </section>
              ) : null}
            </div>
          )}
        </TabsContent>
      </motion.aside>
    </Tabs>
  )
}
