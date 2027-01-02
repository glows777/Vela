import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { buildAppPaletteItems } from '../../src/renderer/frame/app-palette.ts'
import { filterPaletteItems } from '../../src/renderer/frame/command-palette-model.ts'
import {
  applyLocalePreference,
  I18nProvider,
} from '../../src/renderer/i18n.tsx'
import {
  applyRemoteHostsEvent,
  resetRemoteHostsStoreForTest,
} from '../../src/renderer/projects/remote-hosts-store.ts'
import { SidebarProjects } from '../../src/renderer/projects/sidebar-projects.tsx'
import {
  detectDesktopScreenCodecs,
  type MediaCapabilitiesLike,
} from '../../src/renderer/remote-screen/codec-capabilities.ts'
import {
  computeNormalizedPoint,
  forwardKeyAfterClipboardSync,
  isFullscreenToggleShortcut,
  mapKeyboardEventToScreenMessage,
  normalizeWheelDelta,
  PointerMotionCoalescer,
  RemoteInputStateTracker,
} from '../../src/renderer/remote-screen/input-mapper.ts'
import { RemoteScreenToolbar } from '../../src/renderer/remote-screen/remote-screen-toolbar.tsx'
import { RemoteScreenWindowList } from '../../src/renderer/remote-screen/remote-screen-window-list.tsx'
import {
  createGenerationJpegDecoder,
  createInitialVideoLayerState,
  type DecodedBitmapLike,
  isPulseStalled,
  reduceVideoLayerOnRenegotiate,
  reduceVideoLayerOnRtcState,
  reduceVideoLayerOnStatus,
  reduceVideoLayerOnVideoFrame,
  resolveStageMediaDimensions,
  shouldArmVideoFrameNotification,
  shouldShowLiveVideo,
} from '../../src/renderer/remote-screen/video-visibility.ts'
import { toSafeWindowIconDataUrl } from '../../src/renderer/remote-screen/window-icon.ts'
import { RemoteHostRow } from '../../src/renderer/settings/remote-hosts-rows.tsx'
import { filterSettingsSearchEntries } from '../../src/renderer/settings/settings-search.ts'
import { createTranslator } from '../../src/shared/i18n/index.ts'
import type { RemoteHostSummary } from '../../src/shared/remote-hosts.ts'
import type { ScreenViewerMessage } from '../../src/shared/screen-protocol.ts'

afterEach(() => {
  applyLocalePreference('en', 'en', false)
  resetRemoteHostsStoreForTest()
})

function makeHost(
  id: string,
  name: string,
  state: RemoteHostSummary['status']['state'],
): RemoteHostSummary {
  return {
    id,
    name,
    baseUrl: `https://${id}.tailnet.ts.net:8443`,
    serverId: `srv-${id}`,
    source: 'hc_import',
    addedAt: 1,
    updatedAt: 1,
    hasToken: true,
    tokenStorage: 'safeStorage',
    status: {
      state,
      latencyMs: state === 'connected' ? 18 : null,
      bridgeVersion: '0.18.0',
    },
  }
}

describe('Remote Screen codec capability probe', () => {
  test('enables hevc444 only when hvc1.4.10.L120.90 is supported AND powerEfficient', async () => {
    const hwMc: MediaCapabilitiesLike = {
      async decodingInfo(cfg) {
        const ct = cfg.video?.contentType ?? ''
        if (ct.includes('hvc1.4.10.L120.90')) {
          return { supported: true, powerEfficient: true }
        }
        return { supported: true, powerEfficient: true }
      },
    }
    const hw = await detectDesktopScreenCodecs(hwMc)
    expect(hw.hevc444).toBe(true)
    expect(hw.codecs[0]).toBe('h265_444')
    expect(hw.codecs).toContain('h265')
    expect(hw.codecs.indexOf('h264_high')).toBeLessThan(
      hw.codecs.indexOf('h264_conhigh'),
    )
    expect(hw.codecs.at(-1)).toBe('jpeg')

    // Software-only HEVC 4:4:4 (powerEfficient: false) must NOT advertise hevc444.
    const swMc: MediaCapabilitiesLike = {
      async decodingInfo(cfg) {
        const ct = cfg.video?.contentType ?? ''
        if (ct.includes('hvc1.4.10.L120.90')) {
          return { supported: true, powerEfficient: false }
        }
        return { supported: true, powerEfficient: true }
      },
    }
    const sw = await detectDesktopScreenCodecs(swMc)
    expect(sw.hevc444).toBe(false)
    expect(sw.codecs).not.toContain('h265_444')
    expect(sw.codecs[0]).toBe('h265')

    // Missing mediaCapabilities falls back gracefully to H.264 High + JPEG.
    const none = await detectDesktopScreenCodecs(null)
    expect(none.hevc444).toBe(false)
    expect(none.codecs).toEqual([
      'h264_high',
      'h264_conhigh',
      'h264_main',
      'h264_baseline',
      'jpeg',
    ])
  })
})

describe('showsLiveVideo lock-screen occlusion guard & 6s pulse stall detection', () => {
  test('never lets frozen <video> occlude lock-screen JPEG or display/window switch frames', () => {
    let state = createInitialVideoLayerState()
    expect(shouldShowLiveVideo(state)).toBe(false)

    // Connected without first rendered video frame -> keep JPEG canvas visible.
    state = reduceVideoLayerOnRtcState(state, true)
    expect(shouldShowLiveVideo(state)).toBe(false)

    // First video frame decoded while unlocked -> show live video.
    state = reduceVideoLayerOnStatus(state, { locked: false, displayId: 1 })
    state = reduceVideoLayerOnVideoFrame(state)
    expect(shouldShowLiveVideo(state)).toBe(true)

    // Remote Mac locks -> IMMEDIATELY hide video so lock-screen JPEG frame is visible.
    state = reduceVideoLayerOnStatus(state, { locked: true, displayId: 1 })
    expect(shouldShowLiveVideo(state)).toBe(false)
    // Late video frame callback while locked must NOT re-show video.
    state = reduceVideoLayerOnVideoFrame(state)
    expect(shouldShowLiveVideo(state)).toBe(false)

    // Unlock + fresh video frame restores live video.
    state = reduceVideoLayerOnStatus(state, { locked: false, displayId: 1 })
    expect(shouldShowLiveVideo(state)).toBe(false)
    state = reduceVideoLayerOnVideoFrame(state)
    expect(shouldShowLiveVideo(state)).toBe(true)

    // Switching display immediately clears hasRenderedVideoFrame until new frame arrives.
    state = reduceVideoLayerOnStatus(state, { locked: false, displayId: 2 })
    expect(shouldShowLiveVideo(state)).toBe(false)
    state = reduceVideoLayerOnVideoFrame(state)
    expect(shouldShowLiveVideo(state)).toBe(true)

    // Renegotiating or host stalled/reconnecting clears video visibility and
    // immediately re-arms frame notification so recovery never stays black.
    state = reduceVideoLayerOnRenegotiate(state)
    expect(shouldShowLiveVideo(state)).toBe(false)
    expect(shouldArmVideoFrameNotification(state)).toBe(true)
    state = reduceVideoLayerOnVideoFrame(state)
    expect(shouldShowLiveVideo(state)).toBe(true)
    expect(shouldArmVideoFrameNotification(state)).toBe(false)
  })

  test('createGenerationJpegDecoder drops stale in-flight frames after reconnect while still closing bitmaps', async () => {
    let drawnCount = 0
    const ackedSeqs: number[] = []
    let closedBitmaps = 0
    let resolveFirst: ((bm: DecodedBitmapLike | null) => void) | null = null
    const canvas = {
      width: 300,
      height: 150,
      getContext: () => ({
        drawImage: () => {
          drawnCount += 1
        },
      }),
    }

    const decoder = createGenerationJpegDecoder({
      getCanvas: () => canvas,
      onDrawn: () => {},
      onAck: (seq) => ackedSeqs.push(seq),
      decode: () =>
        new Promise((resolve) => {
          if (!resolveFirst) {
            resolveFirst = resolve
          } else {
            resolve({ close: () => (closedBitmaps += 1) })
          }
        }),
    })

    const gen1 = decoder.bumpGeneration()
    const staleDecode = decoder.enqueue(gen1, {
      seq: 11,
      width: 1280,
      height: 720,
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    })
    // Reconnect bumps generation before gen1 bitmap finishes decoding.
    const gen2 = decoder.bumpGeneration()
    resolveFirst?.({ close: () => (closedBitmaps += 1) })
    await staleDecode

    expect(drawnCount).toBe(0)
    expect(ackedSeqs).toEqual([])
    expect(closedBitmaps).toBe(1)

    // Current-generation frame draws, closes bitmap, and acks seq.
    await decoder.enqueue(gen2, {
      seq: 1,
      width: 1920,
      height: 1080,
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    })
    expect(drawnCount).toBe(1)
    expect(canvas.width).toBe(1920)
    expect(ackedSeqs).toEqual([1])
    expect(closedBitmaps).toBe(2)
  })

  test('resolveStageMediaDimensions ignores unrendered 300x150 default canvas', () => {
    expect(
      resolveStageMediaDimensions({
        showsLiveVideo: false,
        video: { videoWidth: 0, videoHeight: 0 },
        hasJpegFrame: false,
        canvas: { width: 300, height: 150 },
        status: { width: 2560, height: 1600 },
      }),
    ).toEqual({ w: 2560, h: 1600 })

    expect(
      resolveStageMediaDimensions({
        showsLiveVideo: false,
        video: { videoWidth: 0, videoHeight: 0 },
        hasJpegFrame: true,
        canvas: { width: 1280, height: 800 },
        status: { width: 2560, height: 1600 },
      }),
    ).toEqual({ w: 1280, h: 800 })

    expect(
      resolveStageMediaDimensions({
        showsLiveVideo: true,
        video: { videoWidth: 1920, videoHeight: 1200 },
        hasJpegFrame: true,
        canvas: { width: 1280, height: 800 },
        status: { width: 2560, height: 1600 },
      }),
    ).toEqual({ w: 1920, h: 1200 })
  })

  test('isPulseStalled triggers strictly after > 6000ms without pulse or frame', () => {
    expect(
      isPulseStalled({
        connected: true,
        lastActivityAtMs: 10_000,
        nowMs: 16_000,
      }),
    ).toBe(false)
    expect(
      isPulseStalled({
        connected: true,
        lastActivityAtMs: 10_000,
        nowMs: 16_001,
      }),
    ).toBe(true)
    expect(
      isPulseStalled({
        connected: false,
        lastActivityAtMs: 10_000,
        nowMs: 30_000,
      }),
    ).toBe(false)
  })
})

describe('Remote Screen input mapping, modifier release & motion coalescing', () => {
  test('computeNormalizedPoint maps letterboxed contain coordinates accurately', () => {
    // 16:9 media inside a 1000x1000 square container -> rendered 1000x562.5 centered vertically (top offset 218.75).
    const center = computeNormalizedPoint(
      500,
      500,
      { left: 0, top: 0, width: 1000, height: 1000 },
      1920,
      1080,
    )
    expect(center?.x).toBeCloseTo(0.5, 4)
    expect(center?.y).toBeCloseTo(0.5, 4)

    const topEdge = computeNormalizedPoint(
      0,
      218.75,
      { left: 0, top: 0, width: 1000, height: 1000 },
      1920,
      1080,
    )
    expect(topEdge?.x).toBeCloseTo(0, 4)
    expect(topEdge?.y).toBeCloseTo(0, 4)
  })

  test('maps keyboard chords, Ctrl+Cmd+F fullscreen shortcut, wheel deltas, and releases stuck state', () => {
    expect(
      isFullscreenToggleShortcut({
        code: 'KeyF',
        key: 'f',
        ctrlKey: true,
        metaKey: true,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe(true)

    expect(
      mapKeyboardEventToScreenMessage({
        code: 'KeyC',
        key: 'c',
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toEqual({
      type: 'key',
      key: 'c',
      action: 'press',
      modifiers: ['cmd'],
    })

    expect(
      mapKeyboardEventToScreenMessage({
        code: 'Escape',
        key: 'Escape',
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toEqual({
      type: 'key',
      key: 'escape',
      action: 'press',
    })

    expect(normalizeWheelDelta({ deltaX: 0, deltaY: 3, deltaMode: 1 })).toEqual(
      { dx: 0, dy: -84 },
    )

    const tracker = new RemoteInputStateTracker()
    tracker.noteModifierDown('cmd')
    tracker.noteKeyDown('a', ['cmd'])
    tracker.notePointerDown({ x: 0.4, y: 0.6 })
    expect(tracker.hasHeldState()).toBe(true)

    const released: ScreenViewerMessage[] = []
    tracker.releaseAll((msg) => released.push(msg))
    expect(tracker.hasHeldState()).toBe(false)
    expect(released).toEqual([
      { type: 'key', key: 'a', action: 'up' },
      { type: 'pointer', action: 'up', x: 0.4, y: 0.6 },
    ])
  })

  test('PointerMotionCoalescer emits monotonic seq and cancels queued move before click', () => {
    let nowMs = 1_000
    const emitted: ScreenViewerMessage[] = []
    const coalescer = new PointerMotionCoalescer({
      minIntervalMs: () => 20,
      now: () => nowMs,
      onEmit: (msg) => emitted.push(msg),
    })

    coalescer.enqueue({ x: 0.1, y: 0.1 })
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({
      type: 'pointer',
      action: 'move',
      seq: 1,
    })

    // Queued within throttle window, then cancelled before a discrete click.
    nowMs += 5
    coalescer.enqueue({ x: 0.2, y: 0.2 })
    coalescer.cancelPending()
    expect(emitted).toHaveLength(1)
    coalescer.dispose()
  })

  test('forwardKeyAfterClipboardSync completes clipboard sync before forwarding paste and tracks held drag state', async () => {
    const order: string[] = []
    await forwardKeyAfterClipboardSync(
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
        order.push('clipboard')
      },
      () => {
        order.push('paste_key')
      },
      200,
    )
    expect(order).toEqual(['clipboard', 'paste_key'])

    // Bounded timeout still forwards paste if clipboard read stalls.
    const timedOutOrder: string[] = []
    await forwardKeyAfterClipboardSync(
      () => new Promise<void>(() => {}),
      () => {
        timedOutOrder.push('paste_key')
      },
      15,
    )
    expect(timedOutOrder).toEqual(['paste_key'])

    const tracker = new RemoteInputStateTracker()
    expect(tracker.isPointerButtonDown()).toBe(false)
    tracker.notePointerDown({ x: 0.2, y: 0.3 })
    expect(tracker.isPointerButtonDown()).toBe(true)
    tracker.notePointerUp({ x: 0.8, y: 0.9 })
    expect(tracker.isPointerButtonDown()).toBe(false)
  })
})

describe('2A quiet entries & zero-noise when 0 remote hosts', () => {
  test('Command Palette emits 0 remote screen commands when 0 or disconnected hosts, and bilingual entry when connected', () => {
    const baseArgs = {
      sidebarCollapsed: false,
      mod: '⌘',
      shiftMod: '⇧⌘',
      newSession: () => {},
      openNewProject: () => {},
      goHome: () => {},
      goRoutines: () => {},
      goMemory: () => {},
      toggleSidebar: () => {},
      openGeneralSettings: () => {},
      openSettingsSection: () => {},
      setTheme: () => {},
      openRemoteScreen: () => {},
    }

    const emptyItems = buildAppPaletteItems({ ...baseArgs, remoteHosts: [] })
    expect(
      emptyItems.some((item) => item.id.startsWith('cmd:remote-screen:')),
    ).toBe(false)

    const disconnectedItems = buildAppPaletteItems({
      ...baseArgs,
      remoteHosts: [makeHost('mbp', 'MacBook Pro', 'disconnected')],
    })
    expect(
      disconnectedItems.some((item) =>
        item.id.startsWith('cmd:remote-screen:'),
      ),
    ).toBe(false)

    const connectedItems = buildAppPaletteItems({
      ...baseArgs,
      locale: 'zh-Hans',
      remoteHosts: [makeHost('mbp', 'MacBook Pro', 'connected')],
    })
    const screenItem = connectedItems.find(
      (item) => item.id === 'cmd:remote-screen:mbp',
    )
    expect(screenItem?.label).toBe('远程屏幕：MacBook Pro')
    expect(filterPaletteItems(connectedItems, 'remote screen')).toContainEqual(
      screenItem,
    )
    expect(filterPaletteItems(connectedItems, '控屏')).toContainEqual(
      screenItem,
    )
  })

  const renderSidebarProjects = () =>
    renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(SidebarProjects, {
          current: 'home',
          showJumpBadges: false,
          onSelectProject: () => {},
          onNewProject: () => {},
          onOpenRemoteScreen: () => {},
        }),
      ),
    )

  test('SidebarProjects renders 0 remote screen chrome when 0 remote hosts exist', () => {
    const html = renderSidebarProjects()
    expect(html).not.toContain('data-sidebar-remote-screen')
    expect(html).not.toContain('data-sidebar-remote-host')
  })

  test('SidebarProjects keeps connected remote host Screen entry quietly visible at rest (opacity-65)', () => {
    applyRemoteHostsEvent({
      type: 'hosts_updated',
      hosts: [
        makeHost('mbp', 'MacBook Pro', 'connected'),
        makeHost('mini', 'Mac mini', 'disconnected'),
      ],
    })
    const html = renderSidebarProjects()
    const btnMatch = html.match(
      /<button[^>]*data-sidebar-remote-screen="mbp"[^>]*>/,
    )
    expect(btnMatch).not.toBeNull()
    expect(btnMatch?.[0]).toContain('opacity-65')
    expect(btnMatch?.[0]).toContain('group-hover/host:opacity-100')
    expect(btnMatch?.[0]).not.toContain('opacity-0')
    expect(html).not.toContain('data-sidebar-remote-screen="mini"')
  })

  test('toSafeWindowIconDataUrl strictly validates PNG base64 and RemoteScreenToolbar renders safe icons only', () => {
    const validPng =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    expect(toSafeWindowIconDataUrl(validPng)).toBe(
      `data:image/png;base64,${validPng}`,
    )

    // Rejects SVG, data URI prefix, JS URL, JPEG, whitespace, invalid base64, and oversized PNG payloads.
    const svgBase64 = Buffer.from('<svg onload="alert(1)"></svg>').toString(
      'base64',
    )
    const jpegBase64 = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0xff, 0xd9,
    ]).toString('base64')
    const oversizedPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(16 * 1024 + 1),
    ]).toString('base64')

    const makePngHeader = (width: number, height: number, chunk = 'IHDR') => {
      const buf = Buffer.alloc(24)
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
      buf.writeUInt32BE(13, 8)
      buf.write(chunk, 12, 4, 'ascii')
      buf.writeUInt32BE(width, 16)
      buf.writeUInt32BE(height, 20)
      return buf.toString('base64')
    }
    const bombPng = makePngHeader(4096, 4096)
    const boundaryPng = makePngHeader(256, 256)
    const shortPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
    ]).toString('base64')

    expect(toSafeWindowIconDataUrl(undefined)).toBeNull()
    expect(toSafeWindowIconDataUrl('')).toBeNull()
    expect(toSafeWindowIconDataUrl(svgBase64)).toBeNull()
    expect(toSafeWindowIconDataUrl(jpegBase64)).toBeNull()
    expect(
      toSafeWindowIconDataUrl(`data:image/png;base64,${validPng}`),
    ).toBeNull()
    expect(toSafeWindowIconDataUrl('javascript:alert(1)')).toBeNull()
    expect(toSafeWindowIconDataUrl(`${validPng}\n`)).toBeNull()
    expect(toSafeWindowIconDataUrl(oversizedPng)).toBeNull()
    expect(toSafeWindowIconDataUrl(shortPng)).toBeNull()
    expect(toSafeWindowIconDataUrl(makePngHeader(48, 48, 'tEXt'))).toBeNull()
    expect(toSafeWindowIconDataUrl(makePngHeader(0, 48))).toBeNull()
    expect(toSafeWindowIconDataUrl(makePngHeader(257, 48))).toBeNull()
    expect(toSafeWindowIconDataUrl(makePngHeader(48, 257))).toBeNull()
    expect(toSafeWindowIconDataUrl(bombPng)).toBeNull()
    expect(toSafeWindowIconDataUrl(boundaryPng)).toBe(
      `data:image/png;base64,${boundaryPng}`,
    )

    const renderToolbarWithWindowIcon = (icon?: string) =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          null,
          createElement(RemoteScreenToolbar, {
            hostName: 'MBP',
            connectionState: 'connected',
            status: {
              displayId: 1,
              width: 1920,
              height: 1080,
              scale: 2,
              mode: 'window',
              locked: false,
              displays: [
                {
                  id: 1,
                  name: 'Built-in',
                  width: 1920,
                  height: 1080,
                  scale: 2,
                  primary: true,
                },
              ],
              windows: true,
              window: {
                id: 101,
                pid: 500,
                app: 'Safari',
                title: 'Docs',
                bounds: { x: 0, y: 0, width: 800, height: 600 },
                displayId: 1,
                focused: true,
                icon,
              },
              phoneDisplay: { active: false, supported: true },
              privacyScreen: { state: 'off', supported: true },
              audio: true,
              codecs: ['h264_high', 'jpeg'],
            },
            windows: [],
            qualityPreset: 'balanced',
            audioMuted: false,
            statsOpen: false,
            isFullscreen: false,
            sidebarCollapsed: false,
            isMac: true,
            onBack: () => {},
            onToggleSidebar: () => {},
            onSelectDisplay: () => {},
            onSelectWindow: () => {},
            onFocusWindow: () => {},
            onCloseWindow: () => {},
            onFocusPrevious: () => {},
            onTogglePrivacy: () => {},
            onLock: () => {},
            onOpenUnlock: () => {},
            onQualityChange: () => {},
            onToggleAudioMuted: () => {},
            onToggleStats: () => {},
            onReconnect: () => {},
            onToggleFullscreen: () => {},
          }),
        ),
      )

    const validHtml = renderToolbarWithWindowIcon(validPng)
    expect(validHtml).toContain('data-remote-screen-active-window-icon="true"')
    expect(validHtml).toContain(`src="data:image/png;base64,${validPng}"`)

    const invalidHtml = renderToolbarWithWindowIcon(svgBase64)
    expect(invalidHtml).not.toContain('data-remote-screen-active-window-icon')
    expect(invalidHtml).not.toContain('<img')

    // Window popover rows render real PNG icons and fall back cleanly for missing or unsafe icons.
    const listHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(RemoteScreenWindowList, {
          windows: [
            {
              id: 101,
              pid: 500,
              app: 'Safari',
              title: 'Docs',
              bounds: { x: 0, y: 0, width: 800, height: 600 },
              displayId: 1,
              focused: true,
              icon: validPng,
            },
            {
              id: 202,
              pid: 501,
              app: 'Terminal',
              title: 'zsh',
              bounds: { x: 0, y: 0, width: 800, height: 600 },
              displayId: 1,
              focused: false,
            },
            {
              id: 303,
              pid: 502,
              app: 'Malicious',
              title: 'SVG',
              bounds: { x: 0, y: 0, width: 800, height: 600 },
              displayId: 1,
              focused: false,
              icon: svgBase64,
            },
            {
              id: 404,
              pid: 503,
              app: 'Bomb',
              title: '4096x4096',
              bounds: { x: 0, y: 0, width: 800, height: 600 },
              displayId: 1,
              focused: false,
              icon: bombPng,
            },
          ],
          croppedWindowId: 101,
          onFocusWindow: () => {},
          onToggleCropWindow: () => {},
          onCloseWindow: () => {},
        }),
      ),
    )
    expect(listHtml).toContain('data-remote-screen-window-icon="101"')
    expect(listHtml).toContain(`src="data:image/png;base64,${validPng}"`)
    expect(listHtml).toContain('data-remote-screen-window-fallback="202"')
    expect(listHtml).toContain('data-remote-screen-window-fallback="303"')
    expect(listHtml).toContain('data-remote-screen-window-fallback="404"')
    expect(listHtml).not.toContain('data-remote-screen-window-icon="202"')
    expect(listHtml).not.toContain('data-remote-screen-window-icon="303"')
    expect(listHtml).not.toContain('data-remote-screen-window-icon="404"')
  })

  test('RemoteHostRow renders Screen button strictly when host is connected', () => {
    const renderRow = (state: RemoteHostSummary['status']['state']) =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          null,
          createElement(RemoteHostRow, {
            host: makeHost('mbp', 'MBP', state),
            hcConnected: false,
            busy: false,
            reconnecting: false,
            reimporting: false,
            reauthOpen: false,
            reauthInput: '',
            reauthSubmitting: false,
            reauthError: null,
            onReconnect: () => {},
            onOpenRemoteScreen: () => {},
            onReimportFromHc: () => {},
            onToggleReauth: () => {},
            onReauthInputChange: () => {},
            onSubmitReauth: () => {},
            onRequestRemove: () => {},
          }),
        ),
      )

    expect(renderRow('connected')).toContain('data-remote-host-screen="mbp"')
    expect(renderRow('disconnected')).not.toContain('data-remote-host-screen')
    expect(renderRow('auth_required')).not.toContain('data-remote-host-screen')
  })

  test('Settings search finds Remote Screen Host card in both EN and zh-Hans', () => {
    const tEn = createTranslator('en')
    const tZh = createTranslator('zh-Hans')
    expect(
      filterSettingsSearchEntries('auto relock', tEn).some(
        (h) => h.entry.rowId === 'row-remote-screen-host',
      ),
    ).toBe(true)
    expect(
      filterSettingsSearchEntries('屏幕录制', tZh).some(
        (h) => h.entry.rowId === 'row-remote-screen-host',
      ),
    ).toBe(true)
  })
})
