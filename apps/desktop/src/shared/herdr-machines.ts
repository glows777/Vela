/** Serializable Herdr machine, space-rename, and notification-preference types. */

import type { InferModelMap } from './protocol/contract.ts'
import type { HERDR_CORE_MODELS } from './protocol/herdr-core-contract.ts'

type M = InferModelMap<typeof HERDR_CORE_MODELS>

export type HerdrMachineAddInput = M['HerdrMachineAddInput']
export type HerdrMachineRenameInput = M['HerdrMachineRenameInput']
export type HerdrSpaceRenameInput = M['HerdrSpaceRenameInput']

type HerdrAgyHostContextHookState =
  | 'absent'
  | 'installed'
  | 'outdated'
  | 'unmanaged'

export type HerdrAgyHostContextHookAction = 'install' | 'update' | 'remove'

export type HerdrAgyHostContextHookStatus = {
  state: HerdrAgyHostContextHookState
  path: string
  pluginVersion: string
  installedVersion: string | null
  detail?: string
}

export type HerdrAgyHostContextHookResult = {
  ok: boolean
  status: HerdrAgyHostContextHookStatus
  error?: string
}

export type HerdrSettings = Omit<M['HerdrSettings'], 'injectHostContext'> & {
  /** Opt-in (default false): pass Vela Desktop host context to new Claude/Codex/pi/Vela launches. */
  injectHostContext: boolean
}

export const DEFAULT_HERDR_SETTINGS: HerdrSettings = {
  suppressWhenHerdrFrontmost: true,
  bypassPermissionsByDefault: false,
  injectHostContext: false,
  notifyOnTurnComplete: true,
  autoSleepMinutes: 0,
  autoRetryTransport: true,
  defaultAgent: null,
  mutedTerminals: [],
  mutedSpaces: [],
}
