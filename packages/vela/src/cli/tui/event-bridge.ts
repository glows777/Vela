import {
  branchSummaryMessageText,
  contextEntries,
  isToolResultError,
  summaryMessageText,
} from '../../driver/diagnostics.ts'
import {
  failureHint,
  type ModelMessage,
  type SessionEntry,
} from '../../driver/index.ts'
import type { CliSessionInspection } from '../../driver/runtime-types.ts'
import type { RuntimeEvent, StreamDeltaEvent } from '../../runtime/events.ts'
import type { VelaRuntime } from '../../runtime-sdk-types.ts'
import type { ChatLog } from './chat-log.ts'
import { errorMessage, oneLine, sanitize } from './components.ts'
import { VelaOsc7599Emitter } from './osc-7599.ts'
import type { TerminalProgramStatus } from './program-status.ts'
import type { StatusLine } from './status-line.ts'

export interface InteractiveEventHost {
  readonly log: ChatLog
  readonly statusLine: StatusLine
  readonly requestRender: () => void
  addNotice(text: string, level?: 'info' | 'warning' | 'error' | 'dim'): void
  setShownError(error: string | undefined): void
  movePendingBash(): void
  onRunStarted?(event: Extract<RuntimeEvent, { type: 'run_started' }>): void
  onRunFinished(event: Extract<RuntimeEvent, { type: 'run_finished' }>): void
  onApprovalRequested?(
    event: Extract<RuntimeEvent, { type: 'approval_requested' }>,
  ): void
}

type FailedRun = Pick<
  Extract<RuntimeEvent, { type: 'run_finished' }>,
  'error' | 'errorKind' | 'errorHint'
>

function failureNotice(failure: FailedRun): string {
  const hint =
    failure.errorHint ?? failureHint(failure.errorKind, failure.error)
  return `Error: ${failure.error ?? 'Run failed'}${hint ? `\n${hint}` : ''}`
}

/** Renders the active branch on resume, fork, or tree navigation. */
export function renderSessionBranchHistory(
  log: ChatLog,
  {
    branch,
    turnFailures,
  }: Pick<CliSessionInspection, 'branch' | 'turnFailures'>,
): void {
  const { compaction, entries: shown } = contextEntries(branch)
  if (compaction) {
    log.renderMessage(
      {
        role: 'user',
        content: summaryMessageText(compaction.summary),
      },
      true,
    )
  }
  for (const entry of shown) {
    renderEntry(log, entry)
    const failure = turnFailures?.[entry.id]
    if (failure) {
      log.endTurn('failed')
      log.addNotice(failureNotice(failure), 'error')
    }
  }
  log.endTurn()
}

function renderEntry(log: ChatLog, entry: SessionEntry): void {
  if (entry.type === 'bash_execution') {
    log.endTurn()
    log.addBash(entry.command, !!entry.excludeFromContext).setResult(entry)
    return
  }
  if (entry.type === 'branch_summary') {
    if (entry.summary) {
      log.renderMessage(
        {
          role: 'user',
          content: branchSummaryMessageText(entry.summary),
        },
        true,
      )
    }
    return
  }
  if (entry.type === 'custom_message') {
    log.renderMessage({ role: 'user', content: entry.content }, true, {
      customType: entry.customType,
      display: entry.display,
    })
    return
  }
  if (entry.type !== 'message' || entry.stopReason) return
  const { message } = entry
  if (message.role !== 'tool') log.renderMessage(message, true)
  if (message.role === 'user' || typeof message.content === 'string') {
    return
  }
  for (const part of message.content) {
    if (part.type !== 'tool_result') continue
    log.settleTool(
      part.toolCallId,
      part.output,
      isToolResultError(part.output),
      entry.details?.[part.toolCallId],
    )
  }
}

/** Handles one v0.9 `RuntimeEvent` for the active TUI session. */
function handleRuntimeEventForTui(
  host: InteractiveEventHost,
  event: RuntimeEvent,
  activeSessionId: string,
  recoverAssistant = false,
  replay = false,
): void {
  if (event.sessionId !== activeSessionId) return
  switch (event.type) {
    case 'run_started':
      host.onRunStarted?.(event)
      host.log.endTurn()
      host.setShownError(undefined)
      host.statusLine.start('Thinking…')
      break
    case 'message_committed': {
      const msg = event.message as ModelMessage
      if (msg.role === 'user') {
        const custom = event.customType
          ? { customType: event.customType, display: event.display === true }
          : undefined
        host.log.renderMessage(msg, false, custom)
      } else if (msg.role === 'assistant') {
        if (recoverAssistant) host.log.recoverAssistant(msg)
        host.log.nextMessage()
      }
      break
    }
    case 'tool_started':
      if (!host.log.hasTool(event.toolCallId)) {
        host.log.addTool(event.toolCallId, event.toolName, event.input)
      }
      host.log.startTool(event.toolCallId)
      host.statusLine.startTool(event.toolCallId, event.toolName)
      break
    case 'tool_finished':
      host.log.settleTool(
        event.toolCallId,
        event.result,
        event.isError,
        event.details,
        event.durationMs,
      )
      host.statusLine.finishTool(event.toolCallId)
      break
    case 'auto_retry_start':
      host.log.markFailed()
      host.statusLine.retry(
        `Request failed, retrying in ${Math.round(event.delayMs / 1000)}s (${event.attempt}/${event.maxAttempts}): ${sanitize(oneLine(event.errorMessage))}`,
        event.delayMs,
      )
      break
    case 'auto_retry_end':
      if (!event.success && event.finalError) {
        host.addNotice(
          `Retry failed: ${errorMessage(event.finalError)}`,
          'error',
        )
      }
      break
    case 'compaction_started':
      if (event.reason === 'threshold')
        host.statusLine.start('Compacting context…')
      else host.statusLine.set('Compacting context…')
      break
    case 'compaction_finished': {
      if (event.reason === 'threshold') host.statusLine.stop()
      else host.statusLine.set('Thinking…')
      const label =
        event.reason === 'threshold'
          ? `[context] Summarized ${event.tokensBefore} → ${event.tokensAfter} tokens`
          : event.reason === 'manual'
            ? `[context] Manually compacted ${event.tokensBefore} → ${event.tokensAfter} tokens`
            : `[context] The model said the context is too long; summarized ${event.tokensBefore} → ${event.tokensAfter} tokens and retrying`
      host.addNotice(label, 'dim')
      break
    }
    case 'compaction_failed':
      if (event.reason === 'threshold') host.statusLine.stop()
      else host.statusLine.set('Thinking…')
      if (event.errorMessage) {
        host.addNotice(
          `[context] Compaction failed: ${event.errorMessage}`,
          'error',
        )
      }
      break
    case 'notify':
      host.addNotice(event.message, event.level)
      break
    case 'approval_requested':
      host.statusLine.stop()
      if (!replay) host.onApprovalRequested?.(event)
      break
    case 'run_finished': {
      host.log.endTurn(event.status)
      host.log.stopTools()
      host.statusLine.stop()
      host.movePendingBash()
      if (event.status === 'stopped') {
        host.addNotice('Interrupted', 'dim')
      } else if (event.status === 'failed') {
        host.setShownError(event.error)
        host.addNotice(failureNotice(event), 'error')
      }
      if (!replay) host.onRunFinished(event)
      break
    }
  }
  host.requestRender()
}

/** Handles one v0.9 `StreamDeltaEvent` for the active TUI session. */
function handleRuntimeDeltaForTui(
  host: InteractiveEventHost,
  delta: StreamDeltaEvent,
  activeSessionId: string,
  bashHandlers: Map<string, (chunk: string) => void>,
): void {
  if (delta.sessionId !== activeSessionId) return
  if (delta.type === 'thinking_delta') {
    host.log.appendThinking(delta.delta, delta.contentIndex)
    host.statusLine.set('Thinking…')
  } else if (delta.type === 'text_delta') {
    host.log.appendText(delta.delta, delta.contentIndex)
    host.statusLine.set('Answering…')
  } else if (delta.type === 'toolcall_end') {
    host.log.addTool(
      delta.toolCall.toolCallId,
      delta.toolCall.toolName,
      delta.toolCall.input,
    )
  } else if (delta.type === 'tool_output_delta') {
    host.log.updateTool(delta.toolCallId, delta.delta)
  } else if (delta.type === 'bash_output_delta' && delta.bashId) {
    bashHandlers.get(delta.bashId)?.(delta.delta)
  }
  host.requestRender()
}

/**
 * Subscribes a TUI view to `VelaRuntime` events and deltas, keeping OSC 7599 terminal
 * boundaries strictly ordered ahead of OSC 7501 `done`/`idle` state transitions.
 */
export function subscribeInteractiveRuntimeEvents(options: {
  runtime: VelaRuntime
  host: InteractiveEventHost
  programStatus: TerminalProgramStatus
  writeTerminal?: (data: string) => void
  bashListeners: Map<string, (chunk: string) => void>
  activeSessionId: () => string | undefined
}): { reset: () => void; stop: () => void } {
  const osc7599 = options.writeTerminal
    ? new VelaOsc7599Emitter(options.writeTerminal)
    : undefined
  const unsubEvents = options.runtime.events.subscribe((event) => {
    const sessionId = options.activeSessionId()
    if (!sessionId || event.sessionId !== sessionId) return
    const isTerminalBoundary =
      event.type === 'run_finished' || event.type === 'session_reset'
    if (isTerminalBoundary) {
      // Emit OSC 7599 `e` before OSC 7501 `done`/`idle` so observers decode final frames before closing.
      osc7599?.handleEvent(event)
      options.programStatus.handleEvent(event)
    } else {
      options.programStatus.handleEvent(event)
      osc7599?.handleEvent(event)
    }
    handleRuntimeEventForTui(options.host, event, sessionId)
  })
  const unsubDeltas = options.runtime.events.subscribeDeltas((delta) => {
    const sessionId = options.activeSessionId()
    if (!sessionId || delta.sessionId !== sessionId) return
    osc7599?.handleDelta(delta)
    handleRuntimeDeltaForTui(
      options.host,
      delta,
      sessionId,
      options.bashListeners,
    )
  })
  return {
    reset: () => osc7599?.reset(),
    stop: () => {
      unsubEvents()
      unsubDeltas()
      osc7599?.reset()
    },
  }
}
