/**
 * Mutually-exclusive resizable right drawer (`Changes` | `Terminal`) for `HerdrChatView`.
 * Owns shell-width observation, pointer drag with `localStorage` persistence, double-click
 * reset, keyboard resize, and one-click maximize/restore while delegating terminal tab
 * selection to `HerdrDrawerTerminalTabs`.
 */

import { Maximize2, Minimize2, X } from 'lucide-react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from 'react'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import type { SessionDiff, SessionDiffOptions } from '../../shared/worktree.ts'
import { ChangesView } from '../session/changes-view.tsx'
import { cn } from '../ui/cn.ts'
import { chatStyles as styles } from './herdr-chat-styles.ts'
import {
  type HerdrDrawerController,
  HerdrDrawerTerminalTabs,
} from './herdr-drawer-terminal-tabs.tsx'
import { TerminalPane } from './terminal-pane.tsx'
import {
  clampHerdrDrawerWidth,
  HERDR_DRAWER_DEFAULT_WIDTH,
  HERDR_DRAWER_MIN_WIDTH,
  loadHerdrDrawerWidth,
  maxHerdrDrawerWidth,
  saveHerdrDrawerWidth,
} from './view-helpers.ts'

type HerdrChatDrawerProps = {
  controller: HerdrDrawerController
  sidebarCollapsed?: boolean
  isMac?: boolean
  terminal: HerdrTerminal
  diffRevision: string
  loadDiff: (options: SessionDiffOptions) => Promise<SessionDiff>
  shellRef: RefObject<HTMLDivElement | null>
}

export function HerdrChatDrawer({
  controller,
  sidebarCollapsed = false,
  isMac = false,
  terminal,
  diffRevision,
  loadDiff,
  shellRef,
}: HerdrChatDrawerProps) {
  const {
    effectiveDrawer: drawer,
    isMaximized: maximized,
    terminalAutoFocus,
    spaceContext,
    activeTerminalAddress,
    pendingSpawn,
    toggleMaximize,
    closeDrawer,
    selectTerminalTab,
    onSpawnedTerminal,
    onKilledAddress,
  } = controller
  const [drawerWidth, setDrawerWidth] = useState(() => loadHerdrDrawerWidth())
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
    if (!drawer || maximized) {
      dragCleanupRef.current?.()
      setDragging(false)
    }
  }, [drawer, maximized])

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  if (!drawer) return null

  const maxWidth = maxHerdrDrawerWidth(shellWidth)
  const minWidth = Math.min(HERDR_DRAWER_MIN_WIDTH, maxWidth)
  const effectiveDrawerWidth = clampHerdrDrawerWidth(drawerWidth, shellWidth)

  const resetWidth = () => {
    setDrawerWidth(HERDR_DRAWER_DEFAULT_WIDTH)
    saveHerdrDrawerWidth(null)
  }

  const beginDrag = (event: ReactPointerEvent<HTMLHRElement>) => {
    if (maximized || event.button !== 0) return
    event.preventDefault()
    dragCleanupRef.current?.()
    const startX = event.clientX
    const startWidth = effectiveDrawerWidth
    let latestWidth = startWidth
    let moved = false
    setDragging(true)

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.clientX === startX && !moved) return
      moved = true
      const containerWidth =
        shellRef.current?.getBoundingClientRect().width || shellWidth
      latestWidth = clampHerdrDrawerWidth(
        startWidth + (startX - moveEvent.clientX),
        containerWidth,
      )
      setDrawerWidth(latestWidth)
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
      if (moved) saveHerdrDrawerWidth(latestWidth)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    dragCleanupRef.current = cleanup
  }

  const handleResizerKeyDown = (event: ReactKeyboardEvent<HTMLHRElement>) => {
    if (maximized) return
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const delta = event.key === 'ArrowLeft' ? 16 : -16
      const containerWidth =
        shellRef.current?.getBoundingClientRect().width || shellWidth
      const next = clampHerdrDrawerWidth(
        effectiveDrawerWidth + delta,
        containerWidth,
      )
      setDrawerWidth(next)
      saveHerdrDrawerWidth(next)
    } else if (event.key === 'Home') {
      event.preventDefault()
      resetWidth()
    }
  }

  return (
    <aside
      className={cn(styles.drawer, maximized && styles.drawerMaximized)}
      style={maximized ? undefined : { width: `${effectiveDrawerWidth}px` }}
      data-dragging={dragging ? 'true' : undefined}
      data-drawer-maximized={maximized ? 'true' : undefined}
      aria-label={drawer === 'changes' ? 'Changes drawer' : 'Terminal drawer'}
    >
      {!maximized ? (
        <hr
          className={cn(
            styles.drawerResizer,
            dragging && styles.drawerDragging,
          )}
          aria-label="Resize drawer"
          aria-orientation="vertical"
          aria-valuemin={minWidth}
          aria-valuemax={maxWidth}
          aria-valuenow={effectiveDrawerWidth}
          title="Drag to resize · Double-click to reset"
          tabIndex={0}
          onPointerDown={beginDrag}
          onDoubleClick={resetWidth}
          onKeyDown={handleResizerKeyDown}
        />
      ) : null}
      <div
        className={styles.drawerHead}
        data-maximized={maximized ? 'true' : undefined}
        data-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
        data-mac={isMac ? 'true' : undefined}
      >
        <h2 className={styles.drawerTitle}>
          {drawer === 'changes' ? 'Changes' : 'Terminal'}
        </h2>
        <div className={styles.drawerActions}>
          <button
            type="button"
            className={styles.drawerClose}
            aria-label={maximized ? 'Restore split view' : 'Expand drawer'}
            aria-pressed={maximized}
            title={maximized ? 'Restore split' : 'Expand'}
            onMouseDown={(event) => event.preventDefault()}
            onClick={toggleMaximize}
          >
            {maximized ? (
              <Minimize2 size={13.5} aria-hidden="true" />
            ) : (
              <Maximize2 size={13.5} aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            className={styles.drawerClose}
            aria-label="Close drawer"
            title="Close drawer"
            onClick={closeDrawer}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
      {drawer === 'terminal' ? (
        <HerdrDrawerTerminalTabs
          terminal={terminal}
          spaceContext={spaceContext}
          activeAddress={activeTerminalAddress}
          pendingSpawn={pendingSpawn}
          onSelectAddress={selectTerminalTab}
          onSpawnedTerminal={onSpawnedTerminal}
          onKilledAddress={onKilledAddress}
        />
      ) : null}
      <div className={styles.drawerBody}>
        {drawer === 'changes' ? (
          <div className={styles.drawerChangesBody}>
            <ChangesView
              targetKey={terminal.address}
              revision={diffRevision}
              hasWorktree={false}
              loadDiff={loadDiff}
            />
          </div>
        ) : (
          <div className="flex flex-1 min-h-0 p-2.5">
            <TerminalPane
              key={activeTerminalAddress}
              address={activeTerminalAddress}
              autoFocus={terminalAutoFocus}
            />
          </div>
        )}
      </div>
    </aside>
  )
}
