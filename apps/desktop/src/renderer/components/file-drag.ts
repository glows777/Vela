/**
 * Renderer helper for initiating native OS file drag-out (`webContents.startDrag`)
 * on local deliverable/attachment file cards while preserving normal click-to-preview.
 */

import type { DragEvent as ReactDragEvent } from 'react'
import { vela } from '../vela.ts'

/** Returns true when `filePath` is an absolute local path and native drag IPC is available. */
function canDragLocalFile(
  filePath: string | null | undefined,
): filePath is string {
  if (typeof filePath !== 'string') return false
  const trimmed = filePath.trim()
  return (
    trimmed.startsWith('/') &&
    !trimmed.includes('\0') &&
    typeof vela?.startFileDrag === 'function'
  )
}

/** Cancels the DOM drag and hands off the validated local file to Electron's native OS drag session. */
function handleLocalFileDragStart(
  event: ReactDragEvent,
  filePath: string | null | undefined,
): void {
  if (!canDragLocalFile(filePath)) return
  event.preventDefault()
  event.stopPropagation()
  vela.startFileDrag?.(filePath.trim())
}

/** Returns native file drag-out attributes for an interactive local file card, or `undefined` when unavailable. */
export function localFileDragProps(filePath: string | null | undefined):
  | {
      draggable: true
      'data-draggable-file': string
      onDragStart: (event: ReactDragEvent) => void
    }
  | undefined {
  if (!canDragLocalFile(filePath)) return undefined
  const trimmed = filePath.trim()
  return {
    draggable: true,
    'data-draggable-file': trimmed,
    onDragStart: (event) => handleLocalFileDragStart(event, trimmed),
  }
}
