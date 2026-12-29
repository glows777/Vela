/**
 * Incremental topology delta diffing, application, and per-client sender
 * for `HerdrSnapshot` (shared by Desktop IPC, Renderer preload, and Mobile Bridge).
 */

import type {
  HerdrActiveSubagentsState,
  HerdrAppDoc,
  HerdrArchivedChat,
  HerdrDisconnectedInfo,
  HerdrMachine,
  HerdrOngoingState,
  HerdrScheduledSend,
  HerdrSnapshot,
  HerdrSnoozeState,
  HerdrTemplate,
  HerdrTerminal,
  HerdrTerminalQueueState,
} from './herdr.ts'
import type {
  HerdrSidebarTree,
  HerdrSidebarTreeItem,
} from './herdr-canonical.ts'
import type {
  HerdrSleepState,
  HerdrTransportRetryState,
} from './herdr-ops-types.ts'
import {
  reconcileHerdrSidebarTree,
  reconcileHerdrSnapshot,
  sameHerdrActiveSubagentsState,
  sameHerdrAppDoc,
  sameHerdrArchivedChat,
  sameHerdrDisconnectedInfo,
  sameHerdrMachine,
  sameHerdrOngoingState,
  sameHerdrPtyHeadroom,
  sameHerdrQueueState,
  sameHerdrScheduledSend,
  sameHerdrSleepState,
  sameHerdrSnoozeState,
  sameHerdrTemplate,
  sameHerdrTerminal,
  sameHerdrTransportRetryState,
  sameStringArray,
} from './herdr-snapshot-equal.ts'

export { reconcileHerdrSnapshot }

type HerdrSnapshotListDelta<T> = {
  upsert?: T[]
  remove?: string[]
  order?: string[]
}

type HerdrSnapshotRecordDelta<T> = {
  set?: Record<string, T>
  remove?: string[]
}

type HerdrSnapshotScalarPatch = Partial<
  Pick<
    HerdrSnapshot,
    | 'connection'
    | 'socketPath'
    | 'version'
    | 'coreName'
    | 'features'
    | 'herdrAppAvailable'
    | 'ptyHeadroom'
    | 'pastChatsCount'
    | 'error'
  >
>

export type HerdrSnapshotDelta = {
  seq?: number
  set?: HerdrSnapshotScalarPatch
  unset?: Array<
    | 'error'
    | 'queues'
    | 'sleeping'
    | 'transportRetries'
    | 'ptyHeadroom'
    | 'scheduledSends'
    | 'snoozed'
    | 'ongoing'
    | 'activeSubagents'
    | 'disconnected'
    | 'archivedChats'
    | 'pastChatsCount'
    | 'sidebarTree'
  >
  lists?: {
    terminals?: HerdrSnapshotListDelta<HerdrTerminal>
    machines?: HerdrSnapshotListDelta<HerdrMachine>
    templates?: HerdrSnapshotListDelta<HerdrTemplate>
    archivedChats?: HerdrSnapshotListDelta<HerdrArchivedChat>
  }
  records?: {
    docs?: HerdrSnapshotRecordDelta<HerdrAppDoc>
    sessionTitles?: HerdrSnapshotRecordDelta<string>
    queues?: HerdrSnapshotRecordDelta<HerdrTerminalQueueState>
    sleeping?: HerdrSnapshotRecordDelta<HerdrSleepState>
    transportRetries?: HerdrSnapshotRecordDelta<HerdrTransportRetryState>
    scheduledSends?: HerdrSnapshotRecordDelta<HerdrScheduledSend>
    snoozed?: HerdrSnapshotRecordDelta<HerdrSnoozeState>
    ongoing?: HerdrSnapshotRecordDelta<HerdrOngoingState>
    activeSubagents?: HerdrSnapshotRecordDelta<HerdrActiveSubagentsState>
    disconnected?: HerdrSnapshotRecordDelta<HerdrDisconnectedInfo>
  }
  sidebarTree?: HerdrSidebarTree<HerdrTerminal>
}

export type HerdrSnapshotDeltaFrame = {
  seq: number
  kind: 'full' | 'delta'
  snapshot?: HerdrSnapshot
  delta?: HerdrSnapshotDelta
}

function diffKeyedList<T>(
  prev: readonly T[],
  next: readonly T[],
  keyOf: (item: T) => string,
  isEqual: (a: T, b: T) => boolean,
): HerdrSnapshotListDelta<T> | undefined {
  if (prev === next) return undefined
  const prevByKey = new Map<string, T>()
  const prevOrder: string[] = []
  for (const item of prev) {
    const k = keyOf(item)
    prevByKey.set(k, item)
    prevOrder.push(k)
  }
  const nextKeys = new Set<string>()
  const nextOrder: string[] = []
  const upsert: T[] = []
  for (const item of next) {
    const k = keyOf(item)
    nextKeys.add(k)
    nextOrder.push(k)
    const old = prevByKey.get(k)
    if (old === undefined || !isEqual(old, item)) upsert.push(item)
  }
  const remove = prevOrder.filter((k) => !nextKeys.has(k))
  const orderChanged = !sameStringArray(prevOrder, nextOrder)
  if (upsert.length === 0 && remove.length === 0 && !orderChanged) {
    return undefined
  }
  return {
    ...(upsert.length > 0 ? { upsert } : {}),
    ...(remove.length > 0 ? { remove } : {}),
    ...(orderChanged ? { order: nextOrder } : {}),
  }
}

function applyKeyedListDelta<T>(
  prev: readonly T[],
  delta: HerdrSnapshotListDelta<T>,
  keyOf: (item: T) => string,
): T[] | null {
  const byKey = new Map<string, T>()
  const prevOrder: string[] = []
  for (const item of prev) {
    const k = keyOf(item)
    byKey.set(k, item)
    prevOrder.push(k)
  }
  for (const key of delta.remove ?? []) byKey.delete(key)
  for (const item of delta.upsert ?? []) byKey.set(keyOf(item), item)
  const order = delta.order ?? prevOrder.filter((key) => byKey.has(key))
  if (order.length !== byKey.size) return null
  const out: T[] = []
  const placed = new Set<string>()
  for (const key of order) {
    if (placed.has(key)) return null
    const item = byKey.get(key)
    if (item === undefined) return null
    placed.add(key)
    out.push(item)
  }
  return out
}

function diffRecord<T>(
  prev: Readonly<Record<string, T>> | undefined,
  next: Readonly<Record<string, T>> | undefined,
  isEqual: (a: T, b: T) => boolean,
): HerdrSnapshotRecordDelta<T> | undefined {
  if (prev === next) return undefined
  const prevMap = prev ?? {}
  const nextMap = next ?? {}
  const set: Record<string, T> = {}
  let hasSet = false
  for (const [k, v] of Object.entries(nextMap)) {
    const old = prevMap[k]
    if (old === undefined || !isEqual(old, v)) {
      set[k] = v
      hasSet = true
    }
  }
  const remove = Object.keys(prevMap).filter((k) => !(k in nextMap))
  if (!hasSet && remove.length === 0) return undefined
  return {
    ...(hasSet ? { set } : {}),
    ...(remove.length > 0 ? { remove } : {}),
  }
}

function applyRecordDelta<T>(
  prev: Readonly<Record<string, T>> | undefined,
  delta: HerdrSnapshotRecordDelta<T>,
): Record<string, T> {
  const next: Record<string, T> = { ...(prev ?? {}) }
  for (const key of delta.remove ?? []) delete next[key]
  if (delta.set) {
    for (const [key, value] of Object.entries(delta.set)) next[key] = value
  }
  return next
}

/** Computes a minimal incremental delta turning `prev` into `next`, or `null` if identical. */
export function diffHerdrSnapshot(
  prev: HerdrSnapshot,
  next: HerdrSnapshot,
): HerdrSnapshotDelta | null {
  if (prev === next) return null

  const set: HerdrSnapshotScalarPatch = {}
  const unset: NonNullable<HerdrSnapshotDelta['unset']> = []
  let hasSet = false

  if (prev.connection !== next.connection) {
    set.connection = next.connection
    hasSet = true
  }
  if (prev.socketPath !== next.socketPath) {
    set.socketPath = next.socketPath
    hasSet = true
  }
  if (prev.version !== next.version) {
    set.version = next.version
    hasSet = true
  }
  if (prev.coreName !== next.coreName) {
    set.coreName = next.coreName
    hasSet = true
  }
  if (!sameStringArray(prev.features, next.features)) {
    set.features = next.features
    hasSet = true
  }
  if (prev.herdrAppAvailable !== next.herdrAppAvailable) {
    set.herdrAppAvailable = next.herdrAppAvailable
    hasSet = true
  }
  if (!sameHerdrPtyHeadroom(prev.ptyHeadroom, next.ptyHeadroom)) {
    if (next.ptyHeadroom) {
      set.ptyHeadroom = next.ptyHeadroom
      hasSet = true
    } else if (prev.ptyHeadroom) {
      unset.push('ptyHeadroom')
    }
  }
  if (prev.pastChatsCount !== next.pastChatsCount) {
    if (next.pastChatsCount !== undefined) {
      set.pastChatsCount = next.pastChatsCount
      hasSet = true
    } else if (prev.pastChatsCount !== undefined) {
      unset.push('pastChatsCount')
    }
  }
  if (prev.error !== next.error) {
    if (next.error) {
      set.error = next.error
      hasSet = true
    } else if (prev.error) {
      unset.push('error')
    }
  }

  const lists: NonNullable<HerdrSnapshotDelta['lists']> = {}
  const terminalsDelta = diffKeyedList(
    prev.terminals,
    next.terminals,
    (t) => t.address,
    sameHerdrTerminal,
  )
  if (terminalsDelta) lists.terminals = terminalsDelta
  const machinesDelta = diffKeyedList(
    prev.machines,
    next.machines,
    (m) => m.name,
    sameHerdrMachine,
  )
  if (machinesDelta) lists.machines = machinesDelta
  const templatesDelta = diffKeyedList(
    prev.templates,
    next.templates,
    (t) => t.name,
    sameHerdrTemplate,
  )
  if (templatesDelta) lists.templates = templatesDelta

  const records: NonNullable<HerdrSnapshotDelta['records']> = {}
  const docsDelta = diffRecord(prev.docs, next.docs, sameHerdrAppDoc)
  if (docsDelta) records.docs = docsDelta
  const titlesDelta = diffRecord(
    prev.sessionTitles,
    next.sessionTitles,
    (a, b) => a === b,
  )
  if (titlesDelta) records.sessionTitles = titlesDelta

  const diffOptRecord = <T>(
    key:
      | 'queues'
      | 'sleeping'
      | 'transportRetries'
      | 'scheduledSends'
      | 'snoozed'
      | 'ongoing'
      | 'activeSubagents'
      | 'disconnected',
    p: Readonly<Record<string, T>> | undefined,
    n: Readonly<Record<string, T>> | undefined,
    eq: (a: T, b: T) => boolean,
  ) => {
    const nEmpty = !n || Object.keys(n).length === 0
    if (nEmpty && p && Object.keys(p).length > 0) {
      unset.push(key)
      return
    }
    const d = diffRecord(p, n, eq)
    if (d) {
      ;(records as Record<string, unknown>)[key] = d
    }
  }
  diffOptRecord('queues', prev.queues, next.queues, sameHerdrQueueState)
  diffOptRecord('sleeping', prev.sleeping, next.sleeping, sameHerdrSleepState)
  diffOptRecord(
    'transportRetries',
    prev.transportRetries,
    next.transportRetries,
    sameHerdrTransportRetryState,
  )
  diffOptRecord(
    'scheduledSends',
    prev.scheduledSends,
    next.scheduledSends,
    sameHerdrScheduledSend,
  )
  diffOptRecord('snoozed', prev.snoozed, next.snoozed, sameHerdrSnoozeState)
  diffOptRecord('ongoing', prev.ongoing, next.ongoing, sameHerdrOngoingState)
  diffOptRecord(
    'activeSubagents',
    prev.activeSubagents,
    next.activeSubagents,
    sameHerdrActiveSubagentsState,
  )
  diffOptRecord(
    'disconnected',
    prev.disconnected,
    next.disconnected,
    sameHerdrDisconnectedInfo,
  )
  const prevArchived = prev.archivedChats ?? []
  const nextArchived = next.archivedChats ?? []
  if (prevArchived.length > 0 && nextArchived.length === 0) {
    unset.push('archivedChats')
  } else {
    const archivedDelta = diffKeyedList(
      prevArchived,
      nextArchived,
      (c) => c.id,
      sameHerdrArchivedChat,
    )
    if (archivedDelta) lists.archivedChats = archivedDelta
  }

  const reconciledTree =
    next.sidebarTree && prev.sidebarTree
      ? reconcileHerdrSidebarTree(prev.sidebarTree, next.sidebarTree)
      : next.sidebarTree
  const sidebarTreeChanged = reconciledTree !== prev.sidebarTree
  if (!reconciledTree && prev.sidebarTree) unset.push('sidebarTree')

  const hasLists = Object.keys(lists).length > 0
  const hasRecords = Object.keys(records).length > 0
  if (
    !hasSet &&
    unset.length === 0 &&
    !hasLists &&
    !hasRecords &&
    !sidebarTreeChanged
  ) {
    return null
  }
  return {
    ...(hasSet ? { set } : {}),
    ...(unset.length > 0 ? { unset } : {}),
    ...(hasLists ? { lists } : {}),
    ...(hasRecords ? { records } : {}),
    ...(sidebarTreeChanged && reconciledTree
      ? { sidebarTree: reconciledTree }
      : {}),
  }
}

/**
 * Applies `delta` onto `prev`, preserving object references for all untouched
 * terminals, machines, docs, queues, and `sidebarTree` subtrees.
 */
export function applyHerdrSnapshotDelta(
  prev: HerdrSnapshot,
  delta: HerdrSnapshotDelta,
): HerdrSnapshot | null {
  const next: HerdrSnapshot = { ...prev }
  for (const key of delta.unset ?? []) delete next[key]
  if (delta.set) Object.assign(next, delta.set)

  if (delta.lists?.terminals) {
    const applied = applyKeyedListDelta(
      prev.terminals,
      delta.lists.terminals,
      (t) => t.address,
    )
    if (!applied) return null
    next.terminals = applied
  }
  if (delta.lists?.machines) {
    const applied = applyKeyedListDelta(
      prev.machines,
      delta.lists.machines,
      (m) => m.name,
    )
    if (!applied) return null
    next.machines = applied
  }
  if (delta.lists?.templates) {
    const applied = applyKeyedListDelta(
      prev.templates,
      delta.lists.templates,
      (t) => t.name,
    )
    if (!applied) return null
    next.templates = applied
  }
  if (delta.lists?.archivedChats) {
    const applied = applyKeyedListDelta(
      prev.archivedChats ?? [],
      delta.lists.archivedChats,
      (c) => c.id,
    )
    if (!applied) return null
    if (applied.length > 0) next.archivedChats = applied
    else delete next.archivedChats
  }
  if (delta.records?.docs) {
    next.docs = applyRecordDelta(prev.docs, delta.records.docs)
  }
  if (delta.records?.sessionTitles) {
    next.sessionTitles = applyRecordDelta(
      prev.sessionTitles,
      delta.records.sessionTitles,
    )
  }
  if (delta.records?.queues) {
    const merged = applyRecordDelta(prev.queues, delta.records.queues)
    if (Object.keys(merged).length > 0) next.queues = merged
    else delete next.queues
  }
  if (delta.records?.sleeping) {
    const merged = applyRecordDelta(prev.sleeping, delta.records.sleeping)
    if (Object.keys(merged).length > 0) next.sleeping = merged
    else delete next.sleeping
  }
  if (delta.records?.transportRetries) {
    const merged = applyRecordDelta(
      prev.transportRetries,
      delta.records.transportRetries,
    )
    if (Object.keys(merged).length > 0) next.transportRetries = merged
    else delete next.transportRetries
  }
  if (delta.records?.scheduledSends) {
    const merged = applyRecordDelta(
      prev.scheduledSends,
      delta.records.scheduledSends,
    )
    if (Object.keys(merged).length > 0) next.scheduledSends = merged
    else delete next.scheduledSends
  }
  if (delta.records?.snoozed) {
    const merged = applyRecordDelta(prev.snoozed, delta.records.snoozed)
    if (Object.keys(merged).length > 0) next.snoozed = merged
    else delete next.snoozed
  }
  if (delta.records?.ongoing) {
    const merged = applyRecordDelta(prev.ongoing, delta.records.ongoing)
    if (Object.keys(merged).length > 0) next.ongoing = merged
    else delete next.ongoing
  }
  if (delta.records?.activeSubagents) {
    const merged = applyRecordDelta(
      prev.activeSubagents,
      delta.records.activeSubagents,
    )
    if (Object.keys(merged).length > 0) next.activeSubagents = merged
    else delete next.activeSubagents
  }
  if (delta.records?.disconnected) {
    const merged = applyRecordDelta(
      prev.disconnected,
      delta.records.disconnected,
    )
    if (Object.keys(merged).length > 0) next.disconnected = merged
    else delete next.disconnected
  }
  if (delta.sidebarTree) {
    const byAddr = new Map(next.terminals.map((t) => [t.address, t]))
    const rebindItems = (
      items: readonly HerdrSidebarTreeItem<HerdrTerminal>[],
    ): HerdrSidebarTreeItem<HerdrTerminal>[] =>
      items.map((item) => {
        const ref = byAddr.get(item.terminal.address)
        return ref && ref !== item.terminal ? { ...item, terminal: ref } : item
      })
    const reboundTree: HerdrSidebarTree<HerdrTerminal> = {
      ...delta.sidebarTree,
      machines: delta.sidebarTree.machines.map((g) => ({
        ...g,
        spaces: g.spaces.map((s) => ({
          ...s,
          items: rebindItems(s.items),
          terminals: rebindItems(s.terminals),
        })),
      })),
      other: rebindItems(delta.sidebarTree.other),
    }
    next.sidebarTree = reconcileHerdrSidebarTree(prev.sidebarTree, reboundTree)
  }
  return reconcileHerdrSnapshot(prev, next)
}

/**
 * Per-client/per-socket snapshot sender: emits a full snapshot on initial connect
 * or reconnect/failure, suppresses no-ops, and sends incremental deltas in steady state.
 */
export function createSnapshotDeltaSender(
  send: (frame: HerdrSnapshotDeltaFrame) => boolean,
): {
  push(snapshot: HerdrSnapshot): boolean
  reset(): void
  readonly lastSeq: number
} {
  let lastSent: HerdrSnapshot | null = null
  let seq = 0

  return {
    get lastSeq() {
      return seq
    },
    reset() {
      lastSent = null
    },
    push(snapshot: HerdrSnapshot): boolean {
      const mustSendFull =
        lastSent === null ||
        lastSent.connection !== snapshot.connection ||
        snapshot.connection !== 'connected'
      if (!mustSendFull && lastSent !== null) {
        const delta = diffHerdrSnapshot(lastSent, snapshot)
        if (!delta) return false
        seq += 1
        const ok = send({ seq, kind: 'delta', delta: { ...delta, seq } })
        lastSent = ok ? snapshot : null
        return ok
      }
      if (lastSent !== null && diffHerdrSnapshot(lastSent, snapshot) === null) {
        return false
      }
      seq += 1
      const ok = send({ seq, kind: 'full', snapshot })
      lastSent = ok ? snapshot : null
      return ok
    },
  }
}

/**
 * Renderer/client-side receiver paired with `createSnapshotDeltaSender`.
 * Enforces strict `seq === lastSeq + 1` continuity (never applying deltas onto
 * unanchored `getSnapshot()` bases) and guards async resyncs with a monotonic
 * generation counter so stale full snapshots never overwrite newer pushed frames.
 */
export function createSnapshotDeltaReceiver(options: {
  fetchFull: () => Promise<HerdrSnapshot>
  onSnapshot: (snapshot: HerdrSnapshot) => void
}): {
  onFrame(frame: HerdrSnapshotDeltaFrame): void
  onLegacyFullSnapshot(snapshot: HerdrSnapshot): void
  getSnapshot(): Promise<HerdrSnapshot>
  reset(): void
  readonly lastSeq: number | null
} {
  let lastSnapshot: HerdrSnapshot | null = null
  let lastSeq: number | null = null
  let generation = 0
  let resyncTask: Promise<void> | null = null

  const requestResync = () => {
    if (resyncTask) return
    const reqGen = generation
    const task = options
      .fetchFull()
      .then((full) => {
        if (generation !== reqGen) return
        generation += 1
        lastSnapshot = full
        lastSeq = null
        options.onSnapshot(full)
      })
      .catch(() => {})
      .finally(() => {
        if (resyncTask === task) resyncTask = null
      })
    resyncTask = task
  }

  return {
    get lastSeq() {
      return lastSeq
    },
    onFrame(frame: HerdrSnapshotDeltaFrame) {
      if (frame.kind === 'full' && frame.snapshot) {
        resyncTask = null
        generation += 1
        lastSnapshot = frame.snapshot
        lastSeq = frame.seq
        options.onSnapshot(frame.snapshot)
        return
      }
      if (
        frame.kind === 'delta' &&
        frame.delta &&
        lastSnapshot !== null &&
        lastSeq !== null &&
        frame.seq === lastSeq + 1
      ) {
        const next = applyHerdrSnapshotDelta(lastSnapshot, frame.delta)
        if (next) {
          generation += 1
          lastSnapshot = next
          lastSeq = frame.seq
          options.onSnapshot(next)
          return
        }
      }
      // Sequence gap, missing base, unanchored resync base, or invalid delta: resync cleanly.
      lastSeq = null
      requestResync()
    },
    onLegacyFullSnapshot(snapshot: HerdrSnapshot) {
      resyncTask = null
      generation += 1
      lastSnapshot = snapshot
      lastSeq = null
      options.onSnapshot(snapshot)
    },
    async getSnapshot(): Promise<HerdrSnapshot> {
      const reqGen = generation
      const full = await options.fetchFull()
      if (generation !== reqGen && lastSnapshot !== null) {
        return lastSnapshot
      }
      generation += 1
      lastSnapshot = full
      lastSeq = null
      return full
    },
    reset() {
      resyncTask = null
      generation += 1
      lastSnapshot = null
      lastSeq = null
    },
  }
}
