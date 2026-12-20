import type { HerdrTerminal } from '../../shared/herdr.ts'
import type { HerdrClient } from './client.ts'

const MAX_BYTES = 256 * 1024

type Reason = 'idle' | 'close' | 'sync' | 'cap' | 'abort'

type Options = {
  attach: HerdrClient['attach']
  terminal: Pick<HerdrTerminal, 'address' | 'cols' | 'rows'>
  idleMs: number
  timeoutMs: number
  activeAborts: Set<() => void>
  isStopped: () => boolean
  // A caller can recognize a complete initial screen before the stream goes idle.
  shouldSettle?: (slice: Uint8Array, chunks: readonly Uint8Array[]) => boolean
  unrefIdle?: boolean
}

/**
 * Capture a bounded observe-only snapshot, independently of engine-specific
 * completeness and parsing rules. A timed-out attach may still yield a handle
 * later; the capture owns closing it without waiting for it.
 */
export async function readAttachSnapshot(options: Options): Promise<{
  text: string
  reason: Reason
} | null> {
  const { terminal, activeAborts, isStopped } = options
  if (isStopped()) return null

  const chunks: Uint8Array[] = []
  let totalBytes = 0
  let unackedBytes = 0
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let hardTimer: ReturnType<typeof setTimeout> | undefined
  let reason: Reason | null = null
  let aborted = false
  let resolveDone!: (outcome: Reason) => void
  let resolveAbort!: () => void
  const done = new Promise<Reason>((resolve) => {
    resolveDone = resolve
  })
  const abortSignal = new Promise<void>((resolve) => {
    resolveAbort = resolve
  })
  const finish = (outcome: Reason) => {
    if (reason !== null) return
    reason = outcome
    activeAborts.delete(abort)
    clearTimeout(idleTimer)
    clearTimeout(hardTimer)
    resolveDone(outcome)
  }
  const abort = () => {
    aborted = true
    resolveAbort()
    finish('abort')
  }
  activeAborts.add(abort)

  let handle: Awaited<ReturnType<HerdrClient['attach']>> | undefined
  try {
    hardTimer = setTimeout(abort, options.timeoutMs)
    hardTimer.unref?.()

    const attached = options.attach(
      {
        terminal: terminal.address,
        cols: terminal.cols > 0 ? terminal.cols : 120,
        rows: terminal.rows > 0 ? terminal.rows : 40,
        observe: true,
        history: 0,
      },
      {
        onData: (data) => {
          if (reason !== null || isStopped()) return
          const slice = data.subarray(0, MAX_BYTES - totalBytes)
          chunks.push(slice)
          totalBytes += slice.byteLength
          if (handle) handle.ack(data.byteLength)
          else unackedBytes += data.byteLength

          if (totalBytes >= MAX_BYTES) {
            finish('cap')
            return
          }
          if (options.shouldSettle?.(slice, chunks)) {
            finish('sync')
            return
          }
          clearTimeout(idleTimer)
          idleTimer = setTimeout(() => finish('idle'), options.idleMs)
          if (options.unrefIdle) idleTimer.unref?.()
        },
        onClose: () => finish('close'),
      },
    )
    const raced = await Promise.race([
      attached.then(
        (value) => ({ kind: 'attached' as const, value }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      ),
      abortSignal.then(() => ({ kind: 'aborted' as const })),
    ])
    if (raced.kind === 'error') {
      if (!isStopped() && !aborted) throw raced.error
      return null
    }
    if (raced.kind === 'aborted') {
      void attached.then(
        (late) => late.close().catch(() => {}),
        () => {},
      )
      return null
    }
    handle = raced.value
    if (isStopped() || aborted) return null
    if (unackedBytes > 0) handle.ack(unackedBytes)

    const outcome = await done
    if (isStopped() || totalBytes === 0) return null
    return { text: Buffer.concat(chunks).toString('utf8'), reason: outcome }
  } finally {
    finish('abort')
    await handle?.close().catch(() => {})
  }
}
