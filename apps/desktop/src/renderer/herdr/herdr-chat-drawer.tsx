/**
 * Resizable right inspector sidebar (`Changes` | `Commits` | `Files`) for `HerdrChatView`.
 * Owns shell-width observation, pointer drag with `localStorage` persistence, double-click
 * reset, keyboard resize, adaptive wide layout (`>= 580px` or maximized), one-click
 * maximize/restore, manual refresh, and cross-panel navigation between Change, Commit,
 * and Files panels without duplicating topbar tabs.
 */

import { Maximize2, Minimize2, RefreshCw, X } from 'lucide-react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import type {
  WorkspaceFileStatusCode,
  WorkspaceGitStatus,
  WorkspaceInspectorTarget,
} from '../../shared/workspace-inspector.ts'
import { ChangePanel } from '../inspector/change-panel.tsx'
import { CommitPanel } from '../inspector/commit-panel.tsx'
import { FilesPanel } from '../inspector/files-panel.tsx'
import { cn } from '../ui/cn.ts'
import { chatStyles as styles } from './herdr-chat-styles.ts'
import type { HerdrDrawerController } from './herdr-drawer-terminal-tabs.tsx'
import { formatHerdrDrawerMeta } from './herdr-inspector-state.ts'
import {
  clampHerdrDrawerWidth,
  HERDR_DRAWER_DEFAULT_WIDTH,
  HERDR_DRAWER_MIN_WIDTH,
  HERDR_DRAWER_WIDE_BREAKPOINT,
  type HerdrDrawerTab,
  loadHerdrDrawerWidth,
  maxHerdrDrawerWidth,
  saveHerdrDrawerWidth,
} from './view-helpers.ts'

const DRAWER_TITLES: Readonly<Record<HerdrDrawerTab, string>> = {
  change: 'Changes',
  commit: 'Commits',
  files: 'Files',
}

const DRAWER_ARIA_LABELS: Readonly<Record<HerdrDrawerTab, string>> = {
  change: 'Changes drawer',
  commit: 'Commits drawer',
  files: 'Files drawer',
}

type HerdrChatDrawerProps = {
  controller: HerdrDrawerController
  sidebarCollapsed?: boolean
  isMac?: boolean
  terminal: HerdrTerminal
  cwd: string
  branch?: string
  diffRevision: string
  gitStatus: WorkspaceGitStatus | null
  gitStatusMap: ReadonlyMap<string, WorkspaceFileStatusCode>
  onStatusChange: (address: string, status: WorkspaceGitStatus) => void
  onRefreshStatus: () => void
  onMentionFile?: (relPath: string) => void
  shellRef: RefObject<HTMLDivElement | null>
}

export function HerdrChatDrawer({
  controller,
  sidebarCollapsed = false,
  isMac = false,
  terminal,
  cwd,
  branch,
  diffRevision,
  gitStatus,
  gitStatusMap,
  onStatusChange,
  onRefreshStatus,
  onMentionFile,
  shellRef,
}: HerdrChatDrawerProps) {
  const {
    effectiveDrawer: drawer,
    isMaximized: maximized,
    openDrawer,
    toggleMaximize,
    closeDrawer,
  } = controller
  const [drawerWidth, setDrawerWidth] = useState(() => loadHerdrDrawerWidth())
  const [shellWidth, setShellWidth] = useState<number | undefined>(undefined)
  const [dragging, setDragging] = useState(false)
  const [refreshSeq, setRefreshSeq] = useState(0)
  const [changeInitialPath, setChangeInitialPath] = useState<
    string | undefined
  >()
  const [filesInitialPath, setFilesInitialPath] = useState<string | undefined>()
  const [commitInitialSha, setCommitInitialSha] = useState<string | undefined>()
  const [trackedAddress, setTrackedAddress] = useState(terminal.address)
  const activeAddressRef = useRef(terminal.address)
  activeAddressRef.current = terminal.address
  const dragCleanupRef = useRef<(() => void) | undefined>(undefined)

  if (trackedAddress !== terminal.address) {
    setTrackedAddress(terminal.address)
    setRefreshSeq(0)
    setChangeInitialPath(undefined)
    setFilesInitialPath(undefined)
    setCommitInitialSha(undefined)
  }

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

  const target = useMemo<WorkspaceInspectorTarget>(
    () => ({ kind: 'herdr', address: terminal.address }),
    [terminal.address],
  )

  const handleOpenFile = useCallback(
    (relPath: string) => {
      setFilesInitialPath(relPath)
      openDrawer('files')
    },
    [openDrawer],
  )

  const handleViewDiff = useCallback(
    (relPath: string) => {
      setChangeInitialPath(relPath)
      openDrawer('change')
    },
    [openDrawer],
  )

  const handleCommitted = useCallback(
    (committedAddress: string, sha: string) => {
      if (activeAddressRef.current !== committedAddress) return
      setCommitInitialSha(sha)
      setRefreshSeq((n) => n + 1)
      openDrawer('commit')
    },
    [openDrawer],
  )

  const handlePushed = useCallback(
    (pushedAddress: string) => {
      if (activeAddressRef.current !== pushedAddress) return
      onRefreshStatus()
    },
    [onRefreshStatus],
  )

  const handleRefresh = useCallback(() => {
    setRefreshSeq((n) => n + 1)
    onRefreshStatus()
  }, [onRefreshStatus])

  if (!drawer) return null

  const maxWidth = maxHerdrDrawerWidth(shellWidth)
  const minWidth = Math.min(HERDR_DRAWER_MIN_WIDTH, maxWidth)
  const effectiveDrawerWidth = clampHerdrDrawerWidth(drawerWidth, shellWidth)
  const isWide =
    maximized || effectiveDrawerWidth >= HERDR_DRAWER_WIDE_BREAKPOINT
  const panelRevision = `${diffRevision}:${refreshSeq}`
  const metaSummary = formatHerdrDrawerMeta(drawer, gitStatus, cwd, branch)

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
      data-drawer-tab={drawer}
      data-drawer-wide={isWide ? 'true' : 'false'}
      aria-label={DRAWER_ARIA_LABELS[drawer]}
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
        <div className={styles.drawerHeadLeft}>
          <h2 className={styles.drawerTitle}>{DRAWER_TITLES[drawer]}</h2>
          {metaSummary ? (
            <span className={styles.drawerMeta} title={metaSummary}>
              {metaSummary}
            </span>
          ) : null}
        </div>
        <div className={styles.drawerActions}>
          <button
            type="button"
            className={styles.drawerClose}
            aria-label="Refresh"
            title="Refresh"
            onMouseDown={(event) => event.preventDefault()}
            onClick={handleRefresh}
          >
            <RefreshCw size={13} aria-hidden="true" />
          </button>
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
            onMouseDown={(event) => event.preventDefault()}
            onClick={closeDrawer}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className={styles.drawerBody}>
        {drawer === 'change' ? (
          <ChangePanel
            key={terminal.address}
            target={target}
            revision={panelRevision}
            wide={isWide}
            initialPath={changeInitialPath}
            hasWorktree={false}
            onOpenFile={handleOpenFile}
            onStatusChange={(next) => onStatusChange(terminal.address, next)}
            onCommitted={(sha) => handleCommitted(terminal.address, sha)}
          />
        ) : drawer === 'commit' ? (
          <CommitPanel
            key={terminal.address}
            target={target}
            revision={panelRevision}
            wide={isWide}
            initialSha={commitInitialSha}
            onOpenFile={handleOpenFile}
            onPushed={() => handlePushed(terminal.address)}
          />
        ) : (
          <FilesPanel
            key={terminal.address}
            target={target}
            revision={panelRevision}
            wide={isWide}
            initialPath={filesInitialPath}
            gitStatusMap={gitStatusMap}
            onMentionFile={onMentionFile}
            onViewDiff={handleViewDiff}
          />
        )}
      </div>
    </aside>
  )
}
