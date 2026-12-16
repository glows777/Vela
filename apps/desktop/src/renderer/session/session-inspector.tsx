import { X } from 'lucide-react'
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
import { TodoCard } from '../components/todo-card.tsx'
import { extractLatestSessionTodos } from '../components/todo-model.ts'
import { shortHomePath, visibleMessages } from '../format.ts'
import { compactDesktopSession, inspectDesktopSession } from '../owner-api.ts'
import type { Snapshot } from '../store.ts'
import { errorMessage, shallowEqual, useStoreSelector } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { velaMotion } from '../ui/motion.ts'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs.tsx'
import { BranchTree } from './branch-tree.tsx'
import { ChangesView } from './changes-view.tsx'
import { styles as changesStyles } from './changes-view-styles.ts'
import { InspectorNavigation } from './inspector-navigation.ts'
import {
  INSPECTOR_MIN_WIDTH,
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

/** On-demand session inspector (`⌘I`) displaying real context usage, compaction, todo tasks, and boundary. */
export function SessionInspector({
  snapshot,
  session,
  project,
  branches,
  workspaceCwd,
  inFullViewThread = false,
  refreshKey = 0,
  onClose,
  onOpenWorkspaceSettings,
  onOpenProjectSettings,
  onBackToMain,
}: {
  snapshot: Snapshot
  session: Session
  project?: Project
  branches?: SessionBranches
  workspaceCwd?: string
  inFullViewThread?: boolean
  refreshKey?: number
  onClose: () => void
  onOpenWorkspaceSettings?: (cwd: string) => void
  onOpenProjectSettings?: (projectId: string) => void
  onBackToMain?: () => void
}) {
  const navigation = useContext(InspectorNavigation)
  const tab = navigation?.tab ?? 'Overview'
  const reduced = useReducedMotion() ?? false
  const [info, setInfo] = useState<SessionInspectionSummary | undefined>()
  const [loading, setLoading] = useState(true)
  const [compacting, setCompacting] = useState(false)
  const [compactNote, setCompactNote] = useState('')
  const [error, setError] = useState('')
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

  const isOverlay = viewportWidth <= RAIL_OVERLAY_BREAKPOINT
  const resolvedWidth = resolveInspectorWidth(savedWidth, viewportWidth)
  const upperWidth = maxInspectorWidth(viewportWidth)

  const beginDrag = (event: ReactPointerEvent<HTMLHRElement>) => {
    if (isOverlay || event.button !== 0) return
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
    if (isOverlay) return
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
  const pct = info
    ? Math.min(100, Math.max(0, Math.round(info.usage.percent)))
    : 0

  const treeBranches =
    session.channel === 'local' && !session.archived ? branches : undefined

  return (
    <Tabs
      asChild
      value={tab === 'Branch Tree' ? (treeBranches ? 'tree' : 'Overview') : tab}
      onValueChange={(value) =>
        navigation?.select(
          value === 'tree'
            ? 'Branch Tree'
            : value === 'Changes'
              ? 'Changes'
              : 'Overview',
        )
      }
    >
      <motion.aside
        className={styles.inspector}
        style={isOverlay ? undefined : { width: resolvedWidth }}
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
        {!isOverlay ? (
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
          <button
            type="button"
            className={styles.closeBtn}
            aria-label="Close inspector"
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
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

        <TabsList className={changesStyles.tabs} aria-label="Inspector view">
          <TabsTrigger value="Overview">Overview</TabsTrigger>
          <TabsTrigger value="Changes">Changes</TabsTrigger>
          {treeBranches && <TabsTrigger value="tree">Branch Tree</TabsTrigger>}
        </TabsList>
        <TabsContent value="tree" className={changesStyles.content}>
          {tab === 'Branch Tree' && treeBranches && (
            <BranchTree sessionId={session.sessionId} branches={treeBranches} />
          )}
        </TabsContent>
        <TabsContent value="Changes" className={changesStyles.content}>
          <ChangesView
            key={`${session.sessionId}:${session.worktreeId ?? ''}`}
            session={session}
          />
        </TabsContent>
        <TabsContent value="Overview" className={changesStyles.content}>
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

              {(workspaceCwd && onOpenWorkspaceSettings) ||
              (project && onOpenProjectSettings) ||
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
                    {workspaceCwd && onOpenWorkspaceSettings ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => onOpenWorkspaceSettings(workspaceCwd)}
                      >
                        Workspace Settings…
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
