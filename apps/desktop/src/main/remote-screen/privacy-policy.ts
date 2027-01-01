/**
 * Electron-free Privacy Curtain state machine for Vela Remote Screen Control.
 *
 * Safety invariants (verified in Slice 0 Exp 3):
 * 1. Curtain NEVER raises directly; it must pass a 4x4 (16-cell) checkerboard
 *    `SCContentFilter(display:excludingWindows:)` self-proof first (control sees
 *    all cells, excluded capture sees 0 cells), otherwise honestly degrades to `unsupported`.
 * 2. Heartbeat / TTL watchdog: 2s expected heartbeat, 8s TTL auto-teardown.
 * 3. Lock-screen auto-lower: entering lock screen immediately lowers the curtain;
 *    unlocking requires fresh self-proof before raising again.
 * 4. Physical Mac user long-press `Esc` (1.5s) immediately forces teardown.
 */

import type {
  ScreenPrivacyState,
  ScreenPrivacyStatus,
} from '../../shared/screen-protocol.ts'

const PRIVACY_HEARTBEAT_INTERVAL_MS = 2_000
export const PRIVACY_TTL_MS = 8_000
const PRIVACY_CHECKERBOARD_MIN_CELLS = 16

export type ScreenPrivacyLowerReason =
  | 'ttl_expired'
  | 'screen_locked'
  | 'local_escape'
  | 'viewer_requested'
  | 'all_viewers_left'
  | 'disposed'

export type ScreenPrivacySelfProofResult = {
  controlDetectedCells: number
  excludedDetectedCells: number
  totalCells?: number
}

export type ScreenPrivacyPolicy = {
  requestEnable(): {
    allowed: boolean
    state: ScreenPrivacyState
    reason?: string
  }
  completeSelfProof(proof: ScreenPrivacySelfProofResult): {
    passed: boolean
    state: ScreenPrivacyState
    reason?: string
  }
  recordHeartbeat(): boolean
  onHostLocked(): void
  onHostUnlocked(): void
  onLocalEscapeOverride(): void
  syncHostStatus(hostStatus: ScreenPrivacyStatus): ScreenPrivacyStatus
  markUnsupported(reason?: string): void
  requestDisable(reason?: ScreenPrivacyLowerReason): void
  reset(): void
  getStatus(): ScreenPrivacyStatus
  dispose(): void
}

export function createScreenPrivacyPolicy(
  options: {
    ttlMs?: number
    onAutoLower?: (reason: ScreenPrivacyLowerReason) => void
  } = {},
): ScreenPrivacyPolicy {
  const ttlMs = Math.max(100, Math.round(options.ttlMs ?? PRIVACY_TTL_MS))
  let hostTtlMs: number | undefined
  let state: ScreenPrivacyState = 'off'
  let locked = false
  let reason: string | undefined
  let ttlTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  const effectiveTtlMs = (): number =>
    hostTtlMs !== undefined ? Math.min(ttlMs, hostTtlMs) : ttlMs

  const clearTtlTimer = (): void => {
    if (ttlTimer !== null) {
      clearTimeout(ttlTimer)
      ttlTimer = null
    }
  }

  const armTtlTimer = (): void => {
    clearTtlTimer()
    if (disposed || state !== 'on') return
    ttlTimer = setTimeout(() => {
      ttlTimer = null
      if (disposed || state !== 'on') return
      state = 'off'
      reason = 'ttl_expired'
      options.onAutoLower?.('ttl_expired')
    }, effectiveTtlMs())
    ttlTimer.unref?.()
  }

  const lowerIfActive = (lowerReason: ScreenPrivacyLowerReason): void => {
    clearTtlTimer()
    if (state === 'on' || state === 'proving') {
      state = 'off'
      reason = lowerReason
      options.onAutoLower?.(lowerReason)
    }
  }

  return {
    requestEnable() {
      if (disposed) {
        return { allowed: false, state, reason: 'disposed' }
      }
      if (state === 'unsupported') {
        return {
          allowed: false,
          state,
          reason: reason ?? 'self_proof_failed',
        }
      }
      if (locked) {
        return { allowed: false, state: 'off', reason: 'screen_locked' }
      }
      if (state === 'on') {
        armTtlTimer()
        return { allowed: true, state }
      }
      state = 'proving'
      reason = undefined
      return { allowed: true, state }
    },

    completeSelfProof(proof) {
      if (disposed) {
        return { passed: false, state, reason: 'disposed' }
      }
      if (locked) {
        clearTtlTimer()
        state = 'off'
        reason = 'screen_locked'
        return { passed: false, state, reason }
      }
      if (state !== 'proving') {
        return {
          passed: false,
          state,
          reason: 'not_proving',
        }
      }
      const totalCells = proof.totalCells ?? PRIVACY_CHECKERBOARD_MIN_CELLS
      const controlOk =
        Number.isInteger(totalCells) &&
        totalCells >= PRIVACY_CHECKERBOARD_MIN_CELLS &&
        proof.controlDetectedCells === totalCells
      const excludedOk = proof.excludedDetectedCells === 0

      if (!controlOk || !excludedOk) {
        clearTtlTimer()
        state = 'unsupported'
        reason = !controlOk
          ? `checkerboard_control_mismatch:${proof.controlDetectedCells}/${totalCells}`
          : `checkerboard_leaked_into_capture:${proof.excludedDetectedCells}/${totalCells}`
        return { passed: false, state, reason }
      }

      state = 'on'
      reason = undefined
      armTtlTimer()
      return { passed: true, state }
    },

    recordHeartbeat(): boolean {
      if (disposed || state !== 'on') return false
      armTtlTimer()
      return true
    },

    onHostLocked(): void {
      locked = true
      lowerIfActive('screen_locked')
    },

    onHostUnlocked(): void {
      locked = false
      // Never auto-raise after unlock; caller must re-run 4x4 checkerboard self-proof.
      if (state === 'proving' || state === 'on') {
        clearTtlTimer()
        state = 'off'
      }
    },

    onLocalEscapeOverride(): void {
      lowerIfActive('local_escape')
    },

    syncHostStatus(hostStatus: ScreenPrivacyStatus): ScreenPrivacyStatus {
      if (disposed) {
        return {
          state,
          supported: state !== 'unsupported',
          ttlMs: effectiveTtlMs(),
        }
      }
      if (
        typeof hostStatus.ttlMs === 'number' &&
        Number.isFinite(hostStatus.ttlMs) &&
        hostStatus.ttlMs >= 100
      ) {
        hostTtlMs = Math.round(hostStatus.ttlMs)
      }
      const activeTtlMs = effectiveTtlMs()
      if (!hostStatus.supported || hostStatus.state === 'unsupported') {
        clearTtlTimer()
        state = 'unsupported'
        reason = hostStatus.reason ?? 'host_unsupported'
        return { state, supported: false, ttlMs: activeTtlMs, reason }
      }
      // Recover out of `unsupported` whenever a (restarted or live) host explicitly
      // reports `supported: true` with a non-unsupported state.
      if (state === 'unsupported') {
        clearTtlTimer()
        state = 'off'
        reason = undefined
      }
      if (hostStatus.state === 'on') {
        if (!locked) {
          state = 'on'
          reason = undefined
          armTtlTimer()
        }
        return {
          state,
          supported: true,
          ttlMs: activeTtlMs,
          ...(reason ? { reason } : {}),
        }
      }
      if (hostStatus.state === 'proving') {
        if (!locked) {
          clearTtlTimer()
          state = 'proving'
          reason = hostStatus.reason
        }
        return {
          state,
          supported: true,
          ttlMs: activeTtlMs,
          ...(reason ? { reason } : {}),
        }
      }
      // Host reported `off`: always lower from `on`, or lower from `proving` when host
      // gives an explicit reason (e.g. local_escape / ttl_expired / screen_locked / viewer_requested).
      if (
        state === 'on' ||
        (state === 'proving' && Boolean(hostStatus.reason)) ||
        (state === 'off' && hostStatus.reason !== undefined)
      ) {
        clearTtlTimer()
        state = 'off'
        reason = hostStatus.reason
      }
      return {
        state,
        supported: true,
        ttlMs: activeTtlMs,
        ...(reason ? { reason } : {}),
      }
    },

    markUnsupported(unsupportedReason?: string): void {
      clearTtlTimer()
      state = 'unsupported'
      reason = unsupportedReason ?? 'host_unsupported'
    },

    requestDisable(lowerReason = 'viewer_requested'): void {
      lowerIfActive(lowerReason)
    },

    reset(): void {
      clearTtlTimer()
      if (disposed) return
      state = 'off'
      locked = false
      reason = undefined
      hostTtlMs = undefined
    },

    getStatus(): ScreenPrivacyStatus {
      return {
        state,
        supported: state !== 'unsupported',
        ttlMs: effectiveTtlMs(),
        ...(reason ? { reason } : {}),
      }
    },

    dispose(): void {
      disposed = true
      clearTtlTimer()
      if (state === 'on' || state === 'proving') {
        state = 'off'
      }
    },
  }
}

export type PrivacyHeartbeatLoop = {
  sync(active: boolean, ttlMs: number | undefined): void
  stop(): void
}

/**
 * Manages the renew-only privacy curtain heartbeat timer, adapting dynamically
 * to `min(supervisorTtlMs, hostTtlMs)`.
 */
export function createPrivacyHeartbeatLoop(options: {
  onBeat: () => void
}): PrivacyHeartbeatLoop {
  let timer: ReturnType<typeof setInterval> | null = null
  let currentIntervalMs = 0

  const stop = (): void => {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
    currentIntervalMs = 0
  }

  return {
    sync(active: boolean, ttlMs: number | undefined): void {
      if (!active) {
        stop()
        return
      }
      const nextMs = Math.min(
        PRIVACY_HEARTBEAT_INTERVAL_MS,
        Math.max(50, Math.floor((ttlMs ?? PRIVACY_TTL_MS) / 4)),
      )
      if (timer !== null && currentIntervalMs === nextMs) return
      stop()
      currentIntervalMs = nextMs
      timer = setInterval(() => options.onBeat(), nextMs)
      timer.unref?.()
    },
    stop,
  }
}
