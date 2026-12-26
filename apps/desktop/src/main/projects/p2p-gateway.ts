/**
 * Cross-Project P2P Messaging Gateway for Vela Projects v2 (Slice C3 — REDLINE).
 *
 * Enforces bilateral master switch, canonical undirected `p2p-grants.json`,
 * 3-button approval workflow (`allow_once` | `always_allow` | `deny`),
 * `notify`/`ask`/`reply`, auto-wake/cold-start, and `hop <= 3` + cycle guard.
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
  listPendingP2PApprovalsInStore,
  mutateP2PPendingTable,
  readP2PApprovalRequest,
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

export class ProjectP2PGateway {
  private readonly store: ProjectStore
  private readonly herdrClient: ProjectHerdrClient
  private readonly sleepPolicy: ProjectSleepPolicy | null
  private readonly launchMain: (slug: string) => Promise<LaunchMainResult>
  private readonly defaultAskTimeoutMs: number
  private readonly sendRetryDelaysMs?: readonly number[]
  private readonly idGenerator: () => string
  private readonly now: () => number
  private readonly onEvent?: (event: ProjectP2PGatewayEvent) => void
  private readonly loopGuard: P2PLoopGuard

  private readonly pendingAsks = new Map<string, PendingAskWaiter>()
  private readonly resolvingApprovalIds = new Set<string>()
  private readonly wakingMainBySlug = new Map<
    string,
    Promise<TargetMainReadyResult>
  >()
  private disposed = false

  constructor(options: ProjectP2PGatewayOptions) {
    this.store = options.store
    this.herdrClient = options.herdrClient
    this.sleepPolicy = options.sleepPolicy ?? null
    this.launchMain = options.launchMain
    this.defaultAskTimeoutMs = Math.max(
      50,
      options.defaultAskTimeoutMs ?? P2P_DEFAULT_ASK_TIMEOUT_MS,
    )
    this.sendRetryDelaysMs = options.sendRetryDelaysMs
    this.idGenerator =
      options.idGenerator ??
      (() => randomUUID().replaceAll('-', '').slice(0, 12))
    this.now = options.now ?? Date.now
    this.onEvent = options.onEvent
    this.loopGuard = new P2PLoopGuard(this.now)
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    for (const waiter of [...this.pendingAsks.values()]) {
      this.rejectPendingAsk(
        waiter.correlationId,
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

  private async deliverToTargetMain(input: {
    fromProject: ProjectRecord
    toProject: ProjectRecord
    mode: P2PMessageMode
    body: string
    correlationId: string
    hop: number
    fromThreadId?: string
  }): Promise<P2PDeliveryReceipt> {
    const receipt = await deliverP2PMessageToMain({
      store: this.store,
      herdrClient: this.herdrClient,
      sleepPolicy: this.sleepPolicy,
      launchMain: this.launchMain,
      wakingMainBySlug: this.wakingMainBySlug,
      loopGuard: this.loopGuard,
      sendRetryDelaysMs: this.sendRetryDelaysMs,
      isDisposed: () => this.disposed,
      now: this.now,
      input,
    })
    this.onEvent?.({ type: 'p2p_message_delivered', receipt })
    return receipt
  }

  private async saveApprovalRecord(record: P2PApprovalRequest): Promise<void> {
    await mutateP2PPendingTable(
      this.store.root,
      (requests) => {
        requests[record.id] = record
        return { next: requests, result: undefined }
      },
      { ensureRoot: true, now: this.now },
    )
  }

  private attachDeliveryToWaiter(
    correlationId: string,
    approvalId: string | undefined,
    delivery: P2PDeliveryReceipt,
  ): void {
    const waiter = this.pendingAsks.get(correlationId)
    if (!waiter || (approvalId && waiter.approvalId !== approvalId)) return
    waiter.deliveredAt = delivery.deliveredAt
    waiter.targetMainTerminalAddress = delivery.targetMainTerminalAddress
    waiter.wokeTargetMain = delivery.wokeTargetMain
    waiter.launchedTargetMain = delivery.launchedTargetMain
  }

  private rejectPendingAsk(
    correlationId: string,
    approvalId: string | undefined,
    error: Error,
  ): void {
    const waiter = this.pendingAsks.get(correlationId)
    if (!waiter || (approvalId && waiter.approvalId !== approvalId)) return
    clearTimeout(waiter.timer)
    this.pendingAsks.delete(correlationId)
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
  }): Promise<P2PDeliveryReceipt> {
    if (this.pendingAsks.has(input.correlationId)) {
      throw new ProjectP2PError(
        'invalid_request',
        `An active P2P ask is already pending for correlationId "${input.correlationId}".`,
        { correlationId: input.correlationId },
      )
    }
    return new Promise<P2PDeliveryReceipt>((resolveWait, rejectWait) => {
      const timer = setTimeout(() => {
        const entry = this.pendingAsks.get(input.correlationId)
        if (!entry) return
        this.pendingAsks.delete(input.correlationId)
        if (entry.approvalId) {
          void mutateP2PPendingTable(
            this.store.root,
            (requests) => {
              const req = requests[entry.approvalId!]
              if (req?.status !== 'pending') return { result: undefined }
              requests[req.id] = {
                ...req,
                status: 'expired',
                resolvedAt: this.now(),
              }
              return { next: requests, result: undefined }
            },
            { now: this.now },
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

      this.pendingAsks.set(input.correlationId, {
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
    const effectiveHop = this.loopGuard.evaluate({
      toSlug: toProject.slug,
      correlationId,
      requestedHop: input.hop,
    })

    if (await this.store.hasP2PGrant(fromProject.slug, toProject.slug)) {
      const payload = {
        fromProject,
        toProject,
        mode,
        body,
        correlationId,
        hop: effectiveHop,
        fromThreadId,
      }
      if (mode === 'notify') return await this.deliverToTargetMain(payload)

      const askPromise = this.createAskWaiter({
        correlationId,
        fromProjectSlug: fromProject.slug,
        toProjectSlug: toProject.slug,
        hop: effectiveHop,
        timeoutMs,
        approved: true,
      })
      try {
        const delivery = await this.deliverToTargetMain(payload)
        this.attachDeliveryToWaiter(correlationId, undefined, delivery)
      } catch (error) {
        const waiter = this.pendingAsks.get(correlationId)
        if (waiter) {
          clearTimeout(waiter.timer)
          this.pendingAsks.delete(correlationId)
        }
        askPromise.catch(() => {})
        throw error
      }
      return await askPromise
    }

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
    await this.saveApprovalRecord(approvalRequest)
    this.onEvent?.({ type: 'p2p_approval_requested', request: approvalRequest })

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
    })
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

      if (decision === 'deny') {
        const denied: P2PApprovalRequest = {
          ...existing,
          status: 'denied',
          decision: 'deny',
          resolvedAt: this.now(),
        }
        await this.saveApprovalRecord(denied)
        this.rejectPendingAsk(
          existing.correlationId,
          denied.id,
          new ProjectP2PError(
            'denied',
            `Cross-project ask from "${existing.fromProjectSlug}" to "${existing.toProjectSlug}" was denied by user.`,
            { approvalId: denied.id, correlationId: existing.correlationId },
          ),
        )
        this.onEvent?.({ type: 'p2p_approval_resolved', request: denied })
        return {
          approval: denied,
          delivery: {
            status: 'denied',
            mode: existing.mode,
            fromProjectSlug: existing.fromProjectSlug,
            toProjectSlug: existing.toProjectSlug,
            correlationId: existing.correlationId,
            hop: existing.hop,
            approvalRequest: denied,
          },
        }
      }

      const { fromProject, toProject } = await validateP2PProjectsPair(
        this.store,
        existing.fromProjectSlug,
        existing.toProjectSlug,
      )
      const effectiveHop = this.loopGuard.evaluate({
        toSlug: toProject.slug,
        correlationId: existing.correlationId,
        requestedHop: existing.hop,
      })
      const grant =
        decision === 'always_allow'
          ? await this.store.grantP2PAlwaysAllow(
              fromProject.slug,
              toProject.slug,
            )
          : undefined

      const waiterBefore = this.pendingAsks.get(existing.correlationId)
      if (waiterBefore && waiterBefore.approvalId === existing.id) {
        waiterBefore.approved = true
      }

      let delivery: P2PDeliveryReceipt
      try {
        delivery = await this.deliverToTargetMain({
          fromProject,
          toProject,
          mode: existing.mode,
          body: existing.body,
          correlationId: existing.correlationId,
          hop: effectiveHop,
          fromThreadId: existing.fromThreadId,
        })
      } catch (error) {
        this.rejectPendingAsk(
          existing.correlationId,
          existing.id,
          error instanceof Error ? error : new Error(String(error)),
        )
        throw error
      }

      this.attachDeliveryToWaiter(existing.correlationId, existing.id, delivery)
      const resolved: P2PApprovalRequest = {
        ...existing,
        status: decision === 'always_allow' ? 'always_allowed' : 'allowed_once',
        decision,
        resolvedAt: this.now(),
      }
      await this.saveApprovalRecord(resolved)
      this.onEvent?.({
        type: 'p2p_approval_resolved',
        request: resolved,
        ...(grant ? { grant } : {}),
      })
      return {
        approval: resolved,
        ...(grant ? { grant } : {}),
        delivery: { ...delivery, approvalRequest: resolved },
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

    const waiter = this.pendingAsks.get(correlationId)
    if (!waiter) {
      throw new ProjectP2PError(
        'ask_not_found',
        `No pending cross-project ask found for correlationId "${correlationId}".`,
        { correlationId },
      )
    }
    if (!waiter.approved) {
      throw new ProjectP2PError(
        'unauthorized',
        `Cross-project ask "${correlationId}" has not been approved for delivery yet.`,
        { correlationId, approvalId: waiter.approvalId },
      )
    }
    if (waiter.toProjectSlug !== fromSlug) {
      throw new ProjectP2PError(
        'unauthorized',
        `Project "${fromSlug}" is not authorized to reply to ask "${correlationId}" addressed to "${waiter.toProjectSlug}".`,
        { correlationId },
      )
    }

    await validateP2PProjectsPair(
      this.store,
      waiter.fromProjectSlug,
      waiter.toProjectSlug,
    )
    const repliedAt = this.now()
    clearTimeout(waiter.timer)
    this.pendingAsks.delete(correlationId)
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
    const revokedAt = this.now()

    const revokedRequests = await mutateP2PPendingTable(
      this.store.root,
      (requests) => {
        const changed: P2PApprovalRequest[] = []
        for (const req of Object.values(requests)) {
          if (req.status !== 'pending') continue
          if (
            req.fromProjectSlug !== safeSlug &&
            req.toProjectSlug !== safeSlug
          ) {
            continue
          }
          const updated: P2PApprovalRequest = {
            ...req,
            status: 'revoked',
            resolvedAt: revokedAt,
          }
          requests[req.id] = updated
          changed.push(updated)
        }
        return changed.length > 0
          ? { next: requests, result: changed }
          : { result: changed }
      },
      { now: this.now },
    )

    for (const waiter of [...this.pendingAsks.values()]) {
      if (
        waiter.fromProjectSlug !== safeSlug &&
        waiter.toProjectSlug !== safeSlug
      ) {
        continue
      }
      this.rejectPendingAsk(
        waiter.correlationId,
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
      this.onEvent?.({ type: 'p2p_approval_resolved', request: req })
    }
    this.onEvent?.({
      type: 'p2p_grants_revoked',
      projectSlug: safeSlug,
      removedGrants,
    })
    return removedGrants
  }
}
