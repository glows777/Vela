import { randomUUID } from 'node:crypto'
import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk/unstable'
import { z } from 'zod'
import type { ExternalQuestion } from '../../runtime/external-question.ts'
import type { AskExternal } from './decisions.ts'

export async function permission(
  req: RequestPermissionRequest,
  ask?: AskExternal,
  signal?: AbortSignal,
): Promise<RequestPermissionResponse> {
  if (!ask || !req.options.length) return { outcome: { outcome: 'cancelled' } }
  const response = await ask(
    {
      kind: 'permission',
      request: req,
      fields: [
        {
          key: 'option',
          question: req.toolCall.title || 'Choose a permission option',
          type: 'string',
          required: true,
          options: req.options.map((o) => ({ id: o.optionId, label: o.name })),
        },
      ],
    },
    signal,
  )
  return response as RequestPermissionResponse
}
const options = z.array(z.object({ const: z.string(), title: z.string() }))
const property = z.object({
  type: z.enum(['string', 'boolean', 'number', 'integer', 'array']),
  title: z.string().nullish(),
  description: z.string().nullish(),
  enum: z.array(z.string()).nullish(),
  oneOf: options.nullish(),
  items: z
    .object({ enum: z.array(z.string()).optional(), anyOf: options.optional() })
    .optional(),
  minimum: z.number().nullish(),
  maximum: z.number().nullish(),
  minLength: z.number().nullish(),
  maxLength: z.number().nullish(),
  pattern: z.string().nullish(),
  format: z.string().nullish(),
  minItems: z.number().nullish(),
  maxItems: z.number().nullish(),
})
const form = z.object({
  properties: z.record(z.string(), property),
  required: z.array(z.string()).nullish(),
})
export async function elicit(
  req: CreateElicitationRequest,
  ask?: AskExternal,
  signal?: AbortSignal,
): Promise<CreateElicitationResponse> {
  if (!ask || req.mode !== 'form') return { action: 'cancel' }
  const schema = form.parse(req.requestedSchema)
  const fields: ExternalQuestion['fields'] = Object.entries(
    schema.properties,
  ).map(([key, p]) => {
    const titled = p.oneOf ?? p.items?.anyOf
    const values =
      p.enum ??
      p.items?.enum ??
      (p.type === 'boolean' ? ['true', 'false'] : undefined)
    const options =
      titled?.map((o) => ({ id: o.const, label: o.title })) ??
      values?.map((id) => ({ id, label: id }))
    const constraints = Object.fromEntries(
      Object.entries(p).filter(
        ([k, v]) =>
          [
            'minimum',
            'maximum',
            'minLength',
            'maxLength',
            'minItems',
            'maxItems',
            'pattern',
            'format',
          ].includes(k) && v != null,
      ),
    )
    return {
      key,
      type: p.type,
      question: [
        req.message,
        p.title,
        p.description,
        p.type === 'array' &&
          `Enter a JSON list of choices: ${options?.map((o) => o.id).join(', ')}`,
      ]
        .filter(Boolean)
        .join('\n'),
      required: !!schema.required?.includes(key),
      ...(!schema.required?.includes(key) && {
        skipId: `skip-${randomUUID()}`,
      }),
      options,
      ...constraints,
    }
  })
  if (!fields.length) return { action: 'accept', content: {} }
  return (await ask(
    {
      kind: 'form',
      request: req,
      fields,
    },
    signal,
  )) as CreateElicitationResponse
}
export async function piDialog(
  frame: {
    method?: string
    title?: string
    message?: string
    options?: string[]
    prefill?: string
    timeout?: number
    placeholder?: string
  },
  ask?: AskExternal,
) {
  const kind = frame.method
  if (
    !ask ||
    (kind !== 'select' &&
      kind !== 'confirm' &&
      kind !== 'editor' &&
      kind !== 'input')
  )
    return { cancelled: true }
  const choices = kind === 'confirm' ? ['true', 'false'] : frame.options
  return ask(
    {
      kind,
      request: frame,
      fields: [
        {
          key: 'value',
          type: kind === 'confirm' ? 'boolean' : 'string',
          required: true,
          question:
            [frame.title, frame.message, frame.placeholder, frame.prefill]
              .filter(Boolean)
              .join('\n') || kind,
          options: choices?.map((id) => ({ id, label: id })),
        },
      ],
    },
    typeof frame.timeout === 'number' &&
      Number.isFinite(frame.timeout) &&
      frame.timeout > 0
      ? AbortSignal.timeout(frame.timeout)
      : undefined,
  )
}
