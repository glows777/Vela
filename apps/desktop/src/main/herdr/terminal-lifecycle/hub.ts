/**
 * Single-owner `ManagedTerminalLifecycle` hub uniting the Per-Terminal
 * Lifecycle State Machine (`TerminalLifecycleStore`), typed staged event bus,
 * terminal launch, lease-guarded replacement, sleep/wake delegation, atomic
 * slot migration/teardown, and hardened text delivery across `HerdrRuntime`
 * and `ProjectRuntime`.
 */

import type { HerdrRunInput, HerdrTerminal } from '../../../shared/herdr.ts'
import type { ManagedTrustPolicy } from '../worktree-trust.ts'
import { deliverManagedTerminalText } from './deliver-text.ts'
import type { TerminalLifecycleMigrateReason } from './state-machine.ts'
import { TerminalLifecycleStore } from './store.ts'
import type {
  DeliverableHerdrClient,
  HubDeliverTextInput,
  ManagedSleepBackend,
  ManagedTerminalDeliverTextResult,
  ManagedTerminalLifecycle,
  ManagedTerminalLifecycleReplacer,
  ManagedTerminalReplaceInput,
  ManagedTerminalReplaceRequest,
  ManagedTerminalSpawnFn,
  ManagedTerminalWakeOptions,
  TerminalOwnerLease,
} from './types.ts'

const LEGACY_REPLACER_LEASE_ID = 'legacy-project-replacer'

export type ManagedTerminalLifecycleOptions = {
  client: DeliverableHerdrClient
  sleepBackend?: ManagedSleepBackend | null
  launchTerminal: ManagedTerminalSpawnFn
  onRelaunched?: (oldAddress: string, newAddress: string) => void
  now?: () => number
}

export function createManagedTerminalLifecycle(
  options: ManagedTerminalLifecycleOptions,
): ManagedTerminalLifecycle {
  const { client, launchTerminal, onRelaunched } = options
  let sleepBackend: ManagedSleepBackend | null = options.sleepBackend ?? null
  const leases = new Map<string, TerminalOwnerLease>()
  const replaceOps = new Map<string, Promise<unknown>>()
  let replaceLeasesDisabled = false
  let wakeDelegateWired = false
  let disposed = false

  const store = new TerminalLifecycleStore({
    now: options.now,
    publishOverlays: client.setOverlays
      ? (patch) => client.setOverlays!(patch)
      : undefined,
    resolveLeaseId: (terminal) => {
      for (const lease of leases.values()) {
        if (lease.ownsTerminal?.(terminal)) return lease.id
      }
      return null
    },
  })

  store.registerTeardownHandler((address) => {
    sleepBackend?.forgetTerminal(address)
    for (const lease of [...leases.values()]) {
      lease.onTerminalForgotten?.(address)
    }
  })

  store.registerMigrationHandler((oldAddress, newAddress) => {
    onRelaunched?.(oldAddress, newAddress)
    for (const lease of [...leases.values()]) {
      lease.onTerminalRelaunched?.(oldAddress, newAddress)
    }
  })

  const serializeReplace = <T>(
    address: string,
    work: () => Promise<T>,
  ): Promise<T> => {
    const prev = replaceOps.get(address) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(work)
    const tail = next.then(
      () => undefined,
      () => undefined,
    )
    replaceOps.set(address, tail)
    void tail.finally(() => {
      if (replaceOps.get(address) === tail) replaceOps.delete(address)
    })
    return next
  }

  const syncWakeDelegate = () => {
    if (disposed || !sleepBackend) return
    const hasWakeLease = [...leases.values()].some(
      (lease) => typeof lease.wakeTerminal === 'function',
    )
    if (hasWakeLease) {
      if (!wakeDelegateWired) {
        wakeDelegateWired = true
        sleepBackend.setWakeDelegate(async (address) => {
          if (disposed) return null
          for (const lease of [...leases.values()]) {
            if (!lease.wakeTerminal) continue
            const result = await lease.wakeTerminal(address)
            if (result !== null) return result
          }
          return null
        })
      }
    } else if (wakeDelegateWired) {
      wakeDelegateWired = false
      sleepBackend.setWakeDelegate(null)
    }
  }

  const tryLeaseReplace = async (
    req: ManagedTerminalReplaceRequest,
  ): Promise<HerdrTerminal | null> => {
    if (disposed || replaceLeasesDisabled) return null
    for (const lease of [...leases.values()]) {
      if (!lease.replaceTerminal) continue
      const replaced = await lease.replaceTerminal(req)
      if (replaced !== null) return replaced
    }
    return null
  }

  const launch = async (
    input: HerdrRunInput,
    extra?: { managedTrustPolicy?: ManagedTrustPolicy },
  ): Promise<HerdrTerminal> => {
    const spawned = await launchTerminal(input, extra)
    if (!disposed) store.markStarted(spawned.address)
    return spawned
  }

  const replace = (
    input: ManagedTerminalReplaceInput,
  ): Promise<HerdrTerminal> =>
    serializeReplace(input.sourceTerminal.address, async () => {
      if (disposed) {
        throw new Error(
          `ManagedTerminalLifecycle is disposed; cannot replace terminal "${input.sourceTerminal.address}".`,
        )
      }
      const sourceAddress = input.sourceTerminal.address
      store.setReplacing(sourceAddress, true)
      try {
        const spawn = input.spawn ?? launch
        const req: ManagedTerminalReplaceRequest = {
          sourceTerminal: input.sourceTerminal,
          engine: input.engine,
          sessionId: input.sessionId,
          ...(input.piPath !== undefined ? { piPath: input.piPath } : {}),
          baseRunInput: input.baseRunInput,
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
          ...(input.beforeSpawn ? { beforeSpawn: input.beforeSpawn } : {}),
          spawn,
        }
        const leaseReplaced = await tryLeaseReplace(req)
        let spawned: HerdrTerminal
        if (leaseReplaced) {
          spawned = leaseReplaced
        } else {
          if (input.beforeSpawn) await input.beforeSpawn()
          spawned = await spawn(input.baseRunInput)
        }
        if (spawned.address !== sourceAddress) {
          const reason: TerminalLifecycleMigrateReason =
            input.reason ?? 'external'
          store.migrateTerminal(sourceAddress, spawned.address, reason)
        } else {
          store.markStarted(spawned.address)
        }
        return spawned
      } finally {
        store.setReplacing(sourceAddress, false)
      }
    })

  const deliverText = async (
    input: HubDeliverTextInput,
  ): Promise<ManagedTerminalDeliverTextResult> => {
    let targetAddress = input.address
    if (input.ensureAwake) {
      targetAddress = await hub.ensureAwakeForSend(targetAddress)
    }
    let deliveredAddress = targetAddress
    const outcome = await deliverManagedTerminalText({
      ...input,
      client: input.client ?? client,
      address: targetAddress,
      onBeforeSend: (addr) => {
        deliveredAddress = addr
        input.onBeforeSend?.(addr)
      },
    })
    if (outcome.ok && input.touchActivity !== false) {
      hub.touchActivity(deliveredAddress)
    }
    return outcome
  }

  const registerOwnerLease = (lease: TerminalOwnerLease): (() => void) => {
    if (disposed) return () => {}
    leases.set(lease.id, lease)
    if (lease.replaceTerminal) {
      replaceLeasesDisabled = false
    }
    syncWakeDelegate()
    return () => {
      if (leases.get(lease.id) === lease) {
        leases.delete(lease.id)
        syncWakeDelegate()
      }
    }
  }

  const hub: ManagedTerminalLifecycle = {
    launch,
    replace,
    sleep: async (address, opts) => {
      if (replaceOps.has(address)) return { slept: false, reason: 'busy' }
      if (!sleepBackend) return { slept: false, reason: 'unavailable' }
      return await sleepBackend.sleepTerminal(address, opts)
    },
    wake: async (address, opts?: ManagedTerminalWakeOptions) => {
      if (replaceOps.has(address)) return { woken: false, reason: 'busy' }
      if (!sleepBackend) return { woken: false, reason: 'unavailable' }
      return await sleepBackend.wakeTerminal(address, opts)
    },
    ensureAwakeForSend: async (address) => {
      if (replaceOps.has(address)) {
        throw new Error(
          `Cannot wake terminal ${address} while replacement is in progress.`,
        )
      }
      const aliased = store.resolveLiveAlias(
        address,
        client.getSnapshot().terminals,
      )
      if (!sleepBackend) {
        store.touchActivity(aliased)
        return aliased
      }
      return await sleepBackend.ensureAwakeForSend(aliased)
    },
    deliverText,
    isSleeping: (address) =>
      store.getPhase(address) === 'sleeping' ||
      Boolean(sleepBackend?.isSleeping(address)),
    isSleepingOrBusy: (address) =>
      store.getPhase(address) === 'sleeping' ||
      Boolean(sleepBackend?.isSleepingOrBusy(address)) ||
      replaceOps.has(address),
    touchActivity: (address, atMs) => {
      store.touchActivity(address, atMs)
      sleepBackend?.touchActivity(address)
    },
    getLastActiveAtMs: (address) => store.getLastActiveAtMs(address),
    observeSnapshot: (snapshot) => store.observeSnapshot(snapshot),
    subscribe: (listener, stage) => store.subscribe(listener, stage),
    getTerminal: (address) => store.getTerminal(address),
    getPhase: (address) => store.getPhase(address),
    listTerminals: () => store.listTerminals(),
    listByPhase: (phase) => store.listByPhase(phase),
    getSlotCount: () => store.getSlotCount(),
    setFacet: (key, address, value) => store.setFacet(key, address, value),
    replaceFacetMap: (key, next) => store.replaceFacetMap(key, next),
    batch: (fn) => store.batch(fn),
    markStarted: (address, nowMs) => store.markStarted(address, nowMs),
    markStartupBlocked: (address, info) =>
      store.markStartupBlocked(address, info),
    clearStartupBlocked: (address) => store.clearStartupBlocked(address),
    recordScreenState: (address, state, inspectedAtMs) =>
      store.recordScreenState(address, state, inspectedAtMs),
    resolveLiveAlias: (address) =>
      store.resolveLiveAlias(address, client.getSnapshot().terminals),
    migrateTerminal: (oldAddress, newAddress, reason) =>
      store.migrateTerminal(oldAddress, newAddress, reason),
    forgetTerminal: (address, opts) => store.forgetTerminal(address, opts),
    registerTeardownHandler: (handler) =>
      store.registerTeardownHandler(handler),
    registerMigrationHandler: (handler) =>
      store.registerMigrationHandler(handler),
    attachSleepBackend(backend) {
      if (disposed) return
      if (sleepBackend && wakeDelegateWired) {
        wakeDelegateWired = false
        sleepBackend.setWakeDelegate(null)
      }
      sleepBackend = backend
      syncWakeDelegate()
    },
    registerOwnerLease,
    asProjectTerminalReplacer(): ManagedTerminalLifecycleReplacer {
      const bridge: ManagedTerminalLifecycleReplacer = (req) =>
        serializeReplace(req.sourceTerminal.address, () => tryLeaseReplace(req))
      return Object.assign(bridge, { terminalLifecycle: hub })
    },
    setLegacyProjectReplacer(replacer): void {
      if (disposed) return
      if (!replacer) {
        leases.delete(LEGACY_REPLACER_LEASE_ID)
        replaceLeasesDisabled = true
        return
      }
      replaceLeasesDisabled = false
      leases.set(LEGACY_REPLACER_LEASE_ID, {
        id: LEGACY_REPLACER_LEASE_ID,
        replaceTerminal: replacer,
      })
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      leases.clear()
      replaceOps.clear()
      replaceLeasesDisabled = false
      if (sleepBackend && wakeDelegateWired) {
        wakeDelegateWired = false
        sleepBackend.setWakeDelegate(null)
      }
      sleepBackend = null
      store.dispose()
    },
  }

  return hub
}
