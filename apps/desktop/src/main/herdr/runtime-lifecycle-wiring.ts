/**
 * Lifecycle bus, atomic teardown, atomic migration, dispatch extras assembly,
 * and service disposal for `HerdrRuntime`.
 *
 * Keeps `runtime-services.ts` strictly below the 550-line vertical-split hub
 * ceiling while centralizing all per-terminal sidecar hooks in one place.
 */

import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrRunInput,
  HerdrSettings,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import type { HerdrArchiveService } from './archive-service.ts'
import type { HerdrAttachRegistry } from './attach-registry.ts'
import type { HerdrAgyStatusArbitrator } from './chat-busy.ts'
import {
  type HerdrCheckpointStore,
  isCheckpointTurnEdge,
} from './checkpoints.ts'
import type { HerdrClient } from './client.ts'
import type { HerdrClientPresence } from './client-presence.ts'
import type { HerdrDisconnectedService } from './disconnected-service.ts'
import type { HerdrDispatchExtras } from './dispatch-types.ts'
import type { HerdrIntelligenceService } from './intelligence-wiring.ts'
import type { SeenTracker } from './labels.ts'
import { HerdrLiveInteractionService } from './live-interaction.ts'
import type { HerdrModelControlService } from './model-service.ts'
import type { HerdrNotificationController } from './notifications.ts'
import type { HerdrOngoingService } from './ongoing-service.ts'
import type { HerdrPermissionService } from './permission-service.ts'
import type { HerdrQueueService } from './queue-service.ts'
import type { HerdrRewindService } from './rewind.ts'
import type { HerdrScheduledSendService } from './scheduled-send.ts'
import type { HerdrSessionTitleService } from './session-titles.ts'
import type { HerdrSideChatService } from './side-chat.ts'
import type { HerdrSlashCommandService } from './slash-commands.ts'
import type { HerdrSleepService } from './sleep-service.ts'
import type { HerdrSnoozeService } from './snooze-service.ts'
import type { HerdrActiveSubagentsService } from './subagent-active-service.ts'
import type { HerdrSubagentTranscriptService } from './subagent-transcript.ts'
import type { ManagedTerminalLifecycle } from './terminal-lifecycle/index.ts'
import type { HerdrTranscriptSearchService } from './transcript-search.ts'
import type { HerdrTranscriptService } from './transcript-service.ts'
import type { HerdrTransportRetryService } from './transport-retry.ts'
import type { GitWorktreeService } from './worktree-service.ts'
import type { ManagedTrustPolicy } from './worktree-trust.ts'

export type HerdrRuntimeLifecycleWiringDeps = {
  client: HerdrClient
  terminalLifecycle: ManagedTerminalLifecycle
  registry: HerdrAttachRegistry
  seenTracker: SeenTracker<HerdrTerminal>
  presence: HerdrClientPresence
  transcriptMetaCache: Map<string, unknown>
  transcriptService: HerdrTranscriptService
  sideChatService: HerdrSideChatService
  checkpointStore: HerdrCheckpointStore
  modelControlService: HerdrModelControlService
  slashCommandService: HerdrSlashCommandService
  queueService: HerdrQueueService
  rewindService: HerdrRewindService
  branchService: NonNullable<HerdrDispatchExtras['branchService']>
  sleepService: HerdrSleepService
  snoozeService: HerdrSnoozeService
  ongoingService: HerdrOngoingService
  activeSubagentsService: HerdrActiveSubagentsService
  agyStatusArbitrator: HerdrAgyStatusArbitrator
  disconnectedService: HerdrDisconnectedService
  transportRetryService: HerdrTransportRetryService
  scheduledSendService: HerdrScheduledSendService
  sessionTitleService: HerdrSessionTitleService
  intelligenceService: HerdrIntelligenceService
  archiveService: HerdrArchiveService
  subagentTranscriptService: HerdrSubagentTranscriptService
  transcriptSearchService: HerdrTranscriptSearchService
  permissionService: HerdrPermissionService
  worktreeService: GitWorktreeService
  attachmentImageReader: NonNullable<
    HerdrDispatchExtras['attachmentImageReader']
  > & { clear(): void }
  assistantImageReader: NonNullable<
    HerdrDispatchExtras['assistantImageReader']
  > & { clear(): void }
  launchOptions: HerdrDispatchExtras['launchOptions']
  notificationController?: HerdrNotificationController
  watchTranscript: (
    clientId: number,
    address: string,
  ) => Promise<HerdrTranscriptState<Message>>
  unwatchTranscript: (clientId: number, address: string) => void
  unwatchAddress: (address: string) => void
  getSettings: () => HerdrSettings
  saveSettings: (patch: Partial<HerdrSettings>) => HerdrSettings
  launchTerminal: (
    input: HerdrRunInput,
    extra?: { managedTrustPolicy?: ManagedTrustPolicy },
  ) => Promise<HerdrTerminal>
  withPtyReclamation: <T>(action: () => Promise<T>) => Promise<T>
  handleRelaunched: (oldAddress: string, newAddress: string) => void
  syncNotificationActiveTerminals: () => void
}

export function wireHerdrRuntimeLifecycle(
  deps: HerdrRuntimeLifecycleWiringDeps,
): {
  liveInteractionService: HerdrLiveInteractionService
  dispatchExtras: HerdrDispatchExtras
  dispose: () => void
} {
  const liveInteractionService = new HerdrLiveInteractionService({
    client: deps.client,
    lifecycle: deps.terminalLifecycle,
    transcriptService: deps.transcriptService,
    subagentTranscriptService: deps.subagentTranscriptService,
  })

  // Single authoritative atomic teardown across all Herdr sidecars.
  deps.terminalLifecycle.registerTeardownHandler((address, opts) => {
    deps.registry.evictParked(address)
    deps.seenTracker.forget(address)
    deps.transcriptMetaCache.delete(address)
    deps.transcriptService.markTerminalClosed(address)
    deps.queueService.forgetTerminal(address)
    deps.snoozeService.forgetTerminal(address)
    deps.ongoingService.forgetTerminal(address)
    deps.activeSubagentsService.forgetTerminal(address)
    deps.agyStatusArbitrator.forgetTerminal(address)
    liveInteractionService.forgetTerminal(address)
    deps.disconnectedService.forgetTerminal(address)
    if (opts.cancelRetry) deps.transportRetryService.forgetTerminal(address)
    deps.scheduledSendService.forgetTerminal(address)
    deps.sessionTitleService.forgetTerminal(address)
    deps.intelligenceService.forgetTerminal(address)
    deps.notificationController?.forgetTerminal(address)
  })

  // Single authoritative atomic migration on relaunch (oldAddress -> newAddress).
  deps.terminalLifecycle.registerMigrationHandler((oldAddress, newAddress) => {
    deps.sleepService.onTerminalMigrated(oldAddress, newAddress)
    deps.snoozeService.migrateTerminal(oldAddress, newAddress)
    deps.disconnectedService.onTerminalMigrated(oldAddress, newAddress)
    deps.scheduledSendService.migrateTerminal(oldAddress, newAddress)
    deps.queueService.forgetTerminal(oldAddress)
    deps.ongoingService.forgetTerminal(oldAddress)
    deps.activeSubagentsService.forgetTerminal(oldAddress)
    deps.agyStatusArbitrator.forgetTerminal(oldAddress)
    liveInteractionService.forgetTerminal(oldAddress)
    deps.transportRetryService.forgetTerminal(oldAddress)
    deps.sessionTitleService.forgetTerminal(oldAddress)
    deps.intelligenceService.forgetTerminal(oldAddress)
    deps.notificationController?.dismissTerminal(oldAddress)
    deps.transcriptMetaCache.delete(oldAddress)
    deps.seenTracker.forget(oldAddress)
    deps.registry.evictParked(oldAddress)
    deps.transcriptService.markTerminalClosed(oldAddress)
  })

  // Stage 1 ('state'): core runtime invariants + domain facet producers.
  deps.terminalLifecycle.subscribe((event) => {
    if (event.type === 'connection_changed') {
      if (event.connection !== 'connected') {
        deps.registry.clearParked()
      } else if (event.previousConnection !== 'connected') {
        void deps.sideChatService.sweepStale('remote').catch(() => {})
      }
      return
    }
    if (event.type === 'phase_changed' && event.phase === 'exited') {
      deps.registry.evictParked(event.address)
    }
    if (event.type === 'terminal_removed') {
      deps.registry.evictParked(event.address)
      deps.seenTracker.forget(event.address)
      deps.transcriptMetaCache.delete(event.address)
    }
    if (
      event.type === 'status_changed' &&
      event.current.raw?.state === 'live' &&
      event.snapshot !== null &&
      isCheckpointTurnEdge(event.previousRawStatus ?? '', event.rawStatus ?? '')
    ) {
      const terminal = event.current.raw
      const cwd = (terminal.foreground?.cwd || terminal.cwd).trim()
      const eligible =
        terminal.machine === null ||
        event.snapshot.machines.some(
          (m) => m.name === terminal.machine && m.state === 'connected',
        )
      if (cwd && eligible) {
        void deps.checkpointStore
          .snapshot(cwd, { machine: terminal.machine })
          .catch(() => {})
      }
    }
    deps.intelligenceService.observeLifecycleEvent(event)
    if (event.type === 'snapshot_reconciled') {
      const snapshot = event.snapshot
      const nextAddresses = new Set<string>()
      for (const terminal of snapshot.terminals) {
        nextAddresses.add(terminal.address)
        if (terminal.state !== 'live') {
          deps.registry.evictParked(terminal.address)
        }
        deps.seenTracker.observe(terminal)
      }
      if (snapshot.connection === 'connected') {
        const activeChanged = deps.presence.pruneMissing(
          nextAddresses,
          (addr) => deps.transcriptService.hasPendingMissGrace(addr),
          deps.unwatchAddress,
        )
        if (activeChanged) deps.syncNotificationActiveTerminals()
      }
      deps.sleepService.observeSnapshot(snapshot)
      deps.snoozeService.observeSnapshot(snapshot)
      deps.ongoingService.observeSnapshot(snapshot)
      deps.activeSubagentsService.observeSnapshot(snapshot)
      deps.agyStatusArbitrator.observeSnapshot(snapshot)
      deps.disconnectedService.observeSnapshot(snapshot)
      deps.transportRetryService.observeSnapshot(snapshot)
      deps.sessionTitleService.observeSnapshot(snapshot)
    }
  }, 'state')

  // Stage 2 ('notify'): notification controller reads settled snooze/subagent state.
  if (deps.notificationController) {
    const controller = deps.notificationController
    deps.terminalLifecycle.subscribe(
      (event) => controller.observeLifecycleEvent(event),
      'notify',
    )
  }

  // Stage 4 ('dispatch'): post-broadcast actuators (queue auto-drain, scheduled send, archive).
  deps.terminalLifecycle.subscribe((event) => {
    if (event.type !== 'snapshot_reconciled') return
    deps.queueService.observeSnapshot(event.snapshot)
    deps.scheduledSendService.observeSnapshot(event.snapshot)
    deps.archiveService.observeSnapshot(event.snapshot)
  }, 'dispatch')

  const dispatchExtras: HerdrDispatchExtras = {
    setActiveTerminal: (address, senderId) => {
      deps.presence.setActiveTerminal(senderId, address)
      deps.syncNotificationActiveTerminals()
    },
    setDraftTerminals: (terminals, senderId) => {
      deps.presence.setDraftTerminals(senderId, terminals)
    },
    watchTranscript: deps.watchTranscript,
    unwatchTranscript: deps.unwatchTranscript,
    getSettings: deps.getSettings,
    saveSettings: deps.saveSettings,
    sideChatService: deps.sideChatService,
    intelligenceService: deps.intelligenceService,
    modelControlService: deps.modelControlService,
    slashCommandService: deps.slashCommandService,
    queueService: deps.queueService,
    rewindService: deps.rewindService,
    branchService: deps.branchService,
    scheduledSendService: deps.scheduledSendService,
    archiveService: deps.archiveService,
    subagentTranscriptService: deps.subagentTranscriptService,
    liveInteractionService,
    transcriptSearchService: deps.transcriptSearchService,
    permissionService: deps.permissionService,
    worktreeService: deps.worktreeService,
    attachmentImageReader: deps.attachmentImageReader,
    assistantImageReader: deps.assistantImageReader,
    launchOptions: deps.launchOptions,
    sleepService: deps.sleepService,
    snoozeService: deps.snoozeService,
    disconnectedService: deps.disconnectedService,
    transportRetryService: deps.transportRetryService,
    launchTerminal: deps.launchTerminal,
    withPtyReclamation: deps.withPtyReclamation,
    terminalLifecycle: deps.terminalLifecycle,
    replaceProjectTerminal: deps.terminalLifecycle.asProjectTerminalReplacer(),
    onTerminalRelaunched: deps.handleRelaunched,
  }

  return {
    liveInteractionService,
    dispatchExtras,
    dispose() {
      liveInteractionService.dispose()
      deps.terminalLifecycle.dispose()
      deps.sleepService.dispose()
      deps.snoozeService.dispose()
      deps.ongoingService.dispose()
      deps.activeSubagentsService.dispose()
      deps.agyStatusArbitrator.dispose()
      deps.disconnectedService.dispose()
      deps.transportRetryService.dispose()
      deps.notificationController?.dispose()
      deps.modelControlService.dispose()
      deps.slashCommandService.clear()
      deps.queueService.dispose()
      deps.scheduledSendService.dispose()
      deps.archiveService.dispose()
      deps.transcriptSearchService.dispose()
      deps.permissionService.dispose()
      deps.worktreeService.dispose()
      deps.transcriptMetaCache.clear()
      deps.attachmentImageReader.clear()
      deps.assistantImageReader.clear()
      deps.sideChatService.dispose()
      deps.intelligenceService.dispose()
      deps.sessionTitleService.dispose()
      deps.transcriptService.dispose()
    },
  }
}
