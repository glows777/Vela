/**
 * Lightweight renderer store for `window.vela.integrations.getBadge()`.
 *
 * Fetches once on startup and refreshes on window focus / visibility restore
 * (throttled to >= 60s), while `SettingsIntegrations` syncs immediately after
 * snapshot loads or mutations so the Sidebar quiet dot and Settings › Integrations
 * count pill never drift out of date.
 */

import { useEffect, useSyncExternalStore } from 'react'
import type { IntegrationsBadgeSummary } from '../../shared/integrations.ts'
import { vela } from '../vela.ts'

const BADGE_REFRESH_THROTTLE_MS = 60_000

const EMPTY_BADGE: IntegrationsBadgeSummary = {
  outdatedCount: 0,
  brokenCount: 0,
  items: [],
}

let currentBadge: IntegrationsBadgeSummary = EMPTY_BADGE
let lastFetchedAt = 0
let mutationEpoch = 0
let inflight: Promise<IntegrationsBadgeSummary> | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function badgesEqual(
  a: IntegrationsBadgeSummary,
  b: IntegrationsBadgeSummary,
): boolean {
  if (
    a.outdatedCount !== b.outdatedCount ||
    a.brokenCount !== b.brokenCount ||
    a.items.length !== b.items.length
  ) {
    return false
  }
  for (let i = 0; i < a.items.length; i++) {
    const left = a.items[i]
    const right = b.items[i]
    if (
      !left ||
      !right ||
      left.id !== right.id ||
      left.category !== right.category ||
      left.state !== right.state
    ) {
      return false
    }
  }
  return true
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): IntegrationsBadgeSummary {
  return currentBadge
}

/** Total outdated + broken managed integrations needing user attention. */
export function getIntegrationsAttentionCount(
  badge: IntegrationsBadgeSummary,
): number {
  return badge.outdatedCount + badge.brokenCount
}

/** Synchronizes the cached badge immediately from a freshly loaded IntegrationsSnapshot. */
export function syncIntegrationsBadge(badge: IntegrationsBadgeSummary): void {
  mutationEpoch += 1
  lastFetchedAt = Date.now()
  if (badgesEqual(currentBadge, badge)) return
  currentBadge = badge
  emit()
}

async function refreshIntegrationsBadge(
  force = false,
): Promise<IntegrationsBadgeSummary> {
  const bridge = vela?.integrations
  if (!bridge || typeof bridge.getBadge !== 'function') {
    return currentBadge
  }
  const now = Date.now()
  if (
    !force &&
    lastFetchedAt > 0 &&
    now - lastFetchedAt < BADGE_REFRESH_THROTTLE_MS
  ) {
    return currentBadge
  }
  if (inflight) return inflight
  const startEpoch = mutationEpoch
  const run = bridge
    .getBadge()
    .then((next) => {
      if (startEpoch !== mutationEpoch) return currentBadge
      lastFetchedAt = Date.now()
      if (!badgesEqual(currentBadge, next)) {
        currentBadge = next
        emit()
      }
      return currentBadge
    })
    .catch(() => {
      if (startEpoch === mutationEpoch) {
        lastFetchedAt = Date.now()
      }
      return currentBadge
    })
    .finally(() => {
      if (inflight === run) inflight = null
    })
  inflight = run
  return run
}

/** Reads the latest cached local integrations badge summary. */
export function useIntegrationsBadge(): IntegrationsBadgeSummary {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** Performs one read-only startup badge check and throttled focus refreshes. */
export function useIntegrationsBadgePolling(): void {
  useEffect(() => {
    void refreshIntegrationsBadge(true)
    const onFocus = () => {
      void refreshIntegrationsBadge(false)
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void refreshIntegrationsBadge(false)
      }
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])
}
