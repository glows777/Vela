/**
 * Overflow `⋯` menu for `HerdrTopbar`: houses secondary actions (`Open in Herdr`,
 * `Switch Chat / Terminal`, and `Copy terminal address`) with click-outside and
 * Escape dismissal.
 */

import {
  ArrowLeftRight,
  Copy,
  ExternalLink,
  MoreHorizontal,
  Terminal as TerminalIcon,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { cn } from '../ui/cn.ts'
import { useDialogPresence } from '../ui/dialog.tsx'
import { chatStyles as styles } from './herdr-chat-styles.ts'

export function HerdrTopbarMenu({
  terminalAddress,
  herdrAppAvailable,
  showModeSwitch,
  isMac,
  openFolderTerminalLabel,
  onOpenInHerdr,
  onOpenFolderInTerminal,
  onToggleViewMode,
  onCopyAddress,
}: {
  terminalAddress: string
  herdrAppAvailable: boolean
  showModeSwitch: boolean
  isMac: boolean
  openFolderTerminalLabel?: string
  onOpenInHerdr: () => void
  onOpenFolderInTerminal?: () => void
  onToggleViewMode: () => void
  onCopyAddress: () => void
}) {
  const [open, setOpen] = useState(false)
  const [trackedAddress, setTrackedAddress] = useState(terminalAddress)
  const wrapRef = useRef<HTMLDivElement>(null)

  if (trackedAddress !== terminalAddress) {
    setTrackedAddress(terminalAddress)
    setOpen(false)
  }

  const { present, contentRef } = useDialogPresence(open, 105)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (
        wrapRef.current &&
        event.target instanceof Node &&
        !wrapRef.current.contains(event.target)
      ) {
        setOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setOpen(false)
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const shortcutHint = isMac ? '⌘J' : 'Ctrl+J'

  return (
    <div ref={wrapRef} className={styles.moreWrap}>
      <button
        type="button"
        className={styles.inspectorBtn}
        aria-label="More actions"
        title="More actions"
        aria-haspopup="menu"
        aria-expanded={open}
        data-active={open ? 'true' : undefined}
        onClick={() => setOpen((prev) => !prev)}
      >
        <MoreHorizontal size={14} aria-hidden="true" />
      </button>
      {present ? (
        <div
          ref={contentRef}
          data-state={open ? 'open' : 'closed'}
          aria-hidden={!open || undefined}
          inert={!open}
          className={cn('vela-dropdown origin-top-right', styles.moreMenu)}
          role="menu"
          aria-label="More actions"
        >
          {herdrAppAvailable ? (
            <button
              type="button"
              role="menuitem"
              className={styles.moreMenuItem}
              onClick={() => {
                setOpen(false)
                onOpenInHerdr()
              }}
            >
              <span className={styles.moreMenuItemLeft}>
                <ExternalLink
                  size={13}
                  className="flex-none text-muted"
                  aria-hidden="true"
                />
                <span>Open in Herdr</span>
              </span>
            </button>
          ) : null}
          {openFolderTerminalLabel && onOpenFolderInTerminal ? (
            <button
              type="button"
              role="menuitem"
              className={styles.moreMenuItem}
              onClick={() => {
                setOpen(false)
                onOpenFolderInTerminal()
              }}
            >
              <span className={styles.moreMenuItemLeft}>
                <TerminalIcon
                  size={13}
                  className="flex-none text-muted"
                  aria-hidden="true"
                />
                <span>{openFolderTerminalLabel}</span>
              </span>
            </button>
          ) : null}
          {showModeSwitch ? (
            <button
              type="button"
              role="menuitem"
              className={styles.moreMenuItem}
              onClick={() => {
                setOpen(false)
                onToggleViewMode()
              }}
            >
              <span className={styles.moreMenuItemLeft}>
                <ArrowLeftRight
                  size={13}
                  className="flex-none text-muted"
                  aria-hidden="true"
                />
                <span>Switch Chat / Terminal</span>
              </span>
              <span className={styles.moreMenuHint}>{shortcutHint}</span>
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            className={styles.moreMenuItem}
            onClick={() => {
              setOpen(false)
              onCopyAddress()
            }}
          >
            <span className={styles.moreMenuItemLeft}>
              <Copy
                size={13}
                className="flex-none text-muted"
                aria-hidden="true"
              />
              <span>Copy terminal address</span>
            </span>
          </button>
        </div>
      ) : null}
    </div>
  )
}
