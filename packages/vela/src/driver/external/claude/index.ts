import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type {
  ExternalPeer,
  ExternalPrompt,
  NativeOpen,
  NativeOptions,
  NativeProbe,
  NativeResult,
} from '../transport.ts'
import { credentials } from './credentials.ts'
import { claudeHistory } from './history.ts'
import { permissions } from './permissions.ts'
import { report, stream } from './stream.ts'
import { connect } from './wire.ts'

const modes = ['default', 'acceptEdits', 'plan', 'dontAsk']

export function claudeMode(value: string) {
  if (!modes.includes(value))
    throw Error(
      'Unsupported Claude permission mode. Choose an advertised mode with sessions.setMode.',
    )
  return value
}

function checkMode(actual: unknown, expected: string) {
  if (actual !== expected)
    throw Error(
      `Claude did not confirm permission mode ${expected}. Check managed policy and the Claude Code version, or choose an allowed mode with sessions.setMode.`,
    )
}

const models = z
  .array(
    z.object({
      value: z.string().min(1),
      displayName: z.string(),
      supportedEffortLevels: z.array(z.string()).optional(),
    }),
  )
  .min(1)
export async function probeClaude(
  options: NativeProbe,
): Promise<NativeOptions> {
  const auth = credentials(options, options.launch.env)
  await auth.check()
  const wire = connect(
    options,
    ['--no-session-persistence'],
    auth.env,
    auth.observe,
  )
  const init = await wire.request('initialize')
  auth.verify(init.account)
  const choices = models.parse(init.models).map((m) => ({
    id: m.value,
    name: m.displayName,
    thinkingLevels: m.supportedEffortLevels ?? [],
  }))
  return {
    models: choices,
    thinkingLevels: (choices.find((m) => m.id === 'default') ?? choices[0]!)
      .thinkingLevels,
    modes: modes.map((id) => ({ id, name: id })),
  }
}

type Frame = Record<string, unknown>
function turn(...callbacks: Parameters<typeof stream>) {
  return {
    pending: new Set<string>(),
    started: new Set<string>(),
    stopping: false,
    result: Promise.withResolvers<NativeResult>(),
    callbacks,
    output: stream(...callbacks),
  }
}

export async function openClaude(options: NativeOpen): Promise<ExternalPeer> {
  const id = z.uuid().parse(options.previous ?? randomUUID())
  const history = claudeHistory(options, id)
  const { control } = options
  const { historyRoot, branch } = history
  if (options.branching) {
    if (!options.previous || options.history !== 'confirmed')
      throw Error('A native Claude session is required to fork')
    const unavailable = async () => {
      throw Error('Cannot execute in a fork-only Claude session')
    }
    return {
      id,
      historyRoot,
      branch,
      prompt: unavailable,
      steer: unavailable,
      cancel: unavailable,
      set: unavailable,
    }
  }
  const mode =
    options.mode === null ? 'bypassPermissions' : claudeMode(options.mode)
  const resume = await history.resume()
  const args = [
    resume ? '--resume' : '--session-id',
    id,
    '--permission-mode',
    mode,
  ]
  if (options.sourceCwd) args.push('--system-prompt-snapshot', 'off')
  if (control?.guidance) args.push('--append-system-prompt', control.guidance)
  let active: ReturnType<typeof turn> | undefined
  let cost: number | undefined = resume ? undefined : 0
  let hasPrior = resume
  const results = new Set<string>()
  const auth = credentials(options, history.env)
  await auth.check()
  const wire = connect(
    options,
    args,
    auth.env,
    (frame) => {
      auth.observe(frame)
      receive(frame)
    },
    (error) => options.revoke(error),
  )
  const decisions = permissions(wire, options.ask, auth.check)
  wire.signal.addEventListener(
    'abort',
    () => {
      active?.output.stop()
      active?.result.reject(wire.signal.reason)
      active = undefined
    },
    { once: true },
  )

  function receive(frame: Frame) {
    if (frame.session_id && frame.session_id !== id)
      throw Error('Claude returned a different session identity')
    const run = active
    if (
      frame.type === 'control_request' ||
      frame.type === 'control_cancel_request'
    ) {
      decisions.handle(frame, !!run?.started.size && !run.stopping)
      return
    }
    if (!run || run.stopping || frame.parent_tool_use_id) return
    if (frame.type === 'command_lifecycle') {
      const uuid = z.string().parse(frame.command_uuid)
      if (!run.pending.has(uuid)) return
      if (frame.state === 'cancelled')
        throw Error('Claude cancelled a pending input')
      if (frame.state === 'started') run.started.add(uuid)
      return
    }
    if (frame.type !== 'result') {
      if (frame.type === 'assistant' && frame.error) return
      if (!run.started.size) return
      if (
        typeof frame.user_message_uuid === 'string' &&
        !run.pending.has(frame.user_message_uuid)
      )
        return
      run.output.frame(frame)
      return
    }
    const resultId = z.uuid().parse(frame.uuid)
    if (results.has(resultId)) return
    const inputIds = z.array(z.uuid()).min(1).parse(frame.user_message_uuids)
    if (!inputIds.some((key) => run.pending.has(key))) return
    if (
      new Set(inputIds).size !== inputIds.length ||
      !inputIds.every((key) => run.pending.has(key))
    )
      throw Error('Claude returned ambiguous input coverage')
    results.add(resultId)
    for (const key of inputIds) {
      run.pending.delete(key)
      run.started.delete(key)
    }
    decisions.clear()
    const failed = frame.is_error || frame.subtype !== 'success'
    const { model, after, replyText } = run.output.finish(
      failed ? '' : frame.result,
    )
    const usage = report(frame, model, cost)
    cost =
      typeof frame.total_cost_usd === 'number'
        ? frame.total_cost_usd
        : undefined
    const result: NativeResult = {
      status: failed ? 'failed' : 'completed',
      resultId,
      inputIds,
      after,
      before:
        hasPrior && inputIds.length === 1 ? `before:${inputIds[0]}` : undefined,
      report: usage,
      ...(failed
        ? {
            error:
              'Claude Code failed to complete the request. Check authentication and model availability.',
          }
        : { replyText }),
    }
    hasPrior = !!after
    if (run.pending.size) {
      const events = run.callbacks[2]
      if (!events)
        throw Error(
          'Claude received another result without an active result handler',
        )
      events.result(result)
      run.output = stream(...run.callbacks)
    } else {
      active = undefined
      run.result.resolve(result)
    }
  }
  async function send(run: ReturnType<typeof turn>, input: ExternalPrompt) {
    if (options.channel) await auth.check()
    if (active !== run || run.stopping) return false
    const key = z.uuid().parse(input.id)
    if (run.pending.has(key)) throw Error('Duplicate Claude input UUID')
    run.pending.add(key)
    await wire.send({
      type: 'user',
      uuid: key,
      session_id: id,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          { type: 'text', text: input.text },
          ...input.images.map((image) => ({
            type: 'image',
            source: {
              type: 'base64',
              media_type: image.mimeType,
              data: image.data,
            },
          })),
        ],
      },
    })
    return true
  }

  const init = await wire.request('initialize')
  auth.verify(init.account)
  checkMode(init.current_permission_mode, mode)
  if (control) {
    const response = await wire.request('mcp_set_servers', {
      servers: {
        vela_runtime: {
          type: 'http',
          url: control.url,
          headers: { Authorization: `Bearer ${control.token}` },
        },
      },
    })
    if (
      !Array.isArray(response.added) ||
      !response.added.includes('vela_runtime') ||
      Object.keys(response.errors ?? {}).length
    )
      throw Error(
        'Claude could not register Vela project tools. Reconnect this session.',
      )
  }
  return {
    id,
    historyRoot,
    branch,
    async prompt(input, delta, tool, events) {
      wire.signal.throwIfAborted()
      if (active) throw Error('Claude already has an active turn')
      const run = turn(delta, tool, events)
      active = run
      void send(run, input).catch(wire.fail)
      return run.result.promise
    },
    async steer(input) {
      const run = active
      if (!run?.pending.size || run.stopping) return false
      try {
        return await send(run, input)
      } catch (error) {
        wire.fail(error as Error)
        throw error
      }
    },
    async cancel() {
      const run = active
      if (!run || run.stopping) return
      run.stopping = true
      cost = undefined
      decisions.clear()
      run.output.stop()
      const response = await wire.request('interrupt', { cancel_queued: true })
      if (!Array.isArray(response.still_queued) || response.still_queued.length)
        throw Error('Claude did not confirm queue cancellation')
      active = undefined
      run.result.resolve({ status: 'stopped' })
    },
    async set(category, value) {
      if (category === 'model') {
        await wire.request('set_model', { model: value })
        return
      }
      if (category === 'thought_level') {
        const effortLevel = z
          .enum(['low', 'medium', 'high', 'xhigh', 'max'])
          .parse(value)
        await wire.request('apply_flag_settings', { settings: { effortLevel } })
        return
      }
      const response = await wire.request('set_permission_mode', {
        mode: claudeMode(value),
      })
      checkMode(response.mode, value)
    },
  }
}
