/**
 * Quiet Vela Mono control bar shared by the embedded `52px` Remote Screen
 * topbar and the borderless `#000` fullscreen top-edge hover bar.
 *
 * Follows `design/app.md` Mono discipline: hairline borders, monochrome icons,
 * strictly ONE semantic status dot, custom warm `<Select>` menus, and zero
 * colored badge clutter.
 */

import {
  Activity,
  AppWindow,
  ArrowLeft,
  CornerUpLeft,
  Crop,
  Lock,
  Maximize2,
  Minimize2,
  Monitor,
  PanelLeft,
  RefreshCw,
  Shield,
  ShieldOff,
  Unlock,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import { useEffect, useMemo } from 'react'
import type { RemoteScreenSessionState } from '../../shared/remote-screen-bridge.ts'
import type { ScreenWindowSummary } from '../../shared/screen-protocol.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { useAnchoredPopover } from '../ui/dialog.tsx'
import { Select, type SelectOption } from '../ui/select.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import {
  DESKTOP_QUALITY_PRESET_IDS,
  type DesktopQualityPresetId,
} from './codec-capabilities.ts'
import type { RemoteScreenStatusSnapshot } from './use-remote-screen-session.ts'
import { toSafeWindowIconDataUrl } from './window-icon.ts'

const ICON_BTN =
  'app-no-drag inline-flex items-center justify-center gap-1.5 h-[26px] px-2 rounded-[7px] border-0 bg-transparent text-[12px] font-medium text-muted cursor-default [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)] hover:bg-fill-quiet hover:text-ink disabled:opacity-40'

const ICON_BTN_ACTIVE =
  'bg-nav-selected text-on-nav-selected hover:bg-nav-selected hover:text-on-nav-selected'

function statusDotClass(
  connectionState: RemoteScreenSessionState,
  locked: boolean,
): string {
  if (connectionState === 'error') return 'bg-accent'
  if (connectionState === 'connected') {
    return locked ? 'bg-subtle' : 'bg-live-dot'
  }
  return 'bg-subtle'
}

export function RemoteScreenToolbar({
  hostName,
  connectionState,
  status,
  windows,
  qualityPreset,
  audioMuted,
  statsOpen,
  isFullscreen,
  sidebarCollapsed,
  isMac,
  onBack,
  onToggleSidebar,
  onSelectDisplay,
  onSelectWindow,
  onFocusWindow,
  onCloseWindow,
  onFocusPrevious,
  onTogglePrivacy,
  onLock,
  onOpenUnlock,
  onQualityChange,
  onToggleAudioMuted,
  onToggleStats,
  onReconnect,
  onToggleFullscreen,
  onPopoverOpenChange,
}: {
  hostName: string
  connectionState: RemoteScreenSessionState
  status: RemoteScreenStatusSnapshot | null
  windows: readonly ScreenWindowSummary[]
  qualityPreset: DesktopQualityPresetId
  audioMuted: boolean
  statsOpen: boolean
  isFullscreen: boolean
  sidebarCollapsed: boolean
  isMac: boolean
  onBack: () => void
  onToggleSidebar: () => void
  onSelectDisplay: (displayId: number) => void
  onSelectWindow: (windowId: number | null) => void
  onFocusWindow: (windowId: number) => void
  onCloseWindow: (windowId: number) => void
  onFocusPrevious: () => void
  onTogglePrivacy: () => void
  onLock: () => void
  onOpenUnlock: () => void
  onQualityChange: (preset: DesktopQualityPresetId) => void
  onToggleAudioMuted: () => void
  onToggleStats: () => void
  onReconnect: () => void
  onToggleFullscreen: () => void
  onPopoverOpenChange?: (open: boolean) => void
}) {
  const { t } = useI18n()
  const winPopover = useAnchoredPopover()
  const connected = connectionState === 'connected'
  const locked = status?.locked === true
  const privacy = status?.privacyScreen
  const privacyState = privacy?.state ?? 'off'
  const privacySupported = privacy?.supported !== false
  const privacyActive = privacyState === 'on' || privacyState === 'proving'

  const setWinPopoverOpen = (next: boolean) => {
    winPopover.setOpen(next)
  }

  // Always propagate popover open/close transitions (including outside-click
  // and Esc dismissals handled internally by useAnchoredPopover) so fullscreen
  // hover chrome never remains pinned open after dismissal.
  useEffect(() => {
    onPopoverOpenChange?.(winPopover.open)
  }, [winPopover.open, onPopoverOpenChange])

  const displayOptions = useMemo<SelectOption<string>[]>(() => {
    if (!status || status.displays.length === 0) return []
    return status.displays.map((d) => ({
      value: String(d.id),
      label: d.primary
        ? t('projects.remoteScreen.displayPrimary', { name: d.name })
        : d.name,
      detail: `${d.width}×${d.height}`,
      icon: <Monitor size={12} />,
    }))
  }, [status, t])

  const qualityOptions = useMemo<SelectOption<DesktopQualityPresetId>[]>(() => {
    const labelMap: Record<DesktopQualityPresetId, string> = {
      saver: t('projects.remoteScreen.qualitySaver'),
      balanced: t('projects.remoteScreen.qualityBalanced'),
      high: t('projects.remoteScreen.qualityHigh'),
      hold: t('projects.remoteScreen.qualityHold'),
    }
    return DESKTOP_QUALITY_PRESET_IDS.map((id) => ({
      value: id,
      label: labelMap[id],
    }))
  }, [t])

  const statusText = useMemo(() => {
    if (connectionState === 'connecting') {
      return t('projects.remoteScreen.statusConnecting')
    }
    if (connectionState === 'reconnecting') {
      return t('projects.remoteScreen.statusReconnecting')
    }
    if (connectionState === 'error') {
      return t('projects.remoteScreen.statusError')
    }
    if (connectionState === 'disconnected') {
      return t('projects.remoteScreen.statusDisconnected')
    }
    return locked
      ? t('projects.remoteScreen.statusLocked')
      : t('projects.remoteScreen.statusConnected')
  }, [connectionState, locked, t])

  const activeWindowIconUrl = useMemo(
    () => toSafeWindowIconDataUrl(status?.window?.icon),
    [status?.window?.icon],
  )

  const privacyTitle = !privacySupported
    ? t('projects.remoteScreen.privacyUnsupported')
    : privacyState === 'on'
      ? `${t('projects.remoteScreen.privacyOn')} · ${t('projects.remoteScreen.privacyEscapeHint')}`
      : privacyState === 'proving'
        ? t('projects.remoteScreen.privacyProving')
        : `${t('projects.remoteScreen.privacyButton')} · ${t('projects.remoteScreen.privacyEscapeHint')}`

  return (
    <header
      data-remote-screen-toolbar={isFullscreen ? 'fullscreen' : 'embedded'}
      className={cn(
        'flex items-center justify-between gap-2 min-w-0 select-none',
        isFullscreen
          ? 'h-[42px] px-3 rounded-[12px] border-[0.5px] border-hairline bg-popover/92 text-ink shadow-popover backdrop-blur-[22px] backdrop-saturate-[1.6]'
          : 'app-drag h-[var(--vela-header-height)] flex-none border-b-[0.5px] border-b-hairline bg-canvas px-3 text-ink',
        !isFullscreen && sidebarCollapsed && isMac && 'pl-[84px]',
      )}
    >
      {/* Left: navigation + host identity + single semantic status dot */}
      <div className="app-no-drag flex items-center gap-1.5 min-w-0">
        {!isFullscreen && sidebarCollapsed ? (
          <button
            type="button"
            className={cn(ICON_BTN, 'px-1.5')}
            aria-label={t('nav.palette.cmd.showSidebar')}
            onClick={onToggleSidebar}
          >
            <PanelLeft size={14} aria-hidden="true" />
          </button>
        ) : null}

        {isFullscreen ? (
          <button
            type="button"
            className={ICON_BTN}
            aria-label={t('projects.remoteScreen.fullscreenExitAria')}
            title={t('projects.remoteScreen.fullscreenExitAria')}
            data-remote-screen-exit-fullscreen="true"
            onClick={onToggleFullscreen}
          >
            <Minimize2 size={13} aria-hidden="true" />
            <span>{t('projects.remoteScreen.fullscreenExitLabel')}</span>
          </button>
        ) : (
          <button
            type="button"
            className={cn(ICON_BTN, 'px-1.5')}
            aria-label={t('projects.remoteScreen.backAria')}
            title={t('projects.remoteScreen.backAria')}
            data-remote-screen-back="true"
            onClick={onBack}
          >
            <ArrowLeft size={14} aria-hidden="true" />
          </button>
        )}

        <div className="flex items-center gap-2 min-w-0 px-1">
          {connectionState === 'connecting' ||
          connectionState === 'reconnecting' ? (
            <StatusMark state="loading" size={11} tone="subtle" />
          ) : (
            <span
              className={cn(
                'size-[6px] flex-none rounded-full',
                statusDotClass(connectionState, locked),
              )}
              data-remote-screen-status-dot={connectionState}
              aria-hidden="true"
            />
          )}
          <span className="truncate text-[13px] font-semibold tracking-[-0.01em] text-ink">
            {hostName}
          </span>
          <span className="hidden sm:inline text-[11.5px] text-subtle">
            {statusText}
          </span>
        </div>
      </div>

      {/* Right: compact Mono controls */}
      <div className="app-no-drag flex items-center gap-1 flex-none">
        {connected && displayOptions.length > 0 && status ? (
          <div className="max-w-[220px]">
            <Select
              compact
              label={t('projects.remoteScreen.displayLabel')}
              value={String(status.displayId)}
              options={displayOptions}
              onChange={(val) => onSelectDisplay(Number.parseInt(val, 10))}
            />
          </div>
        ) : null}

        {connected && status?.windows ? (
          <div ref={winPopover.wrapRef} className="relative">
            <button
              type="button"
              className={cn(
                ICON_BTN,
                (winPopover.open || Boolean(status.window)) && ICON_BTN_ACTIVE,
              )}
              aria-expanded={winPopover.open}
              aria-label={t('projects.remoteScreen.windowsButton')}
              title={
                status.window
                  ? `${status.window.app} — ${status.window.title}`
                  : t('projects.remoteScreen.windowsButton')
              }
              data-remote-screen-windows-trigger="true"
              onClick={() => setWinPopoverOpen(!winPopover.open)}
            >
              {activeWindowIconUrl ? (
                <img
                  src={activeWindowIconUrl}
                  alt=""
                  width={14}
                  height={14}
                  decoding="async"
                  draggable={false}
                  className="size-[14px] flex-none rounded-[3px] object-contain"
                  data-remote-screen-active-window-icon="true"
                />
              ) : (
                <AppWindow size={13} aria-hidden="true" />
              )}
              <span className="hidden md:inline max-w-[110px] truncate">
                {status.window?.app || t('projects.remoteScreen.windowsButton')}
              </span>
            </button>

            {winPopover.present ? (
              <div
                ref={winPopover.contentRef}
                data-state={winPopover.open ? 'open' : 'closed'}
                data-remote-screen-windows-popover="true"
                className="vela-dropdown absolute right-0 top-[calc(100%+6px)] z-50 w-[300px] max-h-[340px] flex flex-col overflow-hidden rounded-[12px] border-[0.5px] border-hairline bg-popover text-ink shadow-popover backdrop-blur-[28px] backdrop-saturate-[1.8]"
              >
                <div className="flex items-center justify-between gap-1 px-2.5 py-2 border-b-[0.5px] border-b-hairline">
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      variant={status.window ? 'secondary' : 'primary'}
                      size="sm"
                      onClick={() => {
                        onSelectWindow(null)
                        setWinPopoverOpen(false)
                      }}
                    >
                      {t('projects.remoteScreen.windowsFullDisplay')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      title={t('projects.remoteScreen.windowsPrevious')}
                      onClick={() => {
                        onFocusPrevious()
                        setWinPopoverOpen(false)
                      }}
                    >
                      <CornerUpLeft size={12} aria-hidden="true" />
                    </Button>
                  </div>
                  <button
                    type="button"
                    className="grid size-6 place-items-center rounded-[6px] border-0 bg-transparent text-subtle hover:bg-fill-quiet hover:text-ink cursor-default"
                    aria-label={t('common.dialog.close')}
                    onClick={() => setWinPopoverOpen(false)}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </div>

                <div className="overflow-y-auto p-1.5 flex flex-col gap-0.5">
                  {windows.length === 0 ? (
                    <p className="m-0 px-2 py-4 text-center text-[12px] text-subtle">
                      {t('projects.remoteScreen.windowsEmpty')}
                    </p>
                  ) : (
                    windows.map((win) => {
                      const isCropped = status.window?.id === win.id
                      const label = win.title || win.app
                      const iconUrl = toSafeWindowIconDataUrl(win.icon)
                      return (
                        <div
                          key={win.id}
                          className={cn(
                            'group flex items-center gap-1.5 rounded-[7px] px-2 py-1.5 text-[12px] hover:bg-fill-quiet',
                            isCropped && 'bg-nav-selected text-on-nav-selected',
                          )}
                        >
                          <button
                            type="button"
                            className="flex min-w-0 flex-1 items-center gap-2 border-0 bg-transparent p-0 text-left text-inherit cursor-default"
                            aria-label={t(
                              'projects.remoteScreen.windowsFocusAria',
                              { title: label },
                            )}
                            onClick={() => {
                              onFocusWindow(win.id)
                              setWinPopoverOpen(false)
                            }}
                          >
                            {iconUrl ? (
                              <img
                                src={iconUrl}
                                alt=""
                                width={20}
                                height={20}
                                decoding="async"
                                draggable={false}
                                className="size-5 flex-none rounded-[4px] object-contain"
                                data-remote-screen-window-icon={win.id}
                              />
                            ) : (
                              <span
                                className={cn(
                                  'grid size-5 flex-none place-items-center rounded-[4px]',
                                  isCropped
                                    ? 'bg-on-nav-selected/15 text-on-nav-selected'
                                    : 'bg-fill-quiet text-subtle',
                                )}
                                data-remote-screen-window-fallback={win.id}
                                aria-hidden="true"
                              >
                                <AppWindow size={12} />
                              </span>
                            )}
                            <span className="flex min-w-0 flex-1 flex-col">
                              <span className="w-full truncate font-medium">
                                {win.app}
                              </span>
                              {win.title ? (
                                <span
                                  className={cn(
                                    'w-full truncate text-[11px]',
                                    isCropped
                                      ? 'text-on-nav-selected-hint'
                                      : 'text-subtle',
                                  )}
                                >
                                  {win.title}
                                </span>
                              ) : null}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="grid size-6 flex-none place-items-center rounded-[5px] border-0 bg-transparent text-subtle hover:bg-sidebar-selected hover:text-ink cursor-default"
                            aria-label={t(
                              'projects.remoteScreen.windowsCropAria',
                              { title: label },
                            )}
                            title={t('projects.remoteScreen.windowsCropAria', {
                              title: label,
                            })}
                            onClick={() => {
                              onSelectWindow(isCropped ? null : win.id)
                              setWinPopoverOpen(false)
                            }}
                          >
                            <Crop size={12} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className="grid size-6 flex-none place-items-center rounded-[5px] border-0 bg-transparent text-subtle hover:bg-accent-soft hover:text-accent-ink cursor-default"
                            aria-label={t(
                              'projects.remoteScreen.windowsCloseAria',
                              { title: label },
                            )}
                            title={t('projects.remoteScreen.windowsCloseAria', {
                              title: label,
                            })}
                            onClick={() => onCloseWindow(win.id)}
                          >
                            <X size={12} aria-hidden="true" />
                          </button>
                        </div>
                      )
                    })
                  )}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {connected ? (
          <>
            <button
              type="button"
              className={cn(ICON_BTN, privacyActive && ICON_BTN_ACTIVE)}
              disabled={!privacySupported || locked}
              aria-pressed={privacyActive}
              aria-label={privacyTitle}
              title={privacyTitle}
              data-remote-screen-privacy={privacyState}
              onClick={onTogglePrivacy}
            >
              {privacyActive ? (
                <ShieldOff size={13} aria-hidden="true" />
              ) : (
                <Shield size={13} aria-hidden="true" />
              )}
              <span className="hidden lg:inline">
                {privacyState === 'proving'
                  ? t('projects.remoteScreen.privacyProving')
                  : t('projects.remoteScreen.privacyButton')}
              </span>
            </button>

            {locked ? (
              <Button
                type="button"
                variant="primary"
                size="sm"
                data-remote-screen-unlock-btn="true"
                onClick={onOpenUnlock}
              >
                <Unlock size={12} aria-hidden="true" />
                <span>{t('projects.remoteScreen.unlockButton')}</span>
              </Button>
            ) : (
              <button
                type="button"
                className={ICON_BTN}
                aria-label={t('projects.remoteScreen.lockButton')}
                title={t('projects.remoteScreen.lockButton')}
                data-remote-screen-lock-btn="true"
                onClick={onLock}
              >
                <Lock size={13} aria-hidden="true" />
              </button>
            )}

            <Select
              compact
              label={t('projects.remoteScreen.qualityLabel')}
              value={qualityPreset}
              options={qualityOptions}
              onChange={onQualityChange}
            />

            <button
              type="button"
              className={cn(ICON_BTN, 'px-1.5', audioMuted && ICON_BTN_ACTIVE)}
              aria-pressed={audioMuted}
              aria-label={
                audioMuted
                  ? t('projects.remoteScreen.audioUnmuteAria')
                  : t('projects.remoteScreen.audioMuteAria')
              }
              title={
                audioMuted
                  ? t('projects.remoteScreen.audioUnmuteAria')
                  : t('projects.remoteScreen.audioMuteAria')
              }
              data-remote-screen-audio-btn="true"
              onClick={onToggleAudioMuted}
            >
              {audioMuted ? (
                <VolumeX size={13} aria-hidden="true" />
              ) : (
                <Volume2 size={13} aria-hidden="true" />
              )}
            </button>

            <button
              type="button"
              className={cn(ICON_BTN, 'px-1.5', statsOpen && ICON_BTN_ACTIVE)}
              aria-pressed={statsOpen}
              aria-label={t('projects.remoteScreen.statsAria')}
              title={t('projects.remoteScreen.statsAria')}
              data-remote-screen-stats-btn="true"
              onClick={onToggleStats}
            >
              <Activity size={13} aria-hidden="true" />
            </button>
          </>
        ) : null}

        {connectionState === 'error' || connectionState === 'disconnected' ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={onReconnect}
          >
            <RefreshCw size={12} aria-hidden="true" />
            <span>{t('projects.remoteScreen.reconnectButton')}</span>
          </Button>
        ) : null}

        {!isFullscreen ? (
          <button
            type="button"
            className={cn(ICON_BTN, 'px-1.5')}
            aria-label={t('projects.remoteScreen.fullscreenEnterAria')}
            title={t('projects.remoteScreen.fullscreenEnterAria')}
            data-remote-screen-enter-fullscreen="true"
            onClick={onToggleFullscreen}
          >
            <Maximize2 size={13} aria-hidden="true" />
          </button>
        ) : null}
      </div>
    </header>
  )
}
