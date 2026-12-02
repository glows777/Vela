/**
 * The quit confirmation a native macOS message box shows, and the harness override that answers
 * it (#651).
 *
 * A native `dialog.showMessageBox` cannot be clicked from Playwright, so a scripted answer picks
 * the button by its label. Only the answer is scripted: the real confirmation, the daemon stop,
 * the cleanup and the exit all still run, so a journey drives the same code path a reader takes.
 * Several answers are queued in one run so a journey can cancel one quit and confirm the next.
 *
 * This file imports nothing from Electron so `apps/desktop/test/` can drive it.
 */

/** Set by the verification scripts to answer quit confirmations, e.g. `cancel,stop`. */
export const QUIT_ANSWER_ENV = 'VELA_DESKTOP_VERIFY_QUIT_ANSWER'

/** `stop` = Stop and quit, `leave` = Leave running and quit, `cancel` = Cancel. */
export type ScriptedQuitAnswer = 'stop' | 'leave' | 'cancel'

/** The part of `Electron.MessageBoxOptions` an answer needs; `buttons` is optional there. */
export interface QuitBox {
  buttons?: string[] | undefined
  cancelId?: number | undefined
}

const STOP = 'stop and quit'
const LEAVE = 'leave running and quit'
const label = (button: string) => button.trim().toLowerCase()

/** Whether this dialog is the quit confirmation, rather than the "could not stop" error box. */
export function isQuitConfirmation(box: QuitBox): boolean {
  return buttonsOf(box).includes(STOP)
}

const buttonsOf = (box: QuitBox) => (box.buttons ?? []).map(label)

export function parseQuitAnswers(
  value: string | undefined,
): ScriptedQuitAnswer[] {
  if (!value) return []
  return value
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(
      (part): part is ScriptedQuitAnswer =>
        part === 'stop' || part === 'leave' || part === 'cancel',
    )
}

/** Reads the queued answers once; each dialog consumes the next one. */
export function createQuitAnswerQueue(
  env: Record<string, string | undefined> = process.env,
): () => ScriptedQuitAnswer | undefined {
  const answers = parseQuitAnswers(env[QUIT_ANSWER_ENV])
  return () => answers.shift()
}

/**
 * The scripted response for a quit confirmation, or `undefined` when the answer names a button
 * this box does not have, so the real dialog stays instead of guessing.
 */
export function scriptedQuitResponse(
  box: QuitBox,
  answer: ScriptedQuitAnswer | undefined,
): { response: number } | undefined {
  if (!answer || !isQuitConfirmation(box)) return undefined
  const buttons = buttonsOf(box)
  if (answer === 'stop') return { response: buttons.indexOf(STOP) }
  if (answer === 'cancel')
    return { response: box.cancelId ?? buttons.length - 1 }
  const leave = buttons.indexOf(LEAVE)
  return leave === -1 ? undefined : { response: leave }
}
