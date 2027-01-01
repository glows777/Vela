import { ipcRenderer } from 'electron'
import {
  REMOTE_SCREEN_EVENT,
  REMOTE_SCREEN_REQUEST,
  type RemoteScreenBridge,
  type RemoteScreenEvent,
  type RemoteScreenRequest,
} from '../shared/remote-screen-bridge.ts'
import {
  createContractMethodProxy,
  createIpcEventSubscriber,
} from './contract-proxy.ts'

const ask = <TResult = unknown>(
  request: RemoteScreenRequest,
): Promise<TResult> =>
  ipcRenderer.invoke(REMOTE_SCREEN_REQUEST, request) as Promise<TResult>

/**
 * Pure preload bridge for `window.vela.remoteScreen`.
 * Zero Bearer tokens cross IPC; all `/v1/screen/ws` sockets live in Main Process.
 */
export function createRemoteScreenBridge(): RemoteScreenBridge {
  return {
    ...createContractMethodProxy<
      Omit<RemoteScreenBridge, 'onEvent'>,
      RemoteScreenRequest
    >(ask, {
      connect: ['hostId', 'options'],
      disconnect: ['sessionId'],
      send: ['sessionId', 'message'],
      probeLocalPermissions: [],
      openSystemPermissionSettings: ['pane'],
      setWindowFullscreen: ['fullscreen'],
      readLocalClipboardText: [],
    }),
    onEvent: createIpcEventSubscriber<RemoteScreenEvent>(
      ipcRenderer,
      REMOTE_SCREEN_EVENT,
    ),
  }
}
