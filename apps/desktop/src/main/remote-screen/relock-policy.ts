/**
 * Electron-free auto-relock state machine for Vela Remote Screen Control.
 *
 * Adapted from MIT-licensed `screen-relock.ts`:
 * - Default policy: re-lock when the last remote viewer disconnects ONLY if
 *   this session unlocked the host via remote control AND the setting is enabled.
 * - Reconnects during a grace window or explicit cancellation leave zero stale state.
 */

type ScreenRelockSnapshot = {
  enabled: boolean
  unlockedByRemote: boolean
  armed: boolean
  activeViewers: number
  pendingRelock: boolean
}

export type ScreenRelockPolicy = {
  onViewerJoined(): void
  onViewerLeft(): void
  onRemoteUnlocked(): void
  onHostLocked(): void
  setEnabled(enabled: boolean): void
  cancel(): void
  getSnapshot(): ScreenRelockSnapshot
  dispose(): void
}

/**
 * Reads `settings.screen.relockWhenPhoneLeaves` safely.
 * Anything other than an explicit boolean `false` keeps auto-relock enabled.
 */
export function relockWhenViewerLeaves(settings: unknown): boolean {
  if (!settings || typeof settings !== 'object') return true
  const screen = (settings as { screen?: unknown }).screen
  if (!screen || typeof screen !== 'object') return true
  return (
    (screen as { relockWhenPhoneLeaves?: unknown }).relockWhenPhoneLeaves !==
    false
  )
}

export function createScreenRelockPolicy(options: {
  enabled?: boolean
  graceMs?: number
  onTriggerRelock: () => void
}): ScreenRelockPolicy {
  let enabled = options.enabled ?? true
  const graceMs = Math.max(0, Math.round(options.graceMs ?? 0))
  let unlockedByRemote = false
  let activeViewers = 0
  let pendingTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  const clearPendingTimer = (): void => {
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer)
      pendingTimer = null
    }
  }

  const executeRelock = (): void => {
    clearPendingTimer()
    if (disposed || activeViewers > 0 || !unlockedByRemote || !enabled) {
      return
    }
    unlockedByRemote = false
    options.onTriggerRelock()
  }

  return {
    onViewerJoined(): void {
      if (disposed) return
      activeViewers += 1
      clearPendingTimer()
    },

    onViewerLeft(): void {
      if (disposed) return
      activeViewers = Math.max(0, activeViewers - 1)
      if (activeViewers > 0) return
      if (!unlockedByRemote) {
        clearPendingTimer()
        return
      }
      if (!enabled) {
        // Session ended with auto-relock disabled; clear flag so enabling later never surprises the user.
        unlockedByRemote = false
        clearPendingTimer()
        return
      }
      if (graceMs === 0) {
        executeRelock()
        return
      }
      clearPendingTimer()
      pendingTimer = setTimeout(() => {
        pendingTimer = null
        executeRelock()
      }, graceMs)
      pendingTimer.unref?.()
    },

    onRemoteUnlocked(): void {
      if (disposed) return
      unlockedByRemote = true
    },

    onHostLocked(): void {
      clearPendingTimer()
      unlockedByRemote = false
    },

    setEnabled(nextEnabled: boolean): void {
      enabled = nextEnabled
      if (!enabled) {
        clearPendingTimer()
        if (activeViewers === 0) {
          unlockedByRemote = false
        }
      }
    },

    cancel(): void {
      clearPendingTimer()
      unlockedByRemote = false
    },

    getSnapshot(): ScreenRelockSnapshot {
      return {
        enabled,
        unlockedByRemote,
        armed: enabled && unlockedByRemote,
        activeViewers,
        pendingRelock: pendingTimer !== null,
      }
    },

    dispose(): void {
      disposed = true
      clearPendingTimer()
      unlockedByRemote = false
      activeViewers = 0
    },
  }
}
