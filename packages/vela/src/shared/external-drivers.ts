export const externalDriverIds = ['claude-code', 'codex', 'pi'] as const
export type ExternalDriverId = (typeof externalDriverIds)[number]

export function isExternalDriver(id: string): id is ExternalDriverId {
  return externalDriverIds.some((external) => external === id)
}

export interface DriverInfo {
  id: string
  /** Whether the launcher was found (or a driver was registered in process). */
  available: boolean
  /** Whether this runtime can execute turns with this driver. */
  registered: boolean
  reason?: string
  protocol: 'codex-app-server' | 'claude-stream-json' | 'pi-rpc' | 'in-process'
  capabilities: {
    steer: boolean
    approval: boolean
    recovery: 'step' | 'turn'
    executionEnv: 'managed' | 'self'
  }
}

export interface DriverModelOptions {
  models: { id: string; name: string; thinkingLevels?: string[] }[]
  /** Options for the active/default model reported by the probe. */
  thinkingLevels: string[]
  modes?: { id: string; name: string }[]
  source: 'live' | 'cache'
}
