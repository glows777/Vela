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
export function engineLabel(id: string): string {
  return engines.find((engine) => engine.value === id)?.label ?? id
}

export type EngineAvailability = {
  id: string
  available: boolean
  reason?: string
}
