import { X } from 'lucide-react'
import { useState, useSyncExternalStore } from 'react'
import { Button } from './button.tsx'
import styles from './undo-bar.module.css'

export type UndoEntry = {
  id: number
  message: string
  undoLabel?: string
  onUndo: () => void | Promise<void>
}

let nextId = 1
let current: UndoEntry | null = null
let timer: ReturnType<typeof setTimeout> | undefined
const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) listener()
}

export function dismissUndo(id?: number) {
  if (id !== undefined && current?.id !== id) return
  if (timer) {
    clearTimeout(timer)
    timer = undefined
  }
  if (current !== null) {
    current = null
    emit()
  }
}

export function showUndo({
  message,
  undoLabel = 'Undo',
  onUndo,
  durationMs = 5500,
}: {
  message: string
  undoLabel?: string
  onUndo: () => void | Promise<void>
  durationMs?: number
}): number {
  if (timer) {
    clearTimeout(timer)
    timer = undefined
  }
  const id = nextId++
  current = { id, message, undoLabel, onUndo }
  emit()
  timer = setTimeout(() => dismissUndo(id), durationMs)
  return id
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function getSnapshot() {
  return current
}

/** Lightweight floating Undo banner mounted once in the desktop frame. */
export function UndoBar() {
  const entry = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const [status, setStatus] = useState<{
    id: number
    undoing: boolean
    error: string
  }>({ id: 0, undoing: false, error: '' })

  if (!entry) return null

  const undoing = status.id === entry.id && status.undoing
  const error = status.id === entry.id ? status.error : ''

  const runUndo = async () => {
    if (undoing) return
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    setStatus({ id: entry.id, undoing: true, error: '' })
    try {
      await entry.onUndo()
      dismissUndo(entry.id)
    } catch (cause) {
      setStatus({
        id: entry.id,
        undoing: false,
        error: cause instanceof Error ? cause.message : String(cause),
      })
    }
  }

  return (
    <div className={styles.bar} role="status" aria-live="polite">
      <span className={styles.message} title={entry.message}>
        {entry.message}
      </span>
      {error ? (
        <span className={styles.error} role="alert">
          {error}
        </span>
      ) : null}
      <div className={styles.actions}>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={undoing}
          onClick={() => void runUndo()}
        >
          {undoing ? 'Undoing…' : (entry.undoLabel ?? 'Undo')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label="Dismiss"
          disabled={undoing}
          onClick={() => dismissUndo(entry.id)}
        >
          <X size={13} aria-hidden="true" />
        </Button>
      </div>
    </div>
  )
}
