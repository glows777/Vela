import type { VelaRuntime } from '@glows777/vela'
import type { BranchRequest } from '../shared/session-branching.ts'
import { requireLocalSession } from './runtime-session-scope.ts'

export async function handleBranchRequest(
  rt: VelaRuntime,
  request: BranchRequest,
) {
  const id = request.sessionId
  const session = await requireLocalSession(rt, id)
  if (session.archived) throw Error('Open a current session to change branches')
  if (request.method === 'branchInfo') return rt.sessions.branchInfo(id)
  if (request.method === 'forkPreview') return rt.sessions.forkPreview(id)
  if (!('action' in request)) throw Error('Unknown branch request')
  const action = request.action
  switch (action.kind) {
    case 'label':
      await rt.sessions.setLabel(id, action.entryId, action.label)
      return {}
    case 'navigate': {
      const result = await rt.sessions.navigateTree(id, action.entryId, {
        exact: action.exact,
        expectedLeafId: action.expectedLeafId,
      })
      return {
        cancelled: result.cancelled,
        editorText: result.editorText,
        leafId: result.branch.at(-1)?.id ?? null,
      }
    }
    case 'fork':
      return action.entryId === undefined
        ? rt.sessions.clone(id, { expectedCheckout: action.expectedCheckout })
        : rt.sessions.fork(id, action.entryId, {
            position: action.position,
            expectedCheckout: action.expectedCheckout,
          })
  }
}
