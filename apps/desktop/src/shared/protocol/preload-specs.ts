/**
 * Static, zero-Zod, zero-Electron preload argument specifications aligned
 * exhaustively with `HERDR_METHODS` and `WORKSPACE_INSPECTOR_METHODS`.
 *
 * Shared by `preload/contract-proxy.ts`, `preload/herdr.ts`,
 * `preload/workspace-inspector.ts`, and contract tests without pulling `zod`
 * into the preload bundle.
 */

import type { HERDR_METHODS, WORKSPACE_INSPECTOR_METHODS } from './methods.ts'

type ContractOptionPickSpec = {
  readonly args: readonly string[]
  readonly pickFromLast?: readonly string[]
}

export type ContractMethodSpec =
  | readonly string[]
  | ContractOptionPickSpec
  | ((...args: readonly unknown[]) => Record<string, unknown>)

/**
 * Herdr RPC methods handled directly by stateful preload glue (`getSnapshot`
 * delta receiver, `attach` stream lifecycle, internal `detach` on handle close)
 * rather than `createContractMethodProxy`.
 */
export const HERDR_CUSTOM_PRELOAD_METHODS = [
  'getSnapshot',
  'attach',
  'detach',
] as const

type HerdrCustomPreloadMethod = (typeof HERDR_CUSTOM_PRELOAD_METHODS)[number]

type HerdrProxiedMethodName = Exclude<
  (typeof HERDR_METHODS)[number],
  HerdrCustomPreloadMethod
>

const NO_ARGS: readonly string[] = []
const TERMINAL_ARG: readonly string[] = ['terminal']
const INPUT_ARG: readonly string[] = ['input']
const ARCHIVE_ID_ARG: readonly string[] = ['archiveId']
const MACHINE_ARG: readonly string[] = ['machine']
const IMAGE_OPT_SPEC: ContractOptionPickSpec = {
  args: ['terminal', 'path'],
  pickFromLast: ['thumbnail'],
}

export const HERDR_PRELOAD_METHOD_SPECS: Readonly<
  Record<HerdrProxiedMethodName, ContractMethodSpec>
> = {
  reconnect: NO_ARGS,
  run: INPUT_ARG,
  launchAgent: ['intent'],
  resumeTerminal: TERMINAL_ARG,
  sleepTerminal: TERMINAL_ARG,
  wakeTerminal: TERMINAL_ARG,
  reconnectDisconnected: TERMINAL_ARG,
  get: TERMINAL_ARG,
  kill: TERMINAL_ARG,
  rm: TERMINAL_ARG,
  restartTerminal: TERMINAL_ARG,
  label: ['terminal', 'labels'],
  rename: ['terminal', 'title'],
  markSeen: ['terminal', 'again'],
  markUnread: TERMINAL_ARG,
  setPinned: ['terminal', 'pinned'],
  send: ['terminal', 'text', 'opts'],
  keys: ['terminal', 'keys'],
  interrupt: ['terminal', 'timeout'],
  put: ['terminal', 'name', 'dataBase64'],
  readAttachmentImage: IMAGE_OPT_SPEC,
  readAssistantImage: IMAGE_OPT_SPEC,
  readScreen: { args: ['terminal'], pickFromLast: ['styled'] },
  openInHerdr: TERMINAL_ARG,
  renameSpace: INPUT_ARG,
  machineConnect: MACHINE_ARG,
  machineAdd: INPUT_ARG,
  machineRename: INPUT_ARG,
  machineRm: MACHINE_ARG,
  getTranscript: ['terminal', 'watch'],
  getSubagentTranscript: INPUT_ARG,
  unwatchTranscript: TERMINAL_ARG,
  loadEarlierTranscript: TERMINAL_ARG,
  listTranscriptCandidates: TERMINAL_ARG,
  bindTranscript: ['terminal', 'sessionId', 'path'],
  getApproval: { args: ['terminal'], pickFromLast: ['probeUnreported'] },
  resolveApproval: INPUT_ARG,
  setActiveTerminal: TERMINAL_ARG,
  setDraftTerminals: ['terminals'],
  getSettings: NO_ARGS,
  saveSettings: ['patch'],
  askSideChat: INPUT_ARG,
  cancelSideChat: INPUT_ARG,
  closeSideChat: INPUT_ARG,
  getModelControl: ['terminal', 'refresh'],
  applyModelChange: INPUT_ARG,
  listCommands: TERMINAL_ARG,
  getReplySuggestions: TERMINAL_ARG,
  getStepSummaries: ['terminal', 'keys'],
  enqueueMessage: INPUT_ARG,
  steerMessage: INPUT_ARG,
  sendQueuedNow: INPUT_ARG,
  takeQueuedMessage: INPUT_ARG,
  removeQueuedMessage: INPUT_ARG,
  clearQueue: TERMINAL_ARG,
  listRewindPoints: TERMINAL_ARG,
  previewRewind: ['terminal', 'messageId'],
  executeRewind: INPUT_ARG,
  rewindForResend: INPUT_ARG,
  branchSession: INPUT_ARG,
  setScheduledSend: INPUT_ARG,
  cancelScheduledSend: TERMINAL_ARG,
  sendScheduledNow: TERMINAL_ARG,
  snoozeTerminal: INPUT_ARG,
  resumeSnoozedNow: TERMINAL_ARG,
  cancelSnooze: TERMINAL_ARG,
  archiveTerminal: TERMINAL_ARG,
  listArchivedChats: NO_ARGS,
  getArchivedTranscript: ARCHIVE_ID_ARG,
  loadEarlierArchivedTranscript: ARCHIVE_ID_ARG,
  reopenArchivedChat: ARCHIVE_ID_ARG,
  forgetArchivedChat: ARCHIVE_ID_ARG,
  searchTranscripts: INPUT_ARG,
  getPermissionState: TERMINAL_ARG,
  setPermissionMode: INPUT_ARG,
  listWorktreeBranches: INPUT_ARG,
  inspectWorktree: INPUT_ARG,
  removeWorktree: INPUT_ARG,
  getWorktreePrStatus: INPUT_ARG,
  lookupWorktreePr: INPUT_ARG,
  checkoutPrWorktree: INPUT_ARG,
}

type WorkspaceProxiedMethodName = (typeof WORKSPACE_INSPECTOR_METHODS)[number]

const TARGET_ARG: readonly string[] = ['target']

export const WORKSPACE_PRELOAD_METHOD_SPECS: Readonly<
  Record<WorkspaceProxiedMethodName, ContractMethodSpec>
> = {
  gitStatus: TARGET_ARG,
  gitDiff: ['target', 'options'],
  gitBranchDiff: ['target', 'options'],
  stage: ['target', 'paths'],
  unstage: ['target', 'paths'],
  discard: ['target', 'path', 'untracked'],
  commit: { args: ['target', 'message'], pickFromLast: ['stageAll'] },
  push: TARGET_ARG,
  gitLog: ['target', 'limit'],
  gitCommitDetail: ['target', 'sha'],
  gitCommitDiff: ['target', 'sha', 'path'],
  listDir: ['target', 'dir'],
  searchFiles: ['target', 'query'],
  readFile: ['target', 'path'],
}
