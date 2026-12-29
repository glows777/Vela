/**
 * Desktop Routine Executor for Vela Projects v3 (`ProjectRuntime`):
 * - Dispatches routines through `ProjectV3Harness.dispatchRoutineWake`
 *   (`ProjectWakeScheduler` single-flight queue + `turn-state.json`) to an
 *   isolated worker thread (when repos exist) or Main Coordinator.
 * - Instructs v3 agents to report non-empty findings via `post_message` or
 *   conclude silently via `no_reply_needed({ reason: "nothing_to_add" })`,
 *   reading outcomes from `ChannelStore` messages (zero raw-transcript scraping
 *   required on 0-trailing-text engines), while preserving fallback completion
 *   detection, loud error surfacing, and leak-free `dispose()` cancellation.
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
  target: ProjectRoutineTarget,
): string {
  const reportRule =
    target === 'main'
      ? 'If anything requires attention or reporting, post your findings with post_message(target="channel", ...). If nothing requires action or reporting, conclude silently with no_reply_needed({ reason: "nothing_to_add" }).'
      : 'If anything requires attention or reporting, report your findings with post_message(...). If nothing requires action or reporting, conclude silently with no_reply_needed({ reason: "nothing_to_add" }).'
  const parts = [
    `[Routine: ${ctx.routine.name} (${ctx.triggerKind})]`,
    ctx.routine.prompt,
    ...(ctx.webhookEvent
      ? [
          `Webhook event: ${ctx.webhookEvent.event}${ctx.webhookEvent.action ? `.${ctx.webhookEvent.action}` : ''}${ctx.webhookEvent.repo ? ` on ${ctx.webhookEvent.repo}` : ''}`,
        ]
      : []),
    reportRule,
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

function waitForRoutineCompletion(options: {
  herdrRuntime: HerdrRuntime
  getTerminalAddress: () => string | undefined
  isWakeDispatched: () => boolean
  routineName: string
  reusedMain: boolean
  initialTerminal?: HerdrTerminal
  getBaselineTurn: () => number
  getBaselineStatusMs: () => number | null
  timeoutMs: number
  isDisposed: () => boolean
  activeAborts: Set<() => void>
  mcpOutcomePromise: Promise<{
    output: string
    alreadyPostedToChannel: boolean
    viaMcp: boolean
    terminalAddress?: string
  }>
}): Promise<
  | {
      kind: 'mcp'
      output: string
      alreadyPostedToChannel: boolean
      terminalAddress?: string
    }
  | { kind: 'terminal'; terminal: HerdrTerminal }
> {
  const {
    herdrRuntime,
    getTerminalAddress,
    isWakeDispatched,
    routineName,
    reusedMain,
    initialTerminal,
    getBaselineTurn,
    getBaselineStatusMs,
    timeoutMs,
    isDisposed,
    activeAborts,
    mcpOutcomePromise,
  } = options

  if (!reusedMain && initialTerminal && initialTerminal.state !== 'live') {
    if (isErroredFinishedTerminal(initialTerminal)) {
      return Promise.reject(
        formatFinishedTerminalError(routineName, initialTerminal),
      )
    }
    return Promise.resolve({ kind: 'terminal', terminal: initialTerminal })
  }

  return new Promise((resolve, reject) => {
    let settled = false
    let sawTerminal = reusedMain
    let sawActive = false
    let unsubscribe: (() => void) | null = null
    let timer: ReturnType<typeof setTimeout> | null = null

    const finish = (outcome: {
      value?:
        | {
            kind: 'mcp'
            output: string
            alreadyPostedToChannel: boolean
            terminalAddress?: string
          }
        | { kind: 'terminal'; terminal: HerdrTerminal }
      error?: Error
    }) => {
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
      else resolve(outcome.value!)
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

    void mcpOutcomePromise.then(
      (res) => {
        finish({
          value: {
            kind: 'mcp',
            output: res.output,
            alreadyPostedToChannel: res.alreadyPostedToChannel,
            ...(res.terminalAddress
              ? { terminalAddress: res.terminalAddress }
              : {}),
          },
        })
      },
      (err: unknown) => {
        finish({
          error: err instanceof Error ? err : new Error(String(err)),
        })
      },
    )

    const evaluate = (snap: HerdrSnapshot) => {
      if (settled) return
      if (isDisposed()) {
        abort()
        return
      }
      if (snap.connection !== 'connected') return
      // When a routine wake is queued behind an in-flight Coordinator turn, do not
      // inspect terminal completion transitions until our wake is actually dispatched.
      if (reusedMain && !isWakeDispatched()) return
      const terminalAddress = getTerminalAddress()
      if (!terminalAddress) return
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

      const turnAdvanced = term.turn > getBaselineTurn()
      const statusAdvanced =
        term.status_ms !== null && term.status_ms !== getBaselineStatusMs()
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
        finish({ value: { kind: 'terminal', terminal: term } })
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
        finish({ value: { kind: 'terminal', terminal: term } })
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
    const prompt = buildDesktopRoutinePrompt(ctx, target)
    let terminalAddress: string | undefined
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
        origin: 'routine',
        ...(ctx.routine.engine ? { engineOverride: ctx.routine.engine } : {}),
      })
      terminalAddress = launched.terminal.address
      threadId = launched.thread.id
      initialTerminal = launched.terminal
      baselineStatusMs = launched.terminal.status_ms ?? null
      const latestThreadTerm = herdrRuntime.client
        .getSnapshot()
        .terminals.find((t) => t.address === terminalAddress)
      if (latestThreadTerm && latestThreadTerm.state !== 'live') {
        if (isErroredFinishedTerminal(latestThreadTerm)) {
          throw Object.assign(
            formatFinishedTerminalError(ctx.routine.name, latestThreadTerm),
            { threadId, terminalAddress },
          )
        }
        return { output: '', threadId, terminalAddress }
      }
    } else {
      const liveMain = ctx.project.mainTerminalAddress
        ? snap.terminals.find(
            (term) =>
              term.address === ctx.project.mainTerminalAddress &&
              term.state === 'live' &&
              !snap.sleeping?.[term.address],
          )
        : undefined
      if (liveMain) {
        reusedMain = true
        terminalAddress = liveMain.address
        baselineTurn = liveMain.turn
        baselineStatusMs = liveMain.status_ms ?? null
        const prevTranscript = await herdrRuntime.transcriptService
          .getTranscript(liveMain.address, false, false)
          .catch(() => null)
        baselineMsgCount = prevTranscript?.messages.length ?? 0
        baselineAssistantId = lastAssistantMessageId(prevTranscript?.messages)
      }
    }

    let sendDispatched = false
    let dispatchTranscriptRefresh: Promise<void> | null = null
    const routineWake = await runtime.dispatchRoutineWake({
      projectSlug: ctx.project.slug,
      target,
      ...(threadId ? { threadId } : {}),
      routineId: ctx.routine.id,
      prompt,
      ...(target === 'main' && ctx.routine.engine
        ? { engineOverride: ctx.routine.engine }
        : {}),
      onBeforeSend: (addr) => {
        terminalAddress = addr
        const liveTerm = herdrRuntime.client
          .getSnapshot()
          .terminals.find((t) => t.address === addr)
        if (liveTerm) {
          baselineTurn = liveTerm.turn
          baselineStatusMs = liveTerm.status_ms ?? null
        }
        if (reusedMain) {
          dispatchTranscriptRefresh = herdrRuntime.transcriptService
            .getTranscript(addr, false, false)
            .then((latest) => {
              if (!latest) return
              baselineMsgCount = latest.messages.length
              baselineAssistantId = lastAssistantMessageId(latest.messages)
            })
            .catch(() => {})
        }
        sendDispatched = true
      },
    })
    terminalAddress = routineWake.getTerminalAddress() ?? terminalAddress

    const wakeTarget =
      target === 'main'
        ? ({ role: 'coordinator' } as const)
        : ({ role: 'thread', threadId: threadId! } as const)
    const releaseUnclosedWakeSlot = async () => {
      const wakeId = routineWake.getWakeId()
      if (
        wakeId &&
        runtime.wakeScheduler.getInFlightWake(ctx.project.slug, wakeTarget)
          ?.wakeId === wakeId
      ) {
        await runtime.wakeScheduler
          .resetSession(ctx.project.slug, wakeTarget, { drainPending: true })
          .catch(() => {})
      }
    }

    let completion:
      | {
          kind: 'mcp'
          output: string
          alreadyPostedToChannel: boolean
          terminalAddress?: string
        }
      | { kind: 'terminal'; terminal: HerdrTerminal }
    try {
      completion = await waitForRoutineCompletion({
        herdrRuntime,
        getTerminalAddress: () =>
          routineWake.getTerminalAddress() ?? terminalAddress,
        isWakeDispatched: () => sendDispatched,
        routineName: ctx.routine.name,
        reusedMain,
        initialTerminal,
        getBaselineTurn: () => baselineTurn,
        getBaselineStatusMs: () => baselineStatusMs,
        timeoutMs,
        isDisposed,
        activeAborts,
        mcpOutcomePromise: routineWake.promise,
      })
    } catch (cause) {
      routineWake.cancel()
      await releaseUnclosedWakeSlot()
      const err = cause instanceof Error ? cause : new Error(String(cause))
      const resolvedAddr = routineWake.getTerminalAddress() ?? terminalAddress
      throw Object.assign(err, {
        ...(threadId ? { threadId } : {}),
        ...(resolvedAddr ? { terminalAddress: resolvedAddr } : {}),
      })
    } finally {
      routineWake.cancel()
    }

    const resolvedTerminalAddress =
      (completion.kind === 'mcp'
        ? completion.terminalAddress
        : completion.terminal.address) ??
      routineWake.getTerminalAddress() ??
      terminalAddress

    if (completion.kind === 'mcp') {
      return {
        output: completion.output,
        alreadyPostedToChannel: completion.alreadyPostedToChannel,
        ...(threadId ? { threadId } : {}),
        ...(resolvedTerminalAddress
          ? { terminalAddress: resolvedTerminalAddress }
          : {}),
      }
    }

    // Legacy / non-MCP terminal completion fallback: prefer any ChannelStore
    // messages posted during this wake before falling back to transcript scraping,
    // and clear our routine wake slot if the non-MCP session never called MCP close.
    await releaseUnclosedWakeSlot()

    const mcpOutput = routineWake.getCollectedOutput()
    if (mcpOutput) {
      return {
        output: mcpOutput,
        alreadyPostedToChannel: routineWake.wasPostedToChannel(),
        ...(threadId ? { threadId } : {}),
        ...(resolvedTerminalAddress
          ? { terminalAddress: resolvedTerminalAddress }
          : {}),
      }
    }

    await dispatchTranscriptRefresh
    const finalTerminal = completion.terminal
    const transcript = resolvedTerminalAddress
      ? await herdrRuntime.transcriptService
          .getTranscript(resolvedTerminalAddress, false, true)
          .catch(() => null)
      : null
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
      ...(resolvedTerminalAddress
        ? { terminalAddress: resolvedTerminalAddress }
        : {}),
    }
  }
}
