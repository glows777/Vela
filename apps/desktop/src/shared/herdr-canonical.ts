/**
 * Canonical host-projected chat turn, sidebar tree, and launch-intent types shared across Electron processes.
 */

import type { Message, MessageToolCall } from './bridge-messages.ts'
import type { CanonicalDisplaySegment } from './display-projection/types.ts'
import type { HerdrLocalizedSummary } from './herdr-step-summary.ts'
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
  segmentKey?: string
  localizedSummary?: HerdrLocalizedSummary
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
  displayText?: string
  displaySegments?: CanonicalDisplaySegment[]
  plainPreview?: string
}

export type CanonicalLiveTurn = {
  turn: number
  phase: 'streaming' | 'settling'
  text?: string | null
  thinking?: string | null
  showHeader: boolean
  displaySegments?: CanonicalDisplaySegment[]
  plainPreview?: string
}

export type HerdrSidebarTerminalKind = 'agent' | 'process' | 'shell'

export type HerdrSidebarAgentTone = 'waiting' | 'working' | 'unread' | 'idle'

export type HerdrSidebarStatusMarkKind =
  | 'thinking'
  | 'working'
  | 'blocked'
  | 'done'

export type HerdrSidebarTreeItem<TTerminal = unknown> = {
  terminal: TTerminal
  kind: HerdrSidebarTerminalKind
  title: string
  engineTag: string
  tone: HerdrSidebarAgentTone
  statusMark: HerdrSidebarStatusMarkKind | null
  pinned: boolean
  depth: number
  tabKey?: string
  paneDepth: number
  activityMs: number
  attentionRank: number
}

export type HerdrSidebarTreeSpace<TTerminal = unknown> = {
  key: string
  spaceId: string
  realSpaceId: string | null
  name: string
  folder: string | null
  machine: string | null
  inHerdrDoc: boolean
  items: HerdrSidebarTreeItem<TTerminal>[]
  terminals: HerdrSidebarTreeItem<TTerminal>[]
}

export type HerdrSidebarTreeMachineGroup<TTerminal = unknown> = {
  machine: string | null
  isLocal: boolean
  state: string
  host?: string | null
  spaces: HerdrSidebarTreeSpace<TTerminal>[]
}

export type HerdrSidebarTabPane = {
  address: string
  index: number
  title: string
  kind: HerdrSidebarTerminalKind
}

export type HerdrSidebarTree<TTerminal = unknown> = {
  machines: HerdrSidebarTreeMachineGroup<TTerminal>[]
  other: HerdrSidebarTreeItem<TTerminal>[]
  totalLive: number
  attentionAddresses: string[]
  tabPanesByAddress: Record<string, HerdrSidebarTabPane[]>
}

export type HerdrLaunchAgentIntent = {
  agent: string
  machine?: string | null
  folder?: string
  name?: string
  firstMessage?: string
  spaceId?: string
  bypassPermissions?: boolean
  injectHostContext?: boolean
  worktree?: boolean
  worktreeBaseRef?: string
}
