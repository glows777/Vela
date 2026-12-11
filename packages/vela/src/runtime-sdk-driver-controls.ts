import { z } from 'zod'
import { clearExternalMode } from './driver/external/driver-helpers.ts'
import { requireBlankSession } from './runtime/blank-session.ts'
import type { AgentDriver } from './runtime/driver.ts'
import { externalDriverLocation } from './runtime/external-driver-location.ts'
import type { VelaRuntimeEngine } from './runtime/runtime.ts'
import type { VelaRuntime } from './runtime-sdk-types.ts'

type SessionControls = Pick<
  VelaRuntime['sessions'],
  'setModel' | 'setThinkingLevel' | 'setMode' | 'fork' | 'clone'
>

export function driverSessionControls(
  engine: VelaRuntimeEngine,
  refresh: () => Promise<void>,
): SessionControls & Pick<VelaRuntime['sessions'], 'setDriver'> {
  const method = <K extends keyof SessionControls>(id: string, name: K) => {
    const session = engine.sessions.get(id)
    if (!session) throw Error(`Session ${id} not found`)
    externalDriverLocation(
      engine.db,
      session.driver,
      session.projectId,
      session.location,
    )
    const control = engine.getDriver(session.driver)?.control
    const handler = control?.[name]
    if (!handler)
      throw Error(`Driver ${session.driver} does not support ${name}`)
    return handler.bind(control) as NonNullable<
      NonNullable<AgentDriver['control']>[K]
    >
  }
  return {
    async setDriver(id, driver, options = {}) {
      await refresh()
      const text = z.string().trim().min(1)
      const choice = z
        .object({ model: text.nullish(), thinkingLevel: text.nullish() })
        .strict()
        .parse(options)
      if (!engine.getDriver(driver)) throw Error(`Unknown driver ${driver}`)
      return engine.db.transaction(() => {
        const session = requireBlankSession(engine.db, engine.sessions.get(id))
        externalDriverLocation(
          engine.db,
          driver,
          session.projectId,
          session.location,
        )
        const previous = engine.getDriver(session.driver)?.control
        if (
          engine.isSessionBusy(id) ||
          engine.admission.isPreparingFirstPrompt(id) ||
          previous?.hasWorktreeWriter?.(id)
        )
          throw Error('Session is busy')
        const same = session.driver === driver
        engine.db.run(
          'UPDATE sessions SET driver=?,model=?,thinking_level=?,updated_at=? WHERE id=?',
          driver,
          choice.model === undefined && same
            ? session.model
            : (choice.model ?? null),
          choice.thinkingLevel === undefined && same
            ? session.thinkingLevel
            : (choice.thinkingLevel ?? null),
          new Date().toISOString(),
          id,
        )
        if (!same) clearExternalMode(engine.db, id)
        engine.db.afterCommit(() => previous?.invalidateSessionResources?.(id))
        return engine.sessions.get(id)!
      })
    },
    async setModel(id, ref) {
      await refresh()
      return method(id, 'setModel')(id, ref)
    },
    async setThinkingLevel(id, level) {
      await refresh()
      return method(id, 'setThinkingLevel')(id, level)
    },
    async setMode(id, mode) {
      await refresh()
      return method(id, 'setMode')(id, mode)
    },
    async fork(id, entry, opts) {
      return method(id, 'fork')(id, entry, opts)
    },
    async clone(id, opts) {
      return method(id, 'clone')(id, opts)
    },
  }
}
