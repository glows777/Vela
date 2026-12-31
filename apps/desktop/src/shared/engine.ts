const engines = [
  { value: 'vela', label: 'Vela' },
  { value: 'claude-code', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'pi', label: 'pi' },
] as const
export type EngineId = (typeof engines)[number]['value']
export function isEngine(value: unknown): value is EngineId {
  return engines.some((engine) => engine.value === value)
}
