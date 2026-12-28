import { describe, expect, test } from 'bun:test'
import {
  queryAnchorableReadingBlocks,
  type ReadingAnchor,
  readingAnchorTarget,
} from '../src/renderer/components/conversation-anchor.ts'
import {
  computeStreamingFloor,
  createUnseenTracker,
  DISCLOSURE_LOCK_MS,
  DisclosureCursorLockController,
  easeOutFloor,
  FLOOR_MAX_SLACK_RATIO,
  FLOOR_RELEASE_MS,
  findDisclosureHeader,
  interpolateFloorRelease,
  type ReadingRowDescriptor,
  resetUnseenTracker,
  StreamingHeightFloorController,
  syncUnseenTracker,
} from '../src/renderer/components/conversation-stability.ts'

describe('StreamingHeightFloor pure math', () => {
  test('tracks high-water height upward and caps shrink slack at 0.4 * viewportHeight', () => {
    const vh = 800
    // Monotonic growth raises the floor.
    expect(computeStreamingFloor(0, 300, vh)).toBe(300)
    expect(computeStreamingFloor(300, 520, vh)).toBe(520)

    // Mid-turn collapse within 0.4 * vh (320px) holds exact previous floor -> zero bounce.
    expect(computeStreamingFloor(520, 360, vh)).toBe(520)
    expect(computeStreamingFloor(520, 200, vh)).toBe(520)

    // Giant collapse exceeding 0.4 * vh caps floor at contentHeight + 0.4 * vh.
    expect(computeStreamingFloor(900, 180, vh)).toBe(
      180 + vh * FLOOR_MAX_SLACK_RATIO,
    )
    expect(computeStreamingFloor(900, 180, vh)).toBe(500)

    // Once content grows again past the floor, floor tracks upward seamlessly.
    expect(computeStreamingFloor(500, 540, vh)).toBe(540)
  })

  test('releases floor slack smoothly over 200ms cubic ease-out', () => {
    expect(FLOOR_RELEASE_MS).toBe(200)
    expect(easeOutFloor(0)).toBe(0)
    expect(easeOutFloor(1)).toBe(1)
    // Ease-out progresses faster in the first half than linearly.
    expect(easeOutFloor(0.5)).toBeGreaterThan(0.5)

    const start = interpolateFloorRelease(480, 280, 0)
    expect(start.done).toBe(false)
    expect(start.height).toBeCloseTo(480, 2)

    const quarter = interpolateFloorRelease(480, 280, 50)
    const half = interpolateFloorRelease(480, 280, 100)
    const threeQuarter = interpolateFloorRelease(480, 280, 150)
    expect(quarter.done).toBe(false)
    expect(half.done).toBe(false)
    expect(threeQuarter.done).toBe(false)
    expect(quarter.height).toBeLessThan(start.height)
    expect(half.height).toBeLessThan(quarter.height)
    expect(threeQuarter.height).toBeLessThan(half.height)
    expect(threeQuarter.height).toBeGreaterThan(280)

    const end = interpolateFloorRelease(480, 280, FLOOR_RELEASE_MS)
    expect(end.done).toBe(true)
    expect(end.height).toBe(280)

    // No-op when floor does not exceed contentHeight.
    expect(interpolateFloorRelease(280, 280, 10)).toEqual({
      height: 280,
      done: true,
    })
  })
})

function makeFakeBox(
  height: number,
  datasetInit: Record<string, string | undefined> = {},
) {
  let contentH = height
  const props = new Map<string, string>()
  const dataset: Record<string, string | undefined> = { ...datasetInit }
  const child = {
    getBoundingClientRect: () => ({
      top: 100,
      bottom: 100 + contentH,
      height: contentH,
    }),
  }
  const el = {
    isConnected: true,
    childElementCount: 1,
    children: [child],
    dataset,
    closest: (_selector: string): unknown => null,
    style: {
      setProperty(name: string, value: string) {
        props.set(name, value)
      },
      removeProperty(name: string) {
        props.delete(name)
      },
    },
    getBoundingClientRect: () => ({
      top: 100,
      bottom:
        100 +
        Math.max(contentH, parseFloat(props.get('--vela-floor-height') ?? '0')),
      height: Math.max(
        contentH,
        parseFloat(props.get('--vela-floor-height') ?? '0'),
      ),
    }),
    setContentHeight(next: number) {
      contentH = next
    },
    floorVar: () => props.get('--vela-floor-height'),
  }
  return el
}

describe('StreamingHeightFloorController lifecycle & zero-leak cleanup', () => {
  test('holds min-height on mid-turn shrink, eases out over 200ms on settle, and clears on !following or reducedMotion', () => {
    const origRaf = globalThis.requestAnimationFrame
    const origCaf = globalThis.cancelAnimationFrame
    const origPerf = globalThis.performance
    const scheduled = new Map<number, FrameRequestCallback>()
    let nextId = 1
    let now = 1000

    globalThis.performance = {
      ...origPerf,
      now: () => now,
    } as Performance
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextId++
      scheduled.set(id, cb)
      return id
    }
    globalThis.cancelAnimationFrame = (id) => {
      scheduled.delete(id)
    }

    try {
      const ctrl = new StreamingHeightFloorController()
      const container = {
        clientHeight: 800,
        contains: () => true,
        querySelectorAll: () => [],
      } as unknown as HTMLElement
      const turn = makeFakeBox(420, { run: 'run-1' })

      // Streaming starts -> sets holding floor to 420px.
      ctrl.update(turn as unknown as HTMLElement, container, {
        following: true,
        reducedMotion: false,
      })
      expect(turn.dataset.heightFloor).toBe('holding')
      expect(turn.floorVar()).toBe('420px')

      // Mid-turn thinking/step collapse shrinks natural content from 420px -> 260px:
      // floor stays pinned at 420px (within 0.4 * 800 = 320px slack) -> ZERO upward bounce!
      turn.setContentHeight(260)
      ctrl.update(turn as unknown as HTMLElement, container, {
        following: true,
        reducedMotion: false,
      })
      expect(turn.dataset.heightFloor).toBe('holding')
      expect(turn.floorVar()).toBe('420px')

      // Streaming settles -> starts 200ms ease-out release on the same connected element.
      let releaseFrames = 0
      ctrl.update(undefined, container, {
        following: true,
        reducedMotion: false,
        onReleaseFrame: () => {
          releaseFrames++
        },
      })
      expect(turn.dataset.heightFloor).toBe('releasing')
      expect(scheduled.size).toBe(1)

      // Mid-release (100ms): floor has eased partway from 420px toward 260px.
      now = 1100
      const [id1, cb1] = [...scheduled.entries()][0]!
      scheduled.delete(id1)
      cb1(now)
      const midPx = parseFloat(turn.floorVar() ?? '0')
      expect(midPx).toBeGreaterThan(260)
      expect(midPx).toBeLessThan(420)
      expect(releaseFrames).toBe(1)
      expect(scheduled.size).toBe(1)

      // Finish release (210ms): cleans up attribute, style, and rAF (leaks=0).
      now = 1210
      const [id2, cb2] = [...scheduled.entries()][0]!
      scheduled.delete(id2)
      cb2(now)
      expect(turn.dataset.heightFloor).toBeUndefined()
      expect(turn.floorVar()).toBeUndefined()
      expect(scheduled.size).toBe(0)

      // Guardrail: !following drops floor immediately with 0 leaked rAFs.
      turn.setContentHeight(500)
      ctrl.update(turn as unknown as HTMLElement, container, {
        following: true,
        reducedMotion: false,
      })
      expect(turn.floorVar()).toBe('500px')
      ctrl.update(turn as unknown as HTMLElement, container, {
        following: false,
        reducedMotion: false,
      })
      expect(turn.dataset.heightFloor).toBeUndefined()
      expect(turn.floorVar()).toBeUndefined()
      expect(scheduled.size).toBe(0)

      // Guardrail: reducedMotion drops floor immediately on settle (0ms, no rAF).
      ctrl.update(turn as unknown as HTMLElement, container, {
        following: true,
        reducedMotion: true,
      })
      turn.setContentHeight(300)
      ctrl.update(undefined, container, {
        following: true,
        reducedMotion: true,
      })
      expect(turn.dataset.heightFloor).toBeUndefined()
      expect(turn.floorVar()).toBeUndefined()
      expect(scheduled.size).toBe(0)

      ctrl.clear()
      expect(scheduled.size).toBe(0)
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCaf
      globalThis.performance = origPerf
    }
  })

  test('hands off floor to enclosing assistant article on Native multi-step settle (skipping collapsed TurnRollup processPart) and carries floor across Tier 1 -> Tier 2 Herdr handoff', () => {
    const origRaf = globalThis.requestAnimationFrame
    const origCaf = globalThis.cancelAnimationFrame
    const origPerf = globalThis.performance
    const scheduled = new Map<number, FrameRequestCallback>()
    let nextId = 1
    let now = 2000

    globalThis.performance = {
      ...origPerf,
      now: () => now,
    } as Performance
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextId++
      scheduled.set(id, cb)
      return id
    }
    globalThis.cancelAnimationFrame = (id) => {
      scheduled.delete(id)
    }

    try {
      // 1. Native multi-step settle: LiveStreamTurn unmounts, MessageView renders enclosing
      //    <article data-role="assistant"> with a hidden collapsed processPart followed by visible answerPart.
      const assistantArticle = makeFakeBox(240, { role: 'assistant' })
      const collapsedRollup = { dataset: { open: 'false' } }
      const hiddenProcessPart = makeFakeBox(0, {
        run: 'run-multi',
        readingId: 'p-proc',
      })
      hiddenProcessPart.closest = (sel: string) =>
        sel === '.vela-collapsible'
          ? collapsedRollup
          : sel === 'article[data-role="assistant"]'
            ? assistantArticle
            : null
      const visibleAnswerPart = makeFakeBox(180, {
        run: 'run-multi',
        readingId: 'p-ans',
      })
      visibleAnswerPart.closest = (sel: string) =>
        sel === 'article[data-role="assistant"]' ? assistantArticle : null

      const liveTurn = makeFakeBox(460, {
        run: 'run-multi',
        streaming: 'true',
      })
      const container = {
        clientHeight: 800,
        contains: (el: unknown) => el === assistantArticle,
        querySelectorAll: () => [hiddenProcessPart, visibleAnswerPart],
      } as unknown as HTMLElement

      const ctrl = new StreamingHeightFloorController()
      ctrl.update(liveTurn as unknown as HTMLElement, container, {
        following: true,
        reducedMotion: false,
      })
      expect(liveTurn.floorVar()).toBe('460px')

      // LiveStreamTurn unmounts; settle must target `assistantArticle`, NOT `hiddenProcessPart`.
      liveTurn.isConnected = false
      ctrl.update(undefined, container, {
        following: true,
        reducedMotion: false,
      })
      expect(hiddenProcessPart.dataset.heightFloor).toBeUndefined()
      expect(hiddenProcessPart.floorVar()).toBeUndefined()
      expect(assistantArticle.dataset.heightFloor).toBe('releasing')
      expect(assistantArticle.floorVar()).toBe('460px')
      expect(scheduled.size).toBe(1)

      // Finish 200ms release cleanly.
      now = 2220
      const [id1, cb1] = [...scheduled.entries()][0]!
      scheduled.delete(id1)
      cb1(now)
      expect(assistantArticle.dataset.heightFloor).toBeUndefined()
      expect(assistantArticle.floorVar()).toBeUndefined()
      expect(scheduled.size).toBe(0)

      // 2. Tier 1 (`data-live-preview="true"` disconnected) -> Tier 2 (`data-revealing="true"`) handoff
      //    must carry previous high-water floor instead of resetting to 0.
      const tier1Preview = makeFakeBox(380, {
        streaming: 'true',
        livePreview: 'true',
        run: 'herdr-turn-1',
      })
      ctrl.update(tier1Preview as unknown as HTMLElement, container, {
        following: true,
        reducedMotion: false,
      })
      expect(tier1Preview.floorVar()).toBe('380px')

      tier1Preview.isConnected = false
      const tier2Reveal = makeFakeBox(190, { revealing: 'true' })
      ctrl.update(tier2Reveal as unknown as HTMLElement, container, {
        following: true,
        reducedMotion: false,
      })
      expect(tier1Preview.floorVar()).toBeUndefined()
      expect(tier2Reveal.dataset.heightFloor).toBe('holding')
      expect(tier2Reveal.floorVar()).toBe('380px')

      ctrl.clear()
      expect(scheduled.size).toBe(0)
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCaf
      globalThis.performance = origPerf
    }
  })
})

describe('DisclosureCursorLockController & findDisclosureHeader', () => {
  test('locks toggled historical header viewport top across transition and cancels cleanly on scroll', () => {
    const origRaf = globalThis.requestAnimationFrame
    const origCaf = globalThis.cancelAnimationFrame
    const origPerf = globalThis.performance
    const scheduled = new Map<number, FrameRequestCallback>()
    let nextId = 1
    let now = 5000

    globalThis.performance = {
      ...origPerf,
      now: () => now,
    } as Performance
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextId++
      scheduled.set(id, cb)
      return id
    }
    globalThis.cancelAnimationFrame = (id) => {
      scheduled.delete(id)
    }

    try {
      let scrollTop = 200
      let headerDocY = 480
      const box = {
        get scrollTop() {
          return scrollTop
        },
        set scrollTop(v: number) {
          scrollTop = v
        },
        getBoundingClientRect: () => ({ top: 100, bottom: 700, height: 600 }),
      } as unknown as HTMLElement

      const header = {
        isConnected: true,
        nextElementSibling: null,
        getBoundingClientRect: () => ({
          top: 100 + (headerDocY - scrollTop),
          bottom: 124 + (headerDocY - scrollTop),
          height: 24,
        }),
      } as unknown as HTMLButtonElement

      const ctrl = new DisclosureCursorLockController()
      const adjustedTops: number[] = []
      let settled = 0

      // Start lock when header is at container offset 280px (480 - 200).
      ctrl.start(box, header, {
        reducedMotion: false,
        onScrollAdjusted: (top) => adjustedTops.push(top),
        onSettled: () => {
          settled++
        },
      })
      expect(ctrl.active).toBe(true)
      expect(scheduled.size).toBe(1)

      // Simulate layout shift moving headerDocY by +90px mid-transition.
      headerDocY = 570
      now = 5080
      const [id1, cb1] = [...scheduled.entries()][0]!
      scheduled.delete(id1)
      cb1(now)
      expect(scrollTop).toBe(290)
      expect(
        header.getBoundingClientRect().top - box.getBoundingClientRect().top,
      ).toBe(280)
      expect(adjustedTops).toEqual([290])
      expect(settled).toBe(0)

      // After DISCLOSURE_LOCK_MS, settles cleanly and releases rAF (leaks=0).
      now = 5000 + DISCLOSURE_LOCK_MS + 10
      const [id2, cb2] = [...scheduled.entries()][0]!
      scheduled.delete(id2)
      cb2(now)
      expect(ctrl.active).toBe(false)
      expect(settled).toBe(1)
      expect(scheduled.size).toBe(0)

      // Immediate cancel on user scroll releases rAF without firing onSettled.
      ctrl.start(box, header, {
        reducedMotion: false,
        onScrollAdjusted: () => {},
        onSettled: () => {
          settled++
        },
      })
      expect(scheduled.size).toBe(1)
      ctrl.cancel()
      expect(ctrl.active).toBe(false)
      expect(scheduled.size).toBe(0)
      expect(settled).toBe(1)
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCaf
      globalThis.performance = origPerf
    }
  })

  test('findDisclosureHeader accepts visible historical step/thinking headers and rejects live or off-screen headers', () => {
    const makeBoundary = () =>
      ({
        contains: () => true,
        getBoundingClientRect: () => ({ top: 0, bottom: 600, height: 600 }),
      }) as unknown as HTMLElement

    const makeTarget = (
      dataset: Record<string, string>,
      top: number,
      bottom: number,
    ) => {
      const btn = {
        parentElement: { dataset },
        getBoundingClientRect: () => ({ top, bottom, height: bottom - top }),
      } as unknown as HTMLButtonElement
      const target = Object.assign(Object.create(Element.prototype), {
        closest: () => btn,
      }) as EventTarget
      return { btn, target }
    }

    const origElement = globalThis.Element
    class FakeElement {}
    if (typeof globalThis.Element === 'undefined') {
      ;(globalThis as unknown as { Element: typeof FakeElement }).Element =
        FakeElement
    }

    try {
      const boundary = makeBoundary()
      const histStep = makeTarget(
        { stepBlock: 'true', stepLive: 'false' },
        200,
        224,
      )
      expect(findDisclosureHeader(histStep.target, boundary)).toBe(histStep.btn)

      const histThinking = makeTarget({ thinkingActive: 'false' }, 250, 274)
      expect(findDisclosureHeader(histThinking.target, boundary)).toBe(
        histThinking.btn,
      )

      const liveStep = makeTarget(
        { stepBlock: 'true', stepLive: 'true' },
        200,
        224,
      )
      expect(findDisclosureHeader(liveStep.target, boundary)).toBeNull()

      const liveThinking = makeTarget({ thinkingActive: 'true' }, 200, 224)
      expect(findDisclosureHeader(liveThinking.target, boundary)).toBeNull()

      const offscreen = makeTarget(
        { stepBlock: 'true', stepLive: 'false' },
        -120,
        -96,
      )
      expect(findDisclosureHeader(offscreen.target, boundary)).toBeNull()
    } finally {
      if (origElement === undefined) {
        delete (globalThis as unknown as { Element?: unknown }).Element
      }
    }
  })
})

describe('UnseenTrackerState for JumpToBottom badge', () => {
  const row = (
    id: string,
    allIds: readonly string[] = [id],
    optimistic = false,
  ): ReadingRowDescriptor => ({ id, allIds, optimistic })

  test('tracks bottom arrivals while !following, ignores loadEarlier prepends, and resets on follow', () => {
    const tracker = createUnseenTracker()

    // Initial history while following -> 0 unseen.
    expect(
      syncUnseenTracker(tracker, [row('m1'), row('m2')], { following: true }),
    ).toBe(0)

    // Scroll up -> still 0 unseen.
    expect(
      syncUnseenTracker(tracker, [row('m1'), row('m2')], { following: false }),
    ).toBe(0)

    // loadEarlier prepends older m0 at the top -> MUST NOT increment unseen!
    expect(
      syncUnseenTracker(tracker, [row('m0'), row('m1'), row('m2')], {
        following: false,
      }),
    ).toBe(0)

    // New assistant reply m3 arrives at bottom while !following -> 1 unseen.
    expect(
      syncUnseenTracker(tracker, [row('m0'), row('m1'), row('m2'), row('m3')], {
        following: false,
      }),
    ).toBe(1)

    // Merged final answer m4 lands into trailing assistant turn m3 -> 2 unseen.
    expect(
      syncUnseenTracker(
        tracker,
        [row('m0'), row('m1'), row('m2'), row('m3', ['m3', 'm4'])],
        { following: false },
      ),
    ).toBe(2)

    // Earlier step m_prev prepended into m3 via loadEarlier -> MUST NOT increment unseen!
    expect(
      syncUnseenTracker(
        tracker,
        [
          row('m0'),
          row('m1'),
          row('m2'),
          row('m_prev', ['m_prev', 'm3', 'm4']),
        ],
        { following: false },
      ),
    ).toBe(2)

    // Optimistic pending user row ignored; committed follow-up m5 increments -> 3 unseen.
    expect(
      syncUnseenTracker(
        tracker,
        [
          row('m0'),
          row('m1'),
          row('m2'),
          row('m_prev', ['m_prev', 'm3', 'm4']),
          row('pending:1', ['pending:1'], true),
        ],
        { following: false },
      ),
    ).toBe(2)
    expect(
      syncUnseenTracker(
        tracker,
        [
          row('m0'),
          row('m1'),
          row('m2'),
          row('m_prev', ['m_prev', 'm3', 'm4']),
          row('m5'),
        ],
        { following: false },
      ),
    ).toBe(3)

    // Suppressed revalidation while !following does not falsely increment.
    expect(
      syncUnseenTracker(
        tracker,
        [
          row('m0'),
          row('m1'),
          row('m2'),
          row('m_prev', ['m_prev', 'm3', 'm4']),
          row('m5'),
          row('m6'),
        ],
        { following: false, suppress: true },
      ),
    ).toBe(3)

    // Jumping back to bottom (following: true) resets unseen count to 0.
    expect(
      syncUnseenTracker(
        tracker,
        [
          row('m0'),
          row('m1'),
          row('m2'),
          row('m_prev', ['m_prev', 'm3', 'm4']),
          row('m5'),
          row('m6'),
        ],
        { following: true },
      ),
    ).toBe(0)

    // Session switch reset clears state cleanly.
    resetUnseenTracker(tracker)
    expect(tracker.unseenCount).toBe(0)
    expect(tracker.lastBottomId).toBeNull()
    expect(tracker.knownIds.size).toBe(0)
    expect(tracker.seeded).toBe(false)
  })

  test('returning to a scrolled-up (!following) session and async hydration after reset seed baseline with 0 unseen', () => {
    const tracker = createUnseenTracker()
    const history = Array.from({ length: 20 }, (_, i) => row(`m${i + 1}`))

    // Re-entering a scrolled-up session with existing history already mounted: seed: true -> 0 unseen!
    resetUnseenTracker(tracker)
    expect(
      syncUnseenTracker(tracker, history, {
        following: false,
        suppress: false,
        seed: true,
      }),
    ).toBe(0)
    expect(tracker.seeded).toBe(true)

    // Subsequent genuinely new arrival while still scrolled up -> 1 unseen.
    expect(
      syncUnseenTracker(tracker, [...history, row('m21')], {
        following: false,
        suppress: false,
      }),
    ).toBe(1)

    // Re-entering a scrolled-up session while DOM is initially empty, then async history hydrates -> 0 unseen!
    resetUnseenTracker(tracker)
    expect(
      syncUnseenTracker(tracker, [], {
        following: false,
        suppress: false,
        seed: true,
      }),
    ).toBe(0)
    expect(tracker.seeded).toBe(false)

    // Async history arrives with 20 rows while still !following -> seeds baseline, 0 unseen!
    expect(
      syncUnseenTracker(tracker, history, {
        following: false,
        suppress: false,
      }),
    ).toBe(0)
    expect(tracker.seeded).toBe(true)

    // Genuine live message after hydration -> 1 unseen!
    expect(
      syncUnseenTracker(tracker, [...history, row('m21')], {
        following: false,
        suppress: false,
      }),
    ).toBe(1)
  })
})

describe('queryAnchorableReadingBlocks & readingAnchorTarget clipping safety (#1274)', () => {
  type FakeBlockEl = {
    source: string
    top: number
    connected: boolean
    liveWindowFull?: string
    collapsibleOpen?: string
    closest(selector: string): { dataset: Record<string, string> } | null
    getAttribute(name: string): string | null
    getBoundingClientRect(): { top: number; bottom: number }
  }

  function makeBlock(opts: {
    source: string
    top: number
    connected?: boolean
    liveWindowFull?: string
    collapsibleOpen?: string
  }): FakeBlockEl {
    return {
      source: opts.source,
      top: opts.top,
      connected: opts.connected ?? true,
      liveWindowFull: opts.liveWindowFull,
      collapsibleOpen: opts.collapsibleOpen,
      closest(selector: string) {
        if (
          selector === '.vela-step-live-window' &&
          this.liveWindowFull !== undefined
        ) {
          return { dataset: { full: this.liveWindowFull } }
        }
        if (
          selector === '.vela-collapsible' &&
          this.collapsibleOpen !== undefined
        ) {
          return { dataset: { open: this.collapsibleOpen } }
        }
        return null
      },
      getAttribute(name: string) {
        return name === 'data-source' ? this.source : null
      },
      getBoundingClientRect() {
        return { top: this.top, bottom: this.top + 24 }
      },
    }
  }

  test('skips clipped live-window and closed collapsible blocks and matches unique scoped data-source cleanly', () => {
    const clippedThinking = makeBlock({
      source: 'th::0:0:0',
      top: -12_000,
      liveWindowFull: 'false',
      collapsibleOpen: 'true',
    })
    const closedThinking = makeBlock({
      source: 'th::1:0:0',
      top: 100,
      collapsibleOpen: 'false',
    })
    const visibleAnswer = makeBlock({
      source: '["t1",0]:0:0',
      top: 320,
    })

    const blocks = [clippedThinking, closedThinking, visibleAnswer]
    const row = {
      querySelectorAll: () => blocks,
      querySelector: () => null,
      contains: (el: unknown) =>
        blocks.includes(el as FakeBlockEl) && (el as FakeBlockEl).connected,
      getBoundingClientRect: () => ({ top: 200, bottom: 500 }),
    } as unknown as HTMLElement

    expect(queryAnchorableReadingBlocks(row)).toEqual([
      visibleAnswer as unknown as Element,
    ])

    // When a previously anchored element detaches (e.g. remounted), unique scoped data-source resolves cleanly.
    const detached = makeBlock({
      source: '["t1",0]:0:0',
      top: 0,
      connected: false,
    })
    const anchor: ReadingAnchor = {
      id: 'm1',
      offset: 10,
      bottomOffset: 300,
      block: {
        element: new WeakRef(detached as unknown as Element),
        source: '["t1",0]:0:0',
        index: 99,
        fromEnd: 0,
        offset: 20,
      },
    }
    expect(readingAnchorTarget(row, anchor, false)).toBe(300)

    // If the previously anchored element moves into a clipped live window, do NOT anchor to its negative virtual top.
    const movedIntoClipped = makeBlock({
      source: '["t1",0]:0:0',
      top: -12_000,
      liveWindowFull: 'false',
    })
    const clippedRow = {
      querySelectorAll: () => [movedIntoClipped],
      querySelector: () => null,
      contains: (el: unknown) => el === movedIntoClipped,
      getBoundingClientRect: () => ({ top: 200, bottom: 500 }),
    } as unknown as HTMLElement
    const clippedAnchor: ReadingAnchor = {
      id: 'm1',
      offset: 10,
      bottomOffset: 300,
      block: {
        element: new WeakRef(movedIntoClipped as unknown as Element),
        source: '["t1",0]:0:0',
        index: 0,
        fromEnd: 0,
        offset: 20,
      },
    }
    expect(readingAnchorTarget(clippedRow, clippedAnchor, false)).toBe(190)
  })
})
