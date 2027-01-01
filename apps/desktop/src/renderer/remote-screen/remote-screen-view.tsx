/**
 * Vela Desktop Remote Screen Control workspace view:
 * - Embedded single-line Mono toolbar + `#000` interactive media stage
 * - Borderless `#000` fullscreen (`Ctrl+Cmd+F`) with zero permanent chrome and
 *   a top-edge (`<= 6px`) hover-reveal Mono control bar; all keys including
 *   `Esc` route to the remote Mac while `Ctrl+Cmd+F` exits fullscreen
 * - Dual-track `<video>` + JPEG `<canvas>` rendering governed by
 *   `showsLiveVideo` so lock-screen & display switches are never occluded
 * - Full pointer/drag/dblclick/right-click/wheel/keyboard/clipboard routing
 *   with automatic modifier & button release on blur/disconnect
 */

import { Lock, Monitor, RefreshCw, ShieldOff } from 'lucide-react'
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type MouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { RemoteHostId } from '../../shared/remote-hosts.ts'
import type { RemoteScreenErrorCode } from '../../shared/remote-screen-bridge.ts'
import { useI18n } from '../i18n.tsx'
import { useRemoteHostsSelector } from '../projects/remote-hosts-store.ts'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import { vela } from '../vela.ts'
import {
  computeNormalizedPoint,
  forwardKeyAfterClipboardSync,
  isFullscreenToggleShortcut,
  mapKeyboardEventToScreenMessage,
  modifierForCode,
  normalizeWheelDelta,
  PointerMotionCoalescer,
  RemoteInputStateTracker,
} from './input-mapper.ts'
import { RemoteScreenToolbar } from './remote-screen-toolbar.tsx'
import { RemoteScreenUnlockDialog } from './remote-screen-unlock-dialog.tsx'
import { useRemoteScreenSession } from './use-remote-screen-session.ts'
import { resolveStageMediaDimensions } from './video-visibility.ts'

const FULLSCREEN_TOP_TRIGGER_PX = 6
const FULLSCREEN_HIDE_DELAY_MS = 260

export function RemoteScreenView({
  hostId,
  sidebarCollapsed,
  isMac,
  onBack,
  onToggleSidebar,
  onOpenRemoteHostsSettings,
}: {
  hostId: RemoteHostId
  sidebarCollapsed: boolean
  isMac: boolean
  onBack: () => void
  onToggleSidebar: () => void
  onOpenRemoteHostsSettings?: () => void
}) {
  const { t } = useI18n()
  const hostSummary = useRemoteHostsSelector((snap) =>
    snap.hosts.find((item) => item.id === hostId),
  )

  const stageRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const audioRef = useRef<HTMLAudioElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)

  const [isFullscreen, setIsFullscreen] = useState(false)
  const [hoverBarOpen, setHoverBarOpen] = useState(false)
  const [toolbarPopoverOpen, setToolbarPopoverOpen] = useState(false)
  const toolbarPopoverOpenRef = useRef(false)
  toolbarPopoverOpenRef.current = toolbarPopoverOpen
  const [statsOpen, setStatsOpen] = useState(false)
  const [unlockOpen, setUnlockOpen] = useState(false)

  const hoverHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const enteredWindowFullscreenRef = useRef(false)
  const fullscreenEnteredAtRef = useRef(0)
  const inputTrackerRef = useRef<RemoteInputStateTracker | null>(null)
  if (!inputTrackerRef.current) {
    inputTrackerRef.current = new RemoteInputStateTracker()
  }

  const focusStage = useCallback(() => {
    stageRef.current?.focus({ preventScroll: true })
  }, [])

  const handleFullscreenEvent = useCallback((fullscreen: boolean) => {
    setIsFullscreen(fullscreen)
    setHoverBarOpen(false)
    setToolbarPopoverOpen(false)
    if (fullscreen) {
      fullscreenEnteredAtRef.current = Date.now()
    } else {
      enteredWindowFullscreenRef.current = false
    }
  }, [])

  const session = useRemoteScreenSession({
    hostId,
    videoRef,
    audioRef,
    canvasRef,
    onFullscreenEvent: handleFullscreenEvent,
  })

  const displayHostName = session.hostName || hostSummary?.name || hostId

  const motionCoalescer = useMemo(
    () =>
      new PointerMotionCoalescer({
        minIntervalMs: () => session.currentMotionIntervalMs(),
        onEmit: (msg) => session.sendMotion(msg),
      }),
    [session.currentMotionIntervalMs, session.sendMotion],
  )

  useEffect(() => {
    return () => {
      motionCoalescer.dispose()
      inputTrackerRef.current?.releaseAll((msg) => session.sendInput(msg))
    }
  }, [motionCoalescer, session.sendInput])

  // Exit native window fullscreen if this view triggered it and unmounts.
  useEffect(() => {
    return () => {
      if (hoverHideTimerRef.current) clearTimeout(hoverHideTimerRef.current)
      if (enteredWindowFullscreenRef.current) {
        enteredWindowFullscreenRef.current = false
        void vela?.remoteScreen?.setWindowFullscreen?.(false).catch(() => {})
      }
    }
  }, [])

  // Release stuck modifiers/buttons on disconnect or window blur.
  useEffect(() => {
    if (session.connectionState !== 'connected') {
      motionCoalescer.cancelPending()
      inputTrackerRef.current?.releaseAll((msg) => session.sendInput(msg))
    }
  }, [motionCoalescer, session.connectionState, session.sendInput])

  useEffect(() => {
    const releaseAll = () => {
      motionCoalescer.cancelPending()
      inputTrackerRef.current?.releaseAll((msg) => session.sendInput(msg))
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') releaseAll()
    }
    window.addEventListener('blur', releaseAll)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('blur', releaseAll)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [motionCoalescer, session.sendInput])

  const toggleFullscreen = useCallback(() => {
    setIsFullscreen((prev) => {
      const next = !prev
      enteredWindowFullscreenRef.current = next
      setHoverBarOpen(false)
      setToolbarPopoverOpen(false)
      if (next) fullscreenEnteredAtRef.current = Date.now()
      void vela?.remoteScreen?.setWindowFullscreen?.(next).catch(() => {})
      return next
    })
  }, [])

  // Keep keyboard focus anchored on the stage after connect, fullscreen
  // transitions, hover-bar auto-hide, or closing the unlock dialog so Esc and
  // Cmd shortcuts route to the remote Mac rather than dropping to document.body.
  useEffect(() => {
    if (session.connectionState !== 'connected' || unlockOpen) return
    if (isFullscreen && (hoverBarOpen || toolbarPopoverOpen)) return
    const raf = window.requestAnimationFrame(() => focusStage())
    return () => window.cancelAnimationFrame(raf)
  }, [
    focusStage,
    hoverBarOpen,
    isFullscreen,
    session.connectionState,
    toolbarPopoverOpen,
    unlockOpen,
  ])

  // Global Ctrl+Cmd+F fallback when native menu does not intercept.
  useEffect(() => {
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!isFullscreenToggleShortcut(event)) return
      event.preventDefault()
      event.stopPropagation()
      toggleFullscreen()
    }
    window.addEventListener('keydown', onWindowKeyDown, true)
    return () => window.removeEventListener('keydown', onWindowKeyDown, true)
  }, [toggleFullscreen])

  const resolveMediaDimensions = useCallback(
    () =>
      resolveStageMediaDimensions({
        showsLiveVideo: session.showsLiveVideo,
        video: videoRef.current,
        hasJpegFrame: session.hasJpegFrame,
        canvas: canvasRef.current,
        status: session.status,
      }),
    [session.hasJpegFrame, session.showsLiveVideo, session.status],
  )

  const pointFromClientCoords = useCallback(
    (clientX: number, clientY: number) => {
      const stage = stageRef.current
      if (!stage) return null
      const rect = stage.getBoundingClientRect()
      const dims = resolveMediaDimensions()
      return computeNormalizedPoint(
        clientX,
        clientY,
        {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
        },
        dims.w,
        dims.h,
      )
    },
    [resolveMediaDimensions],
  )

  const pointFromMouse = useCallback(
    (event: MouseEvent<HTMLDivElement>) =>
      pointFromClientCoords(event.clientX, event.clientY),
    [pointFromClientCoords],
  )

  // Capture left-button release at window scope so dragging onto the toolbar or
  // sidebar never leaves the remote Mac stuck in a held-button drag state.
  useEffect(() => {
    const onWindowMouseUp = (event: globalThis.MouseEvent) => {
      if (event.button !== 0) return
      const tracker = inputTrackerRef.current
      if (!tracker?.isPointerButtonDown()) return
      const pt = pointFromClientCoords(event.clientX, event.clientY)
      if (!pt) {
        tracker.releaseAll((msg) => session.sendInput(msg))
        return
      }
      motionCoalescer.cancelPending()
      tracker.notePointerUp(pt)
      session.sendInput({ type: 'pointer', action: 'up', x: pt.x, y: pt.y })
    }
    window.addEventListener('mouseup', onWindowMouseUp)
    return () => window.removeEventListener('mouseup', onWindowMouseUp)
  }, [motionCoalescer, pointFromClientCoords, session.sendInput])

  const interactive = session.connectionState === 'connected' && !unlockOpen
  const interactiveRef = useRef(interactive)
  interactiveRef.current = interactive

  const scheduleHideHoverBar = useCallback(() => {
    if (hoverHideTimerRef.current) clearTimeout(hoverHideTimerRef.current)
    hoverHideTimerRef.current = setTimeout(() => {
      if (!toolbarPopoverOpenRef.current) setHoverBarOpen(false)
    }, FULLSCREEN_HIDE_DELAY_MS)
  }, [])

  const revealHoverBar = useCallback(() => {
    if (hoverHideTimerRef.current) {
      clearTimeout(hoverHideTimerRef.current)
      hoverHideTimerRef.current = null
    }
    setHoverBarOpen(true)
  }, [])

  const handleStageMouseMove = (event: MouseEvent<HTMLDivElement>) => {
    if (
      isFullscreen &&
      event.clientY <= FULLSCREEN_TOP_TRIGGER_PX &&
      Date.now() - fullscreenEnteredAtRef.current > 400
    ) {
      revealHoverBar()
    }
    if (!interactive) return
    const pt = pointFromMouse(event)
    if (!pt) return
    inputTrackerRef.current?.notePointerMove(pt)
    motionCoalescer.enqueue(pt)
  }

  const handleStageMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    stageRef.current?.focus({ preventScroll: true })
    if (!interactive) return
    event.preventDefault()
    const pt = pointFromMouse(event)
    if (!pt) return
    motionCoalescer.cancelPending()
    if (event.button === 2) {
      session.sendInput({ type: 'pointer', action: 'right', x: pt.x, y: pt.y })
      return
    }
    if (event.button === 1) {
      session.sendInput({ type: 'pointer', action: 'middle', x: pt.x, y: pt.y })
      return
    }
    if (event.button === 0) {
      inputTrackerRef.current?.notePointerDown(pt)
      session.sendInput({
        type: 'pointer',
        action: 'down',
        x: pt.x,
        y: pt.y,
        fresh: event.detail <= 1,
      })
    }
  }

  const handleStageMouseUp = (event: MouseEvent<HTMLDivElement>) => {
    if (!interactive || event.button !== 0) return
    event.preventDefault()
    if (!inputTrackerRef.current?.isPointerButtonDown()) return
    const pt = pointFromMouse(event)
    if (!pt) return
    motionCoalescer.cancelPending()
    inputTrackerRef.current?.notePointerUp(pt)
    session.sendInput({ type: 'pointer', action: 'up', x: pt.x, y: pt.y })
  }

  // Attach a non-passive native wheel listener so Chromium never logs passive
  // preventDefault warnings and trackpad pinch/overscroll stays suppressed.
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const onWheel = (event: globalThis.WheelEvent) => {
      if (!interactiveRef.current) return
      event.preventDefault()
      const pt = pointFromClientCoords(event.clientX, event.clientY)
      const { dx, dy } = normalizeWheelDelta(event)
      if (dx === 0 && dy === 0) return
      session.sendInput({
        type: 'scroll',
        dx,
        dy,
        ...(pt ? { x: pt.x, y: pt.y } : {}),
      })
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [pointFromClientCoords, session.sendInput])

  const handleStageKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isFullscreenToggleShortcut(event)) {
      event.preventDefault()
      event.stopPropagation()
      toggleFullscreen()
      return
    }
    if (!interactive) return
    if (event.nativeEvent.isComposing || event.key === 'Process') return

    event.preventDefault()
    event.stopPropagation()

    const pureMod = modifierForCode(event.code)
    if (pureMod) {
      inputTrackerRef.current?.noteModifierDown(pureMod)
      return
    }

    const mapped = mapKeyboardEventToScreenMessage(event, 'press')
    if (mapped) {
      inputTrackerRef.current?.noteKeyDown(mapped.key, mapped.modifiers ?? [])
      // Sequence local clipboard sync strictly before forwarding Cmd+V / Ctrl+V
      // so the remote Mac always pastes the newly synced clipboard text.
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        event.code === 'KeyV'
      ) {
        void forwardKeyAfterClipboardSync(
          session.syncLocalClipboardToRemote,
          () => {
            if (interactiveRef.current) session.sendInput(mapped)
          },
        )
        return
      }
      session.sendInput(mapped)
      return
    }

    if (
      event.key.length === 1 &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      session.sendInput({ type: 'text', text: event.key })
    }
  }

  const handleStageKeyUp = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!interactive) return
    const pureMod = modifierForCode(event.code)
    if (pureMod) {
      inputTrackerRef.current?.noteModifierUp(pureMod)
      return
    }
    const mapped = mapKeyboardEventToScreenMessage(event, 'up')
    if (mapped) {
      inputTrackerRef.current?.noteKeyUp(mapped.key)
    }
  }

  const handleStagePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (!interactive) return
    event.preventDefault()
    const text = event.clipboardData?.getData('text/plain')
    if (text) {
      session.pushClipboardText(text)
    }
    session.sendInput({
      type: 'key',
      action: 'press',
      key: 'v',
      modifiers: ['cmd'],
    })
  }

  const friendlyError = useMemo(() => {
    const code: RemoteScreenErrorCode | null = session.errorCode
    if (!vela?.remoteScreen) return t('projects.remoteScreen.unavailable')
    if (code === 'self_mirror') {
      return t('projects.remoteScreen.errorSelfMirror')
    }
    if (code === 'auth_required') {
      return t('projects.remoteScreen.errorAuthRequired', {
        host: displayHostName,
      })
    }
    if (code === 'forbidden') {
      return t('projects.remoteScreen.errorForbidden', {
        host: displayHostName,
      })
    }
    if (code === 'not_found') {
      return t('projects.remoteScreen.errorNotFound', { host: displayHostName })
    }
    if (code === 'host_unknown') {
      return t('projects.remoteScreen.errorHostUnknown')
    }
    return session.errorMessageText
  }, [displayHostName, session.errorCode, session.errorMessageText, t])

  const handlePopoverOpenChange = useCallback(
    (open: boolean) => {
      toolbarPopoverOpenRef.current = open
      setToolbarPopoverOpen(open)
      if (open) {
        revealHoverBar()
      } else if (isFullscreen) {
        scheduleHideHoverBar()
      }
    },
    [isFullscreen, revealHoverBar, scheduleHideHoverBar],
  )

  const hasVisualFrame = session.showsLiveVideo || session.hasJpegFrame
  const privacyState = session.status?.privacyScreen.state ?? 'off'

  const toolbarElement = (
    <RemoteScreenToolbar
      hostName={displayHostName}
      connectionState={session.connectionState}
      status={session.status}
      windows={session.windows}
      qualityPreset={session.qualityPreset}
      audioMuted={session.audioMuted}
      statsOpen={statsOpen}
      isFullscreen={isFullscreen}
      sidebarCollapsed={sidebarCollapsed}
      isMac={isMac}
      onBack={onBack}
      onToggleSidebar={onToggleSidebar}
      onSelectDisplay={(displayId) =>
        session.sendOverWs({ type: 'select_display', displayId })
      }
      onSelectWindow={(windowId) =>
        session.sendOverWs({ type: 'select_window', windowId })
      }
      onFocusWindow={(windowId) =>
        session.sendOverWs({ type: 'focus_window', windowId })
      }
      onCloseWindow={(windowId) =>
        session.sendOverWs({ type: 'close_window', windowId })
      }
      onFocusPrevious={() => session.sendOverWs({ type: 'focus_previous' })}
      onTogglePrivacy={() =>
        session.sendOverWs({
          type: 'privacy_screen',
          on: privacyState !== 'on' && privacyState !== 'proving',
        })
      }
      onLock={() => session.sendOverWs({ type: 'lock' })}
      onOpenUnlock={() => setUnlockOpen(true)}
      onQualityChange={session.setQualityPreset}
      onToggleAudioMuted={() => session.setAudioMuted((m) => !m)}
      onToggleStats={() => setStatsOpen((open) => !open)}
      onReconnect={session.reconnect}
      onToggleFullscreen={toggleFullscreen}
      onPopoverOpenChange={handlePopoverOpenChange}
    />
  )

  return (
    <div
      data-remote-screen-view={hostId}
      data-remote-screen-fullscreen={isFullscreen ? 'true' : 'false'}
      className={cn(
        'flex flex-col min-w-0 min-h-0 select-none',
        isFullscreen
          ? 'fixed inset-0 z-50 bg-[#000000]'
          : 'flex-1 h-full bg-canvas',
      )}
    >
      {!isFullscreen ? toolbarElement : null}

      {isFullscreen ? (
        <div
          role="toolbar"
          aria-label={t('projects.remoteScreen.stageAria', {
            host: displayHostName,
          })}
          className={cn(
            'fixed inset-x-0 top-2 z-52 flex justify-center px-3 pointer-events-none [transition:opacity_160ms_var(--vela-ease-standard),transform_160ms_var(--vela-ease-standard)]',
            hoverBarOpen || toolbarPopoverOpen
              ? 'opacity-100 translate-y-0'
              : 'opacity-0 -translate-y-2',
          )}
          onMouseEnter={revealHoverBar}
          onMouseLeave={scheduleHideHoverBar}
        >
          <div
            className={cn(
              hoverBarOpen || toolbarPopoverOpen
                ? 'pointer-events-auto'
                : 'pointer-events-none',
            )}
          >
            {toolbarElement}
          </div>
        </div>
      ) : null}

      <div
        ref={stageRef}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: interactive remote desktop stage must receive keyboard focus to forward keystrokes
        tabIndex={0}
        role="application"
        aria-label={t('projects.remoteScreen.stageAria', {
          host: displayHostName,
        })}
        data-remote-screen-stage="true"
        data-shows-live-video={session.showsLiveVideo ? 'true' : 'false'}
        className="relative flex-1 min-h-0 w-full overflow-hidden bg-[#000000] outline-none cursor-default"
        onMouseMove={handleStageMouseMove}
        onMouseDown={handleStageMouseDown}
        onMouseUp={handleStageMouseUp}
        onContextMenu={(event) => event.preventDefault()}
        onKeyDown={handleStageKeyDown}
        onKeyUp={handleStageKeyUp}
        onPaste={handleStagePaste}
      >
        {/* JPEG fallback & lock-screen canvas (always underneath live video; zero blob: img-src) */}
        <canvas
          ref={canvasRef}
          data-remote-screen-canvas="true"
          className="absolute inset-0 size-full object-contain pointer-events-none"
        />

        {/* WebRTC live video layer: hidden whenever locked or before first live video frame */}
        <video
          ref={videoRef}
          muted
          playsInline
          autoPlay
          data-remote-screen-video="true"
          className={cn(
            'absolute inset-0 size-full object-contain pointer-events-none',
            session.showsLiveVideo ? 'opacity-100' : 'opacity-0',
          )}
        />

        {/* Dedicated Opus audio element (separate MediaStream from video) */}
        <audio ref={audioRef} autoPlay muted={session.audioMuted} />

        {/* Quiet locked-state bar (never blocks viewing the lock-screen JPEG frame) */}
        {session.connectionState === 'connected' && session.status?.locked ? (
          <div
            data-remote-screen-locked-pill="true"
            className="absolute top-3 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2 rounded-full border-[0.5px] border-white/15 bg-black/75 px-3 py-1.5 text-[12px] text-white backdrop-blur-md"
          >
            <Lock size={12} className="text-white/75" aria-hidden="true" />
            <span>{t('projects.remoteScreen.lockedBanner')}</span>
            <button
              type="button"
              className="rounded-full border-0 bg-white px-2.5 py-0.5 text-[11.5px] font-medium text-black hover:bg-white/90 cursor-default"
              onClick={() => setUnlockOpen(true)}
            >
              {t('projects.remoteScreen.unlockButton')}
            </button>
          </div>
        ) : null}

        {/* Subtle privacy-curtain escape hint pill when active */}
        {session.connectionState === 'connected' &&
        privacyState === 'on' &&
        !session.status?.locked ? (
          <div
            data-remote-screen-privacy-pill="true"
            className="pointer-events-none absolute top-3 right-3 z-20 flex items-center gap-1.5 rounded-full border-[0.5px] border-white/15 bg-black/70 px-2.5 py-1 text-[11px] text-white/85 backdrop-blur-md"
          >
            <ShieldOff size={11} aria-hidden="true" />
            <span>{t('projects.remoteScreen.privacyEscapeHint')}</span>
          </div>
        ) : null}

        {/* Quiet Mono performance HUD overlay */}
        {statsOpen && session.liveStats ? (
          <div
            data-remote-screen-stats-hud="true"
            className="pointer-events-none absolute bottom-3 left-3 z-20 flex items-center gap-2 rounded-[8px] border-[0.5px] border-white/15 bg-black/75 px-2.5 py-1.5 font-mono text-[11px] text-white/90 tabular-nums backdrop-blur-md"
          >
            <span>{session.liveStats.codec ?? '—'}</span>
            <span className="opacity-40">·</span>
            <span>{`${session.liveStats.width}×${session.liveStats.height}`}</span>
            <span className="opacity-40">·</span>
            <span>
              {t('projects.remoteScreen.statsFps', {
                fps: Math.round(session.liveStats.fps),
              })}
            </span>
            <span className="opacity-40">·</span>
            <span>
              {t('projects.remoteScreen.statsKbps', {
                kbps: Math.round(session.liveStats.kbps),
              })}
            </span>
            {session.liveStats.rttMs !== null ? (
              <>
                <span className="opacity-40">·</span>
                <span>
                  {t('projects.remoteScreen.statsRtt', {
                    rtt: Math.round(session.liveStats.rttMs),
                  })}
                </span>
              </>
            ) : null}
          </div>
        ) : null}

        {/* Connecting / Error empty state */}
        {!hasVisualFrame && session.connectionState !== 'error' ? (
          <div
            data-remote-screen-loading="true"
            className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-[#000000] px-6 text-center text-white/80"
          >
            <StatusMark state="loading" size={18} tone="subtle" />
            <p className="m-0 text-[13px] font-medium">
              {t('projects.remoteScreen.waitingForFrame', {
                host: displayHostName,
              })}
            </p>
          </div>
        ) : null}

        {session.connectionState === 'error' ? (
          <div
            data-remote-screen-error="true"
            data-remote-screen-error-code={session.errorCode ?? 'unknown'}
            className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-[#000000]/92 px-6 text-center"
          >
            <div className="flex max-w-[420px] flex-col items-center gap-3 rounded-[14px] border-[0.5px] border-hairline bg-paper p-5 text-ink shadow-dialog">
              <span className="grid size-9 place-items-center rounded-[10px] bg-fill-quiet text-muted">
                <Monitor size={18} aria-hidden="true" />
              </span>
              <p className="m-0 text-[13px] leading-[1.5] text-ink">
                {friendlyError || t('projects.remoteScreen.statusError')}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {session.errorCode === 'auth_required' &&
                onOpenRemoteHostsSettings ? (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    onClick={onOpenRemoteHostsSettings}
                  >
                    {t('projects.remoteScreen.openSettingsButton')}
                  </Button>
                ) : null}
                {session.errorCode !== 'self_mirror' &&
                session.errorCode !== 'host_unknown' ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={session.reconnect}
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    <span>{t('projects.remoteScreen.reconnectButton')}</span>
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={onBack}
                >
                  {t('projects.remoteScreen.backAria')}
                </Button>
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <RemoteScreenUnlockDialog
        open={unlockOpen}
        hostName={displayHostName}
        feedback={session.unlockFeedback}
        onOpenChange={setUnlockOpen}
        onSubmitPassword={session.sendUnlock}
      />
    </div>
  )
}
