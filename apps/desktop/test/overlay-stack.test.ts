import { afterEach, describe, expect, test } from 'bun:test'
import { createOverlayStack } from '../src/renderer/ui/overlay-stack.ts'

const origDocument = globalThis.document

afterEach(() => {
  if (origDocument === undefined) {
    // @ts-expect-error test cleanup
    delete globalThis.document
  } else {
    globalThis.document = origDocument
  }
})

function makeEscapeEvent(
  overrides: Partial<{
    key: string
    keyCode: number
    isComposing: boolean
    defaultPrevented: boolean
  }> = {},
) {
  let prevented = overrides.defaultPrevented ?? false
  let stopped = false
  const event = {
    key: overrides.key ?? 'Escape',
    keyCode: overrides.keyCode ?? 27,
    isComposing: overrides.isComposing ?? false,
    get defaultPrevented() {
      return prevented
    },
    preventDefault() {
      prevented = true
    },
    stopPropagation() {
      stopped = true
    },
  }
  return {
    event: event as unknown as KeyboardEvent,
    wasPrevented: () => prevented,
    wasStopped: () => stopped,
  }
}

describe('OverlayLayerStack', () => {
  test('pops nested layers in strict LIFO order, one per Escape keypress', () => {
    const stack = createOverlayStack()
    const dismissed: string[] = []

    const unSheet = stack.push({
      id: 'threads-drawer',
      kind: 'sheet',
      blocksAppShortcuts: false,
      onDismiss: () => {
        dismissed.push('sheet')
        unSheet()
      },
    })
    const unFind = stack.push({
      id: 'session-find',
      kind: 'find',
      blocksAppShortcuts: false,
      onDismiss: () => {
        dismissed.push('find')
        unFind()
      },
    })
    const unPopover = stack.push({
      id: 'topbar-menu',
      kind: 'popover',
      blocksAppShortcuts: false,
      onDismiss: () => {
        dismissed.push('popover')
        unPopover()
      },
    })
    const unDialog = stack.push({
      id: 'confirm-dialog',
      kind: 'dialog',
      blocksAppShortcuts: true,
      onDismiss: () => {
        dismissed.push('dialog')
        unDialog()
      },
    })

    expect(stack.isBlocked()).toBe(true)
    expect(stack.top()?.id).toBe('confirm-dialog')

    for (const expected of ['dialog', 'popover', 'find', 'sheet']) {
      const esc = makeEscapeEvent()
      expect(stack.handleKeyDown(esc.event)).toBe(true)
      expect(esc.wasPrevented()).toBe(true)
      expect(esc.wasStopped()).toBe(true)
      expect(dismissed.at(-1)).toBe(expected)
    }

    expect(dismissed).toEqual(['dialog', 'popover', 'find', 'sheet'])
    expect(stack.isBlocked()).toBe(false)
    expect(stack.top()).toBeUndefined()
  })

  test('ignores CJK IME Escape events (isComposing, keyCode 229, Process)', () => {
    const stack = createOverlayStack()
    let dismissed = 0
    stack.push({
      id: 'dialog',
      kind: 'dialog',
      blocksAppShortcuts: true,
      onDismiss: () => {
        dismissed += 1
      },
    })

    for (const overrides of [
      { isComposing: true },
      { keyCode: 229 },
      { key: 'Process', keyCode: 229 },
    ]) {
      const esc = makeEscapeEvent(overrides)
      expect(stack.handleKeyDown(esc.event)).toBe(false)
      expect(esc.wasPrevented()).toBe(false)
      expect(esc.wasStopped()).toBe(false)
    }
    expect(dismissed).toBe(0)
  })

  test('terminal-focus passes Escape through to xterm without popping lower layers', () => {
    const stack = createOverlayStack()
    let lowerDismissed = 0
    stack.push({
      id: 'threads-drawer',
      kind: 'sheet',
      blocksAppShortcuts: false,
      onDismiss: () => {
        lowerDismissed += 1
      },
    })
    stack.push({
      id: 'terminal-pane',
      kind: 'terminal-focus',
      blocksAppShortcuts: false,
      passthroughEscape: true,
      onDismiss: () => {
        lowerDismissed += 1
      },
    })

    expect(stack.isBlocked()).toBe(false)
    const esc = makeEscapeEvent()
    expect(stack.handleKeyDown(esc.event)).toBe(false)
    expect(esc.wasPrevented()).toBe(false)
    expect(esc.wasStopped()).toBe(false)
    expect(lowerDismissed).toBe(0)
  })

  test('invokes escapeClosesPopoverFirst before popping top React dialog/popover layer', () => {
    let popoverHidden = false
    const fakePopover = {
      hidePopover() {
        popoverHidden = true
      },
    }
    globalThis.document = {
      activeElement: { matches: () => false },
      querySelector: (selector: string) =>
        selector === '[popover]:popover-open' && !popoverHidden
          ? fakePopover
          : null,
      getElementById: () => null,
    } as unknown as Document

    const stack = createOverlayStack()
    let dialogDismissed = 0
    stack.push({
      id: 'dialog',
      kind: 'dialog',
      blocksAppShortcuts: true,
      onDismiss: () => {
        dialogDismissed += 1
      },
    })

    // First Escape closes the native popover and keeps the dialog open.
    const esc1 = makeEscapeEvent()
    expect(stack.handleKeyDown(esc1.event)).toBe(true)
    expect(esc1.wasPrevented()).toBe(true)
    expect(popoverHidden).toBe(true)
    expect(dialogDismissed).toBe(0)

    // Second Escape closes the dialog now that no popover is open.
    const esc2 = makeEscapeEvent()
    expect(stack.handleKeyDown(esc2.event)).toBe(true)
    expect(dialogDismissed).toBe(1)
  })

  test('respects canDismiss on blocking dialogs vs non-blocking layers', () => {
    const stack = createOverlayStack()
    const dismissed: string[] = []
    stack.push({
      id: 'sheet',
      kind: 'sheet',
      blocksAppShortcuts: false,
      onDismiss: () => dismissed.push('sheet'),
    })
    stack.push({
      id: 'submitting-dialog',
      kind: 'dialog',
      blocksAppShortcuts: true,
      canDismiss: () => false,
      onDismiss: () => dismissed.push('dialog'),
    })

    const esc = makeEscapeEvent()
    expect(stack.handleKeyDown(esc.event)).toBe(false)
    expect(dismissed).toEqual([])
  })

  test('Dialog over Drawer blocks app shortcuts until Dialog pops while leaving Drawer open', () => {
    const stack = createOverlayStack()
    const dismissed: string[] = []

    const unDrawer = stack.push({
      id: 'threads-drawer',
      kind: 'sheet',
      blocksAppShortcuts: false,
      onDismiss: () => {
        dismissed.push('drawer')
        unDrawer()
      },
    })
    expect(stack.isBlocked()).toBe(false)

    const unDialog = stack.push({
      id: 'project-settings-dialog',
      kind: 'dialog',
      blocksAppShortcuts: true,
      onDismiss: () => {
        dismissed.push('dialog')
        unDialog()
      },
    })
    expect(stack.isBlocked()).toBe(true)

    const esc1 = makeEscapeEvent()
    expect(stack.handleKeyDown(esc1.event)).toBe(true)
    expect(dismissed).toEqual(['dialog'])
    expect(stack.isBlocked()).toBe(false)
    expect(stack.top()?.id).toBe('threads-drawer')

    const esc2 = makeEscapeEvent()
    expect(stack.handleKeyDown(esc2.event)).toBe(true)
    expect(dismissed).toEqual(['dialog', 'drawer'])
    expect(stack.top()).toBeUndefined()
  })
})
