import { useEffect, useMemo, useRef, useState } from 'react'
import velaFaceUrl from '../../assets/vela-icon-180.png'
import velaPortraitUrl from '../../assets/vela-rest.webp'
import { workerChoice } from '../../shared/engine.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import {
  AgentIcon,
  agentDisplayName,
  stripAgentTitlePrefix,
} from '../components/agent-icon.tsx'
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
import {
  herdrActiveAgents,
  herdrDisplayTitle,
  herdrEngineTag,
  herdrNeedsYou,
  herdrTerminalTone,
} from '../herdr/herdr-sidebar-model.ts'
import type { NewAgentPrefill } from '../herdr/new-agent-dialog.tsx'
import { classifyHerdrTerminal } from '../herdr/view-helpers.ts'
import {
  resolveUiSlashSubmission,
  UI_SLASH_COMMAND,
} from '../intelligent-ui/ui-command.ts'
import type { Snapshot } from '../store.ts'
import { startSession, useStoreSelector } from '../store.ts'
import { Select } from '../ui/select.tsx'
import { styles } from './home-styles.ts'

function homeHeadline(itemCount: number, needsCount: number): string {
  if (itemCount === 0 && needsCount === 0) return 'Give Vela a task'
  if (needsCount === 0) return 'All clear'
  if (needsCount === 1) return 'One thing needs you'
  return `${countWord(needsCount)} things need you`
}

function homeSummary(
  snapshot: Snapshot,
  herdrSnapshot?: HerdrSnapshot,
): string {
  const lark = snapshot.connections.lark
  const running = Object.values(snapshot.sessions).filter(
    (session) =>
      !session.archived &&
      session.chatKind !== 'quick' &&
      sessionProjectId(session) !== null &&
      (session.state === 'running' || session.state === 'queued'),
  ).length
  const herdrLive =
    herdrSnapshot?.connection === 'connected'
      ? herdrSnapshot.terminals.filter(
          (t) => t.state === 'live' && classifyHerdrTerminal(t) === 'agent',
        ).length
      : 0
  return [
    running > 0 ? `${plural(running, 'session')} running` : undefined,
    plural(snapshot.projects.length, 'project'),
    herdrLive > 0 ? `${plural(herdrLive, 'agent')} live` : undefined,
    lark ? `Lark ${lark.connected ? 'on' : 'off'}` : undefined,
  ]
    .filter(Boolean)
    .join(' · ')
}

function herdrAgentStatusLabel(terminal: HerdrTerminal): string {
  const tone = herdrTerminalTone(terminal)
  if (terminal.status?.state === 'error') return 'Error'
  if (tone === 'waiting') return 'Needs you'
  if (tone === 'running') return terminal.status?.msg || 'Working'
  if (tone === 'unread') return 'Unread'
  return 'Idle'
}

/** Vela's head from the resting portrait, hair down past the eyes. */
const PORTRAIT_CROP = { x: 0.24, y: 0.33, width: 0.52, height: 0.31 }

const NEW_PROJECT_PICK = '__new_project__'
const NEW_AGENT_PICK = '__new_agent__'
const HERDR_PICK_PREFIX = 'herdr:'
const RECENT_INITIAL_LIMIT = 8

export const HERDR_HOME_TARGETS: ReadonlyArray<{
  value: string
  agent: string
  label: string
  displayName: string
  placeholder: string
}> = [
  {
    value: `${HERDR_PICK_PREFIX}claude`,
    agent: 'claude',
    label: 'Claude Code · Herdr',
    displayName: 'Claude Code',
    placeholder: 'Start a Claude Code session…',
  },
  {
    value: `${HERDR_PICK_PREFIX}agy`,
    agent: 'agy',
    label: 'Antigravity (agy) · Herdr',
    displayName: 'Antigravity (agy)',
    placeholder: 'Start an Antigravity session…',
  },
  {
    value: `${HERDR_PICK_PREFIX}codex`,
    agent: 'codex',
    label: 'Codex · Herdr',
    displayName: 'Codex',
    placeholder: 'Start a Codex session…',
  },
  {
    value: `${HERDR_PICK_PREFIX}pi`,
    agent: 'pi',
    label: 'pi · Herdr',
    displayName: 'pi',
    placeholder: 'Start a pi session…',
  },
  {
    value: `${HERDR_PICK_PREFIX}vela`,
    agent: 'vela',
    label: 'Vela · Herdr',
    displayName: 'Vela',
    placeholder: 'Start a Vela CLI session…',
  },
]

/** Desktop workbench: display summary, attention & recent sessions above, composer dock below. */
export function Home({
  resumePick,
  snapshot,
  herdrSnapshot,
  focusSignal,
  onOpenProject,
  onOpenSession,
  onOpenAgent,
  onNewProject,
  onNewAgent,
  onLaunchHerdrAgent,
  onOpenPalette,
  onOpenModelsSettings,
  onOpenLarkSettings,
}: {
  resumePick?: string
  snapshot: Snapshot
  herdrSnapshot?: HerdrSnapshot
  focusSignal: number
  onOpenProject: (projectId: string, sessionId?: string) => void
  onOpenSession: (projectId: string | null, sessionId: string) => void
  onOpenAgent?: (address: string) => void
  onNewProject?: () => void
  onNewAgent?: (prefill?: NewAgentPrefill) => void
  onLaunchHerdrAgent?: (input: {
    agent: string
    text: string
    cwd?: string
  }) => Promise<boolean>
  onOpenPalette?: () => void
  onOpenModelsSettings?: () => void
  onOpenLarkSettings?: () => void
}) {
  const needs = needsYou(snapshot)
  const herdrConnected = herdrSnapshot?.connection === 'connected'
  const herdrNeeds = useMemo(
    () => (herdrSnapshot ? herdrNeedsYou(herdrSnapshot) : []),
    [herdrSnapshot],
  )
  const herdrActive = useMemo(
    () => (herdrSnapshot ? herdrActiveAgents(herdrSnapshot) : []),
    [herdrSnapshot],
  )
  const totalNeedsCount = needs.length + herdrNeeds.length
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
  const unifiedRecent = useMemo(() => {
    type FeedEntry =
      | {
          kind: 'session'
          key: string
          timestampMs: number
          session: (typeof recent)[number]
        }
      | {
          kind: 'agent'
          key: string
          timestampMs: number
          terminal: HerdrTerminal
        }
    const entries: FeedEntry[] = recent.map((session) => ({
      kind: 'session',
      key: `session:${session.sessionId}`,
      timestampMs: Date.parse(session.updatedAt) || 0,
      session,
    }))
    if (herdrConnected) {
      for (const terminal of herdrActive) {
        entries.push({
          kind: 'agent',
          key: `agent:${terminal.address}`,
          timestampMs: terminal.status_ms ?? terminal.created_ms,
          terminal,
        })
      }
      entries.sort((a, b) => b.timestampMs - a.timestampMs)
    }
    return entries
  }, [recent, herdrConnected, herdrActive])
  const visibleRecent = showAllRecent
    ? unifiedRecent
    : unifiedRecent.slice(0, RECENT_INITIAL_LIMIT)
  const [picked, setPicked] = useState(
    () => resumePick ?? (snapshot.ready ? defaultHomePick(snapshot) : ''),
  )
  const [launchError, setLaunchError] = useState('')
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
  const isHerdrTarget =
    herdrConnected && effectivePick.startsWith(HERDR_PICK_PREFIX)
  const herdrTargetAgent = isHerdrTarget
    ? effectivePick.slice(HERDR_PICK_PREFIX.length)
    : undefined
  const project = isHerdrTarget
    ? undefined
    : (snapshot.projects.find((item) => item.id === effectivePick) ??
      snapshot.projects[0])
  const activePick = isHerdrTarget ? effectivePick : (project?.id ?? '')
  const activePickRef = useRef(activePick)
  activePickRef.current = activePick
  const isLarkTarget = project?.channel === 'lark'
  const slashCommands = useMemo(
    () =>
      isHerdrTarget
        ? [UI_SLASH_COMMAND]
        : buildDesktopSlashCommands(undefined, {
            hasSession: false,
            isLark: isLarkTarget,
          }),
    [isHerdrTarget, isLarkTarget],
  )
  const defaults = project ? workerChoice(project) : { driver: 'vela' as const }
  const draft = useEngineDraft(activePick, defaults)
  const setup = isHerdrTarget
    ? undefined
    : standaloneEngineSetup(
        snapshot.settings?.setup.required,
        draft.value,
        modelTriggerRef,
      )
  const targetOptions = useMemo(() => {
    const projectOpts =
      snapshot.projects.length > 0
        ? snapshot.projects.map((item) => ({
            value: item.id,
            label: `${projectName(item)} · ${projectTag(item)}`,
          }))
        : [
            { value: '', label: 'No projects yet' },
            ...(onNewProject
              ? [{ value: NEW_PROJECT_PICK, label: 'New project…' }]
              : []),
          ]
    if (!herdrConnected) return projectOpts
    return [
      ...projectOpts,
      ...HERDR_HOME_TARGETS.map(({ value, label, agent }) => ({
        value,
        label,
        icon: <AgentIcon engine={agent} size={13} />,
      })),
      ...(onNewAgent ? [{ value: NEW_AGENT_PICK, label: 'New agent…' }] : []),
    ]
  }, [snapshot.projects, onNewProject, herdrConnected, onNewAgent])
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
              {homeHeadline(
                snapshot.projects.length +
                  herdrActive.length +
                  herdrNeeds.length,
                totalNeedsCount,
              )}
            </h1>
            <p className={styles.heroMeta}>
              {homeSummary(snapshot, herdrSnapshot)}
            </p>
          </header>

          <section className={styles.dock} aria-labelledby="start">
            <div className={styles.dockInner}>
              <h2 id="start" className={styles.visuallyHidden}>
                Start a session
              </h2>
              <Composer
                label={
                  herdrTargetAgent
                    ? (HERDR_HOME_TARGETS.find(
                        (item) => item.value === activePick,
                      )?.placeholder ?? `Start a ${herdrTargetAgent} session…`)
                    : 'Message Vela'
                }
                draftKey={`home:${activePick}`}
                focusSignal={focusSignal}
                hint={
                  herdrTargetAgent
                    ? `Starts ${HERDR_HOME_TARGETS.find((item) => item.value === activePick)?.displayName ?? herdrTargetAgent} via herdr-core`
                    : project?.channel === 'lark'
                      ? larkStartHint(projectName(project))
                      : (setup?.hint ??
                        (!project
                          ? 'Create a project to start a session.'
                          : undefined))
                }
                slashCommands={slashCommands}
                onSlashCommand={
                  isHerdrTarget
                    ? undefined
                    : (rawText) =>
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
                    onAttachFiles={isHerdrTarget ? undefined : pickFiles}
                    slashOpen={slashOpen}
                    onToggleSlash={toggleSlash}
                    targetControl={
                      <Select
                        compact
                        label="Project"
                        value={activePick}
                        options={targetOptions}
                        triggerRef={picker}
                        onChange={(next) => {
                          setLaunchError('')
                          if (next === NEW_PROJECT_PICK) {
                            onNewProject?.()
                            return
                          }
                          if (next === NEW_AGENT_PICK) {
                            onNewAgent?.()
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
                    engine={isHerdrTarget ? undefined : draft.value}
                    sessionId={
                      project?.channel === 'lark'
                        ? project.sessionId
                        : project?.hubSessionId
                    }
                    onEngineChange={isHerdrTarget ? undefined : draft.set}
                    environment={project?.location?.environment}
                    modelTriggerRef={modelTriggerRef}
                    thinkingTriggerRef={thinkingTriggerRef}
                  />
                )}
                onSend={async (text, attachments, isCurrent) => {
                  setLaunchError('')
                  if (herdrTargetAgent && onLaunchHerdrAgent) {
                    const uiCmd = resolveUiSlashSubmission(text)
                    if (uiCmd.kind === 'empty') {
                      if (isCurrent()) setLaunchError(uiCmd.hint)
                      return false
                    }
                    const body = (
                      uiCmd.kind === 'expand' ? uiCmd.expandedText : text
                    ).trim()
                    if (!body) return false
                    try {
                      return await onLaunchHerdrAgent({
                        agent: herdrTargetAgent,
                        text: body,
                        cwd: snapshot.settings?.homeDir,
                      })
                    } catch (cause) {
                      if (isCurrent()) {
                        setLaunchError(
                          cause instanceof Error
                            ? cause.message
                            : String(cause),
                        )
                      }
                      return false
                    }
                  }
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
              {launchError || snapshot.error ? (
                <PageError
                  message={launchError || snapshot.error || ''}
                  className={styles.error}
                />
              ) : null}
            </div>
          </section>

          <section className={styles.section} aria-labelledby="needs-you">
            <div className={styles.sectionBar}>
              <h2 id="needs-you" className={styles.label}>
                Needs you
              </h2>
              {totalNeedsCount > 0 ? (
                <span className={styles.count}>{totalNeedsCount}</span>
              ) : null}
            </div>
            {totalNeedsCount === 0 ? (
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
                {herdrNeeds.map((terminal) => {
                  const isError = terminal.status?.state === 'error'
                  const stampMs = terminal.status_ms ?? terminal.created_ms
                  const stampIso = stampMs
                    ? new Date(stampMs).toISOString()
                    : ''
                  const when = stampIso ? formatApprovalAge(stampIso) : ''
                  const displayTitle = herdrDisplayTitle(
                    terminal,
                    herdrSnapshot,
                  )
                  const rawStatusTitle = terminal.status?.title?.trim() ?? ''
                  const cleanStatusTitle = rawStatusTitle
                    ? stripAgentTitlePrefix(rawStatusTitle)
                    : ''
                  const title =
                    terminal.status?.msg || cleanStatusTitle || displayTitle
                  const engineTag = herdrEngineTag(terminal)
                  const meta = [
                    displayTitle,
                    agentDisplayName(engineTag),
                    terminal.machine ?? 'Local',
                    isError ? 'Error' : 'Needs input',
                  ]
                    .filter(Boolean)
                    .join(' · ')
                  return (
                    <li
                      key={`herdr:${terminal.address}`}
                      className={styles.groupItem}
                    >
                      <button
                        type="button"
                        className={styles.attention}
                        onClick={() => onOpenAgent?.(terminal.address)}
                      >
                        <span className={styles.agentBadge} aria-hidden="true">
                          <AgentIcon engine={engineTag} size={15} />
                        </span>
                        <span className={styles.what}>
                          <span className={styles.attentionTitle}>{title}</span>
                          <span className={styles.attentionMeta}>{meta}</span>
                        </span>
                        {when ? (
                          <time
                            className={styles.time}
                            dateTime={stampIso}
                            title={formatFullTime(stampIso)}
                          >
                            {when}
                          </time>
                        ) : null}
                        <span className={styles.go}>
                          {isError ? 'Inspect' : 'Review'}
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
                {herdrConnected ? 'Active & recent' : 'Recent sessions'}
              </h2>
              {unifiedRecent.length > RECENT_INITIAL_LIMIT ? (
                <>
                  <span className={styles.recentCount}>
                    {unifiedRecent.length}
                  </span>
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
            {unifiedRecent.length === 0 ? (
              <p className={styles.emptyLine}>No sessions yet.</p>
            ) : (
              <ul className={styles.group}>
                {visibleRecent.map((entry) => {
                  if (entry.kind === 'agent') {
                    const { terminal } = entry
                    const tone = herdrTerminalTone(terminal)
                    const stampIso = entry.timestampMs
                      ? new Date(entry.timestampMs).toISOString()
                      : ''
                    const when = stampIso ? formatShortTime(stampIso) : ''
                    const engineTag = herdrEngineTag(terminal)
                    const meta = [
                      agentDisplayName(engineTag),
                      terminal.machine ?? 'Local',
                      herdrAgentStatusLabel(terminal),
                    ]
                      .filter(Boolean)
                      .join(' · ')
                    return (
                      <li key={entry.key} className={styles.groupItem}>
                        <button
                          type="button"
                          className={styles.row}
                          onClick={() => onOpenAgent?.(terminal.address)}
                        >
                          <span
                            className={[
                              styles.dot,
                              tone === 'waiting'
                                ? styles.dotWaiting
                                : tone === 'running'
                                  ? styles.dotRunning
                                  : tone === 'unread'
                                    ? styles.dotUnread
                                    : styles.dotIdle,
                            ].join(' ')}
                            aria-hidden="true"
                          />
                          <AgentIcon engine={engineTag} size={14} />
                          <span className={styles.rowBody}>
                            <span className={styles.rowTitle}>
                              {herdrDisplayTitle(terminal, herdrSnapshot)}
                            </span>
                            <span className={styles.meta}>{meta}</span>
                          </span>
                          {when ? (
                            <span className={styles.time}>{when}</span>
                          ) : null}
                        </button>
                      </li>
                    )
                  }
                  const { session } = entry
                  const owner = projectOf(snapshot, session)
                  const when = formatShortTime(session.updatedAt)
                  return (
                    <li key={entry.key} className={styles.groupItem}>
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
