import type { SelectItem, Terminal } from '@earendil-works/pi-tui'
import type { ApprovalRecord } from '../../runtime/approvals.ts'
import type { RuntimeEvent } from '../../runtime/events.ts'
import {
  externalQuestion,
  PERMISSION_CHOICE_HINT,
} from '../../runtime/external-question.ts'
import { storedQuestionOptions } from '../../runtime/wait-for-input.ts'
import type { VelaRuntime } from '../../runtime-sdk-types.ts'
import { copyToClipboard } from '../clipboard.ts'
import type { CliSessionClient } from '../runtime-client.ts'
import { errorMessage, lastAnswer, oneLine, sanitize } from './components.ts'
import { QuestionPicker } from './question-picker.ts'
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
    const stillPending = (
      await host.runtime.approvals.list(event.sessionId).catch(() => undefined)
    )?.some((item) => item.id === event.approvalId)
    if (stillPending === false) return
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
  const targetSessionId = session.id
  const resolvedIds = new Set<string>()
  const stoppedRunIds = new Set<string>()
  const unsubBatch = host.runtime.events.subscribe((ev) => {
    if (ev.sessionId !== targetSessionId) return
    if (ev.type === 'approval_resolved') {
      resolvedIds.add(ev.approvalId)
    } else if (ev.type === 'run_finished' && ev.status !== 'waiting_human') {
      stoppedRunIds.add(ev.runId)
    }
  })
  try {
    const allPending = await host.runtime.approvals.list(targetSessionId)
    if (host.isShuttingDown() || host.getSession()?.id !== targetSessionId)
      return
    const pending = allPending.filter((item) => !isHumanInputApproval(item))
    if (pending.length === 0) {
      if (allPending.length > 0) {
        const st = await host.runtime.sessions
          .status(targetSessionId)
          .catch(() => undefined)
        if (host.isShuttingDown() || host.getSession()?.id !== targetSessionId)
          return
        if (st && !st.activeRunId && st.session.state === 'waiting_human') {
          host.addNotice(
            'Session is waiting for your reply in the editor (or press Esc to stop the run)',
            'dim',
          )
        } else {
          host.addNotice('No pending tool approvals for this session', 'dim')
        }
      } else {
        host.addNotice('No pending approvals for this session', 'dim')
      }
      return
    }
    const normalized = args.trim().toLowerCase()
    for (const item of pending) {
      if (resolvedIds.has(item.id) || stoppedRunIds.has(item.runId)) continue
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
        const watch = watchApprovalLifecycle(
          host.runtime,
          targetSessionId,
          item.id,
          item.runId,
          host.abortSignal,
        )
        let picked: string | undefined
        try {
          if (resolvedIds.has(item.id) || stoppedRunIds.has(item.runId)) {
            continue
          }
          const refreshed = await host.runtime.approvals
            .list(targetSessionId)
            .catch(() => undefined)
          if (
            host.isShuttingDown() ||
            host.getSession()?.id !== targetSessionId ||
            watch.wasExternallyClosed() ||
            (refreshed !== undefined &&
              !refreshed.some((entry) => entry.id === item.id))
          ) {
            continue
          }
          host.addNotice(
            `[Pending approval] ${safeTool}: ${safeSummary}`,
            'warning',
          )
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
        if (
          host.isShuttingDown() ||
          host.getSession()?.id !== targetSessionId ||
          watch.wasExternallyClosed()
        ) {
          return
        }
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
        await host.runtime.stop(targetSessionId, 'Cancelled by user', {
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
  } finally {
    unsubBatch()
  }
}

export async function submitQuestionChoice(
  session: CliSessionClient,
  text: string,
  addNotice: InteractiveApprovalHost['addNotice'],
  signal?: AbortSignal,
): Promise<boolean> {
  const question =
    session.draftQuestion === undefined
      ? session.displayedQuestion
      : session.draftQuestion.question
  session.draftQuestion = undefined
  const numbered = /^[+-]?\d+$/.test(text)
  if (
    session.displayedQuestion?.permission &&
    question !== session.displayedQuestion
  ) {
    addNotice(PERMISSION_CHOICE_HINT, 'warning')
    return true
  }
  if (!question) return false
  const matches = question.options.filter((option) => option.label === text)
  if (
    !numbered &&
    !question.permission &&
    !question.customAnswer &&
    !(question.native && matches.length === 1)
  )
    return false
  if (question.approvalId !== session.displayedQuestion?.approvalId) {
    addNotice(
      'That question has closed. Check the current question before replying.',
      'warning',
    )
    return true
  }
  let optionId: string | undefined
  if (!question.customAnswer) {
    if (numbered) optionId = question.options[Number(text) - 1]?.id
    else if (matches.length === 1) optionId = matches[0]!.id
  }
  if (!question.customAnswer && !optionId) {
    addNotice(
      question.permission
        ? PERMISSION_CHOICE_HINT
        : `Enter a number from 1 to ${question.options.length}, or type your own answer.`,
      'warning',
    )
    return true
  }
  try {
    const result = await session.runtime.approvals.resolve({
      approvalId: question.approvalId,
      decision: 'approved',
      ...(optionId ? { optionId } : { reason: text }),
    })
    if (signal?.aborted) return true
    addNotice(
      `${optionId ? 'Selected' : 'Replied'}: ${cleanText(result.approval.decisionReason ?? text)}`,
      'dim',
    )
    if (session.displayedQuestion === question)
      session.displayedQuestion = undefined
    if (!result.shouldWake) {
      await notifyWaitingHumanInTui(
        session,
        result.approval.runId,
        () => !signal?.aborted,
        addNotice,
      )
    }
  } catch (error) {
    if (signal?.aborted) return true
    addNotice(
      `${errorMessage(error)}. Check the current question before replying.`,
      'warning',
    )
    if (session.displayedQuestion === question) {
      const pending = await session.runtime.approvals
        .list(session.id)
        .catch(() => undefined)
      if (
        pending &&
        !pending.some((item) => item.id === question.approvalId) &&
        session.displayedQuestion === question
      ) {
        session.displayedQuestion = undefined
      }
    }
  }
  return true
}

function showQuestion(
  session: CliSessionClient,
  item: ApprovalRecord,
  addNotice: InteractiveApprovalHost['addNotice'],
) {
  const options = storedQuestionOptions(item.input)
  const heading = `[Waiting for input] ${cleanText(item.summary, 240)}`
  if (!options) {
    session.displayedQuestion = undefined
    addNotice(`${heading} (reply in the editor, or press Esc to cancel)`, 'dim')
    return
  }
  if (session.displayedQuestion?.approvalId === item.id) return
  session.displayedQuestion = new QuestionPicker(
    item.id,
    options.map((option) => ({
      ...option,
      label: cleanText(option.label),
      description: option.description && cleanText(option.description),
    })),
    externalQuestion(item.input)?.kind,
  )
  addNotice(heading, 'dim')
}

export async function notifyWaitingHumanInTui(
  session: CliSessionClient,
  runId: string,
  isCurrentSession: () => boolean,
  addNotice: (text: string, level?: LogLevel | 'dim', raw?: boolean) => void,
): Promise<void> {
  const pending = await session.runtime.approvals
    .list(session.id)
    .catch(() => [])
  if (!isCurrentSession()) return
  const question = pending.find(
    (item) => item.runId === runId && isHumanInputApproval(item),
  )
  if (question) showQuestion(session, question, addNotice)
}

export async function notifyResumedApprovalsInTui(
  session: CliSessionClient,
  isCurrentSession: () => boolean,
  addNotice: (text: string, level?: LogLevel | 'dim', raw?: boolean) => void,
): Promise<string | undefined> {
  const [status, pending] = await Promise.all([
    session.runtime.sessions.status(session.id).catch(() => undefined),
    session.runtime.approvals.list(session.id).catch(() => []),
  ])
  if (!isCurrentSession()) return undefined
  const isSettledWaiting =
    Boolean(status) &&
    !status!.activeRunId &&
    status!.session.state === 'waiting_human'
  const question = pending.find(isHumanInputApproval)
  if (isSettledWaiting && question) showQuestion(session, question, addNotice)
  for (const item of pending) {
    if (isHumanInputApproval(item)) continue
    const safeTool = cleanText(item.toolName, 64)
    const safeSummary = cleanText(item.summary, 240)
    addNotice(
      `[Pending approval] ${safeTool}: ${safeSummary} (run /approve to review, or press Esc to cancel)`,
      'warning',
    )
  }
  return isSettledWaiting ? pending[0]?.runId : undefined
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
