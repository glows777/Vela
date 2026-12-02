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
 *
 * Nothing here ends the process another way: a quit Electron itself does not finish stays a
 * quit the reader can ask for again.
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
  /** Carries `quit()` past the dispatch that was prevented. Defaults to the next macrotask. */
  schedule?: (task: () => void) => unknown
  log?: (message: string) => void
}

export interface ShutdownController {
  /** Test seam: the phase the controller is in right now. */
  readonly phase: ShutdownPhase
  handleBeforeQuit(event: PreventableEvent): void
}

export function createShutdownController(
  options: ShutdownControllerOptions,
): ShutdownController {
  const schedule =
    options.schedule ?? ((task) => setTimeout(task, 0) as unknown)
  const log = options.log ?? (() => {})
  let phase: ShutdownPhase = 'idle'

  const end = () => {
    phase = 'allowed'
    log('Desktop shutdown: disposal settled')
    // Outside this dispatch: a re-entrant quit() from here would never reach will-quit.
    schedule(() => options.quit())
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
        // The approved quit coming back round: let it through without a second decision.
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
  }
}
