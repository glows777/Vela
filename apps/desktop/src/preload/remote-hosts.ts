import { ipcRenderer } from 'electron'
import {
  REMOTE_HOSTS_EVENT,
  REMOTE_HOSTS_REQUEST,
  type RemoteHostsBridge,
  type RemoteHostsEvent,
  type RemoteHostsRequest,
} from '../shared/remote-hosts.ts'
import {
  createContractMethodProxy,
  createIpcEventSubscriber,
} from './contract-proxy.ts'

const ask = <TResult = unknown>(
  request: RemoteHostsRequest,
): Promise<TResult> =>
  ipcRenderer.invoke(REMOTE_HOSTS_REQUEST, request) as Promise<TResult>

/**
 * Pure preload bridge for `window.vela.remoteHosts` (strictly sanitized,
 * zero auth tokens cross IPC, zero runtime `zod`).
 */
export function createRemoteHostsBridge(): RemoteHostsBridge {
  return {
    ...createContractMethodProxy<
      Omit<RemoteHostsBridge, 'onEvent'>,
      RemoteHostsRequest
    >(ask, {
      list: [],
      addPairingUri: ['uri', 'name'],
      discoverFromHc: ['machine', 'port'],
      importFromHc: { args: ['machine'], pickFromLast: ['name', 'port'] },
      reconnect: ['hostId'],
      updateToken: {
        args: ['hostId'],
        pickFromLast: ['token', 'uri', 'baseUrl', 'name'],
      },
      remove: ['hostId'],
    }),
    onEvent: createIpcEventSubscriber<RemoteHostsEvent>(
      ipcRenderer,
      REMOTE_HOSTS_EVENT,
    ),
  }
}
