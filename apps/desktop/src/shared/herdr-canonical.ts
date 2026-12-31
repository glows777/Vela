/**
 * Canonical host-projected chat turn, sidebar tree, and launch-intent types shared across Electron processes.
 */

import type { Message, MessageToolCall } from './bridge-messages.ts'
import type { OutputImage } from './images.ts'
import type { CANONICAL_PROTOCOL_MODELS } from './protocol/canonical-models.ts'
import type { InferModelMap } from './protocol/contract.ts'
import type { HERDR_CORE_MODELS } from './protocol/herdr-core-contract.ts'
import type { HERDR_TRANSCRIPT_MODELS } from './protocol/herdr-transcript-contract.ts'

type CanonM = InferModelMap<typeof CANONICAL_PROTOCOL_MODELS>
type CoreM = InferModelMap<typeof HERDR_CORE_MODELS>
type TranscriptM = InferModelMap<typeof HERDR_TRANSCRIPT_MODELS>
type SidebarTreeWire = NonNullable<CoreM['HerdrSnapshot']['sidebarTree']>
type SidebarItemWire = SidebarTreeWire['other'][number]
type SidebarSpaceWire = SidebarTreeWire['machines'][number]['spaces'][number]
type SidebarMachineWire = SidebarTreeWire['machines'][number]

export type CanonicalAskCard = CanonM['CanonicalAskCard']
export type CanonicalTurnDiffLine = CanonM['CanonicalTurnDiffLine']
export type CanonicalTurnChangesSummary = CanonM['CanonicalTurnChangesSummary']
export type CanonicalSystemNotice = CanonM['CanonicalSystemNotice']

export type CanonicalStepItem<TTool = MessageToolCall> =
  | Exclude<CanonM['CanonicalStepItem'], { kind: 'tool' }>
  | { kind: 'tool'; id: string; tool: TTool }

export type CanonicalTurnStepGroup<TTool = MessageToolCall> = Omit<
  CanonM['CanonicalTurnStepGroup'],
  'items'
> & {
  items: CanonicalStepItem<TTool>[]
}

export type CanonicalTurnSegment<
  TTool = MessageToolCall,
  TImage = OutputImage,
> =
  | Extract<CanonM['CanonicalTurnSegment'], { kind: 'markdown' }>
  | { kind: 'steps'; id: string; group: CanonicalTurnStepGroup<TTool> }
  | { kind: 'image'; id: string; image: TImage }

export type CanonicalTurn<
  TMessage = Message,
  TTool = MessageToolCall,
  TImage = OutputImage,
> = Omit<CanonM['CanonicalTurn'], 'message' | 'segments'> & {
  message: TMessage
  segments: CanonicalTurnSegment<TTool, TImage>[]
}

export type CanonicalLiveTurn = NonNullable<
  TranscriptM['HerdrTranscriptState']['liveTurn']
>

export type HerdrSidebarTerminalKind = SidebarItemWire['kind']
export type HerdrSidebarAgentTone = SidebarItemWire['tone']
export type HerdrSidebarStatusMarkKind = NonNullable<
  SidebarItemWire['statusMark']
>
export type HerdrSidebarTabPane =
  SidebarTreeWire['tabPanesByAddress'][string][number]

export type HerdrSidebarTreeItem<TTerminal = unknown> = Omit<
  SidebarItemWire,
  'terminal'
> & {
  terminal: TTerminal
}

export type HerdrSidebarTreeSpace<TTerminal = unknown> = Omit<
  SidebarSpaceWire,
  'items' | 'terminals'
> & {
  items: HerdrSidebarTreeItem<TTerminal>[]
  terminals: HerdrSidebarTreeItem<TTerminal>[]
}

export type HerdrSidebarTreeMachineGroup<TTerminal = unknown> = Omit<
  SidebarMachineWire,
  'spaces'
> & {
  spaces: HerdrSidebarTreeSpace<TTerminal>[]
}

export type HerdrSidebarTree<TTerminal = unknown> = Omit<
  SidebarTreeWire,
  'machines' | 'other'
> & {
  machines: HerdrSidebarTreeMachineGroup<TTerminal>[]
  other: HerdrSidebarTreeItem<TTerminal>[]
}

export type HerdrLaunchAgentIntent = CoreM['HerdrLaunchAgentIntent']
