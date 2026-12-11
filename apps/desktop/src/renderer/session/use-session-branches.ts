import { useCallback, useEffect, useRef, useState } from 'react'
import type { Session } from '../../shared/bridge.ts'
import type { SessionBranchInfo } from '../../shared/session-branching.ts'
import { errorMessage } from '../errors.ts'
import { vela } from '../vela.ts'

// Keep the action rows at their previous height when a cached transcript remounts.
// Always revalidate before accepting a mutation.
const recent = new Map<string, SessionBranchInfo>()

export function useSessionBranches(session: Session, connected: boolean) {
  const id = session.sessionId
  const enabled = session.channel === 'local' && !session.archived && connected
  const [result, setResult] = useState<{
    id: string
    info?: SessionBranchInfo
    error?: string
  }>()
  const generation = useRef(0)
  const refresh = useCallback(async () => {
    const seq = ++generation.current
    if (!enabled) return
    try {
      const info = await vela.branchInfo(id)
      if (seq === generation.current) {
        recent.delete(id)
        recent.set(id, info)
        if (recent.size > 12) recent.delete(recent.keys().next().value!)
        setResult({ id, info })
      }
    } catch (cause) {
      if (seq === generation.current)
        setResult({ id, error: errorMessage(cause) })
    }
  }, [id, enabled])
  useEffect(() => {
    void session.updatedAt
    void session.state
    void refresh()
    const change = (event: Event) => {
      if ((event as CustomEvent<string>).detail === id) void refresh()
    }
    window.addEventListener('vela-branch-changed', change)
    return () => {
      generation.current++
      window.removeEventListener('vela-branch-changed', change)
    }
  }, [refresh, id, session.updatedAt, session.state])
  const verified = enabled && result?.id === id ? result.info : undefined
  const info =
    verified ?? (enabled && !result?.error ? recent.get(id) : undefined)
  const blocked =
    !verified ||
    verified.busy ||
    session.state === 'running' ||
    session.state === 'waiting' ||
    session.state === 'queued'
  return {
    info,
    blocked,
    refresh,
    error: enabled && result?.id === id ? result.error : undefined,
  }
}
