/**
 * Dedicated transcript display-projection helper for `HerdrTranscriptService`
 * and `transcript-load.ts` (keeps `transcript-service.ts` well within line limits).
 */

import type { Message } from '../../shared/bridge.ts'
import type { HerdrTerminal, HerdrTranscriptState } from '../../shared/herdr.ts'
import { withCanonicalTurns } from '../../shared/herdr-projectors/turn-merge.ts'

/**
 * Projects `canonicalTurns` (including host `displayText`, `displaySegments`,
 * and `plainPreview`) with terminal workspace context at the transcript exit boundary.
 */
export function projectTranscriptStateForTerminal(
  state: HerdrTranscriptState<Message>,
  terminal?: Pick<HerdrTerminal, 'cwd'>,
): HerdrTranscriptState<Message> {
  const workspaceCwd = terminal?.cwd?.trim() || undefined
  return withCanonicalTurns(state, workspaceCwd ? { workspaceCwd } : undefined)
}
