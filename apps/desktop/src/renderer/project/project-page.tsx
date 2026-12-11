import { AlertCircle, ArrowRight, Check } from 'lucide-react'
import { AnimatePresence } from 'motion/react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import type { Project, Session } from '../../shared/bridge.ts'
import { workerChoice } from '../../shared/engine.ts'
import { ApprovalCard } from '../components/approval-card.tsx'
import { Composer } from '../components/composer.tsx'
import { ComposerControls } from '../components/composer-controls.tsx'
import { Conversation } from '../components/conversation.tsx'
import { LiveStreamTurn } from '../components/live-turn.tsx'
import { MessageView } from '../components/message.tsx'
import { PageError } from '../components/page-error.tsx'
import { buildDesktopSlashCommands } from '../components/slash-commands.ts'
import { useEngineDraft } from '../components/use-engine-draft.ts'
import { executeDesktopSlashCommand } from '../components/use-slash-executor.ts'
import {
  larkGroupComposer,
  projectName,
  projectSessions,
  projectTimeline,
  shortHomePath,
} from '../format.ts'
import { resolveDesktopApproval } from '../owner-api.ts'
import type { Panel } from '../panel.ts'
import { SessionInspector } from '../session/session-inspector.tsx'
import { SessionView } from '../session/session-view.tsx'
import { visibleStream } from '../session/stream-state.ts'
import { ThreadFocus } from '../session/thread-focus.tsx'
import { ThreadsDrawer } from '../session/threads-drawer.tsx'
import {
  type SessionBranches,
  useSessionBranches,
} from '../session/use-session-branches.ts'
import type { Snapshot } from '../store.ts'
import {
  applyEngine,
  createSession,
  loadEarlierLark,
  reportPageError,
  sendInNewLocalSession,
  sendInProject,
  sendInSession,
  setSessionArchived,
  stop,
  watchLarkProject,
} from '../store.ts'
import { Button } from '../ui/button.tsx'
import styles from './project-page.module.css'
import { SessionCard } from './session-card.tsx'

const STARTER_ASKS = [
  {
    prompt: 'Summarize what this repository is for and how it is structured.',
    kind: 'Quick overview',
  },
  {
    prompt: 'Find where tests and build scripts live in this folder.',
    kind: 'Starts a session',
  },
  {
    prompt: 'Review recent changes or open issues to tackle next.',
    kind: 'Starts a session',
  },
] as const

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
  header,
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
  header?: ReactNode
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

  const [inspectorRefreshKey, setInspectorRefreshKey] = useState(0)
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
  useEffect(() => {
    if (fullViewSessionId) setFocusState(undefined)
  }, [fullViewSessionId])
  const renderFocus = (
    sessions: readonly Session[],
    hint?: (session: Session) => ReactNode,
    branches?: SessionBranches,
  ) => {
    const thread = focusSessionId
      ? sessions.find((s) => s.sessionId === focusSessionId)
      : undefined
    return (
      <ThreadFocus
        open={Boolean(thread)}
        title={thread?.task || 'New thread'}
        onClose={closeFocus}
      >
        {thread ? (
          <SessionView
            key={thread.sessionId}
            snapshot={snapshot}
            place={`project:${project.id}`}
            session={thread}
            project={project}
            branches={branches}
            hint={hint?.(thread)}
            emptyCopy="Ask Vela in this thread. Progress updates sync live."
            threadChrome={{
              onToggleArchive:
                project.channel === 'local'
                  ? (archived) => {
                      void setSessionArchived(thread.sessionId, archived).catch(
                        (cause) =>
                          reportPageError(`project:${project.id}`, cause),
                      )
                    }
                  : undefined,
              onClose: closeFocus,
              closeLabel: 'Close expanded thread',
            }}
            onDeleted={() => {
              closeFocus()
              onPanel({ open: panel.open })
            }}
            onUpdateKey={onUpdateKey}
            onNewSession={onNewSession}
            onOpenPalette={onOpenPalette}
            onOpenModelsSettings={onOpenModelsSettings}
            onOpenLarkSettings={onOpenLarkSettings}
            onOpenInspector={
              onOpenInspector
                ? () => {
                    closeFocus()
                    onOpenInspector()
                  }
                : undefined
            }
            onOpenSession={(sessionId) => openFocus(sessionId)}
            onSessionConfigChanged={() =>
              setInspectorRefreshKey((cur) => cur + 1)
            }
          />
        ) : null}
      </ThreadFocus>
    )
  }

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
      loc.environment === 'local' ? (
        <>
          Runs in <code>{shortHomePath(loc.cwd, homeDir)}</code> on this
          computer.
        </>
      ) : (
        <>
          Runs in <code>{loc.cwd}</code> ({loc.environment}).
        </>
      )
    const sendToCoordinator = (text: string) =>
      hubSession
        ? sendInSession(project, hubSession, text, (msg) =>
            reportPageError(`project:${project.id}`, msg),
          )
        : sendInNewLocalSession(project.id, text, (sessionId) =>
            onPanel({ open: true, sessionId }),
          )
    const readyCard = (
      <section className={styles.readyCard}>
        <p className={styles.readyTitle}>{projectName(project)} is ready.</p>
        <p className={styles.empty}>
          Start in{' '}
          <code>
            {shortHomePath(
              projectLoc.cwd,
              projectLoc.environment === 'local' ? homeDir : undefined,
            )}
          </code>
          . Ask a short question or try one below.
        </p>
        {project.checks ? (
          <ul className={styles.checks} aria-label="Folder checklist">
            {[
              {
                ok: project.checks.folderExists,
                label: project.checks.folderExists
                  ? 'Folder is ready on disk'
                  : 'Folder could not be reached on disk',
              },
              {
                ok: project.checks.hasGit,
                label: project.checks.hasGit
                  ? 'Git repository detected'
                  : 'No git repository detected yet',
              },
              {
                ok: project.checks.hasAgentsMd,
                label: project.checks.hasAgentsMd
                  ? 'AGENTS.md found'
                  : 'No AGENTS.md yet (add one to guide Vela)',
              },
            ].map((check) => (
              <li
                key={check.label}
                className={styles.checkRow}
                data-check-ok={check.ok ? 'true' : 'false'}
              >
                <span
                  className={check.ok ? styles.checkOk : styles.checkWarn}
                  aria-hidden="true"
                >
                  {check.ok ? <Check size={13} /> : <AlertCircle size={13} />}
                </span>
                <span>{check.label}</span>
              </li>
            ))}
          </ul>
        ) : null}
        <div className={styles.trySection}>
          <p className={styles.tryLabel}>Try one</p>
          <div className={styles.chips}>
            {STARTER_ASKS.map((item) => (
              <button
                key={item.prompt}
                type="button"
                className={styles.chip}
                onClick={() => {
                  void sendToCoordinator(item.prompt).catch((cause) =>
                    reportPageError(`project:${project.id}`, cause),
                  )
                }}
              >
                <span className={styles.chipText}>{item.prompt}</span>
                <span className={styles.chipKind}>
                  {item.kind}
                  <ArrowRight size={13} aria-hidden="true" />
                </span>
              </button>
            ))}
          </div>
        </div>
      </section>
    )
    const inlineThreadCards =
      activeThreads.length > 0 ? (
        <section className={styles.threadCards} aria-label="Project threads">
          {activeThreads.map((thread) => (
            <SessionCard
              key={thread.sessionId}
              session={thread}
              kind="thread"
              active={thread.sessionId === panel.sessionId}
              onOpen={() => {
                setFullViewSessionId(undefined)
                onPanel({ open: true, sessionId: thread.sessionId })
              }}
            />
          ))}
        </section>
      ) : undefined

    return (
      <div className={styles.page}>
        <div className={styles.center}>
          {header}
          <main className={styles.centerBody}>
            {fullViewThread ? (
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
                hideTitle
                emptyState={activeThreads.length === 0 ? readyCard : undefined}
                afterMessages={inlineThreadCards}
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
                    onSend={(text, attachments) =>
                      sendInNewLocalSession(
                        project.id,
                        text,
                        (sessionId) => onPanel({ open: true, sessionId }),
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
        {renderFocus(
          threads,
          (thread) => formatLoc(thread.location ?? projectLoc),
          drawerBranches,
        )}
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
        {inspectorOpen && onCloseInspector && (
          <SessionInspector
            key={fullViewTopic.sessionId}
            snapshot={snapshot}
            session={fullViewTopic}
            project={project}
            inFullViewThread
            onClose={onCloseInspector}
          />
        )}
      </div>
    )
  }

  if (snapshot.messages[project.sessionId] === undefined) {
    return (
      <div className={styles.page}>
        <div className={styles.center}>
          {header}
          <main className={styles.centerBody} aria-busy="true">
            <p className={styles.empty}>Loading messages…</p>
          </main>
        </div>
      </div>
    )
  }

  const timeline = projectTimeline(snapshot, project)
  const earlier = snapshot.earlier[project.sessionId] === true
  const groupSession = snapshot.sessions[project.sessionId]
  const groupMessages = snapshot.messages[project.sessionId] ?? []
  const groupStream = visibleStream(
    snapshot.streams,
    project.sessionId,
    groupMessages,
  )
  const groupRunning = groupSession?.state === 'running'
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
  const groupStopRunId = groupRunning
    ? groupSession?.runId
    : groupSession?.state === 'waiting'
      ? groupSession.waitingRunId
      : undefined
  return (
    <div className={styles.page}>
      <div className={styles.center}>
        {header}
        <main className={styles.centerBody}>
          <div className={styles.chat}>
            <Conversation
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
                      key={item.message.id}
                      message={item.message}
                      group
                    />
                  ) : (
                    <SessionCard
                      key={item.session.sessionId}
                      session={item.session}
                      active={
                        panel.open && panel.sessionId === item.session.sessionId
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
              />
              {groupApproval ? (
                <ApprovalCard
                  key={groupApproval.id}
                  approval={groupApproval}
                  disabled={groupRunning}
                  duplicatePromptInMessages={duplicateGroupPrompt}
                  onResolve={resolveDesktopApproval}
                />
              ) : null}
            </Conversation>
            <div className={styles.composerDock}>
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
                  groupStopRunId ? () => void stop(groupSession!) : undefined
                }
                onSend={(text, attachments) =>
                  sendInProject(project, text, { attachments })
                }
              />
              {snapshot.error ? (
                <PageError message={snapshot.error} className={styles.error} />
              ) : null}
            </div>
          </div>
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
      {renderFocus(topics)}
    </div>
  )
}

function LarkOff({
  snapshot,
  project,
  header,
  onOpenLarkSettings,
}: {
  snapshot: Snapshot
  project: Project
  header?: ReactNode
  onOpenLarkSettings?: () => void
}) {
  const error = snapshot.connections.lark?.error
  return (
    <div className={styles.page}>
      <div className={styles.center}>
        {header}
        <main className={styles.centerBody}>
          <div className={styles.chat}>
            <section className={styles.emptyCard} role="status">
              <h2 className={styles.offTitle}>Lark is off.</h2>
              <p className={styles.empty}>
                {projectName(project)} is a Lark group, and this app cannot
                reach Lark right now, so it does not read the group or its
                topics. Local projects keep working.
              </p>
              {error ? (
                <p className={styles.error} role="alert">
                  {error}
                </p>
              ) : null}
              {onOpenLarkSettings ? (
                <div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={onOpenLarkSettings}
                  >
                    Open Lark Settings
                  </Button>
                </div>
              ) : null}
            </section>
          </div>
        </main>
      </div>
    </div>
  )
}
