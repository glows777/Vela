/**
 * What happens between asking to quit and being allowed to (#651).
 *
 * The decisions live here, away from Electron, so the branches a window cannot reach — the
 * three-button confirmation, a daemon that fails to stop, a status that cannot be read — are
 * driven by tests instead of only by hand.
 */

/** One confirmation, described the way both the dialog and a test need it. */
export interface QuitConfirmation {
  type: 'question' | 'warning'
  /** The reader's choices, in order; the index of the answer is what comes back. */
  buttons: string[]
  /** The button that means "cancel", so a reordered dialog still cancels. */
  cancelId: number
  message: string
  detail: string
}

/** What the daemon says about work it is still running. */
export type DaemonWorkState = 'active-work' | 'idle' | 'unknown'

export interface QuitDecisionDeps {
  /** Whether the reader asked to stop the daemon with the app. */
  stopDaemonOnQuit: boolean
  /** Reads the daemon's own status; a throw means the state is unknown. */
  inspectWork: () => Promise<DaemonWorkState>
  /** Whether a daemon is resident; asked only when `inspectWork` was unknown. */
  daemonRunning: () => Promise<boolean>
  ask: (confirmation: QuitConfirmation) => Promise<{ response: number }>
  /** Stops the daemon; throws when it could not be stopped. */
  stopDaemon: () => Promise<void>
  /** Releases this client without stopping the daemon. */
  dispose: () => Promise<void>
  /** Reconnects after a failed stop, when the client had already lost its daemon. */
  reconnectAfterFailedStop: () => void
  /** Shows why the daemon could not be stopped. */
  reportStopFailure: (error: unknown) => Promise<void>
}

/** The two-button confirmation for work that is still running. */
export const ACTIVE_WORK_CONFIRMATION: QuitConfirmation = {
  type: 'question',
  buttons: ['Stop and quit', 'Cancel'],
  cancelId: 1,
  message: 'A session or routine is still running.',
  detail: 'Stopping the background service will interrupt active work.',
}

/** The three-button confirmation for a daemon whose state could not be read. */
export const UNKNOWN_STATE_CONFIRMATION: QuitConfirmation = {
  type: 'warning',
  buttons: ['Stop and quit', 'Leave running and quit', 'Cancel'],
  cancelId: 2,
  message: 'Could not check whether background work is running.',
  detail:
    'Stopping the background service could interrupt active sessions or routines.',
}

/**
 * Whether this quit may go ahead. `true` means the caller may end the app; `false` means the
 * reader cancelled or the daemon could not be stopped, and the app stays open.
 */
export async function confirmAndStopBeforeQuit(
  deps: QuitDecisionDeps,
): Promise<boolean> {
  if (!deps.stopDaemonOnQuit) {
    await deps.dispose()
    return true
  }

  const state = await deps.inspectWork().catch((): DaemonWorkState => 'unknown')
  if (state === 'unknown') {
    // Nothing to stop: the daemon is already gone, so this quit loses nothing.
    const running = await deps.daemonRunning().catch(() => true)
    if (!running) {
      await deps.dispose()
      return true
    }
    const choice = await deps.ask(UNKNOWN_STATE_CONFIRMATION)
    if (choice.response === UNKNOWN_STATE_CONFIRMATION.cancelId) return false
    if (choice.response === 1) {
      // Leave running and quit: the daemon stays, the app goes.
      await deps.dispose()
      return true
    }
  } else if (state === 'active-work') {
    const choice = await deps.ask(ACTIVE_WORK_CONFIRMATION)
    if (choice.response !== 0) return false
  }

  try {
    await deps.stopDaemon()
  } catch (error) {
    await deps.reportStopFailure(error)
    deps.reconnectAfterFailedStop()
    return false
  }
  await deps.dispose()
  return true
}
