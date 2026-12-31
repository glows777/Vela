/**
 * Pure leaf types for Herdr Sidechain Subagent JSONL drill-down and Active
 * Background Subagent/Teammate `Working` keep-alive.
 */

import type { Message, MessageToolCall } from './bridge-messages.ts'
import type { CanonicalTurn } from './herdr-canonical.ts'
import type { OutputImage } from './images.ts'
import type { InferModelMap } from './protocol/contract.ts'
import type { HERDR_SUBAGENT_MODELS } from './protocol/herdr-subagent-schemas.ts'

type M = InferModelMap<typeof HERDR_SUBAGENT_MODELS>

export type HerdrActiveSubagentKind = M['HerdrActiveSubagentKind']
export type HerdrActiveSubagentEntry = M['HerdrActiveSubagentEntry']
export type HerdrActiveSubagentsState = M['HerdrActiveSubagentsState']
export type HerdrSubagentItem = M['HerdrSubagentItem']
export type HerdrSubagentTranscriptInput = M['HerdrSubagentTranscriptInput']

export type HerdrSubagentTranscriptResult<TMessage = Message> = Omit<
  M['HerdrSubagentTranscriptResult'],
  'messages' | 'canonicalTurns'
> & {
  messages: TMessage[]
  canonicalTurns?: CanonicalTurn<TMessage, MessageToolCall, OutputImage>[]
}
