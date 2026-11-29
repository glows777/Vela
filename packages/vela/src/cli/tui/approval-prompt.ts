import type { SelectItem, Terminal } from '@earendil-works/pi-tui'
import type { ApprovalRecord } from '../../runtime/approvals.ts'
import type { RuntimeEvent } from '../../runtime/events.ts'
import type { VelaRuntime } from '../../runtime-sdk-types.ts'
import { copyToClipboard } from '../clipboard.ts'
import type { CliSessionClient } from '../runtime-client.ts'
import { errorMessage, lastAnswer, oneLine, sanitize } from './components.ts'
import type { InteractiveOptions, LogLevel } from './types.ts'

export interface InteractiveApprovalHost {
  readonly runtime: VelaRuntime
  readonly abortSignal?: AbortSignal
  getSession(): CliSessionClient | undefined
  isShuttingDown(): boolean
  select(
    title: string,
    items: SelectItem[],
    selected?: string,
    signal?: AbortSignal,
  ): Promise<string | undefined>
  addNotice(text: string, level?: LogLevel | 'dim', raw?: boolean): void
}

function isHumanInputApproval(item: ApprovalRecord): boolean {
  return item.toolName === 'wait_for_input' && item.toolCallRowId === null
}

function isHumanInputApprovalEvent(
  event: Extract<RuntimeEvent, { type: 'approval_requested' }>,
): boolean {
  return (
    event.toolName === 'wait_for_input' && event.toolCallId === event.approvalId
  )
}

function cleanText(value: string, maxLen = 200): string {
  return sanitize(oneLine(value)).slice(0, maxLen)
}

function watchApprovalLifecycle(
  runtime: VelaRuntime,
  sessionId: string,
  approvalId: string,
  runId: string,
  parentSignal?: AbortSignal,
): {
  signal: AbortSignal
  wasExternallyClosed: () => boolean
  cleanup: () => void
} {
  const controller = new AbortController()
  let externallyClosed = false
  const closeExternally = () => {
    if (controller.signal.aborted) return
    externallyClosed = true
    controller.abort()
  }
  if (parentSignal?.aborted) {
    closeExternally()
  } else {
    parentSignal?.addEventListener('abort', closeExternally, { once: true })
  }
  const unsub = runtime.events.subscribe((ev) => {
    if (ev.sessionId !== sessionId) return
    if (ev.type === 'approval_resolved' && ev.approvalId === approvalId) {
      closeExternally()
    } else if (
      ev.type === 'run_finished' &&
      ev.runId === runId &&
      ev.status !== 'waiting_human'
    ) {
      closeExternally()
    }
  })
  return {
    signal: controller.signal,
    wasExternallyClosed: () => externallyClosed,
    cleanup: () => {
      unsub()
      parentSignal?.removeEventListener('abort', closeExternally)
    },
  }
}

export async function promptToolApprovalInTui(
  host: InteractiveApprovalHost,
  event: Extract<RuntimeEvent, { type: 'approval_requested' }>,
): Promise<void> {
  if (host.isShuttingDown()) return
  if (isHumanInputApprovalEvent(event)) {
    // Actionable reply notice is shown when the run settles into waiting_human
    // after streaming its question, avoiding steering into an active run.
    return
  }
  const safeTool = cleanText(event.toolName, 64)
  const safeSummary = cleanText(event.summary, 240)
  host.addNotice(`[Approval requested] ${safeTool}: ${safeSummary}`, 'warning')
  const watch = watchApprovalLifecycle(
    host.runtime,
    event.sessionId,
    event.approvalId,
    event.runId,
    host.abortSignal,
  )
  let choice: string | undefined
  try {
    choice = await host.select(
      `Approve tool "${safeTool}"?`,
      [
        { value: 'approved', label: 'Approve' },
        { value: 'denied', label: 'Deny' },
        { value: 'cancelled', label: 'Cancel run' },
      ],
      'denied',
      watch.signal,
    )
  } finally {
    watch.cleanup()
  }
  if (host.isShuttingDown() || watch.wasExternallyClosed()) return
  if (choice === undefined) {
    host.addNotice(
      'Approval left pending — run /approve to decide, or press Esc to stop the run',
      'dim',
    )
    return
  }
  if (choice === 'cancelled') {
    await host.runtime
      .stop(event.sessionId, 'Cancelled by user', {
        expectedRunId: event.runId,
      })
      .catch((err) => host.addNotice(errorMessage(err), 'error'))
    return
  }
  const decision = choice === 'approved' ? 'approved' : 'denied'
  await host.runtime.approvals
    .resolve({
      approvalId: event.approvalId,
      decision,
      ...(decision === 'denied' ? { reason: 'Denied by user' } : {}),
    })
    .catch((err) => host.addNotice(errorMessage(err), 'error'))
}

export async function approvePendingCommand(
  host: InteractiveApprovalHost,
  args: string,
): Promise<void> {
  const session = host.getSession()
  if (!session) return
  const allPending = await host.runtime.approvals.list(session.id)
  const pending = allPending.filter((item) => !isHumanInputApproval(item))
  if (pending.length === 0) {
    if (allPending.length > 0) {
      host.addNotice(
        'Session is waiting for your reply in the editor (or press Esc to stop the run)',
        'dim',
      )
    } else {
      host.addNotice('No pending approvals for this session', 'dim')
    }
    return
  }
  const normalized = args.trim().toLowerCase()
  for (const item of pending) {
    const safeTool = cleanText(item.toolName, 64)
    const safeSummary = cleanText(item.summary, 240)
    let decision: 'approved' | 'denied' | 'cancelled' | undefined
    if (
      normalized === 'yes' ||
      normalized === 'y' ||
      normalized === 'approve'
    ) {
      decision = 'approved'
    } else if (
      normalized === 'no' ||
      normalized === 'n' ||
      normalized === 'deny'
    ) {
      decision = 'denied'
    } else if (normalized === 'cancel') {
      decision = 'cancelled'
    } else {
      host.addNotice(
        `[Pending approval] ${safeTool}: ${safeSummary}`,
        'warning',
      )
      const watch = watchApprovalLifecycle(
        host.runtime,
        session.id,
        item.id,
        item.runId,
        host.abortSignal,
      )
      let picked: string | undefined
      try {
        picked = await host.select(
          `Approve tool "${safeTool}"?`,
          [
            { value: 'approved', label: 'Approve' },
            { value: 'denied', label: 'Deny' },
            { value: 'cancelled', label: 'Cancel run' },
          ],
          'denied',
          watch.signal,
        )
      } finally {
        watch.cleanup()
      }
      if (host.isShuttingDown() || watch.wasExternallyClosed()) return
      if (picked === undefined) {
        host.addNotice(
          'Approval left pending — run /approve to decide, or press Esc to stop the run',
          'dim',
        )
        return
      }
      decision =
        picked === 'approved' || picked === 'cancelled' ? picked : 'denied'
    }
    if (decision === 'cancelled') {
      await host.runtime.stop(session.id, 'Cancelled by user', {
        expectedRunId: item.runId,
      })
      host.addNotice(`Run cancelled (${safeTool})`, 'dim')
      return
    }
    await host.runtime.approvals.resolve({
      approvalId: item.id,
      decision,
      ...(decision === 'denied' ? { reason: 'Denied by user' } : {}),
    })
    host.addNotice(`Approval ${decision}: ${safeTool}`, 'dim')
  }
}

export async function notifyWaitingHumanInTui(
  runtime: VelaRuntime,
  sessionId: string,
  runId: string,
  addNotice: (text: string, level?: LogLevel | 'dim', raw?: boolean) => void,
): Promise<void> {
  const pending = await runtime.approvals.list(sessionId).catch(() => [])
  for (const item of pending) {
    if (item.runId !== runId || !isHumanInputApproval(item)) continue
    addNotice(
      `[Waiting for input] ${cleanText(item.summary, 240)} (reply in the editor, or press Esc to cancel)`,
      'dim',
    )
  }
}

export async function notifyResumedApprovalsInTui(
  runtime: VelaRuntime,
  sessionId: string,
  addNotice: (text: string, level?: LogLevel | 'dim', raw?: boolean) => void,
): Promise<void> {
  const pending = await runtime.approvals.list(sessionId).catch(() => [])
  for (const item of pending) {
    const safeTool = cleanText(item.toolName, 64)
    const safeSummary = cleanText(item.summary, 240)
    if (isHumanInputApproval(item)) {
      addNotice(
        `[Waiting for input] ${safeSummary} (reply in the editor, or press Esc to cancel)`,
        'dim',
      )
    } else {
      addNotice(
        `[Pending approval] ${safeTool}: ${safeSummary} (run /approve to review, or press Esc to cancel)`,
        'warning',
      )
    }
  }
}

export async function copyLastAnswerInTui(params: {
  session: CliSessionClient | undefined
  options: InteractiveOptions
  terminal: Terminal
  addNotice(text: string, level?: LogLevel | 'dim', raw?: boolean): void
}): Promise<void> {
  if (!params.session) return
  const snap = await params.session.refresh({ includeEntries: true })
  const msgs = snap.branch.flatMap((e) =>
    e.type === 'message' ? [e.message] : [],
  )
  const text = lastAnswer(msgs)
  if (!text) {
    params.addNotice('No answer to copy yet', 'error')
    return
  }
  try {
    await (
      params.options.copyToClipboard ??
      ((value: string) =>
        copyToClipboard(value, {
          writeTerminal: (data) => params.terminal.write(data),
        }))
    )(text)
    params.addNotice('Copied the last answer to the clipboard', 'dim')
  } catch (error) {
    params.addNotice(errorMessage(error), 'error')
  }
}
