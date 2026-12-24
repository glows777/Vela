/**
 * Status, error, and compact floating font-size + width-mode controls for `TerminalPane`.
 */

import { Minus, MoveHorizontal, Plus, Shrink, WrapText, X } from 'lucide-react'
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import {
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  type TerminalWidthMode,
} from '../../shared/terminal-profile.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { terminalStyles as styles } from './herdr-chat-styles.ts'
import type { TerminalAttachStatus } from './terminal-attach-hook.ts'
import type { ResolvedTerminalSurface } from './terminal-theme.ts'
import { formatTerminalFontSize } from './terminal-typography.ts'

const WIDTH_MODE_ORDER: readonly TerminalWidthMode[] = [
  'wrap',
  'original',
  'shrink',
]

function WidthModeIcon({
  mode,
  size = 12,
}: {
  mode: TerminalWidthMode
  size?: number
}) {
  switch (mode) {
    case 'wrap':
      return <WrapText size={size} aria-hidden="true" />
    case 'original':
      return <MoveHorizontal size={size} aria-hidden="true" />
    case 'shrink':
      return <Shrink size={size} aria-hidden="true" />
  }
}

export function TerminalPaneChrome({
  status,
  statusDetail,
  linkError,
  surface,
  showControls,
  baseFontSize,
  autoFontSize,
  renderedFontSize,
  hasCustomFontSize,
  widthMode,
  yieldedExternal,
  ptySize,
  onReconnect,
  onDismissLinkError,
  onChangeFontSize,
  onResetFontSize,
  onSelectWidthMode,
}: {
  status: TerminalAttachStatus
  statusDetail: string
  linkError: string
  surface: ResolvedTerminalSurface
  showControls: boolean
  baseFontSize: number
  autoFontSize: number
  renderedFontSize: number
  hasCustomFontSize: boolean
  widthMode: TerminalWidthMode
  yieldedExternal: boolean
  ptySize: { cols: number; rows: number } | null
  onReconnect: () => void
  onDismissLinkError: () => void
  onChangeFontSize: (delta: -1 | 1) => void
  onResetFontSize: () => void
  onSelectWidthMode: (mode: TerminalWidthMode) => void
}) {
  const { t } = useI18n()
  const menuId = useId()
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [menuOpen, setMenuOpen] = useState(false)

  const closeMenu = useCallback((restoreTriggerFocus = false) => {
    setMenuOpen(false)
    if (restoreTriggerFocus) triggerRef.current?.focus()
  }, [])

  useOverlayLayer({
    id: `terminal-width-menu-${menuId}`,
    kind: 'popover',
    active: menuOpen,
    blocksAppShortcuts: false,
    passthroughEscape: false,
    onDismiss: () => closeMenu(true),
  })

  useEffect(() => {
    if (!showControls && menuOpen) setMenuOpen(false)
  }, [showControls, menuOpen])

  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        wrapRef.current?.contains(event.target)
      ) {
        return
      }
      setMenuOpen(false)
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => window.removeEventListener('pointerdown', onPointerDown, true)
  }, [menuOpen])

  const modeLabel = (mode: TerminalWidthMode): string => {
    switch (mode) {
      case 'wrap':
        return t('herdr.terminal.widthMode.wrap')
      case 'original':
        return t('herdr.terminal.widthMode.original')
      case 'shrink':
        return t('herdr.terminal.widthMode.shrink')
    }
  }

  const activeModeLabel = modeLabel(widthMode)
  const isShrunk =
    widthMode !== 'original' &&
    renderedFontSize < baseFontSize - 0.05 &&
    ptySize !== null
  const formattedEffective = formatTerminalFontSize(renderedFontSize)

  const sizeTitle = hasCustomFontSize
    ? isShrunk
      ? t('herdr.terminal.resetFontShrunkTitle', {
          size: baseFontSize,
          effective: formattedEffective,
          cols: ptySize.cols,
          autoSize: autoFontSize,
        })
      : t('herdr.terminal.resetFontTitle', {
          size: baseFontSize,
          autoSize: autoFontSize,
        })
    : isShrunk
      ? t('herdr.terminal.fontSizeShrunkTitle', {
          size: baseFontSize,
          effective: formattedEffective,
          cols: ptySize.cols,
        })
      : t('herdr.terminal.fontSizeAutoTitle', { size: baseFontSize })

  const widthTriggerTitle =
    widthMode === 'wrap' && yieldedExternal && ptySize
      ? t('herdr.terminal.widthModeYieldedTitle', {
          mode: activeModeLabel,
          cols: ptySize.cols,
          rows: ptySize.rows,
        })
      : t('herdr.terminal.widthModeAria', { mode: activeModeLabel })

  const focusMenuItem = (index: number) => {
    const clamped = (index + WIDTH_MODE_ORDER.length) % WIDTH_MODE_ORDER.length
    itemRefs.current[clamped]?.focus()
  }

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    const activeIndex =
      document.activeElement instanceof HTMLButtonElement
        ? itemRefs.current.indexOf(document.activeElement)
        : -1
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeMenu(true)
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      focusMenuItem(activeIndex >= 0 ? activeIndex + 1 : 0)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      focusMenuItem(
        activeIndex >= 0 ? activeIndex - 1 : WIDTH_MODE_ORDER.length - 1,
      )
      return
    }
    if (event.key === 'Home') {
      event.preventDefault()
      focusMenuItem(0)
      return
    }
    if (event.key === 'End') {
      event.preventDefault()
      focusMenuItem(WIDTH_MODE_ORDER.length - 1)
      return
    }
    if (event.key === 'Tab') {
      setMenuOpen(false)
    }
  }

  return (
    <>
      {status !== 'attached' ? (
        <div
          className={cn(
            styles.statusBar,
            status === 'connecting' && styles.statusBarOverlay,
          )}
          role="status"
          style={{
            backgroundColor: surface.raisedBackground,
            borderBottomColor: surface.borderColor,
            color: surface.mutedForeground,
          }}
        >
          <span
            className={styles.statusText}
            style={{ color: surface.mutedForeground }}
          >
            {status === 'connecting'
              ? t('herdr.terminal.connecting')
              : statusDetail || t('herdr.terminal.disconnected')}
          </span>
          {status === 'closed' || status === 'error' ? (
            <button
              type="button"
              className={styles.reconnectBtn}
              style={{
                borderColor: surface.borderColor,
                color: surface.foreground,
              }}
              onClick={onReconnect}
            >
              {t('herdr.terminal.reconnect')}
            </button>
          ) : null}
        </div>
      ) : null}
      {linkError ? (
        <div
          className={styles.statusBar}
          role="alert"
          data-terminal-link-error="true"
          style={{
            backgroundColor: surface.raisedBackground,
            borderBottomColor: surface.borderColor,
            color: surface.foreground,
          }}
        >
          <span
            className={styles.statusText}
            style={{ color: surface.foreground }}
          >
            {linkError}
          </span>
          <button
            type="button"
            className={styles.findBtn}
            style={{ color: surface.mutedForeground }}
            aria-label={t('herdr.terminal.dismissLinkErrorAria')}
            onClick={onDismissLinkError}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      ) : null}
      {showControls ? (
        <div
          ref={wrapRef}
          className={styles.controlsWrap}
          data-terminal-controls="true"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <div
            role="toolbar"
            aria-label={t('herdr.terminal.controlsAria')}
            className={styles.controlsPill}
            style={{
              backgroundColor: surface.raisedBackground,
              borderColor: surface.borderColor,
              color: surface.mutedForeground,
            }}
          >
            <button
              type="button"
              className={styles.controlsBtn}
              data-terminal-font-decrease="true"
              disabled={baseFontSize <= MIN_TERMINAL_FONT_SIZE}
              aria-label={t('herdr.terminal.decreaseFontAria')}
              title={t('herdr.terminal.decreaseFontTitle')}
              onClick={() => onChangeFontSize(-1)}
            >
              <Minus size={11} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={styles.controlsSizeBtn}
              data-terminal-font-size="true"
              data-terminal-font-custom={hasCustomFontSize ? 'true' : 'false'}
              style={{
                color: hasCustomFontSize
                  ? surface.foreground
                  : surface.mutedForeground,
              }}
              title={sizeTitle}
              aria-label={sizeTitle}
              onClick={() => {
                if (hasCustomFontSize) onResetFontSize()
              }}
            >
              {t('herdr.terminal.fontSizeValue', { size: baseFontSize })}
            </button>
            <button
              type="button"
              className={styles.controlsBtn}
              data-terminal-font-increase="true"
              disabled={baseFontSize >= MAX_TERMINAL_FONT_SIZE}
              aria-label={t('herdr.terminal.increaseFontAria')}
              title={t('herdr.terminal.increaseFontTitle')}
              onClick={() => onChangeFontSize(1)}
            >
              <Plus size={11} aria-hidden="true" />
            </button>
            <span
              className={styles.controlsDivider}
              style={{ backgroundColor: surface.borderColor }}
              aria-hidden="true"
            />
            <button
              ref={triggerRef}
              type="button"
              className={styles.controlsMenuBtn}
              data-terminal-width-trigger="true"
              data-terminal-width-yielded={yieldedExternal ? 'true' : 'false'}
              style={{
                color: menuOpen ? surface.foreground : surface.mutedForeground,
              }}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-controls={menuOpen ? menuId : undefined}
              aria-label={widthTriggerTitle}
              title={widthTriggerTitle}
              onClick={() => {
                setMenuOpen((open) => {
                  const next = !open
                  if (next) {
                    const activeIdx = Math.max(
                      0,
                      WIDTH_MODE_ORDER.indexOf(widthMode),
                    )
                    requestAnimationFrame(() => focusMenuItem(activeIdx))
                  }
                  return next
                })
              }}
            >
              <WidthModeIcon mode={widthMode} size={12} />
            </button>
          </div>
          {menuOpen ? (
            <div
              id={menuId}
              role="menu"
              aria-label={t('herdr.terminal.widthModeMenuAria')}
              className={styles.controlsMenu}
              data-terminal-width-menu="true"
              onKeyDown={handleMenuKeyDown}
            >
              {WIDTH_MODE_ORDER.map((mode, index) => {
                const selected = widthMode === mode
                return (
                  <button
                    key={mode}
                    ref={(el) => {
                      itemRefs.current[index] = el
                    }}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    className={styles.controlsMenuItem}
                    data-terminal-width-option={mode}
                    onClick={() => {
                      setMenuOpen(false)
                      onSelectWidthMode(mode)
                    }}
                  >
                    <span className={styles.controlsMenuItemMain}>
                      <WidthModeIcon mode={mode} size={13} />
                      <span>{modeLabel(mode)}</span>
                    </span>
                    {selected ? (
                      <span
                        className={cn(
                          styles.controlsMenuDot,
                          yieldedExternal && mode === 'wrap' && 'opacity-40',
                        )}
                        aria-hidden="true"
                      />
                    ) : null}
                  </button>
                )
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  )
}
