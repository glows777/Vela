/**
 * Shared renderer bridge accessor for Herdr RPCs, consumed by both
 * `renderer/herdr/` and `renderer/projects/` via `conversation-chrome/`.
 */

import type { Message } from '../../shared/bridge.ts'
import type { HerdrBridge } from '../../shared/herdr.ts'

export function getHerdrBridge(): HerdrBridge<Message> | undefined {
  if (typeof window === 'undefined') return undefined
  return window.vela?.herdr
}
