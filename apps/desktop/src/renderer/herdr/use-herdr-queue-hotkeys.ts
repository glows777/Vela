/**
 * Queue hotkeys for active Herdr GUI chats (kept separate from `herdr-chat-hooks.ts`
 * to minimize cross-slice merge surface):
 * - `Opt+Up` (`Alt+ArrowUp`): pop the last queued message back into Composer for editing
 * - `Cmd+Shift+Enter` / `Ctrl+Shift+Enter`: immediately steer/send the first queued message
 */

import { type RefObject, useCallback, useEffect, useRef } from 'react'
import type { HerdrTerminalQueueState } from '../../shared/herdr.ts'
import { hasUnmanagedOpenDialog, overlayStack } from '../ui/overlay-stack.ts'

export function useHerdrQueueHotkeys({
  enabled,
  isMac,
  queue,
  isWorking,
  isBlocked,
  queueBusy,
  stageContainerRef,
  onQueueEdit,
  onQueueSendNow,
}: {
  enabled: boolean
  isMac: boolean
  queue: HerdrTerminalQueueState | undefined
  isWorking: boolean
  isBlocked: boolean
  queueBusy: boolean
  stageContainerRef?: RefObject<HTMLElement | null>
  onQueueEdit: (id: string) => void
  onQueueSendNow: (id?: string) => void
}) {
  const stateRef = useRef({
    queue,
    isWorking,
    isBlocked,
    queueBusy,
    onQueueEdit,
    onQueueSendNow,
  })
  stateRef.current = {
    queue,
    isWorking,
    isBlocked,
    queueBusy,
    onQueueEdit,
    onQueueSendNow,
  }

  const popLastQueued = useCallback((): boolean => {
    const { queue: q, isBlocked: blocked, queueBusy: busy } = stateRef.current
    const items = q?.items
    if (!items || items.length === 0 || busy) return false
    for (let i = items.length - 1; i >= 0; i--) {
      const candidate = items[i]!
      if (candidate.native && (blocked || candidate.editable === false)) {
        continue
      }
      stateRef.current.onQueueEdit(candidate.id)
      return true
    }
    return false
  }, [])

  const steerFirstQueued = useCallback((): boolean => {
    const {
      queue: q,
      isWorking: working,
      isBlocked: blocked,
      queueBusy: busy,
    } = stateRef.current
    const first = q?.items[0]
    if (!first || busy) return false
    if (first.native) {
      if (blocked || first.canSendNow === false) return false
    } else if (!working && blocked) {
      return false
    }
    stateRef.current.onQueueSendNow(first.id)
    return true
  }, [])

  // Also handle queue hotkeys when focus is on the active chat stage (outside dialogs/terminals/other inputs).
  useEffect(() => {
    if (!enabled) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.key === 'Process' ||
        event.keyCode === 229 ||
        event.repeat
      ) {
        return
      }
      if (overlayStack.isBlocked() || hasUnmanagedOpenDialog()) return
      const target = event.target
      if (target instanceof HTMLElement) {
        if (
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'INPUT' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable
        ) {
          return
        }
        if (
          target.closest(
            '.xterm, [data-herdr-terminal-stage], [data-terminal-pane], [data-view-mode="terminal"]',
          )
        ) {
          return
        }
        const stage = stageContainerRef?.current
        if (stage && !stage.contains(target) && target !== document.body) {
          return
        }
      }

      if (
        event.altKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        event.key === 'ArrowUp' &&
        popLastQueued()
      ) {
        event.preventDefault()
        return
      }

      const primaryMod = isMac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey
      if (
        primaryMod &&
        event.shiftKey &&
        !event.altKey &&
        event.key === 'Enter' &&
        steerFirstQueued()
      ) {
        event.preventDefault()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [enabled, isMac, stageContainerRef, popLastQueued, steerFirstQueued])

  return { popLastQueued, steerFirstQueued }
}
