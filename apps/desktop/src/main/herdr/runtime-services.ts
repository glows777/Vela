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
  HerdrRunInput,
  HerdrSettings,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import type { MdxPreviewRenderer } from '../../shared/intelligent-ui/mdx-preview.ts'
import { HerdrArchiveService } from './archive-service.ts'
import { createHerdrAssistantImageReader } from './assistant-images.ts'
import type { HerdrAttachRegistry } from './attach-registry.ts'
import { createHerdrAttachmentImageReader } from './attachment-images.ts'
import type { LocalVelaCandidatesLister } from './binding.ts'
import type { LocalVelaSessionForker } from './branch.ts'
import type { HerdrAgyStatusArbitrator } from './chat-busy.ts'
import { HerdrCheckpointStore } from './checkpoints.ts'
import type { HerdrClient, HerdrClientOptions } from './client.ts'
import type { HerdrClientPresence } from './client-presence.ts'
import type { HerdrDisconnectedService } from './disconnected-service.ts'
import type { HerdrDispatchExtras } from './dispatch-types.ts'
import type { ImageResizer } from './image-cache.ts'
import {
  createHerdrIntelligenceServices,
  type HerdrIntelligenceService,
} from './intelligence-wiring.ts'
import type { SeenTracker } from './labels.ts'
import { launchHerdrTerminal } from './launch.ts'
import type { HerdrLiveInteractionService } from './live-interaction.ts'
import { HerdrModelControlService } from './model-service.ts'
import type {
  HerdrNotificationController,
  HerdrNotificationControllerOptions,
} from './notifications.ts'
import type { HerdrOngoingService } from './ongoing-service.ts'
import type { HerdrPermissionService } from './permission-service.ts'
import { loadHerdrSettings, saveHerdrSettings } from './preferences.ts'
import type { HerdrProjectTerminalReplacer } from './project-relaunch.ts'
import { runWithPtyReclamation } from './pty-headroom.ts'
import { HerdrQueueService } from './queue-service.ts'
import type { HerdrRewindService } from './rewind.ts'
import { wireHerdrRuntimeLifecycle } from './runtime-lifecycle-wiring.ts'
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
import {
  createHerdrLifecycleServices,
  createHerdrNotificationController,
} from './snooze-wiring.ts'
import type { HerdrActiveSubagentsService } from './subagent-active-service.ts'
import { HerdrSubagentTranscriptService } from './subagent-transcript.ts'
import {
  createManagedTerminalLifecycle,
  type ManagedTerminalLifecycle,
} from './terminal-lifecycle/index.ts'
import { HerdrTranscriptSearchService } from './transcript-search.ts'
import {
  HerdrTranscriptService,
  type HerdrTranscriptServiceOptions,
  type VelaMessagesFetcher,
} from './transcript-service.ts'
import { createClientIO } from './transcript-watch.ts'
import {
  extractLatestAssistantErrorCandidate,
  type HerdrTransportRetryService,
  type TransportRetryDeps,
} from './transport-retry.ts'
import { GitWorktreeService } from './worktree-service.ts'
import type { ManagedTrustPolicy } from './worktree-trust.ts'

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
  resizeAttachmentImage?: ImageResizer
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
  readonly rewindService: HerdrRewindService
  readonly terminalLifecycle: ManagedTerminalLifecycle
  readonly sleepService: HerdrSleepService
  readonly snoozeService: HerdrSnoozeService
  readonly ongoingService: HerdrOngoingService
  readonly activeSubagentsService: HerdrActiveSubagentsService
  readonly agyStatusArbitrator: HerdrAgyStatusArbitrator
  readonly liveInteractionService: HerdrLiveInteractionService
  readonly disconnectedService: HerdrDisconnectedService
  readonly transportRetryService: HerdrTransportRetryService
  readonly scheduledSendService: HerdrScheduledSendService
  readonly archiveService: HerdrArchiveService
  readonly transcriptSearchService: HerdrTranscriptSearchService
  readonly permissionService: HerdrPermissionService
  readonly worktreeService: GitWorktreeService
  readonly notificationController?: HerdrNotificationController
  readonly dispatchExtras: HerdrDispatchExtras
  setProjectTerminalReplacer(
    replacer: HerdrProjectTerminalReplacer | null,
  ): void
  getSettings(): HerdrSettings
  saveSettings(patch: Partial<HerdrSettings>): HerdrSettings
  rememberTranscriptMeta(state: HerdrTranscriptState<Message>): void
  syncNotificationActiveTerminals(): void
  dispose(): void
}

export function createHerdrRuntimeServices(params: {
  client: HerdrClient
  seenTracker: SeenTracker<HerdrTerminal>
  registry: HerdrAttachRegistry
  presence: HerdrClientPresence
  options?: HerdrClientOptions
  extras?: HerdrRuntimeExtras
  watchTranscript: (
    clientId: number,
    address: string,
  ) => Promise<HerdrTranscriptState<Message>>
  unwatchTranscript: (clientId: number, address: string) => void
  unwatchAddress: (address: string) => void
}): HerdrRuntimeServices {
  const {
    client,
    seenTracker,
    registry,
    presence,
    options,
    extras,
    watchTranscript,
    unwatchTranscript,
    unwatchAddress,
  } = params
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
  let sleepService!: HerdrSleepService
  let notificationController: HerdrNotificationController | undefined
  const syncNotificationActiveTerminals = () => {
    notificationController?.setActiveTerminals(presence.activeTerminals())
  }
  const withPtyReclamation = <T>(action: () => Promise<T>): Promise<T> =>
    runWithPtyReclamation(action, {
      reclaimForLaunch: (need, reason) =>
        sleepService.reclaimIdleSleepingPtys(need, reason),
      readUsage: extras?.sleepOptions?.readPtyUsage,
      locale: extras?.notifications?.getLocale,
    })
  const launchTerminalWithReclamation = (
    input: HerdrRunInput,
    extra?: { managedTrustPolicy?: ManagedTrustPolicy },
  ): Promise<HerdrTerminal> =>
    withPtyReclamation(() =>
      launchHerdrTerminal(client, input, {
        ...launchOptions,
        ...(extra?.managedTrustPolicy
          ? { managedTrustPolicy: extra.managedTrustPolicy }
          : {}),
      }),
    )
  const handleRelaunched = (oldAddress: string, newAddress: string) => {
    const res = presence.handleRelaunched(oldAddress, newAddress)
    if (res.activeChanged) syncNotificationActiveTerminals()
    if (res.wasViewed) extras?.notifications?.onNavigateTerminal?.(newAddress)
  }
  const terminalLifecycle = createManagedTerminalLifecycle({
    client,
    launchTerminal: launchTerminalWithReclamation,
    onRelaunched: handleRelaunched,
  })
  const sessionTitleService = new HerdrSessionTitleService({
    client,
    lifecycle: terminalLifecycle,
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
    home: options?.home,
    env: options?.env,
  })
  const slashCommandService = new HerdrSlashCommandService({
    homeDir: options?.home,
  })
  const queueService = new HerdrQueueService({
    client,
    lifecycle: terminalLifecycle,
    bindings: transcriptService,
    notifySent,
    homeDir: extras?.transcriptOptions?.homeDir ?? options?.home,
    env: options?.env,
  })
  const checkpointBaseDir = extras?.userDataDir
    ? join(extras.userDataDir, 'herdr-checkpoints')
    : join(tmpdir(), 'vela-herdr-checkpoints')
  const checkpointStore = new HerdrCheckpointStore({
    baseDir: checkpointBaseDir,
    machineExec: (execOpts) => client.machineExec(execOpts),
  })
  const withPromptSend = <T>(
    addr: string,
    wire: string,
    fn: () => Promise<T>,
  ) => queueService.withPromptSend(addr, wire, fn)
  const scheduledSendService = new HerdrScheduledSendService({
    client,
    lifecycle: terminalLifecycle,
    userDataDir: extras?.userDataDir,
    notifySent,
    withPromptSend,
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
    catalogOptions: { listLocalVelaModels: extras?.listLocalVelaModels },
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
    velaAgentDir: extras?.velaAgentDir,
    env: options?.env,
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

  const lifecycleServices = createHerdrLifecycleServices({
    client,
    terminalLifecycle,
    registry,
    presence,
    transcriptService,
    queueService,
    checkpointStore,
    getCachedTranscriptMeta: (address) =>
      transcriptMetaCache.get(address) ?? null,
    fetchVelaMessages: extras?.fetchVelaMessages,
    forkLocalVelaSession: extras?.forkLocalVelaSession,
    resolveActiveBinding,
    notifySent,
    readLatestAssistantText,
    getSettings,
    launchOptions,
    withPtyReclamation,
    launchTerminalWithReclamation,
    handleRelaunched,
    sleepOptions: extras?.sleepOptions,
    retryOptions: extras?.retryOptions,
    userDataDir: extras?.userDataDir,
    homeDir: options?.home,
    transcriptHomeDir: extras?.transcriptOptions?.homeDir,
    agyDataDir,
    env: options?.env,
    velaAgentDir: extras?.velaAgentDir,
  })
  sleepService = lifecycleServices.sleepService
  const {
    ongoingService,
    activeSubagentsService,
    agyStatusArbitrator,
    snoozeService,
    disconnectedService,
    permissionService,
    rewindService,
    branchService,
    transportRetryService,
  } = lifecycleServices

  notificationController = createHerdrNotificationController({
    client,
    terminalLifecycle,
    transcriptService,
    renderMdxPreview: extras?.renderMdxPreview,
    notifications: extras?.notifications,
    getSettings,
    snoozeService,
    activeSubagentsService,
    agyStatusArbitrator,
  })

  const { liveInteractionService, dispatchExtras, dispose } =
    wireHerdrRuntimeLifecycle({
      client,
      terminalLifecycle,
      registry,
      seenTracker,
      presence,
      transcriptMetaCache,
      transcriptService,
      sideChatService,
      checkpointStore,
      modelControlService,
      slashCommandService,
      queueService,
      rewindService,
      branchService,
      sleepService,
      snoozeService,
      ongoingService,
      activeSubagentsService,
      agyStatusArbitrator,
      disconnectedService,
      transportRetryService,
      scheduledSendService,
      sessionTitleService,
      intelligenceService,
      archiveService,
      subagentTranscriptService,
      transcriptSearchService,
      permissionService,
      worktreeService,
      attachmentImageReader,
      assistantImageReader,
      launchOptions,
      notificationController,
      watchTranscript,
      unwatchTranscript,
      unwatchAddress,
      getSettings,
      saveSettings,
      launchTerminal: launchTerminalWithReclamation,
      withPtyReclamation,
      handleRelaunched,
      syncNotificationActiveTerminals,
    })

  return {
    sessionTitleService,
    transcriptService,
    intelligenceService,
    sideChatService,
    queueService,
    rewindService,
    terminalLifecycle,
    sleepService,
    ongoingService,
    activeSubagentsService,
    agyStatusArbitrator,
    liveInteractionService,
    disconnectedService,
    transportRetryService,
    scheduledSendService,
    snoozeService,
    archiveService,
    transcriptSearchService,
    permissionService,
    worktreeService,
    notificationController,
    dispatchExtras,
    setProjectTerminalReplacer(replacer) {
      terminalLifecycle.setLegacyProjectReplacer(replacer)
    },
    getSettings,
    saveSettings,
    rememberTranscriptMeta,
    syncNotificationActiveTerminals,
    dispose,
  }
}
