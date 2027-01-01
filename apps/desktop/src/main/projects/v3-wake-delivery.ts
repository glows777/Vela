/**
 * Projects v3 wake-packet delivery, Herdr snapshot transition observer, and
 * exited/remote-reconcile session lifecycle controller built on `ProjectContext`.
 */

import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import { PROJECT_THREAD_LABEL_KEY } from '../../shared/projects.ts'
import type {
  ManagedTerminalLifecycle,
  TerminalLifecycleEvent,
  TerminalLifecycleRecord,
} from '../herdr/terminal-lifecycle/index.ts'
import {
  type BlockedWakeRecoveryManager,
  buildAutoRecoveringStartupBlockedError,
  maybeRecordStartupBlockedWake,
} from './blocked-wake-recovery.ts'
import {
  formatTerminalExitDetail,
  type ProjectContext,
  uploadProjectAttachments,
} from './project-context.ts'
import type { ReconcileWakeEvent } from './reconciler.ts'
import { parseProjectTerminalLabels } from './thread-status.ts'
import { openWakeTurnStateLocked } from './turn-status.ts'
import { notifyPhysicalThreadBlocked } from './v3-mcp-bridge.ts'
import type {
  ProjectWakePacket,
  ProjectWakeTarget,
  QueuedWakeItem,
} from './wake-fsm.ts'

export type PrevTerminalStateEntry = {
  state: string
  turn: number
  slug: string
  target: ProjectWakeTarget | null
}

export type V3WakeDeliveryState = {
  readonly blockedWakeRecovery: BlockedWakeRecoveryManager
  readonly autoLaunchingMainSlugs: Set<string>
  readonly stalledThreads: Map<
    string,
    { terminalAddress: string; turn: number }
  >
  readonly prevTermStateByAddr: Map<string, PrevTerminalStateEntry>
  readonly seenLifecycleAddresses?: Set<string>
}

export async function deliverProjectWakePacket(
  ctx: ProjectContext,
  state: V3WakeDeliveryState,
  packet: ProjectWakePacket,
): Promise<
  | { terminalAddress: string; baselineTurn: number; startedWorking: boolean }
  | undefined
> {
  if (ctx.isDisposed()) return undefined
  if (!ctx.herdr.client.send) {
    throw new Error(
      'Cannot deliver project wake: herdrClient.send is unavailable.',
    )
  }

  let targetAddress: string
  let targetTerminal: HerdrTerminal | undefined
  let sessionThreadId: string

  if (packet.target.role === 'coordinator') {
    const project = await ctx.store.getProject(packet.projectSlug)
    if (!project)
      throw new Error(`Project "${packet.projectSlug}" does not exist.`)
    if (project.archived) {
      throw new Error(
        `Project "${project.slug}" is archived; skipping coordinator wake.`,
      )
    }
    let addr = project.mainTerminalAddress
    if (addr && ctx.sleepPolicy.isTerminalSleeping(addr)) {
      addr = await ctx.sleepPolicy.ensureMainAwake(project.slug)
    }
    const liveMain = addr
      ? ctx.herdr.client
          .getSnapshot()
          .terminals.find((t) => t.address === addr && t.state === 'live')
      : undefined
    if (!liveMain) {
      const override = packet.items.find(
        (it) => it.engineOverride,
      )?.engineOverride
      state.autoLaunchingMainSlugs.add(project.slug)
      let launched: Awaited<ReturnType<ProjectContext['launchMain']>>
      try {
        launched = await ctx.launchMain(
          project.slug,
          override ? { engineOverride: override } : undefined,
        )
      } finally {
        state.autoLaunchingMainSlugs.delete(project.slug)
      }
      targetAddress = launched.terminal.address
      targetTerminal = launched.terminal
      sessionThreadId = launched.threadId
    } else {
      targetAddress = liveMain.address
      targetTerminal = liveMain
      sessionThreadId =
        liveMain.labels[PROJECT_THREAD_LABEL_KEY]?.trim() || 'main'
    }
  } else {
    const threadId = packet.target.threadId
    state.stalledThreads.delete(`${packet.projectSlug}:${threadId}`)
    const woken = await ctx.sleepPolicy.wakeThread(packet.projectSlug, threadId)
    if (!woken.woken) {
      throw new Error(
        `Cannot deliver wake to thread "${threadId}" in "${packet.projectSlug}": ${woken.reason}`,
      )
    }
    targetAddress = woken.terminal.address
    targetTerminal = woken.terminal
    sessionThreadId = threadId
  }

  const uploadedPaths: string[] = []
  const uploadedPathsByItem = new Map<QueuedWakeItem, string[]>()
  if (packet.reason !== 'turn_unclosed_nudge') {
    for (const item of packet.items) {
      if (!item.attachments?.length) continue
      const { paths, uploads } = await uploadProjectAttachments(
        ctx.herdr,
        targetAddress,
        item.attachments,
      )
      uploadedPaths.push(...paths)
      if (paths.length > 0) uploadedPathsByItem.set(item, paths)
      item.attachments = undefined
      if (item.messageId && uploads.length > 0) {
        const targetId =
          packet.target.role === 'coordinator'
            ? 'channel'
            : packet.target.threadId
        const updated = await ctx.channelStore.resolveMessageAttachmentPaths(
          packet.projectSlug,
          targetId,
          item.messageId,
          uploads,
        )
        if (updated) {
          ctx.emit({
            type: 'project_message_appended',
            projectSlug: packet.projectSlug,
            target: targetId,
            message: updated,
          })
        }
      }
    }
  }
  const wakeText =
    uploadedPaths.length > 0
      ? `${packet.text}\n\nattached_files:\n${uploadedPaths.join('\n')}`
      : packet.text

  if (packet.isCancelled?.()) return undefined
  const turnState = await openWakeTurnStateLocked({
    agentDir: ctx.store.root.agentDir,
    projectSlug: packet.projectSlug,
    sessionThreadId,
    wakeId: packet.wakeId,
    now: ctx.now,
  })
  if (packet.isCancelled?.()) {
    await turnState.rollback()
    return undefined
  }

  let res: Awaited<ReturnType<ProjectContext['deliverText']>> | undefined
  let caught: unknown
  try {
    res = await ctx.deliverText({
      address: targetAddress,
      text: wakeText,
      onBeforeSend: (addr) => {
        ctx.wakeScheduler.markWakeSendDispatched(
          packet.projectSlug,
          packet.target,
        )
        for (const item of packet.items) item.onBeforeSend?.(addr)
      },
      onSendFailed: () => {
        for (const item of packet.items) item.onSendFailed?.()
      },
      hardenedOptions: targetTerminal
        ? { terminal: targetTerminal }
        : undefined,
      touchActivity: false,
    })
  } catch (error) {
    caught = error
  }
  if (caught !== undefined || !res || !res.ok) {
    await turnState.rollback()
    const failedRes = res && !res.ok ? res : undefined
    const err = caught !== undefined ? caught : failedRes!.error
    const recorded = await maybeRecordStartupBlockedWake({
      recovery: state.blockedWakeRecovery,
      herdr: ctx.herdr,
      packet,
      terminalAddress: targetAddress,
      targetTerminal,
      cause: err,
      ...(failedRes ? { deliveryResult: failedRes } : {}),
      uploadedPathsByItem,
      now: ctx.now,
    })
    if (recorded) throw buildAutoRecoveringStartupBlockedError(recorded)
    throw err
  }

  state.blockedWakeRecovery.cancelTarget(packet.projectSlug, packet.target)
  ctx.sleepPolicy.touchActivity(targetAddress)
  const latest = ctx.herdr.client
    .getSnapshot()
    .terminals.find((t) => t.address === targetAddress)
  return {
    terminalAddress: targetAddress,
    baselineTurn: Math.max(latest?.turn ?? 0, res.result.turn ?? 0),
    startedWorking:
      latest?.status?.state === 'working' || res.result.status === 'working',
  }
}

async function handleV3SessionExited(
  ctx: ProjectContext,
  blockedWakeRecovery: BlockedWakeRecoveryManager,
  slug: string,
  target: ProjectWakeTarget,
  term: Pick<HerdrTerminal, 'address' | 'exit_code' | 'signal' | 'reason'>,
): Promise<void> {
  if (ctx.isDisposed()) return
  blockedWakeRecovery.cancelTerminal(slug, target, term.address)
  if (ctx.sleepPolicy.isTerminalSleeping(term.address)) return
  const detail = formatTerminalExitDetail(term)
  if (target.role === 'coordinator') {
    const project = await ctx.store.getProject(slug).catch(() => null)
    if (!project || project.mainTerminalAddress !== term.address) return
    await ctx.wakeScheduler.resetSession(slug, target, {
      drainPending: true,
      errorReason: `Coordinator session exited mid-turn (${detail}).`,
    })
    return
  }
  const thread = (await ctx.store.listThreads(slug).catch(() => [])).find(
    (t) => t.id === target.threadId,
  )
  if (!thread || thread.terminalAddress !== term.address) return
  await ctx.wakeScheduler.resetSession(slug, target, {
    drainPending: false,
    notifyCoordinatorReason: detail,
    errorReason: `Thread session exited mid-turn (${detail}).`,
  })
}

function wakeTargetFromRecord(record: TerminalLifecycleRecord | null): {
  slug: string
  role: 'main' | 'thread'
  threadId: string | null
  target: ProjectWakeTarget
} | null {
  const own = record?.ownership
  if (!own || (own.role !== 'main' && own.role !== 'thread')) return null
  if (own.role === 'thread' && !own.threadId) return null
  return {
    slug: own.projectSlug,
    role: own.role,
    threadId: own.threadId,
    target:
      own.role === 'main'
        ? { role: 'coordinator' }
        : { role: 'thread', threadId: own.threadId! },
  }
}

function notifyInFlightSessionExited(
  ctx: ProjectContext,
  state: V3WakeDeliveryState,
  slug: string,
  target: ProjectWakeTarget,
  term: Pick<HerdrTerminal, 'address' | 'exit_code' | 'signal' | 'reason'>,
): void {
  const inFlight = ctx.wakeScheduler.getInFlightWake(slug, target)
  if (!inFlight || inFlight.turnClosed) return
  void handleV3SessionExited(
    ctx,
    state.blockedWakeRecovery,
    slug,
    target,
    term,
  ).catch(ctx.reportBackgroundError)
}

function dispatchV3TerminalPhaseState(
  ctx: ProjectContext,
  state: V3WakeDeliveryState,
  rec: TerminalLifecycleRecord,
  options: {
    allowExit: boolean
    drainIfIdle: boolean
    snapshot: HerdrSnapshot | null
  },
): void {
  const info = wakeTargetFromRecord(rec)
  if (!info || !rec.raw) return
  if (
    options.allowExit &&
    rec.phase === 'exited' &&
    !ctx.isTerminalSleeping(rec.address, options.snapshot ?? undefined)
  ) {
    notifyInFlightSessionExited(ctx, state, info.slug, info.target, rec.raw)
    return
  }
  if (rec.phase === 'working') {
    ctx.wakeScheduler.observeSessionWorking(info.slug, info.target)
    if (info.role === 'thread' && info.threadId) {
      state.stalledThreads.delete(`${info.slug}:${info.threadId}`)
    }
    return
  }
  if (
    rec.phase === 'awaiting_approval' &&
    info.role === 'thread' &&
    info.threadId
  ) {
    void notifyPhysicalThreadBlocked(
      ctx,
      info.slug,
      info.threadId,
      rec.raw,
    ).catch(ctx.reportBackgroundError)
    return
  }
  if (
    options.drainIfIdle &&
    rec.phase === 'idle' &&
    (rec.effectiveStatusState === 'done' ||
      rec.effectiveStatusState === 'idle') &&
    !ctx.wakeScheduler.getInFlightWake(info.slug, info.target)
  ) {
    void ctx.wakeScheduler
      .drainPendingIfIdle(info.slug, info.target)
      ?.catch(ctx.reportBackgroundError)
  }
}

export function observeV3LifecycleEvent(
  ctx: ProjectContext,
  state: V3WakeDeliveryState,
  event: TerminalLifecycleEvent,
  lifecycle: ManagedTerminalLifecycle,
): void {
  if (ctx.isDisposed()) return

  if (event.type === 'terminal_migrated') {
    for (const [key, entry] of [...state.stalledThreads.entries()]) {
      if (entry.terminalAddress === event.oldAddress) {
        state.stalledThreads.delete(key)
      }
    }
    state.blockedWakeRecovery.observeLifecycleEvent(event)
    return
  }

  if (event.type === 'terminal_removed') {
    state.seenLifecycleAddresses?.delete(event.address)
    const info = wakeTargetFromRecord(event.previous)
    if (
      info &&
      event.previous &&
      event.previous.phase !== 'exited' &&
      event.previous.phase !== 'sleeping' &&
      !ctx.isTerminalSleeping(event.address, event.snapshot ?? undefined)
    ) {
      notifyInFlightSessionExited(ctx, state, info.slug, info.target, {
        address: event.address,
        exit_code: null,
        signal: null,
        reason: 'terminal_removed',
      })
    }
    state.blockedWakeRecovery.observeLifecycleEvent(event)
    return
  }

  if (event.type === 'terminal_appeared') {
    state.seenLifecycleAddresses?.add(event.address)
    dispatchV3TerminalPhaseState(ctx, state, event.record, {
      allowExit: true,
      drainIfIdle: true,
      snapshot: event.snapshot,
    })
    return
  }

  if (event.type === 'phase_changed') {
    state.seenLifecycleAddresses?.add(event.address)
    dispatchV3TerminalPhaseState(ctx, state, event.current, {
      allowExit: event.previousPhase !== 'sleeping',
      drainIfIdle: false,
      snapshot: event.snapshot,
    })
    state.blockedWakeRecovery.observeLifecycleEvent(event)
    return
  }

  if (event.type === 'status_changed') {
    const rec = event.current
    const info = wakeTargetFromRecord(rec)
    if (info && rec.raw?.state === 'live') {
      const isIdleOrDone =
        event.effectiveStatus === 'done' || event.effectiveStatus === 'idle'
      if (isIdleOrDone) {
        const becameIdle =
          event.previousEffectiveStatus === 'working' ||
          event.turn > event.previousTurn
        const inFlight = ctx.wakeScheduler.getInFlightWake(
          info.slug,
          info.target,
        )
        if (becameIdle && inFlight && !inFlight.turnClosed) {
          void ctx.wakeScheduler
            .onSessionIdle(info.slug, info.target, {
              terminalTurn: event.turn,
              prevWasWorking: event.previousEffectiveStatus === 'working',
              isDone: event.effectiveStatus === 'done',
            })
            .catch(ctx.reportBackgroundError)
        } else if (!inFlight) {
          void ctx.wakeScheduler
            .drainPendingIfIdle(info.slug, info.target)
            ?.catch(ctx.reportBackgroundError)
        }
      }
    }
    return
  }

  if (event.type === 'snapshot_reconciled') {
    if (event.snapshot.connection === 'connected') {
      for (const rec of lifecycle.listByPhase('idle')) {
        const info = wakeTargetFromRecord(rec)
        if (
          !info ||
          (rec.effectiveStatusState !== 'done' &&
            rec.effectiveStatusState !== 'idle')
        ) {
          continue
        }
        if (!ctx.wakeScheduler.getInFlightWake(info.slug, info.target)) {
          void ctx.wakeScheduler
            .drainPendingIfIdle(info.slug, info.target)
            ?.catch(ctx.reportBackgroundError)
        }
      }
    }
    state.blockedWakeRecovery.observeLifecycleEvent(event)
  }
}

/**
 * Seeds `ProjectV3Harness` from already-populated `ManagedTerminalLifecycle`
 * records when `ProjectRuntime.start()` attaches after `HerdrRuntime` already
 * observed the initial connected snapshot.
 */
export function syncV3FromLifecycle(
  ctx: ProjectContext,
  state: V3WakeDeliveryState,
  lifecycle: ManagedTerminalLifecycle,
  snapshot: HerdrSnapshot,
  includeRecoverySnapshot = true,
): void {
  if (ctx.isDisposed()) return
  if (snapshot.connection === 'connected') {
    for (const rec of lifecycle.listTerminals()) {
      if (state.seenLifecycleAddresses?.has(rec.address)) continue
      state.seenLifecycleAddresses?.add(rec.address)
      dispatchV3TerminalPhaseState(ctx, state, rec, {
        allowExit: true,
        drainIfIdle: true,
        snapshot,
      })
    }
  }
  if (includeRecoverySnapshot) {
    state.blockedWakeRecovery.observeSnapshot(snapshot)
  }
}

export function observeV3Snapshot(
  ctx: ProjectContext,
  state: V3WakeDeliveryState,
  snapshot: HerdrSnapshot,
): void {
  if (ctx.isDisposed()) return
  if (snapshot.connection !== 'connected') {
    state.prevTermStateByAddr.clear()
    state.blockedWakeRecovery.observeSnapshot(snapshot)
    return
  }
  const seen = new Set<string>()
  for (const term of snapshot.terminals) {
    const {
      projectSlug: slug,
      role,
      threadId,
    } = parseProjectTerminalLabels(term)
    if (!slug || (role !== 'main' && role !== 'thread')) continue
    seen.add(term.address)
    const target: ProjectWakeTarget | null =
      role === 'main'
        ? { role: 'coordinator' }
        : threadId
          ? { role: 'thread', threadId }
          : null
    const curState =
      term.state === 'live' ? (term.status?.state ?? '') : 'finished'
    const prev = state.prevTermStateByAddr.get(term.address)
    state.prevTermStateByAddr.set(term.address, {
      state: curState,
      turn: term.turn,
      slug,
      target,
    })

    if (term.state !== 'live') {
      if (
        target &&
        (prev === undefined || prev.state !== 'finished') &&
        !ctx.isTerminalSleeping(term.address, snapshot)
      ) {
        const inFlight = ctx.wakeScheduler.getInFlightWake(slug, target)
        if (inFlight && !inFlight.turnClosed) {
          void handleV3SessionExited(
            ctx,
            state.blockedWakeRecovery,
            slug,
            target,
            term,
          ).catch(ctx.reportBackgroundError)
        }
      }
      continue
    }

    if (target && curState === 'working') {
      ctx.wakeScheduler.observeSessionWorking(slug, target)
      if (role === 'thread' && threadId) {
        state.stalledThreads.delete(`${slug}:${threadId}`)
      }
    }
    const isIdleOrDone = curState === 'done' || curState === 'idle'
    const becameIdle =
      prev !== undefined &&
      isIdleOrDone &&
      (prev.state === 'working' || term.turn > prev.turn)
    if (isIdleOrDone && target) {
      const inFlight = ctx.wakeScheduler.getInFlightWake(slug, target)
      if (becameIdle && inFlight && !inFlight.turnClosed) {
        void ctx.wakeScheduler
          .onSessionIdle(slug, target, {
            terminalTurn: term.turn,
            prevWasWorking: prev.state === 'working',
            isDone: curState === 'done',
          })
          .catch(ctx.reportBackgroundError)
      } else if (!inFlight) {
        void ctx.wakeScheduler
          .drainPendingIfIdle(slug, target)
          ?.catch(ctx.reportBackgroundError)
      }
    }
    if (
      role === 'thread' &&
      threadId &&
      curState === 'blocked' &&
      prev?.state !== 'blocked'
    ) {
      void notifyPhysicalThreadBlocked(ctx, slug, threadId, term).catch(
        ctx.reportBackgroundError,
      )
    }
  }

  for (const [addr, prev] of [...state.prevTermStateByAddr.entries()]) {
    if (seen.has(addr)) continue
    state.prevTermStateByAddr.delete(addr)
    if (
      prev.state !== 'finished' &&
      prev.target &&
      !ctx.isTerminalSleeping(addr, snapshot)
    ) {
      const inFlight = ctx.wakeScheduler.getInFlightWake(prev.slug, prev.target)
      if (inFlight && !inFlight.turnClosed) {
        void handleV3SessionExited(
          ctx,
          state.blockedWakeRecovery,
          prev.slug,
          prev.target,
          {
            address: addr,
            exit_code: null,
            signal: null,
            reason: 'terminal_removed',
          },
        ).catch(ctx.reportBackgroundError)
      }
    }
  }
  state.blockedWakeRecovery.observeSnapshot(snapshot)
}

export async function forwardRemoteReconcileWakes(
  ctx: Pick<ProjectContext, 'isDisposed' | 'wakeScheduler' | 'idGenerator'>,
  events: readonly ReconcileWakeEvent[],
): Promise<void> {
  if (ctx.isDisposed() || events.length === 0) return
  for (const ev of events) {
    if (
      ev.machine === null ||
      (ev.kind !== 'completed' &&
        ev.kind !== 'error' &&
        ev.kind !== 'disappeared')
    ) {
      continue
    }
    const detail =
      ev.kind === 'completed'
        ? 'completed its turn and is ready for review'
        : ev.kind === 'disappeared'
          ? `terminal disappeared (${ev.reason || 'terminal_not_found'})`
          : `exited with error (${ev.statusMessage || formatTerminalExitDetail({ exit_code: ev.exitCode ?? null, signal: ev.signal ?? null, reason: ev.reason ?? null })})`
    await ctx.wakeScheduler.enqueueThreadMessageWake({
      projectSlug: ev.projectSlug,
      threadId: ev.threadId,
      threadTitle: ev.threadTitle,
      messageId: `remote_${ev.kind}_${ctx.idGenerator()}`,
      content: `[Remote SSH thread "${ev.threadTitle}" on ${ev.machine} ${detail}. Inspect via read_thread_messages or check the worktree.]`,
      timestamp: ev.observedAt,
    })
  }
}
