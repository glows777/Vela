import type { RuntimeEvent } from '@glows777/vela'
import type { Session } from '../shared/bridge.ts'

export type DesktopNotificationPayload = {
  title: string
  body: string
  sessionId: string
  channel: string
}

export function shouldSuppressNotifications(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.VELA_DESKTOP_DISABLE_NOTIFICATIONS === '1'
}

export function buildNotificationOptions(
  payload: DesktopNotificationPayload,
  muted = false,
): { title: string; body: string; silent: boolean } {
  return {
    title: payload.title,
    body: payload.body,
    silent: muted === true,
  }
}

/** Pure resolver deciding whether an incoming runtime event merits a background notification. */
export function resolveNotificationPayload(input: {
  event: RuntimeEvent
  session: Session
  windowFocused: boolean
  suppressed?: boolean
}): DesktopNotificationPayload | undefined {
  if (input.suppressed || input.windowFocused) return undefined
  const titleBase =
    input.session.task.trim() ||
    (input.session.channel === 'lark' ? 'Lark session' : 'Vela')

  if (input.event.type === 'approval_requested') {
    const body =
      input.session.pendingApproval?.question ||
      input.event.summary.trim() ||
      'Needs your confirmation to continue'
    return {
      title: `Waiting on you · ${titleBase}`,
      body,
      sessionId: input.session.sessionId,
      channel: input.session.channel,
    }
  }

  if (input.event.type === 'run_finished') {
    if (input.event.silent) return undefined
    if (input.event.status === 'completed') {
      return {
        title: titleBase,
        body: 'Finished and ready to review.',
        sessionId: input.session.sessionId,
        channel: input.session.channel,
      }
    }
    if (input.event.status === 'failed') {
      return {
        title: `Stopped with error · ${titleBase}`,
        body:
          input.event.error?.trim() ||
          input.session.lastFailure?.message.trim() ||
          'A run stopped and needs attention.',
        sessionId: input.session.sessionId,
        channel: input.session.channel,
      }
    }
  }

  return undefined
}
