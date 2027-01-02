/**
 * Serializable Herdr protocol types, Zod-derived `HerdrRequest` contract union,
 * `HerdrBridge` renderer contract, and protocol constants shared across processes.
 */

import type { HerdrLaunchAgentIntent } from './herdr-canonical.ts'
import type * as HerdrExtras from './herdr-extras.ts'
import type {
  HerdrApprovalSnapshot,
  HerdrInteractionState,
  HerdrResolveApprovalInput,
  HerdrResolveApprovalResult,
  HerdrSideChatAskInput,
  HerdrSideChatAskResult,
  HerdrSideChatCancelInput,
  HerdrSideChatCloseInput,
  HerdrSubagentDetailState,
  HerdrWatchSubagentInput,
} from './herdr-interactions.ts'
import {
  DEFAULT_HERDR_SETTINGS,
  type HerdrMachineAddInput,
  type HerdrMachineRenameInput,
  type HerdrSettings,
  type HerdrSpaceRenameInput,
} from './herdr-machines.ts'
import type {
  HerdrModelChangeInput,
  HerdrModelChangeResult,
  HerdrModelState,
} from './herdr-model.ts'
import type {
  HerdrOpsBridge,
  HerdrWakeTerminalResult as HerdrWakeTerminalResultBase,
} from './herdr-ops-types.ts'
import {
  HERDR_MAX_QUEUE_ATTACHMENTS,
  HERDR_MAX_QUEUE_ITEMS,
  type HerdrEnqueueMessageInput,
  type HerdrQueuedItemSummary,
  type HerdrQueueItemInput,
  type HerdrSendQueuedNowInput,
  type HerdrSendQueuedNowResult,
  type HerdrSteerMessageInput,
  type HerdrSteerMessageResult,
  type HerdrTakenQueuedItem,
} from './herdr-queue.ts'
import type * as HerdrRewind from './herdr-rewind.ts'
import type {
  SkillExtractionSnapshot,
  SkillSuggestionActionResult,
  SkillSuggestionUpdate,
} from './herdr-skill-extraction.ts'
import type {
  HerdrReplySuggestionsState,
  HerdrStepSummariesResult,
  HerdrStepSummaryUpdate,
} from './herdr-step-summary.ts'
import type {
  HerdrAttachEvent,
  HerdrAttachHandle,
  HerdrAttachOptions,
  HerdrInterruptResult,
  HerdrKeysResult,
  HerdrLivePreview,
  HerdrMachine,
  HerdrPutResult,
  HerdrReadResult,
  HerdrResumeTerminalResult,
  HerdrRunInput,
  HerdrSendOptions,
  HerdrSendResult,
  HerdrSlashCommand,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptCandidate,
  HerdrTranscriptState,
} from './herdr-types.ts'
import type { InferModelMap } from './protocol/contract.ts'
import type { HerdrContractRequest } from './protocol/herdr-contract.ts'
import type { HERDR_CORE_MODELS } from './protocol/herdr-core-contract.ts'

export type * from './herdr-extras.ts'
export {
  findHerdrDocEntry,
  normalizeHerdrEngine,
  resolveHerdrDocTitle,
  terminalMachineOf,
  unwrapHerdrShellArgv,
} from './herdr-helpers.ts'
export type * from './herdr-interactions.ts'
export type * from './herdr-machines.ts'
export type * from './herdr-model.ts'
export type * from './herdr-ops-types.ts'
export type * from './herdr-queue.ts'
export type * from './herdr-rewind.ts'
export type {
  SkillExtractionSettings,
  SkillExtractionSnapshot,
  SkillSuggestionActionResult,
  SkillSuggestionUpdate,
} from './herdr-skill-extraction.ts'
export type {
  HerdrLocalizedSummary,
  HerdrReplySuggestionsState,
  HerdrStepSummariesResult,
  HerdrStepSummaryUpdate,
} from './herdr-step-summary.ts'
export type * from './herdr-types.ts'
export {
  HERDR_ATTACH_CONTROL,
  HERDR_ATTACH_EVENT,
  HERDR_INTERACTION_STATE,
  HERDR_LIVE_PREVIEW,
  HERDR_MAX_PUT_BYTES,
  HERDR_NAVIGATE_TERMINAL,
  HERDR_REPLY_SUGGESTIONS,
  HERDR_REQUEST,
  HERDR_SKILL_SUGGESTION,
  HERDR_SNAPSHOT,
  HERDR_SNAPSHOT_DELTA,
  HERDR_STEP_SUMMARY,
  HERDR_TRANSCRIPT_UPDATE,
} from './protocol/methods.ts'
export {
  DEFAULT_HERDR_SETTINGS,
  HERDR_MAX_QUEUE_ATTACHMENTS,
  HERDR_MAX_QUEUE_ITEMS,
}

export const HERDR_APP_DOC = 'herdr-app'
export const HERDR_SPACE_LABEL = 'herdr.space'
export const HERDR_TAB_LABEL = 'herdr.tab'
export const HERDR_SEEN_LABEL = 'herdr.seen'
export const HERDR_PINNED_LABEL = 'herdr.pinned'
export const HERDR_GUI_LAUNCH_LABEL = 'vela.gui'
export const HERDR_TITLE_LABEL = 'vela.title'
export const HERDR_SLEEPING_LABEL = 'vela.sleeping'

/** Single source of truth: derived via `z.infer` from `shared/protocol/herdr-contract.ts`. */
export type HerdrRequest = HerdrContractRequest

export type HerdrWakeTerminalResult = HerdrWakeTerminalResultBase<HerdrTerminal>

type HerdrRestartTerminalWire = InferModelMap<
  typeof HERDR_CORE_MODELS
>['HerdrRestartTerminalResult']

export type HerdrRestartTerminalResult<TTerminal = HerdrTerminal> =
  | (Omit<Extract<HerdrRestartTerminalWire, { ok: true }>, 'terminal'> & {
      terminal: TTerminal
    })
  | Extract<HerdrRestartTerminalWire, { ok: false }>

/** Renderer-facing Herdr contract (`window.vela.herdr`), omitting raw `fileRead`, `machineExec`, and `doc.set`. */
export interface HerdrBridge<TMessage = unknown>
  extends HerdrExtras.HerdrExtrasBridge<
      HerdrTranscriptState<TMessage>,
      HerdrResumeTerminalResult,
      HerdrTerminal
    >,
    HerdrOpsBridge<HerdrTerminal>,
    HerdrRewind.HerdrRewindBridge {
  getSnapshot(): Promise<HerdrSnapshot>
  onSnapshot(listener: (snapshot: HerdrSnapshot) => void): () => void
  reconnect(): Promise<void>
  run(input: HerdrRunInput): Promise<HerdrTerminal>
  launchAgent?(intent: HerdrLaunchAgentIntent): Promise<HerdrTerminal>
  resumeTerminal?(terminal: string): Promise<HerdrResumeTerminalResult>
  restartTerminal?(terminal: string): Promise<HerdrRestartTerminalResult>
  get(terminal: string): Promise<HerdrTerminal>
  kill(terminal: string): Promise<HerdrTerminal>
  rm(terminal: string): Promise<void>
  label(
    terminal: string,
    labels: Record<string, string>,
  ): Promise<HerdrTerminal>
  rename(terminal: string, title: string): Promise<HerdrTerminal>
  markSeen(terminal: string, again?: boolean): Promise<void>
  markUnread(terminal: string): Promise<void>
  setPinned(terminal: string, pinned: boolean): Promise<HerdrTerminal>
  send(
    terminal: string,
    text: string,
    opts?: HerdrSendOptions,
  ): Promise<HerdrSendResult>
  keys(terminal: string, keys: string[]): Promise<HerdrKeysResult>
  interrupt(terminal: string, timeout?: number): Promise<HerdrInterruptResult>
  put(
    terminal: string,
    name: string,
    dataBase64: string,
  ): Promise<HerdrPutResult>
  readAttachmentImage(
    terminal: string,
    path: string,
    options?: { thumbnail?: boolean },
  ): Promise<string | undefined>
  readAssistantImage?(
    terminal: string,
    path: string,
    options?: { thumbnail?: boolean },
  ): Promise<string | undefined>
  readScreen(
    terminal: string,
    opts?: { styled?: boolean },
  ): Promise<HerdrReadResult>
  openInHerdr(terminal: string): Promise<void>
  renameSpace(input: HerdrSpaceRenameInput): Promise<void>
  machineConnect(machine: string): Promise<HerdrMachine>
  machineAdd(input: HerdrMachineAddInput): Promise<HerdrMachine>
  machineRename(input: HerdrMachineRenameInput): Promise<HerdrMachine>
  machineRm(machine: string): Promise<void>
  attach(
    opts: HerdrAttachOptions,
    onEvent: (event: HerdrAttachEvent) => void,
  ): Promise<HerdrAttachHandle>
  getTranscript(
    terminal: string,
    watch?: boolean,
  ): Promise<HerdrTranscriptState<TMessage>>
  getSubagentTranscript?(
    input: HerdrExtras.HerdrSubagentTranscriptInput,
  ): Promise<HerdrExtras.HerdrSubagentTranscriptResult<TMessage>>
  unwatchTranscript(terminal: string): Promise<void>
  loadEarlierTranscript(
    terminal: string,
  ): Promise<HerdrTranscriptState<TMessage>>
  listTranscriptCandidates(
    terminal: string,
  ): Promise<HerdrTranscriptCandidate[]>
  bindTranscript(
    terminal: string,
    sessionId: string,
    path: string,
  ): Promise<HerdrTranscriptState<TMessage>>
  onTranscriptUpdate(
    listener: (state: HerdrTranscriptState<TMessage>) => void,
  ): () => void
  onLivePreview(listener: (preview: HerdrLivePreview) => void): () => void
  getApproval(
    terminal: string,
    opts?: { probeUnreported?: boolean },
  ): Promise<HerdrApprovalSnapshot | null>
  resolveApproval(
    input: HerdrResolveApprovalInput,
  ): Promise<HerdrResolveApprovalResult>
  watchInteraction?(
    terminal: string,
    opts?: { probeUnreported?: boolean },
  ): Promise<HerdrInteractionState<TMessage>>
  unwatchInteraction?(terminal: string): Promise<void>
  refreshInteraction?(
    terminal: string,
  ): Promise<HerdrInteractionState<TMessage>>
  watchSubagent?(
    input: HerdrWatchSubagentInput,
  ): Promise<HerdrSubagentDetailState<TMessage>>
  unwatchSubagent?(terminal: string, subagentId?: string): Promise<void>
  onInteractionState?(
    listener: (state: HerdrInteractionState<TMessage>) => void,
  ): () => void
  setActiveTerminal(terminal: string | null): Promise<void>
  onNavigateTerminal(listener: (address: string) => void): () => void
  getSettings(): Promise<HerdrSettings>
  saveSettings(patch: Partial<HerdrSettings>): Promise<HerdrSettings>
  askSideChat(input: HerdrSideChatAskInput): Promise<HerdrSideChatAskResult>
  cancelSideChat(input: HerdrSideChatCancelInput): Promise<void>
  closeSideChat(input: HerdrSideChatCloseInput): Promise<void>
  getModelControl(
    terminal: string,
    refresh?: boolean,
  ): Promise<HerdrModelState | null>
  applyModelChange(
    input: HerdrModelChangeInput,
  ): Promise<HerdrModelChangeResult>
  listCommands(terminal: string): Promise<HerdrSlashCommand[]>
  getReplySuggestions?(terminal: string): Promise<HerdrReplySuggestionsState>
  getStepSummaries?(
    terminal: string,
    keys: string[],
  ): Promise<HerdrStepSummariesResult>
  getSkillSuggestions?(terminal: string): Promise<SkillExtractionSnapshot>
  acceptSkillSuggestion?(
    terminal: string,
    id: string,
  ): Promise<SkillSuggestionActionResult>
  dismissSkillSuggestion?(
    terminal: string,
    id: string,
  ): Promise<SkillSuggestionActionResult>
  onReplySuggestions?(
    listener: (state: HerdrReplySuggestionsState) => void,
  ): () => void
  onStepSummary?(listener: (update: HerdrStepSummaryUpdate) => void): () => void
  onSkillSuggestion?(
    listener: (update: SkillSuggestionUpdate) => void,
  ): () => void
  enqueueMessage(
    input: HerdrEnqueueMessageInput,
  ): Promise<HerdrQueuedItemSummary>
  steerMessage(input: HerdrSteerMessageInput): Promise<HerdrSteerMessageResult>
  sendQueuedNow(
    input: HerdrSendQueuedNowInput,
  ): Promise<HerdrSendQueuedNowResult>
  takeQueuedMessage(
    input: HerdrQueueItemInput,
  ): Promise<HerdrTakenQueuedItem | null>
  removeQueuedMessage(input: HerdrQueueItemInput): Promise<boolean>
  clearQueue(terminal: string): Promise<void>
}
