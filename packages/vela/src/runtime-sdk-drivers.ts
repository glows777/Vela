import { statSync } from 'node:fs'
import type { VelaSettings } from './config/schema.ts'
import { discoverDrivers } from './driver/external/discovery.ts'
import { probeDriverModels } from './driver/external/model-probe.ts'
import { supportedThinkingLevels } from './providers/models/catalog.ts'
import type { ModelRegistry } from './providers/models/index.ts'
import { getBoundChannelForSession } from './runtime/channel-binding-lookup.ts'
import { externalDriverLocation } from './runtime/external-driver-location.ts'
import type { VelaRuntimeEngine } from './runtime/runtime.ts'
import {
  type DriverInfo,
  type DriverModelOptions,
  isExternalDriver,
} from './shared/external-drivers.ts'
import { THINKING_LEVELS } from './shared/provider-types.ts'

export function createDriverCatalog(
  engine: VelaRuntimeEngine,
  settings: VelaSettings,
  hostEnv: NodeJS.ProcessEnv,
  models: ModelRegistry,
) {
  let discovered = discoverDrivers(settings, hostEnv)
  const lifetime = new AbortController()
  const cache = new Map<
    string,
    { started: number; result: Promise<Omit<DriverModelOptions, 'source'>> }
  >()
  return {
    dispose() {
      lifetime.abort()
      cache.clear()
    },
    reload(next: VelaSettings) {
      discovered = discoverDrivers(next, hostEnv)
      cache.clear()
    },
    list(): DriverInfo[] {
      const list = new Map(discovered.list().map((info) => [info.id, info]))
      for (const driver of engine.registeredDrivers())
        list.set(driver.name, {
          id: driver.name,
          available: true,
          registered: true,
          protocol: 'in-process',
          capabilities: { ...driver.capabilities },
        })
      return [...list.values()]
    },
    async models(
      id: string,
      options?: { sessionId?: string; refresh?: boolean },
    ): Promise<DriverModelOptions> {
      const sid = options?.sessionId
      const session = sid === undefined ? undefined : engine.sessions.get(sid)
      if (sid !== undefined && !session) throw Error(`Unknown session ${sid}`)
      const channel =
        session && getBoundChannelForSession(engine.db, session.id)
      if (id === 'vela')
        return {
          source: 'live',
          thinkingLevels: [],
          models: models.available(channel).map((model) => ({
            id: model.ref,
            name: model.name ?? model.id,
            thinkingLevels: supportedThinkingLevels(model, THINKING_LEVELS),
          })),
        }
      if (engine.getDriver(id) || !isExternalDriver(id))
        throw Error(`Driver ${id} does not expose external model discovery`)
      const location = externalDriverLocation(
        engine.db,
        id,
        session?.projectId,
        session?.location,
      )
      const cwd = location?.cwd ?? engine.agentDir
      const launch = discovered.launch(id, Boolean(channel))
      const stat = statSync(launch.command)
      const key = JSON.stringify([
        id,
        sid,
        cwd,
        channel ?? null,
        stat.ino,
        stat.mtimeMs,
        stat.size,
      ])
      const old = cache.get(key)
      if (!options?.refresh && old && Date.now() - old.started < 60_000)
        return { ...structuredClone(await old.result), source: 'cache' }
      const result = probeDriverModels(
        id,
        launch,
        cwd,
        session?.driver === id ? session.externalSessionId : null,
        lifetime.signal,
      )
      if (cache.size >= 128) cache.delete(cache.keys().next().value!)
      cache.set(key, { started: Date.now(), result })
      try {
        return { ...structuredClone(await result), source: 'live' }
      } catch (error) {
        if (cache.get(key)?.result === result) cache.delete(key)
        throw error
      }
    },
  }
}
