/**
 * Typed capability driver contract for the 5 Herdr engines (`claude`, `codex`,
 * `agy`, `pi`, `vela`). Kept strictly cycle-free below adapters and domain
 * services so consumers query one exhaustive registry instead of duplicating
 * `switch (engine)` tables.
 */

import type { Message } from '../../../shared/bridge.ts'
import type {
  HerdrPermissionTier,
  HerdrRewindMode,
} from '../../../shared/herdr.ts'
import type {
  IndexedLine,
  SessionBinding,
  TranscriptEngine,
  TranscriptIO,
} from '../parsers/types.ts'
import type { PendingSubagentRecord } from '../subagent-active-liveness.ts'
import type {
  ManagedTrustPolicy,
  PrepareManagedTrustResult,
} from '../worktree-trust-toml.ts'

export type HerdrEngineId = 'claude' | 'codex' | 'agy' | 'pi' | 'vela'

type EngineCliDescriptor = {
  readonly supportsAddDir: boolean
  readonly addDirFlag: '--add-dir' | null
  readonly modelFlag: '--model' | '-m'
  readonly effortFlag: '--effort' | '--thinking' | 'codex-config'
  readonly configEnvVar:
    | 'CLAUDE_CONFIG_DIR'
    | 'CODEX_HOME'
    | 'ANTIGRAVITY_APP_DATA_DIR'
    | 'PI_CODING_AGENT_DIR'
    | 'VELA_DIR'
  readonly interactivePromptFlag?: '--prompt-interactive'
  readonly addDirRequiresWorkspaceWriteSandbox?: boolean
  readonly mountSessionBundleDir?: boolean
  readonly needsLocalTurnStateForRemoteBundle?: boolean
  readonly passesMcpTokenInEnv?: boolean
}

type EngineTitleResolveInput = {
  binding: SessionBinding
  on: string | null
  io: TranscriptIO
  fetchVelaSessionTitle?: (sessionId: string) => Promise<string | undefined>
}

export type EnginePastHeadResult = {
  title: string
  ask?: string
  cwd?: string
}

type EngineTranscriptDriver = {
  readonly storageKind: 'file' | 'rpc'
  readonly rootRelative?: string
  readonly extensions: readonly ('.jsonl' | '.jsonl.zst')[]
  readonly supportsZstdFallback: boolean
  readonly hasSiblingFullTranscript: boolean
  idFromPath?(filePath: string): string | null
  extractCwdFromRecord?(rec: Record<string, unknown>): unknown
  buildSessionLabels(
    sessionId: string,
    filePath?: string,
  ): Record<string, string>
}

export type EngineTitleDriver = {
  cleanUserPrompt(rawText: string): { prompt?: string; skillFallback?: string }
  extractFromHead(headText: string): string | undefined
  parsePastHead?(headText: string): EnginePastHeadResult | null
  resolveTitle(input: EngineTitleResolveInput): Promise<string | undefined>
}

export type EngineDiscoveredPoint = {
  id: string
  text: string
  time?: string
  lineNumber: number
  byteOffset: number
  entryId?: string
  activityBeforeMs: number | null
  activityAfterMs: number | null
  messageIndex: number
  textTruncated?: true
}

export type EngineForkedSessionFile = {
  sessionId: string
  sessionArg: string
  file: string
}

export type EngineFileRewindExtractInput = {
  sessionId: string
  messages: readonly Message[]
  indexedLines: IndexedLine[]
  lineByteOffsets: number[]
  resolveLocation: (id: string) => { lineNumber: number; byteOffset: number }
  isTruncatedLine: (lineNumber: number) => boolean
}

export type EngineLocalFileForkInput = {
  sourcePath: string
  homeDir: string
  cutByteOffset?: number
  targetEntryId?: string
  includeTarget?: boolean
  newSessionId?: string
  now?: Date
}

type EngineRewindDriver = {
  readonly conversationStrategy: 'file-fork' | 'tui-native' | 'vela-rpc'
  readonly supportsRemoteRewind: boolean
  readonly supportsBranchLocal: boolean
  readonly supportsBranchRemote: boolean
  readonly supportsLocalFileCheckpoints: boolean
  readonly supportsClaudeFileHistory: boolean
  readonly fileForkKind: 'byte-cut' | 'tree-entry' | 'none'
  listPointModes(ctx: { canConv: boolean; canCode: boolean }): HerdrRewindMode[]
  buildResumeRef(forked: { sessionId: string; file: string }): {
    sessionId: string
    path?: string
  }
  extractRewindPoints?(
    input: EngineFileRewindExtractInput,
  ): EngineDiscoveredPoint[]
  forkLocalFile?(input: EngineLocalFileForkInput): EngineForkedSessionFile
}

export type EngineLocalTrustContext = {
  home?: string
  env?: Record<string, string | undefined>
}

type EngineLocalTrustInput = {
  canonicalTarget: string
  policy: ManagedTrustPolicy
}

export type EngineTrustDriver = {
  readonly mode: 'config_write' | 'cli_flag'
  readonly needsRemoteWriteLock: boolean
  readonly revokesOnWorktreeRemove: boolean
  buildCliTrustFlags(canonicalTarget: string): string[]
  applyTrustArgv(
    argv: readonly string[],
    extraArgv: readonly string[],
  ): string[]
  prepareLocal(
    ctx: EngineLocalTrustContext,
    input: EngineLocalTrustInput,
  ): Promise<PrepareManagedTrustResult>
  revokeLocal?(
    ctx: EngineLocalTrustContext,
    candidates: ReadonlySet<string>,
  ): Promise<void>
}

type EngineSalvageDriver = {
  compactRecord(rec: Record<string, unknown>): string
  salvageHeadTail(head: string, tail: string): string
}

export type EngineSubagentActiveFoldState = {
  readonly kind: TranscriptEngine
  readonly data: unknown
}

type EngineSubagentActiveDriver = {
  createFoldState(): EngineSubagentActiveFoldState
  foldLine(
    state: EngineSubagentActiveFoldState,
    raw: string,
    fallbackMs: number,
  ): void
  snapshot(state: EngineSubagentActiveFoldState): PendingSubagentRecord[]
}

type PermissionValueFlagRule = {
  readonly flags: readonly string[]
  readonly configKey?: string
  readonly bypassValues: ReadonlySet<string>
  readonly autoValues?: ReadonlySet<string>
}

type EnginePermissionDescriptor = {
  readonly supported: boolean
  readonly unsupportedReasonKey?: 'main.herdr.permission.velaManaged'
  readonly defaultTier: HerdrPermissionTier
  readonly sourceOrder: readonly ('label' | 'argv' | 'transcript')[]
  readonly bareArgvImpliesAsk: boolean
  readonly stopOnFirstArgvMatch: boolean
  readonly bypassFlags?: ReadonlySet<string>
  readonly askFlags?: ReadonlySet<string>
  readonly valueFlags?: readonly PermissionValueFlagRule[]
  readonly transcriptModes?: {
    readonly bypass: ReadonlySet<string>
    readonly auto?: ReadonlySet<string>
    readonly ask: ReadonlySet<string>
  }
  readonly supportsLiveLabel?: (
    unwrappedArgv: readonly string[],
    fgArgv: readonly string[],
  ) => boolean
  readonly askResetFlagsWhenFromTranscript?: readonly string[]
}

export type EngineCapabilityDriver = {
  readonly id: HerdrEngineId
  readonly cli: EngineCliDescriptor
  readonly permission: EnginePermissionDescriptor
  readonly transcript: EngineTranscriptDriver
  readonly title: EngineTitleDriver
  readonly rewind: EngineRewindDriver
  readonly trust: EngineTrustDriver
  readonly salvage?: EngineSalvageDriver
  readonly subagentActive?: EngineSubagentActiveDriver
}
