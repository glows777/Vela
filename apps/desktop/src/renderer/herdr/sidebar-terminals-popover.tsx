/**
 * Viewport-clamped floating popover for a workspace's non-AI terminals
 * (dev servers, processes, and shells), triggered from the workspace's `>_ N` chip.
 */

import { Pin, Terminal } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { velaMotion } from '../ui/motion.ts'
import type { HerdrSidebarItem } from './herdr-sidebar-model.ts'
import { agentSidebarStyles as styles } from './sidebar-agents-styles.ts'

const POPOVER_WIDTH = 252
const EDGE_MARGIN = 12
const clamp = (v: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(v, hi))

type PopoverSpace = {
  key: string
  spaceId: string
  name: string
  terminals: readonly HerdrSidebarItem[]
  items: readonly HerdrSidebarItem[]
}

function computePosition(anchor: HTMLElement, panelH: number) {
  const rect = anchor.getBoundingClientRect()
  const aside = anchor.closest('aside[aria-label="Sidebar"]')
  const vw = window.innerWidth
  const vh = window.innerHeight
  const width = Math.min(POPOVER_WIDTH, Math.max(160, vw - EDGE_MARGIN * 2))
  const maxL = Math.max(EDGE_MARGIN, vw - width - EDGE_MARGIN)
  const maxT = Math.max(EDGE_MARGIN, vh - panelH - EDGE_MARGIN)
  const sideRight = aside ? aside.getBoundingClientRect().right : rect.right
  if (sideRight + 8 + width <= vw - EDGE_MARGIN) {
    return {
      left: clamp(sideRight + 8, EDGE_MARGIN, maxL),
      top: clamp(rect.top - 6, EDGE_MARGIN, maxT),
    }
  }
  const left = clamp(rect.right - width, EDGE_MARGIN, maxL)
  const below = rect.bottom + 6
  if (below + panelH <= vh - EDGE_MARGIN) return { left, top: below }
  return { left, top: clamp(rect.top - panelH - 6, EDGE_MARGIN, maxT) }
}

function handleArrowKey(panel: HTMLElement | null, event: KeyboardEvent) {
  const { key } = event
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return
  const rows = [
    ...(panel?.querySelectorAll<HTMLButtonElement>(
      '[data-popover-terminal-row]',
    ) ?? []),
  ]
  if (rows.length === 0) return
  event.preventDefault()
  const i = rows.indexOf(document.activeElement as HTMLButtonElement)
  const last = rows.length - 1
  if (key === 'Home') rows[0]?.focus()
  else if (key === 'End') rows[last]?.focus()
  else if (key === 'ArrowDown') rows[i < 0 ? 0 : (i + 1) % rows.length]?.focus()
  else rows[i < 0 ? last : (i - 1 + rows.length) % rows.length]?.focus()
}

export function SidebarTerminalsPopover(props: {
  space: PopoverSpace | null
  current: string
  anchorEl: HTMLElement | null
  onClose: (restoreFocus?: boolean) => void
  onSelectTerminal: (address: string) => void
  onContextMenu: (
    item: HerdrSidebarItem,
    trigger: HTMLButtonElement,
  ) => void | Promise<void>
}) {
  const { space, current, anchorEl, onClose } = props
  const reduced = useReducedMotion() ?? false
  const panelRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: EDGE_MARGIN, top: EDGE_MARGIN })
  const terminals = space?.terminals ?? []
  const visible = space !== null && terminals.length > 0 && anchorEl !== null
  const terminalOnly = space !== null && space.items.length === 0

  const updatePosition = useCallback(() => {
    if (!anchorEl?.isConnected) return
    const measured = panelRef.current?.offsetHeight ?? 0
    const est = Math.min(
      320,
      Math.floor(window.innerHeight * 0.55),
      34 + terminals.length * 29,
    )
    setPos(computePosition(anchorEl, measured || est))
  }, [anchorEl, terminals.length])

  useLayoutEffect(() => {
    if (!visible) return
    updatePosition()
    if (!panelRef.current?.contains(document.activeElement)) {
      panelRef.current?.focus({ preventScroll: true })
    }
  }, [visible, updatePosition])

  useEffect(() => {
    if (!visible || !anchorEl) return
    const aside = anchorEl.closest<HTMLElement>('aside[aria-label="Sidebar"]')
    const rowToggle = terminalOnly
      ? anchorEl
          .closest('[data-space-row]')
          ?.querySelector('[data-space-toggle]')
      : null
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node | null
      if (!t || panelRef.current?.contains(t) || anchorEl.contains(t)) return
      if (rowToggle?.contains(t)) return
      onClose(false)
    }
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (document.querySelector('[role="dialog"][data-state="open"]')) return
      e.preventDefault()
      e.stopPropagation()
      onClose(true)
    }
    const onScroll = (e: Event) => {
      if (e.target instanceof Node && panelRef.current?.contains(e.target))
        return
      const r = anchorEl.getBoundingClientRect()
      const ar = aside?.getBoundingClientRect()
      if (
        !anchorEl.isConnected ||
        aside?.dataset.collapsed === 'true' ||
        (ar && (r.bottom < ar.top || r.top > ar.bottom))
      ) {
        onClose(false)
      } else updatePosition()
    }
    const observer =
      aside && typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            if (aside.dataset.collapsed === 'true') onClose(false)
          })
        : null
    if (aside)
      observer?.observe(aside, {
        attributes: true,
        attributeFilter: ['data-collapsed'],
      })
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', updatePosition)
    return () => {
      observer?.disconnect()
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', updatePosition)
    }
  }, [visible, anchorEl, terminalOnly, onClose, updatePosition])

  if (typeof document === 'undefined') return null

  return createPortal(
    <AnimatePresence>
      {visible && space ? (
        <motion.div
          key={space.key}
          ref={panelRef}
          role="dialog"
          aria-label={`Terminals in ${space.name}`}
          data-terminals-popover={space.spaceId}
          tabIndex={-1}
          className={styles.popoverPanel}
          style={{ left: pos.left, top: pos.top }}
          onKeyDown={(e) => handleArrowKey(panelRef.current, e)}
          initial={
            reduced ? { opacity: 0 } : { opacity: 0, y: -3, scale: 0.975 }
          }
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.98 }}
          transition={
            reduced
              ? velaMotion.instant
              : { duration: 0.14, ease: [...velaMotion.ease.out] }
          }
        >
          <div className={styles.popoverHeader}>
            <span className={styles.popoverSpaceName}>{space.name}</span>
            <span className={styles.popoverCount}>
              Terminals · {terminals.length}
            </span>
          </div>
          <ul className={styles.popoverList}>
            {terminals.map((item) => {
              const addr = item.terminal.address
              return (
                <li key={addr}>
                  <button
                    type="button"
                    className={styles.popoverRow}
                    data-popover-terminal-row="true"
                    data-terminal-kind={item.kind}
                    aria-current={
                      current === `agent:${addr}` ? 'page' : undefined
                    }
                    title={`${item.title} (${addr})`}
                    onClick={() => {
                      props.onSelectTerminal(addr)
                      onClose(false)
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      void props.onContextMenu(item, e.currentTarget)
                    }}
                  >
                    <Terminal
                      size={12}
                      className={styles.popoverTermIcon}
                      aria-hidden="true"
                    />
                    <span className={styles.agentTitle}>{item.title}</span>
                    {item.pinned && (
                      <Pin
                        size={10}
                        className={styles.popoverPinIcon}
                        aria-label="Pinned"
                      />
                    )}
                    <span className={styles.popoverEngineTag}>
                      {item.engineTag}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        </motion.div>
      ) : null}
    </AnimatePresence>,
    document.body,
  )
}
