/**
 * Pure Herdr leaf wire, terminal, attach, execution, and transcript DTO types
 * shared across Electron main, preload, renderer, and headless bridge processes.
 */

import type { Message, MessageToolCall } from './bridge-messages.ts'
import type { CanonicalLiveTurn, CanonicalTurn } from './herdr-canonical.ts'
import type { OutputImage } from './images.ts'
import type { InferModelMap } from './protocol/contract.ts'
import type { HERDR_CORE_MODELS } from './protocol/herdr-core-contract.ts'
import type { HERDR_OPS_REWIND_MODELS } from './protocol/herdr-ops-rewind-contract.ts'
import type { HERDR_TRANSCRIPT_MODELS } from './protocol/herdr-transcript-contract.ts'

type CoreM = InferModelMap<typeof HERDR_CORE_MODELS>
type OpsM = InferModelMap<typeof HERDR_OPS_REWIND_MODELS>
type TranscriptM = InferModelMap<typeof HERDR_TRANSCRIPT_MODELS>

export type HerdrSnapshot = CoreM['HerdrSnapshot']
export type HerdrConnectionState = HerdrSnapshot['connection']
export type HerdrTerminal = HerdrSnapshot['terminals'][number]
export type HerdrMachine = HerdrSnapshot['machines'][number]
export type HerdrStatus = NonNullable<HerdrTerminal['status']>
export type HerdrForeground = NonNullable<HerdrTerminal['foreground']>
export type HerdrFirstMessage = NonNullable<HerdrTerminal['first_message']>
export type HerdrAppDoc = HerdrSnapshot['docs'][string]
export type HerdrSpace = HerdrAppDoc['spaces'][number]
export type HerdrTab = HerdrSpace['tabs'][number]
export type HerdrTabPane = NonNullable<HerdrTab['panes']>[string]
export type HerdrTemplate = HerdrSnapshot['templates'][number]

export type HerdrAttachOptions = CoreM['HerdrAttachOptions']
export type HerdrAttachInfo = CoreM['HerdrAttachInfo']
export type HerdrAttachMode = HerdrAttachInfo['mode']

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

export type HerdrRunInput = CoreM['HerdrRunInput']
export type HerdrSendOptions = CoreM['HerdrSendOptions']
export type HerdrSendResult = CoreM['HerdrSendResult']
export type HerdrKeysResult = CoreM['HerdrKeysResult']
export type HerdrInterruptResult = CoreM['HerdrInterruptResult']
export type HerdrPutResult = CoreM['HerdrPutResult']
export type HerdrReadResult = CoreM['HerdrReadResult']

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
  TranscriptM['HerdrTranscriptCandidate'],
  'engine'
> & {
  engine: HerdrTranscriptEngine | 'vela'
}

export type HerdrResumeTerminalResult = OpsM['HerdrResumeTerminalResult']
export type HerdrReconnectDisconnectedResult =
  OpsM['HerdrReconnectDisconnectedResult']
export type HerdrContextUsage = NonNullable<
  TranscriptM['HerdrTranscriptState']['contextUsage']
>
export type HerdrSlashCommand = TranscriptM['HerdrSlashCommand']
export type HerdrLivePreview = TranscriptM['HerdrLivePreview']
export type HerdrLivePreviewPhase = HerdrLivePreview['phase']
export type HerdrLivePreviewSource = NonNullable<HerdrLivePreview['source']>

export type HerdrTranscriptState<TMessage = Message> = Omit<
  TranscriptM['HerdrTranscriptState'],
  'binding' | 'messages' | 'canonicalTurns' | 'liveTurn'
> & {
  binding: HerdrTranscriptBinding
  messages: TMessage[]
  canonicalTurns?: CanonicalTurn<TMessage, MessageToolCall, OutputImage>[]
  liveTurn?: CanonicalLiveTurn | null
}
