import { useEffect, useMemo, useRef, useState } from 'react'
import velaFaceUrl from '../../assets/vela-icon-180.png'
import velaPortraitUrl from '../../assets/vela-rest.webp'
import { workerChoice } from '../../shared/engine.ts'
import { Composer } from '../components/composer.tsx'
import { ComposerControls } from '../components/composer-controls.tsx'
import { transferComposerDraft } from '../components/composer-drafts.ts'
import { HalftonePortrait } from '../components/halftone-portrait.tsx'
import { PageError } from '../components/page-error.tsx'
import { buildDesktopSlashCommands } from '../components/slash-commands.ts'
import {
  standaloneEngineSetup,
  useEngineDraft,
} from '../components/use-engine-draft.ts'
import { executeDesktopSlashCommand } from '../components/use-slash-executor.ts'
import {
  countWord,
  defaultHomePick,
  displayState,
  formatApprovalAge,
  formatFullTime,
  formatShortTime,
  larkStartHint,
  needsYou,
  plural,
  projectName,
  projectOf,
  projectTag,
  recentSessions,
  sessionProjectId,
  stateWord,
} from '../format.ts'
import type { Snapshot } from '../store.ts'
import { startSession, useStoreSelector } from '../store.ts'
import { Select } from '../ui/select.tsx'
import { styles } from './home-styles.ts'

function homeHeadline(projectCount: number, needsCount: number): string {
  if (projectCount === 0 && needsCount === 0) return 'Give Vela a task'
  if (needsCount === 0) return 'All clear'
  if (needsCount === 1) return 'One thing needs you'
  return `${countWord(needsCount)} things need you`
}

function homeSummary(snapshot: Snapshot): string {
  const lark = snapshot.connections.lark
  const running = Object.values(snapshot.sessions).filter(
    (session) =>
      !session.archived &&
      session.chatKind !== 'quick' &&
      sessionProjectId(session) !== null &&
      (session.state === 'running' || session.state === 'queued'),
  ).length
  return [
    running > 0 ? `${plural(running, 'session')} running` : undefined,
    plural(snapshot.projects.length, 'project'),
    lark ? `Lark ${lark.connected ? 'on' : 'off'}` : undefined,
  ]
    .filter(Boolean)
    .join(' · ')
}

/** Vela's head from the resting portrait, hair down past the eyes. */
const PORTRAIT_CROP = { x: 0.24, y: 0.33, width: 0.52, height: 0.31 }

const NEW_PROJECT_PICK = '__new_project__'
const RECENT_INITIAL_LIMIT = 8

/** Desktop workbench: display summary, attention & recent sessions above, composer dock below. */
export function Home({
  resumePick,
  snapshot,
  focusSignal,
  onOpenProject,
  onOpenSession,
  onNewProject,
  onOpenPalette,
  onOpenModelsSettings,
  onOpenLarkSettings,
}: {
  resumePick?: string
  snapshot: Snapshot
  focusSignal: number
  onOpenProject: (projectId: string, sessionId?: string) => void
  onOpenSession: (projectId: string | null, sessionId: string) => void
  onNewProject?: () => void
  onOpenPalette?: () => void
  onOpenModelsSettings?: () => void
  onOpenLarkSettings?: () => void
}) {
  const needs = needsYou(snapshot)
  const hubMessages = useStoreSelector(
    (state) => {
      let key = ''
      for (const session of Object.values(state.sessions)) {
        if (
          session.isHub &&
          !session.task &&
          !session.hasActivity &&
          (state.messages[session.sessionId]?.length ?? 0) > 0
        ) {
          key += `${session.sessionId}\0`
        }
      }
      return { key, messages: state.messages }
    },
    (a, b) => a.key === b.key,
  )
  const recent = recentSessions({ ...snapshot, messages: hubMessages.messages })
  const [showAllRecent, setShowAllRecent] = useState(false)
  const visibleRecent = showAllRecent
    ? recent
    : recent.slice(0, RECENT_INITIAL_LIMIT)
  const [picked, setPicked] = useState(
    () => resumePick ?? (snapshot.ready ? defaultHomePick(snapshot) : ''),
  )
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
    const next = defaultHomePick(snapshot)
    if (next) setPicked(next)
  }, [picked, snapshot])

  const effectivePick =
    picked || (snapshot.ready ? defaultHomePick(snapshot) : '')
  const project =
    snapshot.projects.find((item) => item.id === effectivePick) ??
    snapshot.projects[0]
  const activePick = project?.id ?? ''
  const activePickRef = useRef(activePick)
  activePickRef.current = activePick
  const isLarkTarget = project?.channel === 'lark'
  const slashCommands = useMemo(
    () =>
      buildDesktopSlashCommands(undefined, {
        hasSession: false,
        isLark: isLarkTarget,
      }),
    [isLarkTarget],
  )
  const defaults = project ? workerChoice(project) : { driver: 'vela' as const }
  const draft = useEngineDraft(activePick, defaults)
  const setup = standaloneEngineSetup(
    snapshot.settings?.setup.required,
    draft.value,
    modelTriggerRef,
  )
  if (!snapshot.ready)
    return (
      <div className={styles.page} aria-busy="true">
        <p>Loading workspace…</p>
      </div>
    )

  return (
    <div className={styles.page}>
      <div className={styles.scroll}>
        <div className={styles.column}>
          <header className={styles.hero}>
            <HalftonePortrait
              className={styles.portrait}
              src={velaPortraitUrl}
              crop={PORTRAIT_CROP}
            />
            <h1 className={styles.heroTitle}>
              {homeHeadline(snapshot.projects.length, needs.length)}
            </h1>
            <p className={styles.heroMeta}>{homeSummary(snapshot)}</p>
          </header>

          <section className={styles.dock} aria-labelledby="start">
            <div className={styles.dockInner}>
              <h2 id="start" className={styles.visuallyHidden}>
                Start a session
              </h2>
              <Composer
                label="Message Vela"
                draftKey={`home:${activePick}`}
                focusSignal={focusSignal}
                hint={
                  project?.channel === 'lark'
                    ? larkStartHint(projectName(project))
                    : (setup?.hint ??
                      (!project
                        ? 'Create a project to start a session.'
                        : undefined))
                }
                slashCommands={slashCommands}
                onSlashCommand={(rawText) =>
                  executeDesktopSlashCommand({
                    rawText,
                    isLark: isLarkTarget,
                    modelTriggerRef,
                    thinkingTriggerRef,
                    onOpenPalette,
                    onOpenModelsSettings,
                    onOpenLarkSettings,
                    onSetPendingModel: draft.setModel,
                    onSetPendingThinking: draft.setThinking,
                  })
                }
                renderToolbar={({ slashOpen, toggleSlash, pickFiles }) => (
                  <ComposerControls
                    onAttachFiles={pickFiles}
                    slashOpen={slashOpen}
                    onToggleSlash={toggleSlash}
                    targetControl={
                      <Select
                        compact
                        label="Project"
                        value={activePick}
                        options={
                          snapshot.projects.length > 0
                            ? snapshot.projects.map((item) => ({
                                value: item.id,
                                label: `${projectName(item)} · ${projectTag(item)}`,
                              }))
                            : [
                                { value: '', label: 'No projects yet' },
                                ...(onNewProject
                                  ? [
                                      {
                                        value: NEW_PROJECT_PICK,
                                        label: 'New project…',
                                      },
                                    ]
                                  : []),
                              ]
                        }
                        triggerRef={picker}
                        onChange={(next) => {
                          if (next === NEW_PROJECT_PICK) {
                            onNewProject?.()
                            return
                          }
                          if (next === activePick) return
                          transferComposerDraft(
                            `home:${activePickRef.current}`,
                            `home:${next}`,
                          )
                          focusPicker.current = next
                          setPicked(next)
                        }}
                      />
                    }
                    engine={draft.value}
                    sessionId={
                      project?.channel === 'lark'
                        ? project.sessionId
                        : project?.hubSessionId
                    }
                    onEngineChange={draft.set}
                    environment={project?.location?.environment}
                    modelTriggerRef={modelTriggerRef}
                    thinkingTriggerRef={thinkingTriggerRef}
                  />
                )}
                onSend={async (text, attachments, isCurrent) => {
                  if (setup) return setup.choose()
                  if (!project) {
                    onNewProject?.()
                    return false
                  }
                  return startSession(
                    project,
                    text,
                    (createdSessionId) => {
                      if (!isCurrent()) return
                      onOpenProject(project.id, createdSessionId)
                    },
                    {
                      attachments,
                      ...draft.choice,
                    },
                  )
                }}
              />
              {snapshot.error ? (
                <PageError message={snapshot.error} className={styles.error} />
              ) : null}
            </div>
          </section>

          <section className={styles.section} aria-labelledby="needs-you">
            <div className={styles.sectionBar}>
              <h2 id="needs-you" className={styles.label}>
                Needs you
              </h2>
              {needs.length > 0 ? (
                <span className={styles.count}>{needs.length}</span>
              ) : null}
            </div>
            {needs.length === 0 ? (
              <p className={styles.emptyLine}>Nothing needs you right now.</p>
            ) : (
              <ul className={styles.needs}>
                {needs.map((session) => {
                  const owner = projectOf(snapshot, session)
                  const approvalTime =
                    session.pendingApproval?.createdAt ?? session.updatedAt
                  const when = formatApprovalAge(approvalTime)
                  return (
                    <li key={session.sessionId} className={styles.groupItem}>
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
                        <img
                          className={styles.face}
                          src={velaFaceUrl}
                          alt=""
                          draggable={false}
                        />
                        <span className={styles.what}>
                          <span className={styles.attentionTitle}>
                            {session.pendingApproval?.question ||
                              session.pendingApproval?.summary ||
                              session.waitingReason ||
                              'Vela needs your input'}
                          </span>
                          <span className={styles.attentionMeta}>
                            {[
                              session.isHub
                                ? 'Main session'
                                : session.task || 'New session',
                              owner
                                ? `${projectName(owner)} · ${projectTag(owner)}`
                                : undefined,
                              session.pendingApproval?.kind === 'tool_approval'
                                ? session.pendingApproval.replyMode === 'choice'
                                  ? 'Tool approval'
                                  : `Approval for ${session.pendingApproval.toolName}`
                                : session.pendingApproval?.kind === 'question'
                                  ? 'Question for you'
                                  : 'Needs you',
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        </span>
                        {when ? (
                          <time
                            className={styles.time}
                            dateTime={approvalTime}
                            title={formatFullTime(approvalTime)}
                          >
                            {when}
                          </time>
                        ) : null}
                        <span className={styles.go}>
                          {session.pendingApproval?.kind === 'question'
                            ? 'Answer'
                            : 'Review'}
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>

          <section className={styles.section} aria-labelledby="recent">
            <div className={styles.sectionBar}>
              <h2 id="recent" className={styles.label}>
                Recent sessions
              </h2>
              {recent.length > RECENT_INITIAL_LIMIT ? (
                <>
                  <span className={styles.recentCount}>{recent.length}</span>
                  <button
                    type="button"
                    className={styles.sectionToggle}
                    aria-expanded={showAllRecent}
                    onClick={() => setShowAllRecent((value) => !value)}
                  >
                    {showAllRecent ? 'Show less' : 'Show more'}
                  </button>
                </>
              ) : null}
            </div>
            {recent.length === 0 ? (
              <p className={styles.emptyLine}>No sessions yet.</p>
            ) : (
              <ul className={styles.group}>
                {visibleRecent.map((session) => {
                  const owner = projectOf(snapshot, session)
                  const when = formatShortTime(session.updatedAt)
                  return (
                    <li key={session.sessionId} className={styles.groupItem}>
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
                          <span className={styles.rowTitle}>
                            {session.isHub
                              ? 'Main session'
                              : session.task || 'New session'}
                          </span>
                          <span className={styles.meta}>
                            {[
                              owner
                                ? `${projectName(owner)} · ${projectTag(owner)}`
                                : undefined,
                              stateWord[displayState(session)],
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        </span>
                        {when ? (
                          <span className={styles.time}>{when}</span>
                        ) : null}
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        </div>
      </div>
    </div>
  )
}
