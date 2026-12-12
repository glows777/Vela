import { useEffect } from 'react'
import type { Snapshot } from '../store-state.ts'

export const approvalDrafts = new Map<string, string>()

export function reconcileApprovalDrafts(pendingIds: Iterable<string>) {
  const pending = new Set(pendingIds)
  for (const id of approvalDrafts.keys()) {
    if (!pending.has(id)) approvalDrafts.delete(id)
  }
}

export function useApprovalDraftCleanup(snapshot: Snapshot) {
  useEffect(() => {
    if (
      !approvalDrafts.size ||
      !snapshot.ready ||
      !snapshot.connections.local?.connected
    )
      return
    reconcileApprovalDrafts(
      Object.values(snapshot.sessions).flatMap((session) =>
        session.pendingApproval ? [session.pendingApproval.id] : [],
      ),
    )
  }, [snapshot.ready, snapshot.connections.local?.connected, snapshot.sessions])
}
