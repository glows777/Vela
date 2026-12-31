/** Dedicated transcript display-projection helper for Herdr transcript exit boundaries. */

import type { Message } from '../../shared/bridge.ts'
import type { HerdrTerminal, HerdrTranscriptState } from '../../shared/herdr.ts'
import { withCanonicalTurns } from '../../shared/herdr-projectors/turn-merge.ts'

export function projectTranscriptStateForTerminal(
  state: HerdrTranscriptState<Message>,
  terminal?: Pick<HerdrTerminal, 'cwd'>,
): HerdrTranscriptState<Message> {
  const workspaceCwd = terminal?.cwd?.trim() || undefined
  return withCanonicalTurns(state, workspaceCwd ? { workspaceCwd } : undefined)
}
