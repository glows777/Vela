/**
 * Subdomain service assembly for `HerdrRuntime` (transcript, model, queue,
 * rewind/branch, sleep/retry, notifications, archive, search, permissions,
 * and worktree services). Kept strictly free of `electron` imports.
 */

import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrModelChoice,
  HerdrSettings,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import type { MdxPreviewRenderer } from '../../shared/intelligent-ui/mdx-preview.ts'
import { extractLatestAssistantPreviewAsync } from '../notification-hud-model.ts'
import { isGenericApprovalTitle } from './approval-parser.ts'
import { getHerdrApproval } from './approval-service.ts'
import { readPendingApprovalToolCalls } from './approval-subagent-calls.ts'
import { HerdrArchiveService } from './archive-service.ts'
import { createHerdrAssistantImageReader } from './assistant-images.ts'
import type { HerdrAttachRegistry } from './attach-registry.ts'
import { createHerdrAttachmentImageReader } from './attachment-images.ts'
import type { LocalVelaCandidatesLister } from './binding.ts'
import {
  createHerdrBranchService,
  type LocalVelaSessionForker,
} from './branch.ts'
import { HerdrCheckpointStore } from './checkpoints.ts'
import type { HerdrClient, HerdrClientOptions } from './client.ts'
import type { HerdrClientPresence } from './client-presence.ts'
import { deliverTerminalPrompt } from './commands.ts'
import type { HerdrDispatchExtras } from './dispatch-types.ts'
import {
  createHerdrIntelligenceServices,
  type HerdrIntelligenceService,
} from './intelligence-wiring.ts'
import { HerdrModelControlService } from './model-service.ts'
import {
  HerdrNotificationController,
  type HerdrNotificationControllerOptions,
} from './notifications.ts'
import type { HerdrOngoingService } from './ongoing-service.ts'
import { HerdrPermissionService } from './permission-service.ts'
import { loadHerdrSettings, saveHerdrSettings } from './preferences.ts'
import { HerdrQueueService } from './queue-service.ts'
import { HerdrRewindService } from './rewind.ts'
import { HerdrScheduledSendService } from './scheduled-send.ts'
import {
  HerdrSessionTitleService,
  type VelaSessionTitleFetcher,
} from './session-titles.ts'
import { HerdrSideChatService } from './side-chat.ts'
import { formatVelaTranscriptSummary } from './side-chat-vela.ts'
import { HerdrSlashCommandService } from './slash-commands.ts'
import type {
  HerdrSleepService,
  HerdrSleepServiceOptions,
} from './sleep-service.ts'
import type { HerdrSnoozeService } from './snooze-service.ts'
import { createHerdrLifecycleServices } from './snooze-wiring.ts'
import type { HerdrActiveSubagentsService } from './subagent-active-service.ts'
import { HerdrSubagentTranscriptService } from './subagent-transcript.ts'
import { HerdrTranscriptSearchService } from './transcript-search.ts'
import {
  HerdrTranscriptService,
  type HerdrTranscriptServiceOptions,
  type VelaMessagesFetcher,
} from './transcript-service.ts'
import { createClientIO } from './transcript-watch.ts'
import {
  extractLatestAssistantErrorCandidate,
  HerdrTransportRetryService,
  type TransportRetryDeps,
} from './transport-retry.ts'
import { GitWorktreeService } from './worktree-service.ts'

type HerdrRuntimeNotificationOptions = Omit<
  HerdrNotificationControllerOptions,
  'getSettings' | 'isDedupEnabled'
>

type HerdrRuntimeTranscriptOptions = Omit<
  HerdrTranscriptServiceOptions,
  | 'client'
  | 'fetchVelaMessages'
  | 'listLocalVelaCandidates'
  | 'onBindingResolved'
  | 'getSessionTitle'
>

export type HerdrRuntimeExtras = {
  fetchVelaMessages?: VelaMessagesFetcher
  fetchVelaSessionTitle?: VelaSessionTitleFetcher
  listVelaCandidates?: LocalVelaCandidatesLister
  listLocalVelaModels?: () => Promise<HerdrModelChoice[]>
  deleteLocalVelaSideSession?: (
    id: string,
    parentSessionId: string,
  ) => Promise<boolean>
  forkLocalVelaSession?: LocalVelaSessionForker
  velaAgentDir?: string
  userDataDir?: string
  resizeAttachmentImage?: (bytes: Buffer, maxEdge: number) => string | undefined
  renderMdxPreview?: MdxPreviewRenderer
  notifications?: HerdrRuntimeNotificationOptions
  transcriptOptions?: HerdrRuntimeTranscriptOptions
  sleepOptions?: Partial<
    Pick<
      HerdrSleepServiceOptions,
      | 'sweepIntervalMs'
      | 'restIdleMs'
      | 'restRecheckMs'
      | 'restStaticWaitMs'
      | 'quitGraceMs'
      | 'wakeReadyTimeoutMs'
      | 'pollMs'
      | 'psRunner'
      | 'readPtyUsage'
      | 'killProcessGroup'
    >
  >
  retryOptions?: Partial<Pick<TransportRetryDeps, 'delaysMs' | 'retryPrompt'>>
}

export type HerdrRuntimeServices = {
  readonly sessionTitleService: HerdrSessionTitleService
  readonly transcriptService: HerdrTranscriptService
  readonly intelligenceService: HerdrIntelligenceService
  readonly sideChatService: HerdrSideChatService
  readonly queueService: HerdrQueueService
  readonly checkpointStore: HerdrCheckpointStore
  readonly sleepService: HerdrSleepService
  readonly snoozeService: HerdrSnoozeService
  readonly ongoingService: HerdrOngoingService
  readonly activeSubagentsService: HerdrActiveSubagentsService
  readonly transportRetryService: HerdrTransportRetryService
  readonly scheduledSendService: HerdrScheduledSendService
  readonly archiveService: HerdrArchiveService
  readonly transcriptSearchService: HerdrTranscriptSearchService
  readonly permissionService: HerdrPermissionService
  readonly worktreeService: GitWorktreeService
  readonly notificationController?: HerdrNotificationController
  readonly dispatchExtras: HerdrDispatchExtras
  getSettings(): HerdrSettings
  saveSettings(patch: Partial<HerdrSettings>): HerdrSettings
  rememberTranscriptMeta(state: HerdrTranscriptState<Message>): void
  forgetTranscriptMeta(address: string): void
  syncNotificationActiveTerminals(): void
  dispose(): void
}

export function createHerdrRuntimeServices(params: {
  client: HerdrClient
  registry: HerdrAttachRegistry
  presence: HerdrClientPresence
  options?: HerdrClientOptions
  extras?: HerdrRuntimeExtras
  watchTranscript: (
    clientId: number,
    address: string,
  ) => Promise<HerdrTranscriptState<Message>>
  unwatchTranscript: (clientId: number, address: string) => void
}): HerdrRuntimeServices {
  const {
    client,
    registry,
    presence,
    options,
    extras,
    watchTranscript,
    unwatchTranscript,
  } = params

  const sessionTitleService = new HerdrSessionTitleService({
    client,
    fetchVelaSessionTitle: extras?.fetchVelaSessionTitle,
    homeDir: options?.home,
  })
  const transcriptService = new HerdrTranscriptService({
    ...extras?.transcriptOptions,
    client,
    fetchVelaMessages: extras?.fetchVelaMessages,
    listLocalVelaCandidates: extras?.listVelaCandidates,
    homeDir: extras?.transcriptOptions?.homeDir ?? options?.home,
    onBindingResolved: (terminal, binding) => {
      sessionTitleService.notifyBinding(terminal, binding)
    },
    getSessionTitle: (address) => sessionTitleService.getTitle(address),
  })
  const resolveActiveBinding = (address: string) =>
    transcriptService.resolveActiveBinding(address)
  const notifySent = (address: string) => transcriptService.notifySent(address)
  const readLatestAssistantText = async (address: string) => {
    const state = await transcriptService.getTranscript(address, false, true)
    return extractLatestAssistantErrorCandidate(state.messages)
  }
  const sideChatService = new HerdrSideChatService({
    client,
    resolveActiveBinding,
    velaAgentDir: extras?.velaAgentDir,
    deleteLocalVelaSideSession: extras?.deleteLocalVelaSideSession,
    readTranscriptSummary: async (address) => {
      const state = await transcriptService.getTranscript(address, false, false)
      return formatVelaTranscriptSummary(state.messages)
    },
    userDataDir: extras?.userDataDir,
  })
  const intelligenceService = createHerdrIntelligenceServices({
    client,
    transcriptService,
    agentDir: extras?.velaAgentDir,
    userDataDir: extras?.userDataDir,
  })
  const slashCommandService = new HerdrSlashCommandService({
    homeDir: options?.home,
  })
  const queueService = new HerdrQueueService({ client, notifySent })
  const checkpointBaseDir = extras?.userDataDir
    ? join(extras.userDataDir, 'herdr-checkpoints')
    : join(tmpdir(), 'vela-herdr-checkpoints')
  const rewindBackupDir = extras?.userDataDir
    ? join(extras.userDataDir, 'herdr-rewind-backups')
    : join(tmpdir(), 'vela-herdr-rewind-backups')
  const checkpointStore = new HerdrCheckpointStore({
    baseDir: checkpointBaseDir,
  })
  const worktreeService = new GitWorktreeService({
    machineExec: (execOpts) => client.machineExec(execOpts),
    home: options?.home,
    env: options?.env,
    userDataDir: extras?.userDataDir,
  })
  const launchOptions = {
    home: options?.home,
    env: options?.env,
    worktreeService,
  }
  const scheduledSendService = new HerdrScheduledSendService({
    client,
    userDataDir: extras?.userDataDir,
    notifySent,
  })
  const attachmentImageReader = createHerdrAttachmentImageReader({
    client,
    home: options?.home,
    env: options?.env,
    resizeImage: extras?.resizeAttachmentImage,
  })
  const assistantImageReader = createHerdrAssistantImageReader({
    client,
    resolveActiveBinding,
    home: options?.home,
    env: options?.env,
    resizeImage: extras?.resizeAttachmentImage,
  })
  const modelControlService = new HerdrModelControlService({
    client,
    catalogOptions: {
      listLocalVelaModels: extras?.listLocalVelaModels,
    },
    readTranscriptMeta: async (address, opts) => {
      const state = await transcriptService.getTranscript(
        address,
        false,
        opts?.fresh ?? false,
      )
      return {
        model: state.model,
        effort: state.effort,
        permissionMode: state.permissionMode,
      }
    },
  })
  void sideChatService.sweepStale('local').catch(() => {})

  let settings: HerdrSettings = loadHerdrSettings(extras?.userDataDir)
  const getSettings = (): HerdrSettings => settings
  const saveSettings = (patch: Partial<HerdrSettings>): HerdrSettings => {
    settings = saveHerdrSettings(patch, extras?.userDataDir)
    return settings
  }

  const archiveService = new HerdrArchiveService({
    client,
    transcriptService,
    fetchVelaMessages: extras?.fetchVelaMessages,
    getSettings,
    launchOptions,
    userDataDir: extras?.userDataDir,
    homeDir: extras?.transcriptOptions?.homeDir ?? options?.home,
    agyDataDir: extras?.transcriptOptions?.agyDataDir,
    io: extras?.transcriptOptions?.io,
  })
  const transcriptHomeDir =
    extras?.transcriptOptions?.homeDir ?? options?.home ?? homedir()
  const agyDataDir =
    extras?.transcriptOptions?.agyDataDir ??
    process.env.ANTIGRAVITY_APP_DATA_DIR
  const sharedTranscriptIo =
    extras?.transcriptOptions?.io ??
    createClientIO(client, transcriptHomeDir, agyDataDir)
  const subagentTranscriptService = new HerdrSubagentTranscriptService({
    io: sharedTranscriptIo,
    resolveLiveTarget: async (address) => {
      const resolved = await resolveActiveBinding(address)
      if (!resolved) return null
      return {
        engine: resolved.binding.engine,
        binding: resolved.binding,
        machine: resolved.terminal.machine,
        cwd: resolved.terminal.foreground?.cwd || resolved.terminal.cwd,
        isArchived: false,
      }
    },
    resolveArchivedTarget: (archiveId) =>
      archiveService.resolveArchivedSubagentTarget(archiveId),
  })
  const transcriptMetaCache = new Map<
    string,
    { permissionMode?: string; messageCount: number }
  >()
  const rememberTranscriptMeta = (
    state: HerdrTranscriptState<Message>,
  ): void => {
    transcriptMetaCache.set(state.terminal, {
      ...(state.permissionMode ? { permissionMode: state.permissionMode } : {}),
      messageCount: state.messages.length,
    })
  }
  const transcriptSearchService = new HerdrTranscriptSearchService({
    client,
    resolveActiveBinding,
    getCachedBinding: (address) => transcriptService.getCachedBinding(address),
    getTranscript: (address, watch) =>
      transcriptService.getTranscript(address, watch),
    homeDir: extras?.transcriptOptions?.homeDir ?? options?.home,
    agyDataDir: extras?.transcriptOptions?.agyDataDir,
    io: extras?.transcriptOptions?.io,
  })
  const permissionService = new HerdrPermissionService({
    client,
    resolveActiveBinding,
    getCachedTranscriptMeta: (address) =>
      transcriptMetaCache.get(address) ?? null,
    getSettings,
    launchOptions: { home: options?.home, env: options?.env },
  })
  const rewindService = new HerdrRewindService({
    client,
    checkpoints: checkpointStore,
    transcriptService,
    fetchVelaMessages: extras?.fetchVelaMessages,
    forkLocalVelaSession: extras?.forkLocalVelaSession,
    getSettings,
    launchOptions,
    homeDir: options?.home,
    backupDir: rewindBackupDir,
    env: options?.env,
  })
  const branchService = createHerdrBranchService({
    client,
    transcriptService,
    fetchVelaMessages: extras?.fetchVelaMessages,
    forkLocalVelaSession: extras?.forkLocalVelaSession,
    getSettings,
    launchOptions,
    homeDir: options?.home,
  })

  const resolveNotificationPreview: NonNullable<
    HerdrNotificationControllerOptions['resolvePreview']
  > = async (terminal, alertState) => {
    if (alertState === 'done') {
      const state = await transcriptService.getTranscript(
        terminal.address,
        false,
        true,
      )
      return extractLatestAssistantPreviewAsync(
        state.messages,
        extras?.renderMdxPreview,
      )
    }
    if (alertState === 'blocked') {
      const approval = await getHerdrApproval(client, terminal.address, {
        readPendingCalls: (address) =>
          readPendingApprovalToolCalls(transcriptService, address),
      })
      if (!approval) return undefined
      const parsedTitle = approval.parsed.title.trim()
      if (parsedTitle && !isGenericApprovalTitle(parsedTitle))
        return parsedTitle
      return terminal.status?.msg?.trim() || parsedTitle || undefined
    }
    return undefined
  }

  let notificationController: HerdrNotificationController | undefined
  const syncNotificationActiveTerminals = () => {
    notificationController?.setActiveTerminals(presence.activeTerminals())
  }
  const {
    sleepService,
    ongoingService,
    activeSubagentsService,
    snoozeService,
    withPtyReclamation,
    launchTerminalWithReclamation,
  } = createHerdrLifecycleServices({
    client,
    registry,
    presence,
    transcriptService,
    queueService,
    resolveActiveBinding,
    notifySent,
    readLatestAssistantText,
    getSettings,
    launchOptions,
    onSnoozed: (address) => notificationController?.dismissTerminal(address),
    onSyncNotificationActiveTerminals: syncNotificationActiveTerminals,
    onNavigateTerminal: extras?.notifications?.onNavigateTerminal,
    getNotificationLocale: extras?.notifications?.getLocale,
    sleepOptions: extras?.sleepOptions,
    userDataDir: extras?.userDataDir,
    homeDir: options?.home,
    transcriptHomeDir: extras?.transcriptOptions?.homeDir,
    agyDataDir,
    env: options?.env,
    velaAgentDir: extras?.velaAgentDir,
  })

  notificationController = extras?.notifications
    ? new HerdrNotificationController({
        resolvePreview: resolveNotificationPreview,
        ...extras.notifications,
        isDedupEnabled: () => settings.suppressWhenHerdrFrontmost,
        isTerminalSnoozed: (address) => snoozeService.isSnoozed(address),
        awaitSnoozeCheck: (address) =>
          snoozeService.awaitPendingEvaluation(address),
        isTerminalActiveSubagents: (address) =>
          activeSubagentsService.hasActiveSubagents(address),
        awaitActiveSubagentsCheck: (address) =>
          activeSubagentsService.checkHasActiveSubagentsFresh(address),
        getSettings,
      })
    : undefined

  const transportRetryService = new HerdrTransportRetryService({
    getSnapshot: () => client.getSnapshot(),
    setTransportRetries: (next) => client.setTransportRetries(next),
    isEnabled: () => settings.autoRetryTransport !== false,
    readLatestAssistantText,
    deliverRetryPrompt: async (address, prompt) => {
      const target = await sleepService.ensureAwakeForSend(address)
      await deliverTerminalPrompt(client, target, prompt)
      notifySent(target)
    },
    ...extras?.retryOptions,
  })

  const dispatchExtras: HerdrDispatchExtras = {
    setActiveTerminal: (address, senderId) => {
      presence.setActiveTerminal(senderId, address)
      syncNotificationActiveTerminals()
    },
    setDraftTerminals: (terminals, senderId) => {
      presence.setDraftTerminals(senderId, terminals)
    },
    watchTranscript,
    unwatchTranscript,
    getSettings,
    saveSettings,
    sideChatService,
    intelligenceService,
    modelControlService,
    slashCommandService,
    queueService,
    rewindService,
    branchService,
    scheduledSendService,
    archiveService,
    subagentTranscriptService,
    transcriptSearchService,
    permissionService,
    worktreeService,
    attachmentImageReader,
    assistantImageReader,
    launchOptions,
    sleepService,
    snoozeService,
    transportRetryService,
    launchTerminal: launchTerminalWithReclamation,
    withPtyReclamation,
  }

  return {
    sessionTitleService,
    transcriptService,
    intelligenceService,
    sideChatService,
    queueService,
    checkpointStore,
    sleepService,
    ongoingService,
    activeSubagentsService,
    transportRetryService,
    scheduledSendService,
    snoozeService,
    archiveService,
    transcriptSearchService,
    permissionService,
    worktreeService,
    notificationController,
    dispatchExtras,
    getSettings,
    saveSettings,
    rememberTranscriptMeta,
    forgetTranscriptMeta: (address) => {
      transcriptMetaCache.delete(address)
    },
    syncNotificationActiveTerminals,
    dispose() {
      sleepService.dispose()
      snoozeService.dispose()
      ongoingService.dispose()
      activeSubagentsService.dispose()
      transportRetryService.dispose()
      notificationController?.dispose()
      modelControlService.dispose()
      slashCommandService.clear()
      queueService.dispose()
      scheduledSendService.dispose()
      archiveService.dispose()
      transcriptSearchService.dispose()
      permissionService.dispose()
      worktreeService.dispose()
      transcriptMetaCache.clear()
      attachmentImageReader.clear()
      assistantImageReader.clear()
      sideChatService.dispose()
      intelligenceService.dispose()
      sessionTitleService.dispose()
      transcriptService.dispose()
    },
  }
}
