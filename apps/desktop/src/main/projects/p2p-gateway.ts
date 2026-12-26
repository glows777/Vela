/**
 * Cross-Project P2P Messaging Gateway for Vela Projects v2 (Slice C3 — REDLINE).
 *
 * Enforces bilateral master switch, canonical undirected `p2p-grants.json`,
 * 3-button approval workflow (`allow_once` | `always_allow` | `deny`),
 * `notify`/`ask`/`reply` (including multi-hop chained `ask`), auto-wake/cold-start,
 * and atomic in-flight `hop <= 3` + cycle protection.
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
import {
  deliverP2PMessageToMain,
  P2PLoopGuard,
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

export type ProjectP2PGatewayOptions = {
  store: ProjectStore
  herdrClient: ProjectHerdrClient
  sleepPolicy?: ProjectSleepPolicy | null
  launchMain: (slug: string) => Promise<LaunchMainResult>
  defaultAskTimeoutMs?: number
  sendRetryDelaysMs?: readonly number[]
  idGenerator?: () => string
  now?: () => number
  onEvent?: (event: ProjectP2PGatewayEvent) => void
}

type PendingAskWaiter = {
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

function askWaiterKey(correlationId: string, toProjectSlug: string): string {
  return `${correlationId}\0${toProjectSlug}`
}

export class ProjectP2PGateway {
  private readonly opts: ProjectP2PGatewayOptions
  private readonly store: ProjectStore
  private readonly defaultAskTimeoutMs: number
  private readonly idGenerator: () => string
  private readonly now: () => number
  private readonly loopGuard: P2PLoopGuard

  private readonly pendingAsks = new Map<string, PendingAskWaiter>()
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
    for (const waiter of [...this.pendingAsks.values()]) {
      this.rejectPendingAsk(
        waiter.key,
        undefined,
        new ProjectP2PError('disposed', 'ProjectP2PGateway was disposed.', {
          correlationId: waiter.correlationId,
          approvalId: waiter.approvalId,
        }),
      )
    }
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
      askKey?: string
      approvalId?: string
    },
  ): Promise<P2PDeliveryReceipt> {
    const askKey = hooks?.askKey
    const approvalId = hooks?.approvalId
    const receipt = await deliverP2PMessageToMain({
      store: this.store,
      herdrClient: this.opts.herdrClient,
      sleepPolicy: this.opts.sleepPolicy ?? null,
      launchMain: this.opts.launchMain,
      wakingMainBySlug: this.wakingMainBySlug,
      sendRetryDelaysMs: this.opts.sendRetryDelaysMs,
      isDisposed: () => this.disposed,
      assertCanStillDeliver: hooks?.assertCanStillDeliver,
      onSendDispatch: askKey
        ? (meta) => {
            this.markWaiterDelivered(askKey, approvalId, {
              deliveredAt: meta.dispatchedAt,
              targetMainTerminalAddress: meta.terminalAddress,
              wokeTargetMain: meta.wokeTargetMain,
              launchedTargetMain: meta.launchedTargetMain,
            })
          }
        : undefined,
      onSendAttemptFailed: askKey
        ? () => {
            const waiter = this.pendingAsks.get(askKey)
            if (waiter && (!approvalId || waiter.approvalId === approvalId)) {
              waiter.approved = false
            }
          }
        : undefined,
      now: this.now,
      input,
    })
    this.opts.onEvent?.({ type: 'p2p_message_delivered', receipt })
    return receipt
  }

  private markWaiterDelivered(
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
    const waiter = this.pendingAsks.get(key)
    if (!waiter || (approvalId && waiter.approvalId !== approvalId)) return
    waiter.approved = true
    waiter.deliveredAt = delivery.deliveredAt
    waiter.targetMainTerminalAddress = delivery.targetMainTerminalAddress
    waiter.wokeTargetMain = delivery.wokeTargetMain
    waiter.launchedTargetMain = delivery.launchedTargetMain
  }

  private rejectPendingAsk(
    key: string,
    approvalId: string | undefined,
    error: Error,
  ): void {
    const waiter = this.pendingAsks.get(key)
    if (!waiter || (approvalId && waiter.approvalId !== approvalId)) return
    clearTimeout(waiter.timer)
    this.pendingAsks.delete(key)
    waiter.reject(error)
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
    const key = askWaiterKey(input.correlationId, input.toProjectSlug)
    if (this.pendingAsks.has(key)) {
      throw new ProjectP2PError(
        'invalid_request',
        `An active P2P ask to "${input.toProjectSlug}" is already pending for correlationId "${input.correlationId}".`,
        { correlationId: input.correlationId },
      )
    }
    const promise = new Promise<P2PDeliveryReceipt>(
      (resolveWait, rejectWait) => {
        const timer = setTimeout(() => {
          const entry = this.pendingAsks.get(key)
          if (!entry) return
          this.pendingAsks.delete(key)
          if (entry.approvalId) {
            void transitionPendingP2PApproval(
              this.store.root,
              entry.approvalId,
              { status: 'expired' },
              this.now,
            ).catch(() => {})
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

        this.pendingAsks.set(key, {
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
      try {
        const delivery = await this.deliverToTargetMain(payload, {
          askKey: key,
          assertCanStillDeliver: async () => {
            await assertGrantStillActive()
            if (!this.pendingAsks.has(key)) {
              throw new ProjectP2PError(
                'ask_timeout',
                `Cross-project ask "${correlationId}" expired before delivery completed.`,
                { correlationId },
              )
            }
          },
        })
        reservation.commit()
        this.markWaiterDelivered(key, undefined, delivery)
      } catch (error) {
        reservation.release()
        const waiter = this.pendingAsks.get(key)
        if (waiter) {
          clearTimeout(waiter.timer)
          this.pendingAsks.delete(key)
        }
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
    await insertPendingP2PApproval(this.store.root, approvalRequest, this.now)
    this.opts.onEvent?.({
      type: 'p2p_approval_requested',
      request: approvalRequest,
    })

    if (mode === 'notify') {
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
    return await this.createAskWaiter({
      correlationId,
      fromProjectSlug: fromProject.slug,
      toProjectSlug: toProject.slug,
      hop: effectiveHop,
      timeoutMs,
      approved: false,
      approvalId: approvalRequest.id,
    }).promise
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
        this.rejectPendingAsk(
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

      let delivery: P2PDeliveryReceipt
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
        this.rejectPendingAsk(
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
        finalApproval.status === 'always_allowed' ||
        finalApproval.status === 'allowed_once'
      ) {
        this.markWaiterDelivered(askKey, existing.id, delivery)
      }
      this.opts.onEvent?.({
        type: 'p2p_approval_resolved',
        request: finalApproval,
        ...(grant ? { grant } : {}),
      })
      return {
        approval: finalApproval,
        ...(grant ? { grant } : {}),
        delivery: { ...delivery, approvalRequest: finalApproval },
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

    const key = askWaiterKey(correlationId, fromSlug)
    const waiter = this.pendingAsks.get(key)
    if (!waiter) {
      for (const other of this.pendingAsks.values()) {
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

    await validateP2PProjectsPair(
      this.store,
      waiter.fromProjectSlug,
      waiter.toProjectSlug,
    )
    const repliedAt = this.now()
    clearTimeout(waiter.timer)
    this.pendingAsks.delete(key)
    const repliedByThreadId = input.fromThreadId?.trim() || undefined

    waiter.resolve({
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

    for (const waiter of [...this.pendingAsks.values()]) {
      if (
        waiter.fromProjectSlug !== safeSlug &&
        waiter.toProjectSlug !== safeSlug
      ) {
        continue
      }
      this.rejectPendingAsk(
        waiter.key,
        undefined,
        new ProjectP2PError(
          'p2p_disabled',
          `Cross-project messaging was disabled or revoked for project "${safeSlug}".`,
          {
            correlationId: waiter.correlationId,
            approvalId: waiter.approvalId,
          },
        ),
      )
    }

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
