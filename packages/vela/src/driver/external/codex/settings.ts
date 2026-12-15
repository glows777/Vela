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
  activePermissionProfile: z
    .object({ id: z.string().min(1), extends: z.string().nullish() })
    .nullable(),
  runtimeWorkspaceRoots: z.array(z.string()),
  model: z.string().min(1),
  reasoningEffort: z.string().nullish(),
  cwd: z.string(),
})
export type Settings = z.infer<typeof settings>
const effective = settings
  .omit({ sandbox: true, reasoningEffort: true, runtimeWorkspaceRoots: true })
  .extend({
    environments: z
      .array(
        z.object({
          cwd: z.string(),
          runtimeWorkspaceRoots: z.array(z.string()),
        }),
      )
      .length(1),
    sandboxPolicy: sandbox,
    effort: z.string().nullish(),
  })

export function threadSettings(
  wire: Wire,
  threadId: string,
  initial: Settings,
) {
  let model = initial.model
  let nativeEffort = initial.reasoningEffort
  let selectedEffort: string | undefined
  let pending: ReturnType<typeof Promise.withResolvers<unknown>> | undefined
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
    async set(category: 'model' | 'thought_level', value: string) {
      if (pending) throw Error('Codex settings update in progress')
      const nextModel = category === 'model' ? value : model
      const nextEffort = category === 'thought_level' ? value : selectedEffort
      const expected = nextEffort === 'off' ? 'none' : nextEffort
      const changeEffort =
        category === 'thought_level' && expected !== nativeEffort
      if (nextModel === model && !changeEffort) {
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
          !isDeepStrictEqual(actual.sandboxPolicy, initial.sandbox) ||
          !isDeepStrictEqual(
            actual.activePermissionProfile,
            initial.activePermissionProfile,
          ) ||
          !isDeepStrictEqual(
            actual.environments[0]?.runtimeWorkspaceRoots,
            initial.runtimeWorkspaceRoots,
          ) ||
          actual.environments[0]?.cwd !== initial.cwd ||
          !isDeepStrictEqual(initial.approvalPolicy, actual.approvalPolicy) ||
          initial.approvalsReviewer !== actual.approvalsReviewer ||
          initial.cwd !== actual.cwd ||
          actual.model !== nextModel ||
          (expected !== undefined && actual.effort !== expected)
        )
          throw Error(
            'Codex did not honor the requested settings. Check project permissions and model support.',
          )
        model = nextModel
        nativeEffort = actual.effort
        selectedEffort = nextEffort
      } finally {
        pending = undefined
      }
    },
  }
}
