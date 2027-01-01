/**
 * Typed IPC contract for `window.vela.remoteScreen`.
 *
 * Security invariants:
 * - Zero Bearer tokens cross into the Renderer process; all remote
 *   `/v1/screen/ws` connections are opened in Main Process with
 *   `Authorization: Bearer <token>` headers.
 * - Lock-screen unlock passwords are sent one-shot via `send()` and never
 *   logged, stored, or echoed in errors.
 * - System Settings deep-links are strictly allowlisted to macOS Screen
 *   Recording and Accessibility privacy panes.
 */

import type { RemoteHostId } from './remote-hosts.ts'
import type {
  ScreenHostMessage,
  ScreenPermissionsStatus,
  ScreenViewerMessage,
  ScreenViewSize,
} from './screen-protocol.ts'

export const REMOTE_SCREEN_REQUEST = 'vela:remote-screen:request'
export const REMOTE_SCREEN_EVENT = 'vela:remote-screen:event'

export type RemoteScreenSessionState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'error'

export type RemoteScreenErrorCode =
  | 'self_mirror'
  | 'auth_required'
  | 'forbidden'
  | 'not_found'
  | 'host_unknown'
  | 'policy_rejected'
  | 'disconnected'
  | 'invalid_message'
  | 'connection_failed'

export type RemoteScreenSystemPermissionPane =
  | 'screen_recording'
  | 'accessibility'

export type RemoteScreenConnectOptions = {
  displayId?: number
  windowId?: number
  fit?: ScreenViewSize
}

export type RemoteScreenConnectResult = {
  sessionId: string
  hostId: RemoteHostId
  hostName: string
}

export type RemoteScreenEvent =
  | {
      type: 'state'
      sessionId: string
      hostId: RemoteHostId
      state: RemoteScreenSessionState
      errorCode?: RemoteScreenErrorCode
      error?: string
      fatal?: boolean
    }
  | {
      type: 'message'
      sessionId: string
      message: ScreenHostMessage
    }
  | {
      type: 'frame'
      sessionId: string
      seq: number
      width: number
      height: number
      bytes: Uint8Array
    }
  | {
      type: 'fullscreen'
      fullscreen: boolean
    }

export type RemoteScreenRequest =
  | {
      method: 'connect'
      hostId: RemoteHostId
      options?: RemoteScreenConnectOptions
    }
  | { method: 'disconnect'; sessionId: string }
  | { method: 'send'; sessionId: string; message: ScreenViewerMessage }
  | { method: 'probeLocalPermissions' }
  | {
      method: 'openSystemPermissionSettings'
      pane: RemoteScreenSystemPermissionPane
    }
  | { method: 'setWindowFullscreen'; fullscreen: boolean }
  | { method: 'readLocalClipboardText' }

export interface RemoteScreenBridge {
  connect(
    hostId: RemoteHostId,
    options?: RemoteScreenConnectOptions,
  ): Promise<RemoteScreenConnectResult>
  disconnect(sessionId: string): Promise<void>
  send(sessionId: string, message: ScreenViewerMessage): Promise<void>
  probeLocalPermissions(): Promise<ScreenPermissionsStatus>
  openSystemPermissionSettings(
    pane: RemoteScreenSystemPermissionPane,
  ): Promise<void>
  setWindowFullscreen(fullscreen: boolean): Promise<boolean>
  readLocalClipboardText(): Promise<string>
  onEvent(listener: (event: RemoteScreenEvent) => void): () => void
}
