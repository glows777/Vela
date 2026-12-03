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
  private off: (() => void)[] = []
  private sessionId?: string
  private lastSeq = 0
  private retry?: AbortController
  private buffered?: RuntimeEvent[]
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
    for (const off of this.off.splice(0)) off()
    this.off.push(
      this.runtime.events.subscribe((event) => {
        if (event.sessionId !== this.sessionId) return
        if (this.buffered) this.buffered.push(event)
        else this.deliver(event, false)
      }),
      this.runtime.events.subscribeDeltas((delta) => {
        if (!this.buffered && delta.sessionId === this.sessionId)
          this.host.delta(delta)
      }),
    )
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
    if (this.stopped) return
    this.offline = true
    this.host.offline()
    this.host.notice('Disconnected from Vela daemon. Reconnecting…')
    void this.reconnect(false)
  }

  async reconnect(start: boolean): Promise<void> {
    if (!this.offline || !this.host.open) {
      if (start)
        this.host.notice(
          this.host.open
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
      let next: VelaRuntime | undefined
      try {
        await delay(ms, undefined, { signal: retry.signal })
        next = await this.host.open(start, () => {
          if (next && this.runtime === next) this.disconnected()
        })
        retry.signal.throwIfAborted()
        const session = this.host.session()
        if (!session) throw new Error('Session is still opening')
        this.runtime = next
        this.buffered = []
        this.subscribe()
        await session.reattach(next)
        for (;;) {
          const page = await next.events.list({
            sessionId: session.id,
            afterSeq: this.lastSeq,
            limit: 200,
          })
          retry.signal.throwIfAborted()
          for (const event of page) this.deliver(event, true)
          if (page.length < 200) break
        }
        await session.refresh()
        await session.recoverSubmissions(this.host.restoreDraft)
        retry.signal.throwIfAborted()
        for (const event of this.buffered.sort((a, b) => a.seq - b.seq))
          this.deliver(event, true)
        this.buffered = undefined
        this.reconcileAssistant = true
        this.offline = false
        this.host.restored()
        this.host.notice('Reconnected to Vela daemon.')
        return
      } catch (error) {
        await next?.dispose().catch(() => {})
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

  stop(): void {
    this.stopped = true
    this.retry?.abort()
    for (const off of this.off.splice(0)) off()
  }
}
