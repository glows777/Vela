/**
 * Pure model, storage, and launch-request builders for the Fast Keyboard `Cmd+N`
 * Launcher (`hdncPicker`), shared between `FastAgentLauncher`, `App` 1-keystroke
 * default-engine direct launch, and unit tests.
 */

import type { HerdrSnapshot } from '../../shared/herdr.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import {
  buildHerdrRunInput,
  herdrEngineDisplayName,
  supportsHerdrBypassPermissions,
} from './new-agent-dialog.tsx'
import {
  collectNewAgentSpaces,
  LOCAL_MACHINE_VALUE,
  resolveInitialSpaceSelection,
} from './new-agent-spaces.ts'
import type { HerdrLaunchRequest } from './use-herdr-launch.ts'
import { pathBasename } from './view-helpers.ts'

export const FAST_LAUNCHER_LAST_ENGINE_KEY = 'vela:herdr-last-engine'
const TEMPLATE_PREFIX = 'template:'

export type FastLauncherSpace = ReturnType<typeof collectNewAgentSpaces>[number]

export type FastLauncherRow = {
  value: string
  label: string
  detail?: string
  engine: string
  isShell?: boolean
  dividerBefore?: boolean
}

export const BUILTIN_FAST_LAUNCHER_AGENTS: ReadonlyArray<{
  value: string
  label: string
  engine: string
  isShell?: boolean
}> = [
  { value: 'claude', label: 'Claude Code', engine: 'claude' },
  { value: 'agy', label: 'Antigravity', engine: 'agy' },
  { value: 'codex', label: 'Codex', engine: 'codex' },
  { value: 'pi', label: 'pi', engine: 'pi' },
  { value: 'vela', label: 'Vela CLI', engine: 'vela' },
  { value: 'zsh', label: 'Terminal shell', engine: 'zsh', isShell: true },
]

export function loadLastFastLauncherEngine(): string {
  if (typeof localStorage === 'undefined') return 'claude'
  try {
    const saved = localStorage.getItem(FAST_LAUNCHER_LAST_ENGINE_KEY)?.trim()
    return saved || 'claude'
  } catch {
    return 'claude'
  }
}

export function saveLastFastLauncherEngine(agent: string): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(FAST_LAUNCHER_LAST_ENGINE_KEY, agent)
  } catch {
    // Ignore storage quota/security errors.
  }
}

/** Builds the ordered launcher rows: built-in AI engines, configured templates, then Terminal shell. */
export function buildFastLauncherRows(
  snapshot: HerdrSnapshot,
  t: TranslateFn,
): FastLauncherRow[] {
  const aiRows: FastLauncherRow[] = BUILTIN_FAST_LAUNCHER_AGENTS.filter(
    (item) => !item.isShell,
  ).map((item) => ({
    value: item.value,
    label: item.label,
    engine: item.engine,
  }))
  const templateRows: FastLauncherRow[] = snapshot.templates
    .filter((tpl) => !tpl.error && tpl.name.trim().length > 0)
    .map((tpl) => ({
      value: `${TEMPLATE_PREFIX}${tpl.name}`,
      label: tpl.name,
      detail: tpl.description || undefined,
      engine: tpl.name,
    }))
  const shellRow: FastLauncherRow = {
    value: 'zsh',
    label: t('herdr.newAgent.engine.zsh'),
    engine: 'zsh',
    isShell: true,
    dividerBefore: aiRows.length + templateRows.length > 0,
  }
  return [...aiRows, ...templateRows, shellRow]
}

export function stepSpaceIndex(
  current: number,
  total: number,
  delta: -1 | 1,
): number {
  if (total <= 1) return 0
  return (((current + delta) % total) + total) % total
}

/** Supports Git worktrees on both local and remote SSH spaces with a known folder. */
export function canUseFastLauncherWorktree(
  space: FastLauncherSpace | undefined,
): boolean {
  return Boolean(space?.folder?.trim())
}

/** Resolves the default target space & launch request for direct `Cmd+N` or Fast Launcher selection. */
export function buildFastLauncherRequest({
  agent,
  space,
  worktree = false,
  worktreeBaseRef,
  bypassPermissions,
}: {
  agent: string
  space?: FastLauncherSpace
  worktree?: boolean
  worktreeBaseRef?: string
  bypassPermissions?: boolean
}): HerdrLaunchRequest {
  const machine = space?.machine ?? null
  const folder = space?.folder?.trim() ?? ''
  const spaceId = space?.realSpaceId
  const useWorktree = Boolean(worktree && canUseFastLauncherWorktree(space))
  const trimmedBaseRef =
    useWorktree && worktreeBaseRef?.trim() && worktreeBaseRef.trim() !== 'HEAD'
      ? worktreeBaseRef.trim()
      : undefined
  const isShell = agent === 'zsh'
  const engineLabel = herdrEngineDisplayName(agent)
  const title =
    space?.name || (folder ? pathBasename(folder) : '') || engineLabel
  const targetMachine = machine ?? LOCAL_MACHINE_VALUE
  const includeBypass =
    supportsHerdrBypassPermissions(agent) && bypassPermissions !== undefined

  const intent = {
    agent,
    machine,
    ...(folder ? { folder } : {}),
    ...(spaceId && !spaceId.startsWith('folder:') ? { spaceId } : {}),
    ...(includeBypass ? { bypassPermissions } : {}),
    ...(useWorktree ? { worktree: true } : {}),
    ...(trimmedBaseRef ? { worktreeBaseRef: trimmedBaseRef } : {}),
  }
  const input = buildHerdrRunInput({
    machine: targetMachine,
    agent,
    folder,
    name: '',
    firstMessage: '',
    ...(spaceId ? { spaceId } : {}),
    ...(includeBypass ? { bypassPermissions } : {}),
    ...(useWorktree ? { worktree: true } : {}),
    ...(trimmedBaseRef ? { worktreeBaseRef: trimmedBaseRef } : {}),
  })
  return {
    intent,
    input,
    engineLabel,
    title,
    cwd: folder,
    machine,
    isShell,
  }
}

/** Resolves the active space for 1-keystroke default-engine launch (`HerdrSettings.defaultAgent`). */
export function resolveDefaultDirectLaunchRequest(options: {
  snapshot: HerdrSnapshot
  defaultAgent: string | null | undefined
  activeAgentAddress?: string
  bypassPermissions?: boolean
  t: TranslateFn
}): HerdrLaunchRequest | null {
  const agent = options.defaultAgent?.trim()
  if (!agent || options.snapshot.connection !== 'connected') return null
  const rows = buildFastLauncherRows(options.snapshot, options.t)
  if (!rows.some((row) => row.value === agent)) return null
  const spaces = collectNewAgentSpaces(options.snapshot, options.t)
  const initial = resolveInitialSpaceSelection({
    snapshot: options.snapshot,
    spaces,
    activeAgentAddress: options.activeAgentAddress,
  })
  const space =
    spaces.find((item) => item.key === initial.spaceKey) ?? spaces[0]
  return buildFastLauncherRequest({
    agent,
    space,
    bypassPermissions: options.bypassPermissions,
  })
}
