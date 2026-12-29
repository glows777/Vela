import { ipcRenderer } from 'electron'
import {
  REMOTE_HOSTS_EVENT,
  REMOTE_HOSTS_REQUEST,
  type RemoteHostsBridge,
  type RemoteHostsEvent,
  type RemoteHostsRequest,
} from '../shared/remote-hosts.ts'

const ask = <T>(request: RemoteHostsRequest): Promise<T> =>
  ipcRenderer.invoke(REMOTE_HOSTS_REQUEST, request) as Promise<T>

/**
 * Pure preload bridge for `window.vela.remoteHosts` (strictly sanitized,
 * zero auth tokens cross IPC, zero runtime `zod`).
 */
export function createRemoteHostsBridge(): RemoteHostsBridge {
  return {
    list: () => ask({ method: 'list' }),
    addPairingUri: (uri, name) =>
      ask({
        method: 'addPairingUri',
        uri,
        ...(name !== undefined ? { name } : {}),
      }),
    discoverFromHc: (machine, port) =>
      ask({
        method: 'discoverFromHc',
        machine,
        ...(port !== undefined ? { port } : {}),
      }),
    importFromHc: (machine, options) =>
      ask({
        method: 'importFromHc',
        machine,
        ...(options?.name !== undefined ? { name: options.name } : {}),
        ...(options?.port !== undefined ? { port: options.port } : {}),
      }),
    reconnect: (hostId) => ask({ method: 'reconnect', hostId }),
    updateToken: (hostId, input) =>
      ask({
        method: 'updateToken',
        hostId,
        ...(input.token !== undefined ? { token: input.token } : {}),
        ...(input.uri !== undefined ? { uri: input.uri } : {}),
        ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
      }),
    remove: (hostId) => ask({ method: 'remove', hostId }),
    onEvent(listener) {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        payload: RemoteHostsEvent,
      ) => listener(payload)
      ipcRenderer.on(REMOTE_HOSTS_EVENT, wrapped)
      return () => {
        ipcRenderer.off(REMOTE_HOSTS_EVENT, wrapped)
      }
    },
  }
}
