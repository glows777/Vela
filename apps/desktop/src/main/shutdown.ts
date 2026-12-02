/**
 * The one place that decides when the desktop app may end (#651).
 *
 * Electron ends an app through a sequence of events: `before-quit` (preventable), then
 * `will-quit`, then `quit`. The app needs `before-quit` to stop the sequence while the daemon
 * question is decided, and then let it finish exactly once.
 *
 * Two rules keep that sequence intact:
 *
 * - A decision in flight owns the quit. Any other request that arrives while it is pending is
 *   also prevented, so a second ⌘Q, window close or signal cannot end the app before the user
 *   has answered, and cannot leave the flag that guards the sequence stuck.
 * - The final `quit()` runs on the next turn, never from a continuation of the dispatch whose
 *   `before-quit` was prevented. Re-entering `quit()` there unwinds through a second
 *   `before-quit` into `window-all-closed`, never reaches `will-quit`, and parks the process
 *   with no window — the hang this module exists to prevent.
 */

/** Where a quit request stands. `pending` owns the single decision; `allowed` lets it through. */
export type ShutdownPhase = 'idle' | 'pending' | 'allowed'

/** The part of Electron's `BeforeQuitEvent` this module needs. */
export interface PreventableEvent {
  preventDefault(): void
}

export interface ShutdownControllerOptions {
  /** The confirmation and cleanup that must settle before the app may end. */
  beforeQuit: () => Promise<boolean>
  /** Ends the app the normal way, so `will-quit` and `quit` listeners still run. */
  quit: () => void
  /** Ends the process without its quit events; only ever used after cleanup settled. */
  exit: (code: number) => void
  /** Carries `quit()` past the dispatch that was prevented. Defaults to `setImmediate`. */
  schedule?: (task: () => void) => unknown
  /** Schedules the fallback for a `quit()` that did not end the process. */
  delay?: (task: () => void, ms: number) => unknown
  cancelDelay?: (handle: unknown) => void
  /** How long `quit()` may take before the process is ended without its quit events. */
  forceExitAfterMs?: number
  log?: (message: string) => void
}

export interface ShutdownController {
  /** Test seam: the phase the controller is in right now. */
  readonly phase: ShutdownPhase
  handleBeforeQuit(event: PreventableEvent): void
  /** A quit that reached `will-quit` needs no fallback any more. */
  handleWillQuit(): void
}

const DEFAULT_FORCE_EXIT_MS = 2_000

export function createShutdownController(
  options: ShutdownControllerOptions,
): ShutdownController {
  const schedule =
    options.schedule ?? ((task) => setTimeout(task, 0) as unknown)
  const delay = options.delay ?? ((task, ms) => setTimeout(task, ms))
  const cancelDelay =
    options.cancelDelay ??
    ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const forceExitAfterMs = options.forceExitAfterMs ?? DEFAULT_FORCE_EXIT_MS
  const log = options.log ?? (() => {})
  let phase: ShutdownPhase = 'idle'
  let fallback: unknown

  const end = () => {
    phase = 'allowed'
    log('Desktop shutdown: disposal settled')
    // Outside this dispatch: a re-entrant quit() from here would never reach will-quit.
    schedule(() => {
      options.quit()
      // A quit that stays in the run loop — a listener that prevented it again, or a sequence
      // that already unwound — must not leave the app running with no window.
      fallback = delay(() => {
        fallback = undefined
        log('Desktop shutdown: forcing exit')
        options.exit(0)
      }, forceExitAfterMs)
    })
  }

  const decide = () => {
    let answer: Promise<boolean>
    try {
      answer = options.beforeQuit()
    } catch {
      phase = 'idle'
      return
    }
    void answer
      .then((allow) => {
        if (allow) end()
        else phase = 'idle'
      })
      .catch(() => {
        // A failed decision cancels the quit instead of ending the app without its cleanup.
        phase = 'idle'
      })
  }

  return {
    get phase() {
      return phase
    },
    handleBeforeQuit(event) {
      if (phase === 'allowed') {
        // The approved quit coming back round: let it through without a second handshake.
        log('Desktop shutdown: quit allowed')
        return
      }
      log('Desktop shutdown: before-quit')
      event.preventDefault()
      if (phase === 'pending') {
        log('Desktop shutdown: quit already pending')
        return
      }
      phase = 'pending'
      decide()
    },
    handleWillQuit() {
      if (fallback === undefined) return
      cancelDelay(fallback)
      fallback = undefined
    },
  }
}
