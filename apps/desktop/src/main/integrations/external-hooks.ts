/**
 * Unified Electron-free engine hooks integration manager combining:
 * - Antigravity (`agy`) conditional `vela-desktop-host` plugin (`v1.2.0`,
 *   Host Context on `SessionStart` + gated `vela.session` binding on
 *   `SessionStart` / `PreInvocation`).
 * - Optional external-terminal telemetry hooks (`# vela-herdr-hook`) for
 *   Claude Code (`~/.claude/settings.json`) and Codex CLI (`~/.codex/hooks.json`),
 *   reusing `@glows777/vela/internal/cli/setup-hooks` as the single source of truth.
 */

import {
  applyHerdrHookTarget,
  type HerdrHookAction,
  type HerdrHookTargetId,
  type HerdrHookTargetStatus,
  inspectHerdrHooks,
} from '@glows777/vela/internal/cli/setup-hooks'
import type {
  HerdrAgyHostContextHookAction,
  HerdrAgyHostContextHookStatus,
} from '../../shared/herdr-machines.ts'
import {
  getAgyHostContextHookStatus,
  manageAgyHostContextHook,
} from '../herdr/adapters/agy/host-context-hook.ts'

export type DesktopEngineHookId = 'agy' | HerdrHookTargetId
export type DesktopEngineHookAction = 'install' | 'update' | 'remove'

const VALID_HOOK_ACTIONS = new Set<DesktopEngineHookAction>([
  'install',
  'update',
  'remove',
])

type DesktopExternalHookItem = {
  id: HerdrHookTargetId
  title: string
  path: string
  state: HerdrHookTargetStatus['state']
  diff: string
  actions: DesktopEngineHookAction[]
  error?: string
}

export type DesktopEngineHooksSnapshot = {
  agy: HerdrAgyHostContextHookStatus
  external: DesktopExternalHookItem[]
  hasOutdatedManaged: boolean
}

export type DesktopEngineHookManageResult = {
  ok: boolean
  id: DesktopEngineHookId
  action: DesktopEngineHookAction
  snapshot: DesktopEngineHooksSnapshot
  error?: string
}

export type DesktopEngineHooksOptions = {
  home?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  claudeSettingsPath?: string
  codexHooksPath?: string
}

function externalActionsFor(
  state: HerdrHookTargetStatus['state'],
): DesktopEngineHookAction[] {
  switch (state) {
    case 'absent':
      return ['install']
    case 'installed':
      return ['remove']
    case 'outdated':
      return ['update', 'remove']
    case 'invalid_json':
      return []
  }
}

function toExternalItem(raw: HerdrHookTargetStatus): DesktopExternalHookItem {
  return {
    id: raw.id,
    title: raw.label,
    path: raw.path,
    state: raw.state,
    diff: raw.diff,
    actions: externalActionsFor(raw.state),
    ...(raw.error ? { error: raw.error } : {}),
  }
}

function resolveHomeDir(
  options?: DesktopEngineHooksOptions,
): string | undefined {
  return (
    options?.home?.trim() ||
    options?.env?.HOME?.trim() ||
    options?.env?.USERPROFILE?.trim() ||
    undefined
  )
}

/**
 * Pure read-only `< 5ms` inspection of the Antigravity host-context plugin and
 * external Claude Code / Codex CLI Herdr telemetry hooks.
 */
export function inspectDesktopEngineHooks(
  options?: DesktopEngineHooksOptions,
): DesktopEngineHooksSnapshot {
  const homeDir = resolveHomeDir(options)
  const agy = getAgyHostContextHookStatus({
    home: homeDir,
    env: options?.env,
    platform: options?.platform,
  })
  const external = inspectHerdrHooks({
    homeDir,
    claudeSettingsPath: options?.claudeSettingsPath,
    codexHooksPath: options?.codexHooksPath,
  }).map(toExternalItem)
  const hasOutdatedManaged =
    agy.state === 'outdated' ||
    external.some((item) => item.state === 'outdated')
  return { agy, external, hasOutdatedManaged }
}

/**
 * Installs, updates, or removes a single managed engine hook (`agy`, `claude`,
 * or `codex`) and returns the refreshed snapshot.
 */
export function manageDesktopEngineHook(
  id: DesktopEngineHookId,
  action: DesktopEngineHookAction,
  options?: DesktopEngineHooksOptions,
): DesktopEngineHookManageResult {
  if (!VALID_HOOK_ACTIONS.has(action)) {
    throw new TypeError(`Unknown Desktop engine hook action: ${String(action)}`)
  }
  const homeDir = resolveHomeDir(options)
  if (id === 'agy') {
    const res = manageAgyHostContextHook(
      action as HerdrAgyHostContextHookAction,
      {
        home: homeDir,
        env: options?.env,
        platform: options?.platform,
      },
    )
    return {
      ok: res.ok,
      id,
      action,
      snapshot: inspectDesktopEngineHooks(options),
      ...(res.error ? { error: res.error } : {}),
    }
  }
  if (id === 'claude' || id === 'codex') {
    const res = applyHerdrHookTarget(id, action as HerdrHookAction, {
      homeDir,
      claudeSettingsPath: options?.claudeSettingsPath,
      codexHooksPath: options?.codexHooksPath,
    })
    return {
      ok: res.ok,
      id,
      action,
      snapshot: inspectDesktopEngineHooks(options),
      ...(res.error ? { error: res.error } : {}),
    }
  }
  throw new TypeError(`Unknown Desktop engine hook id: ${String(id)}`)
}
