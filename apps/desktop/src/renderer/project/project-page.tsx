import { AnimatePresence } from 'motion/react'
import {
  type FocusEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { Project } from '../../shared/bridge.ts'
import { workerChoice } from '../../shared/engine.ts'
import { ApprovalCard } from '../components/approval-card.tsx'
import { Composer } from '../components/composer.tsx'
import { ComposerControls } from '../components/composer-controls.tsx'
import { Conversation } from '../components/conversation.tsx'
import {
  hasLiveTurnIndicator,
  LiveStreamTurn,
} from '../components/live-turn.tsx'
import { MessageView, messageRenderKey } from '../components/message.tsx'
import { PageError } from '../components/page-error.tsx'
import { buildDesktopSlashCommands } from '../components/slash-commands.ts'
import { latestActiveTodoToolId } from '../components/todo-model.ts'
import { useEngineDraft } from '../components/use-engine-draft.ts'
import { executeDesktopSlashCommand } from '../components/use-slash-executor.ts'
import {
  isSessionRunning,
  larkGroupComposer,
  projectSessions,
  projectTimeline,
  shortHomePath,
  stoppableRunId,
} from '../format.ts'
import { resolveDesktopApproval } from '../owner-api.ts'
import type { Panel } from '../panel.ts'
import { RAIL_OVERLAY_BREAKPOINT } from '../session/panel-width.ts'
import { SessionInspector } from '../session/session-inspector.tsx'
import { SessionView } from '../session/session-view.tsx'
import { visibleStream } from '../session/stream-state.ts'
import { ThreadsDrawer } from '../session/threads-drawer.tsx'
import { useSessionBranches } from '../session/use-session-branches.ts'
import type { Snapshot } from '../store.ts'
import {
  applyEngine,
  createSession,
  loadEarlierLark,
  reportPageError,
  sendInNewLocalSession,
  sendInProject,
  setSessionArchived,
  shallowEqual,
  stop,
  useStoreSelector,
  watchLarkProject,
} from '../store.ts'
import { Button } from '../ui/button.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { StatusShimmer } from '../ui/status-shimmer.tsx'
import { LarkOff } from './lark-off.tsx'
import * as mainHistory from './previous-main-history.tsx'
import { styles } from './project-page-styles.ts'
import { ProjectThreadFocus } from './project-thread-focus.tsx'
import { SessionCard } from './session-card.tsx'
import type { MainSessionController } from './use-main-session.ts'

/**
 * Local and Lark projects both keep the Main session / group timeline in the center
 * and open Threads / Topics inside the right Threads drawer (with optional Full view).
 */
export function ProjectPage({
  snapshot,
  project,
  panel,
  fullViewSessionId: controlledFullViewId,
  inspectorOpen = false,
  sidebarCollapsed = false,
  isMac = false,
  header,
  mainSession,
  onFullViewSessionChange,
  onCloseInspector,
  onOpenInspector,
  onOpenProjectSettings,
  onPanel,
  onUpdateKey,
  onNewSession,
  onOpenPalette,
  onOpenModelsSettings,
  onOpenLarkSettings,
}: {
  snapshot: Snapshot
  project: Project
  panel: Panel
  fullViewSessionId?: string
  inspectorOpen?: boolean
  sidebarCollapsed?: boolean
  isMac?: boolean
  header?: ReactNode
  mainSession?: MainSessionController
  onFullViewSessionChange?: (sessionId?: string) => void
  onCloseInspector?: () => void
  onOpenInspector?: () => void
  onOpenProjectSettings?: (projectId: string) => void
  onPanel: (panel: Panel) => void
  onUpdateKey?: () => void
  onNewSession?: () => void
  onOpenPalette?: () => void
  onOpenModelsSettings?: () => void
  onOpenLarkSettings?: () => void
}) {
  useEffect(() => watchLarkProject(project), [project])

  const larkSessionId =
    project.channel === 'lark' ? project.sessionId : undefined
  const groupLive = useStoreSelector(
    (state) =>
      larkSessionId
        ? {
            messages: state.messages[larkSessionId],
            earlier: state.earlier[larkSessionId] === true,
            stream: state.streams[larkSessionId],
            hidden: state.hidden,
          }
        : undefined,
    shallowEqual,
  )

  const [inspectorRefreshKey, setInspectorRefreshKey] = useState(0)
  const transcript = useRef<Conversation>(null)
  const creatingThreadRef = useRef(false)
  const draft = useEngineDraft(
    project.id,
    project.channel === 'local' ? workerChoice(project) : {},
  )
  const modelTriggerRef = useRef<HTMLButtonElement>(null)
  const thinkingTriggerRef = useRef<HTMLButtonElement>(null)
  const slashCommands = useMemo(
    () =>
      buildDesktopSlashCommands(undefined, {
        hasSession: false,
        isLark: project.channel === 'lark',
      }),
    [project.channel],
  )
  const [uncontrolledFullViewState, setUncontrolledFullViewState] = useState<{
    projectId: string
    sessionId: string
  }>()
  const fullViewSessionId =
    onFullViewSessionChange !== undefined
      ? controlledFullViewId
      : uncontrolledFullViewState?.projectId === project.id
        ? uncontrolledFullViewState.sessionId
        : undefined
  const setFullViewSessionId = (resolved: string | undefined) => {
    if (onFullViewSessionChange) {
      onFullViewSessionChange(resolved)
      return
    }
    setUncontrolledFullViewState(
      resolved ? { projectId: project.id, sessionId: resolved } : undefined,
    )
  }

  // The drawer's expand button lifts one Thread into a large sheet over this project.
  const [focusState, setFocusState] = useState<{
    projectId: string
    sessionId: string
  }>()
  const focusSessionId =
    focusState?.projectId === project.id && !fullViewSessionId
      ? focusState.sessionId
      : undefined
  const openFocus = (sessionId: string) => {
    setFullViewSessionId(undefined)
    onPanel({ open: true, sessionId })
    setFocusState({ projectId: project.id, sessionId })
  }
  const closeFocus = () => setFocusState(undefined)
  const closeOverlayOnComposerFocus = (event: FocusEvent<HTMLDivElement>) => {
    if (
      panel.open &&
      !fullViewSessionId &&
      window.innerWidth <= RAIL_OVERLAY_BREAKPOINT &&
      event.target instanceof HTMLTextAreaElement
    ) {
      onPanel({ ...panel, open: false })
    }
  }
  useEffect(() => {
    if (fullViewSessionId) setFocusState(undefined)
  }, [fullViewSessionId])

  const localSessions =
    project.channel === 'local' ? projectSessions(snapshot, project) : []
  const hubSession =
    project.channel === 'local'
      ? (localSessions.find((s) => s.sessionId === project.hubSessionId) ??
        localSessions.find((s) => s.isHub))
      : undefined
  const threads = localSessions.filter(
    (s) => s.sessionId !== hubSession?.sessionId && !s.isHub,
  )
  const activeThreads = threads.filter((s) => !s.archived)
  const selectedThread = threads.find((s) => s.sessionId === panel.sessionId)
  const fullViewThread =
    panel.sessionId === fullViewSessionId ? selectedThread : undefined
  const drawerThread =
    panel.open && !fullViewThread ? selectedThread : undefined
  const connected = snapshot.connections.local?.connected !== false
  const mainBranches = useSessionBranches(
    fullViewThread ?? hubSession,
    connected,
  )
  const drawerBranches = useSessionBranches(drawerThread, connected)
  const inspectedSession = drawerThread ?? fullViewThread ?? hubSession

  if (project.channel === 'local') {
    const projectLoc = project.location ?? {
      environment: 'local',
      cwd: project.cwd,
    }
    const homeDir = snapshot.settings?.homeDir
    const formatLoc = (loc: { environment: string; cwd: string }) =>
      mainHistory.formatProjectLocationHint(
        loc,
        projectLoc,
        homeDir,
        shortHomePath,
      )
    const readyCard = (
      <mainHistory.LocalProjectReadyCard
        project={project}
        hubSession={hubSession}
        onOpenThread={(sessionId) => onPanel({ open: true, sessionId })}
      />
    )
    const inlineThreadCards =
      activeThreads.length > 0 ? (
        <mainHistory.LocalThreadCards
          threads={activeThreads}
          activeSessionId={
            panel.open && !fullViewThread ? panel.sessionId : undefined
          }
          className={styles.threadCards}
          onOpen={(sessionId) => {
            setFullViewSessionId(undefined)
            onPanel({ open: true, sessionId })
          }}
        />
      ) : undefined

    return (
      <div className={styles.page}>
        <div
          className={styles.center}
          onFocusCapture={closeOverlayOnComposerFocus}
        >
          {header}
          <main className={styles.centerBody}>
            {mainSession?.historyOpen && !fullViewThread ? (
              <mainHistory.PreviousMainHistoryView
                key={mainSession.sessionId}
                controller={mainSession}
              />
            ) : fullViewThread ? (
              <SessionView
                key={fullViewThread.sessionId}
                snapshot={snapshot}
                place={`project:${project.id}`}
                session={fullViewThread}
                project={project}
                branches={mainBranches}
                hint={formatLoc(fullViewThread.location ?? projectLoc)}
                emptyCopy="Ask Vela in this thread. Progress updates sync live."
                backLabel="Main session"
                onBack={() => setFullViewSessionId(undefined)}
                onDeleted={() => {
                  setFullViewSessionId(undefined)
                  onPanel({ open: panel.open })
                }}
                onUpdateKey={onUpdateKey}
                onNewSession={onNewSession}
                onOpenPalette={onOpenPalette}
                onOpenModelsSettings={onOpenModelsSettings}
                onOpenLarkSettings={onOpenLarkSettings}
                onOpenInspector={onOpenInspector}
                onOpenSession={(sessionId) => {
                  setFullViewSessionId(sessionId)
                  onPanel({ open: true, sessionId })
                }}
                onSessionConfigChanged={() =>
                  setInspectorRefreshKey((cur) => cur + 1)
                }
              />
            ) : hubSession ? (
              <SessionView
                key={hubSession.sessionId}
                snapshot={snapshot}
                place={`project:${project.id}`}
                session={hubSession}
                project={project}
                branches={mainBranches}
                hint={formatLoc(hubSession.location ?? projectLoc)}
                onOpenSession={(sessionId) => {
                  onCloseInspector?.()
                  onPanel({ open: true, sessionId })
                }}
                composerLabel="Message Vela in this project"
                hideTopbar
                {...mainHistory.localMainSlots(
                  mainSession,
                  readyCard,
                  inlineThreadCards,
                )}
                onUpdateKey={onUpdateKey}
                onNewSession={onNewSession}
                onOpenPalette={onOpenPalette}
                onOpenModelsSettings={onOpenModelsSettings}
                onOpenLarkSettings={onOpenLarkSettings}
                onOpenInspector={onOpenInspector}
                onSessionConfigChanged={() =>
                  setInspectorRefreshKey((cur) => cur + 1)
                }
              />
            ) : (
              <div className={styles.chat}>
                <Conversation
                  label="Project chat"
                  place={`project:${project.id}`}
                  centered
                >
                  {activeThreads.length === 0 ? readyCard : inlineThreadCards}
                </Conversation>
                <div className={styles.composerDock}>
                  <Composer
                    key={project.id}
                    label="Message Vela in this project"
                    draftKey={`project:${project.id}`}
                    hint={formatLoc(projectLoc)}
                    slashCommands={slashCommands}
                    onSlashCommand={(rawText) =>
                      executeDesktopSlashCommand({
                        rawText,
                        modelTriggerRef,
                        thinkingTriggerRef,
                        onNewSession,
                        onOpenPalette,
                        onOpenModelsSettings,
                        onOpenLarkSettings,
                        onOpenInspector,
                        onSetPendingModel: draft.setModel,
                        onSetPendingThinking: draft.setThinking,
                      })
                    }
                    renderToolbar={({ slashOpen, toggleSlash, pickFiles }) => (
                      <ComposerControls
                        onAttachFiles={pickFiles}
                        slashOpen={slashOpen}
                        onToggleSlash={toggleSlash}
                        engine={draft.value}
                        onEngineChange={draft.set}
                        environment={project.location?.environment}
                        modelTriggerRef={modelTriggerRef}
                        thinkingTriggerRef={thinkingTriggerRef}
                      />
                    )}
                    onSend={(text, attachments, isCurrent) =>
                      sendInNewLocalSession(
                        project.id,
                        text,
                        (sessionId) => {
                          if (isCurrent()) onPanel({ open: true, sessionId })
                        },
                        undefined,
                        undefined,
                        {
                          attachments,
                          ...draft.choice,
                        },
                      )
                    }
                  />
                  {snapshot.error ? (
                    <PageError
                      message={snapshot.error}
                      className={styles.error}
                    />
                  ) : null}
                </div>
              </div>
            )}
          </main>
        </div>
        <AnimatePresence>
          {inspectorOpen && inspectedSession && onCloseInspector && (
            <SessionInspector
              key={inspectedSession.sessionId}
              snapshot={snapshot}
              session={inspectedSession}
              project={project}
              branches={drawerThread ? drawerBranches : mainBranches}
              inFullViewThread={Boolean(fullViewThread)}
              sidebarCollapsed={sidebarCollapsed}
              isMac={isMac}
              refreshKey={inspectorRefreshKey}
              onClose={onCloseInspector}
              onOpenProjectSettings={onOpenProjectSettings}
              onBackToMain={() => setFullViewSessionId(undefined)}
            />
          )}
        </AnimatePresence>
        {!fullViewThread ? (
          <ThreadsDrawer
            snapshot={snapshot}
            project={project}
            threads={threads}
            open={panel.open && !inspectorOpen}
            activeThreadId={focusSessionId ? undefined : panel.sessionId}
            branches={drawerBranches}
            hint={formatLoc(projectLoc)}
            onSelectThread={(sessionId) => {
              setFullViewSessionId(undefined)
              onPanel({ open: true, sessionId })
            }}
            onBackToList={() => {
              setFullViewSessionId(undefined)
              onPanel({ open: panel.open })
            }}
            onNewThread={() => {
              if (creatingThreadRef.current) return
              creatingThreadRef.current = true
              void createSession(project.id)
                .then((created) => {
                  setFullViewSessionId(undefined)
                  onPanel({ open: true, sessionId: created.sessionId })
                })
                .catch((cause) =>
                  reportPageError(`project:${project.id}`, cause),
                )
                .finally(() => {
                  creatingThreadRef.current = false
                })
            }}
            onToggleArchive={(sessionId, archived) => {
              void setSessionArchived(sessionId, archived).catch((cause) =>
                reportPageError(`project:${project.id}`, cause),
              )
            }}
            onOpenFullView={openFocus}
            onClose={() => {
              setFullViewSessionId(undefined)
              onPanel({ open: false, sessionId: panel.sessionId })
            }}
            onUpdateKey={onUpdateKey}
          />
        ) : null}
        <ProjectThreadFocus
          snapshot={snapshot}
          project={project}
          sessions={threads}
          focusSessionId={focusSessionId}
          panelOpen={panel.open}
          hint={(thread) => formatLoc(thread.location ?? projectLoc)}
          branches={drawerBranches}
          onClose={closeFocus}
          onOpenFocus={openFocus}
          onPanel={onPanel}
          onUpdateKey={onUpdateKey}
          onNewSession={onNewSession}
          onOpenPalette={onOpenPalette}
          onOpenModelsSettings={onOpenModelsSettings}
          onOpenLarkSettings={onOpenLarkSettings}
          onOpenInspector={onOpenInspector}
          onSessionConfigChanged={() =>
            setInspectorRefreshKey((cur) => cur + 1)
          }
        />
      </div>
    )
  }

  if (snapshot.connections.lark?.connected === false) {
    return (
      <LarkOff
        snapshot={snapshot}
        project={project}
        header={header}
        onOpenLarkSettings={onOpenLarkSettings}
      />
    )
  }

  const topics = projectSessions(snapshot, project)
  const fullViewTopic = fullViewSessionId
    ? topics.find(
        (s) =>
          s.sessionId === fullViewSessionId && s.sessionId === panel.sessionId,
      )
    : undefined

  if (fullViewTopic) {
    return (
      <div className={styles.page}>
        <div className={styles.center}>
          {header}
          <main className={styles.centerBody}>
            <SessionView
              key={fullViewTopic.sessionId}
              snapshot={snapshot}
              place={`project:${project.id}`}
              session={fullViewTopic}
              project={project}
              onOpenSession={(sessionId) => {
                setFullViewSessionId(sessionId)
                onPanel({ open: true, sessionId })
              }}
              onBack={() => {
                setFullViewSessionId(undefined)
                onPanel({ open: true, sessionId: fullViewTopic.sessionId })
              }}
              onUpdateKey={onUpdateKey}
              onNewSession={onNewSession}
              onOpenPalette={onOpenPalette}
              onOpenModelsSettings={onOpenModelsSettings}
              onOpenLarkSettings={onOpenLarkSettings}
            />
          </main>
        </div>
        <AnimatePresence>
          {inspectorOpen && onCloseInspector && (
            <SessionInspector
              key={fullViewTopic.sessionId}
              snapshot={snapshot}
              session={fullViewTopic}
              project={project}
              inFullViewThread
              sidebarCollapsed={sidebarCollapsed}
              isMac={isMac}
              onClose={onCloseInspector}
            />
          )}
        </AnimatePresence>
      </div>
    )
  }

  if (groupLive?.messages === undefined && !mainSession?.historyOpen) {
    return <mainHistory.ProjectLoadingPage header={header} styles={styles} />
  }

  const groupMessages = groupLive?.messages ?? []
  const timeline = projectTimeline(
    {
      ...snapshot,
      messages: { [project.sessionId]: groupMessages },
      hidden: groupLive?.hidden ?? {},
    },
    project,
  )
  const earlier = groupLive?.earlier === true
  const groupSession = snapshot.sessions[project.sessionId]
  const groupStream = visibleStream(
    groupLive?.stream ? { [project.sessionId]: groupLive.stream } : {},
    project.sessionId,
    groupMessages,
  )
  const groupRunning = isSessionRunning(groupSession)
  const groupActiveTodoToolId = latestActiveTodoToolId(
    timeline.flatMap((item) => (item.kind === 'message' ? [item.message] : [])),
    groupStream?.tools,
    groupSession?.state,
  )
  const groupApproval =
    groupSession?.state === 'waiting' && !groupRunning
      ? groupSession.pendingApproval
      : undefined
  const groupApprovalPrompt = (
    groupApproval?.question ||
    groupApproval?.summary ||
    ''
  ).trim()
  const duplicateGroupPrompt = Boolean(
    groupApproval?.kind === 'question' &&
      groupApprovalPrompt &&
      groupMessages.some(
        (m) => m.role === 'assistant' && m.text.trim() === groupApprovalPrompt,
      ),
  )
  const groupStopRunId = stoppableRunId(groupSession)
  return (
    <div className={styles.page}>
      <div
        className={styles.center}
        onFocusCapture={closeOverlayOnComposerFocus}
      >
        {header}
        <main className={styles.centerBody}>
          {mainSession?.historyOpen ? (
            <mainHistory.PreviousMainHistoryView
              key={mainSession.sessionId}
              controller={mainSession}
            />
          ) : (
            <div className={styles.chat}>
              <mainHistory.LarkMainStatusBar controller={mainSession} />
              <Conversation
                ref={transcript}
                label="Project chat"
                place={`project:${project.id}`}
                centered
              >
                {earlier ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => loadEarlierLark(project)}
                  >
                    Show earlier messages
                  </Button>
                ) : null}
                {timeline.length === 0 && !groupStream && !groupApproval ? (
                  <p className={styles.empty}>
                    Ask Vela a short question here. It posts in the group as the
                    bot; bigger work opens a topic.
                  </p>
                ) : (
                  timeline.map((item) =>
                    item.kind === 'message' ? (
                      <MessageView
                        key={messageRenderKey(item.message)}
                        message={item.message}
                        group
                        activeTodoToolId={groupActiveTodoToolId}
                      />
                    ) : (
                      <SessionCard
                        key={item.session.sessionId}
                        session={item.session}
                        active={
                          panel.open &&
                          panel.sessionId === item.session.sessionId
                        }
                        onOpen={() => {
                          setFullViewSessionId(undefined)
                          onPanel({
                            open: true,
                            sessionId: item.session.sessionId,
                          })
                        }}
                      />
                    ),
                  )
                )}
                <LiveStreamTurn
                  stream={groupStream}
                  sessionId={project.sessionId}
                  group
                  activeTodoToolId={groupActiveTodoToolId}
                />
                <ApprovalCard
                  approval={groupApproval}
                  disabled={groupRunning}
                  duplicatePromptInMessages={duplicateGroupPrompt}
                  onResolve={resolveDesktopApproval}
                />
              </Conversation>
              <div className={styles.composerDock}>
                {groupSession?.state === 'running' &&
                !groupStream?.suspended &&
                !groupApproval &&
                !hasLiveTurnIndicator(groupStream) ? (
                  <div
                    className="flex items-center gap-2 px-1 pb-0.5 text-muted text-[length:var(--vela-text-xs)]"
                    role="status"
                  >
                    <StatusMark state="thinking" size={14} tone="live" />
                    <StatusShimmer label="Thinking…" active />
                  </div>
                ) : null}
                <Composer
                  key={project.id}
                  label="Message Vela in this group"
                  draftKey={`project:${project.id}`}
                  running={groupRunning}
                  hint={larkGroupComposer}
                  slashCommands={slashCommands}
                  onSlashCommand={(rawText) =>
                    executeDesktopSlashCommand({
                      rawText,
                      isLark: true,
                      onNewSession,
                      onOpenPalette,
                      onOpenModelsSettings,
                      onOpenLarkSettings,
                    })
                  }
                  renderToolbar={({ slashOpen, toggleSlash, pickFiles }) => (
                    <ComposerControls
                      onAttachFiles={pickFiles}
                      slashOpen={slashOpen}
                      onToggleSlash={toggleSlash}
                      engine={
                        groupSession?.engine ?? {
                          driver: project.defaultDriver ?? 'vela',
                          model: project.defaultModel ?? undefined,
                          thinkingLevel:
                            project.defaultThinkingLevel ?? undefined,
                        }
                      }
                      sessionId={project.sessionId}
                      environment={project.location?.environment}
                      handoffLabel={
                        groupSession?.blank === false
                          ? 'Start new Thread with summary'
                          : undefined
                      }
                      onEngineChange={async (choice) => {
                        const target = await applyEngine(
                          project.sessionId,
                          choice,
                          groupSession?.blank === false &&
                            choice.driver !== groupSession.engine?.driver,
                        )
                        if (target.sessionId !== project.sessionId)
                          onPanel({ open: true, sessionId: target.sessionId })
                      }}
                    />
                  )}
                  onStop={
                    groupStopRunId && groupSession
                      ? () => void stop(groupSession)
                      : undefined
                  }
                  onConfirm={() => transcript.current?.jumpToBottom()}
                  onSend={(text, attachments) =>
                    sendInProject(project, text, { attachments })
                  }
                />
                {snapshot.error ? (
                  <PageError
                    message={snapshot.error}
                    className={styles.error}
                  />
                ) : null}
              </div>
            </div>
          )}
        </main>
      </div>
      <ThreadsDrawer
        snapshot={snapshot}
        project={project}
        threads={topics}
        open={panel.open}
        activeThreadId={focusSessionId ? undefined : panel.sessionId}
        emptyCopy="When you start bigger work, Vela opens a topic in the group."
        onSelectThread={(sessionId) => {
          setFullViewSessionId(undefined)
          onPanel({ open: true, sessionId })
        }}
        onBackToList={() => {
          setFullViewSessionId(undefined)
          onPanel({ open: panel.open })
        }}
        onOpenFullView={openFocus}
        onClose={() => {
          setFullViewSessionId(undefined)
          onPanel({ open: false, sessionId: panel.sessionId })
        }}
        onUpdateKey={onUpdateKey}
        onNewSession={onNewSession}
        onOpenPalette={onOpenPalette}
        onOpenModelsSettings={onOpenModelsSettings}
        onOpenLarkSettings={onOpenLarkSettings}
      />
      <ProjectThreadFocus
        snapshot={snapshot}
        project={project}
        sessions={topics}
        focusSessionId={focusSessionId}
        panelOpen={panel.open}
        onClose={closeFocus}
        onOpenFocus={openFocus}
        onPanel={onPanel}
        onUpdateKey={onUpdateKey}
        onNewSession={onNewSession}
        onOpenPalette={onOpenPalette}
        onOpenModelsSettings={onOpenModelsSettings}
        onOpenLarkSettings={onOpenLarkSettings}
        onOpenInspector={onOpenInspector}
        onSessionConfigChanged={() => setInspectorRefreshKey((cur) => cur + 1)}
      />
    </div>
  )
}
