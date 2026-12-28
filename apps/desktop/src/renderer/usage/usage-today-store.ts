/**
 * Lightweight idle-fetched external store for today's total token count,
 * powering the quiet Sidebar badge and Home status-line link without ever
 * blocking startup.
 */

import { useEffect, useSyncExternalStore } from 'react'
import { vela } from '../vela.ts'

const IDLE_FETCH_DELAY_MS = 1500

let todayTokens: number | null = null
let fetchScheduled = false
let idleTimer: ReturnType<typeof setTimeout> | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): number | null {
  return todayTokens
}

export function publishUsageTodayTokens(totalTokens: number): void {
  const safe = Number.isFinite(totalTokens) ? Math.max(0, totalTokens) : 0
  if (todayTokens === safe) return
  todayTokens = safe
  emit()
}

export async function refreshUsageTodayTokens(): Promise<void> {
  const bridge = vela?.usage
  if (!bridge) return
  try {
    const stats = await bridge.getStats({ period: 'day' })
    publishUsageTodayTokens(stats.summary.totalTokens)
  } catch {
    // Non-critical ambient readout; UsagePage surfaces full errors loudly.
  }
}

function scheduleIdleTodayFetch(): void {
  if (fetchScheduled || typeof window === 'undefined' || !vela?.usage) return
  fetchScheduled = true
  idleTimer = setTimeout(() => {
    idleTimer = null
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
  if (idleTimer !== null) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
  todayTokens = null
  fetchScheduled = false
  emit()
}
