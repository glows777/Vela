/**
 * Subdomain wiring for Herdr session lifecycle & relaunch guards: idle
 * Auto-Sleep, rate-limit Snoozed auto-resume, `/goal`/`/loop` ongoing work
 * awareness, permission switching, rewind/branch, and PTY headroom reclamation.
 * Keeps `runtime-services.ts` concise and Electron-free.
 */

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  HerdrRunInput,
  HerdrSettings,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { DEFAULT_AUTO_SLEEP_MINUTES } from '../../shared/herdr-ops.ts'
import type { SupportedLocale } from '../../shared/i18n/index.ts'
import type { MdxPreviewRenderer } from '../../shared/intelligent-ui/mdx-preview.ts'
import { extractLatestAssistantPreviewAsync } from '../notification-hud-model.ts'
import { isGenericApprovalTitle } from './approval-parser.ts'
import { getHerdrApproval } from './approval-service.ts'
import { readPendingApprovalToolCalls } from './approval-subagent-calls.ts'
import type { HerdrAttachRegistry } from './attach-registry.ts'
import {
  createHerdrBranchService,
  type LocalVelaSessionForker,
} from './branch.ts'
import { HerdrAgyStatusArbitrator } from './chat-busy.ts'
import type { HerdrCheckpointStore } from './checkpoints.ts'
import type { HerdrClient } from './client.ts'
import type { HerdrClientPresence } from './client-presence.ts'
import { deliverTerminalPrompt } from './commands.ts'
import { HerdrDisconnectedService } from './disconnected-service.ts'
import { type HerdrLaunchOptions, launchHerdrTerminal } from './launch.ts'
import {
  HerdrNotificationController,
  type HerdrNotificationControllerOptions,
} from './notifications.ts'
import { HerdrOngoingService } from './ongoing-service.ts'
import type { SessionBinding } from './parsers/types.ts'
import { HerdrPermissionService } from './permission-service.ts'
import type { HerdrProjectTerminalReplacer } from './project-relaunch.ts'
import { runWithPtyReclamation } from './pty-headroom.ts'
import type { HerdrQueueService } from './queue-service.ts'
import { resumeHerdrTerminal } from './resume-terminal.ts'
import { HerdrRewindService } from './rewind.ts'
import { closeMention, shouldCloseMentionForAddress } from './slash-commands.ts'
import {
  HerdrSleepService,
  type HerdrSleepServiceOptions,
} from './sleep-service.ts'
import { HerdrSnoozeService } from './snooze-service.ts'
import { HerdrActiveSubagentsService } from './subagent-active-service.ts'
import type {
  HerdrTranscriptService,
  VelaMessagesFetcher,
} from './transcript-service.ts'
import {
  HerdrTransportRetryService,
  type TransportRetryDeps,
} from './transport-retry.ts'
import {
  applyManagedDirectoryTrustToArgv,
  type ManagedTrustPolicy,
} from './worktree-trust.ts'

export function createHerdrLifecycleServices(params: {
  client: HerdrClient
  registry: HerdrAttachRegistry
  presence: HerdrClientPresence
  transcriptService: HerdrTranscriptService
  queueService: HerdrQueueService
  checkpointStore: HerdrCheckpointStore
  getCachedTranscriptMeta: (
    address: string,
  ) => { permissionMode?: string; messageCount: number } | null
  fetchVelaMessages?: VelaMessagesFetcher
  forkLocalVelaSession?: LocalVelaSessionForker
  resolveActiveBinding: (
    address: string,
  ) => Promise<{ binding: SessionBinding } | null>
  notifySent: (address: string) => void
  readLatestAssistantText: (address: string) => Promise<string | null>
  getSettings: () => HerdrSettings
  launchOptions: HerdrLaunchOptions
  replaceProjectTerminal?: HerdrProjectTerminalReplacer
  onSnoozed: (address: string) => void
  onSyncNotificationActiveTerminals: () => void
  onNavigateTerminal?: (address: string) => void
  getNotificationLocale?: () => SupportedLocale | undefined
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
  userDataDir?: string
  homeDir?: string
  transcriptHomeDir?: string
  agyDataDir?: string
  env?: NodeJS.ProcessEnv
  velaAgentDir?: string
}): {
  sleepService: HerdrSleepService
  ongoingService: HerdrOngoingService
  activeSubagentsService: HerdrActiveSubagentsService
  agyStatusArbitrator: HerdrAgyStatusArbitrator
  snoozeService: HerdrSnoozeService
  disconnectedService: HerdrDisconnectedService
  permissionService: HerdrPermissionService
  rewindService: HerdrRewindService
  branchService: ReturnType<typeof createHerdrBranchService>
  transportRetryService: HerdrTransportRetryService
  withPtyReclamation: <T>(action: () => Promise<T>) => Promise<T>
  launchTerminalWithReclamation: (
    input: HerdrRunInput,
    extra?: { managedTrustPolicy?: ManagedTrustPolicy },
  ) => Promise<HerdrTerminal>
  handleRelaunched: (oldAddress: string, newAddress: string) => void
} {
  const {
    client,
    registry,
    presence,
    transcriptService,
    queueService,
    checkpointStore,
    getCachedTranscriptMeta,
    fetchVelaMessages,
    forkLocalVelaSession,
    resolveActiveBinding,
    notifySent,
    readLatestAssistantText,
    getSettings,
    launchOptions,
    replaceProjectTerminal,
    onSnoozed,
    onSyncNotificationActiveTerminals,
    onNavigateTerminal,
    getNotificationLocale,
    sleepOptions,
    retryOptions,
    userDataDir,
    homeDir,
    transcriptHomeDir,
    agyDataDir,
    env,
    velaAgentDir,
  } = params

  const ongoingService = new HerdrOngoingService({
    client,
    resolveActiveBinding,
    getCachedBinding: (address) => transcriptService.getCachedBinding(address),
    homeDir: transcriptHomeDir ?? homeDir,
    env,
    velaAgentDir,
  })

  const activeSubagentsService = new HerdrActiveSubagentsService({
    client,
    resolveActiveBinding,
    getCachedBinding: (address) => transcriptService.getCachedBinding(address),
    homeDir: transcriptHomeDir ?? homeDir,
    agyDataDir,
    env,
  })

  const agyStatusArbitrator = new HerdrAgyStatusArbitrator({
    client,
    transcriptService,
  })

  let sleepService!: HerdrSleepService
  let disconnectedService!: HerdrDisconnectedService
  const withPtyReclamation = <T>(action: () => Promise<T>): Promise<T> =>
    runWithPtyReclamation(action, {
      reclaimForLaunch: (need, reason) =>
        sleepService.reclaimIdleSleepingPtys(need, reason),
      readUsage: sleepOptions?.readPtyUsage,
      locale: getNotificationLocale,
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
    if (res.activeChanged) onSyncNotificationActiveTerminals()
    if (res.wasViewed) onNavigateTerminal?.(newAddress)
  }

  const rewindBackupDir = userDataDir
    ? join(userDataDir, 'herdr-rewind-backups')
    : join(tmpdir(), 'vela-herdr-rewind-backups')
  const permissionService = new HerdrPermissionService({
    client,
    resolveActiveBinding,
    getCachedTranscriptMeta,
    getSettings,
    launchOptions,
    replaceProjectTerminal,
    onRelaunched: handleRelaunched,
  })
  const rewindService = new HerdrRewindService({
    client,
    checkpoints: checkpointStore,
    transcriptService,
    fetchVelaMessages,
    forkLocalVelaSession,
    getSettings,
    launchOptions,
    replaceProjectTerminal,
    onRelaunched: handleRelaunched,
    homeDir,
    backupDir: rewindBackupDir,
    env,
  })
  const branchService = createHerdrBranchService({
    client,
    transcriptService,
    fetchVelaMessages,
    forkLocalVelaSession,
    getSettings,
    launchOptions,
    homeDir,
  })

  const snoozeService = new HerdrSnoozeService({
    client,
    userDataDir,
    readLatestAssistantText,
    ensureAwakeForSend: (address) => sleepService.ensureAwakeForSend(address),
    reconnectDisconnectedTerminal: async (address) => {
      const res = await withPtyReclamation(() =>
        disconnectedService.reconnectDisconnected(address),
      )
      return res.reconnected ? res.terminal.address : null
    },
    resumeFinishedTerminal: async (address) => {
      const res = await withPtyReclamation(() =>
        resumeHerdrTerminal(client, address, {
          transcriptService,
          getSettings,
          launchOptions,
          replaceProjectTerminal,
          onRelaunched: handleRelaunched,
        }),
      )
      return res.resumed ? res.terminal.address : null
    },
    deliverPrompt: async (address, text) => {
      const wireText = shouldCloseMentionForAddress(client, address)
        ? closeMention(text)
        : text
      await queueService.withPromptSend(address, wireText, () =>
        deliverTerminalPrompt(client, address, wireText),
      )
    },
    notifySent,
    onSnoozed,
  })

  sleepService = new HerdrSleepService({
    client,
    launchTerminal: launchTerminalWithReclamation,
    prepareShellWakeArgv: launchOptions.worktreeService
      ?.prepareManagedDirectoryTrust
      ? (rec, resumeArgv) =>
          applyManagedDirectoryTrustToArgv({
            engine: rec.agent,
            machine: null,
            cwd: rec.cwd ?? undefined,
            argv: resumeArgv,
            home: launchOptions.home ?? homeDir,
            env: launchOptions.env,
            prepareTrust: (req) =>
              launchOptions.worktreeService!.prepareManagedDirectoryTrust!(req),
            resolveRepoRoot: launchOptions.worktreeService!
              .resolveManagedWorktreeRepoRoot
              ? (m, p) =>
                  launchOptions.worktreeService!
                    .resolveManagedWorktreeRepoRoot!(m, p)
              : undefined,
          })
      : undefined,
    resolveActiveBinding,
    markTerminalClosed: (address) =>
      transcriptService.markTerminalClosed(address),
    isViewed: (address) =>
      presence.isViewed(address, (a) => registry.hasActiveAttach(a)),
    hasDraftOrTyping: (address) =>
      registry.hasActiveAttach(address, true) || presence.hasGuiDraft(address),
    hasQueuedMessages: (address) =>
      Boolean(queueService.getQueuesSnapshot()[address]?.items.length),
    isOngoing: (address) => ongoingService.isOngoing(address),
    checkOngoingBeforeSleep: (address) =>
      ongoingService.checkIsOngoingFresh(address),
    hasActiveSubagents: (address) =>
      activeSubagentsService.hasActiveSubagents(address),
    checkActiveSubagentsBeforeSleep: (address) =>
      activeSubagentsService.checkHasActiveSubagentsFresh(address),
    isSnoozeWakeImminent: (address) => snoozeService.isWakeImminent(address),
    getAutoSleepMinutes: () =>
      getSettings().autoSleepMinutes ?? DEFAULT_AUTO_SLEEP_MINUTES,
    getInjectHostContext: () => getSettings().injectHostContext,
    onRelaunched: handleRelaunched,
    stateDir: userDataDir,
    homeDir,
    ...sleepOptions,
  })

  disconnectedService = new HerdrDisconnectedService({
    client,
    launchTerminal: launchTerminalWithReclamation,
    replaceProjectTerminal,
    resumeFinishedTerminal: (address) =>
      withPtyReclamation(() =>
        resumeHerdrTerminal(client, address, {
          transcriptService,
          getSettings,
          launchOptions,
          replaceProjectTerminal,
          onRelaunched: handleRelaunched,
        }),
      ),
    wakeSleepingTerminal: (address) => sleepService.wakeTerminal(address),
    isSleepingOrBusy: (address) => sleepService.isSleepingOrBusy(address),
    resolveActiveBinding,
    getCachedBinding: (address) => transcriptService.getCachedBinding(address),
    getSettings,
    onRelaunched: handleRelaunched,
    homeDir,
    psRunner: sleepOptions?.psRunner,
    pollMs: sleepOptions?.pollMs,
  })

  const transportRetryService = new HerdrTransportRetryService({
    getSnapshot: () => client.getSnapshot(),
    setTransportRetries: (next) => client.setTransportRetries(next),
    isEnabled: () => getSettings().autoRetryTransport !== false,
    readLatestAssistantText,
    deliverRetryPrompt: async (address, prompt) => {
      const target = await sleepService.ensureAwakeForSend(address)
      await queueService.withPromptSend(target, prompt, () =>
        deliverTerminalPrompt(client, target, prompt),
      )
      notifySent(target)
    },
    ...retryOptions,
  })

  return {
    sleepService,
    ongoingService,
    activeSubagentsService,
    agyStatusArbitrator,
    snoozeService,
    disconnectedService,
    permissionService,
    rewindService,
    branchService,
    transportRetryService,
    withPtyReclamation,
    launchTerminalWithReclamation,
    handleRelaunched,
  }
}

function createHerdrNotificationPreviewResolver(
  client: HerdrClient,
  transcriptService: HerdrTranscriptService,
  renderMdxPreview?: MdxPreviewRenderer,
): NonNullable<HerdrNotificationControllerOptions['resolvePreview']> {
  return async (terminal, alertState) => {
    if (alertState === 'done') {
      const state = await transcriptService.getTranscript(
        terminal.address,
        false,
        true,
      )
      return extractLatestAssistantPreviewAsync(
        state.messages,
        renderMdxPreview,
      )
    }
    if (alertState === 'blocked') {
      const approval = await getHerdrApproval(client, terminal.address, {
        readPendingCalls: (address) =>
          readPendingApprovalToolCalls(transcriptService, address),
      })
      if (!approval) return undefined
      const parsedTitle = approval.parsed.title.trim()
      if (parsedTitle && !isGenericApprovalTitle(parsedTitle)) {
        return parsedTitle
      }
      return terminal.status?.msg?.trim() || parsedTitle || undefined
    }
    return undefined
  }
}

export function createHerdrNotificationController(params: {
  client: HerdrClient
  transcriptService: HerdrTranscriptService
  renderMdxPreview?: MdxPreviewRenderer
  notifications?: Omit<
    HerdrNotificationControllerOptions,
    'getSettings' | 'isDedupEnabled'
  >
  getSettings: () => HerdrSettings
  snoozeService: HerdrSnoozeService
  activeSubagentsService: HerdrActiveSubagentsService
  agyStatusArbitrator: HerdrAgyStatusArbitrator
}): HerdrNotificationController | undefined {
  const {
    client,
    transcriptService,
    renderMdxPreview,
    notifications,
    getSettings,
    snoozeService,
    activeSubagentsService,
    agyStatusArbitrator,
  } = params
  if (!notifications) return undefined
  const resolvePreview = createHerdrNotificationPreviewResolver(
    client,
    transcriptService,
    renderMdxPreview,
  )
  return new HerdrNotificationController({
    resolvePreview,
    ...notifications,
    isDedupEnabled: () => getSettings().suppressWhenHerdrFrontmost,
    isTerminalSnoozed: (address) => snoozeService.isSnoozed(address),
    awaitSnoozeCheck: (address) =>
      snoozeService.awaitPendingEvaluation(address),
    isTerminalActiveSubagents: (address) =>
      activeSubagentsService.hasActiveSubagents(address),
    awaitActiveSubagentsCheck: (address) =>
      activeSubagentsService.checkHasActiveSubagentsFresh(address),
    classifyBlockedAlert: (terminal, snapshot) =>
      agyStatusArbitrator.classifyBlockedTerminal(terminal, snapshot),
    getSettings,
  })
}
