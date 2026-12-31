/**
 * Structural-sharing reconciliation, incremental topology delta diffing/application,
 * and per-client sender/receiver for `HerdrSnapshot` (shared by Desktop IPC,
 * Renderer preload/store, and Mobile Bridge).
 */

import type {
  HerdrArchivedChat,
  HerdrMachine,
  HerdrSnapshot,
  HerdrTemplate,
  HerdrTerminal,
} from './herdr.ts'
import type {
  HerdrSidebarTree,
  HerdrSidebarTreeItem,
  HerdrSidebarTreeMachineGroup,
  HerdrSidebarTreeSpace,
} from './herdr-canonical.ts'
import {
  hasOwnKeys,
  isEqualJson,
  reconcileKeyedArray,
  reconcileRecord,
  reconcileValue,
  sameStringArray,
} from './structural-reconcile.ts'

type ListDelta<T> = { upsert?: T[]; remove?: string[]; order?: string[] }
type RecordDelta<T> = { set?: Record<string, T>; remove?: string[] }

const REQUIRED_SCALARS = [
  'connection',
  'socketPath',
  'version',
  'coreName',
  'herdrAppAvailable',
] as const
const REQUIRED_RECORDS = ['docs', 'sessionTitles'] as const
const OPTIONAL_RECORDS = [
  'queues',
  'sleeping',
  'transportRetries',
  'scheduledSends',
  'snoozed',
  'ongoing',
  'activeSubagents',
  'disconnected',
] as const

type RequiredScalarKey = (typeof REQUIRED_SCALARS)[number]
type OptionalRecordKey = (typeof OPTIONAL_RECORDS)[number]
type SnapshotListKey = 'terminals' | 'machines' | 'templates' | 'archivedChats'
type SnapshotRecordKey = (typeof REQUIRED_RECORDS)[number] | OptionalRecordKey

export type HerdrSnapshotDelta = {
  seq?: number
  set?: Partial<
    Pick<
      HerdrSnapshot,
      | RequiredScalarKey
      | 'features'
      | 'ptyHeadroom'
      | 'pastChatsCount'
      | 'error'
    >
  >
  unset?: Array<
    | 'error'
    | 'ptyHeadroom'
    | 'archivedChats'
    | 'pastChatsCount'
    | 'sidebarTree'
    | OptionalRecordKey
  >
  lists?: {
    [K in SnapshotListKey]?: ListDelta<NonNullable<HerdrSnapshot[K]>[number]>
  }
  records?: {
    [K in SnapshotRecordKey]?: RecordDelta<
      NonNullable<HerdrSnapshot[K]>[string]
    >
  }
  sidebarTree?: HerdrSidebarTree<HerdrTerminal>
}

export type HerdrSnapshotDeltaFrame = {
  seq: number
  kind: 'full' | 'delta'
  snapshot?: HerdrSnapshot
  delta?: HerdrSnapshotDelta
}

const terminalKey = (t: HerdrTerminal) => t.address
const machineKey = (m: HerdrMachine) => m.name
const templateKey = (t: HerdrTemplate) => t.name
const archivedChatKey = (c: HerdrArchivedChat) => c.id
const sidebarItemKey = (item: HerdrSidebarTreeItem<HerdrTerminal>) =>
  item.terminal.address
const sidebarSpaceKey = (s: HerdrSidebarTreeSpace<HerdrTerminal>) => s.key
const sidebarGroupKey = (g: HerdrSidebarTreeMachineGroup<HerdrTerminal>) =>
  g.machine ?? ''

const REQUIRED_LISTS: ReadonlyArray<
  readonly ['terminals' | 'machines' | 'templates', (item: unknown) => string]
> = [
  ['terminals', (t) => (t as HerdrTerminal).address],
  ['machines', (m) => (m as HerdrMachine).name],
  ['templates', (t) => (t as HerdrTemplate).name],
]

function indexTerminals(
  terminals: readonly HerdrTerminal[],
): Map<string, HerdrTerminal> {
  const map = new Map<string, HerdrTerminal>()
  for (let i = 0; i < terminals.length; i++) {
    map.set(terminals[i]!.address, terminals[i]!)
  }
  return map
}

function reconcileSidebarItem(
  prevItem: HerdrSidebarTreeItem<HerdrTerminal> | undefined,
  candidate: HerdrSidebarTreeItem<HerdrTerminal>,
  terminalsByAddress: ReadonlyMap<string, HerdrTerminal> | undefined,
): HerdrSidebarTreeItem<HerdrTerminal> {
  const sharedTerm = terminalsByAddress?.get(candidate.terminal.address)
  if (
    prevItem !== undefined &&
    prevItem.kind === candidate.kind &&
    prevItem.title === candidate.title &&
    prevItem.engineTag === candidate.engineTag &&
    prevItem.tone === candidate.tone &&
    prevItem.statusMark === candidate.statusMark &&
    prevItem.pinned === candidate.pinned &&
    prevItem.depth === candidate.depth &&
    prevItem.tabKey === candidate.tabKey &&
    prevItem.paneDepth === candidate.paneDepth &&
    prevItem.activityMs === candidate.activityMs &&
    prevItem.attentionRank === candidate.attentionRank &&
    (prevItem.terminal === candidate.terminal ||
      (sharedTerm !== undefined
        ? prevItem.terminal === sharedTerm
        : isEqualJson(prevItem.terminal, candidate.terminal)))
  ) {
    return prevItem
  }
  return sharedTerm && sharedTerm !== candidate.terminal
    ? { ...candidate, terminal: sharedTerm }
    : candidate
}

function reconcileSidebarSpace(
  prev: HerdrSidebarTreeSpace<HerdrTerminal> | undefined,
  next: HerdrSidebarTreeSpace<HerdrTerminal>,
  terminalsByAddress?: ReadonlyMap<string, HerdrTerminal>,
): HerdrSidebarTreeSpace<HerdrTerminal> {
  if (!prev && !terminalsByAddress) return next
  const items = reconcileKeyedArray(
    prev?.items ?? [],
    next.items,
    sidebarItemKey,
    reconcileSidebarItem,
    terminalsByAddress,
  )
  const terminals = reconcileKeyedArray(
    prev?.terminals ?? [],
    next.terminals,
    sidebarItemKey,
    reconcileSidebarItem,
    terminalsByAddress,
  )
  if (
    prev &&
    items === prev.items &&
    terminals === prev.terminals &&
    prev.key === next.key &&
    prev.spaceId === next.spaceId &&
    prev.realSpaceId === next.realSpaceId &&
    prev.name === next.name &&
    prev.folder === next.folder &&
    prev.machine === next.machine &&
    prev.inHerdrDoc === next.inHerdrDoc
  ) {
    return prev
  }
  return items === next.items && terminals === next.terminals
    ? next
    : { ...next, items, terminals }
}

function reconcileSidebarGroup(
  prev: HerdrSidebarTreeMachineGroup<HerdrTerminal> | undefined,
  next: HerdrSidebarTreeMachineGroup<HerdrTerminal>,
  terminalsByAddress?: ReadonlyMap<string, HerdrTerminal>,
): HerdrSidebarTreeMachineGroup<HerdrTerminal> {
  const spaces = reconcileKeyedArray(
    prev?.spaces ?? [],
    next.spaces,
    sidebarSpaceKey,
    reconcileSidebarSpace,
    terminalsByAddress,
  )
  if (
    prev &&
    spaces === prev.spaces &&
    prev.machine === next.machine &&
    prev.isLocal === next.isLocal &&
    prev.state === next.state &&
    prev.host === next.host
  ) {
    return prev
  }
  return spaces === next.spaces ? next : { ...next, spaces }
}

function reconcileSidebarTree(
  prev: HerdrSidebarTree<HerdrTerminal> | undefined,
  next: HerdrSidebarTree<HerdrTerminal> | undefined,
  terminalsByAddress?: ReadonlyMap<string, HerdrTerminal>,
): HerdrSidebarTree<HerdrTerminal> | undefined {
  if (!next || prev === next || (!prev && !terminalsByAddress)) return next
  const machines = reconcileKeyedArray(
    prev?.machines ?? [],
    next.machines,
    sidebarGroupKey,
    reconcileSidebarGroup,
    terminalsByAddress,
  )
  const other = reconcileKeyedArray(
    prev?.other ?? [],
    next.other,
    sidebarItemKey,
    reconcileSidebarItem,
    terminalsByAddress,
  )
  if (!prev) {
    return machines === next.machines && other === next.other
      ? next
      : { ...next, machines, other }
  }
  const attentionAddresses = sameStringArray(
    prev.attentionAddresses,
    next.attentionAddresses,
  )
    ? prev.attentionAddresses
    : next.attentionAddresses
  const tabPanesByAddress =
    reconcileRecord(prev.tabPanesByAddress, next.tabPanesByAddress) ?? {}
  if (
    machines === prev.machines &&
    other === prev.other &&
    prev.totalLive === next.totalLive &&
    attentionAddresses === prev.attentionAddresses &&
    tabPanesByAddress === prev.tabPanesByAddress
  ) {
    return prev
  }
  return {
    machines,
    other,
    totalLive: next.totalLive,
    attentionAddresses,
    tabPanesByAddress,
  }
}

/** Returns `prev` itself if unchanged, or a structurally shared `HerdrSnapshot`. */
export function reconcileHerdrSnapshot(
  prev: HerdrSnapshot | null,
  next: HerdrSnapshot,
  forceRebindSidebar = false,
): HerdrSnapshot {
  if (!prev || prev === next) return next

  const features = sameStringArray(prev.features, next.features)
    ? prev.features
    : next.features
  const terminals = reconcileKeyedArray(
    prev.terminals,
    next.terminals,
    terminalKey,
  )
  const machines = reconcileKeyedArray(prev.machines, next.machines, machineKey)
  const templates = reconcileKeyedArray(
    prev.templates,
    next.templates,
    templateKey,
  )
  const docs = reconcileRecord(prev.docs, next.docs) ?? {}
  const sessionTitles =
    reconcileRecord(prev.sessionTitles, next.sessionTitles) ?? {}
  const ptyHeadroom = reconcileValue(prev.ptyHeadroom, next.ptyHeadroom)
  const nextArchived = next.archivedChats?.length
    ? next.archivedChats
    : undefined
  const archivedChats =
    nextArchived && prev.archivedChats
      ? reconcileKeyedArray(prev.archivedChats, nextArchived, archivedChatKey)
      : nextArchived
  const nextError = next.error || undefined

  let changed =
    prev.connection !== next.connection ||
    prev.socketPath !== next.socketPath ||
    prev.version !== next.version ||
    prev.coreName !== next.coreName ||
    prev.herdrAppAvailable !== next.herdrAppAvailable ||
    features !== prev.features ||
    terminals !== prev.terminals ||
    machines !== prev.machines ||
    templates !== prev.templates ||
    docs !== prev.docs ||
    sessionTitles !== prev.sessionTitles ||
    ptyHeadroom !== prev.ptyHeadroom ||
    archivedChats !== prev.archivedChats ||
    prev.pastChatsCount !== next.pastChatsCount ||
    (prev.error || undefined) !== nextError

  let optionalOut: Record<string, unknown> | undefined
  for (const key of OPTIONAL_RECORDS) {
    const p = prev[key] as Record<string, unknown> | undefined
    const n = next[key] as Record<string, unknown> | undefined
    if (p === undefined && n === undefined) continue
    const merged = reconcileRecord(p, n, true)
    if (merged !== p) changed = true
    if (merged) {
      if (!optionalOut) optionalOut = {}
      optionalOut[key] = merged
    }
  }

  const sidebarTree = next.sidebarTree
    ? prev.sidebarTree === next.sidebarTree
      ? prev.sidebarTree
      : reconcileSidebarTree(
          prev.sidebarTree,
          next.sidebarTree,
          forceRebindSidebar || terminals !== next.terminals
            ? indexTerminals(terminals)
            : undefined,
        )
    : undefined
  if (sidebarTree !== prev.sidebarTree) changed = true

  if (!changed) return prev
  return {
    connection: next.connection,
    socketPath: next.socketPath,
    version: next.version,
    coreName: next.coreName,
    herdrAppAvailable: next.herdrAppAvailable,
    features,
    terminals,
    machines,
    templates,
    docs,
    sessionTitles,
    ...optionalOut,
    ...(ptyHeadroom ? { ptyHeadroom } : {}),
    ...(archivedChats ? { archivedChats } : {}),
    ...(next.pastChatsCount !== undefined
      ? { pastChatsCount: next.pastChatsCount }
      : {}),
    ...(nextError ? { error: nextError } : {}),
    ...(sidebarTree ? { sidebarTree } : {}),
  } as HerdrSnapshot
}

function indexKeyedList<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
): { byKey: Map<string, T>; order: string[] } {
  const byKey = new Map<string, T>()
  const order = new Array<string>(items.length)
  for (let i = 0; i < items.length; i++) {
    const k = keyOf(items[i]!)
    byKey.set(k, items[i]!)
    order[i] = k
  }
  return { byKey, order }
}

function diffKeyedList<T>(
  prev: readonly T[],
  next: readonly T[],
  keyOf: (item: T) => string,
  unchangedOut?: Map<string, T>,
): ListDelta<T> | undefined {
  if (prev === next) {
    if (unchangedOut) {
      for (let i = 0; i < prev.length; i++) {
        unchangedOut.set(keyOf(prev[i]!), prev[i]!)
      }
    }
    return undefined
  }
  const prevLen = prev.length
  const nextLen = next.length
  if (prevLen === nextLen) {
    let sameOrder = true
    let upsert: T[] | undefined
    for (let i = 0; i < nextLen; i++) {
      const pk = keyOf(prev[i]!)
      if (pk !== keyOf(next[i]!)) {
        sameOrder = false
        break
      }
      if (isEqualJson(prev[i]!, next[i]!)) unchangedOut?.set(pk, prev[i]!)
      else {
        if (!upsert) upsert = []
        upsert.push(next[i]!)
      }
    }
    if (sameOrder) return upsert ? { upsert } : undefined
    unchangedOut?.clear()
  }

  const { byKey: prevByKey, order: prevOrder } = indexKeyedList(prev, keyOf)
  const nextKeys = new Set<string>()
  const nextOrder = new Array<string>(nextLen)
  const upsert: T[] = []
  for (let i = 0; i < nextLen; i++) {
    const item = next[i]!
    const k = keyOf(item)
    nextKeys.add(k)
    nextOrder[i] = k
    const old = prevByKey.get(k)
    if (old === undefined || !isEqualJson(old, item)) upsert.push(item)
    else unchangedOut?.set(k, old)
  }
  const remove = prevOrder.filter((k) => !nextKeys.has(k))
  const orderChanged = !sameStringArray(prevOrder, nextOrder)
  if (!upsert.length && !remove.length && !orderChanged) return undefined
  return {
    ...(upsert.length ? { upsert } : {}),
    ...(remove.length ? { remove } : {}),
    ...(orderChanged ? { order: nextOrder } : {}),
  }
}

function applyKeyedListDelta<T>(
  prev: readonly T[],
  delta: ListDelta<T>,
  keyOf: (item: T) => string,
): T[] | null {
  const { byKey, order: prevOrder } = indexKeyedList(prev, keyOf)
  for (const key of delta.remove ?? []) byKey.delete(key)
  for (const item of delta.upsert ?? []) byKey.set(keyOf(item), item)
  const order = delta.order ?? prevOrder.filter((key) => byKey.has(key))
  if (order.length !== byKey.size) return null
  const out = new Array<T>(order.length)
  const placed = new Set<string>()
  for (let i = 0; i < order.length; i++) {
    const key = order[i]!
    const item = byKey.get(key)
    if (placed.has(key) || item === undefined) return null
    placed.add(key)
    out[i] = item
  }
  return out
}

function diffRecord<T>(
  prev: Readonly<Record<string, T>> | undefined,
  next: Readonly<Record<string, T>> | undefined,
): RecordDelta<T> | undefined {
  if (prev === next) return undefined
  let set: Record<string, T> | undefined
  let remove: string[] | undefined
  let nextCount = 0
  if (next) {
    for (const k in next) {
      nextCount++
      const nv = next[k]!
      const old = prev ? prev[k] : undefined
      if (old !== nv && (old === undefined || !isEqualJson(old, nv))) {
        if (!set) set = {}
        set[k] = nv
      }
    }
  }
  if (prev) {
    let prevCount = 0
    for (const _ in prev) prevCount++
    if (!next || prevCount > nextCount || set !== undefined) {
      for (const k in prev) {
        if (!(next && Object.hasOwn(next, k))) {
          if (!remove) remove = []
          remove.push(k)
        }
      }
    }
  }
  return set || remove
    ? { ...(set ? { set } : {}), ...(remove ? { remove } : {}) }
    : undefined
}

function applyRecordDelta<T>(
  prev: Readonly<Record<string, T>> | undefined,
  delta: RecordDelta<T>,
): Record<string, T> {
  const next: Record<string, T> = { ...(prev ?? {}) }
  for (const key of delta.remove ?? []) delete next[key]
  if (delta.set) Object.assign(next, delta.set)
  return next
}

/** Computes a minimal incremental delta turning `prev` into `next`, or `null` if identical. */
export function diffHerdrSnapshot(
  prev: HerdrSnapshot,
  next: HerdrSnapshot,
): HerdrSnapshotDelta | null {
  if (prev === next) return null
  const set: Record<string, unknown> = {}
  const unset: NonNullable<HerdrSnapshotDelta['unset']> = []
  let hasSet = false
  const put = (key: string, val: unknown) => {
    set[key] = val
    hasSet = true
  }
  for (const key of REQUIRED_SCALARS) {
    if (prev[key] !== next[key]) put(key, next[key])
  }
  if (!sameStringArray(prev.features, next.features)) {
    put('features', next.features)
  }
  if (!isEqualJson(prev.ptyHeadroom, next.ptyHeadroom)) {
    if (next.ptyHeadroom) put('ptyHeadroom', next.ptyHeadroom)
    else if (prev.ptyHeadroom) unset.push('ptyHeadroom')
  }
  if (prev.pastChatsCount !== next.pastChatsCount) {
    if (next.pastChatsCount !== undefined) {
      put('pastChatsCount', next.pastChatsCount)
    } else if (prev.pastChatsCount !== undefined) unset.push('pastChatsCount')
  }
  if (prev.error !== next.error) {
    if (next.error) put('error', next.error)
    else if (prev.error) unset.push('error')
  }

  const lists: Record<string, unknown> = {}
  const unchangedTerminals =
    prev.sidebarTree &&
    next.sidebarTree &&
    prev.sidebarTree !== next.sidebarTree
      ? new Map<string, HerdrTerminal>()
      : undefined
  for (const [key, keyOf] of REQUIRED_LISTS) {
    const d = diffKeyedList(
      prev[key],
      next[key],
      keyOf,
      key === 'terminals'
        ? (unchangedTerminals as Map<string, unknown> | undefined)
        : undefined,
    )
    if (d) lists[key] = d
  }
  const prevArchived = prev.archivedChats ?? []
  const nextArchived = next.archivedChats ?? []
  if (prevArchived.length > 0 && nextArchived.length === 0) {
    unset.push('archivedChats')
  } else {
    const d = diffKeyedList(prevArchived, nextArchived, archivedChatKey)
    if (d) lists.archivedChats = d
  }

  const records: Record<string, unknown> = {}
  for (const key of REQUIRED_RECORDS) {
    const d = diffRecord(
      prev[key] as Record<string, unknown>,
      next[key] as Record<string, unknown>,
    )
    if (d) records[key] = d
  }
  for (const key of OPTIONAL_RECORDS) {
    const p = prev[key] as Record<string, unknown> | undefined
    const n = next[key] as Record<string, unknown> | undefined
    if (!hasOwnKeys(n)) {
      if (hasOwnKeys(p)) unset.push(key)
    } else {
      const d = diffRecord(p, n)
      if (d) records[key] = d
    }
  }

  const reconciledTree =
    next.sidebarTree && prev.sidebarTree
      ? reconcileSidebarTree(
          prev.sidebarTree,
          next.sidebarTree,
          unchangedTerminals,
        )
      : next.sidebarTree
  const sidebarTreeChanged = reconciledTree !== prev.sidebarTree
  if (!reconciledTree && prev.sidebarTree) unset.push('sidebarTree')

  const hasLists = hasOwnKeys(lists)
  const hasRecords = hasOwnKeys(records)
  if (
    !hasSet &&
    !unset.length &&
    !hasLists &&
    !hasRecords &&
    !sidebarTreeChanged
  ) {
    return null
  }
  return {
    ...(hasSet ? { set: set as HerdrSnapshotDelta['set'] } : {}),
    ...(unset.length ? { unset } : {}),
    ...(hasLists ? { lists: lists as HerdrSnapshotDelta['lists'] } : {}),
    ...(hasRecords
      ? { records: records as HerdrSnapshotDelta['records'] }
      : {}),
    ...(sidebarTreeChanged && reconciledTree
      ? { sidebarTree: reconciledTree }
      : {}),
  }
}

/** Applies `delta` onto `prev`, preserving references for all untouched subtrees. */
export function applyHerdrSnapshotDelta(
  prev: HerdrSnapshot,
  delta: HerdrSnapshotDelta,
): HerdrSnapshot | null {
  const next: HerdrSnapshot = { ...prev }
  const nextRec = next as Record<string, unknown>
  for (const key of delta.unset ?? []) delete next[key]
  if (delta.set) Object.assign(next, delta.set)

  if (delta.lists) {
    for (const [key, keyOf] of REQUIRED_LISTS) {
      const d = delta.lists[key]
      if (!d) continue
      const applied = applyKeyedListDelta(
        prev[key],
        d as ListDelta<unknown>,
        keyOf,
      )
      if (!applied) return null
      nextRec[key] = applied
    }
    if (delta.lists.archivedChats) {
      const applied = applyKeyedListDelta(
        prev.archivedChats ?? [],
        delta.lists.archivedChats,
        archivedChatKey,
      )
      if (!applied) return null
      if (applied.length > 0) next.archivedChats = applied
      else delete next.archivedChats
    }
  }

  if (delta.records) {
    for (const key of REQUIRED_RECORDS) {
      const d = delta.records[key] as RecordDelta<unknown> | undefined
      if (d)
        nextRec[key] = applyRecordDelta(prev[key] as Record<string, unknown>, d)
    }
    for (const key of OPTIONAL_RECORDS) {
      const d = delta.records[key] as RecordDelta<unknown> | undefined
      if (!d) continue
      const merged = applyRecordDelta(
        prev[key] as Record<string, unknown> | undefined,
        d,
      )
      if (hasOwnKeys(merged)) nextRec[key] = merged
      else delete next[key]
    }
  }

  if (delta.sidebarTree) next.sidebarTree = delta.sidebarTree
  return reconcileHerdrSnapshot(prev, next, Boolean(delta.sidebarTree))
}

/** Per-client snapshot sender emitting full frames on connect/reconnect and deltas in steady state. */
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
        !lastSent ||
        lastSent.connection !== snapshot.connection ||
        snapshot.connection !== 'connected'
      const delta = lastSent ? diffHerdrSnapshot(lastSent, snapshot) : null
      if (lastSent && !delta) return false
      const frame: HerdrSnapshotDeltaFrame =
        !mustSendFull && delta
          ? { seq: ++seq, kind: 'delta', delta: { ...delta, seq } }
          : { seq: ++seq, kind: 'full', snapshot }
      const ok = send(frame)
      lastSent = ok ? snapshot : null
      return ok
    },
  }
}

/** Renderer/client receiver enforcing strict `seq === lastSeq + 1` continuity and monotonic resync guards. */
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

  const apply = (snap: HerdrSnapshot, seq: number | null) => {
    resyncTask = null
    generation += 1
    lastSnapshot = snap
    lastSeq = seq
    options.onSnapshot(snap)
  }

  const requestResync = () => {
    if (resyncTask) return
    const reqGen = generation
    const task = options
      .fetchFull()
      .then((full) => {
        if (generation === reqGen) apply(full, null)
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
    onFrame(frame) {
      if (frame.kind === 'full' && frame.snapshot) {
        apply(frame.snapshot, frame.seq)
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
          apply(next, frame.seq)
          return
        }
      }
      lastSeq = null
      requestResync()
    },
    onLegacyFullSnapshot: (snapshot) => apply(snapshot, null),
    async getSnapshot() {
      const reqGen = generation
      const full = await options.fetchFull()
      if (generation !== reqGen && lastSnapshot !== null) return lastSnapshot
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
