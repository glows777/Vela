import { useEffect, useMemo, useRef, useState } from 'react'
import velaPortraitUrl from '../../assets/vela-rest.webp'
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
import { HerdrLazyPermissionChip } from '../conversation-chrome/permission-chip.tsx'
import type { DesktopSnapshot } from '../desktop-store.ts'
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
import { projectRecordKey } from '../projects/projects-store.ts'
import { Select } from '../ui/select.tsx'
import { formatCompactTokens } from '../usage/usage-format.ts'
import { useUsageTodayTokens } from '../usage/usage-today-store.ts'
import { HomeHerdrNeedsRow, HomeHerdrRecentRow } from './home-feed-rows.tsx'
import {
  HERDR_HOME_TARGETS,
  HERDR_PICK_PREFIX,
  type HomeHerdrLaunchPayload,
  herdrTargetPlaceholder,
  homeHeadline,
  homeSummary,
} from './home-helpers.ts'
import {
  buildProjectHomeTargetOptions,
  HomeProjectRecentRow,
  HomeProjectsNeedsItems,
  type HomeProjectThreadEntry,
  PROJECT_PICK_PREFIX,
  sendHomeProjectMessage,
  useHomeProjects,
} from './home-projects.tsx'
import { styles } from './home-styles.ts'

export { HERDR_HOME_TARGETS }

/** Vela's head from the resting portrait, hair down past the eyes. */
const PORTRAIT_CROP = { x: 0.24, y: 0.33, width: 0.52, height: 0.31 }

const NEW_PROJECT_PICK = '__new_project__'
const NEW_AGENT_PICK = '__new_agent__'
const RECENT_INITIAL_LIMIT = 8

/** Single-core Desktop workbench: display summary, attention & active feeds above, composer dock below. */
export function Home({
  snapshot,
  herdrSnapshot,
  focusSignal,
  onOpenUsage,
  onOpenProject,
  onOpenAgent,
  onNewProject,
  onNewAgent,
  onLaunchHerdrAgent,
}: {
  snapshot: DesktopSnapshot
  herdrSnapshot?: HerdrSnapshot
  focusSignal: number
  onOpenUsage?: () => void
  onOpenProject?: (slug: string, threadId?: string) => void
  onOpenAgent?: (address: string) => void
  onNewProject?: () => void
  onNewAgent?: (prefill?: NewAgentPrefill) => void
  onLaunchHerdrAgent?: (input: HomeHerdrLaunchPayload) => Promise<boolean>
}) {
  const { locale, t } = useI18n()
  const usageTodayTokens = useUsageTodayTokens()
  const herdrConnected = herdrSnapshot?.connection === 'connected'
  const herdrNeeds = useMemo(
    () => (herdrSnapshot ? herdrNeedsYou(herdrSnapshot) : []),
    [herdrSnapshot],
  )
  const herdrActive = useMemo(
    () => (herdrSnapshot ? herdrActiveAgents(herdrSnapshot) : []),
    [herdrSnapshot],
  )
  const projectsHome = useHomeProjects(true, herdrSnapshot)
  const totalNeedsCount =
    herdrNeeds.length +
    projectsHome.waitingThreads.length +
    projectsHome.pendingProposals.length +
    projectsHome.pendingP2P.length
  const [showAllRecent, setShowAllRecent] = useState(false)
  const unifiedRecent = useMemo(() => {
    type FeedEntry =
      | {
          kind: 'agent'
          key: string
          timestampMs: number
          terminal: HerdrTerminal
        }
      | {
          kind: 'project'
          key: string
          timestampMs: number
          entry: HomeProjectThreadEntry
        }
    const entries: FeedEntry[] = projectsHome.activeThreads.map((entry) => ({
      kind: 'project',
      key: `proj:${entry.projectKey}:${entry.thread.id}`,
      timestampMs: entry.timestampMs,
      entry,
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
    }
    entries.sort((a, b) => b.timestampMs - a.timestampMs)
    return entries
  }, [projectsHome.activeThreads, herdrConnected, herdrActive])
  const visibleRecent = showAllRecent
    ? unifiedRecent
    : unifiedRecent.slice(0, RECENT_INITIAL_LIMIT)

  const fallbackPick = useMemo(() => {
    if (projectsHome.projects.length > 0) {
      return `${PROJECT_PICK_PREFIX}${projectRecordKey(projectsHome.projects[0]!)}`
    }
    if (herdrConnected) {
      return HERDR_HOME_TARGETS[0]!.value
    }
    return ''
  }, [projectsHome.projects, herdrConnected])

  const [picked, setPicked] = useState(() => fallbackPick)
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
  const isProjectTarget = effectivePick.startsWith(PROJECT_PICK_PREFIX)
  const projectTarget = isProjectTarget
    ? (projectsHome.projects.find(
        (item) =>
          projectRecordKey(item) ===
          effectivePick.slice(PROJECT_PICK_PREFIX.length),
      ) ?? projectsHome.projects[0])
    : undefined
  const activePick = isHerdrTarget
    ? effectivePick
    : projectTarget
      ? `${PROJECT_PICK_PREFIX}${projectRecordKey(projectTarget)}`
      : ''
  const activePickRef = useRef(activePick)
  activePickRef.current = activePick

  const slashCommands = useMemo(
    () => [
      {
        ...UI_SLASH_COMMAND,
        description: t('chat.slash.desc.ui'),
        argumentHint: t('chat.slash.arg.request'),
      },
    ],
    [t],
  )

  const targetOptions = useMemo(() => {
    const projectTargetOpts = buildProjectHomeTargetOptions(
      projectsHome.projects,
      NEW_PROJECT_PICK,
      t('nav.home.newProjectOption'),
      onNewProject,
      projectsHome.remoteHosts,
    )
    const projectOpts =
      projectTargetOpts.length > 0
        ? projectTargetOpts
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
    projectsHome.projects,
    projectsHome.remoteHosts,
    onNewProject,
    herdrConnected,
    onNewAgent,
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
  const composerLabel = projectTarget
    ? t('projects.main.composerPlaceholder')
    : (herdrPlaceholder ?? t('nav.home.composerLabel'))
  const composerHint = herdrTargetAgent
    ? t(
        herdrWorktree?.worktree
          ? 'nav.home.herdrStartHintWorktree'
          : 'nav.home.herdrStartHint',
        { name: herdrTargetName },
      )
    : projectTarget
      ? t('projects.main.startHint')
      : t('nav.home.createProjectHint')

  const workingProjectsCount = projectsHome.activeThreads.filter(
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
                projectsHome.projects.length +
                  herdrActive.length +
                  herdrNeeds.length +
                  projectsHome.activeThreads.length,
                totalNeedsCount,
                t,
                locale,
              )}
            </h1>
            <p className={styles.heroMeta}>
              {homeSummary(t, herdrSnapshot, {
                projectCount: projectsHome.projects.length,
                workingCount: workingProjectsCount,
              })}
              {onOpenUsage && usageTodayTokens && usageTodayTokens > 0 ? (
                <>
                  {' · '}
                  <button
                    type="button"
                    className="border-0 bg-transparent p-0 text-inherit tabular-nums cursor-default transition-[color] duration-[120ms] ease-standard hover:text-ink hover:underline underline-offset-2"
                    data-home-usage-link="true"
                    onClick={onOpenUsage}
                  >
                    {t('nav.home.usageToday', {
                      tokens: formatCompactTokens(usageTodayTokens),
                    })}
                  </button>
                </>
              ) : null}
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
                renderToolbar={({ slashOpen, toggleSlash }) => (
                  <ComposerControls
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
                  />
                )}
                onSend={async (text, _attachments, isCurrent) => {
                  setLaunchError('')
                  if (projectTarget) {
                    try {
                      const sent = await sendHomeProjectMessage(
                        projectTarget,
                        text,
                        herdrSnapshot,
                      )
                      if (sent && isCurrent()) {
                        onOpenProject?.(projectRecordKey(projectTarget))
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
                  onNewProject?.()
                  return false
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
                <HomeProjectsNeedsItems
                  waitingThreads={projectsHome.waitingThreads}
                  pendingProposals={projectsHome.pendingProposals}
                  pendingP2P={projectsHome.pendingP2P}
                  projectNameByKey={projectsHome.projectNameByKey}
                  onOpenProject={onOpenProject}
                />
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
                {t('nav.home.activeAndRecent')}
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
                  if (entry.kind === 'project') {
                    return (
                      <HomeProjectRecentRow
                        key={entry.key}
                        entry={entry.entry}
                        onOpenProject={onOpenProject}
                      />
                    )
                  }
                  return (
                    <HomeHerdrRecentRow
                      key={entry.key}
                      terminal={entry.terminal}
                      timestampMs={entry.timestampMs}
                      herdrSnapshot={herdrSnapshot}
                      onOpenAgent={onOpenAgent}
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
