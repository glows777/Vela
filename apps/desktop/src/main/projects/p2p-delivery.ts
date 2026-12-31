/**
 * Pure P2P error model, loop guard (`hop <= 3` + cycle detection), bilateral
 * project validation, and target-Main auto-wake / cold-start delivery helpers
 * extracted from `p2p-gateway.ts` to keep every module strictly `< 550` lines.
 */

import type { HerdrTerminal } from '../../shared/herdr.ts'
import {
  P2P_MAX_HOPS,
  type P2PDeliveryReceipt,
  type P2PMessageMode,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectRecord,
} from '../../shared/projects.ts'
import type { BridgeErrorCode } from '../../shared/protocol/methods.ts'
import {
  deliverManagedTerminalText,
  type ManagedTerminalLifecycle,
} from '../herdr/terminal-lifecycle/index.ts'
import type { LaunchMainResult, ProjectHerdrClient } from './launcher.ts'
import { assertValidProjectSlug } from './paths.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectStore } from './store.ts'
import { openWakeTurnStateLocked } from './turn-status.ts'
import type { ProjectWakeScheduler } from './wake-scheduler.ts'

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
      `Reply using the \`message_reply\` MCP tool with \`correlation_id: "${input.correlationId}"\` and your reply \`body\`.`,
    )
  }
  return lines.join('\n')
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
  terminal?: HerdrTerminal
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
          terminal: liveTerm,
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
      terminal: launched.terminal,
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
  terminalLifecycle?: ManagedTerminalLifecycle | null
  sleepPolicy: ProjectSleepPolicy | null
  launchMain: (slug: string) => Promise<LaunchMainResult>
  wakingMainBySlug: Map<string, Promise<TargetMainReadyResult>>
  sendRetryDelaysMs?: readonly number[]
  isDisposed: () => boolean
  assertCanStillDeliver?: () => Promise<void>
  assertCanStillDeliverWhenQueued?: () => Promise<void>
  onSendDispatch?: (meta: {
    terminalAddress: string
    wokeTargetMain: boolean
    launchedTargetMain: boolean
    dispatchedAt: number
  }) => void
  onSendAttemptFailed?: () => void
  formattedTextOverride?: string
  openTurnState?: (
    terminalAddress: string,
  ) => Promise<{ rollback: () => Promise<void> }>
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

  const formattedText =
    deps.formattedTextOverride ?? formatP2PDeliveryMessage(input)
  const attemptSend = async (target: TargetMainReadyResult) => {
    const turnState = deps.openTurnState
      ? await deps.openTurnState(target.terminalAddress)
      : null
    try {
      const deliveryInput = {
        client: deps.herdrClient,
        address: target.terminalAddress,
        text: formattedText,
        retryDelaysMs: deps.sendRetryDelaysMs,
        isAborted: deps.isDisposed,
        hardenedOptions: target.terminal
          ? { terminal: target.terminal }
          : undefined,
        onBeforeSend: (addr: string) => {
          deps.onSendDispatch?.({
            terminalAddress: addr,
            wokeTargetMain: target.wokeTargetMain,
            launchedTargetMain: target.launchedTargetMain,
            dispatchedAt: deps.now(),
          })
        },
        onSendFailed: () => {
          deps.onSendAttemptFailed?.()
        },
        beforeAttempt: async () => {
          await verifyStillAuthorized()
          return { ok: true as const, address: target.terminalAddress }
        },
        touchActivity: false,
      }
      const outcome = deps.terminalLifecycle
        ? await deps.terminalLifecycle.deliverText(deliveryInput)
        : await deliverManagedTerminalText(deliveryInput)
      if (!outcome.ok && turnState) {
        await turnState.rollback()
      }
      return outcome
    } catch (error) {
      if (turnState) await turnState.rollback()
      throw error
    }
  }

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
        terminal: launched.terminal,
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

export type P2PWakeDeliveryFn = (
  deps: Parameters<typeof deliverP2PMessageToMain>[0] & {
    onQueuedDeliveryFailed?: (error: Error) => void
  },
) => Promise<P2PDeliveryReceipt & { queuedForTurn?: boolean }>

/** Routes cross-project P2P deliveries through `ProjectWakeScheduler` single-flight Coordinator queues. */
export function createSerializedP2PWakeDeliverer(ctx: {
  store: ProjectStore
  client: ProjectHerdrClient
  terminalLifecycle?: ManagedTerminalLifecycle | null
  wakeScheduler: ProjectWakeScheduler
  isTerminalSleeping: (address: string) => boolean
  onDelivered?: (toSlug: string) => void
  now: () => number
}): P2PWakeDeliveryFn {
  return async (deps) => {
    const toSlug = deps.input.toProject.slug
    const currentProject = await ctx.store.getProject(toSlug).catch(() => null)
    const mainAddr = currentProject?.mainTerminalAddress ?? null
    const snap = ctx.client.getSnapshot()
    const liveMain = mainAddr
      ? snap.terminals.find((t) => t.address === mainAddr && t.state === 'live')
      : undefined
    const mainSleeping = Boolean(mainAddr && ctx.isTerminalSleeping(mainAddr))
    if (
      (!liveMain || mainSleeping) &&
      ctx.wakeScheduler.getInFlightWake(toSlug, { role: 'coordinator' })
    ) {
      await ctx.wakeScheduler.resetSession(toSlug, { role: 'coordinator' })
    }

    const outcome = await ctx.wakeScheduler.runSerializedCoordinatorDelivery(
      toSlug,
      {
        reason: 'p2p_message',
        timestamp: deps.now(),
        content: formatP2PDeliveryMessage(deps.input),
        beforeDeliver: async () => {
          if (deps.isDisposed()) {
            throw new ProjectP2PError(
              'disposed',
              'ProjectP2PGateway is disposed.',
              { correlationId: deps.input.correlationId },
            )
          }
          await validateP2PProjectsPair(
            deps.store,
            deps.input.fromProject.slug,
            deps.input.toProject.slug,
          )
          await deps.assertCanStillDeliverWhenQueued?.()
          return true
        },
        onBeforeSend: (terminalAddress) => {
          deps.onSendDispatch?.({
            terminalAddress,
            wokeTargetMain: false,
            launchedTargetMain: false,
            dispatchedAt: ctx.now(),
          })
        },
        onSendFailed: () => deps.onSendAttemptFailed?.(),
        onDeliveryError: (error) => {
          deps.onQueuedDeliveryFailed?.(
            error instanceof ProjectP2PError
              ? error
              : new ProjectP2PError(
                  'delivery_failed',
                  `Failed to deliver queued cross-project message from "${deps.input.fromProject.slug}" to "${deps.input.toProject.slug}": ${error.message}`,
                  { correlationId: deps.input.correlationId },
                ),
          )
        },
      },
      async (packet): Promise<P2PDeliveryReceipt> =>
        await deliverP2PMessageToMain({
          ...deps,
          terminalLifecycle: ctx.terminalLifecycle ?? null,
          onSendDispatch: (meta) => {
            ctx.wakeScheduler.markWakeSendDispatched(toSlug, {
              role: 'coordinator',
            })
            deps.onSendDispatch?.(meta)
          },
          formattedTextOverride: packet.text,
          openTurnState: async (terminalAddress) => {
            const term = ctx.client
              .getSnapshot()
              .terminals.find((t) => t.address === terminalAddress)
            return await openWakeTurnStateLocked({
              agentDir: ctx.store.root.agentDir,
              projectSlug: toSlug,
              sessionThreadId:
                term?.labels[PROJECT_THREAD_LABEL_KEY]?.trim() || 'main',
              wakeId: packet.wakeId,
              now: ctx.now,
            })
          },
        }),
    )

    if (outcome.mode === 'delivered') {
      ctx.onDelivered?.(toSlug)
      return outcome.result
    }
    return {
      status: 'delivered',
      mode: deps.input.mode,
      fromProjectSlug: deps.input.fromProject.slug,
      toProjectSlug: toSlug,
      correlationId: deps.input.correlationId,
      hop: deps.input.hop,
      deliveredAt: ctx.now(),
      targetMainTerminalAddress: liveMain?.address ?? mainAddr ?? undefined,
      wokeTargetMain: false,
      launchedTargetMain: false,
      queuedForTurn: true,
    }
  }
}
