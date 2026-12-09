import type { Session } from '../../shared/bridge.ts'
import type { CheckoutPreview } from '../../shared/worktree.ts'

export type CheckoutQuestion = {
  session: Session
  action: 'Delete' | 'Resolve'
  finish: (preview?: CheckoutPreview) => void
}

let show: ((question: CheckoutQuestion) => void) | undefined
export function listenForCheckoutConfirmation(listener: typeof show) {
  show = listener
  return () => {
    if (show === listener) show = undefined
  }
}

export function confirmCheckout(
  session: Session,
  action: CheckoutQuestion['action'],
) {
  return new Promise<CheckoutPreview | undefined>((resolve, reject) => {
    if (show) show({ session, action, finish: resolve })
    else reject(Error('Worktree confirmation is unavailable.'))
  })
}
