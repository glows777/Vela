/**
 * Pure P2P error model, loop guard (`hop <= 3` + cycle detection), bilateral
 * project validation, and target-Main auto-wake / cold-start delivery helpers
 * extracted from `p2p-gateway.ts` to keep every module strictly `< 550` lines.
 */

import {
  P2P_MAX_HOPS,
  type P2PDeliveryReceipt,
  type P2PMessageMode,
  type ProjectRecord,
} from '../../shared/projects.ts'
import type { BridgeErrorCode } from '../../shared/protocol/methods.ts'
import type { LaunchMainResult, ProjectHerdrClient } from './launcher.ts'
import { assertValidProjectSlug } from './paths.ts'
import { sendWithSettlingRetry } from './send-retry.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectStore } from './store.ts'

const MAX_CORRELATION_CHAINS = 1_000
const CORRELATION_CHAIN_TTL_MS = 60 * 60_000

export type ProjectP2PErrorCode =
  | 'p2p_disabled'
  | 'loop_detected'
  | 'denied'
  | 'ask_timeout'
  | 'ask_not_found'
  | 'approval_not_found'
  | 'approval_already_resolved'
  | 'unauthorized'
  | 'invalid_request'
  | 'not_found'
  | 'delivery_failed'
  | 'disposed'

export class ProjectP2PError extends Error {
  readonly code: ProjectP2PErrorCode
  readonly statusCode: number
  readonly bridgeErrorCode: BridgeErrorCode
  readonly correlationId?: string
  readonly approvalId?: string

  constructor(
    code: ProjectP2PErrorCode,
    message: string,
    extra?: { correlationId?: string; approvalId?: string },
  ) {
    super(message)
    this.name = 'ProjectP2PError'
    this.code = code
    this.correlationId = extra?.correlationId
    this.approvalId = extra?.approvalId
    switch (code) {
      case 'p2p_disabled':
      case 'denied':
      case 'unauthorized':
        this.statusCode = 403
        this.bridgeErrorCode = 'unauthorized'
        break
      case 'not_found':
      case 'approval_not_found':
      case 'ask_not_found':
        this.statusCode = 404
        this.bridgeErrorCode = 'invalid_request'
        break
      case 'approval_already_resolved':
        this.statusCode = 409
        this.bridgeErrorCode = 'invalid_request'
        break
      case 'ask_timeout':
        this.statusCode = 504
        this.bridgeErrorCode = 'internal_error'
        break
      case 'loop_detected':
      case 'invalid_request':
        this.statusCode = 400
        this.bridgeErrorCode = 'invalid_request'
        break
      default:
        this.statusCode = 500
        this.bridgeErrorCode = 'internal_error'
        break
    }
  }
}

function formatP2PDeliveryMessage(input: {
  fromProject: ProjectRecord
  mode: P2PMessageMode
  body: string
  correlationId: string
  hop: number
  fromThreadId?: string
}): string {
  const threadTag = input.fromThreadId
    ? ` | fromThread: ${input.fromThreadId}`
    : ''
  const lines = [
    `[Cross-Project Message · ${input.mode} · from ${input.fromProject.name} (${input.fromProject.slug})]`,
    `correlationId: ${input.correlationId} | hop: ${input.hop}/${P2P_MAX_HOPS}${threadTag}`,
    '',
    input.body,
  ]
  if (input.mode === 'ask') {
    lines.push(
      '',
      `Reply using: \`vela project message reply --correlation-id ${input.correlationId} "<your reply>"\``,
    )
  }
  return lines.join('\n')
}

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

export async function validateP2PProjectsPair(
  store: ProjectStore,
  rawFrom: string,
  rawTo: string,
): Promise<{ fromProject: ProjectRecord; toProject: ProjectRecord }> {
  const fromSlug = assertValidProjectSlug(rawFrom)
  const toSlug = assertValidProjectSlug(rawTo)
  if (fromSlug === toSlug) {
    throw new ProjectP2PError(
      'invalid_request',
      `Cannot send a cross-project message from "${fromSlug}" to itself.`,
    )
  }
  const [fromProject, toProject] = await Promise.all([
    store.getProject(fromSlug),
    store.getProject(toSlug),
  ])
  if (!fromProject) {
    throw new ProjectP2PError(
      'not_found',
      `Sender project "${fromSlug}" does not exist.`,
    )
  }
  if (!toProject) {
    throw new ProjectP2PError(
      'not_found',
      `Target project "${toSlug}" does not exist.`,
    )
  }
  if (fromProject.archived || toProject.archived) {
    const archivedSlug = fromProject.archived
      ? fromProject.slug
      : toProject.slug
    throw new ProjectP2PError(
      'p2p_disabled',
      `Cross-project messaging blocked: project "${archivedSlug}" is archived.`,
    )
  }
  if (!fromProject.p2pEnabled || !toProject.p2pEnabled) {
    const disabledSlug = !fromProject.p2pEnabled
      ? fromProject.slug
      : toProject.slug
    throw new ProjectP2PError(
      'p2p_disabled',
      `Cross-project messaging is disabled on project "${disabledSlug}" (p2pEnabled=false).`,
    )
  }
  return { fromProject, toProject }
}

export type TargetMainReadyResult = {
  terminalAddress: string
  wokeTargetMain: boolean
  launchedTargetMain: boolean
}

async function ensureP2PTargetMainReady(deps: {
  store: ProjectStore
  herdrClient: ProjectHerdrClient
  sleepPolicy: ProjectSleepPolicy | null
  launchMain: (slug: string) => Promise<LaunchMainResult>
  wakingMainBySlug: Map<string, Promise<TargetMainReadyResult>>
  targetSlug: string
}): Promise<TargetMainReadyResult> {
  const existing = deps.wakingMainBySlug.get(deps.targetSlug)
  if (existing) return await existing

  const task = (async () => {
    const project = await deps.store.getProject(deps.targetSlug)
    if (!project) {
      throw new ProjectP2PError(
        'not_found',
        `Target project "${deps.targetSlug}" does not exist.`,
      )
    }
    const prevAddr = project.mainTerminalAddress
    if (prevAddr) {
      const snap = deps.herdrClient.getSnapshot()
      const isSleeping = Boolean(
        deps.sleepPolicy?.isTerminalSleeping(prevAddr) ||
          snap.sleeping?.[prevAddr],
      )
      const awakeAddr = deps.sleepPolicy
        ? await deps.sleepPolicy.ensureMainAwake(deps.targetSlug)
        : prevAddr
      const candidateAddr = awakeAddr ?? prevAddr
      const wokeViaSleep = isSleeping || candidateAddr !== prevAddr
      // Fetch authoritative terminal state after wake so an immediately exited
      // resumed process (e.g. missing session file) falls through to cold launch.
      const liveTerm = wokeViaSleep
        ? ((await deps.herdrClient.get(candidateAddr).catch(() => null)) ??
          deps.herdrClient
            .getSnapshot()
            .terminals.find((t) => t.address === candidateAddr) ??
          null)
        : (deps.herdrClient
            .getSnapshot()
            .terminals.find((t) => t.address === candidateAddr) ??
          (await deps.herdrClient.get(candidateAddr).catch(() => null)))
      if (liveTerm?.state === 'live') {
        return {
          terminalAddress: liveTerm.address,
          wokeTargetMain: wokeViaSleep,
          launchedTargetMain: false,
        }
      }
      if (wokeViaSleep && candidateAddr !== prevAddr) {
        await deps.herdrClient.rm?.(candidateAddr).catch(() => {})
      }
    }

    const launched = await deps.launchMain(deps.targetSlug)
    return {
      terminalAddress: launched.terminal.address,
      wokeTargetMain: prevAddr !== null,
      launchedTargetMain: true,
    }
  })().finally(() => {
    if (deps.wakingMainBySlug.get(deps.targetSlug) === task) {
      deps.wakingMainBySlug.delete(deps.targetSlug)
    }
  })

  deps.wakingMainBySlug.set(deps.targetSlug, task)
  return await task
}

export async function deliverP2PMessageToMain(deps: {
  store: ProjectStore
  herdrClient: ProjectHerdrClient
  sleepPolicy: ProjectSleepPolicy | null
  launchMain: (slug: string) => Promise<LaunchMainResult>
  wakingMainBySlug: Map<string, Promise<TargetMainReadyResult>>
  sendRetryDelaysMs?: readonly number[]
  isDisposed: () => boolean
  assertCanStillDeliver?: () => Promise<void>
  onSendDispatch?: (meta: {
    terminalAddress: string
    wokeTargetMain: boolean
    launchedTargetMain: boolean
    dispatchedAt: number
  }) => void
  onSendAttemptFailed?: () => void
  now: () => number
  input: {
    fromProject: ProjectRecord
    toProject: ProjectRecord
    mode: P2PMessageMode
    body: string
    correlationId: string
    hop: number
    fromThreadId?: string
  }
}): Promise<P2PDeliveryReceipt> {
  const { input } = deps
  if (!deps.herdrClient.send) {
    throw new ProjectP2PError(
      'delivery_failed',
      'Cannot deliver cross-project message: herdrClient.send is unavailable.',
      { correlationId: input.correlationId },
    )
  }

  let ready = await ensureP2PTargetMainReady({
    store: deps.store,
    herdrClient: deps.herdrClient,
    sleepPolicy: deps.sleepPolicy,
    launchMain: deps.launchMain,
    wakingMainBySlug: deps.wakingMainBySlug,
    targetSlug: input.toProject.slug,
  })

  const verifyStillAuthorized = async (): Promise<void> => {
    if (deps.isDisposed()) {
      throw new ProjectP2PError('disposed', 'ProjectP2PGateway is disposed.', {
        correlationId: input.correlationId,
      })
    }
    await validateP2PProjectsPair(
      deps.store,
      input.fromProject.slug,
      input.toProject.slug,
    )
    await deps.assertCanStillDeliver?.()
  }

  const formattedText = formatP2PDeliveryMessage(input)
  const attemptSend = (target: TargetMainReadyResult) =>
    sendWithSettlingRetry({
      send: async (addr, text, opts) => {
        deps.onSendDispatch?.({
          terminalAddress: addr,
          wokeTargetMain: target.wokeTargetMain,
          launchedTargetMain: target.launchedTargetMain,
          dispatchedAt: deps.now(),
        })
        try {
          return await deps.herdrClient.send!(addr, text, opts)
        } catch (err) {
          deps.onSendAttemptFailed?.()
          throw err
        }
      },
      address: target.terminalAddress,
      text: formattedText,
      retryDelaysMs: deps.sendRetryDelaysMs,
      isAborted: deps.isDisposed,
      beforeAttempt: async () => {
        await verifyStillAuthorized()
        return { ok: true, address: target.terminalAddress }
      },
    })

  let sendOutcome = await attemptSend(ready)
  if (
    !sendOutcome.ok &&
    sendOutcome.kind === 'not_found' &&
    ready.wokeTargetMain &&
    !ready.launchedTargetMain
  ) {
    const recheck = await deps.herdrClient
      .get(ready.terminalAddress)
      .catch(() => null)
    if (recheck?.state !== 'live') {
      await verifyStillAuthorized()
      await deps.herdrClient.rm?.(ready.terminalAddress).catch(() => {})
      const launched = await deps.launchMain(input.toProject.slug)
      ready = {
        terminalAddress: launched.terminal.address,
        wokeTargetMain: true,
        launchedTargetMain: true,
      }
      sendOutcome = await attemptSend(ready)
    }
  }

  if (!sendOutcome.ok) {
    if (sendOutcome.aborted || deps.isDisposed()) {
      throw new ProjectP2PError('disposed', 'ProjectP2PGateway is disposed.', {
        correlationId: input.correlationId,
      })
    }
    throw new ProjectP2PError(
      'delivery_failed',
      `Failed to deliver cross-project message from "${input.fromProject.slug}" to "${input.toProject.slug}" (terminal "${ready.terminalAddress}"): ${sendOutcome.error.message}`,
      { correlationId: input.correlationId },
    )
  }

  deps.sleepPolicy?.touchActivity(ready.terminalAddress, deps.now())

  return {
    status: 'delivered',
    mode: input.mode,
    fromProjectSlug: input.fromProject.slug,
    toProjectSlug: input.toProject.slug,
    correlationId: input.correlationId,
    hop: input.hop,
    deliveredAt: deps.now(),
    targetMainTerminalAddress: ready.terminalAddress,
    wokeTargetMain: ready.wokeTargetMain,
    launchedTargetMain: ready.launchedTargetMain,
  }
}
