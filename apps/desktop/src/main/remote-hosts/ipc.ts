/**
 * Electron main-process IPC bridge for `window.vela.remoteHosts`.
 *
 * - Registers `REMOTE_HOSTS_REQUEST` via `registerContractIpcHandler`
 *   (enforcing `isAuthorizedMainFrameSender`).
 * - Broadcasts sanitized `RemoteHostsEvent` updates on `REMOTE_HOSTS_EVENT`
 *   to live main windows (NEVER exposing auth tokens).
 * - Loads persisted remote hosts and initiates non-blocking auto-connect on
 *   startup, with clean teardown on `dispose()`.
 */

import { BrowserWindow } from 'electron'
import {
  REMOTE_HOSTS_EVENT,
  REMOTE_HOSTS_REQUEST,
  type RemoteHostSummary,
  type RemoteHostsEvent,
} from '../../shared/remote-hosts.ts'
import { registerContractIpcHandler } from '../contract-ipc.ts'
import { filterMainWindows } from '../notification-hud-model.ts'
import type { RemoteHostRegistry } from './registry.ts'
import {
  createRemoteHostsService,
  dispatchRemoteHostsRequest,
  type RemoteHostsHerdrSource,
  type RemoteHostsService,
} from './service.ts'

export type RemoteHostsIpcController = {
  readonly registry: RemoteHostRegistry
  readonly service: RemoteHostsService
  readonly ready: Promise<void>
  dispose(): void
}

export function setupRemoteHostsIpc(options: {
  registry: RemoteHostRegistry
  getHerdrClient?: () => RemoteHostsHerdrSource | undefined
  autoConnect?: boolean
}): RemoteHostsIpcController {
  const { registry } = options
  const service = createRemoteHostsService({
    registry,
    getHerdrClient: options.getHerdrClient,
  })

  let disposed = false

  const broadcast = (hosts: RemoteHostSummary[]) => {
    if (disposed) return
    const payload: RemoteHostsEvent = { type: 'hosts_updated', hosts }
    for (const win of filterMainWindows(BrowserWindow.getAllWindows())) {
      if (!win.isDestroyed()) {
        win.webContents.send(REMOTE_HOSTS_EVENT, payload)
      }
    }
  }

  const unsubscribeRegistry = registry.subscribe(broadcast)

  const ready = registry
    .load()
    .then(() => {
      if (disposed || options.autoConnect === false) return
      void registry.connectAll().catch((error) => {
        console.error('[remote-hosts:connectAll]', error)
      })
    })
    .catch((error) => {
      console.error('[remote-hosts:load]', error)
    })

  const requestHandler = registerContractIpcHandler({
    channel: REMOTE_HOSTS_REQUEST,
    unauthorizedMessage:
      'Rejected Remote Hosts IPC request from unauthorized frame',
    onRequest: async (_sender, request) => {
      await ready
      return await dispatchRemoteHostsRequest(service, request)
    },
  })

  return {
    registry,
    service,
    ready,
    dispose() {
      if (disposed) return
      disposed = true
      unsubscribeRegistry()
      requestHandler.dispose()
    },
  }
}
