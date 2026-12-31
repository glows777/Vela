/**
 * Vertical engine adapter contract and capability flags for Herdr engines
 * (`claude`, `codex`, `agy`, `pi`, `vela`).
 */

import type {
  HerdrSideChatAskResult,
  HerdrSideChatVia,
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
  TranscriptEngine,
  TranscriptIO,
} from '../parsers/types.ts'
import type { RemoteMachineLook } from '../remote-look.ts'
import type { IdentityClaim } from '../session-identity.ts'
import type { AgyRunnerHost } from '../side-chat-agy.ts'
import type { SideChatCleanupRecord } from '../side-chat-cleanup.ts'
import type { SideChatExchangeSummary } from '../side-chat-engines.ts'
import type {
  HerdrSideChatClient,
  SideChatCommandRunner,
  SideChatFileReader,
} from '../side-chat-io.ts'
import type { VelaSideServiceOptions } from '../side-chat-vela.ts'
import type {
  EngineCapabilityDriver,
  HerdrEngineId,
} from './engine-driver-types.ts'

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

export type AdapterSideChatThread = {
  id: string
  terminalAddress: string
  machine: string | null
  engine: TranscriptEngine | 'vela'
  parentSessionId: string
  parentPath: string
  parentFullPath?: string
  cwd: string
  homeDir: string
  agyDataDir?: string
  via: HerdrSideChatVia
  copyId: string
  copyFile?: string
  scratchDir?: string
  cleanup: SideChatCleanupRecord | null
  exchanges: SideChatExchangeSummary[]
  inFlight: boolean
  lastUsedMs: number
  idleTimer?: ReturnType<typeof setTimeout>
}

type AdapterSideChatFirstTurnContext = {
  readonly terminal: HerdrTerminal
  readonly binding:
    | FileSessionBinding
    | Extract<SessionBinding, { kind: 'vela-rpc' }>
  readonly homeDir: string
  readonly agyDataDir?: string
  readonly question: string
  readonly deadlineMs: number
  readonly signal: AbortSignal
}

export type AdapterSideChatHost = {
  readonly client: HerdrSideChatClient
  readonly tmpDir: string
  readonly runCommand: SideChatCommandRunner
  readonly readTextFile: SideChatFileReader
  readonly velaOpts: VelaSideServiceOptions
  trackCleanup(record: SideChatCleanupRecord): () => void
  cleanupRecord(record: SideChatCleanupRecord | null): Promise<void>
  saveThread(
    ctx: AdapterSideChatFirstTurnContext,
    extra: {
      cwd: string
      via: HerdrSideChatVia
      copyId: string
      copyFile?: string
      scratchDir?: string
      cleanup: SideChatCleanupRecord | null
      answer: string
    },
  ): string | null
  agyHost(): AgyRunnerHost
  cleanupAgyKey(record: SideChatCleanupRecord | null): void
}

type AdapterLaunchPrepInput = {
  readonly argv: readonly string[]
  readonly labels: Readonly<Record<string, string>>
  readonly bypassPermissions: boolean
  readonly on?: string
  readonly idGenerator: () => string
}

type AdapterLaunchPrepResult = {
  readonly argv: string[]
  readonly labels: Record<string, string>
}

export type HerdrEngineAdapter = EngineCapabilityDriver & {
  readonly capabilities: HerdrAdapterCapabilities
  readonly builtinCommands: readonly HerdrSlashCommand[]
  readonly prefixDiscoveredSkills?: boolean
  buildLaunchArgv(firstMessage: string): string[]
  buildResumeArgv?(ref: { sessionId: string; path?: string }): string[]
  prepareLaunch?(input: AdapterLaunchPrepInput): AdapterLaunchPrepResult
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
