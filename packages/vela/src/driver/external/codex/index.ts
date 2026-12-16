import { z } from 'zod'
import { THINKING_LEVELS } from '../../../shared/provider-types.ts'
import { extractErrorDetail, zodErrorMessage } from '../error-detail.ts'
import type {
  NativeEvents,
  NativeOpen,
  NativeOptions,
  NativeProbe,
  NativeResult,
  ExternalPrompt as Prompt,
} from '../transport.ts'
import { type ExternalPeer, withSignal } from '../transport.ts'
import { decide } from './approvals.ts'
import { items } from './items.ts'
import { catalog } from './models.ts'
import { threadSettings } from './settings.ts'
import { openThread } from './thread.ts'
import { connect, type Frame, Refusal } from './wire.ts'

export async function probeCodex(options: NativeProbe): Promise<NativeOptions> {
  return catalog(await connect(options), options.previous, options.cwd)
}
function message({ id, text, images }: Prompt) {
  return {
    clientUserMessageId: id,
    input: [
      ...(text ? [{ type: 'text', text, text_elements: [] }] : []),
      ...images.map((i) => ({
        type: 'image',
        url: `data:${i.mimeType};base64,${i.data}`,
      })),
    ],
  }
}
const terminal = z.object({
  id: z.string(),
  status: z.enum(['completed', 'interrupted', 'failed']),
  items: z.array(z.unknown()).optional(),
  error: z.unknown().optional(),
})
const started = z.object({ turn: z.object({ id: z.string().min(1) }) })
const steered = z.object({ turnId: z.string() })
type Turn = ReturnType<typeof makeTurn>
function makeTurn(input: Prompt, blocks: ReturnType<typeof items>) {
  return {
    blocks,
    ids: [input.id],
    id: '',
    early: [] as Frame[],
    closed: false,
    cancelled: false,
    pending: new Map<unknown, AbortController>(),
    steers: new Set<Promise<boolean>>(),
    terminal: Promise.withResolvers<z.infer<typeof terminal>>(),
    ready: Promise.withResolvers<void>(),
  }
}

export async function openCodex(options: NativeOpen) {
  let active: Turn | undefined
  let changed: ((frame: Frame) => void) | undefined
  const secrets = options.control ? [options.control.token] : undefined
  const wire = await connect(
    options,
    (frame) => {
      if (frame.method === 'thread/settings/updated') changed?.(frame)
      const run = active
      if (!run || run.closed || frame.params.threadId !== thread.id) {
        if (frame.id != null) wire.reply(frame.id)
        return
      }
      if (!run.id) run.early.push(frame)
      else event(run, frame)
    },
    undefined,
    secrets,
  )
  wire.signal.addEventListener(
    'abort',
    () => {
      if (!options.branching && !options.signal.aborted)
        options.revoke(wire.signal.reason)
    },
    { once: true },
  )
  const available = options.branching
    ? undefined
    : await catalog(wire, null, options.cwd, options)

  const thread = await openThread(wire, options)
  const settings =
    thread.settings && threadSettings(wire, thread.id, thread.settings)
  changed = (frame) => {
    if (frame.params.threadId === thread.id)
      settings?.updated(frame.params.threadSettings)
  }
  async function set(
    category: Parameters<ExternalPeer['set']>[0],
    value: string,
  ) {
    if (active || !settings || !available)
      throw Error('Cannot change Codex options during a turn or branch')
    if (category === 'mode')
      throw Error(
        'Reopen the Codex thread with sessions.setMode to change its policy.',
      )
    const model = category === 'model' ? value : settings.model
    let level = category === 'thought_level' ? value : settings.effort
    const choice = available.models.find((m) => m.id === model)
    if (!choice) throw Error('Unavailable Codex model. Refresh model options.')
    if (level !== undefined && !choice.thinkingLevels?.includes(level)) {
      if (category === 'thought_level')
        throw Error('Unsupported Codex effort for the selected model')
      const supported = THINKING_LEVELS.filter((entry) =>
        choice.thinkingLevels?.includes(entry),
      )
      const order: readonly string[] = THINKING_LEVELS
      const rank = order.indexOf(level)
      level =
        supported.find((entry) => THINKING_LEVELS.indexOf(entry) >= rank) ??
        supported.at(-1)
    }
    try {
      await settings.set(model, level)
      return level
    } catch (error) {
      options.revoke(Error('Codex settings change failed. Reopen the session.'))
      throw error
    }
  }
  function event(run: Turn, frame: Frame) {
    const { method, params: p, id } = frame
    if (method === 'serverRequest/resolved') {
      run.pending.get(p.requestId)?.abort()
      run.pending.delete(p.requestId)
      return
    }
    let turnId: unknown = p.turnId
    if (method === 'turn/completed') {
      const parsed = z.object({ id: z.string() }).safeParse(p.turn)
      if (!parsed.success)
        throw Error(
          zodErrorMessage(
            'Invalid Codex turn/completed frame',
            parsed.error,
            'Update Codex.',
          ),
        )
      turnId = parsed.data.id
    }
    if (run.closed || turnId !== run.id || (run.cancelled && id != null)) {
      if (id != null) wire.reply(id)
      return
    }
    if (id != null) {
      const controller = new AbortController()
      run.pending.set(id, controller)
      const signal = AbortSignal.any([wire.signal, controller.signal])
      void decide(frame, options.ask, signal)
        .then((result) => {
          if (!signal.aborted) wire.reply(id, result)
        })
        .catch((error) => {
          if (!signal.aborted)
            options.revoke(
              error instanceof z.ZodError
                ? Error(
                    zodErrorMessage(
                      `Invalid Codex ${method} request`,
                      error,
                      'Update Codex.',
                    ),
                  )
                : error,
            )
        })
        .finally(() => run.pending.delete(id))
    } else if (method === 'turn/completed') {
      const parsed = terminal.safeParse(p.turn)
      if (!parsed.success)
        throw Error(
          zodErrorMessage(
            'Invalid Codex turn/completed frame',
            parsed.error,
            'Update Codex.',
          ),
        )
      const turn = parsed.data
      for (const item of turn.items ?? [])
        run.blocks.observe({ method: 'item/completed', params: { item } })
      run.closed = true
      run.terminal.resolve(turn)
    } else run.blocks.observe(frame)
  }
  return {
    id: thread.id,
    branch: thread.branch,
    async set(...args: Parameters<ExternalPeer['set']>) {
      await set(...args)
    },
    setModel: (ref: string) => set('model', ref),
    async prompt(
      input: Prompt,
      delta: Parameters<ExternalPeer['prompt']>[1],
      tool?: Parameters<ExternalPeer['prompt']>[2],
      events?: NativeEvents,
    ): Promise<NativeResult> {
      if (active || options.branching)
        throw Error('Codex session is busy or reserved for branching')
      const run = makeTurn(input, items(delta, tool, events))
      active = run
      const before = thread.tip
      thread.tip = undefined
      try {
        const response = await wire.request(
          'turn/start',
          {
            threadId: thread.id,
            ...message(input),
          },
          started,
        )
        run.id = response.turn.id
        for (const frame of run.early) event(run, frame)
        run.early.length = 0
        run.ready.resolve()
        const turn = await withSignal(run.terminal.promise, wire.signal)
        await Promise.all(run.steers)
        const { answer, usage, observed, answered } = run.blocks.finish()
        const report = { model: settings?.model, usage }
        if (run.cancelled || turn.status === 'interrupted')
          return { status: 'stopped', report }
        if (turn.status === 'failed') {
          const detail = extractErrorDetail(turn.error, secrets)
          return {
            status: 'failed',
            error: detail
              ? `Codex turn failed: ${detail}`
              : 'Codex turn failed. Check provider and authentication on the daemon host.',
            report,
          }
        }
        if (
          run.ids.some((id) => !observed.has(id)) ||
          (answered > 0 && answered < observed.size)
        )
          throw Error(
            'Codex completed without confirming every input. Check native history before retrying.',
          )
        thread.tip = turn.id
        return {
          status: 'completed',
          replyText: answer,
          resultId: turn.id,
          inputIds: run.ids,
          before:
            run.ids.length === 1 && input.inputIds.length === 1
              ? before
              : undefined,
          after: turn.id,
          report,
        }
      } finally {
        active = undefined
        run.ready.resolve()
        run.blocks.finish()
        for (const pending of run.pending.values()) pending.abort()
      }
    },
    async steer(input: Prompt) {
      const run = active
      if (!run) return false
      await run.ready.promise
      if (active !== run || run.closed || run.cancelled) return false
      const request = wire
        .request(
          'turn/steer',
          { threadId: thread.id, expectedTurnId: run.id, ...message(input) },
          steered,
        )
        .then((result) => {
          if (result.turnId !== run.id)
            throw Error('Codex accepted a steer on a different turn')
          run.ids.push(input.id)
          return true
        })
        .catch((error) => {
          if (error instanceof Refusal && error.inactive) return false
          options.revoke(error)
          throw error
        })
      run.steers.add(request)
      return request
    },
    async cancel() {
      const run = active
      if (!run || run.cancelled) return
      run.cancelled = true
      for (const pending of run.pending.values()) pending.abort()
      await run.ready.promise
      if (active === run && !run.closed)
        await wire.request(
          'turn/interrupt',
          { threadId: thread.id, turnId: run.id },
          z.object({}),
        )
    },
  }
}
