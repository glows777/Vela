/** Shared serializable memory, attachment, and maintenance types. */

import type { CANONICAL_PROTOCOL_MODELS } from './protocol/canonical-models.ts'
import type { InferModelMap } from './protocol/contract.ts'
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

type MemoryLintIssue = {
  kind: 'stale_path' | 'duplicate_name'
  message: string
}

export type MemoryLintReport = {
  entry: MemoryNote
  issues: MemoryLintIssue[]
}

export type ComposerAttachment = InferModelMap<
  typeof CANONICAL_PROTOCOL_MODELS
>['ComposerAttachment']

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
  | { method: 'openFolderInApp'; path: string; target: ExternalAppTarget }
  | { method: 'getTerminalProfile' }
  | { method: 'getTerminalBundledFonts'; appId: KnownTerminalAppId }

export interface MaintenanceBridge {
  databaseSize(): Promise<DatabaseStorageInfo>
  openFolderInApp(path: string, target: ExternalAppTarget): Promise<void>
  getTerminalProfile(): Promise<TerminalProfileSnapshot>
  getTerminalBundledFonts(
    appId: KnownTerminalAppId,
  ): Promise<TerminalBundledFontFace[]>
}
