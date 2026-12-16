import { z } from 'zod'
import { elicit } from '../questions.ts'
import type { AskExternal } from '../transport.ts'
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
function readText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function readCommand(value: unknown): string | undefined {
  const direct = readText(value)
  if (direct) return direct
  if (Array.isArray(value)) {
    const parts = value
      .map(readText)
      .filter((part): part is string => Boolean(part))
    return parts.length ? parts.join(' ') : undefined
  }
  return undefined
}

function formatDetail(value: unknown): string | undefined {
  if (value == null) return undefined
  if (typeof value === 'string') return readText(value)
  return JSON.stringify(value)
}

function formatNetworkContext(value: unknown): string | undefined {
  const text = readText(value)
  if (text) return `Network: ${text}`
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>
    const host = readText(rec.host)
    if (host) {
      const protocol = readText(rec.protocol)
      return `Network: ${protocol ? `${protocol}://` : ''}${host}`
    }
  }
  const detail = formatDetail(value)
  return detail ? `Network: ${detail}` : undefined
}

function formatPermissionQuestion(
  method: string,
  p: Record<string, unknown>,
): string {
  const command = readCommand(p.command)
  const grantRoot = readText(p.grantRoot)
  const serverName = readText(p.serverName)
  const message = readText(p.message)
  const reason = readText(p.reason)
  let heading: string
  let usedGrantRoot = false
  if (method === 'item/commandExecution/requestApproval') {
    heading = command
      ? `Allow Codex to run ${command}?`
      : 'Allow Codex to run a command?'
  } else if (method === 'item/fileChange/requestApproval') {
    usedGrantRoot = Boolean(grantRoot)
    heading = grantRoot
      ? `Allow Codex to edit files in ${grantRoot}?`
      : 'Allow Codex to edit files?'
  } else if (method === 'item/permissions/requestApproval') {
    heading = 'Allow Codex additional permissions for this turn?'
  } else {
    heading = serverName
      ? `Allow Codex to use ${serverName}?`
      : 'Allow Codex to use an MCP tool?'
  }
  const details = [
    message,
    reason ? `Reason: ${reason}` : undefined,
    !usedGrantRoot && grantRoot ? `Folder: ${grantRoot}` : undefined,
    formatNetworkContext(p.networkApprovalContext),
    formatDetail(p.additionalPermissions),
    formatDetail(p.permissions),
  ].filter((part): part is string => Boolean(part))
  return [heading, ...details].join('\n')
}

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
  const question = formatPermissionQuestion(method, p)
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
