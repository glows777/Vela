import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type { SupportedLocale, TranslateFn } from '../../shared/i18n/index.ts'
import { stripUiTurnContract } from '../../shared/intelligent-ui/ui-turn-contract.ts'
import { PROJECT_LABEL_KEY } from '../../shared/projects.ts'
import { countWord, sessionProjectId } from '../format.ts'
import { herdrTerminalTone } from '../herdr/herdr-sidebar-model.ts'
import {
  buildHerdrRunInput,
  herdrEngineDisplayName,
  supportsHerdrBypassPermissions,
} from '../herdr/new-agent-dialog.tsx'
import { LOCAL_MACHINE_VALUE } from '../herdr/new-agent-spaces.ts'
import { classifyHerdrTerminal, pathBasename } from '../herdr/view-helpers.ts'
import type { Snapshot } from '../store.ts'

export const HERDR_PICK_PREFIX = 'herdr:'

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

const HERDR_PLACEHOLDER_KEYS = {
  claude: 'nav.home.herdrTarget.claudePlaceholder',
  agy: 'nav.home.herdrTarget.agyPlaceholder',
  codex: 'nav.home.herdrTarget.codexPlaceholder',
  pi: 'nav.home.herdrTarget.piPlaceholder',
  vela: 'nav.home.herdrTarget.velaPlaceholder',
} as const

export function herdrTargetPlaceholder(agent: string, t: TranslateFn): string {
  const key =
    HERDR_PLACEHOLDER_KEYS[agent as keyof typeof HERDR_PLACEHOLDER_KEYS]
  return key ? t(key) : t('nav.home.herdrTarget.fallbackPlaceholder', { agent })
}

export function homeHeadline(
  itemCount: number,
  needsCount: number,
  t: TranslateFn,
  locale: SupportedLocale,
): string {
  if (itemCount === 0 && needsCount === 0) return t('nav.home.headlineGiveTask')
  if (needsCount === 0) return t('nav.home.headlineAllClear')
  return t('nav.home.headlineNeedsYou', {
    count: needsCount,
    countWord: locale === 'en' ? countWord(needsCount) : String(needsCount),
  })
}

export function homeSummary(
  snapshot: Snapshot,
  t: TranslateFn,
  herdrSnapshot?: HerdrSnapshot,
  projectsV2?: { projectCount: number; workingCount: number },
): string {
  const lark = snapshot.connections.lark
  const legacyRunning = Object.values(snapshot.sessions).filter(
    (session) =>
      !session.archived &&
      session.chatKind !== 'quick' &&
      sessionProjectId(session) !== null &&
      (session.state === 'running' || session.state === 'queued'),
  ).length
  const running = legacyRunning + (projectsV2?.workingCount ?? 0)
  const projectCount = projectsV2
    ? projectsV2.projectCount + snapshot.projects.length
    : snapshot.projects.length
  const herdrLive =
    herdrSnapshot?.connection === 'connected'
      ? herdrSnapshot.terminals.filter(
          (term) =>
            term.state === 'live' &&
            classifyHerdrTerminal(term) === 'agent' &&
            (!projectsV2 || !term.labels[PROJECT_LABEL_KEY]?.trim()),
        ).length
      : 0
  return [
    running > 0
      ? t('nav.home.summarySessionsRunning', { count: running })
      : undefined,
    t('nav.home.summaryProjects', { count: projectCount }),
    herdrLive > 0
      ? t('nav.home.summaryAgentsLive', { count: herdrLive })
      : undefined,
    lark
      ? lark.connected
        ? t('nav.home.summaryLarkOn')
        : t('nav.home.summaryLarkOff')
      : undefined,
  ]
    .filter(Boolean)
    .join(' · ')
}

export function herdrAgentStatusLabel(
  terminal: HerdrTerminal,
  t: TranslateFn,
): string {
  const tone = herdrTerminalTone(terminal)
  if (terminal.status?.state === 'error') return t('common.status.error')
  if (tone === 'waiting') return t('common.status.needsYou')
  if (tone === 'running')
    return terminal.status?.msg || t('common.status.working')
  if (tone === 'unread') return t('common.status.unread')
  return t('common.status.idle')
}

export type HomeHerdrLaunchPayload = {
  agent: string
  text: string
  machine?: string | null
  cwd?: string
  spaceId?: string
  bypassPermissions?: boolean
  worktree?: boolean
  worktreeBaseRef?: string
}

export function buildHomeHerdrLaunch({
  agent,
  text,
  machine = null,
  cwd,
  spaceId,
  bypassPermissions,
  worktree,
  worktreeBaseRef,
}: HomeHerdrLaunchPayload) {
  const trimmedFirst = text.trim()
  const displayFirst = stripUiTurnContract(trimmedFirst)
  const trimmedCwd = cwd?.trim() ?? ''
  const trimmedSpaceId = spaceId?.trim()
  const targetMachine = machine?.trim() || null
  const useWorktree = Boolean(worktree && trimmedCwd)
  const trimmedBaseRef =
    useWorktree && worktreeBaseRef?.trim() && worktreeBaseRef.trim() !== 'HEAD'
      ? worktreeBaseRef.trim()
      : undefined
  const includeBypass =
    supportsHerdrBypassPermissions(agent) && bypassPermissions !== undefined
  const engineLabel = herdrEngineDisplayName(agent)
  return {
    intent: {
      agent,
      machine: targetMachine,
      ...(trimmedCwd ? { folder: trimmedCwd } : {}),
      ...(trimmedFirst ? { firstMessage: trimmedFirst } : {}),
      ...(trimmedSpaceId && !trimmedSpaceId.startsWith('folder:')
        ? { spaceId: trimmedSpaceId }
        : {}),
      ...(includeBypass ? { bypassPermissions } : {}),
      ...(useWorktree ? { worktree: true } : {}),
      ...(trimmedBaseRef ? { worktreeBaseRef: trimmedBaseRef } : {}),
    },
    input: buildHerdrRunInput({
      machine: targetMachine ?? LOCAL_MACHINE_VALUE,
      agent,
      folder: trimmedCwd,
      name: '',
      firstMessage: trimmedFirst,
      ...(trimmedSpaceId ? { spaceId: trimmedSpaceId } : {}),
      ...(includeBypass ? { bypassPermissions } : {}),
      ...(useWorktree ? { worktree: true } : {}),
      ...(trimmedBaseRef ? { worktreeBaseRef: trimmedBaseRef } : {}),
    }),
    engineLabel,
    title: (trimmedCwd ? pathBasename(trimmedCwd) : '') || engineLabel,
    cwd: trimmedCwd,
    machine: targetMachine,
    ...(displayFirst ? { firstMessage: displayFirst } : {}),
    isShell: agent === 'zsh',
  }
}
