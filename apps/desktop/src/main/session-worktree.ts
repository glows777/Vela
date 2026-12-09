import { isDeepStrictEqual } from 'node:util'
import type { VelaRuntime } from '@glows777/vela'
import type { CheckoutPreview } from '../shared/worktree.ts'
import { hasCheckoutChanges } from '../shared/worktree.ts'
import { resolveMessageSource } from './runtime-session-scope.ts'

export async function previewSessionCheckout(
  rt: VelaRuntime,
  sessionId: string,
): Promise<CheckoutPreview> {
  await resolveMessageSource(rt, sessionId)
  const session = await rt.sessions.get(sessionId)
  const tree =
    session?.worktreeId && (await rt.worktrees.get(session.worktreeId))
  if (!tree || tree.sessionId !== sessionId)
    throw Error('The session worktree is no longer available.')
  const risk =
    tree.status === 'active'
      ? await rt.worktrees.status(tree.id)
      : {
          changedPaths: [],
          atRiskLocalFiles: [],
          mergeState: 'unknown' as const,
        }
  return {
    id: tree.id,
    branch: tree.currentBranch ?? tree.branch,
    baseRef: tree.baseRef,
    head: tree.head,
    linkedPrUrl: tree.linkedPrUrl,
    status: tree.status,
    mergeState: risk.mergeState,
    changedPaths: [...risk.changedPaths].sort(),
    atRiskLocalFiles: [...risk.atRiskLocalFiles].sort(),
  }
}

export async function checkCheckoutConfirmation(
  rt: VelaRuntime,
  sessionId: string,
  confirmed: CheckoutPreview,
) {
  const fresh = await previewSessionCheckout(rt, sessionId)
  if (!isDeepStrictEqual(confirmed, fresh))
    throw Error(
      'The worktree changed. Review its current status before continuing.',
    )
  return hasCheckoutChanges(fresh)
}
