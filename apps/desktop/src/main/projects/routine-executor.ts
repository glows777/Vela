/**
 * Desktop Routine Executor for Vela Projects v2 (`ProjectRuntime`):
 * - Dispatches routines to an isolated worker thread (when repos exist) or
 *   the project's live Main Coordinator (launching Main if missing/dead).
 * - Awaits actual turn/thread completion via Herdr snapshot transitions
 *   instead of returning on launch, extracts the final assistant reply so
 *   `(no output)` stays genuinely silent, surfaces execution failures loudly,
 *   and aborts cleanly with zero leaked timers/listeners on `dispose()`.
 *
 * Strictly Electron-free so Node/unit tests exercise the real execution loop.
 */

import type { Message } from '../../shared/bridge.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type {
  ProjectRecord,
  ProjectRoutine,
  ProjectRoutineTarget,
} from '../../shared/projects.ts'
import type { HerdrRuntime } from '../herdr/runtime.ts'
import type { ProjectRoutineExecutor } from './routines-service.ts'
import type { ProjectRuntime } from './runtime.ts'
import { isErroredFinishedTerminal } from './thread-status.ts'
import { extractThreadOutputExcerpt } from './truncation.ts'

const DEFAULT_ROUTINE_TIMEOUT_MS = 15 * 60_000

function resolveProjectRoutineTarget(
  routine: Pick<ProjectRoutine, 'target'>,
  project: Pick<ProjectRecord, 'repos'>,
): ProjectRoutineTarget {
  if (routine.target === 'main' || routine.target === 'thread') {
    return routine.target
  }
  return project.repos.length > 0 ? 'thread' : 'main'
}

function buildDesktopRoutinePrompt(
  ctx: Parameters<ProjectRoutineExecutor>[0],
): string {
  const parts = [
    `[Routine: ${ctx.routine.name} (${ctx.triggerKind})]`,
    ctx.routine.prompt,
    ...(ctx.webhookEvent
      ? [
          `Webhook event: ${ctx.webhookEvent.event}${ctx.webhookEvent.action ? `.${ctx.webhookEvent.action}` : ''}${ctx.webhookEvent.repo ? ` on ${ctx.webhookEvent.repo}` : ''}`,
        ]
      : []),
    'If nothing requires action or reporting, reply with exactly: (no output)',
  ]
  return parts.join('\n')
}

function lastAssistantMessageId(
  messages: readonly Pick<Message, 'id' | 'role'>[] | undefined,
): string | null {
  if (!messages?.length) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (msg.role === 'assistant') return msg.id
  }
  return null
}

function sliceMessagesAfterBaseline(
  messages: readonly Message[] | undefined,
  baselineMsgCount: number,
  baselineAssistantId: string | null,
): readonly Message[] {
  if (!messages?.length) return []
  if (baselineAssistantId) {
    const idx = messages.findIndex((m) => m.id === baselineAssistantId)
    if (idx >= 0) return messages.slice(idx + 1)
  }
  return baselineMsgCount > 0 ? messages.slice(baselineMsgCount) : messages
}

function formatFinishedTerminalError(
  routineName: string,
  term: HerdrTerminal,
): Error {
  if (term.status?.state === 'error' && term.status.msg?.trim()) {
    return new Error(term.status.msg.trim())
  }
  const detail = term.signal
    ? `signal ${term.signal}`
    : term.exit_code !== null && term.exit_code !== 0
      ? `exit code ${term.exit_code}`
      : term.reason?.trim() || 'abnormal exit'
  const reasonSuffix =
    term.reason?.trim() && !detail.includes(term.reason.trim())
      ? `: ${term.reason.trim()}`
      : ''
  return new Error(`Routine "${routineName}" failed (${detail})${reasonSuffix}`)
}

function waitForRoutineTerminalCompletion(options: {
  herdrRuntime: HerdrRuntime
  terminalAddress: string
  routineName: string
  reusedMain: boolean
  initialTerminal?: HerdrTerminal
  baselineTurn: number
  baselineStatusMs: number | null
  timeoutMs: number
  isDisposed: () => boolean
  activeAborts: Set<() => void>
}): Promise<HerdrTerminal> {
  const {
    herdrRuntime,
    terminalAddress,
    routineName,
    reusedMain,
    initialTerminal,
    baselineTurn,
    baselineStatusMs,
    timeoutMs,
    isDisposed,
    activeAborts,
  } = options

  if (!reusedMain && initialTerminal && initialTerminal.state !== 'live') {
    if (isErroredFinishedTerminal(initialTerminal)) {
      return Promise.reject(
        formatFinishedTerminalError(routineName, initialTerminal),
      )
    }
    return Promise.resolve(initialTerminal)
  }

  return new Promise<HerdrTerminal>((resolve, reject) => {
    let settled = false
    let sawTerminal = reusedMain
    let sawActive = false
    let unsubscribe: (() => void) | null = null
    let timer: ReturnType<typeof setTimeout> | null = null

    const finish = (outcome: { terminal?: HerdrTerminal; error?: Error }) => {
      if (settled) return
      settled = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      unsubscribe?.()
      unsubscribe = null
      activeAborts.delete(abort)
      if (outcome.error) reject(outcome.error)
      else resolve(outcome.terminal!)
    }

    const abort = () => {
      finish({
        error: new Error(
          `Routine "${routineName}" aborted because Desktop Projects wiring was disposed.`,
        ),
      })
    }

    if (isDisposed()) {
      abort()
      return
    }
    activeAborts.add(abort)

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        finish({
          error: new Error(
            `Routine "${routineName}" timed out after ${timeoutMs}ms waiting for completion.`,
          ),
        })
      }, timeoutMs)
      timer.unref?.()
    }

    const evaluate = (snap: HerdrSnapshot) => {
      if (settled) return
      if (isDisposed()) {
        abort()
        return
      }
      if (snap.connection !== 'connected') return
      const term = snap.terminals.find((t) => t.address === terminalAddress)
      if (!term) {
        if (!sawTerminal) return
        finish({
          error: new Error(
            `Routine "${routineName}" terminal "${terminalAddress}" disappeared before completing.`,
          ),
        })
        return
      }
      sawTerminal = true

      const turnAdvanced = term.turn > baselineTurn
      const statusAdvanced =
        term.status_ms !== null && term.status_ms !== baselineStatusMs
      const st = term.status?.state
      // Only real work or turn progression marks the routine active; a startup
      // `idle` TUI-ready ping or idle heartbeat refreshing `status_ms` must not
      // prematurely resolve before the agent actually runs.
      if (st === 'working' || st === 'thinking' || turnAdvanced) {
        sawActive = true
      }

      if (term.state !== 'live') {
        if (isErroredFinishedTerminal(term)) {
          finish({ error: formatFinishedTerminalError(routineName, term) })
          return
        }
        finish({ terminal: term })
        return
      }

      if (st === 'error' && (!reusedMain || sawActive || statusAdvanced)) {
        finish({
          error: new Error(
            term.status?.msg?.trim() ||
              `Routine "${routineName}" reported an agent error.`,
          ),
        })
        return
      }

      if (
        (st === 'done' && (!reusedMain || sawActive || statusAdvanced)) ||
        (st === 'idle' && sawActive) ||
        (st === undefined && sawActive && turnAdvanced)
      ) {
        finish({ terminal: term })
      }
    }

    unsubscribe = herdrRuntime.subscribeSnapshot(evaluate)
    evaluate(herdrRuntime.client.getSnapshot())
  })
}

export function createDesktopRoutineExecutor(deps: {
  herdrRuntime: HerdrRuntime
  getRuntime: () => ProjectRuntime
  isDisposed: () => boolean
  activeAborts: Set<() => void>
  timeoutMs?: number
}): ProjectRoutineExecutor {
  const {
    herdrRuntime,
    getRuntime,
    isDisposed,
    activeAborts,
    timeoutMs = DEFAULT_ROUTINE_TIMEOUT_MS,
  } = deps

  return async (ctx) => {
    if (isDisposed()) {
      throw new Error(
        `Desktop Projects wiring is disposed; cannot run routine "${ctx.routine.name}".`,
      )
    }
    const snap = herdrRuntime.client.getSnapshot()
    if (snap.connection !== 'connected') {
      throw new Error(
        `Herdr is not connected; cannot run routine "${ctx.routine.name}".`,
      )
    }

    const runtime = getRuntime()
    const target = resolveProjectRoutineTarget(ctx.routine, ctx.project)
    const prompt = buildDesktopRoutinePrompt(ctx)
    let terminalAddress: string
    let threadId: string | undefined
    let initialTerminal: HerdrTerminal | undefined
    let reusedMain = false
    let baselineTurn = 0
    let baselineStatusMs: number | null = null
    let baselineMsgCount = 0
    let baselineAssistantId: string | null = null

    if (target === 'thread') {
      if (ctx.project.repos.length === 0) {
        throw new Error(
          `Routine "${ctx.routine.name}" targets "thread", but project "${ctx.project.slug}" has no repositories configured. Add a repository or switch the routine target to "main".`,
        )
      }
      const launched = await runtime.spawnThread(ctx.project.slug, {
        title: ctx.routine.name,
        initialPrompt: prompt,
        origin: 'routine',
        ...(ctx.routine.engine ? { engineOverride: ctx.routine.engine } : {}),
      })
      terminalAddress = launched.terminal.address
      threadId = launched.thread.id
      initialTerminal = launched.terminal
      baselineStatusMs = launched.terminal.status_ms ?? null
    } else {
      let mainAddr = ctx.project.mainTerminalAddress
      if (mainAddr && snap.sleeping?.[mainAddr]) {
        mainAddr =
          (await runtime.sleepPolicy.ensureMainAwake(ctx.project.slug)) ??
          mainAddr
      }
      const latestSnap = herdrRuntime.client.getSnapshot()
      const liveMain = mainAddr
        ? latestSnap.terminals.find(
            (term) => term.address === mainAddr && term.state === 'live',
          )
        : undefined
      if (liveMain && herdrRuntime.client.send) {
        reusedMain = true
        terminalAddress = liveMain.address
        baselineTurn = liveMain.turn
        baselineStatusMs = liveMain.status_ms ?? null
        const prevTranscript = await herdrRuntime.transcriptService
          .getTranscript(liveMain.address, false, false)
          .catch(() => null)
        baselineMsgCount = prevTranscript?.messages.length ?? 0
        baselineAssistantId = lastAssistantMessageId(prevTranscript?.messages)
        await herdrRuntime.client.send(liveMain.address, prompt)
      } else {
        const launchedMain = await runtime.launchMain(ctx.project.slug, {
          initialPrompt: prompt,
          ...(ctx.routine.engine ? { engineOverride: ctx.routine.engine } : {}),
        })
        terminalAddress = launchedMain.terminal.address
        initialTerminal = launchedMain.terminal
        baselineStatusMs = launchedMain.terminal.status_ms ?? null
      }
    }

    let finalTerminal: HerdrTerminal
    try {
      finalTerminal = await waitForRoutineTerminalCompletion({
        herdrRuntime,
        terminalAddress,
        routineName: ctx.routine.name,
        reusedMain,
        initialTerminal,
        baselineTurn,
        baselineStatusMs,
        timeoutMs,
        isDisposed,
        activeAborts,
      })
    } catch (cause) {
      const err = cause instanceof Error ? cause : new Error(String(cause))
      throw Object.assign(err, {
        ...(threadId ? { threadId } : {}),
        terminalAddress,
      })
    }

    const transcript = await herdrRuntime.transcriptService
      .getTranscript(terminalAddress, false, true)
      .catch(() => null)
    const freshMessages = reusedMain
      ? sliceMessagesAfterBaseline(
          transcript?.messages,
          baselineMsgCount,
          baselineAssistantId,
        )
      : (transcript?.messages ?? [])

    const statusFresh =
      !reusedMain ||
      finalTerminal.status_ms !== baselineStatusMs ||
      finalTerminal.turn > baselineTurn
    const excerpt = extractThreadOutputExcerpt({
      messages: freshMessages,
      statusMessage: statusFresh ? (finalTerminal.status?.msg ?? null) : null,
      maxChars: 2_000,
    })

    return {
      output: excerpt?.text ?? '',
      ...(threadId ? { threadId } : {}),
      terminalAddress,
    }
  }
}
