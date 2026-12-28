import { ArrowUp, GitBranch, RefreshCw, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  WorkspaceCommitDetail,
  WorkspaceCommitLog,
  WorkspaceDiffPatch,
  WorkspaceInspectorTarget,
} from '../../shared/workspace-inspector.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { vela } from '../vela.ts'
import type { DiffQuotePayload } from './diff-quote.ts'
import {
  InspectorDetailHeader,
  InspectorDiffViewer,
} from './inspector-diff-viewer.tsx'
import {
  getCommitPanelState,
  patchCommitPanelState,
  touchInspectorScope,
  useScrollRestore,
} from './inspector-state-store.ts'
import {
  inspectorSplitClasses,
  inspectorStatusBadgeClass,
  inspectorTargetKey,
  splitRelPath,
  inspectorStyles as styles,
} from './inspector-styles.ts'

export interface CommitPanelProps {
  target: WorkspaceInspectorTarget
  revision: string
  wide: boolean
  initialSha?: string
  onOpenFile?: (relPath: string) => void
  onQuoteDiff?: (quote: DiffQuotePayload) => void
  onPushed?: () => void
}

/** Shared Commit history panel with commit list, changed-file chips, diff viewer, and Push action. */
export function CommitPanel({
  target,
  revision,
  wide,
  initialSha,
  onOpenFile,
  onQuoteDiff,
  onPushed,
}: CommitPanelProps) {
  const { t } = useI18n()
  const targetKey = inspectorTargetKey(target)
  const targetRef = useRef(target)
  targetRef.current = target
  const activeTargetKeyRef = useRef(targetKey)
  activeTargetKeyRef.current = targetKey
  const onPushedRef = useRef(onPushed)
  onPushedRef.current = onPushed
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const [initState] = useState(() => getCommitPanelState(targetKey))
  const [refreshNonce, setRefreshNonce] = useState(0)
  const [log, setLog] = useState<WorkspaceCommitLog | null>(null)
  const [loadingLog, setLoadingLog] = useState(true)
  const [logError, setLogError] = useState<string>()

  const [selectedSha, setSelectedSha] = useState<string | undefined>(
    initialSha ?? initState?.selectedSha,
  )
  const [detailState, setDetailState] = useState<{
    loading: boolean
    detail?: WorkspaceCommitDetail | null
    error?: string
  }>({ loading: false })

  const [selectedFilePath, setSelectedFilePath] = useState<string | undefined>(
    initialSha ? undefined : initState?.selectedFilePath,
  )
  const [diffState, setDiffState] = useState<{
    loading: boolean
    patch?: WorkspaceDiffPatch | null
    error?: string
  }>({ loading: false })

  const [pushing, setPushing] = useState(false)
  const [pushNotice, setPushNotice] = useState<string>()
  const [pushError, setPushError] = useState<string>()

  const [copiedSha, setCopiedSha] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const hasLogRef = useRef(false)
  const restoredShaRef = useRef<string | undefined>(
    initialSha ? undefined : initState?.selectedSha,
  )
  const prevTargetKeyRef = useRef(targetKey)
  const listScrollRef = useRef<HTMLUListElement | null>(null)
  const diffScrollRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const initialShaRef = useRef(initialSha)
  const prevInitialShaRef = useRef(initialSha)
  initialShaRef.current = initialSha

  const selectCommitSha = useCallback((sha: string) => {
    restoredShaRef.current = undefined
    setSelectedSha(sha)
    setSelectedFilePath(undefined)
    patchCommitPanelState(activeTargetKeyRef.current, {
      selectedSha: sha,
      selectedFilePath: undefined,
      diffScrollTop: 0,
    })
  }, [])

  useEffect(() => {
    if (prevInitialShaRef.current === initialSha) return
    prevInitialShaRef.current = initialSha
    if (initialSha) selectCommitSha(initialSha)
  }, [initialSha, selectCommitSha])

  useEffect(() => {
    const jumpSha = initialShaRef.current
    if (prevTargetKeyRef.current === targetKey) {
      if (jumpSha) {
        patchCommitPanelState(targetKey, {
          selectedSha: jumpSha,
          selectedFilePath: undefined,
          diffScrollTop: 0,
        })
      } else {
        touchInspectorScope(targetKey)
      }
      return
    }
    prevTargetKeyRef.current = targetKey
    const saved = getCommitPanelState(targetKey)
    hasLogRef.current = false
    restoredShaRef.current = jumpSha ? undefined : saved?.selectedSha
    setLog(null)
    setSelectedSha(jumpSha ?? saved?.selectedSha)
    setDetailState({ loading: false, detail: null })
    setSelectedFilePath(jumpSha ? undefined : saved?.selectedFilePath)
    setDiffState({ loading: false, patch: null })
    setPushing(false)
    setPushNotice(undefined)
    setPushError(undefined)
    if (jumpSha) {
      patchCommitPanelState(targetKey, {
        selectedSha: jumpSha,
        selectedFilePath: undefined,
        diffScrollTop: 0,
      })
    } else {
      touchInspectorScope(targetKey)
    }
  }, [targetKey])

  useEffect(() => {
    void targetKey
    void revision
    void refreshNonce
    let active = true
    if (!hasLogRef.current) setLoadingLog(true)
    setLogError(undefined)
    void vela.workspaceInspector.gitLog(targetRef.current).then(
      (result) => {
        if (!active) return
        hasLogRef.current = true
        setLoadingLog(false)
        setLog(result)
      },
      (cause) => {
        if (!active) return
        setLoadingLog(false)
        setLogError(errorMessage(cause))
      },
    )
    return () => {
      active = false
    }
  }, [targetKey, revision, refreshNonce])

  const selectedCommit = useMemo(() => {
    const commits = log?.commits ?? []
    if (commits.length === 0) return undefined
    if (selectedSha) {
      const exact = commits.find(
        (commit) =>
          commit.sha === selectedSha || commit.shortSha === selectedSha,
      )
      if (exact) return exact
    }
    return commits[0]
  }, [log, selectedSha])

  const activeSha = selectedCommit?.sha

  useEffect(() => {
    void targetKey
    if (!activeSha) {
      setDetailState({ loading: false, detail: null })
      return
    }
    let active = true
    setDetailState({ loading: true })
    if (activeSha !== restoredShaRef.current) {
      setSelectedFilePath(undefined)
    }
    setDiffState({ loading: false, patch: null })
    void vela.workspaceInspector
      .gitCommitDetail(targetRef.current, activeSha)
      .then(
        (detail) => {
          if (!active) return
          setDetailState({ loading: false, detail })
        },
        (cause) => {
          if (!active) return
          setDetailState({ loading: false, error: errorMessage(cause) })
        },
      )
    return () => {
      active = false
    }
  }, [targetKey, activeSha])

  const detail = detailState.detail
  const selectedFile = useMemo(() => {
    const files = detail?.files ?? []
    if (files.length === 0) return undefined
    return files.find((file) => file.path === selectedFilePath) ?? files[0]
  }, [detail, selectedFilePath])

  const selectedFileKey = selectedFile?.path
  const selectedFileBinary = selectedFile?.binary ?? false

  useEffect(() => {
    void targetKey
    if (!activeSha || !selectedFileKey) {
      setDiffState({ loading: false, patch: null })
      return
    }
    if (selectedFileBinary) {
      setDiffState({ loading: false, patch: null })
      return
    }
    let active = true
    setDiffState({ loading: true })
    void vela.workspaceInspector
      .gitCommitDiff(targetRef.current, activeSha, selectedFileKey)
      .then(
        (patch) => {
          if (!active) return
          setDiffState({ loading: false, patch })
        },
        (cause) => {
          if (!active) return
          setDiffState({ loading: false, error: errorMessage(cause) })
        },
      )
    return () => {
      active = false
    }
  }, [targetKey, activeSha, selectedFileKey, selectedFileBinary])

  const handlePush = async () => {
    if (pushing || !log?.isRepo) return
    const runTargetKey = activeTargetKeyRef.current
    setPushing(true)
    setPushNotice(undefined)
    setPushError(undefined)
    try {
      const result = await vela.workspaceInspector.push(targetRef.current)
      if (!mountedRef.current || activeTargetKeyRef.current !== runTargetKey) {
        return
      }
      setPushNotice(result.summary || t('inspector.commit.pushedSuccess'))
      setRefreshNonce((n) => n + 1)
      onPushedRef.current?.()
    } catch (cause) {
      if (!mountedRef.current || activeTargetKeyRef.current !== runTargetKey) {
        return
      }
      setPushError(errorMessage(cause))
    } finally {
      if (mountedRef.current && activeTargetKeyRef.current === runTargetKey) {
        setPushing(false)
      }
    }
  }

  const handleCopySha = async (sha: string) => {
    try {
      await vela.copyMessageCode(sha)
      setCopiedSha(true)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => setCopiedSha(false), 1600)
    } catch (cause) {
      setPushError(errorMessage(cause))
    }
  }

  const handleSelectCommitFile = useCallback(
    (filePath: string) => {
      setSelectedFilePath(filePath)
      patchCommitPanelState(activeTargetKeyRef.current, {
        selectedSha: activeSha,
        selectedFilePath: filePath,
        diffScrollTop: 0,
      })
    },
    [activeSha],
  )

  const handleListScroll = useScrollRestore({
    elementRef: listScrollRef,
    restoreKey: `${targetKey}:commits`,
    ready:
      Boolean(log?.isRepo) && !loadingLog && (log?.commits.length ?? 0) > 0,
    getSavedScrollTop: () => getCommitPanelState(targetKey)?.listScrollTop ?? 0,
    onSaveScrollTop: (listScrollTop) =>
      patchCommitPanelState(targetKey, { listScrollTop }),
  })

  const handleDiffScroll = useScrollRestore({
    elementRef: diffScrollRef,
    restoreKey: `${targetKey}:diff:${activeSha ?? ''}:${selectedFileKey ?? ''}`,
    ready: Boolean(
      activeSha &&
        selectedFileKey &&
        !diffState.loading &&
        diffState.patch &&
        !diffState.patch.binary &&
        diffState.patch.path === selectedFileKey,
    ),
    getSavedScrollTop: () => {
      const saved = getCommitPanelState(targetKey)
      return activeSha &&
        selectedFileKey &&
        saved?.selectedSha === activeSha &&
        saved.selectedFilePath === selectedFileKey
        ? saved.diffScrollTop
        : 0
    },
    onSaveScrollTop: (diffScrollTop) => {
      if (activeSha && selectedFileKey) {
        patchCommitPanelState(targetKey, {
          selectedSha: activeSha,
          selectedFilePath: selectedFileKey,
          diffScrollTop,
        })
      }
    },
  })

  const split = inspectorSplitClasses(wide)

  return (
    <section
      className={styles.root}
      aria-label={t('inspector.commit.ariaLabel')}
    >
      <div className={styles.toolbar}>
        <div className={styles.toolbarGroup}>
          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-ink">
            <GitBranch size={13} className="flex-none text-muted" />
            <span className="truncate font-mono text-[11.5px]">
              {log?.branch || t('inspector.commit.commits')}
            </span>
          </span>
          {log && log.ahead > 0 ? (
            <span
              className={styles.pill}
              title={t('inspector.commit.aheadTitle', { count: log.ahead })}
            >
              {t('inspector.commit.aheadBadge', { count: log.ahead })}
            </span>
          ) : null}
        </div>
        <div className={styles.toolbarGroup}>
          <Button
            variant="secondary"
            size="sm"
            loading={pushing}
            disabled={!log?.isRepo || pushing}
            onClick={() => void handlePush()}
          >
            <ArrowUp size={12} aria-hidden="true" />
            <span>{t('inspector.commit.push')}</span>
          </Button>
          <button
            type="button"
            className={styles.iconBtn}
            aria-label={t('inspector.commit.refresh')}
            title={t('inspector.commit.refresh')}
            disabled={pushing}
            onClick={() => setRefreshNonce((n) => n + 1)}
          >
            <RefreshCw size={13} aria-hidden="true" />
          </button>
        </div>
      </div>

      {pushError ? (
        <div className={styles.alert} role="alert">
          <span className="min-w-0 flex-1">{pushError}</span>
          <button
            type="button"
            className={styles.rowActionDanger}
            aria-label={t('inspector.dismissError')}
            onClick={() => setPushError(undefined)}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {pushNotice ? (
        <div className={styles.statusBanner} role="status">
          {pushNotice}
        </div>
      ) : null}

      {logError && !log ? (
        <div className={styles.alert} role="alert">
          <span>{logError}</span>
        </div>
      ) : loadingLog && !log ? (
        <div className={styles.emptyState} role="status">
          {t('inspector.commit.loading')}
        </div>
      ) : log && !log.isRepo ? (
        <div className={styles.emptyState}>{t('inspector.notGitRepo')}</div>
      ) : (
        <div className={split.container} data-layout={split.layout}>
          <div className={split.listPane}>
            {(log?.commits.length ?? 0) === 0 ? (
              <div className={styles.emptyState}>
                {t('inspector.commit.empty')}
              </div>
            ) : (
              <ul
                ref={listScrollRef}
                onScroll={handleListScroll}
                className={`${styles.listScroll} m-0 list-none px-0`}
                aria-label={t('inspector.commit.commits')}
              >
                {log!.commits.map((commit, idx) => {
                  const active = commit.sha === selectedCommit?.sha
                  const isLast = idx === log!.commits.length - 1
                  return (
                    <li
                      key={commit.sha}
                      className={cn(styles.row, active && styles.rowActive)}
                    >
                      <button
                        type="button"
                        className="flex flex-1 min-w-0 items-start gap-2.5 py-1.5 px-2 border-0 bg-transparent text-left text-inherit cursor-default rounded-control focus-visible:outline-[2px] focus-visible:outline-focus-ring focus-visible:outline-offset-[-2px]"
                        aria-pressed={active}
                        title={`${commit.shortSha} · ${commit.subject}`}
                        onClick={() => {
                          if (commit.sha !== activeSha) {
                            selectCommitSha(commit.sha)
                          }
                        }}
                      >
                        <span
                          className="relative flex w-3 flex-none flex-col items-center self-stretch pt-[5px]"
                          aria-hidden="true"
                        >
                          <span
                            data-commit-node={
                              commit.unpushed ? 'local' : 'synced'
                            }
                            className={cn(
                              'relative z-[1] block size-[7px] flex-none rounded-[var(--vela-radius-round)] border-[1.5px]',
                              commit.unpushed
                                ? 'border-live-dot bg-live-dot'
                                : active
                                  ? 'border-on-nav-selected bg-nav-selected'
                                  : 'border-subtle bg-paper',
                            )}
                          />
                          {!isLast ? (
                            <span className="pointer-events-none absolute top-[12px] bottom-[-17px] left-1/2 w-[1.5px] -translate-x-1/2 bg-tree-guide" />
                          ) : null}
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex min-w-0 items-center justify-between gap-1.5">
                            <span className="min-w-0 flex-1 truncate font-medium text-[length:var(--vela-text-xs)]">
                              {commit.subject}
                            </span>
                            {commit.unpushed ? (
                              <span className={styles.localBadge}>
                                {t('inspector.commit.localBadge')}
                              </span>
                            ) : null}
                          </span>
                          <span className="flex min-w-0 items-center gap-1.5 text-[11px] text-subtle">
                            <span className="font-mono">{commit.shortSha}</span>
                            <span className="truncate">{commit.author}</span>
                            <span className="ml-auto flex-none tabular-nums">
                              {commit.relativeTime}
                            </span>
                          </span>
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          <section
            className={styles.detailPane}
            aria-label={t('inspector.commit.detailAria')}
          >
            {detailState.error ? (
              <div className={styles.alert} role="alert">
                <span>{detailState.error}</span>
              </div>
            ) : detailState.loading && !detail ? (
              <div className={styles.emptyState} role="status">
                {t('inspector.commit.loadingDetail')}
              </div>
            ) : !detail ? (
              <div className={styles.emptyState}>
                {t('inspector.commit.selectCommit')}
              </div>
            ) : (
              <>
                <div className="flex flex-none flex-col gap-1.5 px-3 py-2 border-b border-line bg-paper">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <h3 className="m-0 font-medium text-ink text-[length:var(--vela-text-xs)] leading-[1.4] wrap-anywhere">
                        <span className="font-mono text-teal">
                          {detail.commit.shortSha}
                        </span>
                        <span> · </span>
                        <span>{detail.commit.subject}</span>
                      </h3>
                      <p className="m-0 mt-0.5 text-[11px] text-subtle">
                        {detail.commit.author} · {detail.commit.relativeTime}
                      </p>
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => void handleCopySha(detail.commit.sha)}
                    >
                      <CopyIcon copied={copiedSha} size={11} />
                      <span>
                        {copiedSha
                          ? t('common.action.copied')
                          : t('inspector.commit.copySha')}
                      </span>
                    </Button>
                  </div>
                  {detail.commit.body ? (
                    <p className="m-0 whitespace-pre-wrap text-[11px] text-muted leading-[1.45]">
                      {detail.commit.body}
                    </p>
                  ) : null}
                  {detail.files.length > 0 ? (
                    <ul
                      className="m-0 flex max-h-[96px] flex-wrap gap-1 overflow-y-auto p-0 pt-1 list-none"
                      aria-label={t('inspector.commit.changedFilesAria')}
                    >
                      {detail.files.map((file) => {
                        const active = file.path === selectedFile?.path
                        const { name } = splitRelPath(file.path)
                        return (
                          <li key={file.path}>
                            <button
                              type="button"
                              className={styles.chipBtn}
                              aria-pressed={active}
                              title={file.path}
                              onClick={() => handleSelectCommitFile(file.path)}
                            >
                              <span
                                className={inspectorStatusBadgeClass(
                                  file.status,
                                )}
                              >
                                {file.status}
                              </span>
                              <span className="max-w-[160px] truncate font-mono text-[11px]">
                                {name}
                              </span>
                              {file.binary ? (
                                <span className={styles.statBin}>
                                  {t('inspector.binaryShort')}
                                </span>
                              ) : (
                                <span className={styles.stats}>
                                  {file.additions !== null &&
                                  file.additions > 0 ? (
                                    <span className={styles.statAdd}>
                                      +{file.additions}
                                    </span>
                                  ) : null}
                                  {file.deletions !== null &&
                                  file.deletions > 0 ? (
                                    <span className={styles.statDel}>
                                      −{file.deletions}
                                    </span>
                                  ) : null}
                                </span>
                              )}
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                  ) : null}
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
                    detail.files.length === 0
                      ? t('inspector.commit.noFileChanges')
                      : t('inspector.diff.emptyShort')
                  }
                  header={
                    selectedFile ? (
                      <InspectorDetailHeader
                        path={selectedFile.path}
                        onOpenFile={onOpenFile}
                      />
                    ) : null
                  }
                />
              </>
            )}
          </section>
        </div>
      )}
    </section>
  )
}
