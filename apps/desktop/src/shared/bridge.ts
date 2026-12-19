/** Serializable desktop host contract. No SDK or Electron objects cross this boundary. */

import type {
  EngineCatalogBridge,
  EngineCatalogRequest,
  EngineChoice,
  EngineId,
} from './engine.ts'
import type { LocalSubmit } from './local-submit.ts'
import type { MainSessionBridge, MainSessionRequest } from './main-session.ts'
import type * as MessageSearch from './message-search.ts'
import type {
  AppInfo,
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
  WorkspacePreference,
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

export * from './owner-bridge.ts'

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

/** Verification checks surfaced on a new Local project's ready card. */
export type LocalProjectChecks = {
  folderExists: boolean
  hasGit: boolean
  hasAgentsMd: boolean
}

/** A folder on this computer, named by its folder. */
export type LocalProject = {
  id: string
  channel: 'local'
  cwd: string
  location?: { environment: string; cwd: string }
  checks?: LocalProjectChecks
  hubSessionId?: string
  defaultDriver?: string
  workerEngine?: EngineChoice
  defaultModel?: string | null
  defaultThinkingLevel?: string | null
  name: string
}

/** A Lark group. `id` is its chat id; a group with no readable name shows it. */
type LarkProject = {
  id: string
  channel: 'lark'
  defaultDriver?: string
  defaultModel?: string | null
  defaultThinkingLevel?: string | null
  workerEngine?: EngineChoice
  name?: string
  sessionId: string
  location?: { environment: string; cwd: string }
}

export type Project = LocalProject | LarkProject

export type MessageToolCall = {
  id: string
  name: string
  input?: unknown
  output?: string
  resultBlocks?: import('./images.ts').ToolOutputBlock[]
  isError?: boolean
  durationMs?: number
  status: 'pending' | 'running' | 'done' | 'error'
}

/** Indexed within one assistant step. Execution events update calls by ID. */
export type ReplyBlock =
  | {
      type: 'text' | 'thinking'
      text: string
      index?: number
      commentary?: boolean
    }
  | { type: 'tool'; id: string; index?: number }
  | { type: 'image'; image: import('./images.ts').OutputImage; index: number }

export type UserImage =
  | { source: 'original' | 'retained'; name: string }
  | { source: 'draft'; name: string; preview: string }

export type UserImageRequest = {
  sessionId: string
  messageId: string
  index: number
  thumbnail?: true
}

export type Message = {
  images?: UserImage[]
  id: string
  runId?: string
  blocks?: ReplyBlock[]
  sessionId: string
  role: 'user' | 'assistant' | 'system'
  text: string
  createdAt: string
  /** Who wrote it in a Lark group; absent in a Local session. */
  senderName?: string
  /** True when the bot posted a prompt from this desktop app into Lark. */
  postedByApp?: boolean
  clientMessageId?: string
  /** Every persisted client token merged into this user message, in input order. */
  clientMessageIds?: string[]
  nativePart?: { runId: string; final: boolean; messageIds?: string[] }
  /** Persisted reasoning summary for assistant turns when recorded. */
  thinking?: string
  /** Persisted tool invocations rendered as collapsible rows. */
  tools?: MessageToolCall[]
  /** Persisted turn duration in milliseconds for completed external turns. */
  durationMs?: number
  /**
   * Persisted assistant message a Lark history row was delivered as, when the row carries a
   * delivery receipt. The live commit and the history row match on this ID, never on text.
   */
  sourceMessageId?: string
  /** Run that produced the linked assistant message. */
  sourceRunId?: string
}

/**
 * A group message from this app: the bot posts it in the group, signed with the
 * `Vela app` constant, so Lark records it as the bot's own message.
 */
export type LarkSubmit =
  | {
      chatId: string
      sessionId: string
      text: string
      attachments?: ComposerAttachment[]
      clientMessageId?: string
    }
  | {
      chatId: string
      newTopic: { title: string; engine?: EngineChoice }
      text: string
      attachments?: ComposerAttachment[]
      clientMessageId?: string
    }

export type { LocalSubmit } from './local-submit.ts'

export type SubmitReceipt = {
  /** `posted`: delivered/accepted. `uncertain`: it may be. `not-sent`: nothing was posted. */
  outcome: 'posted' | 'uncertain' | 'not-sent'
  sessionId?: string
  messageId?: string
  topic?: { rootId: string; threadId: string }
  /** Why a submission did not finish: a plain `posted` carries none. */
  error?: string
}

/** One model a provider offers, without anything that would name a key. */
type SettingsModel = {
  id: string
  contextWindow?: number
  reasoning?: boolean
}

type SettingsProvider = {
  name: string
  /** Where its credential comes from ('auth.json', 'OPENAI_API_KEY', …); absent when none is saved. */
  credential?: string
  /** Defined in config.json rather than built in. */
  custom: boolean
  models: SettingsModel[]
}

export {
  THEME_PREFERENCES,
  type ThemeAppearance,
  type ThemePreference,
  type ThemePresetId,
}

const CHAT_TEXT_SIZES = ['small', 'default', 'large', 'xl'] as const
export type ChatTextSize = (typeof CHAT_TEXT_SIZES)[number]

export function isChatTextSize(value: unknown): value is ChatTextSize {
  return CHAT_TEXT_SIZES.some((size) => size === value)
}

export type WindowBounds = {
  x: number
  y: number
  width: number
  height: number
}

export type DesktopPreferences = ThemeAppearance & {
  automaticUpdates?: boolean
  notificationsMuted?: boolean
  defaultDriver?: EngineId
  stopDaemonOnQuit: boolean
  chatTextSize: ChatTextSize
  zoomLevel?: number
  sidebarCollapsed?: boolean
  windowBounds?: WindowBounds
  pinnedWorkspaces?: string[]
  workspacePreferences?: Record<string, WorkspacePreference>
}

/** What the pages show of Vela's configuration. Keys never cross this boundary. */
export type SettingsState = ThemeAppearance & {
  /** Daemon log file path exposed by Core settings. */
  logPath?: string
  /** The user directory (VELA_DIR). */
  folder: string
  /** The files a model choice writes. */
  files: { config: string; auth: string }
  /** Whether the built-in Vela engine needs model setup. */
  setup: {
    required: boolean
    reason?: 'no-model' | 'missing-credential' | 'unknown-model'
    /** The provider that has no credential, for `missing-credential`. */
    provider?: string
  }
  /** The saved default model, `provider/id`. */
  model?: string
  defaultDriver?: EngineId
  notificationsMuted?: boolean
  thinkingLevel?: ThinkingLevel | 'max'
  stopDaemonOnQuit: boolean
  chatTextSize: ChatTextSize
  sidebarCollapsed?: boolean
  pinnedWorkspaces: string[]
  workspacePreferences: Record<string, WorkspacePreference>
  /** Verified home directory for formatting local paths in the renderer. */
  homeDir?: string
  /** Desktop application version, links, and runtime metadata. */
  appInfo?: AppInfo
  lark: {
    appId: string
    appSecretSaved: boolean
    chats: string[]
    envExpression: boolean
    enabled: boolean
    loaded: boolean
    startupError?: string
  }
  providers: SettingsProvider[]
}

export type LarkSetup =
  | { appId: string; appSecret?: string }
  | { removeChat: string }
  | { enabled: boolean }

export type ProviderApi =
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages'

export const THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
] as const

export type ThinkingLevel = (typeof THINKING_LEVELS)[number]

/** A provider and model to check and then save. */
export type ModelSetup = {
  provider: string
  model: string
  /** A new API key; absent keeps the saved one. */
  key?: string
  /** Absent keeps the saved default. */
  thinkingLevel?: ThinkingLevel
  /** A provider that config.json doesn't define yet; saved with this model. */
  custom?: { api: ProviderApi; baseUrl: string }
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
  | { type: 'settings'; value: SettingsState }
  | { type: 'open_settings'; section?: 'general' | 'about' }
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
  createSession(input: {
    projectId?: string | null
    name?: string
    cwd?: string
    driver?: string
    model?: string | null
    thinkingLevel?: string | null
    environment?: string
  }): Promise<Session>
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
  projects(): Promise<Project[]>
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
  readUserImage(input: UserImageRequest): Promise<string | undefined>
  readOutputImage(
    input: import('./images.ts').ReadOutputImageInput,
  ): Promise<string | undefined>
  loadExternalImage(url: string): Promise<string>
  /** Resolves the OS path of a dropped File object when available in Electron. */
  getDroppedFilePath?(file: File): string | undefined
  /** Unified session history (`after`/`cursor` forward, `recent`/`before` backward). */
  messages(input: {
    sessionId: string
    after?: string
    cursor?: string
    before?: string
    recent?: boolean
    limit?: number
  }): Promise<{ messages: Message[]; nextCursor?: string; prevCursor?: string }>
  /** Opens the enabled group in Lark. A topic has no documented deep link. */
  openLarkChat(chatId: string): Promise<void>
  openMessageLink(url: string): Promise<void>
  copyMessageCode(text: string): Promise<void>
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
  herdr: import('./herdr.ts').HerdrBridge<Message>
  workspaceInspector: import('./workspace-inspector.ts').WorkspaceInspectorBridge
  onEvent(listener: (event: Event) => void): () => void
}

/** IPC channels carry only the fixed methods above, never arbitrary SDK access. */
export const REQUEST = 'vela:request'
export const EVENT = 'vela:event'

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
  | {
      method: 'createSession'
      input: {
        projectId?: string | null
        name?: string
        cwd?: string
        driver?: string
        model?: string | null
        thinkingLevel?: string | null
        environment?: string
      }
    }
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
  | {
      method: 'readImage'
      input: UserImageRequest | import('./images.ts').ReadOutputImageInput
    }
  | { method: 'loadExternalImage'; url: string }
  | {
      method: 'messages'
      input: {
        sessionId: string
        after?: string
        cursor?: string
        before?: string
        recent?: boolean
        limit?: number
      }
    }
  | { method: 'openLarkChat'; chatId: string }
  | { method: 'openMessageLink'; url: string }
  | { method: 'copyMessageCode'; text: string }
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
