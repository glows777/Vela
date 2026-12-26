import { useEffect, useMemo, useRef, useState } from 'react'
import velaFaceUrl from '../../assets/vela-icon-180.png'
import velaPortraitUrl from '../../assets/vela-rest.webp'
import { workerChoice } from '../../shared/engine.ts'
import type {
  HerdrPermissionTier,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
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
  defaultHomePick,
  displayState,
  formatApprovalAge,
  formatFullTime,
  formatShortTime,
  formatStateWord,
  larkStartHint,
  needsYou,
  projectName,
  projectOf,
  projectTag,
  recentSessions,
  sessionProjectId,
} from '../format.ts'
import { HerdrLazyPermissionChip } from '../herdr/herdr-permission-chip.tsx'
import { useHerdrSettings } from '../herdr/herdr-settings-store.ts'
import {
  herdrActiveAgents,
  herdrDisplayTitle,
  herdrEngineTag,
  herdrNeedsYou,
  herdrTerminalTone,
} from '../herdr/herdr-sidebar-model.ts'
import type { NewAgentPrefill } from '../herdr/new-agent-dialog.tsx'
import {
  HomeHerdrWorktreeControl,
  type HomeHerdrWorktreeSelection,
} from '../herdr/worktree-launch-controls.tsx'
import { useI18n } from '../i18n.tsx'
import {
  resolveUiSlashSubmission,
  UI_SLASH_COMMAND,
} from '../intelligent-ui/ui-command.ts'
import type { Snapshot } from '../store.ts'
import { startSession, useStoreSelector } from '../store.ts'
import { Select } from '../ui/select.tsx'
import {
  HERDR_HOME_TARGETS,
  HERDR_PICK_PREFIX,
  type HomeHerdrLaunchPayload,
  herdrAgentStatusLabel,
  herdrTargetPlaceholder,
  homeHeadline,
  homeSummary,
} from './home-helpers.ts'
import { styles } from './home-styles.ts'

export { HERDR_HOME_TARGETS }

/** Vela's head from the resting portrait, hair down past the eyes. */
const PORTRAIT_CROP = { x: 0.24, y: 0.33, width: 0.52, height: 0.31 }

const NEW_PROJECT_PICK = '__new_project__'
const NEW_AGENT_PICK = '__new_agent__'
const RECENT_INITIAL_LIMIT = 8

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
  onLaunchHerdrAgent?: (input: HomeHerdrLaunchPayload) => Promise<boolean>
  onOpenPalette?: () => void
  onOpenModelsSettings?: () => void
  onOpenLarkSettings?: () => void
}) {
  const { locale, t } = useI18n()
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
  const herdrSettings = useHerdrSettings()
  const [herdrPermOverride, setHerdrPermOverride] =
    useState<HerdrPermissionTier | null>(null)
  const [herdrWorktree, setHerdrWorktree] =
    useState<HomeHerdrWorktreeSelection | null>(null)
  const herdrPermissionTier: HerdrPermissionTier =
    herdrPermOverride ??
    (herdrSettings.bypassPermissionsByDefault ? 'bypass' : 'ask')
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
        ? [
            {
              ...UI_SLASH_COMMAND,
              description: t('chat.slash.desc.ui'),
              argumentHint: t('chat.slash.arg.request'),
            },
          ]
        : buildDesktopSlashCommands(
            undefined,
            {
              hasSession: false,
              isLark: isLarkTarget,
            },
            locale,
          ),
    [isHerdrTarget, isLarkTarget, locale, t],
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
            label: `${projectName(item, locale)} · ${projectTag(item, locale)}`,
          }))
        : [
            { value: '', label: t('nav.home.noProjectsYet') },
            ...(onNewProject
              ? [
                  {
                    value: NEW_PROJECT_PICK,
                    label: t('nav.home.newProjectOption'),
                  },
                ]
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
      ...(onNewAgent
        ? [{ value: NEW_AGENT_PICK, label: t('nav.home.newAgentOption') }]
        : []),
    ]
  }, [snapshot.projects, onNewProject, herdrConnected, onNewAgent, locale, t])
  if (!snapshot.ready)
    return (
      <div className={styles.page} aria-busy="true">
        <p>{t('nav.home.loadingWorkspace')}</p>
      </div>
    )

  const herdrPlaceholder = herdrTargetAgent
    ? herdrTargetPlaceholder(herdrTargetAgent, t)
    : undefined
  const herdrTargetName =
    HERDR_HOME_TARGETS.find((item) => item.value === activePick)?.displayName ??
    herdrTargetAgent ??
    ''
  const composerHint = herdrTargetAgent
    ? t(
        herdrWorktree?.worktree
          ? 'nav.home.herdrStartHintWorktree'
          : 'nav.home.herdrStartHint',
        { name: herdrTargetName },
      )
    : project?.channel === 'lark'
      ? larkStartHint(projectName(project, locale), locale)
      : (setup?.hint ??
        (!project ? t('nav.home.createProjectHint') : undefined))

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
                t,
                locale,
              )}
            </h1>
            <p className={styles.heroMeta}>
              {homeSummary(snapshot, t, herdrSnapshot)}
            </p>
          </header>

          <section className={styles.dock} aria-labelledby="start">
            <div className={styles.dockInner}>
              <h2 id="start" className={styles.visuallyHidden}>
                {t('nav.home.startSession')}
              </h2>
              <Composer
                label={herdrPlaceholder ?? t('nav.home.composerLabel')}
                draftKey={`home:${activePick}`}
                focusSignal={focusSignal}
                hint={composerHint}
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
                        label={t('nav.home.projectLabel')}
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
                    worktreeControl={
                      herdrTargetAgent ? (
                        <HomeHerdrWorktreeControl
                          herdrSnapshot={herdrSnapshot}
                          homeDir={snapshot.settings?.homeDir}
                          onChange={setHerdrWorktree}
                        />
                      ) : undefined
                    }
                    extraControl={
                      herdrTargetAgent ? (
                        <HerdrLazyPermissionChip
                          agent={herdrTargetAgent}
                          tier={herdrPermissionTier}
                          onChange={setHerdrPermOverride}
                        />
                      ) : undefined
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
                      if (isCurrent())
                        setLaunchError(t('chat.slash.uiEmptyHint'))
                      return false
                    }
                    if (herdrWorktree?.blockedNotGitRepo) {
                      if (isCurrent())
                        setLaunchError(t('herdr.worktree.notGitRepo'))
                      return false
                    }
                    if (herdrWorktree?.loadingBranches) return false
                    const body = (
                      uiCmd.kind === 'expand' ? uiCmd.expandedText : text
                    ).trim()
                    if (!body) return false
                    try {
                      return await onLaunchHerdrAgent({
                        agent: herdrTargetAgent,
                        text: body,
                        machine: herdrWorktree?.machine ?? null,
                        cwd: herdrWorktree?.cwd || snapshot.settings?.homeDir,
                        spaceId: herdrWorktree?.spaceId,
                        bypassPermissions: herdrPermissionTier === 'bypass',
                        worktree: herdrWorktree?.worktree,
                        worktreeBaseRef: herdrWorktree?.worktreeBaseRef,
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
                {t('nav.home.needsYou')}
              </h2>
              {totalNeedsCount > 0 ? (
                <span className={styles.count}>{totalNeedsCount}</span>
              ) : null}
            </div>
            {totalNeedsCount === 0 ? (
              <p className={styles.emptyLine}>
                {t('nav.home.nothingNeedsYou')}
              </p>
            ) : (
              <ul className={styles.needs}>
                {needs.map((session) => {
                  const owner = projectOf(snapshot, session)
                  const approvalTime =
                    session.pendingApproval?.createdAt ?? session.updatedAt
                  const when = formatApprovalAge(
                    approvalTime,
                    undefined,
                    locale,
                  )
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
                              t('nav.home.needsYouDefault')}
                          </span>
                          <span className={styles.attentionMeta}>
                            {[
                              session.isHub
                                ? t('common.session.main')
                                : session.task || t('common.session.new'),
                              owner
                                ? `${projectName(owner, locale)} · ${projectTag(owner, locale)}`
                                : undefined,
                              session.pendingApproval?.kind === 'tool_approval'
                                ? session.pendingApproval.replyMode === 'choice'
                                  ? t('nav.home.approvalKindTool')
                                  : t('nav.home.approvalForTool', {
                                      tool: session.pendingApproval.toolName,
                                    })
                                : session.pendingApproval?.kind === 'question'
                                  ? t('nav.home.approvalKindQuestion')
                                  : t('common.status.needsYou'),
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        </span>
                        {when ? (
                          <time
                            className={styles.time}
                            dateTime={approvalTime}
                            title={formatFullTime(approvalTime, locale)}
                          >
                            {when}
                          </time>
                        ) : null}
                        <span className={styles.go}>
                          {session.pendingApproval?.kind === 'question'
                            ? t('nav.home.approvalActionAnswer')
                            : t('nav.home.approvalActionReview')}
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
                  const when = stampIso
                    ? formatApprovalAge(stampIso, undefined, locale)
                    : ''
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
                    terminal.machine ?? t('common.channel.local'),
                    isError
                      ? t('common.status.error')
                      : t('nav.home.needsInput'),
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
                            title={formatFullTime(stampIso, locale)}
                          >
                            {when}
                          </time>
                        ) : null}
                        <span className={styles.go}>
                          {isError
                            ? t('nav.home.approvalActionInspect')
                            : t('nav.home.approvalActionReview')}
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
                {herdrConnected
                  ? t('nav.home.activeAndRecent')
                  : t('nav.home.recentSessions')}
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
                    {showAllRecent
                      ? t('nav.home.showLess')
                      : t('nav.home.showMore')}
                  </button>
                </>
              ) : null}
            </div>
            {unifiedRecent.length === 0 ? (
              <p className={styles.emptyLine}>{t('nav.home.noSessionsYet')}</p>
            ) : (
              <ul className={styles.group}>
                {visibleRecent.map((entry) => {
                  if (entry.kind === 'agent') {
                    const { terminal } = entry
                    const tone = herdrTerminalTone(terminal)
                    const stampIso = entry.timestampMs
                      ? new Date(entry.timestampMs).toISOString()
                      : ''
                    const when = stampIso
                      ? formatShortTime(stampIso, undefined, locale)
                      : ''
                    const engineTag = herdrEngineTag(terminal)
                    const meta = [
                      agentDisplayName(engineTag),
                      terminal.machine ?? t('common.channel.local'),
                      herdrAgentStatusLabel(terminal, t),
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
                  const when = formatShortTime(
                    session.updatedAt,
                    undefined,
                    locale,
                  )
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
                              ? t('common.session.main')
                              : session.task || t('common.session.new')}
                          </span>
                          <span className={styles.meta}>
                            {[
                              owner
                                ? `${projectName(owner, locale)} · ${projectTag(owner, locale)}`
                                : undefined,
                              formatStateWord(displayState(session), locale),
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
