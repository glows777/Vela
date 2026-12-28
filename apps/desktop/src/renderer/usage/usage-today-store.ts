/**
 * Lightweight idle-fetched external store for today's total token count,
 * powering the quiet Sidebar badge and Home status-line link without ever
 * blocking startup.
 */

import { useEffect, useSyncExternalStore } from 'react'
import { vela } from '../vela.ts'

const IDLE_FETCH_DELAY_MS = 5000

let todayTokens: number | null = null
let hasFetchedOk = false
let inFlight = false
let requestSeq = 0
let idleTimer: ReturnType<typeof setTimeout> | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function clearIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) clearIdleTimer()
  }
}

function getSnapshot(): number | null {
  return todayTokens
}

export function publishUsageTodayTokens(totalTokens: number): void {
  const safe = Number.isFinite(totalTokens) ? Math.max(0, totalTokens) : 0
  requestSeq += 1
  hasFetchedOk = true
  clearIdleTimer()
  if (todayTokens === safe) return
  todayTokens = safe
  emit()
}

export async function refreshUsageTodayTokens(): Promise<void> {
  const bridge = vela?.usage
  if (!bridge) return
  const seq = ++requestSeq
  inFlight = true
  try {
    const stats = await bridge.getStats({ period: 'day' })
    if (seq !== requestSeq) return
    hasFetchedOk = true
    const safe = Number.isFinite(stats.summary.totalTokens)
      ? Math.max(0, stats.summary.totalTokens)
      : 0
    if (todayTokens !== safe) {
      todayTokens = safe
      emit()
    }
  } catch {
    // Transient failure stays unlatched so a later mount/refresh can retry cleanly.
  } finally {
    if (seq === requestSeq) inFlight = false
  }
}

function scheduleIdleTodayFetch(): void {
  if (
    hasFetchedOk ||
    inFlight ||
    idleTimer !== null ||
    typeof window === 'undefined' ||
    !vela?.usage
  ) {
    return
  }
  idleTimer = setTimeout(() => {
    idleTimer = null
    if (listeners.size === 0 || hasFetchedOk || inFlight) return
    void refreshUsageTodayTokens()
  }, IDLE_FETCH_DELAY_MS)
}

/** Subscribes to today's total token readout, lazily priming once when idle. */
export function useUsageTodayTokens(): number | null {
  const tokens = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  useEffect(() => {
    scheduleIdleTodayFetch()
  }, [])
  return tokens
}

export function resetUsageTodayStoreForTest(): void {
  clearIdleTimer()
  todayTokens = null
  hasFetchedOk = false
  inFlight = false
  requestSeq = 0
  emit()
}
