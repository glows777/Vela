/**
 * Subdomain wiring for Herdr session lifecycle guards: idle Auto-Sleep,
 * rate-limit Snoozed auto-resume, `/goal`/`/loop` ongoing work awareness, and
 * PTY headroom reclamation. Keeps `runtime-services.ts` concise and Electron-free.
 */

import type {
  HerdrRunInput,
  HerdrSettings,
  HerdrTerminal,
} from '../../shared/herdr.ts'
import { DEFAULT_AUTO_SLEEP_MINUTES } from '../../shared/herdr-ops.ts'
import type { SupportedLocale } from '../../shared/i18n/index.ts'
import type { HerdrAttachRegistry } from './attach-registry.ts'
import type { HerdrClient } from './client.ts'
import type { HerdrClientPresence } from './client-presence.ts'
import { type HerdrLaunchOptions, launchHerdrTerminal } from './launch.ts'
import { HerdrOngoingService } from './ongoing-service.ts'
import type { SessionBinding } from './parsers/types.ts'
import { runWithPtyReclamation } from './pty-headroom.ts'
import type { HerdrQueueService } from './queue-service.ts'
import { resumeHerdrTerminal } from './resume-terminal.ts'
import {
  HerdrSleepService,
  type HerdrSleepServiceOptions,
} from './sleep-service.ts'
import { HerdrSnoozeService } from './snooze-service.ts'
import { HerdrActiveSubagentsService } from './subagent-active-service.ts'
import type { HerdrTranscriptService } from './transcript-service.ts'

export function createHerdrLifecycleServices(params: {
  client: HerdrClient
  registry: HerdrAttachRegistry
  presence: HerdrClientPresence
  transcriptService: HerdrTranscriptService
  queueService: HerdrQueueService
  resolveActiveBinding: (
    address: string,
  ) => Promise<{ binding: SessionBinding } | null>
  notifySent: (address: string) => void
  readLatestAssistantText: (address: string) => Promise<string | null>
  getSettings: () => HerdrSettings
  launchOptions: HerdrLaunchOptions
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
  snoozeService: HerdrSnoozeService
  withPtyReclamation: <T>(action: () => Promise<T>) => Promise<T>
  launchTerminalWithReclamation: (
    input: HerdrRunInput,
  ) => Promise<HerdrTerminal>
} {
  const {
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
    onSnoozed,
    onSyncNotificationActiveTerminals,
    onNavigateTerminal,
    getNotificationLocale,
    sleepOptions,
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

  let sleepService!: HerdrSleepService
  const withPtyReclamation = <T>(action: () => Promise<T>): Promise<T> =>
    runWithPtyReclamation(action, {
      reclaimForLaunch: (need, reason) =>
        sleepService.reclaimIdleSleepingPtys(need, reason),
      readUsage: sleepOptions?.readPtyUsage,
      locale: getNotificationLocale,
    })
  const launchTerminalWithReclamation = (
    input: HerdrRunInput,
  ): Promise<HerdrTerminal> =>
    withPtyReclamation(() => launchHerdrTerminal(client, input, launchOptions))

  const snoozeService = new HerdrSnoozeService({
    client,
    userDataDir,
    readLatestAssistantText,
    ensureAwakeForSend: (address) => sleepService.ensureAwakeForSend(address),
    resumeFinishedTerminal: async (address) => {
      const res = await withPtyReclamation(() =>
        resumeHerdrTerminal(client, address, {
          transcriptService,
          getSettings,
          launchOptions,
        }),
      )
      return res.resumed ? res.terminal.address : null
    },
    notifySent,
    onSnoozed,
  })

  sleepService = new HerdrSleepService({
    client,
    launchTerminal: launchTerminalWithReclamation,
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
    onRelaunched: (oldAddress, newAddress) => {
      const res = presence.handleRelaunched(oldAddress, newAddress)
      if (res.activeChanged) onSyncNotificationActiveTerminals()
      if (res.wasViewed) onNavigateTerminal?.(newAddress)
    },
    stateDir: userDataDir,
    homeDir,
    ...sleepOptions,
  })

  return {
    sleepService,
    ongoingService,
    activeSubagentsService,
    snoozeService,
    withPtyReclamation,
    launchTerminalWithReclamation,
  }
}
