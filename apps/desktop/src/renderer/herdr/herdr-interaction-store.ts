/**
 * Module-level refcounted renderer subscription store for Host-pushed
 * `HerdrInteractionState` (`watchInteraction` / `unwatchInteraction` /
 * `refreshInteraction` / `watchSubagent` / `unwatchSubagent` / `onInteractionState`).
 *
 * Ensures multiple React components in the same Desktop window (e.g. `HerdrChatView`,
 * `HerdrSubagentPill`, `ProjectMainPane`) share ONE IPC subscription and ONE Host watch
 * per terminal/subagent with zero client-side polling timers.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrInteractionState,
  HerdrSubagentDetailState,
  HerdrWatchSubagentInput,
} from '../../shared/herdr.ts'
import { vela } from '../vela.ts'

const interactionByAddress = new Map<string, HerdrInteractionState<Message>>()
const listenersByAddress = new Map<string, Set<() => void>>()
const interactionWatchRefs = new Map<
  string,
  Map<number, { probeUnreported: boolean }>
>()
const interactionLastProbeByAddress = new Map<string, boolean>()
const subagentWatchRefs = new Map<
  string,
  Map<number, HerdrWatchSubagentInput>
>()
let nextWatchId = 1
let globalUnsub: (() => void) | null = null

function notifyAddress(address: string): void {
  const set = listenersByAddress.get(address)
  if (!set) return
  for (const fn of [...set]) fn()
}

function applyIncomingInteraction(state: HerdrInteractionState<Message>): void {
  interactionByAddress.set(state.terminal, state)
  notifyAddress(state.terminal)
}

function mergeSubagentDetailIntoStore(
  detail: HerdrSubagentDetailState<Message>,
): void {
  const existing = interactionByAddress.get(detail.terminal)
  const next: HerdrInteractionState<Message> = existing
    ? {
        ...existing,
        subagentDetails: {
          ...(existing.subagentDetails ?? {}),
          [detail.subagentId]: detail,
        },
        updatedAtMs: Math.max(existing.updatedAtMs, detail.updatedAtMs),
      }
    : {
        terminal: detail.terminal,
        arbitratedState: null,
        approvalChecked: false,
        approvalSnapshot: null,
        approvalLoading: false,
        approvalError: null,
        unreportedSnapshot: null,
        subagentDetails: { [detail.subagentId]: detail },
        updatedAtMs: detail.updatedAtMs,
      }
  interactionByAddress.set(detail.terminal, next)
  notifyAddress(detail.terminal)
}

function ensureGlobalSubscription(): void {
  if (globalUnsub !== null) return
  const subscribe = vela?.herdr?.onInteractionState
  if (typeof subscribe !== 'function') return
  globalUnsub = subscribe(applyIncomingInteraction)
}

function teardownGlobalSubscriptionIfIdle(): void {
  if (listenersByAddress.size > 0 || globalUnsub === null) return
  const unsub = globalUnsub
  globalUnsub = null
  unsub()
}

function subscribeAddress(address: string, listener: () => void): () => void {
  ensureGlobalSubscription()
  let set = listenersByAddress.get(address)
  if (!set) {
    set = new Set()
    listenersByAddress.set(address, set)
  }
  set.add(listener)
  return () => {
    set?.delete(listener)
    if (set && set.size === 0) {
      listenersByAddress.delete(address)
      teardownGlobalSubscriptionIfIdle()
    }
  }
}

function combinedProbeUnreported(address: string): boolean {
  const refs = interactionWatchRefs.get(address)
  if (!refs) return false
  for (const cfg of refs.values()) {
    if (cfg.probeUnreported) return true
  }
  return false
}

function hasSubagentWatchersForTerminal(address: string): boolean {
  const prefix = `${address}\0`
  for (const [key, refs] of subagentWatchRefs) {
    if (key.startsWith(prefix) && refs.size > 0) return true
  }
  return false
}

function sendWatchInteraction(address: string, probeUnreported: boolean): void {
  const watchFn = vela?.herdr?.watchInteraction
  if (typeof watchFn !== 'function') return
  void watchFn(address, { probeUnreported }).then(
    (state) => {
      if (state && interactionWatchRefs.get(address)?.size) {
        applyIncomingInteraction(state)
      }
    },
    () => {},
  )
}

function acquireInteractionWatch(
  watchId: number,
  address: string,
  probeUnreported: boolean,
): void {
  let refs = interactionWatchRefs.get(address)
  const wasEmpty = !refs || refs.size === 0
  if (!refs) {
    refs = new Map()
    interactionWatchRefs.set(address, refs)
  }
  refs.set(watchId, { probeUnreported })
  const combined = combinedProbeUnreported(address)
  if (wasEmpty || interactionLastProbeByAddress.get(address) !== combined) {
    interactionLastProbeByAddress.set(address, combined)
    sendWatchInteraction(address, combined)
  }
}

function releaseInteractionWatch(watchId: number, address: string): void {
  const refs = interactionWatchRefs.get(address)
  if (!refs?.delete(watchId)) return
  if (refs.size === 0) {
    interactionWatchRefs.delete(address)
    interactionLastProbeByAddress.delete(address)
    const unwatchFn = vela?.herdr?.unwatchInteraction
    if (typeof unwatchFn === 'function') {
      void unwatchFn(address).catch(() => {})
    }
    if (!hasSubagentWatchersForTerminal(address)) {
      interactionByAddress.delete(address)
    }
    return
  }
  const combined = combinedProbeUnreported(address)
  if (interactionLastProbeByAddress.get(address) !== combined) {
    interactionLastProbeByAddress.set(address, combined)
    sendWatchInteraction(address, combined)
  }
}

function triggerInteractionRefresh(address: string): void {
  const refreshFn = vela?.herdr?.refreshInteraction
  if (typeof refreshFn !== 'function') return
  void refreshFn(address).then(
    (state) => {
      if (state && interactionWatchRefs.get(address)?.size) {
        applyIncomingInteraction(state)
      }
    },
    () => {},
  )
}

/** Subscribes a Desktop view to Host-pushed `HerdrInteractionState` for `address`. */
export function useHerdrInteractionState(
  address: string | null | undefined,
  options: { enabled: boolean; probeUnreported: boolean },
): {
  state: HerdrInteractionState<Message> | null
  refresh: () => void
} {
  const { enabled, probeUnreported } = options
  const watchIdRef = useRef<number | null>(null)
  if (watchIdRef.current === null) watchIdRef.current = nextWatchId++
  const [, setTick] = useState(0)

  useEffect(() => {
    if (!enabled || !address) return
    const id = watchIdRef.current!
    const unsub = subscribeAddress(address, () => setTick((n) => n + 1))
    acquireInteractionWatch(id, address, probeUnreported)
    return () => {
      unsub()
      releaseInteractionWatch(id, address)
    }
  }, [enabled, address, probeUnreported])

  const refresh = useCallback(() => {
    if (enabled && address) triggerInteractionRefresh(address)
  }, [enabled, address])

  const state =
    enabled && address ? (interactionByAddress.get(address) ?? null) : null
  return { state, refresh }
}

/** Subscribes to Host-pushed live detail updates for an actively inspected subagent. */
export function useHerdrSubagentDetail(input: {
  terminal: string
  subagentId: string | null
  toolUseId?: string
  childTerminal?: string
  active: boolean
}): {
  detail: HerdrSubagentDetailState<Message> | null
  loading: boolean
} {
  const { terminal, subagentId, toolUseId, childTerminal, active } = input
  const watchIdRef = useRef<number | null>(null)
  if (watchIdRef.current === null) watchIdRef.current = nextWatchId++
  const [, setTick] = useState(0)

  useEffect(() => {
    if (!active || !subagentId || (!toolUseId && !childTerminal)) return
    const id = watchIdRef.current!
    const key = `${terminal}\0${subagentId}`
    const unsub = subscribeAddress(terminal, () => setTick((n) => n + 1))
    const watchInput: HerdrWatchSubagentInput = {
      terminal,
      subagentId,
      ...(toolUseId ? { toolUseId } : {}),
      ...(childTerminal ? { childTerminal } : {}),
    }

    let refs = subagentWatchRefs.get(key)
    const wasEmpty = !refs || refs.size === 0
    if (!refs) {
      refs = new Map()
      subagentWatchRefs.set(key, refs)
    }
    refs.set(id, watchInput)

    if (wasEmpty) {
      const watchFn = vela?.herdr?.watchSubagent
      if (typeof watchFn === 'function') {
        void watchFn(watchInput).then(
          (detail) => {
            if (detail && subagentWatchRefs.get(key)?.size) {
              mergeSubagentDetailIntoStore(detail)
            }
          },
          (error) => {
            if (!subagentWatchRefs.get(key)?.size) return
            const message =
              error instanceof Error ? error.message : String(error)
            mergeSubagentDetailIntoStore({
              terminal,
              subagentId,
              ...(toolUseId ? { toolUseId } : {}),
              ...(childTerminal ? { childTerminal } : {}),
              loading: false,
              ...(toolUseId
                ? {
                    transcript: {
                      status: 'error',
                      toolUseId,
                      finished: true,
                      messages: [],
                      totalLines: 0,
                      hasEarlier: false,
                      error: message,
                    },
                  }
                : {}),
              error: message,
              updatedAtMs: Date.now(),
            })
          },
        )
      }
    }

    return () => {
      unsub()
      const cur = subagentWatchRefs.get(key)
      if (!cur?.delete(id)) return
      if (cur.size === 0) {
        subagentWatchRefs.delete(key)
        const unwatchFn = vela?.herdr?.unwatchSubagent
        if (typeof unwatchFn === 'function') {
          void unwatchFn(terminal, subagentId).catch(() => {})
        }
        if (
          !interactionWatchRefs.get(terminal)?.size &&
          !hasSubagentWatchersForTerminal(terminal)
        ) {
          interactionByAddress.delete(terminal)
        }
      }
    }
  }, [active, terminal, subagentId, toolUseId, childTerminal])

  const detail =
    active && subagentId
      ? (interactionByAddress.get(terminal)?.subagentDetails?.[subagentId] ??
        null)
      : null
  const loading = Boolean(
    active && subagentId && (detail === null || detail.loading),
  )
  return { detail, loading }
}
