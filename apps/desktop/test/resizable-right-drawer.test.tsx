import { afterEach, describe, expect, test } from 'bun:test'
import { createElement, type KeyboardEvent, type PointerEvent } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  ResizableRightDrawer,
  useResizableRightDrawer,
} from '../src/renderer/components/resizable-right-drawer.tsx'
import { useStreamingPageGuards } from '../src/renderer/components/streaming-page-guards.ts'
import { useListboxHighlight } from '../src/renderer/ui/listbox-highlight.ts'

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')

type ListenerMap = Map<string, Set<EventListener>>

function installMockWindow(innerWidth = 1440) {
  const listeners: ListenerMap = new Map()
  const mockWin = {
    innerWidth,
    addEventListener(type: string, fn: EventListener) {
      let bucket = listeners.get(type)
      if (!bucket) {
        bucket = new Set()
        listeners.set(type, bucket)
      }
      bucket.add(fn)
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn)
    },
    dispatch(type: string, init: Record<string, unknown> = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn({ type, ...init } as unknown as Event)
      }
    },
    listenerCount(type?: string) {
      if (type) return listeners.get(type)?.size ?? 0
      let total = 0
      for (const set of listeners.values()) total += set.size
      return total
    },
  }
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: mockWin,
  })
  return mockWin
}

afterEach(() => {
  if (originalWindow) {
    Object.defineProperty(globalThis, 'window', originalWindow)
  } else {
    Reflect.deleteProperty(globalThis, 'window')
  }
})

type HookResult = ReturnType<typeof useResizableRightDrawer>
type HookOptions = Parameters<typeof useResizableRightDrawer>[0]

function renderDrawerProbe(
  options: HookOptions,
  props?: {
    animated?: boolean
    ariaLabel?: string
    resizerLabel?: string
    dataTab?: string
  },
): { state: HookResult; html: string } {
  let captured: HookResult | undefined
  function Probe() {
    const drawer = useResizableRightDrawer(options)
    captured = drawer
    return (
      <ResizableRightDrawer
        animated={props?.animated}
        className="drawer-base"
        width={options.maximized || drawer.isOverlay ? undefined : drawer.width}
        aria-label={props?.ariaLabel ?? 'Test drawer'}
        data-drawer-tab={props?.dataTab}
        data-wide={drawer.isWide ? 'true' : 'false'}
        resizerHidden={drawer.resizerHidden}
        resizerLabel={props?.resizerLabel ?? 'Resize test drawer'}
        resizerClassName="resizer-base"
        resizerDraggingClassName="resizer-dragging"
        dragging={drawer.dragging}
        resizerProps={drawer.resizerProps}
      >
        <div data-body="true">Content</div>
      </ResizableRightDrawer>
    )
  }
  const html = renderToStaticMarkup(createElement(Probe))
  if (!captured) throw new Error('Hook did not run')
  return { state: captured, html }
}

function clampWidth(saved: number | null, containerWidth = 1440): number {
  const max = Math.max(320, Math.floor(containerWidth * 0.6))
  const raw = saved ?? 420
  return Math.min(max, Math.max(320, raw))
}

describe('ResizableRightDrawer & useResizableRightDrawer', () => {
  test('renders ARIA attributes, data-* selectors, clamped width, and hides resizer in overlay or maximized mode', () => {
    installMockWindow(1440)
    const desktop = renderDrawerProbe(
      {
        overlayBreakpoint: 1024,
        wideBreakpoint: 560,
        loadWidth: () => ({ width: 600, error: null }),
        saveWidth: () => null,
        resolveWidth: (saved, vw) => clampWidth(saved, vw),
        maxWidth: (vw) => Math.floor((vw ?? 1440) * 0.6),
        minWidth: 320,
      },
      {
        animated: true,
        ariaLabel: 'Inspector',
        resizerLabel: 'Resize inspector panel',
        dataTab: 'change',
      },
    )
    expect(desktop.state.width).toBe(600)
    expect(desktop.state.isOverlay).toBe(false)
    expect(desktop.state.isWide).toBe(true)
    expect(desktop.state.resizerHidden).toBe(false)
    expect(desktop.html).toContain('aria-label="Inspector"')
    expect(desktop.html).toContain('data-drawer-tab="change"')
    expect(desktop.html).toContain('data-wide="true"')
    expect(desktop.html).toContain('width:600px')
    expect(desktop.html).toContain('aria-label="Resize inspector panel"')
    expect(desktop.html).toContain('aria-orientation="vertical"')
    expect(desktop.html).toContain('aria-valuemin="320"')
    expect(desktop.html).toContain('aria-valuemax="864"')
    expect(desktop.html).toContain('aria-valuenow="600"')

    // Overlay mode (viewport <= overlayBreakpoint) hides resize handle and omits inline width
    installMockWindow(960)
    const overlay = renderDrawerProbe({
      overlayBreakpoint: 1024,
      wideBreakpoint: 560,
      loadWidth: () => ({ width: 600, error: 'Storage quota exceeded' }),
      saveWidth: () => null,
      resolveWidth: (saved, vw) => clampWidth(saved, vw),
      maxWidth: (vw) => Math.floor((vw ?? 960) * 0.6),
      minWidth: 320,
    })
    expect(overlay.state.isOverlay).toBe(true)
    expect(overlay.state.isWide).toBe(false)
    expect(overlay.state.resizerHidden).toBe(true)
    expect(overlay.state.storageError).toBe('Storage quota exceeded')
    expect(overlay.html).not.toContain('<hr')
    expect(overlay.html).not.toContain('width:')

    // Maximized mode forces isWide=true and hides resize handle
    installMockWindow(1440)
    const maximized = renderDrawerProbe({
      maximized: true,
      wideBreakpoint: 580,
      loadWidth: () => ({ width: 360, error: null }),
      saveWidth: () => null,
      resolveWidth: (saved, vw) => clampWidth(saved, vw),
      maxWidth: (vw) => Math.floor((vw ?? 1440) * 0.6),
      minWidth: (max) => Math.min(340, max),
    })
    expect(maximized.state.isWide).toBe(true)
    expect(maximized.state.resizerHidden).toBe(true)
    expect(maximized.html).not.toContain('<hr')

    // Combined containerRef + overlayBreakpoint tracks viewport width for overlay detection
    const containerRef = { current: null }
    installMockWindow(1200)
    const sideBySideWithRef = renderDrawerProbe({
      containerRef,
      overlayBreakpoint: 980,
      loadWidth: () => ({ width: 440, error: null }),
      saveWidth: () => null,
      resolveWidth: (saved) => saved ?? 440,
      maxWidth: () => 760,
      minWidth: 340,
    })
    expect(sideBySideWithRef.state.isOverlay).toBe(false)
    expect(sideBySideWithRef.state.resizerHidden).toBe(false)

    installMockWindow(980)
    const overlayWithRef = renderDrawerProbe({
      containerRef,
      overlayBreakpoint: 980,
      loadWidth: () => ({ width: 440, error: null }),
      saveWidth: () => null,
      resolveWidth: (saved) => saved ?? 440,
      maxWidth: () => 760,
      minWidth: 340,
    })
    expect(overlayWithRef.state.isOverlay).toBe(true)
    expect(overlayWithRef.state.resizerHidden).toBe(true)
  })

  test('pointer drag clamps width, cleans up window listeners, and respects saveOnlyOnMove', () => {
    const win = installMockWindow(1400)
    const savedValues: Array<number | null> = []

    const { state } = renderDrawerProbe({
      saveOnlyOnMove: true,
      loadWidth: () => ({ width: 420, error: null }),
      saveWidth: (next) => {
        savedValues.push(next)
        return null
      },
      resolveWidth: (saved, vw) => clampWidth(saved, vw),
      maxWidth: (vw) => Math.floor((vw ?? 1400) * 0.6),
      minWidth: 320,
    })

    // Non-primary mouse button is ignored
    let prevented = false
    state.resizerProps.onPointerDown({
      button: 2,
      clientX: 900,
      preventDefault: () => {
        prevented = true
      },
    } as unknown as PointerEvent<HTMLHRElement>)
    expect(prevented).toBe(false)
    expect(win.listenerCount()).toBe(0)

    // Click without horizontal motion under saveOnlyOnMove=true does not persist
    state.resizerProps.onPointerDown({
      button: 0,
      clientX: 900,
      preventDefault: () => {
        prevented = true
      },
    } as unknown as PointerEvent<HTMLHRElement>)
    expect(prevented).toBe(true)
    expect(win.listenerCount('pointermove')).toBe(1)
    win.dispatch('pointermove', { clientX: 900 })
    win.dispatch('pointerup')
    expect(savedValues).toEqual([])
    expect(win.listenerCount()).toBe(0)

    // Dragging left widens drawer and clamps to maxWidth (1400 * 0.6 = 840)
    state.resizerProps.onPointerDown({
      button: 0,
      clientX: 900,
      preventDefault: () => {},
    } as unknown as PointerEvent<HTMLHRElement>)
    win.dispatch('pointermove', { clientX: 780 }) // 420 + (900 - 780) = 540
    win.dispatch('pointerup')
    expect(savedValues).toEqual([540])
    expect(win.listenerCount()).toBe(0)

    // Dragging past max clamps to 840; pointercancel also cleans up listeners
    state.resizerProps.onPointerDown({
      button: 0,
      clientX: 900,
      preventDefault: () => {},
    } as unknown as PointerEvent<HTMLHRElement>)
    win.dispatch('pointermove', { clientX: 100 }) // 420 + 800 -> clamped to 840
    win.dispatch('pointercancel')
    expect(savedValues).toEqual([540, 840])
    expect(win.listenerCount()).toBe(0)
  })

  test('keyboard ArrowLeft, ArrowRight, Home, and double-click resize and reset cleanly', () => {
    installMockWindow(1400)
    const savedValues: Array<number | null> = []

    const { state } = renderDrawerProbe({
      keyStep: 24,
      loadWidth: () => ({ width: 420, error: null }),
      saveWidth: (next) => {
        savedValues.push(next)
        return null
      },
      resolveWidth: (saved, vw) => clampWidth(saved, vw),
      maxWidth: (vw) => Math.floor((vw ?? 1400) * 0.6),
      minWidth: 320,
    })

    let prevented = 0
    const keyEvent = (key: string) =>
      ({
        key,
        preventDefault: () => {
          prevented += 1
        },
      }) as unknown as KeyboardEvent<HTMLHRElement>

    state.resizerProps.onKeyDown(keyEvent('ArrowLeft'))
    expect(savedValues.at(-1)).toBe(444)

    state.resizerProps.onKeyDown(keyEvent('ArrowRight'))
    expect(savedValues.at(-1)).toBe(396)

    state.resizerProps.onKeyDown(keyEvent('Home'))
    expect(savedValues.at(-1)).toBeNull()
    expect(prevented).toBe(3)

    savedValues.push(500)
    state.resizerProps.onDoubleClick()
    expect(savedValues.at(-1)).toBeNull()
  })
})

describe('shared renderer UI hooks', () => {
  test('useListboxHighlight guards pointer hover during scroll and deduplicates stationary pointermove', () => {
    let highlight: ReturnType<typeof useListboxHighlight> | undefined
    function Probe() {
      highlight = useListboxHighlight({
        open: true,
        reduced: false,
        containerRef: { current: null },
        activeKey: '0:help',
        resolveActiveElement: () => null,
      })
      return createElement('div')
    }
    renderToStaticMarkup(createElement(Probe))
    if (!highlight) throw new Error('Hook did not run')

    expect(highlight.shouldHoverPointer(40, 80)).toBe(true)
    // Stationary pointer coordinates are ignored
    expect(highlight.shouldHoverPointer(40, 80)).toBe(false)
    // Moving while scrolling is suppressed during the 120ms scroll hover guard
    highlight.markScrolling()
    expect(highlight.shouldHoverPointer(45, 110)).toBe(false)
  })

  test('useStreamingPageGuards respects reducedMotionOverride and initial document visibility', () => {
    let guards: ReturnType<typeof useStreamingPageGuards> | undefined
    function Probe({ reduced }: { reduced?: boolean }) {
      guards = useStreamingPageGuards({ current: null }, () => {}, reduced)
      return createElement('div')
    }
    renderToStaticMarkup(createElement(Probe, { reduced: true }))
    expect(guards).toEqual({
      reducedMotion: true,
      selecting: false,
      hidden: false,
    })
  })
})
