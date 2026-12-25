/**
 * Renderer coordinator for Layered `Cmd+W` / `Ctrl+W`:
 * dismisses open UI layers from innermost to outermost:
 * 1. In-Chat / Terminal Find (`Cmd+F`)
 * 2. Command Palette (`Cmd+K`) / Fast Launcher (`Cmd+N`) / modal dialogs & popovers
 *    (including unmanaged open dialogs before any background drawer)
 * 3. Right-hand Drawers (Artifacts / Inspector / Changes / Commits / Files / Threads)
 * 4. Returns `false` when none are open so main invokes fullscreen-safe window hide/close.
 */

import type { Event } from '../../shared/bridge.ts'
import { overlayStack } from '../ui/overlay-stack.ts'

export function dismissTopCloseLayer(stack = overlayStack): boolean {
  return stack.dismissCloseLayer()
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
