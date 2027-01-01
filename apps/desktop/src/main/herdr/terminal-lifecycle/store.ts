/**
 * Single authoritative per-terminal lifecycle state store (`TerminalLifecycleStore`).
 *
 * Owns one unified `MutableTerminalSlot` per terminal address across
 * `HerdrRuntime` and `ProjectRuntime`, enforces the mutually-exclusive
 * 9-phase transition table (`state-machine.ts`), projects coherent per-terminal
 * overlays in a single batched write to `HerdrClient.setOverlays`, and
 * guarantees atomic `forgetTerminal` teardown and `migrateTerminal` relaunch.
 * Strictly Electron-free.
 */

import type {
  HerdrConnectionState,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../../shared/herdr.ts'
import { isEqualJson } from '../../../shared/structural-reconcile.ts'
import type { HerdrOverlayPatch } from '../client-snapshot.ts'
import type { TerminalScreenState } from '../screen-state/types.ts'
import {
  forgetTerminalStartupState,
  markTerminalAgentStarted,
  markTerminalStartupBlocked,
  migrateTerminalStartupState,
} from '../startup-readiness.ts'
import {
  type LifecycleEventStage,
  TerminalLifecycleEventBus,
  type TerminalLifecycleListener,
} from './event-bus.ts'
import { resolveRelaunchAliasTarget } from './sleep-records.ts'
import {
  ALL_FACETS,
  createEmptySlot,
  freezeSlot,
  getSlotFacet,
  hasAnyFacetOrState,
  hasPersistentFacet,
  ingestRawTerminalIntoSlots,
  type MutableTerminalSlot,
  markDependentOverlaysDirty,
  projectOverlaysFromSlots,
  recomputeSlotTransition,
  resetSlotsForDisconnect,
  setSlotFacet,
  syncUnownedFacetsForAddress,
  updateConnectedMachines,
} from './slot-ops.ts'
import type {
  TerminalFacetKey,
  TerminalFacetValueMap,
  TerminalLifecycleEvent,
  TerminalLifecycleForgetReason,
  TerminalLifecycleMigrateReason,
  TerminalLifecyclePhase,
  TerminalLifecycleRecord,
  TerminalStartupBlockInfo,
} from './state-machine.ts'

const RELAUNCH_ALIAS_TTL_MS = 60_000

export type TerminalForgetOptions = {
  reason?: TerminalLifecycleForgetReason
  cancelRetry?: boolean
}

export type TerminalTeardownHandler = (
  address: string,
  options: Required<TerminalForgetOptions>,
) => void

export type TerminalMigrationHandler = (
  oldAddress: string,
  newAddress: string,
  reason: TerminalLifecycleMigrateReason,
) => void

export type TerminalLifecycleStoreOptions = {
  now?: () => number
  publishOverlays?: (patch: HerdrOverlayPatch) => void
  resolveLeaseId?: (
    terminal: Pick<HerdrTerminal, 'address' | 'labels'>,
  ) => string | null
}

export class TerminalLifecycleStore {
  private readonly now: () => number
  private readonly publishOverlays?: (patch: HerdrOverlayPatch) => void
  private readonly resolveLeaseId?: (
    terminal: Pick<HerdrTerminal, 'address' | 'labels'>,
  ) => string | null
  private readonly bus = new TerminalLifecycleEventBus()
  private readonly slots = new Map<string, MutableTerminalSlot>()
  private readonly relaunchAliases = new Map<
    string,
    { target: string; expiresAtMs: number }
  >()
  private readonly teardownHandlers = new Set<TerminalTeardownHandler>()
  private readonly migrationHandlers = new Set<TerminalMigrationHandler>()
  private readonly ownedFacets = new Set<TerminalFacetKey>()
  private readonly dirtyOverlayFacets = new Set<TerminalFacetKey>()
  private readonly connectedMachines = new Set<string>()

  private readonly pendingPostFlushEvents: TerminalLifecycleEvent[] = []
  private connection: HerdrConnectionState = 'disconnected'
  private wasConnected = false
  private lastObservedSnapshot: HerdrSnapshot | null = null
  private deferredSnapshot: HerdrSnapshot | null = null
  private inDispatch = false
  private batchDepth = 0
  private disposed = false

  constructor(options: TerminalLifecycleStoreOptions = {}) {
    this.now = options.now ?? Date.now
    this.publishOverlays = options.publishOverlays
    this.resolveLeaseId = options.resolveLeaseId
  }

  subscribe(
    listener: TerminalLifecycleListener,
    stage: LifecycleEventStage = 'state',
  ): () => void {
    return this.disposed ? () => {} : this.bus.subscribe(listener, stage)
  }

  registerTeardownHandler(handler: TerminalTeardownHandler): () => void {
    if (this.disposed) return () => {}
    this.teardownHandlers.add(handler)
    return () => {
      this.teardownHandlers.delete(handler)
    }
  }

  registerMigrationHandler(handler: TerminalMigrationHandler): () => void {
    if (this.disposed) return () => {}
    this.migrationHandlers.add(handler)
    return () => {
      this.migrationHandlers.delete(handler)
    }
  }

  getTerminal(address: string): TerminalLifecycleRecord | null {
    return this.slots.get(address)?.record ?? null
  }

  getPhase(address: string): TerminalLifecyclePhase | null {
    return this.slots.get(address)?.phase ?? null
  }

  listTerminals(): TerminalLifecycleRecord[] {
    return [...this.slots.values()].map((slot) => slot.record)
  }

  listByPhase(phase: TerminalLifecyclePhase): TerminalLifecycleRecord[] {
    const out: TerminalLifecycleRecord[] = []
    for (const slot of this.slots.values()) {
      if (slot.phase === phase) out.push(slot.record)
    }
    return out
  }

  getSlotCount(): number {
    return this.slots.size
  }

  getLastActiveAtMs(address: string): number {
    return this.slots.get(address)?.lastActiveAtMs ?? 0
  }

  touchActivity(address: string, atMs = this.now()): void {
    if (this.disposed) return
    const slot = this.slots.get(address)
    if (!slot || atMs <= slot.lastActiveAtMs) return
    slot.lastActiveAtMs = atMs
    slot.record = freezeSlot(slot)
  }

  resolveLiveAlias(
    address: string,
    terminals: readonly HerdrTerminal[] = [],
  ): string {
    return resolveRelaunchAliasTarget(
      this.relaunchAliases,
      address,
      this.now(),
      terminals,
    )
  }

  batch<T>(fn: () => T): T {
    this.batchDepth += 1
    try {
      return fn()
    } finally {
      this.batchDepth -= 1
      if (this.batchDepth === 0) {
        const wasInDispatch = this.inDispatch
        this.inDispatch = true
        try {
          this.flushDirtyOverlays()
          const postEvents = this.pendingPostFlushEvents.splice(0)
          for (const ev of postEvents) this.bus.emitStage('broadcast', ev)
          for (const ev of postEvents) this.bus.emitStage('dispatch', ev)
          if (!wasInDispatch) this.drainDeferredSnapshots()
        } finally {
          this.inDispatch = wasInDispatch
        }
      }
    }
  }

  setFacet<K extends TerminalFacetKey>(
    key: K,
    address: string,
    value: TerminalFacetValueMap[K] | null,
  ): void {
    if (this.disposed) return
    this.ownedFacets.add(key)
    const nowMs = this.now()
    let slot = this.slots.get(address)
    if (!slot && value === null) return
    if (!slot) {
      slot = createEmptySlot(address, nowMs)
      this.slots.set(address, slot)
    }
    const prevVal = getSlotFacet(slot, key)
    if (
      prevVal === value ||
      (prevVal && value && isEqualJson(prevVal, value))
    ) {
      return
    }
    const events: TerminalLifecycleEvent[] = []
    setSlotFacet(slot, key, value)
    markDependentOverlaysDirty(this.dirtyOverlayFacets, key, slot)
    recomputeSlotTransition({
      slot,
      nowMs,
      reason: 'facet',
      isBaseline: false,
      snapshot: null,
      events,
    })
    if (!hasAnyFacetOrState(slot)) this.slots.delete(address)
    this.emitStaged(events)
  }

  replaceFacetMap<K extends TerminalFacetKey>(
    key: K,
    next: Readonly<Record<string, TerminalFacetValueMap[K]>>,
  ): void {
    if (this.disposed) return
    this.ownedFacets.add(key)
    const nowMs = this.now()
    const nextAddrs = new Set(Object.keys(next))
    const events: TerminalLifecycleEvent[] = []
    let changed = false

    for (const [address, slot] of [...this.slots.entries()]) {
      if (nextAddrs.has(address) || slot[key] === null) continue
      slot[key] = null
      changed = true
      markDependentOverlaysDirty(this.dirtyOverlayFacets, key, slot)
      recomputeSlotTransition({
        slot,
        nowMs,
        reason: 'facet',
        isBaseline: false,
        snapshot: null,
        events,
      })
      if (!hasAnyFacetOrState(slot)) this.slots.delete(address)
    }

    for (const [address, value] of Object.entries(next)) {
      let slot = this.slots.get(address)
      if (!slot) {
        slot = createEmptySlot(address, nowMs)
        this.slots.set(address, slot)
      }
      const prevVal = getSlotFacet(slot, key)
      if (
        prevVal === value ||
        (prevVal !== null && isEqualJson(prevVal, value))
      ) {
        continue
      }
      setSlotFacet(slot, key, value)
      changed = true
      markDependentOverlaysDirty(this.dirtyOverlayFacets, key, slot)
      recomputeSlotTransition({
        slot,
        nowMs,
        reason: 'facet',
        isBaseline: false,
        snapshot: null,
        events,
      })
    }

    if (changed) {
      this.dirtyOverlayFacets.add(key)
      this.emitStaged(events)
    }
  }

  markStarted(address: string, nowMs = this.now()): void {
    if (this.disposed) return
    const trimmed = address.trim()
    if (!trimmed) return
    markTerminalAgentStarted(trimmed, nowMs)
    const slot = this.ensureSlot(trimmed, nowMs)
    slot.startup = { ...slot.startup, startedAtMs: nowMs, blocked: null }
    this.recomputeAndEmit(slot, nowMs, 'startup_marked')
  }

  markStartupBlocked(address: string, info: TerminalStartupBlockInfo): void {
    if (this.disposed) return
    const trimmed = address.trim()
    if (!trimmed) return
    markTerminalStartupBlocked(trimmed, true, info.blockedAtMs)
    const slot = this.ensureSlot(trimmed, info.blockedAtMs)
    slot.startup = {
      ...slot.startup,
      startedAtMs: slot.startup.startedAtMs ?? info.blockedAtMs,
      blocked: info,
    }
    this.recomputeAndEmit(slot, info.blockedAtMs, 'startup_blocked')
  }

  clearStartupBlocked(address: string): void {
    if (this.disposed) return
    const trimmed = address.trim()
    if (!trimmed) return
    const nowMs = this.now()
    markTerminalStartupBlocked(trimmed, false, nowMs)
    const slot = this.slots.get(trimmed)
    if (!slot) return
    const hadBlock = slot.startup.blocked !== null
    const hadModalScreen = slot.screen?.state.kind === 'modal_blocking'
    if (!hadBlock && !hadModalScreen) return
    if (hadBlock) slot.startup = { ...slot.startup, blocked: null }
    if (hadModalScreen) slot.screen = null
    this.recomputeAndEmit(slot, nowMs, 'startup_ready', true)
  }

  recordScreenState(
    address: string,
    state: TerminalScreenState,
    inspectedAtMs = this.now(),
  ): void {
    if (this.disposed) return
    const slot = this.slots.get(address)
    if (!slot) return
    slot.screen = { state, inspectedAtMs }
    if (state.kind === 'ready_for_input') {
      slot.startup = {
        ...slot.startup,
        startedAtMs: null,
        consumedCreatedMs: slot.createdMs ?? slot.startup.consumedCreatedMs,
        blocked: null,
      }
      markTerminalStartupBlocked(address, false, inspectedAtMs)
    }
    this.recomputeAndEmit(slot, inspectedAtMs, 'screen')
  }

  setReplacing(address: string, replacing: boolean): void {
    if (this.disposed) return
    const nowMs = this.now()
    let slot = this.slots.get(address)
    if (!slot && !replacing) return
    slot ??= this.ensureSlot(address, nowMs)
    if (slot.isReplacing === replacing) return
    slot.isReplacing = replacing
    this.recomputeAndEmit(
      slot,
      nowMs,
      replacing ? 'replace_started' : 'replace_finished',
      !replacing,
    )
  }

  forgetTerminal(address: string, options?: TerminalForgetOptions): void {
    if (this.disposed) return
    const normalized: Required<TerminalForgetOptions> = {
      reason: options?.reason ?? 'manual',
      cancelRetry: options?.cancelRetry ?? true,
    }
    const previous = this.slots.get(address)?.record ?? null
    this.batch(() => {
      this.dropSlotAndMarkDirty(address)
      for (const handler of [...this.teardownHandlers]) {
        handler(address, normalized)
      }
      this.dropSlotAndMarkDirty(address)
      forgetTerminalStartupState(address)
      this.relaunchAliases.delete(address)
      for (const [oldAddr, entry] of [...this.relaunchAliases.entries()]) {
        if (entry.target === address) this.relaunchAliases.delete(oldAddr)
      }
      this.emitStaged([
        {
          type: 'terminal_removed',
          address,
          previous,
          reason: normalized.reason,
          snapshot: null,
          timestampMs: this.now(),
        },
      ])
    })
  }

  migrateTerminal(
    oldAddress: string,
    newAddress: string,
    reason: TerminalLifecycleMigrateReason = 'external',
  ): TerminalLifecycleRecord | null {
    if (
      this.disposed ||
      !oldAddress ||
      !newAddress ||
      oldAddress === newAddress
    ) {
      return this.getTerminal(newAddress)
    }
    const nowMs = this.now()
    const previous = this.slots.get(oldAddress)?.record ?? null
    let current!: TerminalLifecycleRecord
    this.batch(() => {
      this.relaunchAliases.set(oldAddress, {
        target: newAddress,
        expiresAtMs: nowMs + RELAUNCH_ALIAS_TTL_MS,
      })
      migrateTerminalStartupState(oldAddress, newAddress, nowMs)

      const nextSlot = this.ensureSlot(newAddress, nowMs)
      nextSlot.lastActiveAtMs = Math.max(
        nextSlot.lastActiveAtMs,
        previous?.lastActiveAtMs ?? 0,
        nowMs,
      )
      if (!nextSlot.ownership && previous?.ownership) {
        nextSlot.ownership = previous.ownership
      }
      nextSlot.startup = {
        startedAtMs: nowMs,
        consumedCreatedMs: null,
        blocked: null,
      }

      const oldSlot = this.slots.get(oldAddress)
      if (oldSlot) {
        for (const key of ALL_FACETS) {
          if (oldSlot[key] !== null) {
            oldSlot[key] = null
            this.dirtyOverlayFacets.add(key)
          }
        }
        this.slots.delete(oldAddress)
      }

      for (const handler of [...this.migrationHandlers]) {
        handler(oldAddress, newAddress, reason)
      }
      recomputeSlotTransition({
        slot: nextSlot,
        nowMs,
        reason: 'migrated',
        isBaseline: false,
        snapshot: null,
        events: [],
      })
      current = nextSlot.record
      this.emitStaged([
        {
          type: 'terminal_migrated',
          oldAddress,
          newAddress,
          previous,
          current,
          reason,
          timestampMs: nowMs,
        },
      ])
    })
    return current
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed || snapshot === this.lastObservedSnapshot) return
    if (this.inDispatch) {
      this.deferredSnapshot = snapshot
      return
    }
    this.inDispatch = true
    try {
      this.deferredSnapshot = snapshot
      this.drainDeferredSnapshots()
    } finally {
      this.inDispatch = false
      this.deferredSnapshot = null
    }
  }

  projectOverlays(
    keys: Iterable<TerminalFacetKey> = ALL_FACETS,
  ): HerdrOverlayPatch {
    return projectOverlaysFromSlots(this.slots, keys)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const address of this.slots.keys()) {
      forgetTerminalStartupState(address)
    }
    this.bus.clear()
    this.slots.clear()
    this.relaunchAliases.clear()
    this.teardownHandlers.clear()
    this.migrationHandlers.clear()
    this.ownedFacets.clear()
    this.dirtyOverlayFacets.clear()
    this.pendingPostFlushEvents.length = 0
    this.connectedMachines.clear()
    this.lastObservedSnapshot = null
    this.deferredSnapshot = null
  }

  private ensureSlot(address: string, nowMs: number): MutableTerminalSlot {
    let slot = this.slots.get(address)
    if (!slot) {
      slot = createEmptySlot(address, nowMs)
      this.slots.set(address, slot)
    }
    return slot
  }

  private recomputeAndEmit(
    slot: MutableTerminalSlot,
    nowMs: number,
    reason:
      | 'startup_marked'
      | 'startup_blocked'
      | 'startup_ready'
      | 'screen'
      | 'replace_started'
      | 'replace_finished',
    pruneIfEmpty = false,
  ): void {
    const events: TerminalLifecycleEvent[] = []
    recomputeSlotTransition({
      slot,
      nowMs,
      reason,
      isBaseline: false,
      snapshot: null,
      events,
    })
    if (pruneIfEmpty && !hasAnyFacetOrState(slot)) {
      this.slots.delete(slot.address)
    }
    this.emitStaged(events)
  }

  private dropSlotAndMarkDirty(address: string): void {
    const existing = this.slots.get(address)
    if (!existing) return
    for (const key of ALL_FACETS) {
      if (existing[key] !== null) this.dirtyOverlayFacets.add(key)
    }
    this.slots.delete(address)
  }

  private drainDeferredSnapshots(): void {
    while (this.deferredSnapshot && !this.disposed) {
      const next = this.deferredSnapshot
      this.deferredSnapshot = null
      if (next !== this.lastObservedSnapshot) {
        this.lastObservedSnapshot = next
        this.processSnapshot(next)
      }
    }
  }

  private emitStaged(events: readonly TerminalLifecycleEvent[]): void {
    if (this.batchDepth > 0) {
      for (const ev of events) this.bus.emitStage('state', ev)
      for (const ev of events) this.bus.emitStage('notify', ev)
      if (events.length > 0) this.pendingPostFlushEvents.push(...events)
      return
    }
    const wasInDispatch = this.inDispatch
    this.inDispatch = true
    try {
      for (const ev of events) this.bus.emitStage('state', ev)
      for (const ev of events) this.bus.emitStage('notify', ev)
      this.flushDirtyOverlays()
      for (const ev of events) this.bus.emitStage('broadcast', ev)
      for (const ev of events) this.bus.emitStage('dispatch', ev)
      if (!wasInDispatch) this.drainDeferredSnapshots()
    } finally {
      this.inDispatch = wasInDispatch
    }
  }

  private flushDirtyOverlays(): void {
    if (this.disposed || this.dirtyOverlayFacets.size === 0) return
    const keys = [...this.dirtyOverlayFacets]
    this.dirtyOverlayFacets.clear()
    if (!this.publishOverlays) return
    this.publishOverlays(projectOverlaysFromSlots(this.slots, keys))
  }

  private processSnapshot(snapshot: HerdrSnapshot): void {
    const nowMs = this.now()
    const prevConnection = this.connection
    this.connection = snapshot.connection
    const events: TerminalLifecycleEvent[] = []

    if (snapshot.connection !== 'connected') {
      this.wasConnected = false
      this.connectedMachines.clear()
      const reconciled: TerminalLifecycleEvent = {
        type: 'snapshot_reconciled',
        snapshot,
        isBaseline: false,
        reconnectedMachines: new Set(),
        timestampMs: nowMs,
      }
      this.batch(() => {
        resetSlotsForDisconnect({
          slots: this.slots,
          ownedFacets: this.ownedFacets,
          dirtyOverlayFacets: this.dirtyOverlayFacets,
          snapshot,
          nowMs,
        })
        if (prevConnection !== snapshot.connection) {
          events.push({
            type: 'connection_changed',
            previousConnection: prevConnection,
            connection: snapshot.connection,
            reconnectedMachines: new Set(),
            snapshot,
            timestampMs: nowMs,
          })
        }
        this.emitEventsToStage('state', events, reconciled)
        this.emitEventsToStage('notify', events, reconciled)
        this.pendingPostFlushEvents.push(...events, reconciled)
      })
      return
    }

    const isBaseline = !this.wasConnected
    this.wasConnected = true
    const reconnectedMachines = updateConnectedMachines(
      snapshot.machines,
      this.connectedMachines,
      isBaseline,
    )

    for (const [oldAddr, entry] of [...this.relaunchAliases.entries()]) {
      if (nowMs >= entry.expiresAtMs) this.relaunchAliases.delete(oldAddr)
    }

    if (prevConnection !== 'connected') {
      events.push({
        type: 'connection_changed',
        previousConnection: prevConnection,
        connection: 'connected',
        reconnectedMachines,
        snapshot,
        timestampMs: nowMs,
      })
    }

    const reconciled: TerminalLifecycleEvent = {
      type: 'snapshot_reconciled',
      snapshot,
      isBaseline,
      reconnectedMachines,
      timestampMs: nowMs,
    }

    this.batch(() => {
      const seenAddresses = new Set<string>()
      for (const raw of snapshot.terminals) {
        seenAddresses.add(raw.address)
        ingestRawTerminalIntoSlots({
          slots: this.slots,
          raw,
          snapshot,
          nowMs,
          isBaseline,
          ownedFacets: this.ownedFacets,
          resolveLeaseId: this.resolveLeaseId,
          events,
        })
      }

      for (const [address, slot] of [...this.slots.entries()]) {
        if (seenAddresses.has(address)) continue
        const hadRaw = slot.raw !== null
        const prevRecord = slot.record
        if (!hasPersistentFacet(slot)) {
          this.slots.delete(address)
          forgetTerminalStartupState(address)
        } else {
          syncUnownedFacetsForAddress(slot, address, snapshot, this.ownedFacets)
          slot.raw = null
          slot.screen = null
          recomputeSlotTransition({
            slot,
            nowMs,
            reason: 'snapshot',
            isBaseline,
            snapshot,
            events,
          })
          if (!hasAnyFacetOrState(slot)) this.slots.delete(address)
        }
        if (hadRaw) {
          events.push({
            type: 'terminal_removed',
            address,
            previous: prevRecord,
            reason: 'removed',
            snapshot,
            timestampMs: nowMs,
          })
        }
      }

      this.emitEventsToStage('state', events, reconciled)
      this.emitEventsToStage('notify', events, reconciled)
      this.pendingPostFlushEvents.push(...events, reconciled)
    })
  }

  private emitEventsToStage(
    stage: LifecycleEventStage,
    events: readonly TerminalLifecycleEvent[],
    reconciled: TerminalLifecycleEvent,
  ): void {
    for (const ev of events) this.bus.emitStage(stage, ev)
    this.bus.emitStage(stage, reconciled)
  }
}
