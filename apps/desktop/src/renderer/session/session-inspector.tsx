import { Maximize2, Minimize2, X } from 'lucide-react'
import {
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
import { formatVelaOpenArtifactsSession } from '../../shared/open-artifacts.ts'
import type {
  WorkspaceFileStatusCode,
  WorkspaceGitStatus,
} from '../../shared/workspace-inspector.ts'
import type { SessionDiffOptions } from '../../shared/worktree.ts'
import { ArtifactsPanel } from '../artifacts/artifacts-panel.tsx'
import {
  sendSessionArtifactFeedback,
  useSessionArtifacts,
} from '../artifacts/use-session-artifacts.ts'
import { appendSessionFileMention } from '../components/composer-drafts.ts'
import {
  ResizableRightDrawer,
  useResizableRightDrawer,
} from '../components/resizable-right-drawer.tsx'
import { levelName } from '../components/thinking-slider.tsx'
import { TodoCard } from '../components/todo-card.tsx'
import { extractLatestSessionTodos } from '../components/todo-model.ts'
import { shortHomePath, visibleMessages } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { ChangePanel } from '../inspector/change-panel.tsx'
import { CommitPanel } from '../inspector/commit-panel.tsx'
import { FilesPanel } from '../inspector/files-panel.tsx'
import {
  getProjectInspectorMaximized,
  setProjectInspectorMaximized,
} from '../inspector/inspector-state-store.ts'
import { compactDesktopSession, inspectDesktopSession } from '../owner-api.ts'
import type { Snapshot } from '../store.ts'
import { errorMessage, shallowEqual, useStoreSelector } from '../store.ts'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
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
    case 'Artifacts':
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
  sidebarCollapsed = false,
  isMac = false,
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
  sidebarCollapsed?: boolean
  isMac?: boolean
  refreshKey?: number
  onClose: () => void
  onOpenProjectSettings?: (projectId: string) => void
  onBackToMain?: () => void
  onMentionFile?: (relPath: string) => void
}) {
  const { locale, t } = useI18n()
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
  const [info, setInfo] = useState<SessionInspectionSummary | undefined>()
  const [loading, setLoading] = useState(true)
  const [compacting, setCompacting] = useState(false)
  const [compactNote, setCompactNote] = useState('')
  const [error, setError] = useState('')
  const [maximizedState, setMaximizedState] = useState(() =>
    getProjectInspectorMaximized(session.sessionId),
  )
  const [trackedMaxSessionId, setTrackedMaxSessionId] = useState(
    session.sessionId,
  )
  const maximized =
    trackedMaxSessionId !== session.sessionId
      ? getProjectInspectorMaximized(session.sessionId)
      : maximizedState
  if (trackedMaxSessionId !== session.sessionId) {
    setTrackedMaxSessionId(session.sessionId)
    setMaximizedState(maximized)
  }
  const updateMaximized = useCallback(
    (next: boolean) => {
      setMaximizedState(next)
      setProjectInspectorMaximized(session.sessionId, next)
    },
    [session.sessionId],
  )
  const handleClose = useCallback(() => {
    updateMaximized(false)
    onClose()
  }, [updateMaximized, onClose])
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
  const drawer = useResizableRightDrawer({
    overlayBreakpoint: RAIL_OVERLAY_BREAKPOINT,
    maximized,
    wideBreakpoint: INSPECTOR_WIDE_BREAKPOINT,
    keyStep: 24,
    loadWidth: loadSavedInspectorWidth,
    saveWidth: saveInspectorWidth,
    resolveWidth: (saved, vw) => resolveInspectorWidth(saved, vw ?? 1280),
    maxWidth: (vw) => maxInspectorWidth(vw ?? 1280),
    minWidth: INSPECTOR_MIN_WIDTH,
  })
  const { isOverlay, isWide } = drawer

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
  const visibleSessionMessages = useMemo(
    () =>
      sessionMessages
        ? visibleMessages(
            { messages: { [session.sessionId]: sessionMessages }, hidden },
            session.sessionId,
          )
        : [],
    [sessionMessages, hidden, session.sessionId],
  )
  const todos = useMemo(
    () => extractLatestSessionTodos(visibleSessionMessages, liveTools),
    [visibleSessionMessages, liveTools],
  )

  const handleCompact = async () => {
    if (compacting) return
    if (info && info.usage.tokens === 0) {
      setError('')
      setCompactNote(t('chat.inspector.nothingToCompact'))
      return
    }
    const targetId = session.sessionId
    setCompacting(true)
    setCompactNote('')
    setError('')
    try {
      const compacted = await compactDesktopSession(targetId)
      if (activeSessionRef.current !== targetId) return
      setCompactNote(
        compacted
          ? t('chat.inspector.compacted')
          : t('chat.inspector.nothingToCompact'),
      )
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
  const envLabel =
    envName === 'local' ? t('common.channel.local') : `Docker · ${envName}`
  const isLocalWorkspace = session.channel === 'local' && envName === 'local'
  const workspaceTarget = useMemo(
    () => ({ kind: 'session' as const, sessionId: session.sessionId }),
    [session.sessionId],
  )
  const workspaceCwd =
    session.workspaceCwd ??
    session.location?.cwd ??
    (project?.channel === 'local' ? project.cwd : undefined)
  const openArtifactsTab = useCallback(
    () => selectTab('Artifacts'),
    [selectTab],
  )
  const sendArtifactFeedback = useCallback(
    (text: string, mode: 'send' | 'draft' = 'send') =>
      sendSessionArtifactFeedback({
        project,
        session,
        text,
        mode,
        onError: setError,
      }),
    [project, session],
  )
  const sessionArtifacts = useSessionArtifacts({
    scope: `session:${session.sessionId}`,
    messages: visibleSessionMessages,
    workspaceTarget: isLocalWorkspace ? workspaceTarget : undefined,
    workspaceCwd,
    sessionId: session.sessionId,
    openArtifactsSessionKey: formatVelaOpenArtifactsSession(session.sessionId),
    panelOpen: tab === 'Artifacts',
    onOpenPanel: openArtifactsTab,
    onClosePanel: onClose,
    onSendFeedback: sendArtifactFeedback,
    ownsScopeLifecycle: false,
  })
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
      updateMaximized(false)
    },
    [onMentionFile, session.sessionId, updateMaximized],
  )

  useEffect(() => {
    if (tab !== 'Files') setSelectedFilePath(undefined)
    if (tab !== 'Changes') setSelectedChangePath(undefined)
    if (tab !== 'Commits') setCommittedSha(undefined)
  }, [tab])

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
      <ResizableRightDrawer
        animated
        className={cn(styles.inspector, maximized && styles.inspectorMaximized)}
        width={maximized || isOverlay ? undefined : drawer.width}
        data-inspector-maximized={maximized ? 'true' : undefined}
        aria-label={t('chat.inspector.aria')}
        resizerHidden={drawer.resizerHidden}
        resizerLabel={t('chat.inspector.resizeAria')}
        resizerClassName={styles.resizer}
        resizerDraggingClassName={styles.dragging}
        dragging={drawer.dragging}
        resizerProps={drawer.resizerProps}
      >
        <header
          className={styles.head}
          data-maximized={maximized ? 'true' : undefined}
          data-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
          data-mac={isMac ? 'true' : undefined}
        >
          <h2 className={styles.title}>{t('chat.inspector.title')}</h2>
          <div className={styles.headActions}>
            <button
              type="button"
              className={styles.closeBtn}
              aria-label={
                maximized
                  ? t('chat.inspector.restoreAria')
                  : t('chat.inspector.expandAria')
              }
              aria-pressed={maximized}
              title={
                maximized
                  ? t('chat.inspector.restoreTitle')
                  : t('common.action.expand')
              }
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => updateMaximized(!maximized)}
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
              aria-label={t('chat.inspector.close')}
              title={t('chat.inspector.close')}
              onClick={handleClose}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        </header>

        {drawer.storageError ? (
          <div role="alert" className={styles.storageError}>
            <span className={styles.storageErrorText}>
              {drawer.storageError}
            </span>
            <button
              type="button"
              className={styles.storageErrorDismiss}
              aria-label={t('chat.inspector.dismissWidthError')}
              onClick={drawer.dismissStorageError}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        ) : null}

        <TabsList
          className={styles.tabs}
          aria-label={t('chat.inspector.tabsAria')}
        >
          <TabsTrigger value="Overview">
            {t('chat.inspector.tabOverview')}
          </TabsTrigger>
          <TabsTrigger value="Artifacts">
            {t('chat.inspector.tabArtifacts')}
            {sessionArtifacts.count > 0 ? (
              <span className="ml-1 font-mono text-[10px] tabular-nums opacity-75">
                {sessionArtifacts.count}
              </span>
            ) : null}
          </TabsTrigger>
          <TabsTrigger value="Changes">
            {t('chat.inspector.tabChanges')}
          </TabsTrigger>
          <TabsTrigger value="Commits">
            {t('chat.inspector.tabCommits')}
          </TabsTrigger>
          <TabsTrigger value="Files">
            {t('chat.inspector.tabFiles')}
          </TabsTrigger>
          {treeBranches && (
            <TabsTrigger value="tree">
              {t('chat.inspector.tabBranchTree')}
            </TabsTrigger>
          )}
        </TabsList>
        <TabsContent value="Artifacts" className={styles.tabContent}>
          {tab === 'Artifacts' ? (
            <ArtifactsPanel
              key={session.sessionId}
              scope={`session:${session.sessionId}`}
              artifacts={sessionArtifacts.artifacts}
              activeArtifactId={sessionArtifacts.activeArtifactId}
              onSelectArtifact={sessionArtifacts.selectArtifact}
              onSendFeedback={sendArtifactFeedback}
            />
          ) : null}
        </TabsContent>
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
                {t('chat.inspector.commitsLocalOnly')}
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
                {t('chat.inspector.filesLocalOnly')}
              </p>
            )
          ) : null}
        </TabsContent>
        <TabsContent value="Overview" className={styles.tabContent}>
          {session.channel === 'lark' ? (
            <p className={styles.scroll}>
              {t('chat.inspector.overviewLocalOnly')}
            </p>
          ) : (
            <div className={styles.scroll}>
              {error ? (
                <p className={styles.error} role="alert">
                  {error}
                </p>
              ) : null}

              <section
                className={styles.section}
                aria-label={t('chat.inspector.contextWindowAria')}
              >
                <div className={styles.secHead}>
                  <span className={styles.secTitle}>
                    {t('chat.inspector.contextWindow')}
                  </span>
                  <span className={styles.secMetric}>
                    {info
                      ? `${formatTokenShort(info.usage.tokens)} / ${formatTokenShort(info.usage.contextWindow)}`
                      : loading
                        ? t('common.status.loading')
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
                    {compacting
                      ? t('chat.inspector.compacting')
                      : t('chat.inspector.compactNow')}
                  </Button>
                  {compactNote ? (
                    <span className={styles.notice}>{compactNote}</span>
                  ) : null}
                </div>
              </section>

              {todos !== null && todos.length > 0 ? (
                <section
                  className={styles.section}
                  aria-label={t('chat.inspector.sessionTasksAria')}
                >
                  <TodoCard
                    items={todos}
                    compact
                    active={session.state === 'running'}
                  />
                </section>
              ) : null}

              <section
                className={styles.section}
                aria-label={t('chat.inspector.boundaryAria')}
              >
                <span className={styles.secTitle}>
                  {t('chat.inspector.boundaryHeading')}
                </span>
                <div className={styles.card}>
                  <div className={styles.kvRow}>
                    <span className={styles.k}>
                      {t('chat.inspector.model')}
                    </span>
                    <span className={`${styles.v} ${styles.mono}`}>
                      {info?.modelLabel ?? t('common.status.default')}
                    </span>
                  </div>
                  <div className={styles.kvRow}>
                    <span className={styles.k}>
                      {t('chat.inspector.thinking')}
                    </span>
                    <span className={styles.v}>
                      {info?.thinkingLevel
                        ? levelName(info.thinkingLevel, locale)
                        : '—'}
                    </span>
                  </div>
                  <div className={styles.kvRow}>
                    <span className={styles.k}>
                      {t('chat.inspector.environment')}
                    </span>
                    <span className={styles.v}>{envLabel}</span>
                  </div>
                  <div className={styles.kvRow}>
                    <span className={styles.k}>{t('chat.inspector.path')}</span>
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
                          : t('common.status.none')
                        : '—'}
                    </span>
                  </div>
                  <div className={styles.kvRow}>
                    <span className={styles.k}>
                      {t('chat.inspector.tools')}
                    </span>
                    <span className={styles.v}>
                      {info
                        ? t('chat.inspector.toolsActive', {
                            count: info.activeTools.length,
                          })
                        : '—'}
                    </span>
                  </div>
                  <div className={styles.kvRow}>
                    <span className={styles.k}>
                      {t('chat.inspector.runningJobs')}
                    </span>
                    <span className={styles.v}>
                      {info ? String(info.runningJobs.length) : '—'}
                    </span>
                  </div>
                  <div className={styles.kvRow}>
                    <span className={styles.k}>{t('chat.inspector.cost')}</span>
                    <span className={`${styles.v} ${styles.mono}`}>
                      {info ? `$${info.usage.costTotal.toFixed(4)}` : '—'}
                    </span>
                  </div>
                </div>
              </section>

              {(project && onOpenProjectSettings) ||
              (inFullViewThread && onBackToMain) ? (
                <section
                  className={styles.section}
                  aria-label={t('chat.inspector.quickActionsAria')}
                >
                  <span className={styles.secTitle}>
                    {t('chat.inspector.actions')}
                  </span>
                  <div className={styles.actionList}>
                    {inFullViewThread && onBackToMain ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={onBackToMain}
                      >
                        {t('chat.inspector.backToMain')}
                      </Button>
                    ) : null}
                    {project && onOpenProjectSettings ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => onOpenProjectSettings(project.id)}
                      >
                        {t('chat.inspector.projectSettings')}
                      </Button>
                    ) : null}
                  </div>
                </section>
              ) : null}
            </div>
          )}
        </TabsContent>
      </ResizableRightDrawer>
    </Tabs>
  )
}
