import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import type { SessionConfigOption } from '@agentclientprotocol/sdk/unstable'
import type {
  DriverModelOptions,
  ExternalDriverId,
} from '../../shared/external-drivers.ts'
import { signalProcessTree } from '../tools/process-tree.ts'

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
  const { ClientApp, ndJsonStream, PROTOCOL_VERSION } = await import(
    '@agentclientprotocol/sdk/unstable'
  )
  const connection = new ClientApp().connect(
    ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ),
  )
  try {
    const init = await connection.agent.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
    })
    if (
      init.protocolVersion !== PROTOCOL_VERSION ||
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
      thinkingLevels: choices(options, 'thought_level').map(
        (choice) => choice.id,
      ),
    }
  } finally {
    connection.close()
  }
}

async function* piFrames(stream: Readable) {
  const limit = 8 * 1024 * 1024
  let pending = ''
  for await (const chunk of stream.setEncoding('utf8')) {
    const lines = (pending + chunk).split('\n')
    pending = lines.pop()!
    if (Buffer.byteLength(pending) > limit)
      throw Error('Pi response exceeds 8 MiB')
    for (const line of lines) {
      if (Buffer.byteLength(line) > limit)
        throw Error('Pi response exceeds 8 MiB')
      if (line.trim()) yield JSON.parse(line)
    }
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
  launcher: { command: string; args: string[]; env: NodeJS.ProcessEnv },
  cwd: string,
  sessionId: string | null,
  lifetime: AbortSignal,
): Promise<Options> {
  lifetime.throwIfAborted()
  const args =
    id === 'pi'
      ? [...launcher.args, '--mode', 'rpc', '--no-session']
      : launcher.args
  const child = spawn(launcher.command, args, {
    cwd,
    env: launcher.env,
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: 'pipe',
    signal: lifetime,
  })
  child.stderr.resume()
  const failure = new Promise<never>((_, reject) => {
    child.once('error', reject)
    child.stdin.on('error', reject)
  })
  const closed = new Promise<void>((resolve) =>
    child.once('close', () => resolve()),
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      id === 'pi' ? piOptions(child) : acpOptions(child, cwd, sessionId),
      failure,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(Error(`${id} model discovery timed out`)),
          15_000,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
    await signalProcessTree(child, 'SIGKILL')
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
    await closed
  }
}
