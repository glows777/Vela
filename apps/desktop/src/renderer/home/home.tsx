import { useEffect, useMemo, useRef, useState } from 'react'
import velaPortraitUrl from '../../assets/vela-rest.webp'
import { workerChoice } from '../../shared/engine.ts'
import type {
  HerdrPermissionTier,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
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
  larkStartHint,
  needsYou,
  projectName,
  projectTag,
  recentSessions,
} from '../format.ts'
import { HerdrLazyPermissionChip } from '../herdr/herdr-permission-chip.tsx'
import { useHerdrSettings } from '../herdr/herdr-settings-store.ts'
import {
  herdrActiveAgents,
  herdrNeedsYou,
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
  HomeHerdrNeedsRow,
  HomeHerdrRecentRow,
  HomeLegacyNeedsRow,
  HomeLegacyRecentRow,
} from './home-feed-rows.tsx'
import {
  HERDR_HOME_TARGETS,
  HERDR_PICK_PREFIX,
  type HomeHerdrLaunchPayload,
  herdrTargetPlaceholder,
  homeHeadline,
  homeSummary,
} from './home-helpers.ts'
import {
  buildProjectV2HomeTargetOptions,
  HomeProjectsV2NeedsItems,
  HomeProjectV2RecentRow,
  type HomeProjectV2ThreadEntry,
  PROJECT_V2_PICK_PREFIX,
  sendHomeProjectV2Message,
  useHomeProjectsV2,
} from './home-projects-v2.tsx'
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
  projectsV2Enabled = false,
  focusSignal,
  onOpenProject,
  onOpenProjectV2,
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
  projectsV2Enabled?: boolean
  focusSignal: number
  onOpenProject: (projectId: string, sessionId?: string) => void
  onOpenProjectV2?: (slug: string, threadId?: string) => void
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
  const projectsV2Home = useHomeProjectsV2(projectsV2Enabled, herdrSnapshot)
  const totalNeedsCount =
    needs.length +
    herdrNeeds.length +
    projectsV2Home.waitingThreads.length +
    projectsV2Home.pendingP2P.length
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
      | {
          kind: 'project-v2'
          key: string
          timestampMs: number
          entry: HomeProjectV2ThreadEntry
        }
    const entries: FeedEntry[] = recent.map((session) => ({
      kind: 'session',
      key: `session:${session.sessionId}`,
      timestampMs: Date.parse(session.updatedAt) || 0,
      session,
    }))
    if (projectsV2Enabled) {
      for (const entry of projectsV2Home.activeThreads) {
        entries.push({
          kind: 'project-v2',
          key: `pv2:${entry.project.slug}:${entry.thread.id}`,
          timestampMs: entry.timestampMs,
          entry,
        })
      }
    }
    if (herdrConnected) {
      for (const terminal of herdrActive) {
        entries.push({
          kind: 'agent',
          key: `agent:${terminal.address}`,
          timestampMs: terminal.status_ms ?? terminal.created_ms,
          terminal,
        })
      }
    }
    if (herdrConnected || projectsV2Enabled) {
      entries.sort((a, b) => b.timestampMs - a.timestampMs)
    }
    return entries
  }, [
    recent,
    projectsV2Enabled,
    projectsV2Home.activeThreads,
    herdrConnected,
    herdrActive,
  ])
  const visibleRecent = showAllRecent
    ? unifiedRecent
    : unifiedRecent.slice(0, RECENT_INITIAL_LIMIT)

  const fallbackPick = useMemo(() => {
    if (snapshot.ready) {
      const legacyPick = defaultHomePick(snapshot)
      if (legacyPick) return legacyPick
    }
    if (projectsV2Enabled && projectsV2Home.projects.length > 0) {
      return `${PROJECT_V2_PICK_PREFIX}${projectsV2Home.projects[0]!.slug}`
    }
    if (projectsV2Enabled && herdrConnected) {
      return HERDR_HOME_TARGETS[0]!.value
    }
    return ''
  }, [snapshot, projectsV2Enabled, projectsV2Home.projects, herdrConnected])

  const [picked, setPicked] = useState(() => resumePick ?? fallbackPick)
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
    if (picked || !fallbackPick) return
    setPicked(fallbackPick)
  }, [picked, fallbackPick])

  const effectivePick = picked || fallbackPick
  const isHerdrTarget =
    herdrConnected && effectivePick.startsWith(HERDR_PICK_PREFIX)
  const herdrTargetAgent = isHerdrTarget
    ? effectivePick.slice(HERDR_PICK_PREFIX.length)
    : undefined
  const isProjectV2Target =
    projectsV2Enabled && effectivePick.startsWith(PROJECT_V2_PICK_PREFIX)
  const projectV2Target = isProjectV2Target
    ? (projectsV2Home.projects.find(
        (item) =>
          item.slug === effectivePick.slice(PROJECT_V2_PICK_PREFIX.length),
      ) ?? projectsV2Home.projects[0])
    : undefined
  const project =
    isHerdrTarget || isProjectV2Target
      ? undefined
      : (snapshot.projects.find((item) => item.id === effectivePick) ??
        snapshot.projects[0])
  const activePick = isHerdrTarget
    ? effectivePick
    : projectV2Target
      ? `${PROJECT_V2_PICK_PREFIX}${projectV2Target.slug}`
      : (project?.id ?? '')
  const activePickRef = useRef(activePick)
  activePickRef.current = activePick
  const isLarkTarget = project?.channel === 'lark'
  const slashCommands = useMemo(
    () =>
      isHerdrTarget || projectV2Target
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
    [isHerdrTarget, projectV2Target, isLarkTarget, locale, t],
  )
  const defaults = project ? workerChoice(project) : { driver: 'vela' as const }
  const draft = useEngineDraft(activePick, defaults)
  const setup =
    isHerdrTarget || projectV2Target
      ? undefined
      : standaloneEngineSetup(
          snapshot.settings?.setup.required,
          draft.value,
          modelTriggerRef,
        )
  const targetOptions = useMemo(() => {
    const legacyOpts = snapshot.projects.map((item) => ({
      value: item.id,
      label: `${projectName(item, locale)} · ${projectTag(item, locale)}`,
    }))
    const v2Opts = projectsV2Enabled
      ? buildProjectV2HomeTargetOptions(
          projectsV2Home.projects,
          NEW_PROJECT_PICK,
          t('nav.home.newProjectOption'),
          onNewProject,
        )
      : []
    const projectOpts =
      legacyOpts.length > 0 || v2Opts.length > 0
        ? [...v2Opts, ...legacyOpts]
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
  }, [
    snapshot.projects,
    projectsV2Enabled,
    projectsV2Home.projects,
    onNewProject,
    herdrConnected,
    onNewAgent,
    locale,
    t,
  ])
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
  const composerLabel = projectV2Target
    ? t('projects.v2.main.composerPlaceholder')
    : (herdrPlaceholder ?? t('nav.home.composerLabel'))
  const composerHint = herdrTargetAgent
    ? t(
        herdrWorktree?.worktree
          ? 'nav.home.herdrStartHintWorktree'
          : 'nav.home.herdrStartHint',
        { name: herdrTargetName },
      )
    : projectV2Target
      ? t('projects.v2.main.startHint')
      : project?.channel === 'lark'
        ? larkStartHint(projectName(project, locale), locale)
        : (setup?.hint ??
          (!project ? t('nav.home.createProjectHint') : undefined))

  const workingV2Count = projectsV2Home.activeThreads.filter(
    (entry) => entry.effectiveStatus === 'working',
  ).length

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
                  projectsV2Home.projects.length +
                  herdrActive.length +
                  herdrNeeds.length +
                  projectsV2Home.activeThreads.length,
                totalNeedsCount,
                t,
                locale,
              )}
            </h1>
            <p className={styles.heroMeta}>
              {homeSummary(
                snapshot,
                t,
                herdrSnapshot,
                projectsV2Enabled
                  ? {
                      projectCount: projectsV2Home.projects.length,
                      workingCount: workingV2Count,
                    }
                  : undefined,
              )}
            </p>
          </header>

          <section className={styles.dock} aria-labelledby="start">
            <div className={styles.dockInner}>
              <h2 id="start" className={styles.visuallyHidden}>
                {t('nav.home.startSession')}
              </h2>
              <Composer
                label={composerLabel}
                draftKey={`home:${activePick}`}
                focusSignal={focusSignal}
                hint={composerHint}
                slashCommands={slashCommands}
                onSlashCommand={
                  isHerdrTarget || projectV2Target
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
                    onAttachFiles={
                      isHerdrTarget || projectV2Target ? undefined : pickFiles
                    }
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
                    engine={
                      isHerdrTarget || projectV2Target ? undefined : draft.value
                    }
                    sessionId={
                      project?.channel === 'lark'
                        ? project.sessionId
                        : project?.hubSessionId
                    }
                    onEngineChange={
                      isHerdrTarget || projectV2Target ? undefined : draft.set
                    }
                    environment={project?.location?.environment}
                    modelTriggerRef={modelTriggerRef}
                    thinkingTriggerRef={thinkingTriggerRef}
                  />
                )}
                onSend={async (text, attachments, isCurrent) => {
                  setLaunchError('')
                  if (projectV2Target) {
                    try {
                      const sent = await sendHomeProjectV2Message(
                        projectV2Target,
                        text,
                        herdrSnapshot,
                      )
                      if (sent && isCurrent()) {
                        onOpenProjectV2?.(projectV2Target.slug)
                      }
                      return sent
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
                {projectsV2Enabled ? (
                  <HomeProjectsV2NeedsItems
                    waitingThreads={projectsV2Home.waitingThreads}
                    pendingP2P={projectsV2Home.pendingP2P}
                    projectNameBySlug={projectsV2Home.projectNameBySlug}
                    onOpenProjectV2={onOpenProjectV2}
                  />
                ) : null}
                {needs.map((session) => (
                  <HomeLegacyNeedsRow
                    key={session.sessionId}
                    snapshot={snapshot}
                    session={session}
                    onOpenSession={onOpenSession}
                  />
                ))}
                {herdrNeeds.map((terminal) => (
                  <HomeHerdrNeedsRow
                    key={`herdr:${terminal.address}`}
                    terminal={terminal}
                    herdrSnapshot={herdrSnapshot}
                    onOpenAgent={onOpenAgent}
                  />
                ))}
              </ul>
            )}
          </section>

          <section className={styles.section} aria-labelledby="recent">
            <div className={styles.sectionBar}>
              <h2 id="recent" className={styles.label}>
                {herdrConnected || projectsV2Enabled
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
                  if (entry.kind === 'project-v2') {
                    return (
                      <HomeProjectV2RecentRow
                        key={entry.key}
                        entry={entry.entry}
                        onOpenProjectV2={onOpenProjectV2}
                      />
                    )
                  }
                  if (entry.kind === 'agent') {
                    return (
                      <HomeHerdrRecentRow
                        key={entry.key}
                        terminal={entry.terminal}
                        timestampMs={entry.timestampMs}
                        herdrSnapshot={herdrSnapshot}
                        onOpenAgent={onOpenAgent}
                      />
                    )
                  }
                  return (
                    <HomeLegacyRecentRow
                      key={entry.key}
                      snapshot={snapshot}
                      session={entry.session}
                      onOpenSession={onOpenSession}
                    />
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
