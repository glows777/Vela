import { ArrowRight } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  Session,
  ThinkingLevel,
  WorkspacePreference,
} from '../../shared/bridge.ts'
import { Composer } from '../components/composer.tsx'
import { ComposerControls } from '../components/composer-controls.tsx'
import { PageError } from '../components/page-error.tsx'
import { buildDesktopSlashCommands } from '../components/slash-commands.ts'
import { executeDesktopSlashCommand } from '../components/use-slash-executor.ts'
import {
  defaultHomePick,
  formatShortTime,
  larkStartHint,
  needsYou,
  projectName,
  projectOf,
  projectTag,
  QUICK_PICK,
  recentSessions,
  sessionProjectId,
  shortHomePath,
  stateWord,
} from '../format.ts'
import {
  groupStandaloneSessions,
  normalizeWorkspacePath,
  workspaceDisplayName,
} from '../frame/workspace-groups.ts'
import type { Snapshot } from '../store.ts'
import { pinWorkspace, reportPageError, startSession } from '../store.ts'
import { Select } from '../ui/select.tsx'
import { vela } from '../vela.ts'
import styles from './home.module.css'

function standaloneSessionLabel(
  session: Session,
  pinnedWorkspaces: readonly string[],
  workspacePreferences?: Record<string, WorkspacePreference>,
  homeDir?: string,
): string {
  const cwd = session.location?.cwd?.trim()
  if (!cwd) return 'Quick chat'
  const norm = normalizeWorkspacePath(cwd)
  const normHome = homeDir ? normalizeWorkspacePath(homeDir) : ''
  const isPinned = pinnedWorkspaces.some(
    (item) => normalizeWorkspacePath(item) === norm,
  )
  if (!isPinned && normHome && norm === normHome) return 'Quick chat'
  return `${workspaceDisplayName(cwd, workspacePreferences)} · Workspace`
}

function homeHeadline(projectCount: number, needsCount: number): string {
  if (projectCount === 0) return 'Give Vela a task.'
  const projectsLabel = `${projectCount} ${projectCount === 1 ? 'project' : 'projects'}.`
  if (needsCount === 0) return `${projectsLabel} All clear.`
  return `${projectsLabel} ${needsCount} ${needsCount === 1 ? 'needs' : 'need'} you.`
}

const WORKSPACE_PREFIX = 'ws:'
const CHOOSE_FOLDER_PICK = '__choose_folder__'

/** Desktop workbench: display summary, attention & recent sessions above, composer dock below. */
export function Home({
  snapshot,
  focusSignal,
  onOpenProject,
  onOpenQuick,
  onOpenWorkspace,
  onOpenSession,
  onOpenPalette,
  onOpenModelsSettings,
  onOpenLarkSettings,
}: {
  snapshot: Snapshot
  focusSignal: number
  onOpenProject: (projectId: string, sessionId?: string) => void
  onOpenQuick: (sessionId?: string) => void
  onOpenWorkspace?: (cwd: string, sessionId?: string) => void
  onOpenSession: (projectId: string | null, sessionId: string) => void
  onOpenPalette?: () => void
  onOpenModelsSettings?: () => void
  onOpenLarkSettings?: () => void
}) {
  const needs = needsYou(snapshot)
  const recent = recentSessions(snapshot)
  const { workspaces } = useMemo(
    () =>
      groupStandaloneSessions(
        snapshot.sessions,
        snapshot.settings?.pinnedWorkspaces ?? [],
        snapshot.settings?.homeDir,
        snapshot.settings?.workspacePreferences,
      ),
    [
      snapshot.sessions,
      snapshot.settings?.pinnedWorkspaces,
      snapshot.settings?.homeDir,
      snapshot.settings?.workspacePreferences,
    ],
  )
  const [picked, setPicked] = useState(() =>
    snapshot.ready ? defaultHomePick(snapshot) : '',
  )
  const [pendingModel, setPendingModel] = useState<string | undefined>()
  const [pendingThinking, setPendingThinking] = useState<
    ThinkingLevel | undefined
  >()
  const picker = useRef<HTMLButtonElement>(null)
  const modelTriggerRef = useRef<HTMLButtonElement>(null)
  const thinkingTriggerRef = useRef<HTMLButtonElement>(null)
  const focusPicker = useRef('')

  useEffect(() => {
    if (!focusPicker.current || focusPicker.current !== picked) return
    focusPicker.current = ''
    picker.current?.focus()
  }, [picked])

  useEffect(() => {
    if (picked || !snapshot.ready) return
    setPicked(defaultHomePick(snapshot))
  }, [picked, snapshot])

  const effectivePick =
    picked || (snapshot.ready ? defaultHomePick(snapshot) : QUICK_PICK)
  const pickedWorkspaceCwd = effectivePick.startsWith(WORKSPACE_PREFIX)
    ? effectivePick.slice(WORKSPACE_PREFIX.length)
    : undefined
  const pickedWorkspace = pickedWorkspaceCwd
    ? workspaces.find(
        (ws) =>
          normalizeWorkspacePath(ws.cwd) ===
          normalizeWorkspacePath(pickedWorkspaceCwd),
      )
    : undefined
  const project =
    effectivePick !== QUICK_PICK && !pickedWorkspaceCwd
      ? snapshot.projects.find((item) => item.id === effectivePick)
      : undefined
  const activePick = project
    ? project.id
    : pickedWorkspaceCwd
      ? `${WORKSPACE_PREFIX}${pickedWorkspaceCwd}`
      : QUICK_PICK
  const slashCommands = useMemo(() => buildDesktopSlashCommands(), [])
  const isLarkTarget = project?.channel === 'lark'
  const workspacePrefs = snapshot.settings?.workspacePreferences
  const workspaceDefaultModel = pickedWorkspaceCwd
    ? (workspacePrefs?.[normalizeWorkspacePath(pickedWorkspaceCwd)]
        ?.defaultModel ?? workspacePrefs?.[pickedWorkspaceCwd]?.defaultModel)
    : undefined
  const localDefaultModel =
    project?.channel === 'local'
      ? (project.defaultModel ?? undefined)
      : workspaceDefaultModel
  const localDefaultThinking =
    project?.channel === 'local'
      ? (project.defaultThinkingLevel ?? undefined)
      : undefined
  const effectiveModel =
    pendingModel ?? localDefaultModel ?? snapshot.settings?.model
  const effectiveThinking =
    pendingThinking ??
    localDefaultThinking ??
    snapshot.settings?.thinkingLevel ??
    'medium'

  if (!snapshot.ready) return <div className={styles.page} aria-busy="true" />

  return (
    <div className={styles.page}>
      <div className={styles.scroll}>
        <div className={styles.column}>
          <header className={styles.hero}>
            <p className={styles.heroTitle}>
              {homeHeadline(snapshot.projects.length, needs.length)}
            </p>
          </header>

          <section className={styles.section} aria-labelledby="needs-you">
            <div className={styles.sectionBar}>
              <h3 id="needs-you" className={styles.label}>
                Needs you
              </h3>
              {needs.length > 0 ? (
                <span className={styles.count}>{needs.length}</span>
              ) : null}
            </div>
            {needs.length === 0 ? (
              <p className={styles.emptyLine}>Nothing needs you right now.</p>
            ) : (
              <ul className={styles.attentionList}>
                {needs.map((session) => {
                  const owner = projectOf(snapshot, session)
                  return (
                    <li key={session.sessionId}>
                      <button
                        type="button"
                        className={styles.attention}
                        onClick={() =>
                          onOpenSession(
                            sessionProjectId(session),
                            session.sessionId,
                          )
                        }
                      >
                        <span className={styles.glyph} aria-hidden="true">
                          待
                        </span>
                        <span className={styles.what}>
                          <span className={styles.attentionMeta}>
                            {[
                              session.pendingApproval?.kind === 'tool_approval'
                                ? `Approval · ${session.pendingApproval.toolName}`
                                : session.pendingApproval?.kind === 'question'
                                  ? 'Question for you'
                                  : 'Waiting for you',
                              owner
                                ? projectName(owner)
                                : standaloneSessionLabel(
                                    session,
                                    snapshot.settings?.pinnedWorkspaces ?? [],
                                    snapshot.settings?.workspacePreferences,
                                    snapshot.settings?.homeDir,
                                  ),
                              owner ? projectTag(owner) : undefined,
                              session.isHub
                                ? 'Main session'
                                : session.task || 'New session',
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                          <span className={styles.question}>
                            {session.pendingApproval?.question ||
                              session.pendingApproval?.summary ||
                              session.waitingReason}
                          </span>
                        </span>
                        <span className={styles.go}>
                          Open
                          <ArrowRight size={15} aria-hidden="true" />
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>

          <section className={styles.section} aria-labelledby="recent">
            <h3 id="recent" className={styles.label}>
              Recent sessions
            </h3>
            {recent.length === 0 ? (
              <p className={styles.emptyLine}>No sessions yet.</p>
            ) : (
              <ul className={styles.listCard}>
                {recent.map((session) => {
                  const owner = projectOf(snapshot, session)
                  const when = formatShortTime(session.updatedAt)
                  return (
                    <li key={session.sessionId} className={styles.listItem}>
                      <button
                        type="button"
                        className={styles.row}
                        onClick={() =>
                          onOpenSession(
                            sessionProjectId(session),
                            session.sessionId,
                          )
                        }
                      >
                        <span
                          className={[
                            styles.dot,
                            session.state === 'waiting'
                              ? styles.dotWaiting
                              : session.state === 'running' ||
                                  session.state === 'queued'
                                ? styles.dotRunning
                                : styles.dotIdle,
                          ].join(' ')}
                          aria-hidden="true"
                        />
                        <span className={styles.rowBody}>
                          <span className={styles.rowTop}>
                            <span className={styles.rowTitle}>
                              {session.isHub
                                ? 'Main session'
                                : session.task || 'New session'}
                            </span>
                            {when ? (
                              <span className={styles.time}>{when}</span>
                            ) : null}
                          </span>
                          <span className={styles.rowSub}>
                            <span className={styles.meta}>
                              {owner
                                ? `${projectName(owner)} · ${projectTag(owner)}`
                                : standaloneSessionLabel(
                                    session,
                                    snapshot.settings?.pinnedWorkspaces ?? [],
                                    snapshot.settings?.workspacePreferences,
                                    snapshot.settings?.homeDir,
                                  )}
                            </span>
                            <span className={styles.word}>
                              {stateWord[session.state]}
                            </span>
                          </span>
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        </div>
      </div>

      <section className={styles.dock} aria-labelledby="start">
        <div className={styles.dockInner}>
          <h3 id="start" className={styles.dockLabel}>
            Or start a session
          </h3>
          <Composer
            key={activePick}
            label="Message Vela"
            draftKey={`home:${activePick}`}
            focusSignal={focusSignal}
            hint={
              project ? (
                project.channel === 'lark' ? (
                  larkStartHint(projectName(project))
                ) : (
                  <>
                    Runs in{' '}
                    <code>
                      {shortHomePath(project.cwd, snapshot.settings?.homeDir)}
                    </code>{' '}
                    on this computer.
                  </>
                )
              ) : pickedWorkspaceCwd ? (
                <>
                  Runs in{' '}
                  <code>
                    {shortHomePath(
                      pickedWorkspaceCwd,
                      snapshot.settings?.homeDir,
                    )}
                  </code>{' '}
                  on this computer.
                </>
              ) : (
                'Starts a quick chat without linking a folder.'
              )
            }
            slashCommands={slashCommands}
            onSlashCommand={(rawText) =>
              executeDesktopSlashCommand({
                rawText,
                modelTriggerRef,
                thinkingTriggerRef,
                onOpenPalette,
                onOpenModelsSettings,
                onOpenLarkSettings,
                onSetPendingModel: setPendingModel,
                onSetPendingThinking: setPendingThinking,
              })
            }
            renderToolbar={({ slashOpen, toggleSlash, pickFiles }) => (
              <ComposerControls
                onAttachFiles={pickFiles}
                slashOpen={slashOpen}
                onToggleSlash={toggleSlash}
                settings={snapshot.settings}
                model={!isLarkTarget ? effectiveModel : undefined}
                modelTriggerRef={modelTriggerRef}
                onModelChange={!isLarkTarget ? setPendingModel : undefined}
                thinkingLevel={!isLarkTarget ? effectiveThinking : undefined}
                thinkingTriggerRef={thinkingTriggerRef}
                onThinkingChange={
                  !isLarkTarget ? setPendingThinking : undefined
                }
              />
            )}
            onSend={(text, attachments) =>
              startSession(
                project ??
                  (pickedWorkspaceCwd
                    ? { workspaceCwd: pickedWorkspaceCwd }
                    : 'quick'),
                text,
                (createdSessionId) => {
                  if (project) onOpenProject(project.id, createdSessionId)
                  else if (pickedWorkspaceCwd && onOpenWorkspace) {
                    onOpenWorkspace(pickedWorkspaceCwd, createdSessionId)
                  } else onOpenQuick(createdSessionId)
                },
                {
                  attachments,
                  model: !isLarkTarget ? pendingModel : undefined,
                  thinkingLevel: !isLarkTarget ? pendingThinking : undefined,
                },
              )
            }
          >
            <Select
              compact
              dropUp
              label="Project"
              value={activePick}
              options={[
                { value: QUICK_PICK, label: 'Quick chat' },
                ...snapshot.projects.map((item) => ({
                  value: item.id,
                  label: `${projectName(item)} · ${projectTag(item)}`,
                })),
                ...workspaces.map((ws) => ({
                  value: `${WORKSPACE_PREFIX}${ws.cwd}`,
                  label: `${ws.name} · Workspace`,
                })),
                ...(pickedWorkspaceCwd && !pickedWorkspace
                  ? [
                      {
                        value: `${WORKSPACE_PREFIX}${pickedWorkspaceCwd}`,
                        label: `${workspaceDisplayName(pickedWorkspaceCwd, snapshot.settings?.workspacePreferences)} · Workspace`,
                      },
                    ]
                  : []),
                { value: CHOOSE_FOLDER_PICK, label: 'Choose folder…' },
              ]}
              triggerRef={picker}
              onChange={(next) => {
                if (next === CHOOSE_FOLDER_PICK) {
                  void vela
                    .chooseFolder()
                    .then(async (folder) => {
                      if (!folder) return
                      const canonical = await pinWorkspace(folder)
                      const nextKey = `${WORKSPACE_PREFIX}${canonical}`
                      focusPicker.current = nextKey
                      setPicked(nextKey)
                    })
                    .catch((cause) => reportPageError('home', cause))
                  return
                }
                if (next === activePick) return
                focusPicker.current = next
                setPicked(next)
              }}
            />
          </Composer>
          {snapshot.error ? (
            <PageError message={snapshot.error} className={styles.error} />
          ) : null}
        </div>
      </section>
    </div>
  )
}
