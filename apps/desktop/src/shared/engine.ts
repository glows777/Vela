export const engines = [
  { value: 'vela', label: 'Vela' },
  { value: 'claude-code', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'pi', label: 'pi' },
] as const
export type EngineId = (typeof engines)[number]['value']
export function isEngine(value: unknown): value is EngineId {
  return engines.some((engine) => engine.value === value)
}
export function usesNativeReceipts(driver?: string): boolean {
  return driver === 'codex' || driver === 'claude-code'
}

export type EngineChoice = {
  driver?: string
  model?: string
  thinkingLevel?: string
}
export type EngineAvailability = {
  id: string
  available: boolean
  reason?: string
}
export type EngineModels = {
  models: { id: string; name: string; thinkingLevels?: string[] }[]
  thinkingLevels: string[]
}

export type EngineCatalogRequest =
  | { method: 'listDrivers' }
  | {
      method: 'driverModels'
      driver: string
      sessionId?: string
      refresh?: boolean
    }

export interface EngineCatalogBridge {
  listDrivers(): Promise<EngineAvailability[]>
  driverModels(
    driver: string,
    sessionId?: string,
    refresh?: boolean,
  ): Promise<EngineModels>
}

export function workerChoice(project: {
  defaultDriver?: string
  defaultModel?: string | null
  defaultThinkingLevel?: string | null
  workerEngine?: EngineChoice
}): EngineChoice {
  const worker = project.workerEngine
  const main = project.defaultDriver ?? 'vela'
  const driver = worker?.driver ?? main
  return {
    driver,
    model:
      worker?.model ??
      (main === driver ? (project.defaultModel ?? undefined) : undefined),
    thinkingLevel:
      worker?.thinkingLevel ??
      (main === driver
        ? (project.defaultThinkingLevel ?? undefined)
        : undefined),
  }
}
