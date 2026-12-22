import { Minus, Plus, RotateCcw } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  WorkspaceChangedFile,
  WorkspaceDiffPatch,
} from '../../shared/workspace-inspector.ts'
import type { SessionDiff, SessionDiffOptions } from '../../shared/worktree.ts'
import { errorMessage } from '../errors.ts'
import { cn } from '../ui/cn.ts'
import {
  InspectorDetailHeader,
  InspectorDiffViewer,
} from './inspector-diff-viewer.tsx'
import {
  inspectorSplitClasses,
  inspectorStatusBadgeClass,
  splitRelPath,
  inspectorStyles as styles,
} from './inspector-styles.ts'

export function fileSelectionKey(
  file: Pick<WorkspaceChangedFile, 'path' | 'staged'>,
) {
  return `${file.staged ? 'staged' : 'working'}:${file.path}`
}

export function unstagePathsForFile(
  file: Pick<WorkspaceChangedFile, 'path' | 'origPath'>,
): string[] {
  return file.origPath && file.origPath !== file.path
    ? [file.origPath, file.path]
    : [file.path]
}

export function ChangedFileGroup({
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
  onUnstage?: (file: WorkspaceChangedFile) => void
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
                    onClick={() => onUnstage(file)}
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

export function BranchDiffView({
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
