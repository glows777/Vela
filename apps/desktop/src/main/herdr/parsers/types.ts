import type { Message } from '../../../shared/bridge.ts'
import type {
  HerdrApprovalOption,
  HerdrContextUsage,
  HerdrDisconnectedInfo,
  HerdrParsedApproval,
} from '../../../shared/herdr.ts'

export type TranscriptEngine = 'claude' | 'agy' | 'pi' | 'codex'

export type NormalizedEngine = TranscriptEngine | 'vela' | 'shell' | 'unknown'

export type TranscriptReadResult = {
  text: string
  first: number
  last: number
  lines: number
}

export type TranscriptExecResult = {
  code: number | null
  stdout: string
  stderr: string
  timedOut?: boolean
  truncated?: boolean
}

export type CodexLeftSessionState = {
  readonly leftSessionIds: ReadonlySet<string>
  readonly resetAtMs: number
}

/** Narrow I/O contract implemented by the Herdr client wiring layer. */
export interface TranscriptIO {
  readLines(input: {
    on: string | null
    path: string
    offset: number
    limit: number
  }): Promise<TranscriptReadResult>
  readLocalFile(path: string, maxBytes?: number): Promise<string | null>
  exec(input: {
    on: string | null
    argv: string[]
    cwd?: string
    timeout?: number
  }): Promise<TranscriptExecResult>
  /** Optional plain-text visible screen reader (`terminal.read` `lines: 0`) for finished-terminal session hints. */
  readScreen?(terminal: string): Promise<string | null>
  /** Optional list of live terminals on a remote machine so 1-RTT `LookScript` batches every terminal in one RPC. */
  listRemoteTerminals?(on: string): readonly BindingTerminal[]
  /** Optional predicate reporting whether a terminal is currently tracked as sleeping (`shell-in-place` / `relaunch-tab`). */
  isSleepingTerminal?(address: string): boolean
  /** Optional lookup returning detected bare-shell disconnect metadata so transcripts stay bound. */
  getDisconnectedInfo?(address: string): HerdrDisconnectedInfo | undefined
  /** Optional lookup returning Codex session IDs left behind by `/new` or `/clear`. */
  getCodexLeftSession?(address: string): CodexLeftSessionState | undefined
  /** Optional shared cache key (e.g. `HerdrClient`) so sibling services share the 5s per-machine `LookScript` cache. */
  readonly remoteLookKey?: object
  readonly homeDir: string
  isLocal(on: string | null): boolean
  /** Optional local override mirroring ANTIGRAVITY_APP_DATA_DIR. */
  readonly agyDataDir?: string
  /** Optional local override mirroring CODEX_HOME. */
  readonly codexHome?: string
  /** Optional local override for `pi` session directory (`--session-dir` / `PI_CODING_AGENT_SESSION_DIR` / `--agent-dir` / `PI_CODING_AGENT_DIR`). */
  readonly piSessionDir?: string
  /** Inherited host `pi` environment variables captured at IO creation so terminal enrichment preserves env precedence over default `settings.json`. */
  readonly piEnv?: {
    readonly PI_CODING_AGENT_SESSION_DIR?: string
    readonly PI_CODING_AGENT_DIR?: string
  }
  /** Optional local override mirroring `CLAUDE_CONFIG_DIR`. */
  readonly claudeConfigDir?: string
}

export type BindingTerminal = {
  address: string
  machine: string | null
  cwd: string
  argv: string[]
  state?: string
  title?: string
  created_ms?: number
  pid?: number | null
  foreground?: {
    pid: number
    name: string
    argv: string[]
    cwd: string
  } | null
  labels: Record<string, string>
  status?: {
    app?: string
    state: string
    kind?: string | null
    title?: string
    msg?: string
  } | null
  records?: Readonly<Record<string, { readonly msg?: string }>>
  turn: number
}

export type IndexedLine = {
  /** 1-based line number in the source JSONL file. */
  lineNumber: number
  text: string
}

export type EngineParseResult = {
  messages: Message[]
  model?: string
  effort?: string
  permissionMode?: string
  contextUsage?: HerdrContextUsage
  /** 1-based lines in compact `agy` logs whose `content` was truncated. */
  truncatedContentLines?: number[]
}

export type ParsedTranscript = {
  messages: Message[]
  model?: string
  effort?: string
  permissionMode?: string
  contextUsage?: HerdrContextUsage
  hasEarlier: boolean
  firstLine: number
  totalLines: number
  nextOffset: number
}

export type FileSessionBinding = {
  kind: 'file'
  engine: TranscriptEngine
  sessionId: string
  path: string
  fullPath?: string
  source: 'manual' | 'label' | 'pid' | 'lock' | 'argv'
}

export type PendingSessionBinding = {
  kind: 'pending'
  engine: string
  sessionId?: string
  reason: 'awaiting_transcript'
}

export type SessionBinding =
  | FileSessionBinding
  | {
      kind: 'vela-rpc'
      engine: 'vela'
      sessionId: string
      source: 'manual' | 'label' | 'argv'
    }
  | PendingSessionBinding
  | {
      kind: 'unbound'
      engine: string
      reason: string
    }

export type ManualBinding = {
  engine: TranscriptEngine | 'vela'
  sessionId: string
  path?: string
}

export type SessionCandidate = {
  engine: TranscriptEngine | 'vela'
  sessionId: string
  path: string
  title?: string
  cwd?: string
  updatedAtMs?: number
}

export type ParsedApprovalOption = HerdrApprovalOption

export type ParsedApproval = HerdrParsedApproval
