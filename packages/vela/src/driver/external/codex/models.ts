import { z } from 'zod'
import { THINKING_LEVELS } from '../../../shared/provider-types.ts'
import type { NativeOptions } from '../transport.ts'
import type { Wire } from './wire.ts'

const modes = [
  { id: 'default', name: 'Codex default' },
  { id: 'read-only', name: 'Read only' },
  { id: 'workspace-write', name: 'Workspace write' },
]
const list = z.array(z.string()).nullish()
const requirements = z.object({
  requirements: z
    .object({
      allowedSandboxModes: list,
      allowLocal: z.boolean().optional(),
    })
    .nullable(),
})
const model = z.object({
  model: z.string().min(1),
  displayName: z.string(),
  isDefault: z.boolean(),
  hidden: z.boolean(),
  supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })),
})
export async function catalog(
  wire: Wire,
  previous: string | null,
  cwd: string,
): Promise<NativeOptions> {
  const { requirements: r } = await wire.request(
    'configRequirements/read',
    {},
    requirements,
  )
  if (r?.allowLocal === false)
    throw Error('Codex policy does not allow local sessions')
  const profiles = await wire.pages(
    'permissionProfile/list',
    { cwd },
    z.object({ id: z.string(), allowed: z.boolean() }),
  )
  const allowed = modes.filter(
    (m) =>
      m.id === 'default' ||
      ((!r?.allowedSandboxModes || r.allowedSandboxModes.includes(m.id)) &&
        profiles.some(
          (p) =>
            p.allowed &&
            p.id === (m.id === 'read-only' ? ':read-only' : ':workspace'),
        )),
  )
  const rows = (
    await wire.pages('model/list', { includeHidden: false }, model)
  ).filter((m) => !m.hidden)
  const models = rows.map((m) => ({
    id: m.model,
    name: m.displayName,
    thinkingLevels: m.supportedReasoningEfforts
      .map((e) => (e.reasoningEffort === 'none' ? 'off' : e.reasoningEffort))
      .filter((level) => THINKING_LEVELS.some((allowed) => allowed === level)),
  }))
  if (!models.length)
    throw Error('No Codex models available. Check the configured provider.')
  const current = previous
    ? (
        await wire.request(
          'thread/read',
          { threadId: previous },
          z.object({
            thread: z.object({
              id: z.literal(previous),
              model: z.string().nullable(),
            }),
          }),
        )
      ).thread.model
    : undefined
  const selected = current ?? rows.find((m) => m.isDefault)?.model
  return {
    models,
    modes: allowed,
    thinkingLevels: models.find((m) => m.id === selected)?.thinkingLevels ?? [],
  }
}
