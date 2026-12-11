import { useCallback, useEffect, useRef, useState } from 'react'
import type { Session } from '../../shared/bridge.ts'
import type { SessionBranchInfo } from '../../shared/session-branching.ts'
import { errorMessage } from '../errors.ts'
import { vela } from '../vela.ts'

// Keep the action rows at their previous height when a cached transcript remounts.
// Always revalidate before accepting a mutation.
const recent = new Map<string, SessionBranchInfo>()

export type SessionBranches = ReturnType<typeof useSessionBranches>

export function useSessionBranches(
  session: Session | undefined,
  connected: boolean,
) {
  const id = session?.sessionId
  const enabled = session?.channel === 'local' && !session.archived && connected
  const updatedAt = session?.updatedAt
  const state = session?.state
  const [result, setResult] = useState<{
    id: string
    info?: SessionBranchInfo
    error?: string
  }>()
  const generation = useRef(0)
  const activeId = useRef<string | undefined>(undefined)
  const refresh = useCallback(async () => {
    if (!id || activeId.current !== id) return
    const seq = ++generation.current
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
  }, [id])
  useEffect(() => {
    setResult(undefined)
    if (!enabled || !id) return
    activeId.current = id
    const change = (event: Event) => {
      if ((event as CustomEvent<string>).detail === id) void refresh()
    }
    window.addEventListener('vela-branch-changed', change)
    return () => {
      activeId.current = undefined
      generation.current++
      window.removeEventListener('vela-branch-changed', change)
    }
  }, [refresh, id, enabled])
  useEffect(() => {
    if (!enabled) return
    void updatedAt
    void state
    // An effect replay or a branch event can supersede the queued read.
    const seq = ++generation.current
    queueMicrotask(() => {
      if (seq === generation.current) void refresh()
    })
  }, [refresh, enabled, updatedAt, state])
  const latest = enabled && result?.id === id ? result : undefined
  const verified = latest?.info
  const info =
    verified ?? (enabled && id && !latest?.error ? recent.get(id) : undefined)
  const blocked =
    !verified ||
    verified.busy ||
    state === 'running' ||
    state === 'waiting' ||
    state === 'queued'
  return { info, blocked, refresh, error: latest?.error }
}
