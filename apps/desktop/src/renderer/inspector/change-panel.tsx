import { GitBranch, Minus, Plus, RefreshCw, RotateCcw, X } from 'lucide-react'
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
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { ConfirmDialog } from '../ui/confirm-dialog.tsx'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { vela } from '../vela.ts'
import {
  InspectorDetailHeader,
  InspectorDiffViewer,
} from './inspector-diff-viewer.tsx'
import {
  inspectorSplitClasses,
  inspectorStatusBadgeClass,
  inspectorTargetKey,
  splitRelPath,
  inspectorStyles as styles,
} from './inspector-styles.ts'

export interface ChangePanelProps {
  target: WorkspaceInspectorTarget
  revision: string
  wide: boolean
  hasWorktree?: boolean
  loadBranchDiff?: (options: SessionDiffOptions) => Promise<SessionDiff>
  onOpenFile?: (relPath: string) => void
  onStatusChange?: (status: WorkspaceGitStatus) => void
  onCommitted?: (sha: string) => void
}

function fileSelectionKey(file: Pick<WorkspaceChangedFile, 'path' | 'staged'>) {
  return `${file.staged ? 'staged' : 'working'}:${file.path}`
}

function FileStatSummary({
  additions,
  deletions,
  binary,
}: {
  additions: number | null
  deletions: number | null
  binary: boolean
}) {
  if (binary)
    return <span className={`${styles.stats} ${styles.statBin}`}>Bin</span>
  if (additions === null && deletions === null) return null
  return (
    <span className={styles.stats}>
      {additions !== null && additions > 0 ? (
        <span className={styles.statAdd}>+{additions}</span>
      ) : null}
      {deletions !== null && deletions > 0 ? (
        <span className={styles.statDel}>−{deletions}</span>
      ) : null}
    </span>
  )
}

function ChangedFileGroup({
  label,
  heading,
  actionLabel,
  files,
  selectedKey,
  busy,
  onBulkAction,
  onSelect,
  onStage,
  onUnstage,
  onDiscard,
}: {
  label: string
  heading: string
  actionLabel: string
  files: WorkspaceChangedFile[]
  selectedKey?: string
  busy: boolean
  onBulkAction: () => void
  onSelect: (key: string) => void
  onStage?: (path: string) => void
  onUnstage?: (path: string) => void
  onDiscard?: (
    file: WorkspaceChangedFile,
    trigger: HTMLButtonElement | null,
  ) => void
}) {
  if (files.length === 0) return null
  return (
    <section aria-label={label}>
      <div className={styles.sectionHeader}>
        <span>
          {heading} ({files.length})
        </span>
        <button
          type="button"
          className={styles.sectionAction}
          disabled={busy}
          onClick={onBulkAction}
        >
          {actionLabel}
        </button>
      </div>
      <ul className="m-0 list-none p-0">
        {files.map((file) => {
          const key = fileSelectionKey(file)
          const active = key === selectedKey
          const { name, dir } = splitRelPath(file.path)
          return (
            <li
              key={key}
              className={cn(styles.row, active && styles.rowActive)}
            >
              <button
                type="button"
                className={styles.rowBtn}
                aria-pressed={active}
                title={
                  file.origPath ? `${file.origPath} → ${file.path}` : file.path
                }
                onClick={() => onSelect(key)}
              >
                <span
                  className={inspectorStatusBadgeClass(file.status)}
                  title={`Status ${file.status}`}
                >
                  {file.status}
                </span>
                <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                  <span className={styles.fileName}>{name}</span>
                  {dir ? <span className={styles.fileDir}>{dir}</span> : null}
                </span>
                <FileStatSummary
                  additions={file.additions}
                  deletions={file.deletions}
                  binary={file.binary}
                />
              </button>
              <div
                className={cn(
                  styles.rowActions,
                  active && styles.rowActionsVisible,
                )}
              >
                {file.staged && onUnstage ? (
                  <button
                    type="button"
                    className={styles.rowActionBtn}
                    aria-label={`Unstage ${file.path}`}
                    title="Unstage"
                    disabled={busy}
                    onClick={() => onUnstage(file.path)}
                  >
                    <Minus size={12} aria-hidden="true" />
                  </button>
                ) : null}
                {!file.staged && onStage ? (
                  <button
                    type="button"
                    className={styles.rowActionBtn}
                    aria-label={`Stage ${file.path}`}
                    title="Stage"
                    disabled={busy}
                    onClick={() => onStage(file.path)}
                  >
                    <Plus size={12} aria-hidden="true" />
                  </button>
                ) : null}
                {!file.staged && onDiscard ? (
                  <button
                    type="button"
                    className={styles.rowActionDanger}
                    aria-label={`Discard ${file.path}`}
                    title="Discard changes"
                    disabled={busy}
                    onClick={(event) => onDiscard(file, event.currentTarget)}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function BranchDiffView({
  refreshKey,
  wide,
  loadBranchDiff,
  onOpenFile,
}: {
  refreshKey: string
  wide: boolean
  loadBranchDiff: (options: SessionDiffOptions) => Promise<SessionDiff>
  onOpenFile?: (relPath: string) => void
}) {
  const split = inspectorSplitClasses(wide)
  const loadRef = useRef(loadBranchDiff)
  loadRef.current = loadBranchDiff

  const [list, setList] = useState<{
    loading: boolean
    files: SessionDiff['files']
    error?: string
  }>({ loading: true, files: [] })
  const [selectedPath, setSelectedPath] = useState<string>()
  const [diff, setDiff] = useState<{
    loading: boolean
    patch?: WorkspaceDiffPatch | null
    error?: string
  }>({ loading: false })

  useEffect(() => {
    void refreshKey
    let active = true
    setList((prev) => ({
      loading: prev.files.length === 0,
      files: prev.files,
    }))
    void loadRef.current({ scope: 'branch' }).then(
      (res) => active && setList({ loading: false, files: res.files }),
      (err) =>
        active &&
        setList({ loading: false, files: [], error: errorMessage(err) }),
    )
    return () => {
      active = false
    }
  }, [refreshKey])

  const selected = useMemo(
    () =>
      list.files.find((item) => item.path === selectedPath) ?? list.files[0],
    [list.files, selectedPath],
  )

  useEffect(() => {
    void refreshKey
    if (!selected || selected.binary) {
      setDiff({ loading: false, patch: null })
      return
    }
    let active = true
    setDiff({ loading: true })
    void loadRef.current({ scope: 'branch', path: selected.path }).then(
      (res) => active && setDiff({ loading: false, patch: res.patch ?? null }),
      (err) => active && setDiff({ loading: false, error: errorMessage(err) }),
    )
    return () => {
      active = false
    }
  }, [refreshKey, selected])

  return (
    <div className={split.container} data-layout={split.layout}>
      <div className={split.listPane}>
        {list.error ? (
          <div className={styles.alert} role="alert">
            <span>{list.error}</span>
          </div>
        ) : list.loading ? (
          <div className={styles.emptyState} role="status">
            Loading branch diff…
          </div>
        ) : list.files.length === 0 ? (
          <div className={styles.emptyState}>No branch changes.</div>
        ) : (
          <ul
            className={`${styles.listScroll} m-0 list-none px-0`}
            aria-label="Branch changed files"
          >
            {list.files.map((item) => {
              const active = item.path === selected?.path
              const { name, dir } = splitRelPath(item.path)
              return (
                <li
                  key={item.path}
                  className={cn(styles.row, active && styles.rowActive)}
                >
                  <button
                    type="button"
                    className={styles.rowBtn}
                    aria-pressed={active}
                    title={item.path}
                    onClick={() => setSelectedPath(item.path)}
                  >
                    <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                      <span className={styles.fileName}>{name}</span>
                      {dir ? (
                        <span className={styles.fileDir}>{dir}</span>
                      ) : null}
                    </span>
                    <FileStatSummary
                      additions={item.additions}
                      deletions={item.deletions}
                      binary={item.binary}
                    />
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
      <InspectorDiffViewer
        patch={diff.patch}
        binary={selected?.binary}
        loading={diff.loading}
        error={diff.error}
        emptyLabel={
          selected ? 'Empty diff.' : 'Select a file to inspect its diff.'
        }
        header={
          selected ? (
            <InspectorDetailHeader
              path={selected.path}
              onOpenFile={onOpenFile}
            />
          ) : null
        }
      />
    </div>
  )
}

/** Shared Change panel for staging, unstaging, discarding, diffing, and committing workspace changes. */
export function ChangePanel({
  target,
  revision,
  wide,
  hasWorktree = false,
  loadBranchDiff,
  onOpenFile,
  onStatusChange,
  onCommitted,
}: ChangePanelProps) {
  const targetKey = inspectorTargetKey(target)
  const targetRef = useRef(target)
  targetRef.current = target
  const onStatusChangeRef = useRef(onStatusChange)
  onStatusChangeRef.current = onStatusChange
  const onCommittedRef = useRef(onCommitted)
  onCommittedRef.current = onCommitted

  const canShowBranch = Boolean(hasWorktree && loadBranchDiff)
  const [scope, setScope] = useState<'working' | 'branch'>('working')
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
  const [selectedKey, setSelectedKey] = useState<string>()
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

  const applyStatus = useCallback((next: WorkspaceGitStatus) => {
    hasStatusRef.current = true
    setStatus(next)
    setStatusError(next.error)
    setDiffNonce((n) => n + 1)
    onStatusChangeRef.current?.(next)
  }, [])

  useEffect(() => {
    void targetKey
    hasStatusRef.current = false
    setStatus(null)
    setSelectedKey(undefined)
    setPendingDiscard(null)
    setActionError(undefined)
    setDiffState({ loading: false, patch: null })
  }, [targetKey])

  useEffect(() => {
    void refreshKey
    if (effectiveScope !== 'working') return
    const seq = ++statusSeqRef.current
    if (!hasStatusRef.current) setLoadingStatus(true)
    void vela.workspaceInspector.gitStatus(targetRef.current).then(
      (result) => {
        if (seq !== statusSeqRef.current) return
        setLoadingStatus(false)
        applyStatus(result)
      },
      (cause) => {
        if (seq !== statusSeqRef.current) return
        setLoadingStatus(false)
        setStatusError(errorMessage(cause))
      },
    )
  }, [refreshKey, effectiveScope, applyStatus])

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
      setBusy(true)
      setActionError(undefined)
      try {
        const next = await task()
        statusSeqRef.current += 1
        setLoadingStatus(false)
        applyStatus(next)
      } catch (cause) {
        setActionError(errorMessage(cause))
      } finally {
        setBusy(false)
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

  const totalChanges = staged.length + unstaged.length
  const canCommit =
    Boolean(status?.isRepo) &&
    totalChanges > 0 &&
    commitMessage.trim().length > 0 &&
    !busy &&
    !committing

  const handleCommit = useCallback(async () => {
    const trimmed = commitMessage.trim()
    if (!trimmed || totalChanges === 0 || busy || committing) return
    setCommitting(true)
    setActionError(undefined)
    try {
      const result = await vela.workspaceInspector.commit(
        targetRef.current,
        trimmed,
        { stageAll: staged.length === 0 },
      )
      statusSeqRef.current += 1
      setCommitMessage('')
      setLoadingStatus(false)
      applyStatus(result.status)
      onCommittedRef.current?.(result.sha)
    } catch (cause) {
      setActionError(errorMessage(cause))
    } finally {
      setCommitting(false)
    }
  }, [
    commitMessage,
    totalChanges,
    busy,
    committing,
    staged.length,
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
    staged.length > 0
      ? `${staged.length} staged`
      : unstaged.length > 0
        ? `All ${unstaged.length} changes`
        : 'Working tree clean'

  return (
    <section className={styles.root} aria-label="Workspace changes">
      <div className={styles.toolbar}>
        <div className={styles.toolbarGroup}>
          {canShowBranch ? (
            <MacSegmented
              label="Diff scope"
              value={effectiveScope}
              onChange={setScope}
              options={[
                { value: 'working', label: 'Working' },
                { value: 'branch', label: 'Branch' },
              ]}
            />
          ) : (
            <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-ink">
              <GitBranch size={13} className="flex-none text-muted" />
              <span className="truncate font-mono text-[11.5px]">
                {status?.branch || 'Working changes'}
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
          aria-label="Refresh changes"
          title="Refresh changes"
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
            aria-label="Dismiss error"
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
        />
      ) : statusError && !status ? (
        <div className={styles.alert} role="alert">
          <span>{statusError}</span>
        </div>
      ) : loadingStatus && !status ? (
        <div className={styles.emptyState} role="status">
          Loading changes…
        </div>
      ) : status && !status.isRepo ? (
        <div className={styles.emptyState}>
          {status.error || 'Not a Git repository.'}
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
              <div className={styles.listScroll}>
                {totalChanges === 0 ? (
                  <div className={styles.emptyState}>
                    Working tree clean — no uncommitted changes.
                  </div>
                ) : (
                  <>
                    <ChangedFileGroup
                      label="Staged changes"
                      heading="Staged Changes"
                      actionLabel="Unstage all"
                      files={staged}
                      selectedKey={activeKey}
                      busy={busy}
                      onBulkAction={() => handleUnstage('all')}
                      onSelect={setSelectedKey}
                      onUnstage={(path) => handleUnstage([path])}
                    />
                    <ChangedFileGroup
                      label="Unstaged changes"
                      heading="Changes"
                      actionLabel="Stage all"
                      files={unstaged}
                      selectedKey={activeKey}
                      busy={busy}
                      onBulkAction={() => handleStage('all')}
                      onSelect={setSelectedKey}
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
              emptyLabel={
                selectedFile
                  ? 'Empty diff.'
                  : 'Select a file to inspect its diff.'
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
                            ? handleUnstage([selectedFile.path])
                            : handleStage([selectedFile.path])
                        }
                      >
                        {selectedFile.staged ? (
                          <Minus size={11} aria-hidden="true" />
                        ) : (
                          <Plus size={11} aria-hidden="true" />
                        )}
                        <span>{selectedFile.staged ? 'Unstage' : 'Stage'}</span>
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
              aria-label="Commit message"
              placeholder="Commit message…"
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
                Commit
              </Button>
            </div>
          </div>
        </>
      )}

      {pendingDiscard ? (
        <ConfirmDialog
          title="Discard changes"
          description={
            pendingDiscard.file.status === '?'
              ? `Delete untracked file "${pendingDiscard.file.path}"? This cannot be undone.`
              : `Discard all unstaged changes in "${pendingDiscard.file.path}"? This cannot be undone.`
          }
          trigger={pendingDiscard.trigger}
          onCancel={() => setPendingDiscard(null)}
          onConfirm={confirmDiscard}
        />
      ) : null}
    </section>
  )
}
