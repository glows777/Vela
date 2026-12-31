import type { AgentDriver } from './runtime/driver.ts'
import { assertDriverLocation } from './runtime/project-reconcile.ts'
import type { VelaRuntimeEngine } from './runtime/runtime.ts'
import type { VelaRuntime } from './runtime-sdk-types.ts'

type SessionControls = Pick<
  VelaRuntime['sessions'],
  'setModel' | 'setThinkingLevel' | 'fork' | 'clone'
>

export function resolveRegisteredDriver(
  engine: VelaRuntimeEngine,
  name: string,
): string {
  if (!engine.getDriver(name)) {
    const names = Array.from(
      engine.registeredDrivers(),
      (driver) => driver.name,
    )
    throw Error(
      `Driver "${name}" cannot run turns in this runtime. Registered drivers: ${names.join(', ')}.`,
    )
  }
  return name
}

export function driverSessionControls(
  engine: VelaRuntimeEngine,
  refresh: () => Promise<void>,
): SessionControls {
  const method = <K extends keyof SessionControls>(id: string, name: K) => {
    const session = engine.sessions.get(id)
    if (!session) throw Error(`Session ${id} not found`)
    const driver = engine.getDriver(session.driver)
    if (!driver) {
      throw Error(`Driver ${session.driver} does not support ${name}`)
    }
    assertDriverLocation(engine.db, driver, session.projectId, session.location)
    const control = driver.control
    const handler = control?.[name]
    if (!handler)
      throw Error(`Driver ${session.driver} does not support ${name}`)
    return handler.bind(control) as NonNullable<
      NonNullable<AgentDriver['control']>[K]
    >
  }
  return {
    async setModel(id, ref) {
      await refresh()
      return method(id, 'setModel')(id, ref)
    },
    async setThinkingLevel(id, level) {
      await refresh()
      return method(id, 'setThinkingLevel')(id, level)
    },
    async fork(id, entry, opts) {
      return method(id, 'fork')(id, entry, opts)
    },
    async clone(id, opts) {
      return method(id, 'clone')(id, opts)
    },
  }
}
