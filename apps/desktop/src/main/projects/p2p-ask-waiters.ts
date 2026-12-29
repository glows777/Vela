/**
 * In-memory pending ask waiter registry for `ProjectP2PGateway`.
 *
 * Centralizes waiter keying, duplicate-correlation guards, timeout timers,
 * delivery/approval state transitions, and leak-free cleanup.
 */

import type { P2PDeliveryReceipt } from '../../shared/projects.ts'
import { ProjectP2PError } from './p2p-delivery.ts'

export type PendingAskWaiter = {
  key: string
  correlationId: string
  fromProjectSlug: string
  toProjectSlug: string
  approvalId?: string
  approved: boolean
  hop: number
  deliveredAt?: number
  targetMainTerminalAddress?: string
  wokeTargetMain?: boolean
  launchedTargetMain?: boolean
  timer: ReturnType<typeof setTimeout>
  resolve: (receipt: P2PDeliveryReceipt) => void
  reject: (error: Error) => void
}

export function askWaiterKey(
  correlationId: string,
  toProjectSlug: string,
): string {
  return `${correlationId}\0${toProjectSlug}`
}

export class PendingAskRegistry {
  private readonly waiters = new Map<string, PendingAskWaiter>()

  has(key: string): boolean {
    return this.waiters.has(key)
  }

  get(key: string): PendingAskWaiter | undefined {
    return this.waiters.get(key)
  }

  create(input: {
    correlationId: string
    fromProjectSlug: string
    toProjectSlug: string
    hop: number
    timeoutMs: number
    approved: boolean
    approvalId?: string
    onTimeout?: (approvalId: string) => void
  }): { key: string; promise: Promise<P2PDeliveryReceipt> } {
    const key = askWaiterKey(input.correlationId, input.toProjectSlug)
    if (this.waiters.has(key)) {
      throw new ProjectP2PError(
        'invalid_request',
        `An active P2P ask to "${input.toProjectSlug}" is already pending for correlationId "${input.correlationId}".`,
        { correlationId: input.correlationId },
      )
    }
    const promise = new Promise<P2PDeliveryReceipt>(
      (resolveWait, rejectWait) => {
        const timer = setTimeout(() => {
          const entry = this.waiters.get(key)
          if (!entry) return
          this.waiters.delete(key)
          if (entry.approvalId) {
            input.onTimeout?.(entry.approvalId)
          }
          rejectWait(
            new ProjectP2PError(
              'ask_timeout',
              `Cross-project ask from "${input.fromProjectSlug}" to "${input.toProjectSlug}" timed out after ${input.timeoutMs}ms (correlationId="${input.correlationId}").`,
              {
                correlationId: input.correlationId,
                approvalId: entry.approvalId,
              },
            ),
          )
        }, input.timeoutMs)
        timer.unref?.()

        this.waiters.set(key, {
          key,
          correlationId: input.correlationId,
          fromProjectSlug: input.fromProjectSlug,
          toProjectSlug: input.toProjectSlug,
          approvalId: input.approvalId,
          approved: input.approved,
          hop: input.hop,
          timer,
          resolve: resolveWait,
          reject: rejectWait,
        })
      },
    )
    return { key, promise }
  }

  cancel(key: string, approvalId?: string): void {
    const waiter = this.waiters.get(key)
    if (!waiter || (approvalId && waiter.approvalId !== approvalId)) return
    clearTimeout(waiter.timer)
    this.waiters.delete(key)
  }

  markDelivered(
    key: string,
    approvalId: string | undefined,
    delivery: Pick<
      P2PDeliveryReceipt,
      | 'deliveredAt'
      | 'targetMainTerminalAddress'
      | 'wokeTargetMain'
      | 'launchedTargetMain'
    >,
  ): void {
    const waiter = this.waiters.get(key)
    if (!waiter || (approvalId && waiter.approvalId !== approvalId)) return
    waiter.approved = true
    waiter.deliveredAt = delivery.deliveredAt
    waiter.targetMainTerminalAddress = delivery.targetMainTerminalAddress
    waiter.wokeTargetMain = delivery.wokeTargetMain
    waiter.launchedTargetMain = delivery.launchedTargetMain
  }

  markUnapproved(key: string, approvalId?: string): void {
    const waiter = this.waiters.get(key)
    if (waiter && (!approvalId || waiter.approvalId === approvalId)) {
      waiter.approved = false
    }
  }

  reject(key: string, approvalId: string | undefined, error: Error): void {
    const waiter = this.waiters.get(key)
    if (!waiter || (approvalId && waiter.approvalId !== approvalId)) return
    clearTimeout(waiter.timer)
    this.waiters.delete(key)
    waiter.reject(error)
  }

  rejectAll(makeError: (waiter: PendingAskWaiter) => Error): void {
    for (const waiter of [...this.waiters.values()]) {
      this.reject(waiter.key, undefined, makeError(waiter))
    }
  }

  rejectForProject(
    projectSlug: string,
    makeError: (waiter: PendingAskWaiter) => Error,
  ): void {
    for (const waiter of [...this.waiters.values()]) {
      if (
        waiter.fromProjectSlug !== projectSlug &&
        waiter.toProjectSlug !== projectSlug
      ) {
        continue
      }
      this.reject(waiter.key, undefined, makeError(waiter))
    }
  }

  findForReply(correlationId: string, fromSlug: string): PendingAskWaiter {
    const key = askWaiterKey(correlationId, fromSlug)
    const waiter = this.waiters.get(key)
    if (!waiter) {
      for (const other of this.waiters.values()) {
        if (other.correlationId === correlationId) {
          throw new ProjectP2PError(
            'unauthorized',
            `Project "${fromSlug}" is not authorized to reply to ask "${correlationId}" addressed to "${other.toProjectSlug}".`,
            { correlationId },
          )
        }
      }
      throw new ProjectP2PError(
        'ask_not_found',
        `No pending cross-project ask found for correlationId "${correlationId}".`,
        { correlationId },
      )
    }
    if (!waiter.approved) {
      throw new ProjectP2PError(
        'unauthorized',
        `Cross-project ask "${correlationId}" has not been approved and delivered yet.`,
        { correlationId, approvalId: waiter.approvalId },
      )
    }
    return waiter
  }

  complete(waiter: PendingAskWaiter, receipt: P2PDeliveryReceipt): void {
    clearTimeout(waiter.timer)
    if (this.waiters.get(waiter.key) === waiter) {
      this.waiters.delete(waiter.key)
    }
    waiter.resolve(receipt)
  }
}
