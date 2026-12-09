import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { isAbsolute } from 'node:path'
import type { DriverTurnResult } from '../../runtime/driver.ts'
import { piWire } from './pi-wire.ts'
import { type ExternalPeer, withSignal } from './transport.ts'

export async function openPi(
  child: ChildProcessWithoutNullStreams,
  previous: string | null,
): Promise<ExternalPeer> {
  let active:
    | {
        delta: Parameters<ExternalPeer['prompt']>[1]
        settled: (result: DriverTurnResult) => void
        error?: string
        text: string
      }
    | undefined
  let queuedSteers = 0
  let queuedFollowUps = 0
  let steering = Promise.resolve()
  const wire = piWire(child, (frame) => {
    if (frame.type === 'queue_update') {
      queuedSteers = frame.steering?.length ?? 0
      queuedFollowUps = frame.followUp?.length ?? 0
    }
    if (
      frame.type === 'extension_ui_request' &&
      ['select', 'confirm', 'input', 'editor'].includes(frame.method ?? '')
    ) {
      child.stdin.write(
        `${JSON.stringify({ type: 'extension_ui_response', id: frame.id, cancelled: true })}\n`,
      )
    }
    if (!active) return
    const part = frame.assistantMessageEvent
    if (
      frame.type === 'message_update' &&
      part?.delta &&
      (part.type === 'text_delta' || part.type === 'thinking_delta')
    ) {
      if (part.type === 'text_delta') active.text += part.delta
      active.delta(part.type, part.delta, part.contentIndex)
    }
    if (frame.type === 'message_start' && frame.message?.role === 'assistant') {
      active.error = undefined
      active.text = ''
    }
    if (frame.type === 'message_end' && frame.message?.role === 'assistant') {
      if (frame.message.stopReason === 'error')
        active.error = frame.message.errorMessage || 'Pi inference failed'
      if (Array.isArray(frame.message.content))
        active.text = frame.message.content
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join('')
    }
    if (frame.type === 'auto_retry_end' && frame.success === false)
      active.error = frame.finalError || 'Pi retry failed'
    if (frame.type === 'agent_settled') {
      active.settled(
        frame.aborted
          ? { status: 'stopped' }
          : active.error
            ? { status: 'failed', error: active.error }
            : { status: 'completed', replyText: active.text },
      )
      active = undefined
    }
  })
  const file = async () => {
    const { sessionFile } = await wire.request('get_state')
    if (typeof sessionFile !== 'string' || !isAbsolute(sessionFile))
      throw Error('Pi did not return an absolute session file')
    return sessionFile
  }
  const id = await file()
  if (previous && id !== previous)
    throw Error('Pi resumed a different session file')
  return {
    id,
    async prompt(input, delta) {
      let resolve!: (result: DriverTurnResult) => void
      const settled = new Promise<DriverTurnResult>((done) => {
        resolve = done
      })
      active = { delta, text: '', settled: resolve }
      try {
        const result = await wire.request('prompt', {
          message: input.text,
          images: input.images,
        })
        if (result.disposition === 'handled')
          return { status: 'completed', silent: true }
        if (result.disposition !== 'started' && result.disposition !== 'queued')
          throw Error(`Unexpected pi prompt disposition: ${result.disposition}`)
        const resultAfterRetries = await withSignal(settled, wire.ended)
        await steering
        return resultAfterRetries
      } finally {
        active = undefined
      }
    },
    async steer(input) {
      if (!active) return false
      const owner = active
      const request = steering.then(async () => {
        if (active !== owner) return false
        const result = await wire.request('steer', {
          message: input.text,
          images: input.images,
        })
        if (result.disposition === 'handled') return true
        if (result.disposition !== 'queued')
          throw Error(`Unexpected pi steer disposition: ${result.disposition}`)
        if (active === owner || !queuedSteers) return true
        // A late steer can enter pi's queue after agent_settled. Reclaim that single
        // submission so the runtime owns its next prompt, including its images.
        if (queuedSteers !== 1 || queuedFollowUps)
          throw Error(
            'Pi settled with multiple pending inputs; cannot reclaim one steer',
          )
        const queue = await wire.request('clear_queue')
        if (!Array.isArray(queue.steering) || queue.steering.length !== 1)
          throw Error('Pi steering queue changed before recovery')
        return false
      })
      steering = request.then(
        () => {},
        () => {},
      )
      return request
    },
    async cancel() {
      await wire.request('abort')
    },
    async set(category, value) {
      if (category === 'mode')
        throw Error('Pi does not expose ACP session modes')
      if (category === 'thought_level') {
        const { levels } = await wire.request('get_available_thinking_levels')
        if (!Array.isArray(levels) || !levels.includes(value))
          throw Error(`Unavailable pi thinking level: ${value}`)
        await wire.request('set_thinking_level', { level: value })
        return
      }
      const slash = value.indexOf('/')
      if (slash < 1 || slash === value.length - 1)
        throw Error('Pi models require provider/modelId')
      await wire.request('set_model', {
        provider: value.slice(0, slash),
        modelId: value.slice(slash + 1),
      })
    },
    async branch(entry) {
      const response =
        entry === undefined
          ? await wire.request('clone')
          : await wire.request('fork', { entryId: entry })
      if (response.cancelled === true) return { cancelled: true }
      const childFile = await file()
      if (childFile === id)
        throw Error('Pi returned the parent session file after branching')
      return {
        cancelled: false,
        file: childFile,
        ...(typeof response.text === 'string' && {
          selectedText: response.text,
        }),
      }
    },
  }
}
