import { type RefObject, useEffect } from 'react'
import type { UsagePeriod } from '../../shared/usage.ts'
import { hasUnmanagedOpenDialog, overlayStack } from '../ui/overlay-stack.ts'
import { USAGE_PERIODS } from './usage-format.ts'

const isMac =
  typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac')

const NON_TEXT_INPUT_TYPES = new Set([
  'radio',
  'checkbox',
  'button',
  'submit',
  'reset',
  'range',
  'color',
  'file',
  'image',
])

export function isTextEditableTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) {
    return false
  }
  if (target.isContentEditable) return true
  if (target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') return true
  if (target.tagName === 'INPUT') {
    const type = (target as HTMLInputElement).type.toLowerCase()
    return !NON_TEXT_INPUT_TYPES.has(type)
  }
  return false
}

/**
 * Scoped Usage page shortcuts: `⌘⇧1–5` (`Ctrl+Shift+1–5`) for period switching
 * and `Esc` for dismissing the Day Inspector. Respects popovers, dialogs, repeats,
 * and text inputs while continuing to fire after `<MacSegmented>` radio focus.
 */
export function useUsageShortcuts({
  selectedDateRef,
  onSelectPeriod,
  onClearDate,
}: {
  selectedDateRef: RefObject<string | null>
  onSelectPeriod: (period: UsagePeriod) => void
  onClearDate: () => void
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.key === 'Process'
      ) {
        return
      }
      const hasPopoverOpen =
        overlayStack.hasKind('popover') ||
        Boolean(document.querySelector('[popover]:popover-open'))
      if (
        overlayStack.isBlocked() ||
        hasUnmanagedOpenDialog() ||
        hasPopoverOpen
      ) {
        return
      }
      if (isTextEditableTarget(event.target)) return

      if (event.key === 'Escape' && selectedDateRef.current) {
        event.preventDefault()
        onClearDate()
        return
      }
      const modMatch = isMac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey
      if (!modMatch || !event.shiftKey || event.altKey) return

      let digitIndex = -1
      if (/^Digit[1-5]$/.test(event.code)) {
        digitIndex = Number(event.code.slice(5)) - 1
      } else if (event.key >= '1' && event.key <= '5') {
        digitIndex = Number(event.key) - 1
      }
      const nextPeriod = USAGE_PERIODS[digitIndex]
      if (!nextPeriod) return
      event.preventDefault()
      onSelectPeriod(nextPeriod)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selectedDateRef, onSelectPeriod, onClearDate])
}
