/**
 * Pure, Electron-free `bridge:<hostId>:` terminal address prefixing, Herdr RPC
 * response rewriter, `vela.project`-only `HerdrSnapshot` overlay, and shared
 * `RemoteHostRegistry` client-binding helper.
 */

import type {
  HerdrInteractionState,
  HerdrScheduledSend,
  HerdrSnapshot,
  HerdrSnoozeState,
  HerdrSubagentDetailState,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { PROJECT_LABEL_KEY } from '../../shared/projects.ts'
import type { HerdrResponseRewriteKind } from '../../shared/protocol/routing.ts'
import {
  formatBridgeTerminalAddress,
  parseBridgeTerminalAddress,
  type RemoteHostId,
} from '../../shared/remote-hosts.ts'
import { isRecord } from '../herdr/model.ts'
import type { RemoteHostBridgeClient } from './bridge-client.ts'
import type { RemoteHostRegistry } from './registry.ts'

/** Idempotently prefixes a remote terminal address with `bridge:<hostId>:`. */
export function prefixRemoteTerminalAddress(
  hostId: RemoteHostId,
  address: string,
): string {
  if (!address) return address
  const parsed = parseBridgeTerminalAddress(address)
  if (parsed && parsed.hostId === hostId) return address
  return formatBridgeTerminalAddress(hostId, address)
}

export function rewriteRemoteHerdrTerminal(
  terminal: HerdrTerminal,
  hostId: RemoteHostId,
): HerdrTerminal {
  return {
    ...terminal,
    address: prefixRemoteTerminalAddress(hostId, terminal.address),
    parent: terminal.parent
      ? prefixRemoteTerminalAddress(hostId, terminal.parent)
      : null,
  }
}

function rewriteRemoteHerdrSubagentDetail<TMessage = unknown>(
  detail: HerdrSubagentDetailState<TMessage>,
  hostId: RemoteHostId,
): HerdrSubagentDetailState<TMessage> {
  return {
    ...detail,
    terminal: prefixRemoteTerminalAddress(hostId, detail.terminal),
    ...(detail.childTerminal
      ? {
          childTerminal: prefixRemoteTerminalAddress(
            hostId,
            detail.childTerminal,
          ),
        }
      : {}),
  }
}

export function rewriteRemoteHerdrInteractionState<TMessage = unknown>(
  state: HerdrInteractionState<TMessage>,
  hostId: RemoteHostId,
): HerdrInteractionState<TMessage> {
  let subagentDetails:
    | Record<string, HerdrSubagentDetailState<TMessage>>
    | undefined
  if (state.subagentDetails) {
    subagentDetails = {}
    for (const [id, detail] of Object.entries(state.subagentDetails)) {
      subagentDetails[id] = rewriteRemoteHerdrSubagentDetail(detail, hostId)
    }
  }
  return {
    ...state,
    terminal: prefixRemoteTerminalAddress(hostId, state.terminal),
    approvalSnapshot: state.approvalSnapshot
      ? {
          ...state.approvalSnapshot,
          address: prefixRemoteTerminalAddress(
            hostId,
            state.approvalSnapshot.address,
          ),
        }
      : null,
    unreportedSnapshot: state.unreportedSnapshot
      ? {
          ...state.unreportedSnapshot,
          address: prefixRemoteTerminalAddress(
            hostId,
            state.unreportedSnapshot.address,
          ),
        }
      : null,
    ...(subagentDetails !== undefined ? { subagentDetails } : {}),
  }
}

/**
 * Applies a declarative `HerdrResponseRewriteKind` to a remote `scope: 'herdr'`
 * RPC response so Renderer components consistently observe `bridge:<hostId>:<addr>`.
 */
export function applyHerdrResponseRewrite(
  kind: HerdrResponseRewriteKind,
  data: unknown,
  hostId: RemoteHostId,
): unknown {
  if (kind === 'none' || !isRecord(data)) return data
  switch (kind) {
    case 'terminal':
      return typeof data.address === 'string'
        ? rewriteRemoteHerdrTerminal(data as unknown as HerdrTerminal, hostId)
        : data
    case 'nested-terminal':
      if (!isRecord(data.terminal) || typeof data.terminal.address !== 'string')
        return data
      return {
        ...data,
        terminal: rewriteRemoteHerdrTerminal(
          data.terminal as unknown as HerdrTerminal,
          hostId,
        ),
      }
    case 'rewind-result':
      return {
        ...data,
        ...(isRecord(data.terminal) && typeof data.terminal.address === 'string'
          ? {
              terminal: rewriteRemoteHerdrTerminal(
                data.terminal as unknown as HerdrTerminal,
                hostId,
              ),
            }
          : {}),
        ...(typeof data.replacedTerminal === 'string'
          ? {
              replacedTerminal: prefixRemoteTerminalAddress(
                hostId,
                data.replacedTerminal,
              ),
            }
          : {}),
      }
    case 'terminal-field':
      return typeof data.terminal === 'string'
        ? {
            ...data,
            terminal: prefixRemoteTerminalAddress(hostId, data.terminal),
          }
        : data
    case 'state-terminal-field':
      if (!isRecord(data.state) || typeof data.state.terminal !== 'string') {
        return data
      }
      return {
        ...data,
        state: {
          ...data.state,
          terminal: prefixRemoteTerminalAddress(hostId, data.state.terminal),
        },
      }
    case 'address-field':
      return typeof data.address === 'string'
        ? {
            ...data,
            address: prefixRemoteTerminalAddress(hostId, data.address),
          }
        : data
    case 'terminal-address-field':
      return typeof data.terminalAddress === 'string'
        ? {
            ...data,
            terminalAddress: prefixRemoteTerminalAddress(
              hostId,
              data.terminalAddress,
            ),
          }
        : data
    case 'interaction-state':
      return typeof data.terminal === 'string'
        ? rewriteRemoteHerdrInteractionState(
            data as unknown as HerdrInteractionState,
            hostId,
          )
        : data
    case 'subagent-detail':
      return typeof data.terminal === 'string'
        ? rewriteRemoteHerdrSubagentDetail(
            data as unknown as HerdrSubagentDetailState,
            hostId,
          )
        : data
    case 'skill-extraction-snapshot': {
      const suggestions = Array.isArray(data.suggestions)
        ? data.suggestions.map((item) =>
            isRecord(item) && typeof item.terminal === 'string'
              ? {
                  ...item,
                  terminal: prefixRemoteTerminalAddress(hostId, item.terminal),
                }
              : item,
          )
        : data.suggestions
      return {
        ...data,
        ...(typeof data.terminal === 'string'
          ? { terminal: prefixRemoteTerminalAddress(hostId, data.terminal) }
          : {}),
        suggestions,
      }
    }
    case 'skill-suggestion-action':
      return isRecord(data.suggestion) &&
        typeof data.suggestion.terminal === 'string'
        ? {
            ...data,
            suggestion: {
              ...data.suggestion,
              terminal: prefixRemoteTerminalAddress(
                hostId,
                data.suggestion.terminal,
              ),
            },
          }
        : data
    default: {
      const _exhaustive: never = kind
      return _exhaustive
    }
  }
}

export type RemoteHostSnapshotEntry = {
  hostId: RemoteHostId
  snapshot: HerdrSnapshot
}

function mergeKeyedMap<T>(
  base: Readonly<Record<string, T>> | undefined,
  additions: ReadonlyArray<readonly [string, T]>,
): Record<string, T> | undefined {
  if (additions.length === 0) return base as Record<string, T> | undefined
  const next: Record<string, T> = { ...(base ?? {}) }
  for (const [key, value] of additions) next[key] = value
  return next
}

/**
 * Pure non-mutating snapshot overlay: merges ONLY `vela.project`-labeled remote
 * terminals and their 9 re-keyed auxiliary maps under `bridge:<hostId>:<addr>`
 * into a renderer-bound `HerdrSnapshot` without mutating `localSnapshot` or
 * polluting `sidebarTree` / `AGENTS`.
 */
export function overlayRemoteProjectSnapshot(
  localSnapshot: HerdrSnapshot,
  remoteSnapshots: readonly RemoteHostSnapshotEntry[],
): HerdrSnapshot {
  if (remoteSnapshots.length === 0) return localSnapshot

  const extraTerminals: HerdrTerminal[] = []
  const sessionTitles: Array<readonly [string, string]> = []
  const sleeping: Array<
    readonly [string, NonNullable<HerdrSnapshot['sleeping']>[string]]
  > = []
  const disconnected: Array<
    readonly [string, NonNullable<HerdrSnapshot['disconnected']>[string]]
  > = []
  const snoozed: Array<readonly [string, HerdrSnoozeState]> = []
  const ongoing: Array<
    readonly [string, NonNullable<HerdrSnapshot['ongoing']>[string]]
  > = []
  const queues: Array<
    readonly [string, NonNullable<HerdrSnapshot['queues']>[string]]
  > = []
  const activeSubagents: Array<
    readonly [string, NonNullable<HerdrSnapshot['activeSubagents']>[string]]
  > = []
  const transportRetries: Array<
    readonly [string, NonNullable<HerdrSnapshot['transportRetries']>[string]]
  > = []
  const scheduledSends: Array<readonly [string, HerdrScheduledSend]> = []

  const localRemoteByIdentity = new Map<string, string>()
  const localRemoteAddrs = new Set<string>()
  for (const terminal of localSnapshot.terminals) {
    if (terminal.machine === null) continue
    localRemoteAddrs.add(terminal.address)
    const identity = terminal.identity?.trim()
    if (identity) localRemoteByIdentity.set(identity, terminal.address)
  }

  for (const { hostId, snapshot } of remoteSnapshots) {
    const projectAddrs = new Set<string>()
    const remoteByAddr = new Map<string, HerdrTerminal>()
    for (const terminal of snapshot.terminals) {
      remoteByAddr.set(terminal.address, terminal)
      if (!terminal.labels[PROJECT_LABEL_KEY]?.trim()) continue
      projectAddrs.add(terminal.address)
      extraTerminals.push(rewriteRemoteHerdrTerminal(terminal, hostId))
    }

    if (snapshot.sleeping) {
      for (const [rawAddr, sleepEntry] of Object.entries(snapshot.sleeping)) {
        if (projectAddrs.has(rawAddr)) continue
        const remoteTerm = remoteByAddr.get(rawAddr)
        const remoteIdentity = remoteTerm?.identity?.trim()
        const matchedLocalAddr =
          (remoteIdentity
            ? localRemoteByIdentity.get(remoteIdentity)
            : undefined) ??
          (localRemoteAddrs.has(`${hostId}/${rawAddr}`)
            ? `${hostId}/${rawAddr}`
            : undefined)
        if (
          matchedLocalAddr &&
          !(matchedLocalAddr in (localSnapshot.sleeping ?? {}))
        ) {
          sleeping.push([matchedLocalAddr, sleepEntry])
        }
      }
    }

    if (projectAddrs.size === 0) continue

    for (const rawAddr of projectAddrs) {
      const prefixed = formatBridgeTerminalAddress(hostId, rawAddr)
      if (rawAddr in snapshot.sessionTitles) {
        sessionTitles.push([prefixed, snapshot.sessionTitles[rawAddr]!])
      }
      const sleepEntry = snapshot.sleeping?.[rawAddr]
      if (sleepEntry) sleeping.push([prefixed, sleepEntry])
      const discEntry = snapshot.disconnected?.[rawAddr]
      if (discEntry) disconnected.push([prefixed, discEntry])
      const snoozeEntry = snapshot.snoozed?.[rawAddr]
      if (snoozeEntry) {
        snoozed.push([prefixed, { ...snoozeEntry, terminal: prefixed }])
      }
      const ongoingEntry = snapshot.ongoing?.[rawAddr]
      if (ongoingEntry) ongoing.push([prefixed, ongoingEntry])
      const queueEntry = snapshot.queues?.[rawAddr]
      if (queueEntry) queues.push([prefixed, queueEntry])
      const subagentEntry = snapshot.activeSubagents?.[rawAddr]
      if (subagentEntry) activeSubagents.push([prefixed, subagentEntry])
      const retryEntry = snapshot.transportRetries?.[rawAddr]
      if (retryEntry) transportRetries.push([prefixed, retryEntry])
      const schedEntry = snapshot.scheduledSends?.[rawAddr]
      if (schedEntry) {
        scheduledSends.push([prefixed, { ...schedEntry, terminal: prefixed }])
      }
    }
  }

  if (extraTerminals.length === 0 && sleeping.length === 0) return localSnapshot

  const mergedSessionTitles = mergeKeyedMap(
    localSnapshot.sessionTitles,
    sessionTitles,
  )
  const mergedSleeping = mergeKeyedMap(localSnapshot.sleeping, sleeping)
  const mergedDisconnected = mergeKeyedMap(
    localSnapshot.disconnected,
    disconnected,
  )
  const mergedSnoozed = mergeKeyedMap(localSnapshot.snoozed, snoozed)
  const mergedOngoing = mergeKeyedMap(localSnapshot.ongoing, ongoing)
  const mergedQueues = mergeKeyedMap(localSnapshot.queues, queues)
  const mergedActiveSubagents = mergeKeyedMap(
    localSnapshot.activeSubagents,
    activeSubagents,
  )
  const mergedTransportRetries = mergeKeyedMap(
    localSnapshot.transportRetries,
    transportRetries,
  )
  const mergedScheduledSends = mergeKeyedMap(
    localSnapshot.scheduledSends,
    scheduledSends,
  )

  return {
    ...localSnapshot,
    terminals: [...localSnapshot.terminals, ...extraTerminals],
    sessionTitles: mergedSessionTitles ?? localSnapshot.sessionTitles,
    ...(mergedSleeping !== undefined ? { sleeping: mergedSleeping } : {}),
    ...(mergedDisconnected !== undefined
      ? { disconnected: mergedDisconnected }
      : {}),
    ...(mergedSnoozed !== undefined ? { snoozed: mergedSnoozed } : {}),
    ...(mergedOngoing !== undefined ? { ongoing: mergedOngoing } : {}),
    ...(mergedQueues !== undefined ? { queues: mergedQueues } : {}),
    ...(mergedActiveSubagents !== undefined
      ? { activeSubagents: mergedActiveSubagents }
      : {}),
    ...(mergedTransportRetries !== undefined
      ? { transportRetries: mergedTransportRetries }
      : {}),
    ...(mergedScheduledSends !== undefined
      ? { scheduledSends: mergedScheduledSends }
      : {}),
  }
}

/**
 * Keeps per-host client subscriptions automatically synchronized with live
 * `RemoteHostBridgeClient` instances managed by `RemoteHostRegistry`.
 */
export function createRegistryClientBinder<TState>(
  registry: RemoteHostRegistry,
  handlers: {
    bind(hostId: RemoteHostId, client: RemoteHostBridgeClient): TState
    unbind(hostId: RemoteHostId, state: TState, reason?: string): void
  },
): {
  sync(): void
  dispose(): void
} {
  const bound = new Map<
    RemoteHostId,
    { client: RemoteHostBridgeClient; state: TState }
  >()
  let disposed = false

  const drop = (hostId: RemoteHostId, reason?: string) => {
    const existing = bound.get(hostId)
    if (!existing) return
    bound.delete(hostId)
    handlers.unbind(hostId, existing.state, reason)
  }

  const sync = () => {
    if (disposed) return
    const present = new Set<RemoteHostId>()
    for (const summary of registry.listSummaries()) {
      present.add(summary.id)
      const client = registry.getClient(summary.id)
      const existing = bound.get(summary.id)
      if (!client) {
        if (existing) drop(summary.id, 'Remote host client disconnected')
        continue
      }
      if (existing?.client === client) continue
      if (existing) drop(summary.id, 'Remote host client replaced')
      bound.set(summary.id, {
        client,
        state: handlers.bind(summary.id, client),
      })
    }
    for (const hostId of [...bound.keys()]) {
      if (!present.has(hostId)) drop(hostId, 'Remote host removed')
    }
  }

  const unsubRegistry = registry.subscribe(sync)
  sync()

  return {
    sync,
    dispose() {
      if (disposed) return
      disposed = true
      unsubRegistry()
      for (const hostId of [...bound.keys()]) drop(hostId)
    },
  }
}
