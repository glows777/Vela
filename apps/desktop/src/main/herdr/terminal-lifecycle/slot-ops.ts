/**
 * Pure per-terminal slot record helpers, coherent overlay projection, and
 * single-source facet publisher for `TerminalLifecycleStore` and Herdr sidecars.
 * Strictly Electron-free.
 */

import type { HerdrSnapshot, HerdrTerminal } from '../../../shared/herdr.ts'
import type {
  HerdrMapOverlayKey,
  HerdrOverlayPatch,
} from '../client-snapshot.ts'
import {
  deriveEffectiveStatusState,
  deriveTerminalLifecyclePhase,
  extractTerminalProjectOwnership,
  isAllowedPhaseTransition,
  type TerminalFacetKey,
  type TerminalFacetValueMap,
  type TerminalLifecycleEvent,
  type TerminalLifecyclePhase,
  type TerminalLifecycleRecord,
  type TerminalLifecycleTransitionReason,
  type TerminalProjectOwnership,
  type TerminalScreenSnapshot,
  type TerminalStartupBlockInfo,
} from './state-machine.ts'

const FACET_TO_OVERLAY_KEY: Readonly<
  Record<TerminalFacetKey, HerdrMapOverlayKey>
> = {
  sessionTitle: 'sessionTitles',
  queue: 'queues',
  sleep: 'sleeping',
  transportRetry: 'transportRetries',
  scheduledSend: 'scheduledSends',
  snooze: 'snoozed',
  ongoing: 'ongoing',
  activeSubagents: 'activeSubagents',
  disconnected: 'disconnected',
  statusOverride: 'statusOverrides',
}

const VOLATILE_FACETS: readonly TerminalFacetKey[] = [
  'sessionTitle',
  'queue',
  'transportRetry',
  'ongoing',
  'activeSubagents',
  'disconnected',
  'statusOverride',
]

export const ALL_FACETS: readonly TerminalFacetKey[] = [
  'sessionTitle',
  'queue',
  'sleep',
  'transportRetry',
  'scheduledSend',
  'snooze',
  'ongoing',
  'activeSubagents',
  'disconnected',
  'statusOverride',
]

type MutableTerminalFacets = {
  [K in TerminalFacetKey]: TerminalFacetValueMap[K] | null
}

export type MutableTerminalSlot = MutableTerminalFacets & {
  address: string
  phase: TerminalLifecyclePhase
  phaseEnteredAtMs: number
  raw: HerdrTerminal | null
  rawStatusState: string | null
  effectiveStatusState: string | null
  turn: number
  statusMs: number | null
  createdMs: number | null
  lastActiveAtMs: number
  isReplacing: boolean
  startup: {
    startedAtMs: number | null
    consumedCreatedMs: number | null
    blocked: TerminalStartupBlockInfo | null
  }
  screen: TerminalScreenSnapshot | null
  ownership: TerminalProjectOwnership | null
  record: TerminalLifecycleRecord
}

export function setSlotFacet<K extends TerminalFacetKey>(
  slot: MutableTerminalSlot,
  key: K,
  value: TerminalFacetValueMap[K] | null,
): void {
  const facets: MutableTerminalFacets = slot
  facets[key] = value
}

export function getSlotFacet<K extends TerminalFacetKey>(
  slot: MutableTerminalSlot,
  key: K,
): TerminalFacetValueMap[K] | null {
  const facets: MutableTerminalFacets = slot
  return facets[key]
}

export function freezeSlot(slot: MutableTerminalSlot): TerminalLifecycleRecord {
  return {
    address: slot.address,
    phase: slot.phase,
    phaseEnteredAtMs: slot.phaseEnteredAtMs,
    raw: slot.raw,
    rawStatusState: slot.rawStatusState,
    effectiveStatusState: slot.effectiveStatusState,
    turn: slot.turn,
    statusMs: slot.statusMs,
    createdMs: slot.createdMs,
    lastActiveAtMs: slot.lastActiveAtMs,
    isReplacing: slot.isReplacing,
    startup: { ...slot.startup },
    screen: slot.screen,
    ownership: slot.ownership,
    sessionTitle: slot.sessionTitle,
    queue: slot.queue,
    sleep: slot.sleep,
    transportRetry: slot.transportRetry,
    scheduledSend: slot.scheduledSend,
    snooze: slot.snooze,
    ongoing: slot.ongoing,
    activeSubagents: slot.activeSubagents,
    disconnected: slot.disconnected,
    statusOverride: slot.statusOverride,
  }
}

export function createEmptySlot(
  address: string,
  nowMs: number,
): MutableTerminalSlot {
  const slot: MutableTerminalSlot = {
    address,
    phase: 'idle',
    phaseEnteredAtMs: nowMs,
    raw: null,
    rawStatusState: null,
    effectiveStatusState: null,
    turn: 0,
    statusMs: null,
    createdMs: null,
    lastActiveAtMs: 0,
    isReplacing: false,
    startup: { startedAtMs: null, consumedCreatedMs: null, blocked: null },
    screen: null,
    ownership: null,
    sessionTitle: null,
    queue: null,
    sleep: null,
    transportRetry: null,
    scheduledSend: null,
    snooze: null,
    ongoing: null,
    activeSubagents: null,
    disconnected: null,
    statusOverride: null,
    record: null as unknown as TerminalLifecycleRecord,
  }
  slot.record = freezeSlot(slot)
  return slot
}

export function hasPersistentFacet(slot: MutableTerminalSlot): boolean {
  return (
    slot.sleep !== null || slot.snooze !== null || slot.scheduledSend !== null
  )
}

export function hasAnyFacetOrState(slot: MutableTerminalSlot): boolean {
  if (slot.raw !== null || slot.isReplacing || slot.startup.blocked !== null) {
    return true
  }
  for (const key of ALL_FACETS) {
    if (slot[key] !== null) return true
  }
  return false
}

function hasTerminalMetadataChanged(
  prev: HerdrTerminal | null,
  next: HerdrTerminal,
): boolean {
  if (!prev) return true
  return (
    prev.state !== next.state ||
    prev.title !== next.title ||
    prev.cwd !== next.cwd ||
    prev.pid !== next.pid ||
    prev.foreground?.pid !== next.foreground?.pid ||
    prev.foreground?.name !== next.foreground?.name ||
    prev.foreground?.cwd !== next.foreground?.cwd ||
    prev.reported !== next.reported ||
    prev.labels !== next.labels
  )
}

function projectedFacetValue<K extends TerminalFacetKey>(
  slot: MutableTerminalSlot,
  key: K,
): TerminalFacetValueMap[K] | null {
  const value = getSlotFacet(slot, key)
  if (value === null) return null
  if (
    slot.sleep !== null &&
    (key === 'disconnected' ||
      key === 'statusOverride' ||
      key === 'activeSubagents' ||
      key === 'ongoing')
  ) {
    return null
  }
  if (
    slot.disconnected !== null &&
    (key === 'statusOverride' || key === 'activeSubagents')
  ) {
    return null
  }
  if (slot.snooze !== null && key === 'activeSubagents') {
    return null
  }
  return value
}

export function projectOverlaysFromSlots(
  slots: ReadonlyMap<string, MutableTerminalSlot>,
  keys: Iterable<TerminalFacetKey> = ALL_FACETS,
): HerdrOverlayPatch {
  const patch: HerdrOverlayPatch = {}
  for (const facetKey of keys) {
    const overlayKey = FACET_TO_OVERLAY_KEY[facetKey]
    const record: Record<string, unknown> = {}
    for (const [address, slot] of slots) {
      const value = projectedFacetValue(slot, facetKey)
      if (value !== null) record[address] = value
    }
    ;(patch as Record<string, unknown>)[overlayKey] = record
  }
  return patch
}

export function markDependentOverlaysDirty(
  dirty: Set<TerminalFacetKey>,
  key: TerminalFacetKey,
  slot: MutableTerminalSlot,
): void {
  dirty.add(key)
  if (key === 'sleep') {
    if (slot.disconnected !== null) dirty.add('disconnected')
    if (slot.statusOverride !== null) dirty.add('statusOverride')
    if (slot.activeSubagents !== null) dirty.add('activeSubagents')
    if (slot.ongoing !== null) dirty.add('ongoing')
  } else if (key === 'disconnected') {
    if (slot.statusOverride !== null) dirty.add('statusOverride')
    if (slot.activeSubagents !== null) dirty.add('activeSubagents')
  } else if (key === 'snooze') {
    if (slot.activeSubagents !== null) dirty.add('activeSubagents')
  }
}

export function syncUnownedFacetsForAddress(
  slot: MutableTerminalSlot,
  address: string,
  snapshot: HerdrSnapshot,
  ownedFacets: ReadonlySet<TerminalFacetKey>,
): void {
  const sync = <K extends TerminalFacetKey>(
    facetKey: K,
    source: Readonly<Record<string, TerminalFacetValueMap[K]>> | undefined,
  ) => {
    if (ownedFacets.has(facetKey)) return
    setSlotFacet(slot, facetKey, source?.[address] ?? null)
  }
  sync('sessionTitle', snapshot.sessionTitles)
  sync('queue', snapshot.queues)
  sync('sleep', snapshot.sleeping)
  sync('transportRetry', snapshot.transportRetries)
  sync('scheduledSend', snapshot.scheduledSends)
  sync('snooze', snapshot.snoozed)
  sync('ongoing', snapshot.ongoing)
  sync('activeSubagents', snapshot.activeSubagents)
  sync('disconnected', snapshot.disconnected)
}

export function recomputeSlotTransition(params: {
  slot: MutableTerminalSlot
  nowMs: number
  reason: TerminalLifecycleTransitionReason
  isBaseline: boolean
  snapshot: HerdrSnapshot | null
  events: TerminalLifecycleEvent[]
}): void {
  const { slot, nowMs, reason, isBaseline, snapshot, events } = params
  const prevRecord = slot.record
  const prevPhase = slot.phase
  const prevRawStatus = slot.rawStatusState
  const prevEffectiveStatus = slot.effectiveStatusState
  const prevTurn = prevRecord.turn
  const prevStatusMs = prevRecord.statusMs

  const nextRawStatus =
    slot.raw === null
      ? null
      : slot.raw.state === 'live'
        ? (slot.raw.status?.state ?? null)
        : 'finished'
  const nextEffectiveStatus = deriveEffectiveStatusState(slot)
  const desiredPhase = deriveTerminalLifecyclePhase(slot, nowMs)

  let nextPhase = prevPhase
  if (
    desiredPhase !== prevPhase &&
    isAllowedPhaseTransition(prevPhase, desiredPhase)
  ) {
    nextPhase = desiredPhase
  }

  slot.rawStatusState = nextRawStatus
  slot.effectiveStatusState = nextEffectiveStatus
  if (nextPhase !== prevPhase) {
    slot.phase = nextPhase
    slot.phaseEnteredAtMs = nowMs
  }
  slot.record = freezeSlot(slot)

  if (nextPhase !== prevPhase) {
    events.push({
      type: 'phase_changed',
      address: slot.address,
      previousPhase: prevPhase,
      phase: nextPhase,
      previous: prevRecord,
      current: slot.record,
      reason,
      isBaseline,
      snapshot,
      timestampMs: nowMs,
    })
  }

  if (
    prevRawStatus !== nextRawStatus ||
    prevEffectiveStatus !== nextEffectiveStatus ||
    prevTurn !== slot.turn ||
    prevStatusMs !== slot.statusMs
  ) {
    events.push({
      type: 'status_changed',
      address: slot.address,
      previousRawStatus: prevRawStatus,
      rawStatus: nextRawStatus,
      previousEffectiveStatus: prevEffectiveStatus,
      effectiveStatus: nextEffectiveStatus,
      previousTurn: prevTurn,
      turn: slot.turn,
      previous: prevRecord,
      current: slot.record,
      isBaseline,
      snapshot,
      timestampMs: nowMs,
    })
  }
}

/**
 * Routes a Herdr sidecar's facet map through `ManagedTerminalLifecycle` when
 * mounted, falling back cleanly to `HerdrClient.setOverlays` or a standalone
 * test mock setter when instantiated outside `HerdrRuntime`.
 */
export function publishTerminalFacet<K extends TerminalFacetKey>(
  facet: K,
  next: Readonly<Record<string, TerminalFacetValueMap[K]>>,
  targets: {
    lifecycle?: {
      replaceFacetMap?: <F extends TerminalFacetKey>(
        key: F,
        map: Readonly<Record<string, TerminalFacetValueMap[F]>>,
      ) => void
    } | null
    setOverlays?: (patch: HerdrOverlayPatch) => void
    legacySetter?: (
      map: Readonly<Record<string, TerminalFacetValueMap[K]>>,
    ) => void
  },
): void {
  if (targets.lifecycle?.replaceFacetMap) {
    targets.lifecycle.replaceFacetMap(facet, next)
    return
  }
  if (targets.setOverlays) {
    const overlayKey = FACET_TO_OVERLAY_KEY[facet]
    targets.setOverlays({ [overlayKey]: next } as HerdrOverlayPatch)
    return
  }
  targets.legacySetter?.(next)
}

/**
 * Updates `connectedMachines` in place from `machines` and returns the set of
 * machines that newly transitioned into `'connected'` after baseline connect.
 */
export function updateConnectedMachines(
  machines: readonly { name: string; state: string }[],
  connectedMachines: Set<string>,
  isBaseline: boolean,
): Set<string> {
  const reconnected = new Set<string>()
  const nextConnected = new Set<string>()
  for (const machine of machines) {
    if (machine.state !== 'connected') continue
    nextConnected.add(machine.name)
    if (!isBaseline && !connectedMachines.has(machine.name)) {
      reconnected.add(machine.name)
    }
  }
  connectedMachines.clear()
  for (const name of nextConnected) connectedMachines.add(name)
  return reconnected
}

export function resetSlotsForDisconnect(params: {
  slots: Map<string, MutableTerminalSlot>
  ownedFacets: ReadonlySet<TerminalFacetKey>
  dirtyOverlayFacets: Set<TerminalFacetKey>
  snapshot: HerdrSnapshot
  nowMs: number
}): void {
  const { slots, ownedFacets, dirtyOverlayFacets, snapshot, nowMs } = params
  for (const [address, slot] of [...slots.entries()]) {
    for (const key of VOLATILE_FACETS) {
      if (slot[key] !== null) {
        slot[key] = null
        if (ownedFacets.has(key)) dirtyOverlayFacets.add(key)
      }
    }
    slot.raw = null
    slot.screen = null
    slot.rawStatusState = null
    slot.effectiveStatusState = null
    if (!hasPersistentFacet(slot)) {
      slots.delete(address)
    } else {
      recomputeSlotTransition({
        slot,
        nowMs,
        reason: 'snapshot',
        isBaseline: false,
        snapshot,
        events: [],
      })
    }
  }
}

export function ingestRawTerminalIntoSlots(params: {
  slots: Map<string, MutableTerminalSlot>
  raw: HerdrTerminal
  snapshot: HerdrSnapshot
  nowMs: number
  isBaseline: boolean
  ownedFacets: ReadonlySet<TerminalFacetKey>
  resolveLeaseId?: (
    terminal: Pick<HerdrTerminal, 'address' | 'labels'>,
  ) => string | null
  events: TerminalLifecycleEvent[]
}): void {
  const {
    slots,
    raw,
    snapshot,
    nowMs,
    isBaseline,
    ownedFacets,
    resolveLeaseId,
    events,
  } = params
  const address = raw.address
  let slot = slots.get(address)
  const isNew = !slot || slot.raw === null
  if (!slot) {
    slot = createEmptySlot(address, nowMs)
    slots.set(address, slot)
  }

  const prevRaw = slot.raw
  const prevRecord = slot.record
  const incarnationReset =
    !isNew &&
    prevRaw !== null &&
    prevRaw.state !== 'live' &&
    raw.state === 'live' &&
    slot.phase === 'exited'
  if (incarnationReset) {
    slot.screen = null
    slot.startup = {
      startedAtMs: nowMs,
      consumedCreatedMs: null,
      blocked: null,
    }
    slot.disconnected = null
    slot.statusOverride = null
    if (prevRaw.created_ms !== raw.created_ms) {
      slot.snooze = null
    }
    slot.phase = 'starting'
    slot.phaseEnteredAtMs = nowMs
    slot.record = freezeSlot(slot)
    events.push({
      type: 'phase_changed',
      address,
      previousPhase: 'exited',
      phase: 'starting',
      previous: prevRecord,
      current: slot.record,
      reason: 'incarnation_reset',
      isBaseline,
      snapshot,
      timestampMs: nowMs,
    })
  }

  syncUnownedFacetsForAddress(slot, address, snapshot, ownedFacets)
  if (
    isNew &&
    slot.phase === 'exited' &&
    raw.state === 'live' &&
    slot.createdMs !== null &&
    slot.createdMs !== raw.created_ms
  ) {
    slot.snooze = null
  }
  slot.raw = raw
  slot.turn = raw.turn
  slot.statusMs = raw.status_ms
  slot.createdMs = raw.created_ms
  slot.ownership = extractTerminalProjectOwnership(
    raw,
    resolveLeaseId?.(raw) ?? null,
  )

  const observed = Math.max(raw.status_ms ?? 0, raw.created_ms ?? 0)
  const active =
    raw.state === 'live' &&
    (raw.status?.state === 'working' ||
      raw.status?.state === 'blocked' ||
      (slot.activeSubagents?.count ?? 0) > 0 ||
      (slot.ownership !== null &&
        (raw.status?.state === 'error' ||
          slot.ongoing?.blocksAutoSleep === true)))
  if (active) {
    slot.lastActiveAtMs = Math.max(slot.lastActiveAtMs, nowMs)
  } else if (observed > slot.lastActiveAtMs) {
    slot.lastActiveAtMs = observed
  }

  if (isNew) {
    slot.rawStatusState =
      raw.state === 'live' ? (raw.status?.state ?? null) : 'finished'
    slot.effectiveStatusState = deriveEffectiveStatusState(slot)
    slot.phase = deriveTerminalLifecyclePhase(slot, nowMs)
    slot.phaseEnteredAtMs = nowMs
    slot.record = freezeSlot(slot)
    events.push({
      type: 'terminal_appeared',
      address,
      record: slot.record,
      isBaseline,
      snapshot,
      timestampMs: nowMs,
    })
    return
  }

  const updated = hasTerminalMetadataChanged(prevRaw, raw)
  recomputeSlotTransition({
    slot,
    nowMs,
    reason: incarnationReset ? 'incarnation_reset' : 'snapshot',
    isBaseline,
    snapshot,
    events,
  })
  if (updated) {
    events.push({
      type: 'terminal_updated',
      address,
      previous: prevRecord,
      current: slot.record,
      snapshot,
      timestampMs: nowMs,
    })
  }
}
