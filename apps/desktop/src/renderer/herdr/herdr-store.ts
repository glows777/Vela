/**
 * External store bridging `window.vela.herdr` snapshots into React components.
 * Degrades cleanly to `connection: 'disabled'` when `window.vela.herdr` is absent
 * (for example, stub-main renderer tests).
 */

import { useMemo, useRef, useSyncExternalStore } from 'react'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrActiveSubagentsState,
  HerdrBridge,
  HerdrDisconnectedInfo,
  HerdrSleepState,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { reconcileHerdrSnapshot } from '../../shared/herdr-snapshot-delta.ts'
import { isBridgeTerminalAddress } from '../../shared/remote-hosts.ts'
import { shallowEqual } from '../desktop-store.ts'

export { shallowEqual }

const DISABLED_HERDR_SNAPSHOT: HerdrSnapshot = {
  connection: 'disabled',
  socketPath: null,
  version: null,
  coreName: null,
  features: [],
  terminals: [],
  machines: [],
  docs: {},
  templates: [],
  herdrAppAvailable: false,
  sessionTitles: {},
}

type Listener = () => void

type HerdrStoreState = {
  snapshot: HerdrSnapshot
  ready: boolean
}

let currentState: HerdrStoreState = {
  snapshot: DISABLED_HERDR_SNAPSHOT,
  ready: false,
}
let started = false
const listeners = new Set<Listener>()

function emit() {
  for (const listener of listeners) listener()
}

export function getHerdrBridge(): HerdrBridge<Message> | undefined {
  if (typeof window === 'undefined') return undefined
  return window.vela?.herdr
}

function startHerdrStore(): void {
  if (started) return
  const bridge = getHerdrBridge()
  if (!bridge) {
    if (!currentState.ready) {
      currentState = { snapshot: DISABLED_HERDR_SNAPSHOT, ready: true }
      emit()
    }
    return
  }
  started = true
  const applySnapshot = (next: HerdrSnapshot) => {
    const reconciled = reconcileHerdrSnapshot(currentState.snapshot, next)
    if (reconciled === currentState.snapshot && currentState.ready) return
    currentState = { snapshot: reconciled, ready: true }
    emit()
  }
  bridge.onSnapshot(applySnapshot)
  void bridge
    .getSnapshot()
    .then(applySnapshot)
    .catch(() => {
      if (!currentState.ready) {
        currentState = { snapshot: currentState.snapshot, ready: true }
        emit()
      }
    })
}

export function getHerdrSnapshot(): HerdrSnapshot {
  return currentState.snapshot
}

function subscribe(listener: Listener): () => void {
  if (!started) startHerdrStore()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Subscribes to a selected slice of the Herdr snapshot, retaining the previous
 * reference while `isEqual` holds so `useSyncExternalStore` skips unrelated renders.
 */
export function useHerdrSelector<T>(
  selector: (snapshot: HerdrSnapshot) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const cacheRef = useRef<{
    hasValue: boolean
    snapshot: HerdrSnapshot
    selector: (snapshot: HerdrSnapshot) => T
    isEqual: (a: T, b: T) => boolean
    value: T
  }>({
    hasValue: false,
    snapshot: DISABLED_HERDR_SNAPSHOT,
    selector,
    isEqual,
    value: undefined as T,
  })
  const getSnapshot = () => {
    const nextSnapshot = currentState.snapshot
    const cache = cacheRef.current
    if (
      cache.hasValue &&
      cache.snapshot === nextSnapshot &&
      cache.selector === selector &&
      cache.isEqual === isEqual
    ) {
      return cache.value
    }
    const nextValue = selector(nextSnapshot)
    cache.snapshot = nextSnapshot
    cache.selector = selector
    cache.isEqual = isEqual
    if (cache.hasValue && isEqual(cache.value, nextValue)) {
      return cache.value
    }
    cache.value = nextValue
    cache.hasValue = true
    return nextValue
  }
  return useSyncExternalStore(subscribe, getSnapshot, () =>
    selector(DISABLED_HERDR_SNAPSHOT),
  )
}

export function useHerdrReady(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => currentState.ready,
    () => true,
  )
}

export function readHerdrTerminalStatusState(
  address: string,
): string | undefined {
  return currentState.snapshot.terminals.find((t) => t.address === address)
    ?.status?.state
}

export function setHerdrSnapshotForTest(
  snapshot: HerdrSnapshot,
  ready = true,
): void {
  started = true
  currentState = { snapshot, ready }
  emit()
}

export function resetHerdrStoreForTest(): void {
  started = false
  currentState = { snapshot: DISABLED_HERDR_SNAPSHOT, ready: false }
  listeners.clear()
}

export function sameHerdrSidebarSnapshot(
  a: HerdrSnapshot | null,
  b: HerdrSnapshot | null,
): boolean {
  return (
    a === b ||
    (a !== null &&
      b !== null &&
      a.connection === b.connection &&
      a.herdrAppAvailable === b.herdrAppAvailable &&
      a.terminals === b.terminals &&
      a.machines === b.machines &&
      a.docs === b.docs &&
      a.sessionTitles === b.sessionTitles &&
      a.sidebarTree === b.sidebarTree &&
      a.sleeping === b.sleeping &&
      a.archivedChats === b.archivedChats &&
      a.pastChatsCount === b.pastChatsCount &&
      a.snoozed === b.snoozed &&
      a.ongoing === b.ongoing &&
      a.activeSubagents === b.activeSubagents &&
      a.disconnected === b.disconnected)
  )
}

export function useHerdrChatSnapshot<TPane>(
  terminal: HerdrTerminal,
  snapshotProp: HerdrSnapshot | undefined,
  herdrAppAvailableProp: boolean | undefined,
  selectTabPanes: (
    terminal: HerdrTerminal,
    snapshot?: HerdrSnapshot,
  ) => TPane[],
): {
  snapshot: HerdrSnapshot | undefined
  herdrAppAvailable: boolean
  tabPanes: TPane[]
  sleepState: HerdrSleepState | undefined
  disconnected: HerdrDisconnectedInfo | undefined
  activeSubagents: HerdrActiveSubagentsState | undefined
} {
  const storeMeta = useHerdrSelector(
    (s) =>
      snapshotProp
        ? null
        : {
            docs: s.docs,
            templates: s.templates,
            sessionTitle: s.sessionTitles[terminal.address],
            herdrAppAvailable: s.herdrAppAvailable,
            tabPanes: selectTabPanes(terminal, s),
            machines: s.machines,
            connection: s.connection,
            scheduledSend: s.scheduledSends?.[terminal.address],
            sleeping: s.sleeping?.[terminal.address],
            snooze: s.snoozed?.[terminal.address],
            ongoing: s.ongoing?.[terminal.address],
            activeSubagents: s.activeSubagents?.[terminal.address],
            disconnected: s.disconnected?.[terminal.address],
          },
    (a, b) => {
      if (a === b) return true
      if (!a || !b) return false
      return (
        a.docs === b.docs &&
        a.templates === b.templates &&
        a.sessionTitle === b.sessionTitle &&
        a.herdrAppAvailable === b.herdrAppAvailable &&
        a.machines === b.machines &&
        a.connection === b.connection &&
        a.scheduledSend === b.scheduledSend &&
        a.sleeping === b.sleeping &&
        a.snooze === b.snooze &&
        a.ongoing === b.ongoing &&
        a.activeSubagents === b.activeSubagents &&
        a.disconnected === b.disconnected &&
        a.tabPanes.length === b.tabPanes.length &&
        a.tabPanes.every((pane, i) => shallowEqual(pane, b.tabPanes[i]))
      )
    },
  )
  const snapshot = useMemo<HerdrSnapshot | undefined>(() => {
    if (snapshotProp) return snapshotProp
    if (!storeMeta) return undefined
    return {
      connection: storeMeta.connection,
      socketPath: null,
      version: null,
      coreName: null,
      features: [],
      terminals: [terminal],
      machines: storeMeta.machines,
      docs: storeMeta.docs,
      templates: storeMeta.templates,
      herdrAppAvailable: storeMeta.herdrAppAvailable,
      sessionTitles:
        storeMeta.sessionTitle !== undefined
          ? { [terminal.address]: storeMeta.sessionTitle }
          : {},
      ...(storeMeta.scheduledSend
        ? { scheduledSends: { [terminal.address]: storeMeta.scheduledSend } }
        : {}),
      ...(storeMeta.sleeping
        ? { sleeping: { [terminal.address]: storeMeta.sleeping } }
        : {}),
      ...(storeMeta.snooze
        ? { snoozed: { [terminal.address]: storeMeta.snooze } }
        : {}),
      ...(storeMeta.ongoing
        ? { ongoing: { [terminal.address]: storeMeta.ongoing } }
        : {}),
      ...(storeMeta.activeSubagents
        ? {
            activeSubagents: {
              [terminal.address]: storeMeta.activeSubagents,
            },
          }
        : {}),
      ...(storeMeta.disconnected
        ? { disconnected: { [terminal.address]: storeMeta.disconnected } }
        : {}),
    }
  }, [snapshotProp, storeMeta, terminal])
  const tabPanes = useMemo(
    () => storeMeta?.tabPanes ?? selectTabPanes(terminal, snapshotProp),
    [storeMeta?.tabPanes, selectTabPanes, terminal, snapshotProp],
  )
  const herdrAppAvailable = isBridgeTerminalAddress(terminal.address)
    ? false
    : (herdrAppAvailableProp ??
      snapshotProp?.herdrAppAvailable ??
      storeMeta?.herdrAppAvailable ??
      false)
  const sleepState = snapshot?.sleeping?.[terminal.address]
  const disconnected = sleepState
    ? undefined
    : snapshot?.disconnected?.[terminal.address]
  const rawActiveSubagents = snapshot?.activeSubagents?.[terminal.address]
  const activeSubagents =
    terminal.state === 'live' &&
    !sleepState &&
    !disconnected &&
    !snapshot?.snoozed?.[terminal.address] &&
    terminal.status?.state !== 'blocked' &&
    terminal.status?.state !== 'error' &&
    (rawActiveSubagents?.count ?? 0) > 0
      ? rawActiveSubagents
      : undefined
  return {
    snapshot,
    herdrAppAvailable,
    tabPanes,
    sleepState,
    disconnected,
    activeSubagents,
  }
}
