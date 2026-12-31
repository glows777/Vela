/**
 * Vertical engine adapter contract and capability flags for Herdr engines
 * (`claude`, `codex`, `agy`, `pi`, `vela`).
 */

import type {
  HerdrOngoingState,
  HerdrSideChatAskResult,
  HerdrSlashCommand,
  HerdrTerminal,
} from '../../../shared/herdr.ts'
import type {
  BindingTerminal,
  EngineParseResult,
  FileSessionBinding,
  IndexedLine,
  SessionBinding,
  SessionCandidate,
  TranscriptIO,
} from '../parsers/types.ts'
import type { RemoteMachineLook } from '../remote-look.ts'
import type { IdentityClaim } from '../session-identity.ts'
import type {
  AdapterSideChatFirstTurnContext,
  AdapterSideChatHost,
  AdapterSideChatThread,
  EngineSideChatCleanupDescriptor,
} from '../side-chat-io.ts'
import type {
  EngineCapabilityDriver,
  HerdrEngineId,
} from './engine-driver-types.ts'
import type {
  EngineModelDescriptor,
  EngineScreenDescriptor,
} from './fallback-screen-shared.ts'

export type { HerdrEngineId }

type HerdrAdapterCapabilities = {
  readonly liveStreamMode: 'osc-7599' | 'jsonl'
  readonly modelControlMode: 'slash' | 'tui-picker-fallback'
  readonly supportsSideChat: boolean
  readonly supportsBypassPermissions: boolean
  readonly bypassFlag?: string
  readonly closesMention: boolean
  readonly supportsModes: boolean
  readonly supportsModelSwitch: boolean
  readonly supportsEffortSwitch: boolean
  readonly unsupportedModelHint?: string
}

type AdapterCommandScanSpec = {
  readonly baseDir: string
  readonly segments: readonly string[]
  readonly kind: 'markdown' | 'skills'
}

export type LocalVelaCandidatesLister = (
  cwd: string,
  limit: number,
) => Promise<SessionCandidate[]>

type AdapterBindingContext = {
  readonly terminal: BindingTerminal
  readonly cwd: string
  readonly on: string | null
  readonly io: TranscriptIO
  readonly isLive: boolean
  readonly isGuiLaunch: boolean
  readonly argv: readonly string[]
  readonly probePid: number | null
  readonly remoteLook?: RemoteMachineLook
  /** Optional collection phase hint (`'live'` = P1/P2 telemetry & runtime proofs, `'fallback'` = P4 argv/exit banner, `'all'` = both). */
  readonly claimPhase?: 'live' | 'fallback' | 'all'
}

type AdapterCandidateContext = {
  readonly terminal: BindingTerminal
  readonly on: string | null
  readonly io: TranscriptIO
  readonly limit: number
  readonly listLocalVelaCandidates?: LocalVelaCandidatesLister
}

export type OngoingFileScanner<TState = unknown> = {
  createState(): TState
  shouldParseLine?(raw: string | Buffer, state: TState): boolean
  foldLine(state: TState, line: string, nowMs: number): void
}

type OngoingEvaluationHost = {
  readonly terminal: HerdrTerminal
  readonly binding: SessionBinding | null
  readonly nowMs: number
  readonly homeDir: string
  readonly env: Record<string, string | undefined>
  readonly velaAgentDir?: string
  scanFile<TState>(
    filePath: string,
    scanner: OngoingFileScanner<TState>,
  ): TState | null
  readScreenCached<TResult>(
    address: string,
    parse: (text: string) => TResult,
    fallback: TResult,
  ): Promise<TResult>
}

type EngineOngoingDriver = {
  evaluate(
    host: OngoingEvaluationHost,
  ): Promise<HerdrOngoingState | null> | HerdrOngoingState | null
}

export type HerdrEngineAdapter = EngineCapabilityDriver & {
  readonly capabilities: HerdrAdapterCapabilities
  readonly screen: EngineScreenDescriptor
  readonly model: EngineModelDescriptor
  readonly ongoing?: EngineOngoingDriver
  readonly builtinCommands: readonly HerdrSlashCommand[]
  readonly prefixDiscoveredSkills?: boolean
  buildLaunchArgv(firstMessage: string): string[]
  buildResumeArgv?(ref: { sessionId: string; path?: string }): string[]
  buildCommandScanSpecs(homeDir: string, cwd: string): AdapterCommandScanSpec[]
  collectIdentityClaims(ctx: AdapterBindingContext): Promise<IdentityClaim[]>
  resolveBinding(ctx: AdapterBindingContext): Promise<SessionBinding | null>
  resolveById?(
    sessionId: string,
    cwd: string,
    source: FileSessionBinding['source'],
    on: string | null,
    io: TranscriptIO,
    remoteLook?: RemoteMachineLook,
  ): Promise<FileSessionBinding | null>
  argvHint?(
    argv: readonly string[],
  ): { sessionId?: string; path?: string } | null
  parseTranscript?(
    lines: readonly IndexedLine[],
    sessionId: string,
  ): EngineParseResult
  listCandidates?(ctx: AdapterCandidateContext): Promise<SessionCandidate[]>
  readonly sideChatCleanup?: EngineSideChatCleanupDescriptor
  runSideChatFirstTurn?(
    host: AdapterSideChatHost,
    ctx: AdapterSideChatFirstTurnContext,
  ): Promise<HerdrSideChatAskResult>
  runSideChatFollowUp?(
    host: AdapterSideChatHost,
    thread: AdapterSideChatThread,
    question: string,
    deadlineMs: number,
    signal: AbortSignal,
  ): Promise<HerdrSideChatAskResult>
}
