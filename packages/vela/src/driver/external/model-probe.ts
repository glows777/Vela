import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { SessionConfigOption } from '@agentclientprotocol/sdk/unstable'
import type {
  DriverModelOptions,
  ExternalDriverId,
} from '../../shared/external-drivers.ts'
import { connectAcp } from './acp.ts'
import { authenticationError } from './driver-helpers.ts'
import { nativePeers, processScope } from './peers.ts'
import { piFrames } from './pi-wire.ts'
import { type Launcher, withSignal } from './transport.ts'

type Options = Omit<DriverModelOptions, 'source'>

function choices(options: SessionConfigOption[], category: string) {
  const option = options.find((item) => item.category === category)
  if (option?.type !== 'select') return []
  return option.options
    .flatMap((group) => ('options' in group ? group.options : [group]))
    .map((choice) => ({ id: choice.value, name: choice.name }))
}

async function acpOptions(
  child: ChildProcessWithoutNullStreams,
  cwd: string,
  sessionId: string | null,
): Promise<Options> {
  const connection = await connectAcp(child)
  try {
    const init = await connection.agent.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
    })
    if (
      init.protocolVersion !== 1 ||
      !init.agentCapabilities?.sessionCapabilities?.options
    )
      throw Error(
        'Adapter does not advertise ACP v1 session/options. Update the official ACP adapter.',
      )
    const response = await connection.agent.request('session/options', {
      cwd,
      sessionId,
    })
    const options = response.configOptions ?? []
    return {
      models: choices(options, 'model'),
      modes: choices(options, 'mode'),
      thinkingLevels: choices(options, 'thought_level').map(
        (choice) => choice.id,
      ),
    }
  } finally {
    connection.close()
  }
}

async function piOptions(
  child: ChildProcessWithoutNullStreams,
): Promise<Options> {
  const commands = [
    'get_available_models',
    'get_available_thinking_levels',
  ] as const
  for (const type of commands)
    child.stdin.write(`${JSON.stringify({ type, id: type })}\n`)
  let models: Options['models'] | undefined
  let thinkingLevels: string[] | undefined
  for await (const frame of piFrames(child.stdout)) {
    if (
      frame.type !== 'response' ||
      !commands.includes(frame.id) ||
      frame.id !== frame.command
    )
      continue
    if (!frame.success)
      throw Error(`Pi rejected ${frame.command}: ${frame.error}`)
    if (frame.id === 'get_available_models') {
      if (!Array.isArray(frame.data?.models))
        throw Error('Invalid pi model list')
      models = frame.data.models.map(
        (model: { provider: string; id: string; name?: string }) => {
          if (
            typeof model.id !== 'string' ||
            typeof model.provider !== 'string'
          )
            throw Error('Invalid pi model identity')
          return {
            id: `${model.provider}/${model.id}`,
            name: model.name ?? model.id,
          }
        },
      )
    } else {
      if (
        !Array.isArray(frame.data?.levels) ||
        !frame.data.levels.every((level: unknown) => typeof level === 'string')
      )
        throw Error('Invalid pi thinking levels')
      thinkingLevels = frame.data.levels
    }
    if (models && thinkingLevels) return { models, thinkingLevels }
  }
  throw Error('Pi exited before completing model discovery')
}

export async function probeDriverModels(
  id: ExternalDriverId,
  launcher: Launcher,
  cwd: string,
  sessionId: string | null,
  lifetime: AbortSignal,
  channel = false,
): Promise<Options> {
  lifetime.throwIfAborted()
  const args =
    id === 'pi'
      ? [
          '--mode',
          'rpc',
          ...(sessionId ? ['--session', sessionId] : ['--no-session']),
        ]
      : []
  const scope = processScope(launcher, cwd)
  const timeout = AbortSignal.timeout(15_000)
  const signal = AbortSignal.any([lifetime, scope.signal, timeout])
  let options: Options
  try {
    const native = nativePeers[id]
    if (native) {
      options = await withSignal(
        native.probe({
          launch: launcher,
          cwd,
          previous: sessionId,
          signal,
          channel,
          spawn: scope.spawn,
        }),
        signal,
      )
    } else {
      const { child, ended } = scope.spawn(args)
      options = await withSignal(
        id === 'pi' ? piOptions(child) : acpOptions(child, cwd, sessionId),
        AbortSignal.any([signal, ended]),
      )
    }
  } catch (error) {
    lifetime.throwIfAborted()
    if (timeout.aborted)
      throw Error(
        `${id} model discovery timed out. Check that the CLI starts on the daemon host and retry.`,
      )
    // CLI output and protocol errors can contain credentials. Only relay known diagnostics.
    throw (
      authenticationError(id, error) ??
      Error(
        `Could not load ${id} models. Check that the CLI starts and supports model discovery on the daemon host, then retry.`,
      )
    )
  } finally {
    await scope.close()
  }
  if (!options.models.length)
    throw Error(
      `${id} returned no models. Check its provider configuration on the daemon host and retry.`,
    )
  return options
}
