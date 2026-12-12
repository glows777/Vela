import {
  driverBusy,
  inspectWork,
  updateControls,
} from '../runtime/update-admission.ts'
import type { LocalVelaRuntime } from '../runtime-sdk-types.ts'
import type { VelaLogger } from '../shared/logger.ts'
import type { DaemonLarkHost } from './lark-host.ts'
import type { DaemonHello } from './protocol.ts'
import type { DaemonRpcHandler } from './server-handlers.ts'
import { holdsFence } from './update-fence.ts'
import type { DaemonWebhooksHost } from './webhooks-host.ts'

export function updateGate(opts: {
  runtime: LocalVelaRuntime
  hello: DaemonHello
  larkHost?: DaemonLarkHost
  webhooksHost?: DaemonWebhooksHost
  logger: VelaLogger
  changing: () => boolean
  close: () => Promise<void>
}) {
  const { runtime, hello, larkHost, webhooksHost, logger } = opts
  const control = updateControls.get(runtime)
  if (!control) throw Error('Daemon update admission is unavailable')
  const { agentDir, instanceId } = hello
  let active = 0
  let prepared: string | undefined
  let watch: ReturnType<typeof setInterval> | undefined
  let stopping = false
  let started = false
  let reloadPending = false
  async function run<T>(action: () => T | Promise<T>) {
    if (prepared)
      throw Error('Vela is switching versions. Retry after reconnecting.')
    active++
    try {
      return await action()
    } finally {
      active--
    }
  }
  const reload = () => {
    reloadPending = !!prepared
    return prepared ? Promise.resolve() : run(() => runtime.reloadConfig())
  }
  const release = () => {
    if (stopping) return
    clearInterval(watch)
    prepared = undefined
    control.admission.resumeAfterUpdate()
    if (reloadPending)
      void reload().catch((error) =>
        logger.warn(`[daemon] Deferred config reload failed: ${error}`),
      )
  }
  const inspect = () => {
    if (!started || opts.changing())
      return { busy: 'service startup or configuration' }
    if (active || larkHost?.receiving) return { busy: 'in-flight request' }
    const work = inspectWork(control.db)
    const driver = driverBusy.get(control.db)
    if (!driver) throw Error('Cannot check driver activity')
    if (work.jobs) return { busy: 'background job' }
    if (work.runs) return { busy: 'active turn' }
    if (work.processing || work.sending) return { busy: 'in-flight delivery' }
    const busy = control.updateBusy() ?? (driver() ? 'driver work' : undefined)
    return { busy, work }
  }
  const lifecycle: Record<string, DaemonRpcHandler> = {
    'update.ready': async ({ id }) => {
      if (!holdsFence(agentDir, id, 'restarting', instanceId))
        throw Error('Unverified replacement instance')
      if (!started || opts.changing()) return { ready: false }
      const channels = await runtime.channels.list()
      const hooks = webhooksHost?.status()
      const offline = channels.find((c) => c.enabled && !c.connected)
      if (offline)
        return { ready: false, reason: `${offline.name} is not connected` }
      if (hooks?.enabled && !hooks.listening)
        return { ready: false, reason: 'Webhook receiver is unavailable' }
      inspectWork(control.db)
      return {
        ready: true,
        hello,
        schema: control.db.schemaVersion,
        channels: channels.filter((c) => c.enabled).map((c) => c.name),
        webhooks: !!hooks?.listening,
      }
    },
    'update.release': ({ id }) => {
      if (prepared === id) release()
      return { released: !prepared }
    },
    'update.prepare': async ({ id, instance }) => {
      const channels = (await runtime.channels.list())
        .filter((c) => c.enabled)
        .map((c) => c.name)
      const webhooks = !!webhooksHost?.status().enabled
      if (instance !== instanceId || !holdsFence(agentDir, id, 'waiting'))
        throw Error('Stale update request')
      if (prepared && prepared !== id) throw Error('Another update is pending')
      const state = inspect()
      if (state.busy || prepared) return { ...state, prepared: prepared === id }
      // No await between checking workers and gating every new turn.
      control.admission.pauseForUpdate()
      prepared = id
      watch = setInterval(() => {
        try {
          if (
            !holdsFence(agentDir, id, 'waiting') &&
            !holdsFence(agentDir, id, 'stopping')
          )
            release()
        } catch (error) {
          logger.warn(`[daemon] Cannot verify update lease: ${error}`)
          release()
        }
      }, 500)
      watch.unref()
      return { ...state, prepared: true, channels, webhooks }
    },
    'dev.refresh': ({ instance }) => {
      if (
        hello.environment !== 'Vela Dev' ||
        instance !== instanceId ||
        prepared ||
        stopping
      )
        throw Error('Cannot refresh this service. Check vela daemon status.')
      const { busy } = inspect()
      if (busy) return { busy }
      control.admission.pauseForUpdate()
      prepared = instance
      return stop()
    },
    'update.stop': ({ id, instance }) => {
      if (
        !prepared ||
        id !== prepared ||
        instance !== instanceId ||
        !holdsFence(agentDir, id, 'stopping')
      )
        throw Error('Update admission expired')
      const { busy } = inspect()
      if (busy) return { stopping: false, busy }
      return stop()
    },
  }
  function stop() {
    stopping = true
    clearInterval(watch)
    // Seal transport intake before yielding. Its pending queue is empty.
    const shutdown = larkHost?.stop()
    setImmediate(
      () =>
        void Promise.resolve(shutdown)
          .then(opts.close)
          .catch((error) =>
            logger.error(`[daemon] Update shutdown failed: ${error}`),
          ),
    )
    return { stopping: true }
  }

  return {
    markStarted: () => {
      started = true
    },
    reload,
    wrap(handlers: Record<string, DaemonRpcHandler>) {
      for (const [name, handler] of Object.entries(handlers)) {
        if (name !== 'daemon.hello' && name !== 'daemon.stop')
          handlers[name] = (p, c) => run(() => handler(p, c))
      }
      return Object.assign(handlers, lifecycle)
    },
  }
}
