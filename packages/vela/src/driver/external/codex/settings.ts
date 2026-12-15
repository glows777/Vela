import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { withSignal } from '../transport.ts'
import type { Wire } from './wire.ts'

const sandbox = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('workspaceWrite'),
    networkAccess: z.boolean(),
    writableRoots: z.array(z.string()),
    excludeTmpdirEnvVar: z.boolean(),
    excludeSlashTmp: z.boolean(),
  }),
  z.object({ type: z.literal('readOnly'), networkAccess: z.boolean() }),
  z.object({ type: z.literal('dangerFullAccess') }),
  z.object({ type: z.literal('externalSandbox'), networkAccess: z.string() }),
])
const approval = z.union([
  z.enum(['on-request', 'never', 'untrusted']),
  z.object({ granular: z.record(z.string(), z.boolean()) }),
])
export const settings = z.object({
  approvalPolicy: approval,
  approvalsReviewer: z.enum(['user', 'auto_review', 'guardian_subagent']),
  sandbox,
  activePermissionProfile: z.object({ id: z.string() }).nullish(),
  model: z.string().min(1),
  reasoningEffort: z.string().nullish(),
  cwd: z.string(),
})
type Settings = z.infer<typeof settings>
const effective = settings
  .omit({ sandbox: true, reasoningEffort: true })
  .extend({
    sandboxPolicy: sandbox,
    effort: z.string().nullish(),
  })

export function threadSettings(
  wire: Wire,
  threadId: string,
  initial: Settings,
) {
  let current = initial.sandbox
  let model = initial.model
  let nativeEffort = initial.reasoningEffort
  let selectedEffort: string | undefined
  let pending: ReturnType<typeof Promise.withResolvers<unknown>> | undefined
  function mode(value: string) {
    if (
      value === 'workspace-write' &&
      initial.sandbox.type !== 'workspaceWrite'
    )
      throw Error(
        'Workspace write exceeds the native Codex sandbox. Check project trust.',
      )
    const target =
      value === 'read-only'
        ? { type: 'readOnly' as const, networkAccess: false }
        : initial.sandbox
    if (isDeepStrictEqual(current, target)) return current
    // Do not flatten custom filesystem restrictions into a legacy policy.
    const profile = initial.activePermissionProfile?.id
    if (
      (profile && ![':workspace', ':read-only'].includes(profile)) ||
      !['readOnly', 'workspaceWrite'].includes(initial.sandbox.type)
    )
      throw Error(
        'Cannot override this Codex permission profile. Use Codex default.',
      )
    return target
  }
  return {
    updated(data: unknown) {
      pending?.resolve(data)
    },
    get model() {
      return model
    },
    get effort() {
      return selectedEffort
    },
    async set(category: 'mode' | 'model' | 'thought_level', value: string) {
      if (pending) throw Error('Codex settings update in progress')
      const target = category === 'mode' ? mode(value) : current
      const nextModel = category === 'model' ? value : model
      const nextEffort = category === 'thought_level' ? value : selectedEffort
      const expected = nextEffort === 'off' ? 'none' : nextEffort
      const changeEffort =
        category === 'thought_level' && expected !== nativeEffort
      if (target === current && nextModel === model && !changeEffort) {
        // Codex acknowledges an unchanged effort without emitting thread/settings/updated.
        selectedEffort = nextEffort
        return
      }
      pending = Promise.withResolvers<unknown>()
      try {
        await wire.request(
          'thread/settings/update',
          {
            threadId,
            ...(target !== current && { sandboxPolicy: target }),
            ...(nextModel !== model && { model: nextModel }),
            ...(changeEffort && { effort: expected }),
          },
          z.object({}),
        )
        const data = await withSignal(
          pending.promise,
          AbortSignal.any([wire.signal, AbortSignal.timeout(5000)]),
        )
        const actual = effective.safeParse(data).data
        if (
          !actual ||
          !isDeepStrictEqual(actual.sandboxPolicy, target) ||
          !isDeepStrictEqual(initial.approvalPolicy, actual.approvalPolicy) ||
          initial.approvalsReviewer !== actual.approvalsReviewer ||
          initial.cwd !== actual.cwd ||
          actual.model !== nextModel ||
          (expected !== undefined && actual.effort !== expected)
        )
          throw Error(
            'Codex did not honor the requested settings. Check project permissions and model support.',
          )
        current = target
        model = nextModel
        nativeEffort = actual.effort
        selectedEffort = nextEffort
      } finally {
        pending = undefined
      }
    },
  }
}
