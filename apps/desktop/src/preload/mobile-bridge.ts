import { ipcRenderer } from 'electron'
import {
  MOBILE_BRIDGE_REQUEST,
  MOBILE_BRIDGE_STATE,
  type MobileBridgeApi,
  type MobileBridgeRequest,
  type MobileBridgeState,
} from '../shared/mobile-bridge.ts'

const ask = <T>(request: MobileBridgeRequest) =>
  ipcRenderer.invoke(MOBILE_BRIDGE_REQUEST, request) as Promise<T>

export function createMobileBridge(): MobileBridgeApi {
  return {
    getState: () => ask({ method: 'getState' }),
    refresh: () => ask({ method: 'refresh' }),
    setEnabled: (enabled) => ask({ method: 'setEnabled', enabled }),
    enableTailscale: () => ask({ method: 'enableTailscale' }),
    disableTailscale: () => ask({ method: 'disableTailscale' }),
    rotateToken: () => ask({ method: 'rotateToken' }),
    saveNotifications: (patch) => ask({ method: 'saveNotifications', patch }),
    testNotification: (target) => ask({ method: 'testNotification', target }),
    onState(listener) {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        state: MobileBridgeState,
      ) => listener(state)
      ipcRenderer.on(MOBILE_BRIDGE_STATE, wrapped)
      return () => {
        ipcRenderer.off(MOBILE_BRIDGE_STATE, wrapped)
      }
    },
  }
}
