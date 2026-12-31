import { errorMessage } from './error.ts'

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000

/**
 * Coordinates CLI exit paths (normal completion, signals, and broken stdout pipes) so active
 * daemon runs are stopped and the IPC client is disposed once before `process.exit()`, with a
 * bounded deadline so wedged IPC cannot hang teardown indefinitely.
 */
export function createCliShutdownController(options: {
  stopActiveRun: (reason: string) => Promise<void>
  cleanup: () => Promise<void>
  exitProcess: (code: number) => void
  onError?: (message: string) => void
  timeoutMs?: number
}) {
  const {
    stopActiveRun,
    cleanup,
    exitProcess,
    onError,
    timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
  } = options
  let kind: 'none' | 'normal' | 'stdout_closed' | 'signal' = 'none'
  let targetCode = 0
  let exited = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let inFlight: Promise<void> | undefined

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const finishExit = () => {
    clearTimer()
    if (exited) return
    exited = true
    exitProcess(targetCode)
  }

  const reportTeardownFailure = (message: string) => {
    if (exited) return
    if (kind === 'stdout_closed') targetCode = 1
    onError?.(message)
  }

  const startTeardown = (
    stopReason: string | undefined,
    bounded: boolean,
  ): Promise<void> => {
    let stopSettled = stopReason === undefined
    const run = async () => {
      if (stopReason !== undefined) {
        try {
          await stopActiveRun(stopReason)
        } catch (error) {
          reportTeardownFailure(
            `[shutdown] Failed to stop active run on ${stopReason}: ${errorMessage(error)}`,
          )
        } finally {
          stopSettled = true
        }
      }
      try {
        await cleanup()
      } catch (error) {
        if (!exited) {
          onError?.(`[shutdown] Cleanup failed: ${errorMessage(error)}`)
        }
      }
    }
    const work =
      bounded && timeoutMs > 0
        ? Promise.race([
            run(),
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                timer = undefined
                reportTeardownFailure(
                  stopSettled
                    ? `[shutdown] Timed out after ${timeoutMs}ms waiting for CLI cleanup`
                    : `[shutdown] Timed out after ${timeoutMs}ms stopping active run on ${stopReason}`,
                )
                resolve()
              }, timeoutMs)
            }),
          ])
        : run()
    inFlight = work.finally(() => finishExit())
    return inFlight
  }

  return {
    /** Normal completion or error exit; waits for any in-flight signal/stdout teardown instead of racing it. */
    exit(code: number): Promise<void> {
      if (inFlight) return inFlight
      kind = 'normal'
      targetCode = code
      return startTeardown(undefined, false)
    },
    /** Downstream closed stdout (`EPIPE` / `ERR_STREAM_DESTROYED`); stops active run once with a bounded timeout and exits 0 (or 1 on stop failure/timeout). */
    onStdoutClosed(reason = 'EPIPE'): Promise<void> {
      if (inFlight) return inFlight
      kind = 'stdout_closed'
      targetCode = 0
      return startTeardown(reason, true)
    },
    /** Process signal (`SIGINT` / `SIGTERM` / `SIGHUP`); first signal tears down cleanly, second signal exits immediately. */
    onSignal(signal: string, code: number): Promise<void> {
      if (kind === 'signal') {
        targetCode = code
        finishExit()
        return Promise.resolve()
      }
      kind = 'signal'
      targetCode = code
      if (inFlight) return inFlight
      return startTeardown(signal, true)
    },
  }
}
