/**
 * Static host protocol channel names, method lists, and shared RPC error types.
 * Kept strictly free of runtime `zod` imports so `preload` and `renderer` can
 * import these constants and types safely without bundling `zod`.
 */

export const WORKSPACE_INSPECTOR_REQUEST = 'vela:workspace-inspector:request'

export const WORKSPACE_INSPECTOR_METHODS = [
  'gitStatus',
  'gitDiff',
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

export type BridgeRequestScope = 'herdr' | 'workspace' | 'bridge'

export class BridgeRpcError extends Error {
  readonly code: BridgeErrorCode

  constructor(code: BridgeErrorCode, message: string) {
    super(message)
    this.name = 'BridgeRpcError'
    this.code = code
  }
}
