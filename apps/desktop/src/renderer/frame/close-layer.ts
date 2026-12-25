/**
 * Renderer coordinator for Layered `Cmd+W` / `Ctrl+W`:
 * dismisses open UI layers from innermost to outermost:
 * 1. In-Chat / Terminal Find (`Cmd+F`)
 * 2. Command Palette (`Cmd+K`) / Fast Launcher (`Cmd+N`) / modal dialogs & popovers
 * 3. Right-hand Drawers (Artifacts / Inspector / Changes / Commits / Files / Threads)
 * 4. Returns `false` when none are open so main invokes fullscreen-safe window hide/close.
 */

import type { Event } from '../../shared/bridge.ts'
import { hasUnmanagedOpenDialog, overlayStack } from '../ui/overlay-stack.ts'

export function dismissTopCloseLayer(stack = overlayStack): boolean {
  if (stack.dismissCloseLayer()) return true
  if (typeof document !== 'undefined' && hasUnmanagedOpenDialog()) {
    const dialog = document.querySelector<HTMLElement>(
      '[role="dialog"][data-state="open"]:not([data-overlay-layer])',
    )
    const closeBtn = dialog?.querySelector<HTMLButtonElement>(
      'button[aria-label="Close"], button[aria-label="关闭"], [data-dialog-close]',
    )
    if (closeBtn) {
      closeBtn.click()
      return true
    }
  }
  return false
}

export function installCloseLayerSync(
  onEvent: ((listener: (event: Event) => void) => () => void) | undefined,
  respondCloseLayer:
    | ((requestId: string, handled: boolean) => void)
    | undefined,
  dismiss = dismissTopCloseLayer,
): () => void {
  if (!onEvent || !respondCloseLayer) return () => {}
  return onEvent((event) => {
    if (event.type !== 'close_layer_request') return
    let handled = false
    try {
      handled = dismiss()
    } catch {
      handled = false
    }
    respondCloseLayer(event.requestId, handled)
  })
}
