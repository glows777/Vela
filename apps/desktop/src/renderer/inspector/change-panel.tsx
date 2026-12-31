import { GitBranch, Minus, Plus, RefreshCw, X } from 'lucide-react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type {
  WorkspaceChangedFile,
  WorkspaceDiffPatch,
  WorkspaceGitStatus,
  WorkspaceInspectorTarget,
} from '../../shared/workspace-inspector.ts'
import type { SessionDiff, SessionDiffOptions } from '../../shared/worktree.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { vela } from '../vela.ts'
import {
  BranchDiffView,
  ChangedFileGroup,
  fileSelectionKey,
  unstagePathsForFile,
} from './change-branch-diff.tsx'
import type { DiffQuotePayload } from './diff-quote.ts'
import {
  InspectorDetailHeader,
  InspectorDiffViewer,
} from './inspector-diff-viewer.tsx'
import {
  getChangePanelState,
  patchChangePanelState,
  touchInspectorScope,
  useScrollRestore,
} from './inspector-state-store.ts'
import {
  inspectorSplitClasses,
  inspectorTargetKey,
  inspectorStyles as styles,
} from './inspector-styles.ts'

/**
 * Decides whether a commit from `ChangePanel` should pass `stageAll: true`.
 * Preserves repository-wide staged selections when status rows are capped or truncated,
 * and fails closed (`false`) if status was truncated without a verified `stagedCount`.
 */
export function shouldStageAllOnCommit(
  status:
    | Pick<WorkspaceGitStatus, 'truncated' | 'stagedCount'>
    | null
    | undefined,
  visibleStagedCount: number,
): boolean {
  if (visibleStagedCount > 0) return false
  if (typeof status?.stagedCount === 'number') {
    return status.stagedCount === 0
  }
  if (status?.truncated) return false
  return true
}

export interface ChangePanelProps {
  target: WorkspaceInspectorTarget
  revision: string
  wide: boolean
  initialPath?: string
  hasWorktree?: boolean
  loadBranchDiff?: (options: SessionDiffOptions) => Promise<SessionDiff>
  onOpenFile?: (relPath: string) => void
  onQuoteDiff?: (quote: DiffQuotePayload) => void
  onStatusChange?: (status: WorkspaceGitStatus) => void
  onCommitted?: (sha: string) => void
}

/** Shared Change panel for staging, unstaging, discarding, diffing, and committing workspace changes. */
export function ChangePanel({
  target,
  revision,
  wide,
  initialPath,
  hasWorktree = false,
  loadBranchDiff,
  onOpenFile,
  onQuoteDiff,
  onStatusChange,
  onCommitted,
}: ChangePanelProps) {
  const { t } = useI18n()
  const targetKey = inspectorTargetKey(target)
  const targetRef = useRef(target)
  targetRef.current = target
  const activeTargetKeyRef = useRef(targetKey)
  activeTargetKeyRef.current = targetKey
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const onStatusChangeRef = useRef(onStatusChange)
  onStatusChangeRef.current = onStatusChange
  const onCommittedRef = useRef(onCommitted)
  onCommittedRef.current = onCommitted

  const canShowBranch = Boolean(hasWorktree && loadBranchDiff)
  const [initState] = useState(() => getChangePanelState(targetKey))
  const [scope, setScope] = useState<'working' | 'branch'>(
    initialPath ? 'working' : (initState?.scope ?? 'working'),
  )
  const effectiveScope = canShowBranch ? scope : 'working'
  const [refreshNonce, setRefreshNonce] = useState(0)
  const refreshKey = `${targetKey}:${revision}:${refreshNonce}`

  const [status, setStatus] = useState<WorkspaceGitStatus | null>(null)
  const [loadingStatus, setLoadingStatus] = useState(true)
  const [statusError, setStatusError] = useState<string>()
  const [actionError, setActionError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [committing, setCommitting] = useState(false)
  const [commitMessage, setCommitMessage] = useState('')
  const [selectedKey, setSelectedKey] = useState<string | undefined>(
    initialPath ? undefined : initState?.selectedKey,
  )
  const [diffNonce, setDiffNonce] = useState(0)
  const [pendingDiscard, setPendingDiscard] = useState<{
    file: WorkspaceChangedFile
    trigger: HTMLButtonElement | null
  } | null>(null)
  const [diffState, setDiffState] = useState<{
    loading: boolean
    patch?: WorkspaceDiffPatch | null
    error?: string
  }>({ loading: false })

  const statusSeqRef = useRef(0)
  const hasStatusRef = useRef(false)
  const appliedInitialKeyRef = useRef<string | undefined>(undefined)
  const initialPathRef = useRef(initialPath)
  initialPathRef.current = initialPath
  const prevTargetKeyRef = useRef(targetKey)
  const listScrollRef = useRef<HTMLDivElement | null>(null)
  const diffScrollRef = useRef<HTMLDivElement | null>(null)

  const selectFileKey = useCallback((key: string) => {
    setSelectedKey(key)
    patchChangePanelState(activeTargetKeyRef.current, {
      selectedKey: key,
      diffScrollTop: 0,
    })
  }, [])

  const changeScope = useCallback((next: 'working' | 'branch') => {
    setScope(next)
    patchChangePanelState(activeTargetKeyRef.current, { scope: next })
  }, [])

  const applyStatus = useCallback((next: WorkspaceGitStatus) => {
    hasStatusRef.current = true
    setStatus(next)
    setStatusError(next.error)
    setDiffNonce((n) => n + 1)
    onStatusChangeRef.current?.(next)
  }, [])

  useEffect(() => {
    if (prevTargetKeyRef.current === targetKey) {
      touchInspectorScope(targetKey)
      return
    }
    prevTargetKeyRef.current = targetKey
    const saved = getChangePanelState(targetKey)
    touchInspectorScope(targetKey)
    statusSeqRef.current += 1
    hasStatusRef.current = false
    appliedInitialKeyRef.current = undefined
    setScope(initialPathRef.current ? 'working' : (saved?.scope ?? 'working'))
    setStatus(null)
    setStatusError(undefined)
    setBusy(false)
    setCommitting(false)
    setCommitMessage('')
    setSelectedKey(initialPathRef.current ? undefined : saved?.selectedKey)
    setPendingDiscard(null)
    setActionError(undefined)
    setDiffState({ loading: false, patch: null })
  }, [targetKey])

  useEffect(() => {
    if (!initialPath) {
      appliedInitialKeyRef.current = undefined
      return
    }
    const key = `${targetKey}:${initialPath}`
    if (appliedInitialKeyRef.current === key) return
    setScope('working')
    patchChangePanelState(activeTargetKeyRef.current, { scope: 'working' })
    if (!status) return
    appliedInitialKeyRef.current = key
    const match =
      status.files.find((f) => !f.staged && f.path === initialPath) ??
      status.files.find((f) => f.path === initialPath)
    if (match) selectFileKey(fileSelectionKey(match))
  }, [targetKey, initialPath, status, selectFileKey])

  useEffect(() => {
    void refreshKey
    if (effectiveScope !== 'working') return
    const runTargetKey = targetKey
    const seq = ++statusSeqRef.current
    if (!hasStatusRef.current) setLoadingStatus(true)
    void vela.workspaceInspector.gitStatus(targetRef.current).then(
      (result) => {
        if (
          !mountedRef.current ||
          activeTargetKeyRef.current !== runTargetKey ||
          seq !== statusSeqRef.current
        ) {
          return
        }
        setLoadingStatus(false)
        applyStatus(result)
      },
      (cause) => {
        if (
          !mountedRef.current ||
          activeTargetKeyRef.current !== runTargetKey ||
          seq !== statusSeqRef.current
        ) {
          return
        }
        setLoadingStatus(false)
        setStatusError(errorMessage(cause))
      },
    )
    return () => {
      statusSeqRef.current += 1
    }
  }, [refreshKey, targetKey, effectiveScope, applyStatus])

  const staged = useMemo(
    () => (status?.files ?? []).filter((file) => file.staged),
    [status],
  )
  const unstaged = useMemo(
    () => (status?.files ?? []).filter((file) => !file.staged),
    [status],
  )
  const selectedFile = useMemo(() => {
    const ordered = [...staged, ...unstaged]
    return (
      ordered.find((file) => fileSelectionKey(file) === selectedKey) ??
      ordered[0]
    )
  }, [staged, unstaged, selectedKey])

  const selectedFilePath = selectedFile?.path
  const selectedFileOrigPath = selectedFile?.origPath
  const selectedFileStaged = selectedFile?.staged ?? false
  const selectedFileUntracked = selectedFile?.status === '?'
  const selectedFileBinary = selectedFile?.binary ?? false
  const diffLoadKey = `${targetKey}:${diffNonce}`

  useEffect(() => {
    void diffLoadKey
    if (
      effectiveScope !== 'working' ||
      !selectedFilePath ||
      selectedFileBinary
    ) {
      setDiffState({ loading: false, patch: null })
      return
    }
    let active = true
    setDiffState({ loading: true })
    void vela.workspaceInspector
      .gitDiff(targetRef.current, {
        path: selectedFilePath,
        ...(selectedFileOrigPath ? { origPath: selectedFileOrigPath } : {}),
        staged: selectedFileStaged,
        untracked: selectedFileUntracked,
      })
      .then(
        (patch) => active && setDiffState({ loading: false, patch }),
        (cause) =>
          active &&
          setDiffState({ loading: false, error: errorMessage(cause) }),
      )
    return () => {
      active = false
    }
  }, [
    diffLoadKey,
    effectiveScope,
    selectedFilePath,
    selectedFileOrigPath,
    selectedFileStaged,
    selectedFileUntracked,
    selectedFileBinary,
  ])

  const runMutation = useCallback(
    async (task: () => Promise<WorkspaceGitStatus>) => {
      const runTargetKey = activeTargetKeyRef.current
      setBusy(true)
      setActionError(undefined)
      try {
        const next = await task()
        if (
          !mountedRef.current ||
          activeTargetKeyRef.current !== runTargetKey
        ) {
          return
        }
        statusSeqRef.current += 1
        setLoadingStatus(false)
        applyStatus(next)
      } catch (cause) {
        if (
          !mountedRef.current ||
          activeTargetKeyRef.current !== runTargetKey
        ) {
          return
        }
        setActionError(errorMessage(cause))
      } finally {
        if (mountedRef.current && activeTargetKeyRef.current === runTargetKey) {
          setBusy(false)
        }
      }
    },
    [applyStatus],
  )

  const handleStage = useCallback(
    (paths: string[] | 'all') =>
      void runMutation(() =>
        vela.workspaceInspector.stage(targetRef.current, paths),
      ),
    [runMutation],
  )
  const handleUnstage = useCallback(
    (paths: string[] | 'all') =>
      void runMutation(() =>
        vela.workspaceInspector.unstage(targetRef.current, paths),
      ),
    [runMutation],
  )
  const confirmDiscard = useCallback(() => {
    const file = pendingDiscard?.file
    setPendingDiscard(null)
    if (!file) return
    void runMutation(() =>
      vela.workspaceInspector.discard(
        targetRef.current,
        file.path,
        file.status === '?',
      ),
    )
  }, [pendingDiscard, runMutation])

  const knownStagedCount = status?.stagedCount
  const effectiveStagedCount = knownStagedCount ?? staged.length
  const stageAllOnCommit = shouldStageAllOnCommit(status, staged.length)
  const totalChanges = Math.max(
    staged.length + unstaged.length,
    effectiveStagedCount,
    status?.totalFiles ?? 0,
  )
  const canCommit =
    Boolean(status?.isRepo) &&
    totalChanges > 0 &&
    commitMessage.trim().length > 0 &&
    !busy &&
    !committing

  const handleCommit = useCallback(async () => {
    const trimmed = commitMessage.trim()
    if (!trimmed || totalChanges === 0 || busy || committing) return
    const runTargetKey = activeTargetKeyRef.current
    setCommitting(true)
    setActionError(undefined)
    try {
      const result = await vela.workspaceInspector.commit(
        targetRef.current,
        trimmed,
        { stageAll: stageAllOnCommit },
      )
      if (!mountedRef.current || activeTargetKeyRef.current !== runTargetKey) {
        return
      }
      statusSeqRef.current += 1
      setCommitMessage('')
      setLoadingStatus(false)
      applyStatus(result.status)
      onCommittedRef.current?.(result.sha)
    } catch (cause) {
      if (!mountedRef.current || activeTargetKeyRef.current !== runTargetKey) {
        return
      }
      setActionError(errorMessage(cause))
    } finally {
      if (mountedRef.current && activeTargetKeyRef.current === runTargetKey) {
        setCommitting(false)
      }
    }
  }, [
    commitMessage,
    totalChanges,
    busy,
    committing,
    stageAllOnCommit,
    applyStatus,
  ])

  const onComposerKeyDown = (
    event: ReactKeyboardEvent<HTMLTextAreaElement>,
  ) => {
    if (
      (event.metaKey || event.ctrlKey) &&
      event.key === 'Enter' &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault()
      void handleCommit()
    }
  }

  const split = inspectorSplitClasses(wide)
  const activeKey = selectedFile ? fileSelectionKey(selectedFile) : undefined
  const commitHint =
    effectiveStagedCount > 0
      ? t('inspector.change.hintStaged', { count: effectiveStagedCount })
      : stageAllOnCommit && totalChanges > 0
        ? t('inspector.change.hintAllChanges', {
            count: status?.totalFiles ?? unstaged.length,
          })
        : totalChanges > 0
          ? t('inspector.change.hintStaged', { count: staged.length })
          : t('inspector.change.hintClean')

  const handleListScroll = useScrollRestore({
    elementRef: listScrollRef,
    restoreKey: `${targetKey}:list`,
    ready:
      effectiveScope === 'working' && Boolean(status?.isRepo) && !loadingStatus,
    getSavedScrollTop: () => getChangePanelState(targetKey)?.listScrollTop ?? 0,
    onSaveScrollTop: (listScrollTop) =>
      patchChangePanelState(targetKey, { listScrollTop }),
  })

  const handleDiffScroll = useScrollRestore({
    elementRef: diffScrollRef,
    restoreKey: `${targetKey}:diff:${activeKey ?? ''}`,
    ready: Boolean(
      effectiveScope === 'working' &&
        activeKey &&
        !diffState.loading &&
        diffState.patch &&
        !diffState.patch.binary &&
        diffState.patch.path === selectedFilePath,
    ),
    getSavedScrollTop: () => {
      const saved = getChangePanelState(targetKey)
      return activeKey && saved?.selectedKey === activeKey
        ? saved.diffScrollTop
        : 0
    },
    onSaveScrollTop: (diffScrollTop) => {
      if (activeKey) {
        patchChangePanelState(targetKey, {
          selectedKey: activeKey,
          diffScrollTop,
        })
      }
    },
  })

  return (
    <section
      className={styles.root}
      aria-label={t('inspector.change.ariaLabel')}
    >
      <div className={styles.toolbar}>
        <div className={styles.toolbarGroup}>
          {canShowBranch ? (
            <MacSegmented
              label={t('inspector.change.scopeAria')}
              value={effectiveScope}
              onChange={changeScope}
              options={[
                { value: 'working', label: t('inspector.change.scopeWorking') },
                { value: 'branch', label: t('inspector.change.scopeBranch') },
              ]}
            />
          ) : (
            <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-ink">
              <GitBranch size={13} className="flex-none text-muted" />
              <span className="truncate font-mono text-[11.5px]">
                {status?.branch || t('inspector.change.workingChanges')}
              </span>
            </span>
          )}
          {effectiveScope === 'working' &&
          status?.isRepo &&
          (status.totalAdditions > 0 || status.totalDeletions > 0) ? (
            <span className={styles.stats}>
              <span className={styles.statAdd}>+{status.totalAdditions}</span>
              <span className={styles.statDel}>−{status.totalDeletions}</span>
            </span>
          ) : null}
        </div>
        <button
          type="button"
          className={styles.iconBtn}
          aria-label={t('inspector.change.refresh')}
          title={t('inspector.change.refresh')}
          disabled={busy}
          onClick={() => setRefreshNonce((n) => n + 1)}
        >
          <RefreshCw size={13} aria-hidden="true" />
        </button>
      </div>

      {actionError ? (
        <div className={styles.alert} role="alert">
          <span className="min-w-0 flex-1">{actionError}</span>
          <button
            type="button"
            className={styles.rowActionDanger}
            aria-label={t('inspector.dismissError')}
            onClick={() => setActionError(undefined)}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {effectiveScope === 'branch' && loadBranchDiff ? (
        <BranchDiffView
          refreshKey={refreshKey}
          wide={wide}
          loadBranchDiff={loadBranchDiff}
          onOpenFile={onOpenFile}
          onQuoteDiff={onQuoteDiff}
        />
      ) : statusError && !status ? (
        <div className={styles.alert} role="alert">
          <span>{statusError}</span>
        </div>
      ) : loadingStatus && !status ? (
        <div className={styles.emptyState} role="status">
          {t('inspector.change.loading')}
        </div>
      ) : status && !status.isRepo ? (
        <div className={styles.emptyState}>
          {status.error || t('inspector.notGitRepo')}
        </div>
      ) : (
        <>
          {statusError ? (
            <div className={styles.alert} role="alert">
              <span>{statusError}</span>
            </div>
          ) : null}
          <div className={split.container} data-layout={split.layout}>
            <div className={split.listPane}>
              <div
                ref={listScrollRef}
                onScroll={handleListScroll}
                className={styles.listScroll}
              >
                {totalChanges === 0 ? (
                  <div className={styles.emptyState}>
                    {t('inspector.change.clean')}
                  </div>
                ) : (
                  <>
                    {status?.truncated ? (
                      <div
                        className="border-b border-hairline bg-group/60 px-2.5 py-1.5 text-[11px] text-subtle"
                        role="status"
                        data-status-truncated="true"
                      >
                        {t('inspector.change.showingFirstFiles', {
                          shown: status.files.length,
                          total: status.totalFiles ?? status.files.length,
                        })}
                      </div>
                    ) : null}
                    <ChangedFileGroup
                      label={t('inspector.change.stagedAria')}
                      heading={t('inspector.change.stagedHeading')}
                      actionLabel={t('inspector.change.unstageAll')}
                      files={staged}
                      selectedKey={activeKey}
                      busy={busy}
                      onBulkAction={() => handleUnstage('all')}
                      onSelect={selectFileKey}
                      onUnstage={(file) =>
                        handleUnstage(unstagePathsForFile(file))
                      }
                    />
                    <ChangedFileGroup
                      label={t('inspector.change.unstagedAria')}
                      heading={t('inspector.change.unstagedHeading')}
                      actionLabel={t('inspector.change.stageAll')}
                      files={unstaged}
                      selectedKey={activeKey}
                      busy={busy}
                      onBulkAction={() => handleStage('all')}
                      onSelect={selectFileKey}
                      onStage={(path) => handleStage([path])}
                      onDiscard={(file, trigger) =>
                        setPendingDiscard({ file, trigger })
                      }
                    />
                  </>
                )}
              </div>
            </div>

            <InspectorDiffViewer
              patch={diffState.patch}
              binary={selectedFile?.binary}
              loading={diffState.loading}
              error={diffState.error}
              scrollRef={diffScrollRef}
              onScroll={handleDiffScroll}
              onQuoteDiff={onQuoteDiff}
              emptyLabel={
                selectedFile
                  ? t('inspector.diff.emptyShort')
                  : t('inspector.diff.selectFile')
              }
              header={
                selectedFile ? (
                  <InspectorDetailHeader
                    path={selectedFile.path}
                    onOpenFile={onOpenFile}
                    actions={
                      <button
                        type="button"
                        className={styles.chipBtn}
                        disabled={busy}
                        onClick={() =>
                          selectedFile.staged
                            ? handleUnstage(unstagePathsForFile(selectedFile))
                            : handleStage([selectedFile.path])
                        }
                      >
                        {selectedFile.staged ? (
                          <Minus size={11} aria-hidden="true" />
                        ) : (
                          <Plus size={11} aria-hidden="true" />
                        )}
                        <span>
                          {selectedFile.staged
                            ? t('inspector.change.unstage')
                            : t('inspector.change.stage')}
                        </span>
                      </button>
                    }
                  />
                ) : null
              }
            />
          </div>

          <div className={styles.composer}>
            <textarea
              className={styles.textarea}
              aria-label={t('inspector.change.commitMessageAria')}
              placeholder={t('inspector.change.commitMessagePlaceholder')}
              value={commitMessage}
              disabled={committing}
              onChange={(event) => setCommitMessage(event.target.value)}
              onKeyDown={onComposerKeyDown}
            />
            <div className={styles.composerFoot}>
              <span className={styles.composerHint}>{commitHint}</span>
              <Button
                variant="primary"
                size="sm"
                loading={committing}
                disabled={!canCommit}
                onClick={() => void handleCommit()}
              >
                {t('inspector.change.commitButton')}
              </Button>
            </div>
          </div>
        </>
      )}

      {pendingDiscard ? (
        <ConfirmDialog
          title={t('inspector.change.discardTitle')}
          description={
            pendingDiscard.file.status === '?'
              ? t('inspector.change.discardUntrackedDesc', {
                  path: pendingDiscard.file.path,
                })
              : t('inspector.change.discardTrackedDesc', {
                  path: pendingDiscard.file.path,
                })
          }
          trigger={pendingDiscard.trigger}
          onCancel={() => setPendingDiscard(null)}
          onConfirm={confirmDiscard}
        />
      ) : null}
    </section>
  )
}
