import { z } from 'zod'
import { THINKING_LEVELS } from '../../../shared/provider-types.ts'
import type { NativeOpen, NativeOptions } from '../transport.ts'
import type { Wire } from './wire.ts'

const modes = [
  { id: 'default', name: 'Codex default' },
  { id: 'read-only', name: 'Read only' },
  { id: 'workspace-write', name: 'Workspace write' },
]
export function codexMode(value: string) {
  if (!modes.some((m) => m.id === value))
    throw Error(
      'Unsupported Codex mode. Choose an advertised mode with sessions.setMode.',
    )
  return value
}
const list = z.array(z.string()).nullish()
const requirements = z.object({
  requirements: z
    .object({
      modelProvider: z.string().nullish(),
      allowedModelProviders: list,
      allowedSandboxModes: list,
      allowedApprovalPolicies: z.array(z.unknown()).nullish(),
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
export async function checkRequirements(wire: Wire, lookup: boolean) {
  const { requirements: r } = await wire.request(
    'configRequirements/read',
    {},
    requirements,
  )
  if (r?.allowLocal === false)
    throw Error('Codex policy does not allow local sessions')
  // Prewarming can connect before thread/start replies. A required provider
  // would replace the lookup's inert, request-local provider.
  if (lookup && (r?.modelProvider != null || r?.allowedModelProviders != null))
    throw Error(
      'Codex managed provider policy prevents an isolated permission lookup. Check provider requirements with the administrator.',
    )
  return r
}
export async function allowedModes(
  wire: Wire,
  cwd: string,
  mode?: string | null,
  lookup = false,
) {
  if (mode != null) codexMode(mode)
  const r = await checkRequirements(wire, lookup)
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
  if (
    mode === null &&
    ((r?.allowedSandboxModes &&
      !r.allowedSandboxModes.includes('danger-full-access')) ||
      (r?.allowedApprovalPolicies &&
        !r.allowedApprovalPolicies.includes('never')) ||
      !profiles.some((p) => p.allowed && p.id === ':danger-full-access'))
  )
    throw Error(
      'Codex policy does not allow full access with never approval. Check managed policy or use sessions.setMode to choose an allowed mode.',
    )
  if (mode && !allowed.some((m) => m.id === mode))
    throw Error(
      'Unavailable Codex sandbox mode. Check managed policy or choose another mode with sessions.setMode.',
    )
  return allowed
}
export async function catalog(
  wire: Wire,
  previous: string | null,
  cwd: string,
  open?: Pick<NativeOpen, 'mode' | 'previous'>,
): Promise<NativeOptions> {
  const lookup =
    !!open &&
    open.mode !== null &&
    (open.mode !== 'default' || open.previous !== null)
  const allowed = await allowedModes(wire, cwd, open?.mode, lookup)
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
