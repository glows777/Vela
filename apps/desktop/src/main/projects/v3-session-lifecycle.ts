/**
 * Initial thread relay delivery and exited-session wake reset helpers
 * extracted from `ProjectV3Harness` to keep every module cleanly under 800L.
 */

import type { HerdrTerminal } from '../../shared/herdr.ts'
import type { ProjectMessage } from '../../shared/projects.ts'
import type { BlockedWakeRecoveryManager } from './blocked-wake-recovery.ts'
import type { ProjectChannelStore } from './channel-store.ts'
import {
  formatTerminalExitDetail,
  type ProjectRuntimeEvent,
} from './runtime-helpers.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectStore } from './store.ts'
import { toQuotedSnapshot } from './v3-harness-helpers.ts'
import type {
  ProjectWakeScheduler,
  ProjectWakeTarget,
} from './wake-scheduler.ts'

export async function deliverInitialProjectThreadRelay(
  deps: {
    channelStore: ProjectChannelStore
    wakeScheduler: ProjectWakeScheduler
    emit: (event: ProjectRuntimeEvent) => void
  },
  input: {
    projectSlug: string
    threadId: string
    coordinatorThreadId?: string
    prompt: string
    quoteMessageId?: string
    quoted?: ProjectMessage | null
  },
): Promise<void> {
  const quoted =
    input.quoted !== undefined
      ? input.quoted
      : input.quoteMessageId
        ? await deps.channelStore.getMessageById(
            input.projectSlug,
            input.quoteMessageId,
          )
        : null
  const relayMsg = await deps.channelStore.appendMessage(input.projectSlug, {
    target: input.threadId,
    author: {
      kind: 'coordinator',
      ...(input.coordinatorThreadId
        ? { threadId: input.coordinatorThreadId }
        : {}),
    },
    content: input.prompt,
    quotedMessageId: input.quoteMessageId,
  })
  deps.emit({
    type: 'project_message_appended',
    projectSlug: input.projectSlug,
    target: input.threadId,
    message: relayMsg,
  })
  await deps.wakeScheduler.enqueueRelayWake({
    projectSlug: input.projectSlug,
    threadId: input.threadId,
    messageId: relayMsg.id,
    content: input.prompt,
    quotedMessageId: input.quoteMessageId,
    quotedMessage: quoted ? toQuotedSnapshot(quoted) : undefined,
    timestamp: relayMsg.timestamp,
  })
}

export async function handleV3SessionExited(
  deps: {
    isDisposed: () => boolean
    blockedWakeRecovery: BlockedWakeRecoveryManager
    sleepPolicy: ProjectSleepPolicy
    store: ProjectStore
    wakeScheduler: ProjectWakeScheduler
  },
  slug: string,
  target: ProjectWakeTarget,
  term: Pick<HerdrTerminal, 'address' | 'exit_code' | 'signal' | 'reason'>,
): Promise<void> {
  if (deps.isDisposed()) return
  deps.blockedWakeRecovery.cancelTerminal(slug, target, term.address)
  if (deps.sleepPolicy.isTerminalSleeping(term.address)) return
  if (target.role === 'coordinator') {
    const project = await deps.store.getProject(slug).catch(() => null)
    if (!project || project.mainTerminalAddress !== term.address) return
    await deps.wakeScheduler.resetSession(slug, target, {
      drainPending: true,
      errorReason: `Coordinator session exited mid-turn (${formatTerminalExitDetail(term)}).`,
    })
    return
  }
  const threads = await deps.store.listThreads(slug).catch(() => [])
  const thread = threads.find((t) => t.id === target.threadId)
  if (!thread || thread.terminalAddress !== term.address) return
  const exitDetail = formatTerminalExitDetail(term)
  await deps.wakeScheduler.resetSession(slug, target, {
    drainPending: false,
    notifyCoordinatorReason: exitDetail,
    errorReason: `Thread session exited mid-turn (${exitDetail}).`,
  })
}
