import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { createPeerConfigReconciler } from '../config-reconciler.ts'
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
  const reconciler = createPeerConfigReconciler(
    'codex',
    { model: initial.model, effort: initial.reasoningEffort ?? null },
    { model: initial.model },
  )
  let pending: ReturnType<typeof Promise.withResolvers<unknown>> | undefined
  return {
    updated(data: unknown) {
      pending?.resolve(data)
    },
    get model() {
      return reconciler.observed.model ?? initial.model
    },
    get effort() {
      return reconciler.desired.effort
    },
    get reconciling() {
      return reconciler.reconciling
    },
    admitTurn<T>(fn: () => T | Promise<T>): Promise<T> {
      return reconciler.admitTurn(fn)
    },
    async set(
      nextModel: string,
      nextEffort: string | undefined,
      beforeApply?: () => void,
    ) {
      await reconciler.reconcile(
        { model: nextModel, effort: nextEffort },
        async (diff) => {
          beforeApply?.()
          if (pending) throw Error('Codex settings update in progress')
          pending = Promise.withResolvers<unknown>()
          try {
            await wire.request(
              'thread/settings/update',
              {
                threadId,
                ...(diff.model !== undefined && { model: diff.model }),
                ...(diff.effort !== undefined && { effort: diff.effort }),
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
              !isDeepStrictEqual(
                initial.approvalPolicy,
                actual.approvalPolicy,
              ) ||
              initial.approvalsReviewer !== actual.approvalsReviewer ||
              initial.cwd !== actual.cwd ||
              actual.model !== nextModel ||
              (diff.effort !== undefined && actual.effort !== diff.effort)
            )
              throw Error(
                'Codex did not honor the requested settings. Check project permissions and model support.',
              )
            return {
              model: actual.model,
              effort: actual.effort ?? null,
            }
          } finally {
            pending = undefined
          }
        },
      )
    },
  }
}
