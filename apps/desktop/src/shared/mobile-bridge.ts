/**
 * Serializable IPC contract for the embedded Desktop Mobile Host Bridge
 * (`window.vela.mobileBridge` and `Settings › Mobile`).
 */

export const MOBILE_BRIDGE_REQUEST = 'vela:mobile-bridge:request'
export const MOBILE_BRIDGE_STATE = 'vela:mobile-bridge:state'

export type MobileBridgeStatus = 'stopped' | 'starting' | 'running' | 'error'

export type MobileBridgeErrorCode = 'port_in_use' | 'start_failed'

type MobileBridgeTailscaleStatus =
  | 'connected'
  | 'not_configured'
  | 'unavailable'

export type MobileBridgeTailscaleState = {
  status: MobileBridgeTailscaleStatus
  httpsUrl: string | null
  httpsPort: number
  canDisable: boolean
  error?: string
}

export type MobileBridgeNotificationState = {
  barkEnabled: boolean
  barkUrl: string
  barkGroup: string
  larkEnabled: boolean
  larkWebhookUrl: string
  larkHasSecret: boolean
  notifyOnBlocked: boolean
  notifyOnTurnComplete: boolean
}

export type MobileBridgeNotificationPatch = {
  barkEnabled?: boolean
  barkUrl?: string | null
  barkGroup?: string | null
  larkEnabled?: boolean
  larkWebhookUrl?: string | null
  /** Omit to keep the saved secret; pass string to replace; pass null to explicitly clear. */
  larkWebhookSecret?: string | null
  notifyOnBlocked?: boolean
  notifyOnTurnComplete?: boolean
}

export type MobileBridgeState = {
  enabled: boolean
  status: MobileBridgeStatus
  errorCode?: MobileBridgeErrorCode
  errorMessage?: string
  localBindAddress: string
  port: number
  serverId: string
  serverName: string
  connectedClients: number
  endpoint: string | null
  endpointVia: 'tailscale-serve' | null
  pairingUri: string | null
  qrMatrix: boolean[][] | null
  token: string | null
  tailscale: MobileBridgeTailscaleState
  notifications: MobileBridgeNotificationState
}

export type MobileBridgeTestResult = {
  ok: boolean
  error?: string
}

export type MobileBridgeRequest =
  | { method: 'getState' }
  | { method: 'refresh' }
  | { method: 'setEnabled'; enabled: boolean }
  | { method: 'enableTailscale' }
  | { method: 'disableTailscale' }
  | { method: 'rotateToken' }
  | { method: 'saveNotifications'; patch: MobileBridgeNotificationPatch }
  | { method: 'testNotification'; target: 'bark' | 'lark' }

export interface MobileBridgeApi {
  getState(): Promise<MobileBridgeState>
  refresh(): Promise<MobileBridgeState>
  setEnabled(enabled: boolean): Promise<MobileBridgeState>
  enableTailscale(): Promise<MobileBridgeState>
  disableTailscale(): Promise<MobileBridgeState>
  rotateToken(): Promise<MobileBridgeState>
  saveNotifications(
    patch: MobileBridgeNotificationPatch,
  ): Promise<MobileBridgeState>
  testNotification(target: 'bark' | 'lark'): Promise<MobileBridgeTestResult>
  onState(listener: (state: MobileBridgeState) => void): () => void
}
