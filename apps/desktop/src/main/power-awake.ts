/**
 * Electron-free system-awake policy controller (`prevent-app-suspension`).
 * Holds an idle-sleep blocker while any local Herdr or Project agent is actively
 * working (controlled by `keepAwakeWhileAgentsWork`, default `true`), or while
 * Mobile Bridge is running and `keepAwakeForMobile` is enabled (default `false`).
 * Display sleep and closed-lid sleep remain untouched.
 */

import type { DesktopPreferences } from '../shared/bridge.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../shared/herdr.ts'

export type PowerSaveBlockerLike = {
  start(type: 'prevent-app-suspension'): number
  stop(id: number): void
  isStarted?(id: number): boolean
}

type PowerAwakeState = {
  readonly active: boolean
  readonly blockerId: number | null
  readonly hasLocalWorkingAgent: boolean
  readonly mobileBridgeActive: boolean
  readonly keepAwakeWhileAgentsWork: boolean
  readonly keepAwakeForMobile: boolean
}

export type PowerAwakeController = {
  observeSnapshot(
    snapshot: Pick<HerdrSnapshot, 'connection' | 'terminals'>,
  ): void
  updatePreferences(
    prefs: Pick<
      DesktopPreferences,
      'keepAwakeWhileAgentsWork' | 'keepAwakeForMobile'
    >,
  ): void
  setMobileBridgeActive(active: boolean): void
  getState(): PowerAwakeState
  dispose(): void
}

/**
 * Returns true when `snapshot` has at least one live local Herdr or Project
 * terminal currently in an active working/thinking state. Remote SSH terminals
 * run on their remote host and never hold the local computer awake.
 */
export function hasLocalWorkingHerdrAgent(
  snapshot: Pick<HerdrSnapshot, 'connection' | 'terminals'>,
): boolean {
  if (snapshot.connection !== 'connected') return false
  return snapshot.terminals.some(isLocalWorkingTerminal)
}

function isLocalWorkingTerminal(
  terminal: Pick<HerdrTerminal, 'machine' | 'state' | 'status'>,
): boolean {
  if (terminal.machine !== null || terminal.state !== 'live') return false
  const state = terminal.status?.state
  return state === 'working' || state === 'thinking'
}

export function createPowerAwakeController(
  blocker: PowerSaveBlockerLike,
  initial?: {
    keepAwakeWhileAgentsWork?: boolean
    keepAwakeForMobile?: boolean
    mobileBridgeActive?: boolean
    hasLocalWorkingAgent?: boolean
  },
): PowerAwakeController {
  let keepAwakeWhileAgentsWork = initial?.keepAwakeWhileAgentsWork !== false
  let keepAwakeForMobile = initial?.keepAwakeForMobile === true
  let mobileBridgeActive = initial?.mobileBridgeActive === true
  let hasLocalWorkingAgent = initial?.hasLocalWorkingAgent === true
  let blockerId: number | null = null
  let disposed = false

  const releaseBlocker = () => {
    if (blockerId === null) return
    const id = blockerId
    blockerId = null
    if (blocker.isStarted === undefined || blocker.isStarted(id)) {
      blocker.stop(id)
    }
  }

  const sync = () => {
    if (disposed) {
      releaseBlocker()
      return
    }
    const want =
      (hasLocalWorkingAgent && keepAwakeWhileAgentsWork) ||
      (mobileBridgeActive && keepAwakeForMobile)
    if (want && blockerId === null) {
      blockerId = blocker.start('prevent-app-suspension')
    } else if (!want && blockerId !== null) {
      releaseBlocker()
    }
  }

  sync()

  return {
    observeSnapshot(snapshot) {
      if (disposed) return
      const next = hasLocalWorkingHerdrAgent(snapshot)
      if (next === hasLocalWorkingAgent) return
      hasLocalWorkingAgent = next
      sync()
    },
    updatePreferences(prefs) {
      if (disposed) return
      keepAwakeWhileAgentsWork = prefs.keepAwakeWhileAgentsWork !== false
      keepAwakeForMobile = prefs.keepAwakeForMobile === true
      sync()
    },
    setMobileBridgeActive(active) {
      if (disposed) return
      if (mobileBridgeActive === active) return
      mobileBridgeActive = active
      sync()
    },
    getState() {
      return {
        active: blockerId !== null,
        blockerId,
        hasLocalWorkingAgent,
        mobileBridgeActive,
        keepAwakeWhileAgentsWork,
        keepAwakeForMobile,
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      hasLocalWorkingAgent = false
      mobileBridgeActive = false
      releaseBlocker()
    },
  }
}
