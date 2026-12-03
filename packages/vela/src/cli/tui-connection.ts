import { setTimeout as delay } from 'node:timers/promises'
import { readCliRecovery } from '../daemon/cli-recovery.ts'
import { connectRuntime } from '../daemon/client.ts'
import { ensureDaemonRunning } from '../daemon/launcher.ts'
import { getAppVersion } from '../daemon/protocol.ts'
import type { RuntimeEvent, StreamDeltaEvent } from '../runtime/events.ts'
import type { VelaRuntime } from '../runtime-sdk-types.ts'
import { errorMessage } from './error.ts'
import type { CliSessionClient, SubmissionDraft } from './runtime-client.ts'

export function openReconnectSocket(
  agentDir: string,
  hostEnv: NodeJS.ProcessEnv,
) {
  const options = { agentDir, hostEnv, appVersion: getAppVersion() }
  return async (start: boolean, onDisconnect: (error: Error) => void) => {
    if (start) await ensureDaemonRunning(options, false)
    return connectRuntime({
      ...options,
      autoStart: false,
      onDisconnect,
      timeoutMs: 1500,
    })
  }
}

interface ConnectionHost {
  open?: ReturnType<typeof openReconnectSocket>
  session(): CliSessionClient | undefined
  event(event: RuntimeEvent, recoverAssistant: boolean, replay: boolean): void
  delta(delta: StreamDeltaEvent): void
  offline(): void
  restored(): void
  notice(message: string): void
  restoreDraft(draft: SubmissionDraft, uncertain: boolean): void
}

/** Owns the socket subscriptions and replay cursor for the session displayed in one terminal. */
export class TuiConnection {
  offline = false
  private stopped = false
  private off?: () => void
  private sessionId?: string
  private lastSeq = 0
  private retry?: AbortController
  private reconcileAssistant = false

  constructor(
    public runtime: VelaRuntime,
    private readonly host: ConnectionHost,
  ) {}

  async prepareSession(id: string): Promise<() => void> {
    const checkpoint = this.host.open
      ? await readCliRecovery(this.runtime, id)
      : undefined
    return () => {
      this.sessionId = id
      this.lastSeq = checkpoint?.lastSeq ?? 0
      this.reconcileAssistant = false
    }
  }

  subscribe(): void {
    this.off?.()
    this.off = this.watch(this.runtime, {})
  }

  private watch(
    runtime: VelaRuntime,
    stream: { buffer?: RuntimeEvent[] },
  ): () => void {
    const offEvents = runtime.events.subscribe((event) => {
      if (event.sessionId !== this.sessionId) return
      if (stream.buffer) stream.buffer.push(event)
      else this.deliver(event, false)
    })
    const offDeltas = runtime.events.subscribeDeltas((delta) => {
      if (!stream.buffer && delta.sessionId === this.sessionId)
        this.host.delta(delta)
    })
    return () => {
      offEvents()
      offDeltas()
    }
  }

  private deliver(event: RuntimeEvent, replay: boolean): void {
    if (event.seq <= this.lastSeq) return
    this.lastSeq = event.seq
    this.host.event(event, replay || this.reconcileAssistant, replay)
    if (
      !replay &&
      event.type === 'message_committed' &&
      event.message.role === 'assistant'
    )
      this.reconcileAssistant = false
  }

  disconnected = (): void => {
    if (this.stopped || this.offline) return
    this.offline = true
    this.off?.()
    this.off = undefined
    this.host.offline()
    this.host.notice('Disconnected from Vela daemon. Reconnecting…')
    void this.reconnect(false)
  }

  async reconnect(start: boolean): Promise<void> {
    const open = this.host.open
    if (!this.offline || !open) {
      if (start)
        this.host.notice(
          open
            ? 'Already connected.'
            : 'This session runs locally without a daemon.',
        )
      return
    }
    this.retry?.abort()
    const retry = new AbortController()
    this.retry = retry
    let lastError: unknown
    for (const ms of start ? [0] : [200, 400, 800, 1600, 3200]) {
      try {
        await delay(ms, undefined, { signal: retry.signal })
        await this.attach(open, start, retry.signal)
        return
      } catch (error) {
        if (retry.signal.aborted) return
        lastError = error
        if (/version mismatch/i.test(errorMessage(error))) {
          this.host.notice(
            `${errorMessage(error)}. Reopen with vela --session ${this.sessionId}.`,
          )
          return
        }
      }
    }
    this.host.notice(
      `Could not reconnect: ${errorMessage(lastError)}. Run /reconnect to start or reconnect to the daemon. With a draft, add /reconnect on a separate last line.`,
    )
  }

  private async attach(
    open: NonNullable<ConnectionHost['open']>,
    start: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const session = this.host.session()
    if (!session) throw new Error('Session is still opening')
    let lost: Error | undefined
    let next: VelaRuntime | undefined
    next = await open(start, (error) => {
      lost = error
      if (!this.offline && next === this.runtime) this.disconnected()
    })
    const check = () => {
      signal.throwIfAborted()
      if (lost) throw lost
    }
    const buffered: RuntimeEvent[] = []
    const stream: { buffer?: RuntimeEvent[] } = { buffer: buffered }
    const drain = () => {
      for (const event of buffered.splice(0).sort((a, b) => a.seq - b.seq))
        this.deliver(event, true)
    }
    const off = this.watch(next, stream)
    let disposal: Promise<void> | undefined
    const close = () => {
      disposal ??= next.dispose().catch(() => {})
      return disposal
    }
    signal.addEventListener('abort', close, { once: true })
    try {
      check()
      await session.reattach(next)
      for (;;) {
        const page = await next.events.list({
          sessionId: session.id,
          afterSeq: this.lastSeq,
          limit: 200,
        })
        check()
        for (const event of page) this.deliver(event, true)
        if (page.length < 200) break
      }
      await session.recoverSubmissions(this.host.restoreDraft, signal)
      // Inspect after replay. If a run or message changes while inspect is in flight,
      // drain that batch and inspect again so the steering queue is current as well.
      do {
        check()
        drain()
        await session.refresh()
        check()
      } while (
        buffered.some(
          (e) =>
            e.type === 'run_started' ||
            e.type === 'run_finished' ||
            e.type === 'message_committed',
        )
      )
      drain()
      stream.buffer = undefined
    } catch (error) {
      off()
      if (session.runtime === next) session.markDisconnected()
      await close()
      throw error
    } finally {
      signal.removeEventListener('abort', close)
    }
    const previous = this.runtime
    this.runtime = next
    this.off = off
    this.offline = false
    session.disconnected = false
    this.reconcileAssistant = true
    if (previous !== next) void previous.dispose().catch(() => {})
    this.host.restored()
    this.host.notice('Reconnected to Vela daemon.')
  }

  stop(): void {
    this.stopped = true
    this.retry?.abort()
    this.off?.()
    this.off = undefined
  }
}
