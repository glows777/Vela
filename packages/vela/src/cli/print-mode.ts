import type { AgentErrorKind, ImageContent } from '../driver/index.ts'
import { failureHint } from '../driver/index.ts'
import type { RuntimeEvent } from '../runtime/events.ts'
import type { VelaRuntime } from '../runtime-sdk-types.ts'
import {
  isStdoutClosed,
  jsonEvent,
  toJsonLine,
  writeStdout,
} from './json-event.ts'
import type { CliSessionClient } from './runtime-client.ts'

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(
      (part): part is { type: string; text: string } =>
        typeof part === 'object' &&
        part !== null &&
        (part as { type?: unknown }).type === 'text' &&
        typeof (part as { text?: unknown }).text === 'string',
    )
    .map((part) => part.text)
    .join('')
}

/**
 * Print mode (like pi's): send messages in order, then exit; returns the exit code.
 * - `text` (`-p`): stdout gets only the last assistant answer; on failure or abort the reason goes to stderr, exit code 1.
 * - `json` (`--mode json`): a session header line, then one v0.9 `RuntimeEvent` / `StreamDeltaEvent` JSON line per event.
 */
export async function runPrintMode(options: {
  runtime: VelaRuntime
  session: CliSessionClient
  messages: string[]
  images?: ImageContent[]
  mode: 'text' | 'json'
}): Promise<number> {
  const { runtime, session, messages, mode } = options
  let writing = Promise.resolve()
  let lastReply = ''
  let userRunFailed = false
  let userRunWaitingHuman = false
  let failure:
    | {
        message: string
        kind: AgentErrorKind | undefined
        errorHint?: string
      }
    | undefined

  interface ObservedRun {
    runId: string
    trigger: string
    inboxEventIds?: readonly string[]
    reply: string
    failed: boolean
    waitingHuman?: boolean
    autoDeniedApproval?: boolean
    approvalSummary?: string
    failure?: {
      message: string
      kind: AgentErrorKind | undefined
      errorHint?: string
    }
  }
  const observedRuns = new Map<string, ObservedRun>()
  const ownRunIds = new Set<string>()
  const pendingAutoDenials = new Set<Promise<void>>()
  let activePromptEventId: string | undefined
  const bufferedApprovals: Array<
    Extract<RuntimeEvent, { type: 'approval_requested' }>
  > = []

  const isHumanInputRequest = (
    event: Extract<RuntimeEvent, { type: 'approval_requested' }>,
  ): boolean =>
    event.toolName === 'wait_for_input' && event.toolCallId === event.approvalId

  const recomputeOwnRunIds = (): void => {
    if (activePromptEventId === undefined) return
    let changed = true
    while (changed) {
      changed = false
      for (const r of observedRuns.values()) {
        if (ownRunIds.has(r.runId)) continue
        const matchesPrompt = Boolean(
          r.inboxEventIds?.includes(activePromptEventId),
        )
        const matchesChildJob =
          r.trigger === 'job' &&
          Boolean(
            r.inboxEventIds?.some((id) =>
              [...ownRunIds].some((parentId) =>
                id.startsWith(`job_${parentId}_`),
              ),
            ),
          )
        if (matchesPrompt || matchesChildJob) {
          ownRunIds.add(r.runId)
          changed = true
        }
      }
    }
  }

  const maybeHandleApprovalRequested = (
    event: Extract<RuntimeEvent, { type: 'approval_requested' }>,
  ): void => {
    recomputeOwnRunIds()
    const run = observedRuns.get(event.runId)
    if (!run || !ownRunIds.has(event.runId)) return
    run.approvalSummary = event.summary
    if (!isHumanInputRequest(event)) {
      run.autoDeniedApproval = true
      let task!: Promise<void>
      task = runtime.approvals
        .resolve({
          approvalId: event.approvalId,
          decision: 'denied',
          reason:
            'Tool approval requires an interactive session; run vela interactively to confirm.',
        })
        .then(() => {})
        .catch(() => {})
        .finally(() => {
          pendingAutoDenials.delete(task)
        })
      pendingAutoDenials.add(task)
    }
  }

  let headerWritten = mode !== 'json'
  const pendingJsonLines: string[] = []
  const enqueueJsonLine = (line: string) => {
    if (isStdoutClosed()) return
    if (!headerWritten) {
      pendingJsonLines.push(line)
      return
    }
    writing = writing.then(() => writeStdout(line))
  }

  const unsubEvents = runtime.events.subscribe((event) => {
    if (event.sessionId !== session.id) return
    if (mode === 'json') {
      enqueueJsonLine(jsonEvent(event))
    }
    if (event.type === 'run_started') {
      const prev = observedRuns.get(event.runId)
      const mergedInboxIds = [
        ...new Set([
          ...(prev?.inboxEventIds ?? []),
          ...(event.inboxEventIds ?? []),
        ]),
      ]
      observedRuns.set(event.runId, {
        runId: event.runId,
        trigger: prev?.trigger ?? event.trigger,
        ...(mergedInboxIds.length > 0 ? { inboxEventIds: mergedInboxIds } : {}),
        reply: prev?.reply ?? '',
        failed: false,
      })
      recomputeOwnRunIds()
    } else if (event.type === 'approval_requested') {
      if (activePromptEventId === undefined) {
        bufferedApprovals.push(event)
      } else {
        maybeHandleApprovalRequested(event)
      }
    } else if (event.type === 'message_committed') {
      const msg = event.message as { role?: unknown; content?: unknown }
      if (msg.role === 'assistant' && event.runId) {
        const run = observedRuns.get(event.runId)
        if (run) {
          run.reply = extractMessageText(msg.content)
        }
      }
    } else if (event.type === 'notify' && mode === 'text') {
      console.error(
        event.level === 'info'
          ? event.message
          : `[${event.level}] ${event.message}`,
      )
    } else if (event.type === 'run_finished') {
      const run = observedRuns.get(event.runId)
      if (!run) return
      if (event.status === 'failed') {
        run.failed = true
        run.failure ??= {
          message: event.error ?? 'Turn failed',
          kind: event.errorKind,
          errorHint: event.errorHint,
        }
      } else if (event.status === 'stopped') {
        run.failed = true
        run.failure ??= { message: 'Stopped', kind: undefined }
      } else if (event.status === 'waiting_human') {
        run.failed = true
        run.waitingHuman = true
        run.failure ??= {
          message: run.approvalSummary
            ? `Waiting for human approval or input: ${run.approvalSummary}`
            : 'Waiting for human approval or input',
          kind: undefined,
        }
      }
    }
  })

  const unsubDeltas =
    mode === 'json'
      ? runtime.events.subscribeDeltas((delta) => {
          if (delta.sessionId !== session.id) return
          enqueueJsonLine(jsonEvent(delta))
        })
      : () => {}

  if (mode === 'json') {
    const snap = await session.refresh({ includeEntries: false })
    await writeStdout(
      toJsonLine({
        type: 'session',
        id: session.id,
        cwd: snap.cwd,
        model: snap.modelInfo?.ref,
        thinkingLevel: snap.thinkingLevel,
      }),
    )
    headerWritten = true
    if (pendingJsonLines.length > 0 && !isStdoutClosed()) {
      const flushed = pendingJsonLines.splice(0)
      writing = writing.then(async () => {
        for (const line of flushed) {
          if (isStdoutClosed()) break
          await writeStdout(line)
        }
      })
    }
  }

  let exitCode = 0
  try {
    for (const [index, message] of messages.entries()) {
      if (isStdoutClosed()) break
      observedRuns.clear()
      ownRunIds.clear()
      activePromptEventId = undefined
      bufferedApprovals.length = 0
      const res = await session.prompt(message, {
        images: index === 0 ? options.images : undefined,
      })
      if (!res.handledCommand) {
        activePromptEventId = res.eventId
        recomputeOwnRunIds()
        if (activePromptEventId !== undefined && bufferedApprovals.length > 0) {
          for (const queued of bufferedApprovals.splice(0)) {
            maybeHandleApprovalRequested(queued)
          }
        } else {
          bufferedApprovals.length = 0
        }
        for (;;) {
          await session.waitForSettled()
          if (isStdoutClosed() || pendingAutoDenials.size === 0) break
          await Promise.all([...pendingAutoDenials])
        }
        if (isStdoutClosed()) break
        recomputeOwnRunIds()
        const runsList = [...observedRuns.values()]
        const matchedIdx = res.eventId
          ? runsList.findIndex((r) => r.inboxEventIds?.includes(res.eventId!))
          : runsList.length - 1
        if (matchedIdx === -1) {
          if (res.eventId) {
            const status = await runtime.sessions.status(session.id)
            userRunFailed = true
            failure = {
              message:
                status.session.state === 'waiting_human'
                  ? 'Waiting for human approval or input'
                  : `Prompt ${res.eventId} was queued but did not run`,
              kind: undefined,
            }
          }
        } else {
          const matchedRun = runsList[matchedIdx]!
          const trailingRuns = runsList.slice(matchedIdx + 1)
          const jobRuns = trailingRuns.filter(
            (r) => r.trigger === 'job' && ownRunIds.has(r.runId),
          )
          userRunWaitingHuman = Boolean(matchedRun.waitingHuman)
          lastReply =
            matchedRun.reply ||
            (userRunWaitingHuman ? (matchedRun.approvalSummary ?? '') : '')
          userRunFailed = matchedRun.failed
          failure = matchedRun.failure ?? jobRuns.find((r) => r.failed)?.failure
        }
      }
      if (failure) break
    }
    if (
      !isStdoutClosed() &&
      mode === 'text' &&
      lastReply &&
      (!userRunFailed || userRunWaitingHuman)
    ) {
      await writeStdout(`${lastReply}\n`)
    }
    if (failure && !isStdoutClosed()) {
      throw new Error(failure.message)
    }
  } catch (error) {
    if (!isStdoutClosed()) {
      const msg = error instanceof Error ? error.message : String(error)
      console.error('[Agent] Turn stopped:', msg)
      const hint = failure?.errorHint ?? failureHint(failure?.kind, error)
      if (mode === 'text' && hint) console.error(hint)
      exitCode = 1
    }
  } finally {
    unsubDeltas()
    unsubEvents()
    await writing
  }
  return exitCode
}
