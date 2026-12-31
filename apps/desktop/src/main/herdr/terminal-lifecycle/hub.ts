/**
 * Single-owner `ManagedTerminalLifecycle` hub uniting terminal launch,
 * lease-guarded replacement, sleep/wake delegation, and hardened text delivery
 * across `HerdrRuntime` and `ProjectRuntime`.
 */

import type { HerdrRunInput, HerdrTerminal } from '../../../shared/herdr.ts'
import type { ManagedTrustPolicy } from '../worktree-trust.ts'
import { deliverManagedTerminalText } from './deliver-text.ts'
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
  sleepBackend: ManagedSleepBackend
  launchTerminal: ManagedTerminalSpawnFn
  onRelaunched?: (oldAddress: string, newAddress: string) => void
}

export function createManagedTerminalLifecycle(
  options: ManagedTerminalLifecycleOptions,
): ManagedTerminalLifecycle {
  const { client, sleepBackend, launchTerminal, onRelaunched } = options
  const leases = new Map<string, TerminalOwnerLease>()
  const replaceOps = new Map<string, Promise<unknown>>()
  let replaceLeasesDisabled = false
  let wakeDelegateWired = false
  let disposed = false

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
    if (disposed) return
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

  const notifyRelaunched = (oldAddress: string, newAddress: string) => {
    if (oldAddress === newAddress) return
    onRelaunched?.(oldAddress, newAddress)
    for (const lease of [...leases.values()]) {
      lease.onTerminalRelaunched?.(oldAddress, newAddress)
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

  const launch = (
    input: HerdrRunInput,
    extra?: { managedTrustPolicy?: ManagedTrustPolicy },
  ): Promise<HerdrTerminal> => launchTerminal(input, extra)

  const replace = (
    input: ManagedTerminalReplaceInput,
  ): Promise<HerdrTerminal> =>
    serializeReplace(input.sourceTerminal.address, async () => {
      if (disposed) {
        throw new Error(
          `ManagedTerminalLifecycle is disposed; cannot replace terminal "${input.sourceTerminal.address}".`,
        )
      }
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
      if (spawned.address !== input.sourceTerminal.address) {
        notifyRelaunched(input.sourceTerminal.address, spawned.address)
      }
      return spawned
    })

  const deliverText = async (
    input: HubDeliverTextInput,
  ): Promise<ManagedTerminalDeliverTextResult> => {
    let targetAddress = input.address
    if (input.ensureAwake) {
      targetAddress = await sleepBackend.ensureAwakeForSend(targetAddress)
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
      sleepBackend.touchActivity(deliveredAddress)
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
      return await sleepBackend.sleepTerminal(address, opts)
    },
    wake: async (address, opts?: ManagedTerminalWakeOptions) => {
      if (replaceOps.has(address)) return { woken: false, reason: 'busy' }
      return await sleepBackend.wakeTerminal(address, opts)
    },
    ensureAwakeForSend: async (address) => {
      if (replaceOps.has(address)) {
        throw new Error(
          `Cannot wake terminal ${address} while replacement is in progress.`,
        )
      }
      return await sleepBackend.ensureAwakeForSend(address)
    },
    deliverText,
    isSleeping: (address) => sleepBackend.isSleeping(address),
    isSleepingOrBusy: (address) =>
      sleepBackend.isSleepingOrBusy(address) || replaceOps.has(address),
    touchActivity: (address) => sleepBackend.touchActivity(address),
    forgetTerminal: (address) => sleepBackend.forgetTerminal(address),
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
      if (wakeDelegateWired) {
        wakeDelegateWired = false
        sleepBackend.setWakeDelegate(null)
      }
    },
  }

  return hub
}
