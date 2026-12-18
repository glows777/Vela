/**
 * Mutually-exclusive resizable right drawer (`Changes` | `Terminal`) for `HerdrChatView`.
 * Owns shell-width observation, pointer drag, and keyboard resize handling so drawer width
 * persists across open/close cycles while keeping `HerdrChatView` concise.
 */

import { X } from 'lucide-react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from 'react'
import type { SessionDiff, SessionDiffOptions } from '../../shared/worktree.ts'
import { ChangesView } from '../session/changes-view.tsx'
import { cn } from '../ui/cn.ts'
import { chatStyles as styles } from './herdr-chat-styles.ts'
import { TerminalPane } from './terminal-pane.tsx'
import {
  clampHerdrDrawerWidth,
  HERDR_DRAWER_DEFAULT_WIDTH,
  HERDR_DRAWER_MAX_WIDTH,
  HERDR_DRAWER_NARROW_MIN_WIDTH,
  type HerdrDrawerTab,
} from './view-helpers.ts'

type HerdrChatDrawerProps = {
  drawer: HerdrDrawerTab | null
  terminalAddress: string
  diffRevision: string
  loadDiff: (options: SessionDiffOptions) => Promise<SessionDiff>
  terminalAutoFocus: boolean
  shellRef: RefObject<HTMLDivElement | null>
  onClose: () => void
}

export function HerdrChatDrawer({
  drawer,
  terminalAddress,
  diffRevision,
  loadDiff,
  terminalAutoFocus,
  shellRef,
  onClose,
}: HerdrChatDrawerProps) {
  const [drawerWidth, setDrawerWidth] = useState(HERDR_DRAWER_DEFAULT_WIDTH)
  const [shellWidth, setShellWidth] = useState<number | undefined>(undefined)
  const [dragging, setDragging] = useState(false)
  const dragCleanupRef = useRef<(() => void) | undefined>(undefined)

  useEffect(() => {
    const node = shellRef.current
    if (!node) return
    const update = () => {
      const width = Math.round(node.getBoundingClientRect().width)
      if (width > 0) setShellWidth(width)
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(node)
    return () => observer.disconnect()
  }, [shellRef])

  useEffect(() => {
    if (!drawer) {
      dragCleanupRef.current?.()
      setDragging(false)
    }
  }, [drawer])

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  if (!drawer) return null

  const effectiveDrawerWidth = clampHerdrDrawerWidth(drawerWidth, shellWidth)

  const beginDrag = (event: ReactPointerEvent<HTMLHRElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    dragCleanupRef.current?.()
    const startX = event.clientX
    const startWidth = effectiveDrawerWidth
    setDragging(true)

    const onMove = (moveEvent: PointerEvent) => {
      const containerWidth =
        shellRef.current?.getBoundingClientRect().width || shellWidth
      setDrawerWidth(
        clampHerdrDrawerWidth(
          startWidth + (startX - moveEvent.clientX),
          containerWidth,
        ),
      )
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      dragCleanupRef.current = undefined
    }

    const onUp = () => {
      cleanup()
      setDragging(false)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    dragCleanupRef.current = cleanup
  }

  const handleResizerKeyDown = (event: ReactKeyboardEvent<HTMLHRElement>) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const delta = event.key === 'ArrowLeft' ? 16 : -16
      const containerWidth =
        shellRef.current?.getBoundingClientRect().width || shellWidth
      setDrawerWidth((w) =>
        clampHerdrDrawerWidth(
          clampHerdrDrawerWidth(w, containerWidth) + delta,
          containerWidth,
        ),
      )
    } else if (event.key === 'Home') {
      event.preventDefault()
      setDrawerWidth(HERDR_DRAWER_DEFAULT_WIDTH)
    }
  }

  return (
    <aside
      className={styles.drawer}
      style={{ width: `${effectiveDrawerWidth}px` }}
      aria-label={drawer === 'changes' ? 'Changes drawer' : 'Terminal drawer'}
    >
      <hr
        className={cn(styles.drawerResizer, dragging && styles.drawerDragging)}
        aria-label="Resize drawer"
        aria-orientation="vertical"
        aria-valuemin={HERDR_DRAWER_NARROW_MIN_WIDTH}
        aria-valuemax={HERDR_DRAWER_MAX_WIDTH}
        aria-valuenow={effectiveDrawerWidth}
        tabIndex={0}
        onPointerDown={beginDrag}
        onKeyDown={handleResizerKeyDown}
      />
      <div className={styles.drawerHead}>
        <h2 className={styles.drawerTitle}>
          {drawer === 'changes' ? 'Changes' : 'Terminal'}
        </h2>
        <button
          type="button"
          className={styles.drawerClose}
          aria-label="Close drawer"
          onClick={onClose}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      <div className={styles.drawerBody}>
        {drawer === 'changes' ? (
          <div className={styles.drawerChangesBody}>
            <ChangesView
              targetKey={terminalAddress}
              revision={diffRevision}
              hasWorktree={false}
              loadDiff={loadDiff}
            />
          </div>
        ) : (
          <div className="flex flex-1 min-h-0 p-2.5">
            <TerminalPane
              address={terminalAddress}
              autoFocus={terminalAutoFocus}
            />
          </div>
        )}
      </div>
    </aside>
  )
}
