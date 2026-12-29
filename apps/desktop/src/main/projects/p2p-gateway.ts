/**
 * Cross-Project P2P Messaging Gateway for Vela Projects v3.
 * Enforces bilateral master switch, undirected `p2p-grants.json`, 3-button
 * approvals, `notify`/`ask`/`reply`, serialized wake delivery, and `hop <= 3` + cycle guard.
 */

import { randomUUID } from 'node:crypto'
import {
  P2P_DEFAULT_ASK_TIMEOUT_MS,
  P2P_MAX_BODY_CHARS,
  type P2PApprovalDecision,
  type P2PApprovalRequest,
  type P2PDeliveryReceipt,
  type P2PGrant,
  type P2PMessageMode,
  type P2PReplyResult,
  type ProjectRecord,
} from '../../shared/projects.ts'
import type { LaunchMainResult, ProjectHerdrClient } from './launcher.ts'
import { askWaiterKey, PendingAskRegistry } from './p2p-ask-waiters.ts'
import { P2PLoopGuard } from './p2p-coordination.ts'
import {
  deliverP2PMessageToMain,
  ProjectP2PError,
  type TargetMainReadyResult,
  validateP2PProjectsPair,
} from './p2p-delivery.ts'
import {
  insertPendingP2PApproval,
  listPendingP2PApprovalsInStore,
  readP2PApprovalRequest,
  revokePendingP2PApprovalsFor,
  transitionPendingP2PApproval,
} from './p2p-store.ts'
import { assertValidProjectSlug } from './paths.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectStore } from './store.ts'
import { assertNonEmptyString } from './store-schemas.ts'

export { ProjectP2PError }

export type SendP2PMessageInput = {
  fromProjectSlug: string
  toProjectSlug: string
  mode?: P2PMessageMode
  body: string
  correlationId?: string
  hop?: number
  timeoutMs?: number
  fromThreadId?: string
}

export type ReplyP2PMessageInput = {
  fromProjectSlug: string
  correlationId: string
  body: string
  fromThreadId?: string
}

export type ResolveP2PApprovalResult = {
  approval: P2PApprovalRequest
  grant?: P2PGrant
  delivery?: P2PDeliveryReceipt
}

export type ProjectP2PGatewayEvent =
  | { type: 'p2p_approval_requested'; request: P2PApprovalRequest }
  | {
      type: 'p2p_approval_resolved'
      request: P2PApprovalRequest
      grant?: P2PGrant
    }
  | { type: 'p2p_message_delivered'; receipt: P2PDeliveryReceipt }
  | { type: 'p2p_grants_revoked'; projectSlug: string; removedGrants: number }

export type P2PWakeDeliveryFn = (
  deps: Parameters<typeof deliverP2PMessageToMain>[0] & {
    onQueuedDeliveryFailed?: (error: Error) => void
  },
) => Promise<P2PDeliveryReceipt & { queuedForTurn?: boolean }>

export type ProjectP2PGatewayOptions = {
  store: ProjectStore
  herdrClient: ProjectHerdrClient
  sleepPolicy?: ProjectSleepPolicy | null
  launchMain: (slug: string) => Promise<LaunchMainResult>
  deliverViaWake?: P2PWakeDeliveryFn | null
  defaultAskTimeoutMs?: number
  sendRetryDelaysMs?: readonly number[]
  idGenerator?: () => string
  now?: () => number
  onEvent?: (event: ProjectP2PGatewayEvent) => void
}

export class ProjectP2PGateway {
  private readonly opts: ProjectP2PGatewayOptions
  private readonly store: ProjectStore
  private readonly defaultAskTimeoutMs: number
  private readonly idGenerator: () => string
  private readonly now: () => number
  private readonly loopGuard: P2PLoopGuard

  private readonly pendingAsks = new PendingAskRegistry()
  private readonly resolvingApprovalIds = new Set<string>()
  private readonly wakingMainBySlug = new Map<
    string,
    Promise<TargetMainReadyResult>
  >()
  private disposed = false

  constructor(options: ProjectP2PGatewayOptions) {
    this.opts = options
    this.store = options.store
    this.defaultAskTimeoutMs = Math.max(
      50,
      options.defaultAskTimeoutMs ?? P2P_DEFAULT_ASK_TIMEOUT_MS,
    )
    this.idGenerator =
      options.idGenerator ??
      (() => randomUUID().replaceAll('-', '').slice(0, 12))
    this.now = options.now ?? Date.now
    this.loopGuard = new P2PLoopGuard(this.now)
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.pendingAsks.rejectAll(
      (waiter) =>
        new ProjectP2PError('disposed', 'ProjectP2PGateway was disposed.', {
          correlationId: waiter.correlationId,
          approvalId: waiter.approvalId,
        }),
    )
    this.loopGuard.clear()
    this.resolvingApprovalIds.clear()
    this.wakingMainBySlug.clear()
  }

  private assertUsable(): void {
    if (this.disposed) {
      throw new ProjectP2PError('disposed', 'ProjectP2PGateway is disposed.')
    }
  }

  private async deliverToTargetMain(
    input: {
      fromProject: ProjectRecord
      toProject: ProjectRecord
      mode: P2PMessageMode
      body: string
      correlationId: string
      hop: number
      fromThreadId?: string
    },
    hooks?: {
      assertCanStillDeliver?: () => Promise<void>
      assertCanStillDeliverWhenQueued?: () => Promise<void>
      askKey?: string
      approvalId?: string
    },
  ): Promise<P2PDeliveryReceipt & { queuedForTurn?: boolean }> {
    const askKey = hooks?.askKey
    const approvalId = hooks?.approvalId
    const deliverFn = this.opts.deliverViaWake ?? deliverP2PMessageToMain
    const receipt: P2PDeliveryReceipt & { queuedForTurn?: boolean } =
      await deliverFn({
        store: this.store,
        herdrClient: this.opts.herdrClient,
        sleepPolicy: this.opts.sleepPolicy ?? null,
        launchMain: this.opts.launchMain,
        wakingMainBySlug: this.wakingMainBySlug,
        sendRetryDelaysMs: this.opts.sendRetryDelaysMs,
        isDisposed: () => this.disposed,
        assertCanStillDeliver: hooks?.assertCanStillDeliver,
        assertCanStillDeliverWhenQueued: hooks?.assertCanStillDeliverWhenQueued,
        onSendDispatch: askKey
          ? (meta) => {
              this.pendingAsks.markDelivered(askKey, approvalId, {
                deliveredAt: meta.dispatchedAt,
                targetMainTerminalAddress: meta.terminalAddress,
                wokeTargetMain: meta.wokeTargetMain,
                launchedTargetMain: meta.launchedTargetMain,
              })
            }
          : undefined,
        onSendAttemptFailed: askKey
          ? () => {
              this.pendingAsks.markUnapproved(askKey, approvalId)
            }
          : undefined,
        onQueuedDeliveryFailed: askKey
          ? (error) => {
              this.pendingAsks.reject(askKey, approvalId, error)
            }
          : undefined,
        now: this.now,
        input,
      })
    const { queuedForTurn: _q, ...publicReceipt } = receipt
    this.opts.onEvent?.({
      type: 'p2p_message_delivered',
      receipt: publicReceipt,
    })
    return receipt
  }

  private createAskWaiter(input: {
    correlationId: string
    fromProjectSlug: string
    toProjectSlug: string
    hop: number
    timeoutMs: number
    approved: boolean
    approvalId?: string
  }): { key: string; promise: Promise<P2PDeliveryReceipt> } {
    return this.pendingAsks.create({
      ...input,
      onTimeout: (approvalId) => {
        void transitionPendingP2PApproval(
          this.store.root,
          approvalId,
          { status: 'expired' },
          this.now,
        ).catch(() => {})
      },
    })
  }

  async sendMessage(input: SendP2PMessageInput): Promise<P2PDeliveryReceipt> {
    this.assertUsable()
    const mode: P2PMessageMode = input.mode ?? 'notify'
    if (mode !== 'notify' && mode !== 'ask') {
      throw new ProjectP2PError(
        'invalid_request',
        `Unsupported P2P message mode "${String(mode)}": expected "notify" or "ask".`,
      )
    }
    const body = assertNonEmptyString(input.body, 'P2P message body')
    if (body.length > P2P_MAX_BODY_CHARS) {
      throw new ProjectP2PError(
        'invalid_request',
        `P2P message body exceeds maximum length of ${P2P_MAX_BODY_CHARS} characters.`,
      )
    }
    const correlationId =
      input.correlationId?.trim() || `p2p_${this.idGenerator()}`
    const fromThreadId = input.fromThreadId?.trim() || undefined
    const timeoutMs = input.timeoutMs ?? this.defaultAskTimeoutMs
    if (!Number.isInteger(timeoutMs) || timeoutMs < 50) {
      throw new ProjectP2PError(
        'invalid_request',
        `Invalid ask timeoutMs ${String(timeoutMs)}: expected integer >= 50.`,
        { correlationId },
      )
    }

    const { fromProject, toProject } = await validateP2PProjectsPair(
      this.store,
      input.fromProjectSlug,
      input.toProjectSlug,
    )

    if (await this.store.hasP2PGrant(fromProject.slug, toProject.slug)) {
      const assertGrantStillActive = async (): Promise<void> => {
        if (!(await this.store.hasP2PGrant(fromProject.slug, toProject.slug))) {
          throw new ProjectP2PError(
            'unauthorized',
            `Cross-project grant between "${fromProject.slug}" and "${toProject.slug}" was revoked before delivery.`,
            { correlationId },
          )
        }
      }
      const reservation = this.loopGuard.reserve({
        fromSlug: fromProject.slug,
        toSlug: toProject.slug,
        correlationId,
        requestedHop: input.hop,
      })
      const payload = {
        fromProject,
        toProject,
        mode,
        body,
        correlationId,
        hop: reservation.hop,
        fromThreadId,
      }
      if (mode === 'notify') {
        try {
          const receipt = await this.deliverToTargetMain(payload, {
            assertCanStillDeliver: assertGrantStillActive,
            assertCanStillDeliverWhenQueued: assertGrantStillActive,
          })
          reservation.commit()
          return receipt
        } catch (error) {
          reservation.release()
          throw error
        }
      }

      const { key, promise: askPromise } = this.createAskWaiter({
        correlationId,
        fromProjectSlug: fromProject.slug,
        toProjectSlug: toProject.slug,
        hop: reservation.hop,
        timeoutMs,
        approved: false,
      })
      // Attach rejection sink immediately so mid-delivery `p2pEnabled=false`,
      // `dispose()`, or `ask_timeout` never causes an unhandled rejection before
      // `return await askPromise` runs.
      askPromise.catch(() => {})
      const assertGrantedAskActive = async () => {
        await assertGrantStillActive()
        if (!this.pendingAsks.has(key)) {
          throw new ProjectP2PError(
            'ask_timeout',
            `Cross-project ask "${correlationId}" expired before delivery completed.`,
            { correlationId },
          )
        }
      }
      try {
        const delivery = await this.deliverToTargetMain(payload, {
          askKey: key,
          assertCanStillDeliver: assertGrantedAskActive,
          assertCanStillDeliverWhenQueued: assertGrantedAskActive,
        })
        reservation.commit()
        if (!delivery.queuedForTurn) {
          this.pendingAsks.markDelivered(key, undefined, delivery)
        }
      } catch (error) {
        reservation.release()
        this.pendingAsks.cancel(key)
        throw error
      }
      return await askPromise
    }

    const effectiveHop = this.loopGuard.evaluate({
      toSlug: toProject.slug,
      correlationId,
      requestedHop: input.hop,
    })
    const approvalRequest: P2PApprovalRequest = {
      id: `p2p_req_${this.idGenerator()}`,
      fromProjectSlug: fromProject.slug,
      toProjectSlug: toProject.slug,
      ...(fromThreadId ? { fromThreadId } : {}),
      mode,
      body,
      correlationId,
      hop: effectiveHop,
      createdAt: this.now(),
      status: 'pending',
    }
    if (mode === 'notify') {
      await insertPendingP2PApproval(this.store.root, approvalRequest, this.now)
      this.opts.onEvent?.({
        type: 'p2p_approval_requested',
        request: approvalRequest,
      })
      return {
        status: 'pending_approval',
        mode,
        fromProjectSlug: fromProject.slug,
        toProjectSlug: toProject.slug,
        correlationId,
        hop: effectiveHop,
        approvalRequest,
      }
    }

    // Register the ask waiter BEFORE persisting the approval record or emitting
    // `p2p_approval_requested`, so any concurrent observer (`replyMessage`,
    // `resolveApproval`, `onProjectP2PDisabled`, or `dispose`) that sees the
    // approval on disk or via event always finds the waiter already installed.
    const { key, promise: askPromise } = this.createAskWaiter({
      correlationId,
      fromProjectSlug: fromProject.slug,
      toProjectSlug: toProject.slug,
      hop: effectiveHop,
      timeoutMs,
      approved: false,
      approvalId: approvalRequest.id,
    })
    // Attach rejection sink immediately so mid-insert timeout/dispose/disable/deny
    // never causes an unhandled rejection before `return await askPromise` runs.
    askPromise.catch(() => {})

    try {
      await insertPendingP2PApproval(this.store.root, approvalRequest, this.now)
    } catch (error) {
      this.pendingAsks.cancel(key, approvalRequest.id)
      throw error
    }

    const waiter = this.pendingAsks.get(key)
    if (!waiter || waiter.approvalId !== approvalRequest.id) {
      // Waiter already settled during insert. Only clean up orphaned pending rows
      // from timeout/disable/dispose — never overwrite a row that a concurrent
      // `resolveApproval` (which may still be finishing its own transition) owns.
      const cleanupStatus = await askPromise.then(
        () => null,
        (error) => {
          if (!(error instanceof ProjectP2PError)) return null
          if (error.code === 'ask_timeout') return 'expired' as const
          if (error.code === 'p2p_disabled' || error.code === 'disposed') {
            return 'revoked' as const
          }
          return null
        },
      )
      if (cleanupStatus) {
        try {
          await transitionPendingP2PApproval(
            this.store.root,
            approvalRequest.id,
            { status: cleanupStatus },
            this.now,
          )
        } catch (cleanupError) {
          throw new Error(
            `Failed to transition orphaned P2P approval "${approvalRequest.id}" to "${cleanupStatus}" after ask settled: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
            { cause: cleanupError },
          )
        }
      }
      return await askPromise
    }

    if (!waiter.approved) {
      this.opts.onEvent?.({
        type: 'p2p_approval_requested',
        request: approvalRequest,
      })
    }
    return await askPromise
  }

  async resolveApproval(
    approvalId: string,
    decision: P2PApprovalDecision,
  ): Promise<ResolveP2PApprovalResult> {
    this.assertUsable()
    const cleanId = assertNonEmptyString(approvalId, 'approvalId')
    if (
      decision !== 'allow_once' &&
      decision !== 'always_allow' &&
      decision !== 'deny'
    ) {
      throw new ProjectP2PError(
        'invalid_request',
        `Invalid P2P approval decision "${String(decision)}": expected "allow_once", "always_allow", or "deny".`,
        { approvalId: cleanId },
      )
    }
    if (this.resolvingApprovalIds.has(cleanId)) {
      throw new ProjectP2PError(
        'approval_already_resolved',
        `P2P approval "${cleanId}" is already being resolved.`,
        { approvalId: cleanId },
      )
    }
    this.resolvingApprovalIds.add(cleanId)

    try {
      const existing = await readP2PApprovalRequest(this.store.root, cleanId)
      if (!existing) {
        throw new ProjectP2PError(
          'approval_not_found',
          `P2P approval request "${cleanId}" does not exist.`,
          { approvalId: cleanId },
        )
      }
      if (existing.status !== 'pending') {
        throw new ProjectP2PError(
          'approval_already_resolved',
          `P2P approval request "${cleanId}" is already "${existing.status}".`,
          { approvalId: cleanId, correlationId: existing.correlationId },
        )
      }

      const askKey = askWaiterKey(
        existing.correlationId,
        existing.toProjectSlug,
      )

      if (decision === 'deny') {
        const { transitioned, record } = await transitionPendingP2PApproval(
          this.store.root,
          existing.id,
          { status: 'denied', decision: 'deny' },
          this.now,
        )
        if (!transitioned || !record) {
          throw new ProjectP2PError(
            'approval_already_resolved',
            `P2P approval request "${cleanId}" is already "${record?.status ?? 'missing'}".`,
            { approvalId: cleanId, correlationId: existing.correlationId },
          )
        }
        this.pendingAsks.reject(
          askKey,
          record.id,
          new ProjectP2PError(
            'denied',
            `Cross-project ask from "${existing.fromProjectSlug}" to "${existing.toProjectSlug}" was denied by user.`,
            { approvalId: record.id, correlationId: existing.correlationId },
          ),
        )
        this.opts.onEvent?.({ type: 'p2p_approval_resolved', request: record })
        return {
          approval: record,
          delivery: {
            status: 'denied',
            mode: existing.mode,
            fromProjectSlug: existing.fromProjectSlug,
            toProjectSlug: existing.toProjectSlug,
            correlationId: existing.correlationId,
            hop: existing.hop,
            approvalRequest: record,
          },
        }
      }

      const { fromProject, toProject } = await validateP2PProjectsPair(
        this.store,
        existing.fromProjectSlug,
        existing.toProjectSlug,
      )
      const reservation = this.loopGuard.reserve({
        fromSlug: fromProject.slug,
        toSlug: toProject.slug,
        correlationId: existing.correlationId,
        requestedHop: existing.hop,
      })

      let delivery: P2PDeliveryReceipt & { queuedForTurn?: boolean }
      try {
        delivery = await this.deliverToTargetMain(
          {
            fromProject,
            toProject,
            mode: existing.mode,
            body: existing.body,
            correlationId: existing.correlationId,
            hop: reservation.hop,
            fromThreadId: existing.fromThreadId,
          },
          {
            askKey: existing.mode === 'ask' ? askKey : undefined,
            approvalId: existing.mode === 'ask' ? existing.id : undefined,
            assertCanStillDeliverWhenQueued:
              existing.mode === 'ask'
                ? async () => {
                    if (!this.pendingAsks.has(askKey)) {
                      throw new ProjectP2PError(
                        'ask_timeout',
                        `Cross-project ask "${existing.correlationId}" expired before delivery completed.`,
                        {
                          approvalId: existing.id,
                          correlationId: existing.correlationId,
                        },
                      )
                    }
                  }
                : undefined,
            assertCanStillDeliver: async () => {
              const latest = await readP2PApprovalRequest(
                this.store.root,
                existing.id,
              )
              if (latest?.status !== 'pending') {
                throw new ProjectP2PError(
                  latest?.status === 'revoked'
                    ? 'p2p_disabled'
                    : 'approval_already_resolved',
                  `P2P approval request "${existing.id}" is no longer pending (${latest?.status ?? 'missing'}).`,
                  {
                    approvalId: existing.id,
                    correlationId: existing.correlationId,
                  },
                )
              }
            },
          },
        )
        reservation.commit()
      } catch (error) {
        reservation.release()
        if (existing.mode === 'ask') {
          const nextStatus =
            error instanceof ProjectP2PError && error.code === 'p2p_disabled'
              ? 'revoked'
              : 'expired'
          await transitionPendingP2PApproval(
            this.store.root,
            existing.id,
            { status: nextStatus },
            this.now,
          ).catch(() => {})
        }
        this.pendingAsks.reject(
          askKey,
          existing.id,
          error instanceof Error ? error : new Error(String(error)),
        )
        throw error
      }

      // Persist bilateral `Always allow` grant ONLY after delivery succeeded and
      // bilateral `p2pEnabled` still holds.
      const grant =
        decision === 'always_allow'
          ? await this.store.grantP2PAlwaysAllow(
              fromProject.slug,
              toProject.slug,
            )
          : undefined

      const { record: resolvedRecord } = await transitionPendingP2PApproval(
        this.store.root,
        existing.id,
        {
          status:
            decision === 'always_allow' ? 'always_allowed' : 'allowed_once',
          decision,
        },
        this.now,
      )
      const finalApproval = resolvedRecord ?? existing
      if (
        !delivery.queuedForTurn &&
        (finalApproval.status === 'always_allowed' ||
          finalApproval.status === 'allowed_once')
      ) {
        this.pendingAsks.markDelivered(askKey, existing.id, delivery)
      }
      this.opts.onEvent?.({
        type: 'p2p_approval_resolved',
        request: finalApproval,
        ...(grant ? { grant } : {}),
      })
      const { queuedForTurn: _q, ...cleanDelivery } = delivery
      return {
        approval: finalApproval,
        ...(grant ? { grant } : {}),
        delivery: { ...cleanDelivery, approvalRequest: finalApproval },
      }
    } finally {
      this.resolvingApprovalIds.delete(cleanId)
    }
  }

  async replyMessage(input: ReplyP2PMessageInput): Promise<P2PReplyResult> {
    this.assertUsable()
    const fromSlug = assertValidProjectSlug(input.fromProjectSlug)
    const correlationId = assertNonEmptyString(
      input.correlationId,
      'correlationId',
    )
    const body = assertNonEmptyString(input.body, 'reply body')
    if (body.length > P2P_MAX_BODY_CHARS) {
      throw new ProjectP2PError(
        'invalid_request',
        `P2P reply body exceeds maximum length of ${P2P_MAX_BODY_CHARS} characters.`,
        { correlationId },
      )
    }

    const waiter = this.pendingAsks.findForReply(correlationId, fromSlug)

    await validateP2PProjectsPair(
      this.store,
      waiter.fromProjectSlug,
      waiter.toProjectSlug,
    )
    const repliedAt = this.now()
    const repliedByThreadId = input.fromThreadId?.trim() || undefined

    this.pendingAsks.complete(waiter, {
      status: 'replied',
      mode: 'ask',
      fromProjectSlug: waiter.fromProjectSlug,
      toProjectSlug: waiter.toProjectSlug,
      correlationId,
      hop: waiter.hop,
      deliveredAt: waiter.deliveredAt,
      targetMainTerminalAddress: waiter.targetMainTerminalAddress,
      wokeTargetMain: waiter.wokeTargetMain,
      launchedTargetMain: waiter.launchedTargetMain,
      reply: body,
      repliedAt,
      ...(repliedByThreadId ? { repliedByThreadId } : {}),
    })

    return {
      correlationId,
      fromProjectSlug: fromSlug,
      toProjectSlug: waiter.fromProjectSlug,
      repliedAt,
      matchedPendingAsk: true,
    }
  }

  async listPendingApprovals(
    projectSlug?: string,
  ): Promise<P2PApprovalRequest[]> {
    this.assertUsable()
    return await listPendingP2PApprovalsInStore(this.store.root, projectSlug)
  }

  async listGrants(projectSlug?: string): Promise<P2PGrant[]> {
    this.assertUsable()
    return await this.store.listP2PGrants(projectSlug)
  }

  async revokeGrant(slugA: string, slugB: string): Promise<boolean> {
    this.assertUsable()
    return await this.store.revokeP2PGrant(slugA, slugB)
  }

  async onProjectP2PDisabled(projectSlug: string): Promise<number> {
    const safeSlug = assertValidProjectSlug(projectSlug)
    const removedGrants = await this.store.revokeAllP2PGrantsFor(safeSlug)
    const revokedRequests = await revokePendingP2PApprovalsFor(
      this.store.root,
      safeSlug,
      this.now,
    )

    this.pendingAsks.rejectForProject(
      safeSlug,
      (waiter) =>
        new ProjectP2PError(
          'p2p_disabled',
          `Cross-project messaging was disabled or revoked for project "${safeSlug}".`,
          {
            correlationId: waiter.correlationId,
            approvalId: waiter.approvalId,
          },
        ),
    )

    for (const req of revokedRequests) {
      this.opts.onEvent?.({ type: 'p2p_approval_resolved', request: req })
    }
    this.opts.onEvent?.({
      type: 'p2p_grants_revoked',
      projectSlug: safeSlug,
      removedGrants,
    })
    return removedGrants
  }
}
