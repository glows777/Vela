/**
 * Canonical host-projected chat turn and sidebar tree types shared across Electron processes.
 */

import type { Message, MessageToolCall } from './bridge-messages.ts'
import type { OutputImage } from './images.ts'

export type CanonicalStepItem<TTool = MessageToolCall> =
  | { kind: 'thought'; id: string; text: string }
  | { kind: 'commentary'; id: string; text: string }
  | { kind: 'tool'; id: string; tool: TTool }

export type CanonicalTurnStepGroup<TTool = MessageToolCall> = {
  id: string
  items: CanonicalStepItem<TTool>[]
  thoughtCount: number
  commandCount: number
  runningCount: number
  errorCount: number
  summaryLabel: string
}

export type CanonicalTurnSegment<
  TTool = MessageToolCall,
  TImage = OutputImage,
> =
  | { kind: 'steps'; id: string; group: CanonicalTurnStepGroup<TTool> }
  | { kind: 'markdown'; id: string; text: string }
  | { kind: 'image'; id: string; image: TImage }

export type CanonicalTurn<
  TMessage = Message,
  TTool = MessageToolCall,
  TImage = OutputImage,
> = {
  id: string
  message: TMessage
  mergedMessageIds: string[]
  segments: CanonicalTurnSegment<TTool, TImage>[]
}

export type CanonicalLiveTurn = {
  turn: number
  phase: 'streaming' | 'settling'
  text?: string | null
  thinking?: string | null
  showHeader: boolean
}
