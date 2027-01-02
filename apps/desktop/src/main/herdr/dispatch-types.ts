/**
 * Shared dependency bag type for Herdr request dispatchers.
 * Leaf module kept free of runtime imports to prevent circular dependencies
 * between `ipc-dispatch.ts` and its vertical subdomain dispatchers.
 */

import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrModelChangeInput,
  HerdrModelChangeResult,
  HerdrModelState,
  HerdrRunInput,
  HerdrSettings,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import type { HerdrArchiveServiceLike } from './archive-service.ts'
import type { HerdrAssistantImageReader } from './assistant-images.ts'
import type { HerdrAttachmentImageReader } from './attachment-images.ts'
import type { HerdrBranchServiceLike } from './branch.ts'
import type { HerdrDisconnectedServiceLike } from './disconnected-service.ts'
import type { HerdrIntelligenceService } from './intelligence-wiring.ts'
import type { HerdrLaunchOptions } from './launch.ts'
import type { HerdrLiveInteractionService } from './live-interaction.ts'
import type { HerdrPermissionServiceLike } from './permission-service.ts'
import type { HerdrProjectTerminalReplacer } from './project-relaunch.ts'
import type { HerdrQueueServiceLike } from './queue-service.ts'
import type { HerdrRewindServiceLike } from './rewind.ts'
import type { HerdrScheduledSendServiceLike } from './scheduled-send.ts'
import type { HerdrSideChatService } from './side-chat.ts'
import type { HerdrSlashCommandServiceLike } from './slash-commands.ts'
import type { HerdrSleepService } from './sleep-service.ts'
import type { HerdrSnoozeService } from './snooze-service.ts'
import type { HerdrSubagentTranscriptServiceLike } from './subagent-transcript.ts'
import type { ManagedTerminalLifecycle } from './terminal-lifecycle/index.ts'
import type { HerdrTranscriptSearchServiceLike } from './transcript-search.ts'
import type { HerdrTransportRetryService } from './transport-retry.ts'
import type { GitWorktreeService } from './worktree-service.ts'

type HerdrModelServiceLike = {
  read(terminal: string, refresh?: boolean): Promise<HerdrModelState | null>
  apply(input: HerdrModelChangeInput): Promise<HerdrModelChangeResult>
}

type HerdrWorktreeServiceLike = Pick<
  GitWorktreeService,
  | 'listBranches'
  | 'inspectWorktree'
  | 'removeWorktree'
  | 'getPrStatus'
  | 'lookupPr'
  | 'checkoutPrWorktree'
>

export type HerdrDispatchExtras = {
  setActiveTerminal?: (terminal: string | null, senderId: number) => void
  setDraftTerminals?: (terminals: string[], senderId: number) => void
  watchTranscript?: (
    senderId: number,
    terminal: string,
  ) => Promise<HerdrTranscriptState<Message>>
  unwatchTranscript?: (senderId: number, terminal: string) => void
  getSettings?: () => HerdrSettings
  saveSettings?: (patch: Partial<HerdrSettings>) => HerdrSettings
  sideChatService?: Pick<HerdrSideChatService, 'ask' | 'cancel' | 'close'>
  intelligenceService?: Pick<
    HerdrIntelligenceService,
    | 'enrichTranscript'
    | 'getReplySuggestions'
    | 'getStepSummaries'
    | 'getSkillSuggestions'
    | 'acceptSkillSuggestion'
    | 'dismissSkillSuggestion'
  >
  modelControlService?: HerdrModelServiceLike
  slashCommandService?: HerdrSlashCommandServiceLike
  queueService?: HerdrQueueServiceLike
  rewindService?: HerdrRewindServiceLike
  branchService?: HerdrBranchServiceLike
  scheduledSendService?: HerdrScheduledSendServiceLike
  snoozeService?: Pick<
    HerdrSnoozeService,
    | 'snoozeTerminal'
    | 'resumeSnoozedNow'
    | 'cancelSnooze'
    | 'cancelOnManualInput'
    | 'forgetTerminal'
  >
  archiveService?: HerdrArchiveServiceLike
  subagentTranscriptService?: HerdrSubagentTranscriptServiceLike
  liveInteractionService?: Pick<
    HerdrLiveInteractionService,
    | 'watchInteraction'
    | 'unwatchInteraction'
    | 'refreshInteraction'
    | 'watchSubagent'
    | 'unwatchSubagent'
    | 'notifyApprovalResolved'
  >
  transcriptSearchService?: HerdrTranscriptSearchServiceLike
  permissionService?: HerdrPermissionServiceLike
  worktreeService?: HerdrWorktreeServiceLike
  attachmentImageReader?: HerdrAttachmentImageReader
  assistantImageReader?: HerdrAssistantImageReader
  launchOptions?: HerdrLaunchOptions
  sleepService?: Pick<
    HerdrSleepService,
    | 'sleepTerminal'
    | 'wakeTerminal'
    | 'ensureAwakeForSend'
    | 'isSleeping'
    | 'touchActivity'
    | 'forgetTerminal'
  >
  disconnectedService?: HerdrDisconnectedServiceLike
  transportRetryService?: Pick<HerdrTransportRetryService, 'cancel'>
  launchTerminal?: (input: HerdrRunInput) => Promise<HerdrTerminal>
  withPtyReclamation?: <T>(action: () => Promise<T>) => Promise<T>
  terminalLifecycle?: ManagedTerminalLifecycle
  replaceProjectTerminal?: HerdrProjectTerminalReplacer
  onTerminalRelaunched?: (oldAddress: string, newAddress: string) => void
}

export function requireHerdrService<T>(
  service: T | undefined,
  label: string,
): T {
  if (!service) throw new Error(`Herdr ${label} service is unavailable`)
  return service
}
