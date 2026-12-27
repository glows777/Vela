/** Serializable desktop host contract. No SDK or Electron objects cross this boundary. */

import type {
  LarkSubmit,
  Message,
  SubmitReceipt,
  UserImageRequest,
} from './bridge-messages.ts'
import type { LocalProject, Project } from './bridge-projects.ts'
import type {
  DesktopPreferences,
  LarkSetup,
  ModelSetup,
  SettingsState,
  ThinkingLevel,
} from './bridge-settings.ts'
import type {
  EngineCatalogBridge,
  EngineCatalogRequest,
  EngineChoice,
} from './engine.ts'
import type { LocalePreference, SupportedLocale } from './i18n/locales.ts'
import type { LocalSubmit } from './local-submit.ts'
import type { MainSessionBridge, MainSessionRequest } from './main-session.ts'
import type * as MessageSearch from './message-search.ts'
import {
  isNotificationStyle,
  type NotificationStyle,
} from './notification-hud.ts'
import type {
  ComposerAttachment,
  HostAssetCatalog,
  MaintenanceBridge,
  MaintenanceRequest,
  MemoryLintReport,
  MemoryNote,
  MemoryNoteInput,
  OwnerEnvironment,
  OwnerEnvironmentInput,
  PendingApproval,
  ProjectInstructions,
  ProjectUpdatePatch,
  ProjectUsage,
  ResolveApprovalInput,
  SessionCommandResult,
  SessionInspectionSummary,
  TraySnapshot,
} from './owner-bridge.ts'
import type { BranchBridge, BranchRequest } from './session-branching.ts'
import type { StreamEvent } from './stream-event.ts'
import type { TerminalAction, TerminalStatus } from './terminal.ts'
import type { ThemeAppearance } from './theme-engine.ts'
import {
  THEME_PREFERENCES,
  type ThemePreference,
  type ThemePresetId,
} from './theme-palettes.ts'
import type { UpdateBridge } from './update.ts'
import type { SessionDiff, SessionDiffOptions } from './worktree.ts'

export * from './bridge-messages.ts'
export * from './bridge-projects.ts'
export * from './bridge-settings.ts'
export * from './owner-bridge.ts'
export * from './terminal-profile.ts'

export type Connection = { connected: boolean; error?: string }

export type SessionFailure = {
  runId: string
  message: string
  errorKind?: string
  errorHint?: string
  replyId?: string
  retryText?: string
}

export type Session = {
  worktreeId?: string
  workspaceCwd?: string
  source?: 'CLI' | 'Desktop'
  canAttachWorktree?: boolean
  /** The channel that owns it: `local` or `lark`. */
  channel: string
  sessionId: string
  /** Owning group chat id for `lark`, project id for `local` project sessions, or `null` for Quick Chat. */
  chatId: string | null
  chatKind: 'group' | 'direct' | 'quick'
  /** Linked project id, or `null` for Quick Chat sessions. */
  projectId: string | null
  topic?: { rootId: string; threadId: string }
  /** True when this Local session is a Coordinator Main session hub. */
  isHub?: boolean
  engine?: EngineChoice
  blank?: boolean
  /** Persisted history/run indicator so unnamed Main sessions stay in Home after restart. */
  hasActivity?: boolean
  /** Execution environment and working directory when present on the session. */
  location?: { environment: string; cwd: string }
  /** Archived/resolved flag on Local Project child threads. */
  archived?: boolean
  task: string
  state: 'running' | 'queued' | 'waiting' | 'done' | 'stopped'
  requester: { id: string; name: string }
  updatedAt: string
  waitingReason?: string
  waitingRunId?: string
  pendingApproval?: PendingApproval
  runId?: string
  lastFailure?: SessionFailure
}

export type { LocalSubmit } from './local-submit.ts'

export {
  isNotificationStyle,
  type NotificationStyle,
  THEME_PREFERENCES,
  type ThemeAppearance,
  type ThemePreference,
  type ThemePresetId,
}

export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun'

/**
 * Deployment-local wall clock, as the host takes it: `at` is `YYYY-MM-DDTHH:mm` with
 * no offset, and `time` is `HH:MM`. Nothing here is UTC.
 */
export type RoutineSchedule =
  | { at: string }
  | { time: string; days?: Weekday[] }

/** A routine as the host records it, with the display strings it built for its timezone. */
export type Routine = {
  id: string
  message: string
  /** A stored one-off `at` is the UTC instant the host resolved; its wall clock is in `scheduleText`. */
  schedule: RoutineSchedule
  creator: { id: string; name: string }
  timezone: string
  /** Local wall clock, such as `2026-11-21 09:00` or `mon,tue at 09:00`. */
  scheduleText: string
  /** `Group channel`, `Topic: <task>` or `Direct chat`, in the host's words. */
  target: string
  rootId?: string
  /** Local wall clock of the next run; null when the host finds none. */
  nextRun: string | null
}

type ChannelEventPayload =
  | {
      type: 'channel_status'
      connected: boolean
      error?: string
      reset?: boolean
    }
  | {
      type: 'channel_history_changed'
      chatId?: string
      sessionId?: string
    }

export type { StreamEvent } from './stream-event.ts'

export type Event =
  | {
      type: 'session'
      channel: string
      value: {
        session: Session
        run?:
          | { type: 'started'; runId: string }
          | {
              type: 'finished'
              runId: string
              outcome: 'done' | 'failed' | 'stopped' | 'silent'
            }
      }
    }
  | {
      type: 'status'
      channel: string
      value: {
        chatId: string
        rootId: string
        text: string
        /** The logical session the line belongs to, for the page to file it. */
        sessionId?: string
      }
    }
  | { type: 'connection'; channel: string; value: Connection }
  | { type: 'channel'; channel: string; value: ChannelEventPayload }
  | { type: 'local'; channel: 'local'; value: LocalEvent }
  | { type: 'stream'; channel: string; value: StreamEvent }
  | { type: 'system_theme_changed' }
  | { type: 'window_focus_changed'; focused: boolean }
  | {
      type: 'locale_changed'
      locale: LocalePreference
      resolvedLocale: SupportedLocale
    }
  | { type: 'settings'; value: SettingsState }
  | { type: 'open_settings'; section?: 'general' | 'about' }
  | { type: 'close_layer_request'; requestId: string }
  | { type: 'navigate_session'; sessionId: string; channel?: string }
  | { type: 'session_reset'; channel: string; sessionId: string }
  | { type: 'error'; channel: string; value: { code: string; message: string } }

type LocalEvent = {
  version: 1
  id: string
  time: string
  projectId?: string
  sessionId?: string
  runId?: string
} & (
  | { type: 'message'; data: Message }
  | { type: 'session'; data: Session }
  | { type: 'session_deleted'; data: { sessionId: string } }
  | {
      type: 'reset'
      data: { reason: 'connected'; reload: ('sessions' | 'messages')[] }
    }
  | { type: 'branch_changed'; data: { navigation: boolean } }
  | { type: 'session_reset'; data: Record<string, never> }
  | { type: 'run_started'; data: Record<string, never> }
  | {
      type: 'run_finished'
      data: { outcome: 'done' | 'failed' | 'stopped' | 'silent' }
    }
  | {
      type: 'progress'
      data: {
        stage: 'tool' | 'retry' | 'compaction'
        tool?: string
        state?: 'started' | 'finished' | 'failed'
      }
    }
  | { type: 'status'; data: { text: string } }
  | { type: 'error'; data: { code: string; message: string; hint?: string } }
)

export type ContextMenuItem =
  | { type: 'separator' }
  | { id: string; label: string; enabled?: boolean; type?: 'normal' }

type CreateSessionInput = {
  projectId?: string | null
  name?: string
  cwd?: string
  driver?: string
  model?: string | null
  thinkingLevel?: string | null
  environment?: string
}

type MessagesInput = {
  sessionId: string
  after?: string
  cursor?: string
  before?: string
  recent?: boolean
  limit?: number
}

export interface DesktopBridge
  extends BranchBridge,
    EngineCatalogBridge,
    MainSessionBridge<Message>,
    MaintenanceBridge,
    UpdateBridge {
  workspaceActivity(
    input: MessageSearch.WorkspaceActivityInput,
  ): Promise<MessageSearch.WorkspaceActivity[]>
  searchMessages(
    input: MessageSearch.MessageSearchInput,
  ): Promise<MessageSearch.DesktopMessageHit[]>
  openMessage(
    input: MessageSearch.MessageTarget,
  ): Promise<{ session: Session; messages: Message[] }>
  channels(): Promise<{ name: string; description: string }[]>
  /** Vela's configuration, without the contents of config.json or auth.json. */
  settings(): Promise<SettingsState>
  terminal(action: TerminalAction): Promise<TerminalStatus | undefined>
  /** Checks the key with one small request, then saves the choice; returns the new state. */
  saveModel(input: ModelSetup): Promise<SettingsState>
  saveLark(input: LarkSetup): Promise<SettingsState>
  savePreferences(input: Partial<DesktopPreferences>): Promise<SettingsState>
  pinWorkspace(cwd: string): Promise<{ cwd: string; settings: SettingsState }>
  sessions(channel: string, chatId?: string): Promise<Session[]>
  createSession(input: CreateSessionInput): Promise<Session>
  renameSession(input: {
    sessionId: string
    name: string
  }): Promise<Session | undefined>
  deleteSession(input: {
    sessionId: string
    confirmed?: import('./worktree.ts').CheckoutPreview
  }): Promise<boolean>
  previewWorktree(
    sessionId: string,
  ): Promise<import('./worktree.ts').CheckoutPreview>
  setSessionArchived(input: {
    sessionId: string
    archived: boolean
  }): Promise<Session | undefined>
  ensureProjectHub(input: {
    projectId: string
  }): Promise<LocalProject | undefined>
  connection(channel: string): Promise<Connection>
  submit(
    channel: string,
    message: LarkSubmit | LocalSubmit,
  ): Promise<SubmitReceipt>
  stop(
    channel: string,
    target: { sessionId?: string; chatId?: string; rootId?: string },
    runId: string,
  ): Promise<boolean>
  /** Wait for a mention. A cancelled wait returns undefined. Only daemon keeps the group to save. */
  discoverLarkGroup(): Promise<{ chatId: string; name?: string } | undefined>
  confirmLarkGroup(): Promise<void>
  cancelLarkSetup(): Promise<void>
  legacyProjects(): Promise<Project[]>
  openProject(input: {
    cwd: string
    name?: string
    environment?: string
  }): Promise<LocalProject>
  removeProject(input: { projectId: string }): Promise<boolean>
  /** Native folder picker in main. Cancel and dismissal both return undefined. */
  chooseFolder(): Promise<string | undefined>
  /** Native file picker in main for composer attachments. */
  chooseFiles(): Promise<ComposerAttachment[]>
  /** Synchronously checks whether the OS clipboard currently holds file references (e.g. Finder copy). */
  hasClipboardFiles?(): boolean
  /** Validates and reads files currently on the OS clipboard (e.g. copied from macOS Finder). */
  readClipboardFiles?(): Promise<ComposerAttachment[]>
  /** Reports whether the renderer consumed a main-initiated layered Cmd/Ctrl+W close request. */
  respondCloseLayer?(requestId: string, handled: boolean): void
  readUserImage(input: UserImageRequest): Promise<string | undefined>
  readOutputImage(
    input: import('./images.ts').ReadOutputImageInput,
  ): Promise<string | undefined>
  readWorkspaceImage?(
    input: import('./images.ts').ReadWorkspaceImageInput,
  ): Promise<string | undefined>
  loadExternalImage(url: string): Promise<string>
  /** Resolves the OS path of a dropped File object when available in Electron. */
  getDroppedFilePath?(file: File): string | undefined
  /** Unified session history (`after`/`cursor` forward, `recent`/`before` backward). */
  messages(
    input: MessagesInput,
  ): Promise<{ messages: Message[]; nextCursor?: string; prevCursor?: string }>
  /** Opens the enabled group in Lark. A topic has no documented deep link. */
  openLarkChat(chatId: string): Promise<void>
  openMessageLink(url: string): Promise<void>
  copyMessageCode(text: string): Promise<void>
  saveMessageTableCsv?(input: {
    csv: string
    suggestedName?: string
  }): Promise<{ saved: boolean; path?: string }>
  showContextMenu(items: ContextMenuItem[]): Promise<string | null>
  listRoutines(
    channel: string,
    chatId: string,
  ): Promise<{ timezone: string; routines: Routine[] }>
  createRoutine(
    channel: string,
    target: { chatId: string; rootId?: string },
    input: { message: string; schedule: RoutineSchedule },
  ): Promise<Routine>
  editRoutine(
    channel: string,
    chatId: string,
    id: string,
    input: { message?: string; schedule?: RoutineSchedule },
  ): Promise<Routine | undefined>
  cancelRoutine(channel: string, chatId: string, id: string): Promise<boolean>
  listMemory(projectId?: string | null): Promise<MemoryNote[]>
  getMemory(
    filename: string,
    projectId?: string | null,
  ): Promise<MemoryNote | null>
  saveMemory(
    entry: MemoryNoteInput,
    options?: { projectId?: string | null; targetFilename?: string },
  ): Promise<string>
  deleteMemory(filename: string, projectId?: string | null): Promise<boolean>
  lintMemory(projectId?: string | null): Promise<MemoryLintReport[]>
  listEnvironments(): Promise<OwnerEnvironment[]>
  saveEnvironment(
    name: string,
    definition: OwnerEnvironmentInput,
    options?: { force?: boolean },
  ): Promise<void>
  deleteEnvironment(name: string): Promise<void>
  restartEnvironment(name: string, options?: { force?: boolean }): Promise<void>
  hostCatalog(): Promise<HostAssetCatalog>
  getProjectInstructions(projectId: string): Promise<ProjectInstructions>
  saveProjectInstructions(
    projectId: string,
    content: string,
  ): Promise<ProjectInstructions>
  getProjectUsage(projectId: string): Promise<ProjectUsage>
  updateProject(projectId: string, patch: ProjectUpdatePatch): Promise<Project>
  sessionDiff(
    sessionId: string,
    options: SessionDiffOptions,
  ): Promise<SessionDiff>
  inspectSession(sessionId: string): Promise<SessionInspectionSummary>
  compactSession(sessionId: string, instructions?: string): Promise<boolean>
  applySessionEngine(
    sessionId: string,
    choice: EngineChoice,
    handoff: boolean,
  ): Promise<Session>
  setSessionModel(
    sessionId: string,
    modelRef: string,
  ): Promise<{ modelLabel: string }>
  setSessionThinkingLevel(
    sessionId: string,
    level: ThinkingLevel,
  ): Promise<{ thinkingLevel: string }>
  runSessionCommand(
    sessionId: string,
    input: string,
  ): Promise<SessionCommandResult>
  exportSession(
    sessionId: string,
    format: 'html' | 'jsonl',
    outputPath?: string,
  ): Promise<string>
  cloneSession(sessionId: string): Promise<{ sessionId?: string }>
  revealPath(path: string): Promise<void>
  listApprovals(sessionId?: string): Promise<PendingApproval[]>
  resolveApproval(input: ResolveApprovalInput): Promise<boolean>
  trayState(): Promise<TraySnapshot>
  setActiveSessions?(sessionIds: readonly string[]): Promise<void>
  herdr: import('./herdr.ts').HerdrBridge<Message>
  projects: import('./projects-bridge.ts').ProjectsBridge
  modelsConfig: import('./models-config.ts').ModelsConfigBridge
  mobileBridge: import('./mobile-bridge.ts').MobileBridgeApi
  workspaceInspector: import('./workspace-inspector.ts').WorkspaceInspectorBridge
  artifacts: import('./artifacts.ts').ArtifactBridge
  intelligentUi: import('./intelligent-ui/types.ts').IntelligentUiBridge
  openArtifacts: import('./open-artifacts.ts').OpenArtifactsBridge
  mcpApps: import('./mcp-apps.ts').McpAppsBridge
  integrations: import('./integrations.ts').IntegrationsBridge
  onEvent(listener: (event: Event) => void): () => void
}

/** IPC channels carry only the fixed methods above, never arbitrary SDK access. */
export const REQUEST = 'vela:request'
export const EVENT = 'vela:event'
export const CLIPBOARD_HAS_FILES = 'vela:clipboard-has-files'
export const CLOSE_LAYER_RESPONSE = 'vela:close-layer-response'

export type Request =
  | BranchRequest
  | EngineCatalogRequest
  | MainSessionRequest
  | MaintenanceRequest
  | { method: 'channels' }
  | { method: 'settings' }
  | { method: 'terminal'; action: TerminalAction }
  | { method: 'saveLark'; input: LarkSetup }
  | { method: 'saveModel'; input: ModelSetup }
  | { method: 'savePreferences'; input: Partial<DesktopPreferences> }
  | { method: 'pinWorkspace'; cwd: string }
  | { method: 'sessions'; channel: string; chatId?: string }
  | { method: 'createSession'; input: CreateSessionInput }
  | { method: 'renameSession'; input: { sessionId: string; name: string } }
  | {
      method: 'deleteSession'
      input: {
        sessionId: string
        confirmed?: import('./worktree.ts').CheckoutPreview
      }
    }
  | { method: 'previewWorktree'; sessionId: string }
  | {
      method: 'setSessionArchived'
      input: { sessionId: string; archived: boolean }
    }
  | { method: 'ensureProjectHub'; input: { projectId: string } }
  | { method: 'connection'; channel: string }
  | {
      method: 'submit'
      channel: string
      message: LarkSubmit | LocalSubmit
    }
  | {
      method: 'stop'
      channel: string
      target: { sessionId?: string; chatId?: string; rootId?: string }
      runId: string
    }
  | { method: 'discoverLarkGroup' | 'confirmLarkGroup' | 'cancelLarkSetup' }
  | MessageSearch.MessageSearchRequest
  | { method: 'projects' }
  | {
      method: 'openProject'
      input: { cwd: string; name?: string; environment?: string }
    }
  | { method: 'removeProject'; input: { projectId: string } }
  | { method: 'chooseFolder' }
  | { method: 'chooseFiles' }
  | { method: 'readClipboardFiles' }
  | {
      method: 'readImage'
      input:
        | UserImageRequest
        | import('./images.ts').ReadOutputImageInput
        | import('./images.ts').ReadWorkspaceImageInput
    }
  | { method: 'loadExternalImage'; url: string }
  | { method: 'messages'; input: MessagesInput }
  | { method: 'openLarkChat'; chatId: string }
  | { method: 'openMessageLink'; url: string }
  | { method: 'copyMessageCode'; text: string }
  | {
      method: 'saveMessageTableCsv'
      input: { csv: string; suggestedName?: string }
    }
  | { method: 'showContextMenu'; items: ContextMenuItem[] }
  | { method: 'listRoutines'; channel: string; chatId: string }
  | {
      method: 'createRoutine'
      channel: string
      target: { chatId: string; rootId?: string }
      input: { message: string; schedule: RoutineSchedule }
    }
  | {
      method: 'editRoutine'
      channel: string
      chatId: string
      id: string
      input: { message?: string; schedule?: RoutineSchedule }
    }
  | { method: 'cancelRoutine'; channel: string; chatId: string; id: string }
  | { method: 'listMemory'; projectId?: string | null }
  | { method: 'getMemory'; filename: string; projectId?: string | null }
  | {
      method: 'saveMemory'
      entry: MemoryNoteInput
      options?: { projectId?: string | null; targetFilename?: string }
    }
  | { method: 'deleteMemory'; filename: string; projectId?: string | null }
  | { method: 'lintMemory'; projectId?: string | null }
  | { method: 'listEnvironments' }
  | {
      method: 'saveEnvironment'
      name: string
      definition: OwnerEnvironmentInput
      options?: { force?: boolean }
    }
  | { method: 'deleteEnvironment'; name: string }
  | {
      method: 'restartEnvironment'
      name: string
      options?: { force?: boolean }
    }
  | { method: 'hostCatalog' }
  | { method: 'getProjectInstructions'; projectId: string }
  | { method: 'saveProjectInstructions'; projectId: string; content: string }
  | { method: 'getProjectUsage'; projectId: string }
  | { method: 'updateProject'; projectId: string; patch: ProjectUpdatePatch }
  | { method: 'sessionDiff'; sessionId: string; options: SessionDiffOptions }
  | { method: 'inspectSession'; sessionId: string }
  | { method: 'compactSession'; sessionId: string; instructions?: string }
  | {
      method: 'applySessionEngine'
      sessionId: string
      choice: EngineChoice
      handoff: boolean
    }
  | { method: 'setSessionModel'; sessionId: string; modelRef: string }
  | {
      method: 'setSessionThinkingLevel'
      sessionId: string
      level: ThinkingLevel
    }
  | { method: 'runSessionCommand'; sessionId: string; input: string }
  | {
      method: 'exportSession'
      sessionId: string
      format: 'html' | 'jsonl'
      outputPath?: string
    }
  | { method: 'cloneSession'; sessionId: string }
  | { method: 'revealPath'; path: string }
  | { method: 'listApprovals'; sessionId?: string }
  | { method: 'resolveApproval'; input: ResolveApprovalInput }
  | { method: 'trayState' }
  | { method: 'setActiveSessions'; sessionIds: readonly string[] }
