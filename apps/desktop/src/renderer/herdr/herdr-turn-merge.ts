import type { Message } from '../../shared/bridge.ts'
import { mergeCanonicalDisplayMessages } from '../../shared/herdr-projectors/turn-merge.ts'
import { reconcileMessagesById } from '../../shared/message-equal.ts'
import type { DisplayMessage } from '../session/native-replies.ts'

/**
 * Merge consecutive assistant steps in a Herdr transcript into a single display turn
 * so multi-step tool runs show one speaker header and fold cleanly into a flat step block.
 * When `previous` is passed, unchanged historical turns reuse their exact prior object
 * references (structural sharing) so `MessageView` `memo()` stays intact across updates.
 */
export function mergeHerdrAssistantTurns(
  messages: readonly Message[],
  previous?: readonly DisplayMessage[],
): DisplayMessage[] {
  const result = mergeCanonicalDisplayMessages(messages)
  return previous && previous.length > 0
    ? reconcileMessagesById(previous, result)
    : result
}
