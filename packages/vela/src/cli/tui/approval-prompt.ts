import type { SelectItem, Terminal } from '@earendil-works/pi-tui'
import type { RuntimeEvent } from '../../runtime/events.ts'
import type { VelaRuntime } from '../../runtime-sdk-types.ts'
import { copyToClipboard } from '../clipboard.ts'
import type { CliSessionClient } from '../runtime-client.ts'
import { errorMessage, lastAnswer } from './components.ts'
import type { InteractiveOptions, LogLevel } from './types.ts'

export interface InteractiveApprovalHost {
  readonly runtime: VelaRuntime
  getSession(): CliSessionClient | undefined
  isShuttingDown(): boolean
  select(
    title: string,
    items: SelectItem[],
    selected?: string,
  ): Promise<string | undefined>
  addNotice(text: string, level?: LogLevel | 'dim', raw?: boolean): void
}

export async function promptToolApprovalInTui(
  host: InteractiveApprovalHost,
  event: Extract<RuntimeEvent, { type: 'approval_requested' }>,
): Promise<void> {
  if (host.isShuttingDown()) return
  if (event.toolName === 'wait_for_input') {
    host.addNotice(
      `[Waiting for input] ${event.summary} (reply in the editor, or press Esc to cancel)`,
      'dim',
    )
    return
  }
  const choice = await host.select(
    `Approve ${event.toolName}? ${event.summary}`,
    [
      { value: 'approved', label: 'Approve' },
      { value: 'denied', label: 'Deny' },
    ],
    'denied',
  )
  if (host.isShuttingDown()) return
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
  const pending = await host.runtime.approvals.list(session.id)
  if (pending.length === 0) {
    host.addNotice('No pending approvals for this session', 'dim')
    return
  }
  const normalized = args.trim().toLowerCase()
  for (const item of pending) {
    let decision: 'approved' | 'denied' | 'cancelled'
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
      const picked = await host.select(
        `Approve ${item.toolName}? ${item.summary}`,
        [
          { value: 'approved', label: 'Approve' },
          { value: 'denied', label: 'Deny' },
          { value: 'cancelled', label: 'Cancel run' },
        ],
        'denied',
      )
      decision =
        picked === 'approved' || picked === 'cancelled' ? picked : 'denied'
    }
    await host.runtime.approvals.resolve({
      approvalId: item.id,
      decision,
      ...(decision === 'denied' ? { reason: 'Denied by user' } : {}),
    })
    host.addNotice(`Approval ${decision}: ${item.toolName}`, 'dim')
  }
}

export async function notifyResumedApprovalsInTui(
  runtime: VelaRuntime,
  sessionId: string,
  addNotice: (text: string, level?: LogLevel | 'dim', raw?: boolean) => void,
): Promise<void> {
  const pending = await runtime.approvals.list(sessionId).catch(() => [])
  for (const item of pending) {
    if (item.toolName === 'wait_for_input') {
      addNotice(
        `[Waiting for input] ${item.summary} (reply in the editor, or press Esc to cancel)`,
        'dim',
      )
    } else {
      addNotice(
        `[Pending approval] ${item.toolName}: ${item.summary} (run /approve to review, or press Esc to cancel)`,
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
