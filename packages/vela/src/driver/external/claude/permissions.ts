import { z } from 'zod'
import type { AskExternal } from '../decisions.ts'
import { elicit } from '../questions.ts'
import type { connect } from './wire.ts'

const tool = z.object({
  subtype: z.literal('can_use_tool'),
  tool_name: z.string(),
  input: z.record(z.string(), z.unknown()),
  tool_use_id: z.string().optional(),
})
const denied = {
  behavior: 'deny',
  message: 'Permission was not granted by the user.',
}
async function decide(raw: unknown, ask: AskExternal, signal: AbortSignal) {
  const form = z
    .object({
      subtype: z.literal('elicitation'),
      mcp_server_name: z.string(),
      message: z.string(),
      mode: z.enum(['form', 'url']).optional(),
      requested_schema: z.record(z.string(), z.unknown()).optional(),
    })
    .safeParse(raw)
  if (form.success) {
    const { message, mode, requested_schema, mcp_server_name } = form.data
    if (mode === 'url' || !requested_schema) return { action: 'cancel' }
    return elicit(
      {
        mode: 'form',
        message: `${mcp_server_name}: ${message}`,
        requestedSchema: requested_schema,
      },
      ask,
      signal,
    )
  }
  const parsed = tool.safeParse(raw)
  if (!parsed.success) return denied
  const request = parsed.data
  const answer = await ask(
    {
      kind: 'permission',
      request,
      fields: [
        {
          key: 'option',
          question: `Allow Claude to use ${request.tool_name}?\n${JSON.stringify(request.input)}`,
          type: 'string',
          required: true,
          options: [
            { id: 'allow', label: 'Allow once' },
            { id: 'deny', label: 'Deny' },
          ],
        },
      ],
    },
    signal,
  )
  const allowed = z.object({
    outcome: z.object({
      outcome: z.literal('selected'),
      optionId: z.literal('allow'),
    }),
  })
  return allowed.safeParse(answer).success
    ? { behavior: 'allow', updatedInput: request.input }
    : denied
}

export function permissions(
  wire: ReturnType<typeof connect>,
  ask: AskExternal,
  check: () => Promise<void>,
) {
  const requests = new Map<string, AbortController>()
  function clear() {
    for (const controller of requests.values()) controller.abort()
    requests.clear()
  }
  wire.signal.addEventListener('abort', clear, { once: true })
  return {
    clear,
    handle(frame: Record<string, unknown>, active: boolean) {
      const request_id = z.string().parse(frame.request_id)
      if (frame.type === 'control_cancel_request') {
        requests.get(request_id)?.abort()
        requests.delete(request_id)
        return
      }
      if (requests.has(request_id))
        throw Error('Duplicate Claude permission request')
      const controller = new AbortController()
      requests.set(request_id, controller)
      async function respond() {
        const response = active
          ? await decide(frame.request, ask, controller.signal)
          : denied
        if (controller.signal.aborted) return
        await check()
        if (controller.signal.aborted) return
        await wire.send({
          type: 'control_response',
          response: { subtype: 'success', request_id, response },
        })
      }
      void respond()
        .catch((error) => {
          if (!controller.signal.aborted) wire.fail(error)
        })
        .finally(() => {
          if (requests.get(request_id) === controller)
            requests.delete(request_id)
        })
    },
  }
}
