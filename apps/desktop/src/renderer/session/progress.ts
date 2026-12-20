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
): string | undefined {
  if (!progress) return undefined
  if (progress.state === 'finished' || progress.state === 'failed')
    return undefined
  if (progress.stage === 'tool') return progress.tool
  if (progress.stage === 'retry') return 'Retrying'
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

/** Maps each user/assistant message ID to its retryable user prompt in chronological order. */
export function buildRetryPromptMap(
  messages: readonly { id: string; role: string; text: string }[],
): Map<string, string> {
  const map = new Map<string, string>()
  let lastUserPrompt: string | undefined
  for (const message of messages) {
    if (message.role === 'user') {
      const trimmed = message.text.trim()
      if (trimmed) {
        lastUserPrompt = trimmed
        map.set(message.id, trimmed)
      }
    } else if (message.role === 'assistant' && lastUserPrompt) {
      map.set(message.id, lastUserPrompt)
    }
  }
  return map
}
