/**
 * Type-to-focus redirect for chat stages (`HerdrChatView` and `SessionView`).
 * Printable keystrokes or `Cmd/Ctrl+V` paste while focused on the transcript/stage
 * automatically focus the Composer, insert text or attach clipboard files/images,
 * and place the caret at the end — while strictly respecting IME composition,
 * modals/popovers, editable fields, and `Terminal` / xterm views.
 */

import { type RefObject, useEffect, useRef } from 'react'
import { hasUnmanagedOpenDialog, overlayStack } from '../ui/overlay-stack.ts'
import { vela } from '../vela.ts'
import { type DraftFile, localFile } from './draft-files.ts'

export type TypeFocusKeyEventLike = {
  key: string
  keyCode?: number
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  defaultPrevented: boolean
  isComposing: boolean
}

export type TypeFocusContext = {
  isMac: boolean
  hasBlockingOverlay: boolean
  inEditable: boolean
  inTerminal: boolean
  inStage: boolean
}

export type TypeFocusAction = 'type' | 'paste' | null

/** Pure classifier for stage keydowns that should redirect focus to `<Composer />`. */
export function classifyTypeFocusKeyDown(
  event: TypeFocusKeyEventLike,
  ctx: TypeFocusContext,
): TypeFocusAction {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    event.key === 'Process' ||
    event.keyCode === 229 ||
    ctx.hasBlockingOverlay ||
    ctx.inEditable ||
    ctx.inTerminal ||
    !ctx.inStage
  ) {
    return null
  }
  const primaryMod = ctx.isMac
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey
  if (
    primaryMod &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === 'v'
  ) {
    return 'paste'
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return null
  // Never hijack bare Space (transcript page-down / focused button activation) or control keys.
  if (event.key.length === 1 && event.key !== ' ') return 'type'
  return null
}

function isInsideTerminal(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return Boolean(
    target.closest(
      '.xterm, [data-herdr-terminal-stage], [data-terminal-pane], [data-view-mode="terminal"]',
    ),
  )
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  const role = target.getAttribute('role')
  return role === 'textbox' || role === 'combobox' || role === 'searchbox'
}

function hasBlockingOverlay(): boolean {
  if (overlayStack.isBlocked() || hasUnmanagedOpenDialog()) return true
  if (typeof document === 'undefined') return false
  return Boolean(document.querySelector('[popover]:popover-open'))
}

function isPrimaryStageContainer(container: HTMLElement): boolean {
  if (typeof document === 'undefined') return false
  if (container.classList.contains('hidden')) return false
  const mainView = document.querySelector<HTMLElement>(
    'main[data-session-view="true"], main [data-session-view="true"]',
  )
  if (mainView) return mainView === container
  return (
    document.querySelector<HTMLElement>('[data-session-view="true"]') ===
    container
  )
}

function isTargetInStage(
  target: EventTarget | null,
  container: HTMLElement | null,
): boolean {
  if (!container?.isConnected) return false
  if (container.dataset.viewMode === 'terminal') return false
  if (container.classList.contains('hidden')) return false
  if (target instanceof Node && container.contains(target)) return true
  if (
    target === null ||
    target === window ||
    target === document ||
    target === document.body ||
    target === document.documentElement
  ) {
    return isPrimaryStageContainer(container)
  }
  return false
}

/**
 * Extracts attached files from a clipboard `DataTransfer`.
 * When `imagesOnly` is set (plain text also present on the clipboard), keeps images AND
 * real local Finder files resolved via Electron's `webUtils.getPathForFile`.
 */
export function extractClipboardFiles(
  clipboardData: DataTransfer | null | undefined,
  imagesOnly = false,
): DraftFile[] {
  if (!clipboardData) return []
  const items = [...(clipboardData.items ?? [])]
  const rawFiles = items
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null)
  const fileList =
    rawFiles.length > 0 ? rawFiles : [...(clipboardData.files ?? [])]
  return fileList
    .map((file) => ({
      draft: localFile(file),
      hasLocalPath: Boolean(vela?.getDroppedFilePath?.(file)),
    }))
    .filter(({ draft, hasLocalPath }) =>
      imagesOnly ? draft.image || hasLocalPath : true,
    )
    .map(({ draft }) => draft)
}

/**
 * Resolves clipboard file attachments for paste events: prefers native OS clipboard
 * Finder file references (`NSFilenamesPboardType` / `public.file-url`) via main IPC
 * so multi-file and non-image Finder copies attach cleanly, falling back to `DataTransfer`.
 */
export function buildClipboardPasteDraftFiles(
  clipboardData: DataTransfer | null | undefined,
  hasPlainText: boolean,
  pendingLabel = 'Pasted files',
): DraftFile[] {
  if (
    typeof vela?.hasClipboardFiles === 'function' &&
    typeof vela?.readClipboardFiles === 'function' &&
    vela.hasClipboardFiles()
  ) {
    return [
      {
        id: crypto.randomUUID(),
        name: pendingLabel,
        image: false,
        read: () => vela.readClipboardFiles!(),
      },
    ]
  }
  return extractClipboardFiles(clipboardData, hasPlainText)
}

export function useComposerTypeFocus({
  enabled,
  containerRef,
  fieldRef,
  allowAttachments,
  pastePendingLabel,
  onAppendText,
  onAttachFiles,
}: {
  enabled: boolean
  containerRef?: RefObject<HTMLElement | null>
  fieldRef: RefObject<HTMLTextAreaElement | null>
  allowAttachments: boolean
  pastePendingLabel?: string
  onAppendText: (chunk: string) => void
  onAttachFiles: (files: DraftFile[]) => void
}) {
  const callbacksRef = useRef({
    onAppendText,
    onAttachFiles,
    allowAttachments,
    pastePendingLabel,
  })
  callbacksRef.current = {
    onAppendText,
    onAttachFiles,
    allowAttachments,
    pastePendingLabel,
  }

  useEffect(() => {
    if (!enabled || !containerRef) return
    const isMac =
      typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac')

    const onKeyDown = (event: KeyboardEvent) => {
      const textarea = fieldRef.current
      if (!textarea?.isConnected || textarea.disabled) return
      const target = event.target ?? document.activeElement
      const action = classifyTypeFocusKeyDown(event, {
        isMac,
        hasBlockingOverlay: hasBlockingOverlay(),
        inEditable: isEditableElement(target),
        inTerminal: isInsideTerminal(target),
        inStage: isTargetInStage(target, containerRef.current),
      })
      if (!action) return

      if (action === 'paste') {
        // Focus the textarea at its end and let Chromium's native paste event
        // fire directly on the textarea (handling both text and files/images cleanly).
        textarea.focus()
        const end = textarea.value.length
        textarea.setSelectionRange(end, end)
        return
      }

      event.preventDefault()
      textarea.focus()
      callbacksRef.current.onAppendText(event.key)
    }

    const onPaste = (event: ClipboardEvent) => {
      if (event.defaultPrevented) return
      const textarea = fieldRef.current
      if (!textarea?.isConnected || textarea.disabled) return
      const target = event.target ?? document.activeElement
      if (target === textarea || isEditableElement(target)) return
      if (hasBlockingOverlay() || isInsideTerminal(target)) return
      if (!isTargetInStage(target, containerRef.current)) return

      const {
        allowAttachments: canAttach,
        pastePendingLabel: pendingLabel,
        onAttachFiles: attach,
        onAppendText: append,
      } = callbacksRef.current

      const plain = event.clipboardData?.getData('text/plain')
      if (canAttach) {
        const pastedFiles = buildClipboardPasteDraftFiles(
          event.clipboardData,
          Boolean(plain),
          pendingLabel,
        )
        if (pastedFiles.length > 0) {
          event.preventDefault()
          attach(pastedFiles)
          textarea.focus()
          const end = textarea.value.length
          textarea.setSelectionRange(end, end)
          return
        }
      }
      if (!plain) return
      event.preventDefault()
      textarea.focus()
      append(plain)
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('paste', onPaste)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('paste', onPaste)
    }
  }, [enabled, containerRef, fieldRef])
}
