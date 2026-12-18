import type { Event, Message, Session } from '../shared/bridge.ts'
import {
  cancelSessionSend,
  clearSessionBranchDrafts,
  discardSessionDrafts,
} from './session/branch-drafts.ts'
import type { LiveStreamState } from './session/stream-state.ts'
import {
  applyLarkSessionResetState,
  applyLocalEventState,
  type LiveFailure,
  type Snapshot,
} from './store-state.ts'

function emitSessionReset(sessionId: string): void {
  window.dispatchEvent(
    new CustomEvent('vela-session-reset', { detail: sessionId }),
  )
}

export function applyStoreLocalEvent(params: {
  value: Extract<Event, { type: 'local' }>['value']
  snapshot: Snapshot
  attempts: Map<string, LiveFailure>
  publish: (change: Partial<Snapshot>) => void
  mergeSessions: (sessions: Session[]) => void
  mergeMessages: (
    sessionId: string,
    incoming: Message[],
    handedOver?: Record<string, LiveStreamState>,
  ) => void
  clearLocalSessionState: (sessionId: string) => void
  reloadVisibleLocal: (sessionId: string) => void
}): void {
  const { value } = params
  if (value.type === 'branch_changed' && value.sessionId) {
    const id = value.sessionId
    if (value.data.navigation) {
      cancelSessionSend(id)
      applyLocalEventState({
        value: { ...value, type: 'session_reset', data: {} },
        snapshot: params.snapshot,
        attempts: params.attempts,
        publish: params.publish,
        mergeSessions: params.mergeSessions,
        mergeMessages: params.mergeMessages,
        onSessionReset: params.clearLocalSessionState,
      })
      params.reloadVisibleLocal(id)
    }
    window.dispatchEvent(new CustomEvent('vela-branch-changed', { detail: id }))
    return
  }
  if (value.type === 'session_deleted')
    discardSessionDrafts(value.data.sessionId)
  if (value.type === 'session_reset' && value.sessionId) {
    cancelSessionSend(value.sessionId)
    clearSessionBranchDrafts(value.sessionId)
  }
  applyLocalEventState({
    value,
    snapshot: params.snapshot,
    attempts: params.attempts,
    publish: params.publish,
    mergeSessions: params.mergeSessions,
    mergeMessages: params.mergeMessages,
    onSessionReset: params.clearLocalSessionState,
  })
  if (value.type === 'session_reset' && value.sessionId) {
    params.publish({
      messages: { ...params.snapshot.messages, [value.sessionId]: [] },
    })
    emitSessionReset(value.sessionId)
  }
}

export function applyMainSessionReset(params: {
  channel: 'local' | 'lark'
  sessionId: string
  snapshot: Snapshot
  attempts: Map<string, LiveFailure>
  publish: (change: Partial<Snapshot>) => void
  applyLocal: (value: Extract<Event, { type: 'local' }>['value']) => void
}): void {
  if (params.channel === 'local') {
    params.applyLocal({
      version: 1,
      id: `reset-${Date.now()}`,
      time: new Date().toISOString(),
      sessionId: params.sessionId,
      type: 'session_reset',
      data: {},
    })
    return
  }
  params.attempts.delete(params.sessionId)
  params.publish(applyLarkSessionResetState(params.snapshot, params.sessionId))
  emitSessionReset(params.sessionId)
}
