import type { VelaDatabase } from '../db/index.ts'
import {
  type ApprovalRecord,
  getSessionApproval,
  listRuntimePendingApprovals,
  type ResolveApprovalInput,
} from './approvals.ts'

export function channelApprovalContext(
  db: VelaDatabase,
  hasSession: (id: string) => boolean,
  resolve: (input: ResolveApprovalInput) => { approval: ApprovalRecord },
) {
  const getApproval = (sessionId: string, approvalId: string) =>
    hasSession(sessionId)
      ? getSessionApproval(db, sessionId, approvalId)
      : undefined
  return {
    getApproval,
    listApprovals: (id: string) =>
      hasSession(id) ? listRuntimePendingApprovals(db, id) : [],
    resolveApproval: (id: string, input: ResolveApprovalInput) => {
      if (!getApproval(id, input.approvalId))
        throw new Error('Approval unavailable for this channel session')
      return resolve(input).approval
    },
  }
}
