import { useSyncExternalStore } from 'react'
import { initialSnapshot, type Snapshot } from './store-state.ts'
import { applyChatTextSize, applyTheme } from './theme.ts'

// Reducers read the latest input immediately. React sees only published snapshots.
export let snapshot = initialSnapshot
let displayed = snapshot
const listeners = new Set<() => void>()
let frame: number | undefined

function notify() {
  if (frame !== undefined) cancelAnimationFrame(frame)
  frame = undefined
  displayed = snapshot
  for (const listener of listeners) listener()
}

export function publish(change: Partial<Snapshot>, batch = false) {
  if (change.settings) {
    applyTheme(change.settings.theme)
    applyChatTextSize(change.settings.chatTextSize)
  }
  snapshot = { ...snapshot, ...change }
  // The callback never closes over a delta. A commit or reset supersedes the pending frame.
  if (batch) frame ??= requestAnimationFrame(notify)
  else notify()
}

const current = () => displayed
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const useStore = () => useSyncExternalStore(subscribe, current)
