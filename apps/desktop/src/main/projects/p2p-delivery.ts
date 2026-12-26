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

type CorrelationChain = {
  visited: string[]
  hopCount: number
  updatedAt: number
}

/** Tracks delivered cross-project correlation chains for `hop <= 3` and cycle detection. */
export class P2PLoopGuard {
  private readonly chains = new Map<string, CorrelationChain>()

  constructor(private readonly now: () => number) {}

  clear(): void {
    this.chains.clear()
  }

  private prune(nowMs: number): void {
    for (const [id, chain] of this.chains) {
      if (nowMs - chain.updatedAt > CORRELATION_CHAIN_TTL_MS) {
        this.chains.delete(id)
      }
    }
    while (this.chains.size > MAX_CORRELATION_CHAINS) {
      const oldest = this.chains.keys().next().value
      if (oldest === undefined) break
      this.chains.delete(oldest)
    }
  }

  evaluate(input: {
    toSlug: string
    correlationId: string
    requestedHop?: number
  }): number {
    this.prune(this.now())
    const chain = this.chains.get(input.correlationId)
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
    const effectiveHop = chain
      ? Math.max(input.requestedHop ?? 1, chain.hopCount + 1)
      : (input.requestedHop ?? 1)
    if (effectiveHop > P2P_MAX_HOPS) {
      throw new ProjectP2PError(
        'loop_detected',
        `Cross-project message loop guard: hop ${effectiveHop} exceeds maximum allowed depth of ${P2P_MAX_HOPS} (correlationId="${input.correlationId}").`,
        { correlationId: input.correlationId },
      )
    }
    if (chain?.visited.includes(input.toSlug)) {
      const trail = [...chain.visited, input.toSlug].join(' -> ')
      throw new ProjectP2PError(
        'loop_detected',
        `Cross-project message cycle detected on correlationId "${input.correlationId}": ${trail}.`,
        { correlationId: input.correlationId },
      )
    }
    return effectiveHop
  }

  commit(
    correlationId: string,
    fromSlug: string,
    toSlug: string,
    hop: number,
  ): void {
    const nowMs = this.now()
    this.prune(nowMs)
    const prev = this.chains.get(correlationId)
    if (!prev) {
      this.chains.set(correlationId, {
        visited: [fromSlug, toSlug],
        hopCount: hop,
        updatedAt: nowMs,
      })
      return
    }
    const visited = [...prev.visited]
    if (!visited.includes(fromSlug)) visited.push(fromSlug)
    visited.push(toSlug)
    this.chains.set(correlationId, {
      visited,
      hopCount: Math.max(prev.hopCount + 1, hop),
      updatedAt: nowMs,
    })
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
      const isSleeping = Boolean(snap.sleeping?.[prevAddr])
      const awakeAddr = deps.sleepPolicy
        ? await deps.sleepPolicy.ensureMainAwake(deps.targetSlug)
        : prevAddr
      const candidateAddr = awakeAddr ?? prevAddr
      const refreshedSnap = deps.herdrClient.getSnapshot()
      const liveTerm =
        refreshedSnap.terminals.find((t) => t.address === candidateAddr) ??
        (await deps.herdrClient.get(candidateAddr).catch(() => null))
      if (liveTerm?.state === 'live') {
        return {
          terminalAddress: liveTerm.address,
          wokeTargetMain: isSleeping || candidateAddr !== prevAddr,
          launchedTargetMain: false,
        }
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
  loopGuard: P2PLoopGuard
  sendRetryDelaysMs?: readonly number[]
  isDisposed: () => boolean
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

  const ready = await ensureP2PTargetMainReady({
    store: deps.store,
    herdrClient: deps.herdrClient,
    sleepPolicy: deps.sleepPolicy,
    launchMain: deps.launchMain,
    wakingMainBySlug: deps.wakingMainBySlug,
    targetSlug: input.toProject.slug,
  })
  const sendOutcome = await sendWithSettlingRetry({
    send: (addr, text, opts) => deps.herdrClient.send!(addr, text, opts),
    address: ready.terminalAddress,
    text: formatP2PDeliveryMessage(input),
    retryDelaysMs: deps.sendRetryDelaysMs,
    isAborted: deps.isDisposed,
  })
  if (!sendOutcome.ok) {
    throw new ProjectP2PError(
      'delivery_failed',
      `Failed to deliver cross-project message from "${input.fromProject.slug}" to "${input.toProject.slug}" (terminal "${ready.terminalAddress}"): ${sendOutcome.error.message}`,
      { correlationId: input.correlationId },
    )
  }

  deps.loopGuard.commit(
    input.correlationId,
    input.fromProject.slug,
    input.toProject.slug,
    input.hop,
  )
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
