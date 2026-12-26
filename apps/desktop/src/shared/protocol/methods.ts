/**
 * Static host protocol channel names, method lists, and shared RPC error types.
 * Kept strictly free of runtime `zod` imports so `preload` and `renderer` can
 * import these constants and types safely without bundling `zod`.
 */

export const WORKSPACE_INSPECTOR_REQUEST = 'vela:workspace-inspector:request'

export const WORKSPACE_INSPECTOR_METHODS = [
  'gitStatus',
  'gitDiff',
  'gitBranchDiff',
  'stage',
  'unstage',
  'discard',
  'commit',
  'push',
  'gitLog',
  'gitCommitDetail',
  'gitCommitDiff',
  'listDir',
  'searchFiles',
  'readFile',
] as const

export const BRIDGE_METHODS = [
  'getBridgeInfo',
  'getNotificationSettings',
  'saveNotificationSettings',
  'testNotification',
] as const

export const HERDR_REQUEST = 'vela:herdr-request'
export const HERDR_HOST_CONTEXT_HOOK = 'vela:herdr-host-context-hook'
export const HERDR_SNAPSHOT = 'vela:herdr-snapshot'
export const HERDR_SNAPSHOT_DELTA = 'vela:herdr-snapshot-delta'
export const HERDR_ATTACH_EVENT = 'vela:herdr-attach-event'
export const HERDR_ATTACH_CONTROL = 'vela:herdr-attach-control'
export const HERDR_TRANSCRIPT_UPDATE = 'vela:herdr-transcript-update'
export const HERDR_LIVE_PREVIEW = 'vela:herdr-live-preview'
export const HERDR_NAVIGATE_TERMINAL = 'vela:herdr-navigate-terminal'

export const HERDR_METHODS = [
  'getSnapshot',
  'reconnect',
  'run',
  'launchAgent',
  'resumeTerminal',
  'sleepTerminal',
  'wakeTerminal',
  'get',
  'kill',
  'rm',
  'label',
  'rename',
  'markSeen',
  'markUnread',
  'setPinned',
  'send',
  'keys',
  'interrupt',
  'put',
  'readAttachmentImage',
  'readAssistantImage',
  'readScreen',
  'openInHerdr',
  'renameSpace',
  'machineConnect',
  'machineAdd',
  'machineRename',
  'machineRm',
  'attach',
  'detach',
  'getTranscript',
  'unwatchTranscript',
  'loadEarlierTranscript',
  'listTranscriptCandidates',
  'bindTranscript',
  'getApproval',
  'resolveApproval',
  'setActiveTerminal',
  'setDraftTerminals',
  'getSettings',
  'saveSettings',
  'askSideChat',
  'cancelSideChat',
  'closeSideChat',
  'getModelControl',
  'applyModelChange',
  'listCommands',
  'enqueueMessage',
  'steerMessage',
  'sendQueuedNow',
  'takeQueuedMessage',
  'removeQueuedMessage',
  'clearQueue',
  'listRewindPoints',
  'previewRewind',
  'executeRewind',
  'rewindForResend',
  'branchSession',
  'setScheduledSend',
  'cancelScheduledSend',
  'sendScheduledNow',
  'archiveTerminal',
  'listArchivedChats',
  'getArchivedTranscript',
  'loadEarlierArchivedTranscript',
  'reopenArchivedChat',
  'forgetArchivedChat',
  'searchTranscripts',
  'getPermissionState',
  'setPermissionMode',
  'listWorktreeBranches',
  'inspectWorktree',
  'removeWorktree',
  'getWorktreePrStatus',
] as const

export const HERDR_CONNECTION_STATES = [
  'connected',
  'disconnected',
  'unavailable',
  'disabled',
] as const

export type BridgeErrorCode =
  | 'unauthorized'
  | 'invalid_request'
  | 'not_configured'
  | 'herdr_error'
  | 'internal_error'

export type BridgeRequestScope = 'herdr' | 'workspace' | 'bridge' | 'ui'

export class BridgeRpcError extends Error {
  readonly code: BridgeErrorCode

  constructor(code: BridgeErrorCode, message: string) {
    super(message)
    this.name = 'BridgeRpcError'
    this.code = code
  }
}
