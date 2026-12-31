/**
 * Shared serializable IPC contract for direct `~/.vela` Models & Provider
 * configuration (`window.vela.modelsConfig`), decoupled from legacy `vela daemon`.
 *
 * Strictly free of runtime `zod`, Node, Electron, and Bun imports.
 */

import type {
  ModelSetup,
  SettingsState,
  ThinkingLevel,
} from './bridge-settings.ts'
import type { EngineId } from './engine.ts'
import type { HerdrModelChoice } from './herdr-model.ts'
import type { InferContractParamsUnion } from './protocol/contract.ts'
import type { modelsRpcContract } from './protocol/models-contract.ts'

export { MODELS_CONFIG_REQUEST } from './protocol/methods.ts'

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

export type ModelsConfigRequest = InferContractParamsUnion<
  typeof modelsRpcContract.methods
>

export interface ModelsConfigBridge {
  getState(): Promise<DirectModelsConfigState>
  saveModel(
    input: ModelSetup,
    options?: { verify?: boolean },
  ): Promise<DirectModelsConfigState>
  removeProvider(
    provider: string,
    options?: { removeCredential?: boolean },
  ): Promise<DirectModelsConfigState>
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
