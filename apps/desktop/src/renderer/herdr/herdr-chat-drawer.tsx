/**
 * Resizable right inspector sidebar (`Changes` | `Commits` | `Files`) for `HerdrChatView`.
 * Owns shell-width observation, pointer drag with `localStorage` persistence, double-click
 * reset, keyboard resize, adaptive wide layout (`>= 580px` or maximized), one-click
 * maximize/restore, manual refresh, and cross-panel navigation between Change, Commit,
 * and Files panels without duplicating topbar tabs.
 */

import { Maximize2, Minimize2, RefreshCw, X } from 'lucide-react'
import { AnimatePresence } from 'motion/react'
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import type {
  WorkspaceFileStatusCode,
  WorkspaceGitStatus,
  WorkspaceInspectorTarget,
} from '../../shared/workspace-inspector.ts'
import type { SessionDiff, SessionDiffOptions } from '../../shared/worktree.ts'
import { useSessionArtifactsContext } from '../artifacts/artifact-context.tsx'
import { ArtifactsPanel } from '../artifacts/artifacts-panel.tsx'
import {
  ResizableRightDrawer,
  useResizableRightDrawer,
} from '../components/resizable-right-drawer.tsx'
import { useI18n } from '../i18n.tsx'
import { ChangePanel } from '../inspector/change-panel.tsx'
import { CommitPanel } from '../inspector/commit-panel.tsx'
import type { DiffQuotePayload } from '../inspector/diff-quote.ts'
import { FilesPanel } from '../inspector/files-panel.tsx'
import { cn } from '../ui/cn.ts'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { showNotice } from '../ui/undo-bar.tsx'
import { vela } from '../vela.ts'
import { chatStyles as styles } from './herdr-chat-styles.ts'
import type { HerdrDrawerController } from './herdr-drawer-controller.ts'
import {
  HerdrDrawerWorktreeStrip,
  useHerdrWorktreeInspection,
} from './herdr-drawer-worktree.tsx'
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

function drawerTitle(drawer: HerdrDrawerTab, t: TranslateFn): string {
  switch (drawer) {
    case 'artifacts':
      return t('herdr.drawer.title.artifacts')
    case 'change':
      return t('herdr.drawer.title.change')
    case 'commit':
      return t('herdr.drawer.title.commit')
    case 'files':
      return t('herdr.drawer.title.files')
  }
}

function drawerAriaLabel(drawer: HerdrDrawerTab, t: TranslateFn): string {
  switch (drawer) {
    case 'artifacts':
      return t('herdr.drawer.aria.artifacts')
    case 'change':
      return t('herdr.drawer.aria.change')
    case 'commit':
      return t('herdr.drawer.aria.commit')
    case 'files':
      return t('herdr.drawer.aria.files')
  }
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
  onQuoteDiff?: (quote: DiffQuotePayload) => void
  requestedChangePath?: { path?: string; seq: number } | null
  requestedFilePath?: { path: string; seq: number } | null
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
  onQuoteDiff,
  requestedChangePath,
  requestedFilePath,
  shellRef,
}: HerdrChatDrawerProps) {
  const { t } = useI18n()
  const {
    effectiveDrawer: drawer,
    isMaximized: maximized,
    openDrawer,
    toggleMaximize,
    closeDrawer,
  } = controller

  useOverlayLayer({
    id: 'herdr-chat-drawer',
    kind: 'drawer',
    active: Boolean(drawer),
    blocksAppShortcuts: false,
    onDismiss: closeDrawer,
  })
  const [refreshSeq, setRefreshSeq] = useState(0)
  const [changeInitialPath, setChangeInitialPath] = useState<
    string | undefined
  >()
  const [filesInitialPath, setFilesInitialPath] = useState<string | undefined>()
  const [commitInitialSha, setCommitInitialSha] = useState<string | undefined>()
  const [trackedAddress, setTrackedAddress] = useState(terminal.address)
  const activeAddressRef = useRef(terminal.address)
  const prevDirtyCountRef = useRef<number | null>(null)
  activeAddressRef.current = terminal.address

  if (trackedAddress !== terminal.address) {
    setTrackedAddress(terminal.address)
    prevDirtyCountRef.current = null
    setRefreshSeq(0)
    setChangeInitialPath(undefined)
    setFilesInitialPath(undefined)
    setCommitInitialSha(undefined)
  }

  useEffect(() => {
    if (drawer !== 'files') setFilesInitialPath(undefined)
    if (drawer !== 'change') setChangeInitialPath(undefined)
    if (drawer !== 'commit') setCommitInitialSha(undefined)
  }, [drawer])

  useEffect(() => {
    if (!requestedChangePath) return
    setChangeInitialPath(requestedChangePath.path)
  }, [requestedChangePath])

  useEffect(() => {
    if (!requestedFilePath) return
    setFilesInitialPath(requestedFilePath.path)
  }, [requestedFilePath])

  const drawerResize = useResizableRightDrawer({
    containerRef: shellRef,
    active: Boolean(drawer),
    maximized,
    wideBreakpoint: HERDR_DRAWER_WIDE_BREAKPOINT,
    keyStep: 16,
    saveOnlyOnMove: true,
    loadWidth: () => ({ width: loadHerdrDrawerWidth(), error: null }),
    saveWidth: (width) => {
      saveHerdrDrawerWidth(width)
      return null
    },
    resolveWidth: (saved, containerWidth) =>
      clampHerdrDrawerWidth(
        saved ?? HERDR_DRAWER_DEFAULT_WIDTH,
        containerWidth,
      ),
    maxWidth: (containerWidth) => maxHerdrDrawerWidth(containerWidth),
    minWidth: (maxWidth) => Math.min(HERDR_DRAWER_MIN_WIDTH, maxWidth),
  })

  const target = useMemo<WorkspaceInspectorTarget>(
    () => ({ kind: 'herdr', address: terminal.address }),
    [terminal.address],
  )
  const worktreeInspection = useHerdrWorktreeInspection({
    enabled: Boolean(drawer && drawer !== 'artifacts'),
    machine: terminal.machine,
    cwd,
    diffRevision,
    refreshSeq,
  })
  const isWorktree = Boolean(worktreeInspection?.isWorktree)
  const worktreeBaseRef =
    worktreeInspection?.landedState.baseRef ??
    worktreeInspection?.defaultBranch ??
    undefined
  const loadBranchDiff = useMemo<
    ((options: SessionDiffOptions) => Promise<SessionDiff>) | undefined
  >(() => {
    const gitBranchDiff = vela?.workspaceInspector?.gitBranchDiff
    if (!isWorktree || !gitBranchDiff) return undefined
    return async (options) => {
      const res = await gitBranchDiff(target, {
        ...(worktreeBaseRef ? { baseRef: worktreeBaseRef } : {}),
        ...(options.path ? { path: options.path } : {}),
      })
      return {
        files: res.files.map((file) => ({
          path: file.path,
          untracked: file.status === '?',
          additions: file.additions,
          deletions: file.deletions,
          binary: file.binary,
        })),
        ...(res.patch ? { patch: res.patch } : {}),
      }
    }
  }, [isWorktree, target, worktreeBaseRef])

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

  const handleQuoteDiff = useCallback(
    (quote: DiffQuotePayload) => {
      if (!onQuoteDiff) return
      onQuoteDiff(quote)
      if (maximized) {
        showNotice({
          message: t('inspector.diff.quotedNotice', { ref: quote.reference }),
        })
      }
    },
    [onQuoteDiff, maximized, t],
  )
  const effectiveQuoteDiff = onQuoteDiff ? handleQuoteDiff : undefined

  const { isWide } = drawerResize
  const artifactsCtx = useSessionArtifactsContext()
  const panelRevision = `${diffRevision}:${refreshSeq}`
  const metaSummary = drawer
    ? formatHerdrDrawerMeta(drawer, gitStatus, cwd, branch, t)
    : ''

  return (
    <AnimatePresence initial={false}>
      {drawer ? (
        <ResizableRightDrawer
          key="herdr-drawer"
          animated
          className={cn(styles.drawer, maximized && styles.drawerMaximized)}
          width={maximized ? undefined : drawerResize.width}
          data-dragging={drawerResize.dragging ? 'true' : undefined}
          data-drawer-maximized={maximized ? 'true' : undefined}
          data-drawer-tab={drawer}
          data-drawer-wide={isWide ? 'true' : 'false'}
          aria-label={drawerAriaLabel(drawer, t)}
          resizerHidden={drawerResize.resizerHidden}
          resizerLabel={t('herdr.drawer.resizerLabel')}
          resizerClassName={styles.drawerResizer}
          resizerDraggingClassName={styles.drawerDragging}
          dragging={drawerResize.dragging}
          resizerProps={drawerResize.resizerProps}
        >
          {drawer === 'artifacts' ? (
            <ArtifactsPanel
              key={terminal.address}
              scope={artifactsCtx?.scope ?? `herdr:${terminal.address}`}
              artifacts={artifactsCtx?.artifacts ?? []}
              activeArtifactId={artifactsCtx?.activeArtifactId ?? null}
              onSelectArtifact={(id) => artifactsCtx?.selectArtifact(id)}
              onSendFeedback={artifactsCtx?.sendFeedbackToChat}
              maximized={maximized}
              sidebarCollapsed={sidebarCollapsed}
              isMac={isMac}
              onToggleMaximize={toggleMaximize}
              onClose={closeDrawer}
            />
          ) : (
            <>
              <div
                className={styles.drawerHead}
                data-maximized={maximized ? 'true' : undefined}
                data-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
                data-mac={isMac ? 'true' : undefined}
              >
                <div className={styles.drawerHeadLeft}>
                  <h2 className={styles.drawerTitle}>
                    {drawerTitle(drawer, t)}
                  </h2>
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
                    aria-label={t('common.action.refresh')}
                    title={t('common.action.refresh')}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={handleRefresh}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className={styles.drawerClose}
                    aria-label={
                      maximized
                        ? t('herdr.drawer.restoreSplitView')
                        : t('herdr.drawer.expandDrawer')
                    }
                    aria-pressed={maximized}
                    title={
                      maximized
                        ? t('herdr.drawer.restoreSplit')
                        : t('herdr.drawer.expand')
                    }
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
                    aria-label={t('herdr.drawer.close')}
                    title={t('herdr.drawer.close')}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={closeDrawer}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </div>
              </div>
              <HerdrDrawerWorktreeStrip inspection={worktreeInspection} />
              <div className={styles.drawerBody}>
                {drawer === 'change' ? (
                  <ChangePanel
                    key={terminal.address}
                    target={target}
                    revision={panelRevision}
                    wide={isWide}
                    initialPath={changeInitialPath}
                    hasWorktree={isWorktree}
                    loadBranchDiff={loadBranchDiff}
                    onOpenFile={handleOpenFile}
                    onQuoteDiff={effectiveQuoteDiff}
                    onStatusChange={(next) => {
                      onStatusChange(terminal.address, next)
                      const nextCount = next.files.length
                      if (
                        prevDirtyCountRef.current !== null &&
                        prevDirtyCountRef.current !== nextCount
                      ) {
                        setRefreshSeq((n) => n + 1)
                      }
                      prevDirtyCountRef.current = nextCount
                    }}
                    onCommitted={(sha) =>
                      handleCommitted(terminal.address, sha)
                    }
                  />
                ) : drawer === 'commit' ? (
                  <CommitPanel
                    key={terminal.address}
                    target={target}
                    revision={panelRevision}
                    wide={isWide}
                    initialSha={commitInitialSha}
                    onOpenFile={handleOpenFile}
                    onQuoteDiff={effectiveQuoteDiff}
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
            </>
          )}
        </ResizableRightDrawer>
      ) : null}
    </AnimatePresence>
  )
}
