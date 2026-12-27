const RETIRED_EXTERNAL_DRIVERS = ['claude-code', 'codex', 'pi'] as const

export function isRetiredExternalDriver(id: string): boolean {
  return (RETIRED_EXTERNAL_DRIVERS as readonly string[]).includes(id)
}

export function retiredExternalDriverError(
  id: string,
  registeredNames?: readonly string[],
): Error {
  const registered = registeredNames?.length
    ? ` Registered drivers: ${registeredNames.join(', ')}.`
    : ''
  return new Error(
    `Headless external driver "${id}" was retired from @glows777/vela. Use the built-in "vela" driver, register a custom AgentDriver, or run external CLIs through Vela Desktop / Herdr.${registered}`,
  )
}
