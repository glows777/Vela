import type { VelaSettings } from './config/schema.ts'
import { createExternalAgentDriver } from './driver/external/agent-driver.ts'
import { discoverDrivers } from './driver/external/discovery.ts'
import { probeDriverModels } from './driver/external/model-probe.ts'
import { nativeBinding } from './driver/external/native-session.ts'
import { nativePeers } from './driver/external/peers.ts'
import { supportedThinkingLevels } from './providers/models/catalog.ts'
import type { ModelRegistry } from './providers/models/index.ts'
import { getBoundChannelForSession } from './runtime/channel-binding-lookup.ts'
import { externalDriverLocation } from './runtime/external-driver-location.ts'
import type { VelaRuntimeEngine } from './runtime/runtime.ts'
import type { CreateChildSession } from './runtime/worktrees/sessions.ts'
import { createControlBridge } from './runtime-sdk-control-bridge.ts'
import {
  type DriverInfo,
  type DriverModelOptions,
  externalDriverIds,
  isExternalDriver,
} from './shared/external-drivers.ts'
import type { VelaLogger } from './shared/logger.ts'
import { THINKING_LEVELS } from './shared/provider-types.ts'

export function createDriverCatalog(
  engine: VelaRuntimeEngine,
  settings: VelaSettings,
  hostEnv: NodeJS.ProcessEnv,
  models: ModelRegistry,
  createChild: CreateChildSession,
  logger: VelaLogger,
  workspaces: import('./runtime/worktrees/fork.ts').ForkWorkspaces,
) {
  let discovered = discoverDrivers(settings, hostEnv)
  let generation = 0
  let launcherConfig = JSON.stringify(settings.drivers)
  const bridge = createControlBridge(engine, createChild)
  const builtins = new Set(
    externalDriverIds.map((id) => {
      const driver = createExternalAgentDriver(
        id,
        engine,
        (channel) => ({ launch: discovered.launch(id, channel), generation }),
        workspaces,
        logger,
        bridge.open,
      )
      if (!engine.getDriver(id)) engine.registerDriver(driver)
      return driver
    }),
  )
  const lifetime = new AbortController()
  const cache = new Map<
    string,
    { started: number; result: Promise<Omit<DriverModelOptions, 'source'>> }
  >()
  return {
    async dispose() {
      lifetime.abort()
      cache.clear()
      try {
        await Promise.all([...builtins].map((driver) => driver.dispose?.()))
      } finally {
        await bridge.dispose()
      }
    },
    reload(next: VelaSettings) {
      discovered = discoverDrivers(next, hostEnv)
      const config = JSON.stringify(next.drivers)
      if (config !== launcherConfig) generation++
      launcherConfig = config
      cache.clear()
    },
    resolve(name: string) {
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
    },
    list(): DriverInfo[] {
      const list = new Map(discovered.list().map((info) => [info.id, info]))
      for (const driver of engine.registeredDrivers())
        list.set(driver.name, {
          id: driver.name,
          available: true,
          protocol: 'in-process',
          ...(builtins.has(driver) && list.get(driver.name)),
          registered: true,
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
      const registered = engine.getDriver(id)
      if ((registered && !builtins.has(registered)) || !isExternalDriver(id))
        throw Error(`Driver ${id} does not expose external model discovery`)
      if (
        nativePeers[id] &&
        session?.driver === id &&
        session.externalSessionId
      )
        nativeBinding(engine.db, session.id, session.externalSessionId)
      const location = externalDriverLocation(
        engine.db,
        id,
        session?.projectId,
        session?.location,
      )
      const cwd = location?.cwd ?? engine.agentDir
      const launch = discovered.launch(id, Boolean(channel))
      const key = JSON.stringify([
        id,
        sid,
        session?.externalSessionId,
        session?.model,
        cwd,
        channel ?? null,
        launch.identity,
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
        Boolean(channel),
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
