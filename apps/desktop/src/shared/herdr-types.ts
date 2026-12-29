/**
 * Pure Herdr leaf wire, terminal, attach, execution, and transcript DTO types
 * shared across Electron main, preload, renderer, and headless bridge processes.
 */

import type { z } from 'zod'
import type { Message, MessageToolCall } from './bridge-messages.ts'
import type {
  CanonicalLiveTurn,
  CanonicalTurn,
  HerdrSidebarTree,
} from './herdr-canonical.ts'
import type { HerdrDisconnectedInfo } from './herdr-disconnected.ts'
import type { HerdrArchivedChat, HerdrScheduledSend } from './herdr-extras.ts'
import type {
  HerdrPtyHeadroom,
  HerdrSleepState,
  HerdrTransportRetryState,
} from './herdr-ops-types.ts'
import type { HerdrTerminalQueueState } from './herdr-queue.ts'
import type {
  HerdrOngoingState,
  HerdrSnoozeState,
} from './herdr-snooze-ongoing.ts'
import type { HerdrActiveSubagentsState } from './herdr-subagent.ts'
import type { OutputImage } from './images.ts'
import type {
  HerdrAttachOptionsSchema,
  HerdrRunInputSchema,
  HerdrSendOptionsSchema,
} from './protocol/herdr-input-schemas.ts'
import type {
  HerdrAttachInfoSchema,
  HerdrInterruptResultSchema,
  HerdrKeysResultSchema,
  HerdrLivePreviewSchema,
  HerdrMachineSchema,
  HerdrPutResultSchema,
  HerdrReadResultSchema,
  HerdrReconnectDisconnectedResultSchema,
  HerdrResumeTerminalResultSchema,
  HerdrSendResultSchema,
  HerdrSlashCommandSchema,
  HerdrTerminalSchema,
  HerdrTranscriptCandidateSchema,
} from './protocol/herdr-wire-schemas.ts'

export type HerdrConnectionState =
  | 'connected'
  | 'disconnected'
  | 'unavailable'
  | 'disabled'

export type HerdrStatus = {
  state: string
  app?: string
  title?: string
  msg?: string
  kind?: string | null
  progress?: number | null
}

export type HerdrForeground = {
  pid: number
  name: string
  argv: string[]
  cwd: string
}

export type HerdrFirstMessage = {
  sent: boolean
  reason?: string | null
  started?: boolean | null
  turn?: number | null
}

export type HerdrTerminal = z.infer<typeof HerdrTerminalSchema>

export type HerdrMachine = z.infer<typeof HerdrMachineSchema>

export type HerdrTabPane = {
  paneId: string
  title?: string
}

export type HerdrTab = {
  id: string
  name: string
  /** Terminal addresses, prefixed with `<machine>/` for remote docs. */
  terminals: string[]
  /** Pane metadata keyed by qualified terminal address (when parsed from `herdr-app` doc). */
  panes?: Record<string, HerdrTabPane>
}

export type HerdrSpace = {
  id: string
  name: string
  folder: string | null
  tabs: HerdrTab[]
}

export type HerdrAppDoc = {
  machine: string | null
  version: number
  spaces: HerdrSpace[]
}

export type HerdrTemplate = {
  name: string
  description: string
  command: string
  error: string | null
}

export type HerdrSnapshot = {
  connection: HerdrConnectionState
  socketPath: string | null
  version: string | null
  coreName: string | null
  features: string[]
  terminals: HerdrTerminal[]
  machines: HerdrMachine[]
  /** Keyed by `machine ?? ''` so the empty string cannot collide with a machine name. */
  docs: Record<string, HerdrAppDoc>
  templates: HerdrTemplate[]
  herdrAppAvailable: boolean
  /** Auto-resolved session titles keyed by qualified terminal address. */
  sessionTitles: Record<string, string>
  /** Host-canonical sidebar projection (machine -> space -> agent/process/shell + attention + panes). */
  sidebarTree?: HerdrSidebarTree<HerdrTerminal>
  /** Desktop-managed per-terminal follow-up message queues keyed by qualified terminal address. */
  queues?: Record<string, HerdrTerminalQueueState>
  sleeping?: Record<string, HerdrSleepState>
  transportRetries?: Record<string, HerdrTransportRetryState>
  ptyHeadroom?: HerdrPtyHeadroom
  scheduledSends?: Record<string, HerdrScheduledSend>
  snoozed?: Record<string, HerdrSnoozeState>
  ongoing?: Record<string, HerdrOngoingState>
  activeSubagents?: Record<string, HerdrActiveSubagentsState>
  disconnected?: Record<string, HerdrDisconnectedInfo>
  archivedChats?: HerdrArchivedChat[]
  pastChatsCount?: number
  error?: string
}

export type HerdrAttachMode = 'observe' | 'interactive'

export type HerdrAttachOptions = z.infer<typeof HerdrAttachOptionsSchema>

export type HerdrAttachInfo = z.infer<typeof HerdrAttachInfoSchema>

export type HerdrAttachEvent =
  | { type: 'data'; data: Uint8Array }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'closed'; reason: Record<string, unknown> | null }
  | { type: 'mode'; mode: HerdrAttachMode; cols?: number; rows?: number }

export type HerdrAttachControl =
  | {
      type: 'write'
      streamId: string
      data: string | Uint8Array
      automatic?: boolean
    }
  | { type: 'resize'; streamId: string; cols: number; rows: number }
  | { type: 'focus'; streamId: string; focused: boolean }
  | { type: 'ack'; streamId: string; bytes: number }

export type HerdrRunInput = z.infer<typeof HerdrRunInputSchema>

export type HerdrSendOptions = z.infer<typeof HerdrSendOptionsSchema>

export type HerdrSendResult = z.infer<typeof HerdrSendResultSchema>

export type HerdrKeysResult = z.infer<typeof HerdrKeysResultSchema>

export type HerdrInterruptResult = z.infer<typeof HerdrInterruptResultSchema>

export type HerdrPutResult = z.infer<typeof HerdrPutResultSchema>

export type HerdrReadResult = z.infer<typeof HerdrReadResultSchema>

/** Main-process-only `file.read` input; never exposed directly on `HerdrBridge`. */
export type HerdrFileReadOptions = {
  path: string
  on?: string
  cwd?: string
  offset?: number
  limit?: number
}

/** Main-process-only `file.read` result; never exposed directly on `HerdrBridge`. */
export type HerdrFileReadResult = {
  text: string
  first: number
  last: number
  lines: number
}

/** Main-process-only `machine.exec` input; never exposed directly on `HerdrBridge`. */
export type HerdrExecOptions = {
  argv?: string[]
  line?: string
  on?: string
  cwd?: string
  env?: Record<string, string>
  /** Raw stdin bytes (UTF-8 if string), encoded as base64 on the wire; max 8 MiB. */
  input?: Uint8Array | string
  timeout?: number
}

/** Main-process-only `machine.exec` result; never exposed directly on `HerdrBridge`. */
export type HerdrExecResult = {
  /** UTF-8 decoded stdout (preserves NUL bytes; use `stdoutBytes` for non-UTF-8 binary). */
  stdout: string
  /** UTF-8 decoded stderr. */
  stderr: string
  /** Exact raw stdout bytes decoded from wire base64 (Node `Buffer` in main). */
  stdoutBytes: Uint8Array
  /** Exact raw stderr bytes decoded from wire base64 (Node `Buffer` in main). */
  stderrBytes: Uint8Array
  /** Original wire base64 stdout (up to 8 MiB raw). */
  stdoutBase64: string
  /** Original wire base64 stderr (up to 1 MiB raw). */
  stderrBase64: string
  code: number | null
  signal: number | null
  truncated: boolean
  timed_out: boolean
  ms: number
}

export interface HerdrAttachHandle {
  readonly terminal: HerdrTerminal
  readonly automaticInput: boolean
  readonly resizeNotifications: boolean
  write(data: string | Uint8Array, automatic?: boolean): void
  resize(cols: number, rows: number): void
  focus(focused: boolean): void
  ack(bytes: number): void
  /** Synchronously drains any output buffered in the local coalescer before closing. */
  flush?(): void
  close(): Promise<void>
}

type HerdrTranscriptEngine = 'claude' | 'agy' | 'pi' | 'codex'

export type HerdrTranscriptBinding =
  | {
      kind: 'file'
      engine: HerdrTranscriptEngine
      sessionId: string
      source: 'manual' | 'label' | 'pid' | 'lock' | 'argv'
    }
  | {
      kind: 'vela-rpc'
      engine: 'vela'
      sessionId: string
      source: 'manual' | 'label' | 'argv'
    }
  | {
      kind: 'pending'
      engine: string
      sessionId?: string
      reason: 'awaiting_transcript'
    }
  | {
      kind: 'unbound'
      engine: string
      reason: string
    }

export type HerdrTranscriptCandidate = Omit<
  z.infer<typeof HerdrTranscriptCandidateSchema>,
  'engine'
> & {
  engine: HerdrTranscriptEngine | 'vela'
}

export type HerdrResumeTerminalResult = z.infer<
  typeof HerdrResumeTerminalResultSchema
>

export type HerdrReconnectDisconnectedResult = z.infer<
  typeof HerdrReconnectDisconnectedResultSchema
>

export type HerdrContextUsage = {
  usedTokens: number
  maxTokens: number | null
  percent: number | null
}

export type HerdrSlashCommand = z.infer<typeof HerdrSlashCommandSchema>

export type HerdrLivePreviewPhase = 'streaming' | 'settling'

export type HerdrLivePreviewSource = 'structured' | 'pty'

export type HerdrLivePreview = z.infer<typeof HerdrLivePreviewSchema>

export type HerdrTranscriptState<TMessage = Message> = {
  terminal: string
  binding: HerdrTranscriptBinding
  messages: TMessage[]
  canonicalTurns?: CanonicalTurn<TMessage, MessageToolCall, OutputImage>[]
  liveTurn?: CanonicalLiveTurn | null
  model?: string
  sessionTitle?: string
  effort?: string
  permissionMode?: string
  contextUsage?: HerdrContextUsage
  hasEarlier: boolean
  totalLines: number
  /** Set when pushed from a cached-session background refresh so UI does not replay history. */
  backgroundRefresh?: boolean
  error?: string
}
