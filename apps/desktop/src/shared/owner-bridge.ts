/** Shared serializable owner configuration, memory, environment, and inspection types. */

import type {
  KnownTerminalAppId,
  TerminalBundledFontFace,
  TerminalProfileSnapshot,
} from './terminal-profile.ts'

export type MemoryNoteType = 'user' | 'feedback' | 'project' | 'reference'

export type MemoryNote = {
  filename: string
  name: string
  description: string
  type: MemoryNoteType
  content: string
  filePath: string
  projectId: string | null
  lastWriteAt?: number
  lastReadAt?: number
  sources?: string[]
}

export type MemoryNoteInput = {
  name: string
  type: MemoryNoteType
  description: string
  content: string
  sources?: string[]
}

type MemoryLintIssue = {
  kind: 'stale_path' | 'duplicate_name'
  message: string
}

export type MemoryLintReport = {
  entry: MemoryNote
  issues: MemoryLintIssue[]
}

export type OwnerEnvironmentInput = {
  image: string
  type?: 'docker'
  network?: 'on' | 'off' | 'restricted'
  allow?: string[]
  env?: Record<string, string>
  skills?: string[]
  mcp?: string[]
  prompts?: string[]
}

type OwnerEnvironmentCredential = {
  name: string
  reference: string
  origins: string[]
  present: boolean
}

export type OwnerEnvironment = {
  name: string
  definition: OwnerEnvironmentInput | null
  credentials: OwnerEnvironmentCredential[]
}

export type HostAssetCatalog = {
  skills: { name: string; description: string }[]
  prompts: { name: string }[]
  mcp: { name: string; transport: 'http' | 'stdio' | 'sse' }[]
  builtinTools: { name: string }[]
}

export type ProjectInstructions = {
  path: string
  content: string
  exists: boolean
  trusted: boolean
  environment: string
}

export type ProjectUsage = {
  runs: number
  records: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  knownCostUsd: number | null
  unknownCostRecords: number
}

export type ProjectUpdatePatch = {
  defaultDriver?: string
  workerEngine?: import('./engine.ts').EngineChoice
  name?: string
  defaultModel?: string | null
  defaultThinkingLevel?: string | null
  defaultEnvironment?: string | null
  archived?: boolean
}

export type ComposerAttachment = {
  id: string
  name: string
  mimeType?: string
  size: number
  isImage: boolean
  path?: string
  dataBase64?: string
}

export type SessionCommandResult = {
  handled: boolean
  notices: string[]
}

export type SessionInspectionSummary = {
  sessionId: string
  cwd: string
  modelLabel?: string
  thinkingLevel: string
  availableThinkingLevels: string[]
  usage: {
    tokens: number
    contextWindow: number
    percent: number
    costTotal: number
  }
  activeTools: string[]
  skills: { name: string; description: string }[]
  promptTemplates: {
    name: string
    description: string
    argumentHint?: string
  }[]
  commands: {
    name: string
    description?: string
    source: 'builtin' | 'extension'
    extension?: string
  }[]
  extensions: {
    name: string
    tools: string[]
    commands: string[]
  }[]
  hooks: { pre: string[]; post: string[] }
  runningJobs: { id: string; command: string; startedAt: string }[]
  trusted: boolean
}

export type WorkspacePreference = {
  defaultDriver?: string
  defaultThinkingLevel?: string
  name?: string
  defaultModel?: string
}

export type PendingApprovalOption = {
  id: string
  label: string
  description?: string
  recommended?: boolean
}

export type PendingApproval = {
  id: string
  sessionId: string
  runId: string
  toolCallId?: string
  toolName: string
  kind: 'question' | 'tool_approval'
  summary: string
  question?: string
  reason?: string
  options?: PendingApprovalOption[]
  /** A request-specific prompt. Choice requests require an explicit option ID. */
  replyMode?: 'choice' | 'answer'
  input?: Record<string, unknown>
  createdAt: string
}

export type ResolveApprovalInput = {
  approvalId: string
  decision: 'approved' | 'denied' | 'cancelled'
  reason?: string
  optionId?: string
}

export type TrayStatus = 'idle' | 'running' | 'waiting' | 'error'

export type TrayWaitingItem = {
  sessionId: string
  channel: string
  title: string
  subtitle: string
  approvalId?: string
}

export type TraySnapshot = {
  status: TrayStatus
  runningCount: number
  waitingCount: number
  errorCount: number
  larkEnabled: boolean
  larkConnected: boolean
  disconnected?: boolean
  errorSummary?: string
  waitingItems: TrayWaitingItem[]
}

export type AppInfo = {
  name: string
  version: string
  sdkVersion: string
  description: string
  copyright: string
  license: string
  homepage: string
  repository: string
  electron: string
  chrome: string
  node: string
  platform: string
  arch: string
}

export type ExternalAppTarget = 'editor' | 'terminal'

export type DatabaseStorageInfo = {
  path: string
  bytes: number
  includesWal: boolean
  exists: boolean
}

export type MaintenanceRequest =
  | { method: 'databaseSize' }
  | { method: 'restartDaemon' }
  | { method: 'openFolderInApp'; path: string; target: ExternalAppTarget }
  | { method: 'getTerminalProfile' }
  | { method: 'getTerminalBundledFonts'; appId: KnownTerminalAppId }

export interface MaintenanceBridge {
  databaseSize(): Promise<DatabaseStorageInfo>
  restartDaemon(): Promise<void>
  openFolderInApp(path: string, target: ExternalAppTarget): Promise<void>
  getTerminalProfile(): Promise<TerminalProfileSnapshot>
  getTerminalBundledFonts(
    appId: KnownTerminalAppId,
  ): Promise<TerminalBundledFontFace[]>
}
