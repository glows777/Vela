/**
 * Cross-project P2P correlation loop guard (`hop <= 3` + cycle detection)
 * extracted from `p2p-delivery.ts` to keep every module strictly under line
 * ceilings with zero circular dependencies.
 */

import { P2P_MAX_HOPS } from '../../shared/projects.ts'
import { ProjectP2PError } from './p2p-delivery.ts'

const MAX_CORRELATION_CHAINS = 1_000
const CORRELATION_CHAIN_TTL_MS = 60 * 60_000

type CorrelationHopRecord = {
  id: number
  fromSlug: string
  toSlug: string
  hop: number
  committed: boolean
}

type CorrelationChain = {
  hops: CorrelationHopRecord[]
  updatedAt: number
}

export type P2PLoopReservation = {
  readonly hop: number
  commit(): void
  release(): void
}

/**
 * Tracks committed AND in-flight cross-project correlation chains for atomic
 * `hop <= 3` and cycle detection even under concurrent fan-out.
 */
export class P2PLoopGuard {
  private readonly chains = new Map<string, CorrelationChain>()
  private nextReservationId = 1

  constructor(private readonly now: () => number) {}

  clear(): void {
    this.chains.clear()
  }

  private prune(nowMs: number): void {
    for (const [id, chain] of this.chains) {
      if (
        chain.hops.every((h) => h.committed) &&
        nowMs - chain.updatedAt > CORRELATION_CHAIN_TTL_MS
      ) {
        this.chains.delete(id)
      }
    }
    while (this.chains.size > MAX_CORRELATION_CHAINS) {
      const oldest = this.chains.keys().next().value
      if (oldest === undefined) break
      this.chains.delete(oldest)
    }
  }

  private summarizeChain(chain: CorrelationChain | undefined): {
    visited: string[]
    maxHop: number
  } {
    if (!chain || chain.hops.length === 0) return { visited: [], maxHop: 0 }
    const visited: string[] = []
    let maxHop = 0
    for (const entry of chain.hops) {
      if (!visited.includes(entry.fromSlug)) visited.push(entry.fromSlug)
      if (!visited.includes(entry.toSlug)) visited.push(entry.toSlug)
      if (entry.hop > maxHop) maxHop = entry.hop
    }
    return { visited, maxHop }
  }

  evaluate(input: {
    toSlug: string
    correlationId: string
    requestedHop?: number
  }): number {
    this.prune(this.now())
    const { visited, maxHop } = this.summarizeChain(
      this.chains.get(input.correlationId),
    )
    if (
      input.requestedHop !== undefined &&
      (!Number.isInteger(input.requestedHop) || input.requestedHop < 1)
    ) {
      throw new ProjectP2PError(
        'invalid_request',
        `Invalid P2P hop count ${String(input.requestedHop)}: expected a positive integer <= ${P2P_MAX_HOPS}.`,
        { correlationId: input.correlationId },
      )
    }
    const effectiveHop =
      maxHop > 0
        ? Math.max(input.requestedHop ?? 1, maxHop + 1)
        : (input.requestedHop ?? 1)
    if (effectiveHop > P2P_MAX_HOPS) {
      throw new ProjectP2PError(
        'loop_detected',
        `Cross-project message loop guard: hop ${effectiveHop} exceeds maximum allowed depth of ${P2P_MAX_HOPS} (correlationId="${input.correlationId}").`,
        { correlationId: input.correlationId },
      )
    }
    if (visited.includes(input.toSlug)) {
      const trail = [...visited, input.toSlug].join(' -> ')
      throw new ProjectP2PError(
        'loop_detected',
        `Cross-project message cycle detected on correlationId "${input.correlationId}": ${trail}.`,
        { correlationId: input.correlationId },
      )
    }
    return effectiveHop
  }

  /**
   * Atomically evaluates AND reserves an in-flight hop before async wake/send
   * so concurrent same-`correlationId` sends cannot bypass `hop <= 3` or cycle checks.
   */
  reserve(input: {
    fromSlug: string
    toSlug: string
    correlationId: string
    requestedHop?: number
  }): P2PLoopReservation {
    const hop = this.evaluate({
      toSlug: input.toSlug,
      correlationId: input.correlationId,
      requestedHop: input.requestedHop,
    })
    const nowMs = this.now()
    const id = this.nextReservationId++
    const entry: CorrelationHopRecord = {
      id,
      fromSlug: input.fromSlug,
      toSlug: input.toSlug,
      hop,
      committed: false,
    }
    const existing = this.chains.get(input.correlationId)
    if (existing) {
      existing.hops.push(entry)
      existing.updatedAt = nowMs
    } else {
      this.chains.set(input.correlationId, {
        hops: [entry],
        updatedAt: nowMs,
      })
    }

    let settled = false
    return {
      hop,
      commit: () => {
        if (settled) return
        settled = true
        entry.committed = true
        const chain = this.chains.get(input.correlationId)
        if (chain) chain.updatedAt = this.now()
      },
      release: () => {
        if (settled) return
        settled = true
        const chain = this.chains.get(input.correlationId)
        if (!chain) return
        const idx = chain.hops.findIndex((h) => h.id === id)
        if (idx >= 0) chain.hops.splice(idx, 1)
        if (chain.hops.length === 0) {
          this.chains.delete(input.correlationId)
        }
      },
    }
  }
}
