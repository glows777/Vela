import {
  ChevronDown,
  ChevronRight,
  FileDiff,
  File as FileIcon,
  Folder,
  FolderOpen,
  Search,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { detectFilesPreviewKind } from '../../shared/artifacts.ts'
import type {
  WorkspaceFileEntry,
  WorkspaceFilePreview,
  WorkspaceFileStatusCode,
  WorkspaceInspectorTarget,
} from '../../shared/workspace-inspector.ts'
import { FilesRichPreview } from '../artifacts/files-rich-preview.tsx'
import { tokenizeCode } from '../components/code-highlight.ts'
import { errorMessage } from '../errors.ts'
import { cn } from '../ui/cn.ts'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { vela } from '../vela.ts'
import {
  ancestorDirs,
  dirHasDirtyDescendant,
  formatByteSize,
  languageFromPath,
  sortEntries,
  splitTokensIntoLines,
} from './files-helpers.ts'
import { InspectorDetailHeader } from './inspector-diff-viewer.tsx'
import {
  inspectorSplitClasses,
  inspectorStatusBadgeClass,
  inspectorTargetKey,
  SYNTAX_TOKEN_CLASS,
  splitRelPath,
  inspectorStyles as styles,
} from './inspector-styles.ts'

export interface FilesPanelProps {
  target: WorkspaceInspectorTarget
  revision: string
  wide: boolean
  initialPath?: string
  gitStatusMap?: ReadonlyMap<string, WorkspaceFileStatusCode>
  onMentionFile?: (relPath: string) => void
  onViewDiff?: (relPath: string) => void
}

const SEARCH_DEBOUNCE_MS = 150

function FlatFileRow({
  path,
  kind,
  active,
  statusCode,
  onClick,
}: {
  path: string
  kind: 'dir' | 'file'
  active: boolean
  statusCode?: WorkspaceFileStatusCode
  onClick: () => void
}) {
  const { name, dir } = splitRelPath(path)
  return (
    <li className={cn(styles.row, active && styles.rowActive)}>
      <button
        type="button"
        className={styles.rowBtn}
        aria-pressed={active}
        title={path}
        onClick={onClick}
      >
        {kind === 'dir' ? (
          <Folder
            size={12}
            className="flex-none text-muted"
            aria-hidden="true"
          />
        ) : (
          <FileIcon
            size={12}
            className="flex-none text-subtle"
            aria-hidden="true"
          />
        )}
        <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
          <span className={styles.fileName}>{name}</span>
          {dir ? <span className={styles.fileDir}>{dir}</span> : null}
        </span>
        {statusCode ? (
          <span
            className={inspectorStatusBadgeClass(statusCode)}
            title={`Git status ${statusCode}`}
          >
            {statusCode}
          </span>
        ) : null}
      </button>
    </li>
  )
}

/** Shared Files explorer & syntax-highlighted preview panel. */
export function FilesPanel({
  target,
  revision,
  wide,
  initialPath,
  gitStatusMap,
  onMentionFile,
  onViewDiff,
}: FilesPanelProps) {
  const targetKey = inspectorTargetKey(target)
  const targetRef = useRef(target)
  targetRef.current = target

  const [query, setQuery] = useState('')
  const [dirtyOnly, setDirtyOnly] = useState(false)
  const [rootName, setRootName] = useState('')
  const [expandedDirs, setExpandedDirs] = useState<ReadonlySet<string>>(
    () => new Set(initialPath ? ancestorDirs(initialPath) : []),
  )
  const [dirEntries, setDirEntries] = useState<
    Record<string, WorkspaceFileEntry[]>
  >({})
  const [loadingDirs, setLoadingDirs] = useState<ReadonlySet<string>>(
    () => new Set(['']),
  )
  const [dirErrors, setDirErrors] = useState<Record<string, string>>({})
  const [rootTruncated, setRootTruncated] = useState(false)

  const [searchState, setSearchState] = useState<{
    loading: boolean
    entries: WorkspaceFileEntry[]
    truncated: boolean
    error?: string
  }>({ loading: false, entries: [], truncated: false })

  const [selectedPath, setSelectedPath] = useState<string | undefined>(
    initialPath,
  )
  const [fileViewMode, setFileViewMode] = useState<'preview' | 'code'>(
    'preview',
  )
  const [trackedSelectedPath, setTrackedSelectedPath] = useState<
    string | undefined
  >(initialPath)
  if (trackedSelectedPath !== selectedPath) {
    setTrackedSelectedPath(selectedPath)
    setFileViewMode('preview')
  }
  const [previewState, setPreviewState] = useState<{
    loading: boolean
    preview?: WorkspaceFilePreview | null
    error?: string
  }>({ loading: false })

  const [copiedPath, setCopiedPath] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const expandedDirsRef = useRef(expandedDirs)
  expandedDirsRef.current = expandedDirs
  const treeGenRef = useRef(0)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const loadDirectory = useCallback((dir: string, gen: number) => {
    setLoadingDirs((prev) => new Set(prev).add(dir))
    setDirErrors((prev) => {
      if (!(dir in prev)) return prev
      const next = { ...prev }
      delete next[dir]
      return next
    })
    void vela.workspaceInspector
      .listDir(targetRef.current, dir || undefined)
      .then(
        (listing) => {
          if (gen !== treeGenRef.current) return
          if (dir === '') {
            setRootName(listing.rootName)
            setRootTruncated(listing.truncated)
          }
          setDirEntries((prev) => ({
            ...prev,
            [dir]: sortEntries(listing.entries),
          }))
          setLoadingDirs((prev) => {
            const next = new Set(prev)
            next.delete(dir)
            return next
          })
        },
        (cause) => {
          if (gen !== treeGenRef.current) return
          setDirErrors((prev) => ({ ...prev, [dir]: errorMessage(cause) }))
          setLoadingDirs((prev) => {
            const next = new Set(prev)
            next.delete(dir)
            return next
          })
        },
      )
  }, [])

  const initialPathRef = useRef(initialPath)
  const prevInitialPathRef = useRef(initialPath)
  initialPathRef.current = initialPath

  useEffect(() => {
    void targetKey
    const nextPath = initialPathRef.current
    const nextExpanded = new Set(nextPath ? ancestorDirs(nextPath) : [])
    expandedDirsRef.current = nextExpanded
    setQuery('')
    setDirtyOnly(false)
    setSelectedPath(nextPath)
    setExpandedDirs(nextExpanded)
    setRootName('')
    setRootTruncated(false)
    setLoadingDirs(new Set())
    setDirEntries({})
    setDirErrors({})
    setPreviewState({ loading: false, preview: null })
  }, [targetKey])

  useEffect(() => {
    void targetKey
    void revision
    const gen = ++treeGenRef.current
    setDirErrors({})
    loadDirectory('', gen)
    for (const dir of expandedDirsRef.current) loadDirectory(dir, gen)
  }, [targetKey, revision, loadDirectory])

  useEffect(() => {
    if (prevInitialPathRef.current === initialPath) return
    prevInitialPathRef.current = initialPath
    if (!initialPath) return
    setSelectedPath(initialPath)
    const dirs = ancestorDirs(initialPath)
    if (dirs.length === 0) return
    const gen = treeGenRef.current
    const missing = dirs.filter((dir) => !expandedDirsRef.current.has(dir))
    setExpandedDirs((prev) => {
      const next = new Set(prev)
      for (const dir of dirs) next.add(dir)
      return next
    })
    for (const dir of missing) loadDirectory(dir, gen)
  }, [initialPath, loadDirectory])

  const trimmedQuery = query.trim()

  useEffect(() => {
    void targetKey
    void revision
    if (!trimmedQuery || dirtyOnly) {
      setSearchState({ loading: false, entries: [], truncated: false })
      return
    }
    let active = true
    setSearchState((prev) => ({ ...prev, loading: true, error: undefined }))
    const timer = setTimeout(() => {
      void vela.workspaceInspector
        .searchFiles(targetRef.current, trimmedQuery)
        .then(
          (result) => {
            if (!active) return
            if (result.rootName) setRootName(result.rootName)
            setSearchState({
              loading: false,
              entries: result.entries,
              truncated: result.truncated,
            })
          },
          (cause) => {
            if (!active) return
            setSearchState({
              loading: false,
              entries: [],
              truncated: false,
              error: errorMessage(cause),
            })
          },
        )
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [targetKey, revision, trimmedQuery, dirtyOnly])

  useEffect(() => {
    void targetKey
    void revision
    if (!selectedPath) {
      setPreviewState({ loading: false, preview: null })
      return
    }
    let active = true
    setPreviewState({ loading: true })
    void vela.workspaceInspector.readFile(targetRef.current, selectedPath).then(
      (preview) => {
        if (active) setPreviewState({ loading: false, preview })
      },
      (cause) => {
        if (active)
          setPreviewState({ loading: false, error: errorMessage(cause) })
      },
    )
    return () => {
      active = false
    }
  }, [targetKey, revision, selectedPath])

  const toggleDir = (dirPath: string) => {
    const isExpanded = expandedDirs.has(dirPath)
    setExpandedDirs((prev) => {
      const next = new Set(prev)
      if (isExpanded) next.delete(dirPath)
      else next.add(dirPath)
      return next
    })
    if (!isExpanded && !(dirPath in dirEntries)) {
      loadDirectory(dirPath, treeGenRef.current)
    }
  }

  const dirtyEntries = useMemo(() => {
    if (!dirtyOnly || !gitStatusMap) return []
    const needle = trimmedQuery.toLowerCase()
    const items: Array<{ path: string; status: WorkspaceFileStatusCode }> = []
    for (const [path, status] of gitStatusMap.entries()) {
      if (!needle || path.toLowerCase().includes(needle)) {
        items.push({ path, status })
      }
    }
    return items.sort((a, b) => a.path.localeCompare(b.path))
  }, [dirtyOnly, gitStatusMap, trimmedQuery])

  const highlightedLines = useMemo(() => {
    const preview = previewState.preview
    if (!preview || preview.binary) return []
    const tokens = tokenizeCode(preview.content, languageFromPath(preview.path))
    return splitTokensIntoLines(tokens)
  }, [previewState.preview])

  const handleCopyPath = async (relPath: string) => {
    try {
      await vela.copyMessageCode(relPath)
      setCopiedPath(true)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => setCopiedPath(false), 1600)
    } catch (cause) {
      setPreviewState((prev) => ({ ...prev, error: errorMessage(cause) }))
    }
  }

  const renderTree = (dir: string, depth: number) => {
    const entries = dirEntries[dir]
    const error = dirErrors[dir]
    if (error) {
      return (
        <div className={styles.alert} role="alert">
          <span>{error}</span>
        </div>
      )
    }
    if (!entries) {
      return loadingDirs.has(dir) ? (
        <div
          className="px-3 py-1.5 text-[11px] text-subtle"
          style={{ paddingLeft: `${12 + depth * 14}px` }}
          role="status"
        >
          Loading…
        </div>
      ) : null
    }
    if (entries.length === 0 && depth === 0) {
      return <div className={styles.emptyState}>Empty workspace.</div>
    }
    return (
      <ul
        className="m-0 list-none p-0"
        aria-label={depth === 0 ? 'Workspace files' : undefined}
      >
        {entries.map((entry) => {
          if (entry.kind === 'dir') {
            const expanded = expandedDirs.has(entry.path)
            const hasDirty = dirHasDirtyDescendant(entry.path, gitStatusMap)
            return (
              <li key={entry.path}>
                <div className={styles.row}>
                  <button
                    type="button"
                    className={styles.rowBtn}
                    style={{ paddingLeft: `${8 + depth * 14}px` }}
                    aria-expanded={expanded}
                    title={entry.path}
                    onClick={() => toggleDir(entry.path)}
                  >
                    {expanded ? (
                      <ChevronDown
                        size={12}
                        className="flex-none text-subtle"
                        aria-hidden="true"
                      />
                    ) : (
                      <ChevronRight
                        size={12}
                        className="flex-none text-subtle"
                        aria-hidden="true"
                      />
                    )}
                    {expanded ? (
                      <FolderOpen
                        size={13}
                        className="flex-none text-teal"
                        aria-hidden="true"
                      />
                    ) : (
                      <Folder
                        size={13}
                        className="flex-none text-muted"
                        aria-hidden="true"
                      />
                    )}
                    <span className={styles.fileName}>{entry.name}</span>
                    {hasDirty ? (
                      <span
                        className="ml-auto size-1.5 flex-none rounded-[var(--vela-radius-round)] bg-live-dot"
                        title="Contains modified files"
                      />
                    ) : null}
                  </button>
                </div>
                {expanded ? renderTree(entry.path, depth + 1) : null}
              </li>
            )
          }

          const active = entry.path === selectedPath
          const statusCode = gitStatusMap?.get(entry.path)
          return (
            <li
              key={entry.path}
              className={cn(styles.row, active && styles.rowActive)}
            >
              <button
                type="button"
                className={styles.rowBtn}
                style={{ paddingLeft: `${22 + depth * 14}px` }}
                aria-pressed={active}
                title={entry.path}
                onClick={() => setSelectedPath(entry.path)}
              >
                <FileIcon
                  size={12}
                  className="flex-none text-subtle"
                  aria-hidden="true"
                />
                <span className={cn(styles.fileName, 'flex-1')}>
                  {entry.name}
                </span>
                {statusCode ? (
                  <span
                    className={inspectorStatusBadgeClass(statusCode)}
                    title={`Git status ${statusCode}`}
                  >
                    {statusCode}
                  </span>
                ) : null}
              </button>
            </li>
          )
        })}
      </ul>
    )
  }

  const split = inspectorSplitClasses(wide)
  const selectedStatus = selectedPath
    ? gitStatusMap?.get(selectedPath)
    : undefined
  const previewKind = selectedPath ? detectFilesPreviewKind(selectedPath) : null
  const showRichPreview = previewKind !== null && fileViewMode === 'preview'
  const dirtyCount = gitStatusMap?.size ?? 0

  return (
    <section className={styles.root} aria-label="Workspace files explorer">
      <div className={split.container} data-layout={split.layout}>
        <div className={split.listPane}>
          <div className={styles.searchBar}>
            <div className={styles.searchInputWrap}>
              <Search
                size={12}
                className="pointer-events-none absolute left-2 text-subtle"
                aria-hidden="true"
              />
              <input
                type="text"
                className={styles.searchInput}
                aria-label="Filter files"
                placeholder="Filter files…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              {query ? (
                <button
                  type="button"
                  className="absolute right-1 inline-flex size-4 items-center justify-center rounded-control border-0 bg-transparent text-subtle cursor-default hover:text-ink"
                  aria-label="Clear filter"
                  onClick={() => setQuery('')}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              ) : null}
            </div>
            <button
              type="button"
              className={styles.chipBtn}
              aria-pressed={dirtyOnly}
              title={
                dirtyCount > 0
                  ? `Show only ${dirtyCount} modified file(s)`
                  : 'Show only modified files'
              }
              onClick={() => setDirtyOnly((prev) => !prev)}
            >
              <span>Dirty</span>
              {dirtyCount > 0 ? (
                <span className="font-mono text-[10px] tabular-nums">
                  {dirtyCount}
                </span>
              ) : null}
            </button>
          </div>

          {rootName ? (
            <div className="flex flex-none items-center justify-between px-2.5 py-1 border-b border-hairline text-[11px] text-subtle">
              <span className="truncate font-mono">{rootName}</span>
              {rootTruncated && !trimmedQuery && !dirtyOnly ? (
                <span>Truncated</span>
              ) : null}
            </div>
          ) : null}

          <div className={styles.listScroll}>
            {dirtyOnly ? (
              dirtyEntries.length === 0 ? (
                <div className={styles.emptyState}>No modified files.</div>
              ) : (
                <ul
                  className="m-0 list-none p-0"
                  aria-label="Modified workspace files"
                >
                  {dirtyEntries.map(({ path, status }) => (
                    <FlatFileRow
                      key={path}
                      path={path}
                      kind="file"
                      active={path === selectedPath}
                      statusCode={status}
                      onClick={() => setSelectedPath(path)}
                    />
                  ))}
                </ul>
              )
            ) : trimmedQuery ? (
              searchState.error ? (
                <div className={styles.alert} role="alert">
                  <span>{searchState.error}</span>
                </div>
              ) : searchState.loading ? (
                <div className={styles.emptyState} role="status">
                  Searching files…
                </div>
              ) : searchState.entries.length === 0 ? (
                <div className={styles.emptyState}>No matching files.</div>
              ) : (
                <>
                  {searchState.truncated ? (
                    <div className={styles.statusBanner} role="status">
                      Showing first {searchState.entries.length} matches.
                    </div>
                  ) : null}
                  <ul
                    className="m-0 list-none p-0"
                    aria-label="File search results"
                  >
                    {searchState.entries.map((entry) => (
                      <FlatFileRow
                        key={entry.path}
                        path={entry.path}
                        kind={entry.kind}
                        active={entry.path === selectedPath}
                        statusCode={gitStatusMap?.get(entry.path)}
                        onClick={() => {
                          if (entry.kind === 'dir') {
                            setQuery('')
                            const dirs = [
                              ...ancestorDirs(entry.path),
                              entry.path,
                            ]
                            const gen = treeGenRef.current
                            const missing = dirs.filter(
                              (dir) => !expandedDirsRef.current.has(dir),
                            )
                            setExpandedDirs((prev) => {
                              const next = new Set(prev)
                              for (const dir of dirs) next.add(dir)
                              return next
                            })
                            for (const dir of missing) loadDirectory(dir, gen)
                          } else {
                            setSelectedPath(entry.path)
                          }
                        }}
                      />
                    ))}
                  </ul>
                </>
              )
            ) : (
              renderTree('', 0)
            )}
          </div>
        </div>

        <section className={styles.detailPane} aria-label="File preview">
          {selectedPath ? (
            <>
              <InspectorDetailHeader
                path={selectedPath}
                actions={
                  <>
                    {previewKind ? (
                      <MacSegmented<'preview' | 'code'>
                        label="File preview mode"
                        value={fileViewMode}
                        onChange={setFileViewMode}
                        className="[&>label]:h-[20px] [&>label]:px-2 [&>label]:text-[11px]"
                        options={[
                          { value: 'preview', label: 'Preview' },
                          { value: 'code', label: 'Code' },
                        ]}
                      />
                    ) : null}
                    {selectedStatus && onViewDiff ? (
                      <button
                        type="button"
                        className={styles.chipBtn}
                        onClick={() => onViewDiff(selectedPath)}
                      >
                        <FileDiff size={11} aria-hidden="true" />
                        <span>View diff</span>
                      </button>
                    ) : null}
                    {onMentionFile ? (
                      <button
                        type="button"
                        className={styles.chipBtn}
                        onClick={() => onMentionFile(selectedPath)}
                      >
                        <span>@ Mention</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={styles.chipBtn}
                      onClick={() => void handleCopyPath(selectedPath)}
                    >
                      <CopyIcon copied={copiedPath} size={11} />
                      <span>{copiedPath ? 'Copied' : 'Copy'}</span>
                    </button>
                  </>
                }
              />

              {showRichPreview &&
              (previewKind !== 'markdown' && previewKind !== 'mermaid'
                ? true
                : !previewState.error) ? (
                <FilesRichPreview
                  target={target}
                  path={selectedPath}
                  kind={previewKind}
                  revision={revision}
                  textContent={
                    previewState.preview && !previewState.preview.binary
                      ? previewState.preview.content
                      : undefined
                  }
                  loadingText={previewState.loading}
                />
              ) : previewState.error ? (
                <div className={styles.alert} role="alert">
                  <span>{previewState.error}</span>
                </div>
              ) : previewState.loading ? (
                <div className={styles.emptyState} role="status">
                  Loading file…
                </div>
              ) : !previewState.preview ? (
                <div className={styles.emptyState}>Unable to preview file.</div>
              ) : previewState.preview.binary ? (
                <div className={styles.emptyState}>
                  Binary file ({formatByteSize(previewState.preview.size)}) —
                  preview unavailable.
                </div>
              ) : (
                <>
                  {previewState.preview.truncated ? (
                    <div className={styles.statusBanner} role="status">
                      File truncated — showing first{' '}
                      {previewState.preview.lineCount} lines.
                    </div>
                  ) : null}
                  <div className={styles.codeScroll}>
                    <table
                      className={styles.codeTable}
                      aria-label={`Source code for ${previewState.preview.path}`}
                    >
                      <tbody>
                        {highlightedLines.map((line) => (
                          <tr key={line.lineNumber}>
                            <td className={styles.gutter} aria-hidden="true">
                              {line.lineNumber}
                            </td>
                            <td className={styles.codeCell}>
                              {line.spans.length === 0
                                ? ' '
                                : line.spans.map((span) =>
                                    span.kind === 'plain' ? (
                                      <span key={span.key}>{span.text}</span>
                                    ) : (
                                      <span
                                        key={span.key}
                                        className={
                                          SYNTAX_TOKEN_CLASS[span.kind]
                                        }
                                      >
                                        {span.text}
                                      </span>
                                    ),
                                  )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </>
          ) : (
            <div className={styles.emptyState}>Select a file to preview.</div>
          )}
        </section>
      </div>
    </section>
  )
}
