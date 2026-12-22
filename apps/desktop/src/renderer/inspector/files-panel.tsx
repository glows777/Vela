import { FileDiff, Search, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { detectFilesPreviewKind } from '../../shared/artifacts.ts'
import type {
  WorkspaceFileEntry,
  WorkspaceFilePreview,
  WorkspaceFileStatusCode,
  WorkspaceInspectorTarget,
} from '../../shared/workspace-inspector.ts'
import { FilesRichPreview } from '../artifacts/files-rich-preview.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { vela } from '../vela.ts'
import { ancestorDirs, formatByteSize, sortEntries } from './files-helpers.ts'
import {
  FilesCodePreview,
  FilesTreeBranch,
  FlatFileRow,
} from './files-parts.tsx'
import { InspectorDetailHeader } from './inspector-diff-viewer.tsx'
import {
  getFilesPanelState,
  patchFilesPanelState,
  resolveInitialFilesPanelState,
  touchInspectorScope,
  useScrollRestore,
} from './inspector-state-store.ts'
import {
  inspectorSplitClasses,
  inspectorTargetKey,
  inspectorStyles as styles,
} from './inspector-styles.ts'
import { useHighlightedLines } from './shiki-highlighter.ts'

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
  const { t } = useI18n()
  const targetKey = inspectorTargetKey(target)
  const targetRef = useRef(target)
  targetRef.current = target
  const targetKeyRef = useRef(targetKey)
  targetKeyRef.current = targetKey

  const [initState] = useState(() =>
    resolveInitialFilesPanelState(
      targetKey,
      initialPath,
      initialPath ? ancestorDirs(initialPath) : undefined,
    ),
  )

  const [query, setQuery] = useState(initState.query)
  const [dirtyOnly, setDirtyOnly] = useState(initState.dirtyOnly)
  const [rootName, setRootName] = useState('')
  const [expandedDirs, setExpandedDirs] = useState<ReadonlySet<string>>(
    () => new Set(initState.expandedDirs),
  )
  const [dirEntries, setDirEntries] = useState<
    Record<string, WorkspaceFileEntry[]>
  >({})
  const [loadingDirs, setLoadingDirs] = useState<ReadonlySet<string>>(
    () => new Set(['', ...initState.expandedDirs]),
  )
  const [dirErrors, setDirErrors] = useState<Record<string, string>>({})
  const [rootTruncated, setRootTruncated] = useState(false)

  const [searchState, setSearchState] = useState<{
    loading: boolean
    entries: WorkspaceFileEntry[]
    truncated: boolean
    error?: string
  }>(() => ({
    loading: Boolean(initState.query.trim() && !initState.dirtyOnly),
    entries: [],
    truncated: false,
  }))

  const [selectedPath, setSelectedPath] = useState<string | undefined>(
    initState.selectedPath,
  )
  const [fileViewMode, setFileViewMode] = useState<'preview' | 'code'>(
    initState.fileViewMode,
  )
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
  const selectedPathRef = useRef(selectedPath)
  selectedPathRef.current = selectedPath
  const dirtyOnlyRef = useRef(dirtyOnly)
  dirtyOnlyRef.current = dirtyOnly
  const treeGenRef = useRef(0)
  const treeScrollRef = useRef<HTMLDivElement | null>(null)
  const codeScrollRef = useRef<HTMLDivElement | null>(null)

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
  const prevTargetKeyRef = useRef(targetKey)
  initialPathRef.current = initialPath

  const selectFile = useCallback((nextPath: string) => {
    if (selectedPathRef.current === nextPath) return
    selectedPathRef.current = nextPath
    setSelectedPath(nextPath)
    setFileViewMode('preview')
    patchFilesPanelState(targetKeyRef.current, {
      selectedPath: nextPath,
      fileViewMode: 'preview',
      codeScrollTop: 0,
    })
  }, [])

  const updateQuery = useCallback((next: string) => {
    setQuery(next)
    patchFilesPanelState(targetKeyRef.current, {
      query: next,
      treeScrollTop: 0,
    })
  }, [])

  const toggleDirtyOnly = useCallback(() => {
    const next = !dirtyOnlyRef.current
    dirtyOnlyRef.current = next
    setDirtyOnly(next)
    patchFilesPanelState(targetKeyRef.current, {
      dirtyOnly: next,
      treeScrollTop: 0,
    })
  }, [])

  const updateFileViewMode = useCallback((next: 'preview' | 'code') => {
    setFileViewMode(next)
    patchFilesPanelState(targetKeyRef.current, { fileViewMode: next })
  }, [])

  const expandDirs = useCallback(
    (dirs: readonly string[]) => {
      if (dirs.length === 0) return
      const gen = treeGenRef.current
      const missing = dirs.filter((dir) => !expandedDirsRef.current.has(dir))
      const next = new Set(expandedDirsRef.current)
      for (const dir of dirs) next.add(dir)
      expandedDirsRef.current = next
      setExpandedDirs(next)
      patchFilesPanelState(targetKeyRef.current, {
        expandedDirs: Array.from(next),
      })
      for (const dir of missing) loadDirectory(dir, gen)
    },
    [loadDirectory],
  )

  useEffect(() => {
    const jumpPath = initialPathRef.current
    if (prevTargetKeyRef.current === targetKey) {
      touchInspectorScope(targetKey)
      if (jumpPath) {
        const resolved = resolveInitialFilesPanelState(
          targetKey,
          jumpPath,
          ancestorDirs(jumpPath),
        )
        patchFilesPanelState(targetKey, {
          selectedPath: resolved.selectedPath,
          expandedDirs: resolved.expandedDirs,
          fileViewMode: resolved.fileViewMode,
          codeScrollTop: resolved.codeScrollTop,
        })
      }
      return
    }
    prevTargetKeyRef.current = targetKey
    const restored = resolveInitialFilesPanelState(
      targetKey,
      jumpPath,
      jumpPath ? ancestorDirs(jumpPath) : undefined,
    )
    const nextExpanded = new Set(restored.expandedDirs)
    expandedDirsRef.current = nextExpanded
    selectedPathRef.current = restored.selectedPath
    dirtyOnlyRef.current = restored.dirtyOnly
    setQuery(restored.query)
    setDirtyOnly(restored.dirtyOnly)
    setSelectedPath(restored.selectedPath)
    setFileViewMode(restored.fileViewMode)
    setExpandedDirs(nextExpanded)
    setRootName('')
    setRootTruncated(false)
    setLoadingDirs(new Set(['', ...restored.expandedDirs]))
    setDirEntries({})
    setDirErrors({})
    setSearchState({
      loading: Boolean(restored.query.trim() && !restored.dirtyOnly),
      entries: [],
      truncated: false,
    })
    setPreviewState({ loading: false, preview: null })
    if (jumpPath) {
      patchFilesPanelState(targetKey, {
        selectedPath: restored.selectedPath,
        expandedDirs: restored.expandedDirs,
        fileViewMode: restored.fileViewMode,
        codeScrollTop: restored.codeScrollTop,
      })
    } else {
      touchInspectorScope(targetKey)
    }
  }, [targetKey])

  useEffect(() => {
    void targetKey
    void revision
    const gen = ++treeGenRef.current
    setDirErrors({})
    setLoadingDirs(new Set(['', ...expandedDirsRef.current]))
    loadDirectory('', gen)
    for (const dir of expandedDirsRef.current) loadDirectory(dir, gen)
  }, [targetKey, revision, loadDirectory])

  useEffect(() => {
    if (prevInitialPathRef.current === initialPath) return
    prevInitialPathRef.current = initialPath
    if (!initialPath) return
    selectFile(initialPath)
    expandDirs(ancestorDirs(initialPath))
  }, [initialPath, selectFile, expandDirs])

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
    const isExpanded = expandedDirsRef.current.has(dirPath)
    const next = new Set(expandedDirsRef.current)
    if (isExpanded) next.delete(dirPath)
    else next.add(dirPath)
    expandedDirsRef.current = next
    setExpandedDirs(next)
    patchFilesPanelState(targetKeyRef.current, {
      expandedDirs: Array.from(next),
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

  const preview = previewState.preview
  const highlightedLines = useHighlightedLines(
    preview?.binary ? undefined : preview?.content,
    preview?.path,
    { isPath: true },
  )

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

  const split = inspectorSplitClasses(wide)
  const selectedStatus = selectedPath
    ? gitStatusMap?.get(selectedPath)
    : undefined
  const previewKind = selectedPath ? detectFilesPreviewKind(selectedPath) : null
  const showRichPreview = previewKind !== null && fileViewMode === 'preview'
  const dirtyCount = gitStatusMap?.size ?? 0

  const treeModeKey = dirtyOnly
    ? 'dirty'
    : trimmedQuery
      ? `q:${trimmedQuery}`
      : 'tree'
  const treeReady = dirtyOnly
    ? dirtyEntries.length > 0
    : trimmedQuery
      ? !searchState.loading
      : '' in dirEntries && loadingDirs.size === 0
  const handleTreeScroll = useScrollRestore({
    elementRef: treeScrollRef,
    restoreKey: `${targetKey}:tree:${treeModeKey}`,
    ready: treeReady,
    getSavedScrollTop: () => getFilesPanelState(targetKey)?.treeScrollTop ?? 0,
    onSaveScrollTop: (treeScrollTop) =>
      patchFilesPanelState(targetKey, { treeScrollTop }),
  })

  const codeReady = Boolean(
    selectedPath &&
      !showRichPreview &&
      !previewState.loading &&
      previewState.preview &&
      !previewState.preview.binary &&
      previewState.preview.path === selectedPath,
  )
  const handleCodeScroll = useScrollRestore({
    elementRef: codeScrollRef,
    restoreKey: `${targetKey}:code:${selectedPath ?? ''}`,
    ready: codeReady,
    getSavedScrollTop: () => {
      const saved = getFilesPanelState(targetKey)
      return selectedPath && saved?.selectedPath === selectedPath
        ? saved.codeScrollTop
        : 0
    },
    onSaveScrollTop: (codeScrollTop) => {
      if (selectedPath) {
        patchFilesPanelState(targetKey, { selectedPath, codeScrollTop })
      }
    },
  })

  return (
    <section
      className={styles.root}
      aria-label={t('inspector.files.ariaLabel')}
    >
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
                aria-label={t('inspector.files.filterAria')}
                placeholder={t('inspector.files.filterPlaceholder')}
                value={query}
                onChange={(event) => updateQuery(event.target.value)}
              />
              {query ? (
                <button
                  type="button"
                  className="absolute right-1 inline-flex size-4 items-center justify-center rounded-control border-0 bg-transparent text-subtle cursor-default hover:text-ink"
                  aria-label={t('inspector.files.clearFilter')}
                  onClick={() => updateQuery('')}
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
                  ? t('inspector.files.dirtyTitleCount', { count: dirtyCount })
                  : t('inspector.files.dirtyTitle')
              }
              onClick={toggleDirtyOnly}
            >
              <span>{t('inspector.files.dirty')}</span>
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
                <span>{t('inspector.files.truncated')}</span>
              ) : null}
            </div>
          ) : null}

          <div
            ref={treeScrollRef}
            onScroll={handleTreeScroll}
            className={styles.listScroll}
          >
            {dirtyOnly ? (
              dirtyEntries.length === 0 ? (
                <div className={styles.emptyState}>
                  {t('inspector.files.noModified')}
                </div>
              ) : (
                <ul
                  className="m-0 list-none p-0"
                  aria-label={t('inspector.files.modifiedAria')}
                >
                  {dirtyEntries.map(({ path, status }) => (
                    <FlatFileRow
                      key={path}
                      path={path}
                      kind="file"
                      active={path === selectedPath}
                      statusCode={status}
                      onClick={() => selectFile(path)}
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
                  {t('inspector.files.searching')}
                </div>
              ) : searchState.entries.length === 0 ? (
                <div className={styles.emptyState}>
                  {t('inspector.files.noMatches')}
                </div>
              ) : (
                <>
                  {searchState.truncated ? (
                    <div className={styles.statusBanner} role="status">
                      {t('inspector.files.showingFirstMatches', {
                        count: searchState.entries.length,
                      })}
                    </div>
                  ) : null}
                  <ul
                    className="m-0 list-none p-0"
                    aria-label={t('inspector.files.searchResultsAria')}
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
                            updateQuery('')
                            expandDirs([
                              ...ancestorDirs(entry.path),
                              entry.path,
                            ])
                          } else {
                            selectFile(entry.path)
                          }
                        }}
                      />
                    ))}
                  </ul>
                </>
              )
            ) : (
              <FilesTreeBranch
                dir=""
                depth={0}
                dirEntries={dirEntries}
                dirErrors={dirErrors}
                loadingDirs={loadingDirs}
                expandedDirs={expandedDirs}
                selectedPath={selectedPath}
                gitStatusMap={gitStatusMap}
                onToggleDir={toggleDir}
                onSelectFile={selectFile}
              />
            )}
          </div>
        </div>

        <section
          className={styles.detailPane}
          aria-label={t('inspector.files.previewAria')}
        >
          {selectedPath ? (
            <>
              <InspectorDetailHeader
                path={selectedPath}
                actions={
                  <>
                    {previewKind ? (
                      <MacSegmented<'preview' | 'code'>
                        label={t('inspector.files.previewModeAria')}
                        value={fileViewMode}
                        onChange={updateFileViewMode}
                        className="[&>label]:h-[20px] [&>label]:px-2 [&>label]:text-[11px]"
                        options={[
                          {
                            value: 'preview',
                            label: t('inspector.files.modePreview'),
                          },
                          {
                            value: 'code',
                            label: t('inspector.files.modeCode'),
                          },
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
                        <span>{t('inspector.files.viewDiff')}</span>
                      </button>
                    ) : null}
                    {onMentionFile ? (
                      <button
                        type="button"
                        className={styles.chipBtn}
                        onClick={() => onMentionFile(selectedPath)}
                      >
                        <span>{t('inspector.files.mention')}</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={styles.chipBtn}
                      onClick={() => void handleCopyPath(selectedPath)}
                    >
                      <CopyIcon copied={copiedPath} size={11} />
                      <span>
                        {copiedPath
                          ? t('common.action.copied')
                          : t('common.action.copy')}
                      </span>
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
                  {t('inspector.files.loadingFile')}
                </div>
              ) : !previewState.preview ? (
                <div className={styles.emptyState}>
                  {t('inspector.files.unableToPreview')}
                </div>
              ) : previewState.preview.binary ? (
                <div className={styles.emptyState}>
                  {t('inspector.files.binaryUnavailable', {
                    size: formatByteSize(previewState.preview.size),
                  })}
                </div>
              ) : (
                <FilesCodePreview
                  preview={previewState.preview}
                  lines={highlightedLines}
                  scrollRef={codeScrollRef}
                  onScroll={handleCodeScroll}
                />
              )}
            </>
          ) : (
            <div className={styles.emptyState}>
              {t('inspector.files.selectFile')}
            </div>
          )}
        </section>
      </div>
    </section>
  )
}
