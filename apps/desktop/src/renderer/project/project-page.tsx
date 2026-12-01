import { AlertCircle, ArrowRight, Check } from 'lucide-react'
import { useEffect } from 'react'
import type { Project } from '../../shared/bridge.ts'
import { Composer } from '../components/composer.tsx'
import { Conversation } from '../components/conversation.tsx'
import { LiveStreamTurn } from '../components/live-turn.tsx'
import { MessageView } from '../components/message.tsx'
import { PageError } from '../components/page-error.tsx'
import {
  larkGroupComposer,
  projectName,
  projectSessions,
  projectTimeline,
  shortHomePath,
} from '../format.ts'
import type { Panel } from '../panel.ts'
import { SessionPanel } from '../session/session-panel.tsx'
import { SessionView } from '../session/session-view.tsx'
import { visibleStream } from '../session/stream-state.ts'
import type { Snapshot } from '../store.ts'
import {
  createSession,
  loadEarlierLark,
  reportPageError,
  sendInNewLocalSession,
  sendInProject,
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
 * Local projects open directly into the active full-width session with a right session list;
 * Lark groups show the group timeline by default and open Topics full-width with Back.
 */
export function ProjectPage({
  snapshot,
  project,
  panel,
  onPanel,
  onUpdateKey,
}: {
  snapshot: Snapshot
  project: Project
  panel: Panel
  onPanel: (panel: Panel) => void
  onUpdateKey?: () => void
}) {
  useEffect(() => watchLarkProject(project), [project])

  const localSessions =
    project.channel === 'local' ? projectSessions(snapshot, project) : []
  const workSessions = localSessions.filter((s) => !s.isHub)
  // A pinned session is the one the page shows. Falling back to whichever session sorts first
  // would silently put an open rename (or a message) on another conversation when a refresh has
  // not listed the pinned one yet (#631).
  const active =
    project.channel === 'local'
      ? panel.sessionId
        ? localSessions.find((s) => s.sessionId === panel.sessionId)
        : workSessions[0]
      : undefined

  useEffect(() => {
    if (project.channel === 'local' && !panel.sessionId && active) {
      onPanel({ open: panel.open, sessionId: active.sessionId })
    }
  }, [project.channel, panel.open, panel.sessionId, active, onPanel])

  if (project.channel === 'local') {
    const sessions = localSessions
    const projectLoc = project.location ?? {
      environment: 'local',
      cwd: project.cwd,
    }
    const activeLoc = active?.location ?? projectLoc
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
    return (
      <div className={styles.page}>
        {active ? (
          <SessionView
            key={active.sessionId}
            snapshot={snapshot}
            place={`project:${project.id}`}
            session={active}
            project={project}
            hint={
              active.isHub ? (
                <>
                  Legacy project hub history. Sending starts a new work session
                  in{' '}
                  <code>
                    {shortHomePath(
                      projectLoc.cwd,
                      projectLoc.environment === 'local' ? homeDir : undefined,
                    )}
                  </code>
                  .
                </>
              ) : (
                formatLoc(activeLoc)
              )
            }
            emptyCopy="Ask Vela about this folder. Replies appear right here."
            onSessionCreated={(sessionId) =>
              onPanel({ open: panel.open, sessionId })
            }
            onDeleted={() => onPanel({ open: panel.open })}
            onUpdateKey={onUpdateKey}
          />
        ) : (
          <div className={styles.chat}>
            <Conversation
              label="Project chat"
              place={`project:${project.id}`}
              centered
            >
              <section className={styles.readyCard}>
                <p className={styles.readyTitle}>
                  {projectName(project)} is ready.
                </p>
                <p className={styles.empty}>
                  Start a session in{' '}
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
                          className={
                            check.ok ? styles.checkOk : styles.checkWarn
                          }
                          aria-hidden="true"
                        >
                          {check.ok ? (
                            <Check size={13} />
                          ) : (
                            <AlertCircle size={13} />
                          )}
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
                        onClick={() =>
                          void sendInNewLocalSession(
                            project.id,
                            item.prompt,
                            (sessionId) =>
                              onPanel({ open: panel.open, sessionId }),
                            (msg) =>
                              reportPageError(`project:${project.id}`, msg),
                          ).catch((cause) =>
                            reportPageError(`project:${project.id}`, cause),
                          )
                        }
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
            </Conversation>
            <div className={styles.composerDock}>
              <Composer
                key={project.id}
                label="Message Vela in this project"
                draftKey={`project:${project.id}`}
                hint={formatLoc(projectLoc)}
                onSend={(text) =>
                  sendInNewLocalSession(project.id, text, (sessionId) =>
                    onPanel({ open: panel.open, sessionId }),
                  )
                }
              />
              {snapshot.error ? (
                <PageError message={snapshot.error} className={styles.error} />
              ) : null}
            </div>
          </div>
        )}
        <SessionPanel
          sessions={sessions}
          open={panel.open}
          activeSessionId={active?.sessionId}
          subtitle="Each one runs in this folder."
          emptyCopy="No sessions yet. Start one below or click +."
          onNewSession={() => {
            void createSession(project.id)
              .then((created) =>
                onPanel({ open: panel.open, sessionId: created.sessionId }),
              )
              .catch((cause) => reportPageError(`project:${project.id}`, cause))
          }}
          onSelect={(sessionId) => onPanel({ open: panel.open, sessionId })}
          onClose={() => onPanel({ open: false, sessionId: active?.sessionId })}
        />
      </div>
    )
  }

  if (snapshot.connections.lark?.connected === false) {
    return <LarkOff snapshot={snapshot} project={project} />
  }

  const topics = projectSessions(snapshot, project)
  const activeTopic = panel.sessionId
    ? topics.find((s) => s.sessionId === panel.sessionId)
    : undefined

  if (activeTopic) {
    return (
      <div className={styles.page}>
        <SessionView
          key={activeTopic.sessionId}
          snapshot={snapshot}
          place={`project:${project.id}`}
          session={activeTopic}
          project={project}
          onBack={() => onPanel({ open: panel.open })}
          onUpdateKey={onUpdateKey}
        />
        <SessionPanel
          sessions={topics}
          open={panel.open}
          activeSessionId={activeTopic.sessionId}
          subtitle="Each one is a topic in the group."
          emptyCopy="No topics yet. When you start bigger work, Vela opens a topic in the group."
          onSelect={(sessionId) => onPanel({ open: panel.open, sessionId })}
          onClose={() => onPanel({ open: false, sessionId: panel.sessionId })}
        />
      </div>
    )
  }

  if (snapshot.messages[project.sessionId] === undefined) {
    return <div className={styles.page} aria-busy="true" />
  }

  const timeline = projectTimeline(snapshot, project)
  const earlier = snapshot.earlier[project.sessionId] === true
  const groupSession = snapshot.sessions[project.sessionId]
  const groupStream = visibleStream(
    snapshot.streams,
    project.sessionId,
    snapshot.messages[project.sessionId] ?? [],
  )
  const groupRunning = groupSession?.state === 'running'
  return (
    <div className={styles.page}>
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
          {timeline.length === 0 && !groupStream ? (
            <p className={styles.empty}>
              Ask Vela a short question here. It posts in the group as the bot;
              bigger work opens a topic.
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
                  onOpen={() =>
                    onPanel({
                      open: panel.open,
                      sessionId: item.session.sessionId,
                    })
                  }
                />
              ),
            )
          )}
          <LiveStreamTurn
            stream={groupStream}
            sessionId={project.sessionId}
            group
          />
        </Conversation>
        <div className={styles.composerDock}>
          <Composer
            key={project.id}
            label="Message Vela in this group"
            draftKey={`project:${project.id}`}
            running={groupRunning}
            hint={larkGroupComposer}
            onStop={
              groupSession?.runId ? () => void stop(groupSession) : undefined
            }
            onSend={(text) => sendInProject(project, text)}
          />
          {snapshot.error ? (
            <PageError message={snapshot.error} className={styles.error} />
          ) : null}
        </div>
      </div>
      <SessionPanel
        sessions={topics}
        open={panel.open}
        subtitle="Each one is a topic in the group."
        emptyCopy="No topics yet. When you start bigger work, Vela opens a topic in the group."
        onSelect={(sessionId) => onPanel({ open: panel.open, sessionId })}
        onClose={() => onPanel({ open: false, sessionId: panel.sessionId })}
      />
    </div>
  )
}

function LarkOff({
  snapshot,
  project,
}: {
  snapshot: Snapshot
  project: Project
}) {
  const error = snapshot.connections.lark?.error
  return (
    <div className={styles.page}>
      <div className={styles.chat}>
        <section className={styles.emptyCard} role="status">
          <h2 className={styles.offTitle}>Lark is off.</h2>
          <p className={styles.empty}>
            {projectName(project)} is a Lark group, and this app cannot reach
            Lark right now, so it does not read the group or its topics. Local
            projects keep working.
          </p>
          {error ? (
            <p className={styles.error} role="alert">
              {error}
            </p>
          ) : null}
        </section>
      </div>
    </div>
  )
}
