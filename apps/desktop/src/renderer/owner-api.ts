import type {
  ComposerAttachment,
  DatabaseStorageInfo,
  ExternalAppTarget,
  HostAssetCatalog,
  KnownTerminalAppId,
  MemoryLintReport,
  MemoryNote,
  MemoryNoteInput,
  OwnerEnvironment,
  OwnerEnvironmentInput,
  ProjectInstructions,
  ProjectUsage,
  ResolveApprovalInput,
  SessionCommandResult,
  SessionInspectionSummary,
  TerminalBundledFontFace,
  TerminalProfileSnapshot,
  ThinkingLevel,
} from '../shared/bridge.ts'
import { refresh, refreshProjects } from './store.ts'
import { vela } from './vela.ts'

export function listMemoryNotes(
  projectId?: string | null,
): Promise<MemoryNote[]> {
  return vela.listMemory(projectId)
}

export function saveMemoryNote(
  entry: MemoryNoteInput,
  options?: { projectId?: string | null; targetFilename?: string },
): Promise<string> {
  return vela.saveMemory(entry, options)
}

export function deleteMemoryNote(
  filename: string,
  projectId?: string | null,
): Promise<boolean> {
  return vela.deleteMemory(filename, projectId)
}

export function lintMemoryNotes(
  projectId?: string | null,
): Promise<MemoryLintReport[]> {
  return vela.lintMemory(projectId)
}

export function listOwnerEnvironments(): Promise<OwnerEnvironment[]> {
  return vela.listEnvironments()
}

export function saveOwnerEnvironment(
  name: string,
  definition: OwnerEnvironmentInput,
  options?: { force?: boolean },
): Promise<void> {
  return vela.saveEnvironment(name, definition, options)
}

export function deleteOwnerEnvironment(name: string): Promise<void> {
  return vela.deleteEnvironment(name)
}

export function restartOwnerEnvironment(
  name: string,
  options?: { force?: boolean },
): Promise<void> {
  return vela.restartEnvironment(name, options)
}

export function fetchHostAssetCatalog(): Promise<HostAssetCatalog> {
  return vela.hostCatalog()
}

export function revealDesktopPath(path: string): Promise<void> {
  return vela.revealPath(path)
}

export function getDatabaseSize(): Promise<DatabaseStorageInfo> {
  return vela.databaseSize()
}

export function restartDesktopDaemon(): Promise<void> {
  return vela.restartDaemon()
}

export function openDesktopFolder(
  path: string,
  target: ExternalAppTarget,
): Promise<void> {
  return vela.openFolderInApp(path, target)
}

export function getTerminalProfile(): Promise<TerminalProfileSnapshot> {
  return vela.getTerminalProfile()
}

export function getTerminalBundledFonts(
  appId: KnownTerminalAppId,
): Promise<TerminalBundledFontFace[]> {
  return vela.getTerminalBundledFonts(appId)
}

export function getProjectInstructions(
  projectId: string,
): Promise<ProjectInstructions> {
  return vela.getProjectInstructions(projectId)
}

export async function saveProjectInstructions(
  projectId: string,
  content: string,
): Promise<ProjectInstructions> {
  const saved = await vela.saveProjectInstructions(projectId, content)
  await refreshProjects()
  return saved
}

export function getProjectUsage(projectId: string): Promise<ProjectUsage> {
  return vela.getProjectUsage(projectId)
}

export function chooseDesktopFiles(): Promise<ComposerAttachment[]> {
  return vela.chooseFiles()
}

export function hasDesktopClipboardFiles(): boolean {
  try {
    return vela.hasClipboardFiles?.() === true
  } catch {
    return false
  }
}

export function readDesktopClipboardFiles(): Promise<ComposerAttachment[]> {
  if (typeof vela.readClipboardFiles !== 'function') {
    return Promise.resolve([])
  }
  return vela.readClipboardFiles()
}

export function inspectDesktopSession(
  sessionId: string,
): Promise<SessionInspectionSummary> {
  return vela.inspectSession(sessionId)
}

export function compactDesktopSession(
  sessionId: string,
  instructions?: string,
): Promise<boolean> {
  return vela.compactSession(sessionId, instructions)
}

export function setDesktopSessionModel(
  sessionId: string,
  modelRef: string,
): Promise<{ modelLabel: string }> {
  return vela.setSessionModel(sessionId, modelRef)
}

export function setDesktopSessionThinkingLevel(
  sessionId: string,
  level: ThinkingLevel,
): Promise<{ thinkingLevel: string }> {
  return vela.setSessionThinkingLevel(sessionId, level)
}

export function runDesktopSessionCommand(
  sessionId: string,
  input: string,
): Promise<SessionCommandResult> {
  return vela.runSessionCommand(sessionId, input)
}

export function exportDesktopSession(
  sessionId: string,
  format: 'html' | 'jsonl',
  outputPath?: string,
): Promise<string> {
  return vela.exportSession(sessionId, format, outputPath)
}

export function cloneDesktopSession(
  sessionId: string,
): Promise<{ sessionId?: string }> {
  return vela.cloneSession(sessionId)
}

export async function resolveDesktopApproval(
  input: ResolveApprovalInput,
): Promise<boolean> {
  const resolved = await vela.resolveApproval(input)
  if (!resolved) await refresh()
  return resolved
}
