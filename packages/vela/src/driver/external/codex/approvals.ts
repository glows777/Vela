import { z } from 'zod'
import type { AskExternal } from '../transport.ts'
import { elicit } from '../questions.ts'
import type { Frame } from './wire.ts'

const questions = z.array(
  z.object({
    id: z.string(),
    question: z.string(),
    isSecret: z.boolean(),
    isOther: z.boolean(),
    options: z
      .array(z.object({ label: z.string(), description: z.string() }))
      .nullish(),
  }),
)
export async function decide(
  { method, params: p }: Frame,
  ask: AskExternal,
  signal: AbortSignal,
) {
  if (method === 'item/tool/requestUserInput') {
    const answers = new Map<string, { answers: string[] }>()
    for (const q of questions.parse(p.questions)) {
      if (q.isSecret) return { answers: {} }
      const options = q.options?.map((o) => ({ id: o.label, label: o.label }))
      const choice = await ask(
        {
          kind: options ? 'select' : 'input',
          request: { id: q.id },
          fields: [
            {
              key: 'answer',
              question: [
                q.question,
                ...(q.options?.map((o) => `${o.label} — ${o.description}`) ??
                  []),
              ].join('\n'),
              type: 'string',
              required: true,
              options: q.isOther ? undefined : options,
            },
          ],
        },
        signal,
      )
      if (typeof choice.value !== 'string') return { answers: {} }
      answers.set(q.id, { answers: [choice.value] })
    }
    return { answers: Object.fromEntries(answers) }
  }
  const mcp = method === 'mcpServer/elicitation/request'
  const permissions = method === 'item/permissions/requestApproval'
  if (mcp) {
    if (p.mode !== 'form') return { action: 'cancel' }
    const meta = z
      .object({ codex_approval_kind: z.string() })
      .safeParse(p._meta)
    if (meta.data?.codex_approval_kind !== 'mcp_tool_call') {
      const schema = z
        .object({ properties: z.record(z.string(), z.unknown()) })
        .parse(p.requestedSchema)
      if (!Object.keys(schema.properties).length) return { action: 'decline' }
      return elicit(p as Parameters<typeof elicit>[0], ask, signal)
    }
  } else if (
    !permissions &&
    method !== 'item/commandExecution/requestApproval' &&
    method !== 'item/fileChange/requestApproval'
  )
    return
  const question = [
    method,
    p.serverName,
    p.message,
    p.command,
    p.reason,
    p.grantRoot,
    p.networkApprovalContext,
    p.additionalPermissions,
    p.permissions,
  ]
    .filter((v) => v != null)
    .map((v) => (typeof v === 'string' ? v : JSON.stringify(v)))
    .join('\n')
  const result = await ask(
    {
      kind: 'permission',
      request: { method, itemId: p.itemId },
      fields: [
        {
          key: 'option',
          question,
          type: 'string',
          required: true,
          options: [
            {
              id: 'accept',
              label: permissions ? 'Allow for this turn' : 'Allow once',
            },
            { id: 'decline', label: 'Deny' },
          ],
        },
      ],
    },
    signal,
  )
  const accepted = z
    .object({
      outcome: z.object({
        outcome: z.literal('selected'),
        optionId: z.literal('accept'),
      }),
    })
    .safeParse(result).success
  if (mcp)
    return accepted ? { action: 'accept', content: {} } : { action: 'decline' }
  if (permissions)
    return { permissions: accepted ? p.permissions : {}, scope: 'turn' }
  if (
    Array.isArray(p.availableDecisions) &&
    !p.availableDecisions.includes(accepted ? 'accept' : 'decline')
  )
    return { decision: 'cancel' }
  return { decision: accepted ? 'accept' : 'decline' }
}
