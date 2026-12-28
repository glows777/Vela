/**
 * Shared serializable IPC contract for direct `~/.vela` Models & Provider
 * configuration (`window.vela.modelsConfig`), decoupled from legacy `vela daemon`.
 *
 * Strictly free of runtime `zod`, Node, Electron, and Bun imports.
 */

import type {
  ModelSetup,
  ProviderApi,
  SettingsState,
  ThinkingLevel,
} from './bridge-settings.ts'
import type { EngineAvailability, EngineId } from './engine.ts'
import type { HerdrModelChoice } from './herdr-model.ts'

export const MODELS_CONFIG_REQUEST = 'vela:models-config:request'

export type DirectModelProviderInput = {
  name: string
  api: ProviderApi
  baseUrl: string
  models: Array<{
    id: string
    contextWindow?: number
    reasoning?: boolean
  }>
  apiKey?: string
}

export type DirectModelsConfigState = {
  folder: string
  files: { config: string; auth: string }
  model?: string
  thinkingLevel?: ThinkingLevel | 'max'
  defaultDriver: EngineId
  utilityModel?: string
  setup: SettingsState['setup']
  providers: SettingsState['providers']
}

export type ModelsConfigRequest =
  | { method: 'getState' }
  | { method: 'saveModel'; input: ModelSetup; verify?: boolean }
  | { method: 'upsertProvider'; input: DirectModelProviderInput }
  | {
      method: 'removeProvider'
      provider: string
      removeCredential?: boolean
    }
  | { method: 'listDrivers' }
  | { method: 'setDefaultDriver'; driver: EngineId }
  | { method: 'setUtilityModel'; utilityModel: string | null }
  | { method: 'listVelaModels' }

export interface ModelsConfigBridge {
  getState(): Promise<DirectModelsConfigState>
  saveModel(
    input: ModelSetup,
    options?: { verify?: boolean },
  ): Promise<DirectModelsConfigState>
  upsertProvider(
    input: DirectModelProviderInput,
  ): Promise<DirectModelsConfigState>
  removeProvider(
    provider: string,
    options?: { removeCredential?: boolean },
  ): Promise<DirectModelsConfigState>
  listDrivers(): Promise<EngineAvailability[]>
  setDefaultDriver(driver: EngineId): Promise<DirectModelsConfigState>
  setUtilityModel(utilityModel: string | null): Promise<DirectModelsConfigState>
  listVelaModels(): Promise<HerdrModelChoice[]>
}

/** Merges direct `~/.vela` models state onto an existing desktop `SettingsState`. */
export function mergeDirectModelsConfig(
  settings: SettingsState,
  direct: DirectModelsConfigState | undefined,
): SettingsState {
  if (!direct) return settings
  const next: SettingsState = {
    ...settings,
    folder: direct.folder,
    files: direct.files,
    setup: direct.setup,
    providers: direct.providers,
    defaultDriver: direct.defaultDriver,
  }
  if (direct.model !== undefined) next.model = direct.model
  else delete next.model
  if (direct.thinkingLevel !== undefined)
    next.thinkingLevel = direct.thinkingLevel
  else delete next.thinkingLevel
  if (direct.utilityModel !== undefined) next.utilityModel = direct.utilityModel
  else delete next.utilityModel
  return next
}
