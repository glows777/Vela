import type { Session } from '../../shared/bridge.ts'
import {
  createTranslator,
  DEFAULT_LOCALE,
  type SupportedLocale,
} from '../../shared/i18n/index.ts'

/** The last stage a run reported, as the Local channel publishes it. */
export interface SessionProgress {
  stage: 'tool' | 'retry' | 'compaction'
  tool?: string
  state?: 'started' | 'finished' | 'failed'
}

/**
 * What a running session is doing right now, or `undefined` once that stage ended. A stage is a moment, not a
 * fact: the Local channel publishes its end (`state`), so a finished tool's name and a retry that already
 * resumed must not stay on screen next to the state word (#571).
 */
export function currentStage(
  progress: SessionProgress | undefined,
  locale: SupportedLocale = DEFAULT_LOCALE,
): string | undefined {
  if (!progress) return undefined
  if (progress.state === 'finished' || progress.state === 'failed')
    return undefined
  if (progress.stage === 'tool') return progress.tool
  if (progress.stage === 'retry')
    return createTranslator(locale)('common.status.retrying')
  return undefined
}

/** Hides the completed-work "Done" chip when an unused Main session shows its empty ready card (#702). */
export function shouldShowSessionStatusChip(input: {
  state: 'running' | 'queued' | 'waiting' | 'done' | 'stopped'
  hasActivity?: boolean
  hasMessages: boolean
  hasActiveFailure: boolean
  hasStream: boolean
  hasAfterMessages: boolean
  hasEmptyState: boolean
}): boolean {
  if (
    !input.hasMessages &&
    !input.hasActiveFailure &&
    !input.hasStream &&
    !input.hasAfterMessages &&
    input.hasEmptyState &&
    input.state === 'done' &&
    !input.hasActivity
  ) {
    return false
  }
  return true
}

/** Derives non-duplicated waiting status text and pending approval state for `SessionView`. */
export function deriveSessionWaitingState(
  session: Session,
  messages: readonly { role: string; text: string }[],
  running: boolean,
) {
  const waitingReason =
    session.state === 'waiting' &&
    !session.pendingApproval &&
    session.waitingReason &&
    !messages.some(
      (m) =>
        m.role === 'assistant' &&
        m.text.trim() === session.waitingReason?.trim(),
    )
      ? session.waitingReason
      : undefined
  const activeApproval =
    session.state === 'waiting' && !running
      ? session.pendingApproval
      : undefined
  const approvalPrompt = (
    activeApproval?.question ||
    activeApproval?.summary ||
    ''
  ).trim()
  const duplicatePromptInMessages = Boolean(
    activeApproval?.kind === 'question' &&
      approvalPrompt &&
      messages.some(
        (m) => m.role === 'assistant' && m.text.trim() === approvalPrompt,
      ),
  )
  return { waitingReason, activeApproval, duplicatePromptInMessages }
}
