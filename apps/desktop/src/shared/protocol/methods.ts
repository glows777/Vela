/**
 * Static host protocol channel names, method lists, exposure policy helpers,
 * and shared RPC error types. Kept strictly free of runtime `zod` imports so
 * `preload` and `renderer` can import these constants and types safely without
 * bundling `zod`.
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

export const MODELS_CONFIG_REQUEST = 'vela:models-config:request'

export const THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
] as const

export const ARTIFACTS_REQUEST = 'vela:artifacts:request'

export const OPEN_ARTIFACTS_REQUEST = 'vela:open-artifacts:request'

export const OPEN_ARTIFACTS_HARNESS_NAME = 'vela'

export const OPEN_ARTIFACTS_EXTERNAL_HARNESSES = [
  'claude-code',
  'codex',
  'antigravity',
  'pi',
] as const

const HEX_ACCENT_RE = /^#[0-9a-fA-F]{6}$/

/** True when `value` is a canonical `#rrggbb` accent hex color accepted by Shell. */
export function isValidOpenArtifactsThemeAccent(value: string): boolean {
  return HEX_ACCENT_RE.test(value)
}

export const INTEGRATIONS_REQUEST = 'vela:integrations:request'

export const USAGE_REQUEST = 'vela:usage:request'

export const USAGE_METHODS = [
  'getStats',
  'getQuotas',
  'refresh',
  'getPreferences',
  'setIncludedEngines',
] as const

export const PROJECTS_REQUEST = 'vela:projects:request'

export const PROJECT_GOAL_MAX_CHARS = 8_000
export const PROJECT_INSTRUCTIONS_MAX_CHARS = 16_000
export const PROJECT_MEMORY_MAX_NOTE_CHARS = 16_000
export const LIBRARY_MIN_READ_CHUNK_BYTES = 4
export const LIBRARY_MAX_READ_CHUNK_BYTES = 4 * 1024 * 1024
export const P2P_MAX_BODY_CHARS = 32_000

export const PROJECTS_METHODS = [
  'info',
  'listProjects',
  'createProject',
  'updateProject',
  'archiveProject',
  'unarchiveProject',
  'deleteProject',
  'launchMain',
  'threads',
  'startProposedThread',
  'dismissProposedThread',
  'startAllProposedThreads',
  'spawn',
  'read',
  'steer',
  'resolve',
  'reopen',
  'cleanupWorktree',
  'getApproval',
  'resolveApproval',
  'adoptTerminal',
  'sleepThread',
  'wakeThread',
  'memory',
  'library',
  'message',
  'routines',
  'handoff',
  'instructions',
  'listMessages',
  'sendMessage',
  'stopTurn',
  'promoteQueuedMessage',
  'cancelQueuedMessage',
  'listRewindPoints',
  'previewRewind',
  'rewindMessage',
  'listSubscriptions',
  'setPresenceView',
] as const

export const HERDR_REQUEST = 'vela:herdr-request'
export const HERDR_SNAPSHOT = 'vela:herdr-snapshot'
export const HERDR_SNAPSHOT_DELTA = 'vela:herdr-snapshot-delta'
export const HERDR_ATTACH_EVENT = 'vela:herdr-attach-event'
export const HERDR_ATTACH_CONTROL = 'vela:herdr-attach-control'
export const HERDR_TRANSCRIPT_UPDATE = 'vela:herdr-transcript-update'
export const HERDR_LIVE_PREVIEW = 'vela:herdr-live-preview'
export const HERDR_REPLY_SUGGESTIONS = 'vela:herdr-reply-suggestions'
export const HERDR_STEP_SUMMARY = 'vela:herdr-step-summary'
export const HERDR_NAVIGATE_TERMINAL = 'vela:herdr-navigate-terminal'

/** Maximum raw byte length accepted by `terminal.put` (8 MiB). */
export const HERDR_MAX_PUT_BYTES = 8 * 1024 * 1024
export const HERDR_MAX_QUEUE_ITEMS = 20
export const HERDR_MAX_QUEUE_ATTACHMENTS = 16

export const HERDR_METHODS = [
  // Core terminal lifecycle, IO, machines, spaces, attach, settings
  'getSnapshot',
  'reconnect',
  'run',
  'launchAgent',
  'get',
  'kill',
  'rm',
  'restartTerminal',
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
  'setActiveTerminal',
  'setDraftTerminals',
  'getSettings',
  'saveSettings',
  // Transcript, approvals, side-chat, slash commands
  'getTranscript',
  'unwatchTranscript',
  'loadEarlierTranscript',
  'listTranscriptCandidates',
  'bindTranscript',
  'getApproval',
  'resolveApproval',
  'askSideChat',
  'cancelSideChat',
  'closeSideChat',
  'listCommands',
  'getReplySuggestions',
  'getStepSummaries',
  // Model / effort / mode control
  'getModelControl',
  'applyModelChange',
  // Operations (resume/sleep/wake/reconnect), follow-up queue, rewind/branch, scheduled send, archive
  'resumeTerminal',
  'sleepTerminal',
  'wakeTerminal',
  'reconnectDisconnected',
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
  // Cross-host transcript search & live permission tier
  'searchTranscripts',
  'getPermissionState',
  'setPermissionMode',
  // Rate-limit snoozed auto-resume
  'snoozeTerminal',
  'resumeSnoozedNow',
  'cancelSnooze',
  // Sidechain subagent JSONL drill-down
  'getSubagentTranscript',
  // Unified local + remote Git worktrees
  'listWorktreeBranches',
  'inspectWorktree',
  'removeWorktree',
  'getWorktreePrStatus',
  'lookupWorktreePr',
  'checkoutPrWorktree',
] as const

export const HERDR_CONNECTION_STATES = [
  'connected',
  'disconnected',
  'unavailable',
  'disabled',
] as const

type RpcExposure = 'bridge' | 'local-electron-only'

export type RpcMethodExposure = RpcExposure | readonly RpcExposure[]

export type RpcCallerContext = RpcExposure

export function isExposureAllowed(
  exposure: RpcMethodExposure,
  caller: RpcCallerContext,
): boolean {
  if (caller === 'local-electron-only') return true
  if (typeof exposure === 'string') {
    return exposure === 'bridge'
  }
  return exposure.includes(caller)
}

export function isBridgeExposed(exposure: RpcMethodExposure): boolean {
  return isExposureAllowed(exposure, 'bridge')
}

export type BridgeErrorCode =
  | 'unauthorized'
  | 'invalid_request'
  | 'not_configured'
  | 'herdr_error'
  | 'internal_error'

export type BridgeRequestScope =
  | 'herdr'
  | 'workspace'
  | 'bridge'
  | 'ui'
  | 'projects'
  | 'usage'
  | 'models'
  | 'artifacts'
  | 'openArtifacts'

export const LOCAL_ONLY_HOST_SCOPES = ['integrations'] as const

type LocalOnlyHostScope = (typeof LOCAL_ONLY_HOST_SCOPES)[number]

export type HostServiceScope = BridgeRequestScope | LocalOnlyHostScope

export class BridgeRpcError extends Error {
  readonly code: BridgeErrorCode

  constructor(code: BridgeErrorCode, message: string) {
    super(message)
    this.name = 'BridgeRpcError'
    this.code = code
  }
}
