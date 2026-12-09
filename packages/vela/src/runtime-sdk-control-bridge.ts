import { createLocalExecutionEnv } from './driver/execution/local.ts'
import { createRuntimeTools } from './driver/runtime-tools.ts'
import {
  resolveRunInputMeta,
  resolveRunSilenceAndDepth,
} from './driver/runtime-turn.ts'
import type { listenForRuntimeControl } from './mcp/control-endpoint.ts'
import type { DriverTurnRequest } from './runtime/driver.ts'
import { externalDriverLocation } from './runtime/external-driver-location.ts'
import type { VelaRuntimeEngine } from './runtime/runtime.ts'
import type { CreateChildSession } from './runtime/worktrees/sessions.ts'
import type { ExternalDriverId } from './shared/external-drivers.ts'
import { toJsonSchema, validateToolInput } from './shared/tool-schema.ts'

const hubTools = [
  'session_start',
  'session_list',
  'session_read',
  'session_message',
  'session_forward',
]
const workerTools = ['subscriptions', 'timers', 'send_file', 'wait_for_input']

export function createControlBridge(
  engine: VelaRuntimeEngine,
  createChild: CreateChildSession,
) {
  let endpoint: ReturnType<typeof listenForRuntimeControl> | undefined
  let disposed = false
  return {
    async open(
      id: string,
      driver: ExternalDriverId,
      signal: AbortSignal,
      activeRun: () => DriverTurnRequest | undefined,
    ) {
      const session = engine.sessions.get(id)
      if (!session?.projectId || session.kind === 'chat') return
      signal.throwIfAborted()
      if (disposed) throw Error('Runtime Control bridge is closed')
      endpoint ??= import('./mcp/control-endpoint.ts')
        .then((module) => module.listenForRuntimeControl())
        .catch((error) => {
          endpoint = undefined
          throw error
        })
      const server = await endpoint
      signal.throwIfAborted()
      if (disposed) throw Error('Runtime Control bridge is closed')
      function scope() {
        signal.throwIfAborted()
        const caller = engine.sessions.get(id)
        const project =
          caller?.projectId && engine.projects.get(caller.projectId)
        if (
          !caller ||
          caller.archived ||
          caller.driver !== driver ||
          !project ||
          project.archived ||
          project.id !== session?.projectId
        )
          throw Error('Runtime Control session is unavailable')
        const location = externalDriverLocation(
          engine.db,
          driver,
          caller.projectId,
          caller.location,
        )
        const names =
          caller.kind === 'hub' && project.hubSessionId === id
            ? hubTools
            : caller.kind === 'work' || caller.kind === 'topic'
              ? workerTools
              : []
        return { names, location }
      }
      const tools = createRuntimeTools({
        db: engine.db,
        blobs: engine.blobs,
        eventBus: engine.eventBus,
        timers: engine.timers,
        subscriptions: engine.subscriptions,
        createChild: (input, publish) => {
          const run = activeRun()
          return createChild(input, (prepared, tree) => {
            // Worktree allocation can outlive the initiating turn or generation.
            if (
              !run ||
              run !== activeRun() ||
              run.abortSignal.aborted ||
              !scope().names.includes('session_start')
            )
              throw Error('Runtime Control scope changed before child creation')
            return publish(prepared, tree)
          })
        },
        scheduleSession: (sid) => engine.scheduleSession(sid),
        flushOutbox: () => activeRun()?.flushOutbox?.(),
        getChannelTimezone: (channel) =>
          engine.channelAdapter(channel)?.timezone,
        getRunContext: (sid) => {
          const run = activeRun()
          if (
            !run ||
            run.sessionId !== sid ||
            run.abortSignal.aborted ||
            !engine.db.get(
              "SELECT 1 FROM runs WHERE id=? AND session_id=? AND status='running' AND owner_token=?",
              run.runId,
              sid,
              run.ownerToken,
            )
          )
            return
          const meta = resolveRunInputMeta(engine.db, run)
          const state = resolveRunSilenceAndDepth(
            engine.db,
            run.runId,
            meta.handoffDepth ?? 0,
          )
          return {
            ...meta,
            ...state,
            runId: run.runId,
            projectId: run.projectId,
          }
        },
      })
      const grant = server.grant({
        async list() {
          const { names } = scope()
          return Promise.all(
            tools
              .filter((tool) => names.includes(tool.name))
              .map(async (tool) => ({
                name: tool.name,
                description: tool.description,
                inputSchema: {
                  ...(await toJsonSchema(tool.inputSchema)),
                  type: 'object' as const,
                },
                annotations: tool.annotations,
              })),
          )
        },
        async call(name, input) {
          const caller = scope()
          const tool = tools.find(
            (item) => item.name === name && caller.names.includes(name),
          )
          if (!tool) throw Error('Tool is unavailable for this session role')
          const run = activeRun()
          if (!run) throw Error('Runtime Control requires an active turn')
          const parsed = await validateToolInput(tool.inputSchema, input)
          const current = scope()
          if (run !== activeRun() || !current.names.includes(name))
            throw Error('Runtime Control scope changed')
          return tool.execute(parsed, {
            sessionId: id,
            signal: AbortSignal.any([signal, run.abortSignal]),
            requireEnv: async () => {
              if (!current.location)
                throw Error('send_file requires a session workspace')
              return createLocalExecutionEnv({ cwd: current.location.cwd })
            },
          })
        },
      })
      signal.addEventListener('abort', grant.revoke, { once: true })
      return { url: grant.url, token: grant.token }
    },
    async dispose() {
      disposed = true
      await (await endpoint)?.close()
    },
  }
}
