import { ipcRenderer } from 'electron'
import {
  MOBILE_BRIDGE_REQUEST,
  MOBILE_BRIDGE_STATE,
  type MobileBridgeApi,
  type MobileBridgeRequest,
  type MobileBridgeState,
} from '../shared/mobile-bridge.ts'
import {
  createContractMethodProxy,
  createIpcEventSubscriber,
} from './contract-proxy.ts'

const ask = <TResult = unknown>(
  request: MobileBridgeRequest,
): Promise<TResult> =>
  ipcRenderer.invoke(MOBILE_BRIDGE_REQUEST, request) as Promise<TResult>

export function createMobileBridge(): MobileBridgeApi {
  return {
    ...createContractMethodProxy<
      Omit<MobileBridgeApi, 'onState'>,
      MobileBridgeRequest
    >(ask, {
      getState: [],
      refresh: [],
      setEnabled: ['enabled'],
      enableTailscale: [],
      disableTailscale: [],
      rotateToken: [],
      saveNotifications: ['patch'],
      testNotification: ['target'],
    }),
    onState: createIpcEventSubscriber<MobileBridgeState>(
      ipcRenderer,
      MOBILE_BRIDGE_STATE,
    ),
  }
}
