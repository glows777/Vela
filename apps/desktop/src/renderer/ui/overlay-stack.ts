import { useEffect, useId, useRef } from 'react'

export type OverlayLayerKind =
  | 'dialog'
  | 'sheet'
  | 'popover'
  | 'find'
  | 'drawer'
  | 'inline-edit'
  | 'terminal-focus'

interface OverlayLayerEntry {
  id: string
  kind: OverlayLayerKind
  onDismiss: () => void
  blocksAppShortcuts: boolean
  passthroughEscape?: boolean
  canDismiss?: (event: KeyboardEvent) => boolean
}

interface OverlayStack {
  push: (entry: OverlayLayerEntry) => () => void
  update: (id: string, patch: Partial<Omit<OverlayLayerEntry, 'id'>>) => void
  isBlocked: () => boolean
  hasKind: (kind: OverlayLayerKind) => boolean
  top: () => OverlayLayerEntry | undefined
  list: () => readonly OverlayLayerEntry[]
  handleKeyDown: (event: KeyboardEvent) => boolean
  /** Dismisses the highest-priority closeable layer for Cmd/Ctrl+W (find -> modal -> drawer). */
  dismissCloseLayer: () => boolean
  clear: () => void
}

/** Escape inside a dialog or overlay closes an open list or native popover first and keeps the layer open. */
export function escapeClosesPopoverFirst(event: KeyboardEvent): void {
  if (typeof document === 'undefined') return
  const trigger = document.activeElement
  const listId = trigger?.matches('[role="combobox"]')
    ? trigger.getAttribute('aria-controls')
    : null
  if (listId && document.getElementById(listId)?.matches(':popover-open')) {
    event.preventDefault()
    return
  }
  const popover = document.querySelector<HTMLElement>('[popover]:popover-open')
  if (popover) {
    event.preventDefault()
    popover.hidePopover()
  }
}

/** Returns true when a dialog outside the overlay stack (such as an unmanaged Radix dialog) is open. */
export function hasUnmanagedOpenDialog(): boolean {
  if (typeof document === 'undefined') return false
  return Boolean(
    document.querySelector(
      '[role="dialog"][data-state="open"]:not([data-overlay-layer])',
    ),
  )
}

export function createOverlayStack(): OverlayStack {
  let layers: OverlayLayerEntry[] = []
  let attached = false

  const onWindowKeyDown = (event: KeyboardEvent) => {
    handleKeyDown(event)
  }

  const syncListener = () => {
    if (typeof window === 'undefined') return
    if (layers.length > 0 && !attached) {
      window.addEventListener('keydown', onWindowKeyDown, true)
      attached = true
    } else if (layers.length === 0 && attached) {
      window.removeEventListener('keydown', onWindowKeyDown, true)
      attached = false
    }
  }

  const handleKeyDown = (event: KeyboardEvent): boolean => {
    if (event.key !== 'Escape') return false
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
      return false
    }
    if (layers.length === 0) return false
    const currentTop = layers[layers.length - 1]!
    if (currentTop.passthroughEscape) {
      return false
    }
    escapeClosesPopoverFirst(event)
    if (event.defaultPrevented) {
      return true
    }
    for (let i = layers.length - 1; i >= 0; i--) {
      const layer = layers[i]!
      if (layer.kind === 'drawer') continue
      if (layer.passthroughEscape) return false
      if (layer.canDismiss && !layer.canDismiss(event)) {
        if (event.defaultPrevented) return true
        if (layer.blocksAppShortcuts) return false
        continue
      }
      event.preventDefault()
      event.stopPropagation()
      layer.onDismiss()
      return true
    }
    return false
  }

  const dismissCloseLayer = (): boolean => {
    const pickLayer = (kinds: ReadonlySet<OverlayLayerKind>) => {
      for (let i = layers.length - 1; i >= 0; i -= 1) {
        const layer = layers[i]!
        if (!kinds.has(layer.kind)) continue
        if (layer.passthroughEscape) continue
        return layer
      }
      return undefined
    }
    // 1. Innermost: open In-Chat Find / Terminal Find (Cmd+F)
    const findLayer = pickLayer(new Set(['find']))
    if (findLayer) {
      findLayer.onDismiss()
      return true
    }
    // 2. Modal overlays: native popovers, Command Palette (Cmd+K), Fast Launcher (Cmd+N), dialogs/sheets
    if (typeof document !== 'undefined') {
      const openPopover = document.querySelector<HTMLElement>(
        '[popover]:popover-open',
      )
      if (openPopover) {
        openPopover.hidePopover()
        return true
      }
    }
    const modalLayer = pickLayer(new Set(['popover', 'dialog', 'sheet']))
    if (modalLayer) {
      modalLayer.onDismiss()
      return true
    }
    // 2b. Unmanaged open modal dialogs (e.g. third-party Radix dialogs without useOverlayLayer)
    // MUST close before any background persistent drawer is dismissed.
    if (typeof document !== 'undefined' && hasUnmanagedOpenDialog()) {
      const dialogs = document.querySelectorAll<HTMLElement>(
        '[role="dialog"][data-state="open"]:not([data-overlay-layer])',
      )
      const topDialog = dialogs[dialogs.length - 1]
      if (topDialog) {
        const closeBtn = topDialog.querySelector<HTMLButtonElement>(
          '[data-dialog-close]',
        )
        if (closeBtn) {
          closeBtn.click()
          return true
        }
        topDialog.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            code: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        )
        return true
      }
    }
    // 3. Outermost UI layer: persistent right-hand drawers (Artifacts/Preview/Terminal/Diff/Threads)
    const drawerLayer = pickLayer(new Set(['drawer']))
    if (drawerLayer) {
      drawerLayer.onDismiss()
      return true
    }
    return false
  }

  const push = (entry: OverlayLayerEntry): (() => void) => {
    layers = [...layers.filter((item) => item.id !== entry.id), entry]
    syncListener()
    return () => {
      const next = layers.filter(
        (item) => item !== entry && item.id !== entry.id,
      )
      if (next.length !== layers.length) {
        layers = next
        syncListener()
      }
    }
  }

  const update = (
    id: string,
    patch: Partial<Omit<OverlayLayerEntry, 'id'>>,
  ): void => {
    const idx = layers.findIndex((item) => item.id === id)
    if (idx < 0) return
    const next = [...layers]
    next[idx] = { ...next[idx]!, ...patch }
    layers = next
  }

  const clear = (): void => {
    layers = []
    syncListener()
  }

  return {
    push,
    update,
    isBlocked: () => layers.some((layer) => layer.blocksAppShortcuts),
    hasKind: (kind) => layers.some((layer) => layer.kind === kind),
    top: () => layers[layers.length - 1],
    list: () => [...layers],
    handleKeyDown,
    dismissCloseLayer,
    clear,
  }
}

export const overlayStack: OverlayStack = createOverlayStack()

export function useOverlayLayer({
  id,
  kind,
  active,
  blocksAppShortcuts,
  passthroughEscape = false,
  canDismiss,
  onDismiss,
  stack = overlayStack,
}: {
  id?: string
  kind: OverlayLayerKind
  active: boolean
  blocksAppShortcuts: boolean
  passthroughEscape?: boolean
  canDismiss?: (event: KeyboardEvent) => boolean
  onDismiss: () => void
  stack?: OverlayStack
}): void {
  const generatedId = useId()
  const layerId = id ?? generatedId
  const onDismissRef = useRef(onDismiss)
  onDismissRef.current = onDismiss
  const canDismissRef = useRef(canDismiss)
  canDismissRef.current = canDismiss

  useEffect(() => {
    if (!active) return
    return stack.push({
      id: layerId,
      kind,
      blocksAppShortcuts,
      passthroughEscape,
      canDismiss: (event) =>
        canDismissRef.current ? canDismissRef.current(event) : true,
      onDismiss: () => onDismissRef.current(),
    })
  }, [stack, layerId, active, kind, blocksAppShortcuts, passthroughEscape])
}
