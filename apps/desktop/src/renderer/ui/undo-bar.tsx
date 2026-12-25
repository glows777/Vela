import { X } from 'lucide-react'
import { useState, useSyncExternalStore } from 'react'
import { useI18n } from '../i18n.tsx'
import { Button } from './button.tsx'

type UndoEntry = {
  id: number
  message: string
  undoLabel?: string
  onUndo?: () => void | Promise<void>
}

let nextId = 1
let current: UndoEntry | null = null
let timer: ReturnType<typeof setTimeout> | undefined
const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) listener()
}

function dismissUndo(id?: number) {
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
  undoLabel,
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

/** Displays a brief non-blocking status pill (e.g. "All caught up") in the shared floating bar. */
export function showNotice({
  message,
  durationMs = 2800,
}: {
  message: string
  durationMs?: number
}): number {
  if (timer) {
    clearTimeout(timer)
    timer = undefined
  }
  const id = nextId++
  current = { id, message }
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
  const { t } = useI18n()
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
    if (undoing || !entry.onUndo) return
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
      if (current?.id === entry.id) {
        timer = setTimeout(() => dismissUndo(entry.id), 5500)
      }
    }
  }

  return (
    <div
      className="fixed bottom-5 left-1/2 z-60 flex max-w-[min(460px,calc(100vw-32px))] -translate-x-1/2 translate-y-0 items-center gap-3 rounded-dialog border-0 bg-paper py-2 pr-3 pl-4 text-[length:var(--vela-text-sm)] text-ink shadow-dialog"
      role="status"
      aria-live="polite"
    >
      <span className="min-w-0 truncate" title={entry.message}>
        {entry.message}
      </span>
      {error ? (
        <span
          className="text-[length:var(--vela-text-xs)] text-accent-ink"
          role="alert"
        >
          {error}
        </span>
      ) : null}
      <div className="flex shrink-0 items-center gap-1">
        {entry.onUndo ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={undoing}
            onClick={() => void runUndo()}
          >
            {undoing
              ? t('common.action.undoing')
              : (entry.undoLabel ?? t('common.action.undo'))}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={t('common.action.dismiss')}
          disabled={undoing}
          onClick={() => dismissUndo(entry.id)}
        >
          <X size={13} aria-hidden="true" />
        </Button>
      </div>
    </div>
  )
}
