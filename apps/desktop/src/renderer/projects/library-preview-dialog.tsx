/**
 * Centered `720px` Library File Preview Dialog:
 * - Reuses Vela's real `<MarkdownArtifactStage />` for Markdown
 * - Reuses Vela's real `<MediaArtifactStage />` (`<PanZoomCanvas />`) for images & SVGs
 * - Reuses Vela's real `<StandardCodeBlock />` for JSON / Code / UTF-8 text
 * - Shows **`Open <Thread> ->`** in the topbar when the file has `sourceThreadId`
 */

import { ArrowRight, FileText, Sparkles, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  LIBRARY_MAX_READ_CHUNK_BYTES,
  type LibraryNode,
  type LibraryReadFileResult,
  type ProjectThreadRef,
} from '../../shared/projects.ts'
import { MarkdownArtifactStage } from '../artifacts/markdown-artifact-stage.tsx'
import { MediaArtifactStage } from '../artifacts/media-artifact-stage.tsx'
import { StandardCodeBlock } from '../components/standard-code-block.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import { useRetainedDialogPresence } from './project-dialog-footer.tsx'
import { projectStyles } from './project-styles.ts'
import { projectsE3Styles as styles } from './projects-e3-styles.ts'
import {
  formatLibraryBytes,
  readProjectLibraryFile,
} from './projects-resources-actions.ts'

function inferCodeLanguage(name: string, mimeType?: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  if (ext === 'json' || mimeType === 'application/json') return 'json'
  if (ext === 'ts' || ext === 'tsx') return ext
  if (ext === 'js' || ext === 'jsx' || ext === 'mjs' || ext === 'cjs')
    return 'javascript'
  if (ext === 'py') return 'python'
  if (ext === 'rs') return 'rust'
  if (ext === 'go') return 'go'
  if (ext === 'swift') return 'swift'
  if (ext === 'sh' || ext === 'zsh' || ext === 'bash') return 'bash'
  if (ext === 'yml' || ext === 'yaml') return 'yaml'
  if (ext === 'css') return 'css'
  if (ext === 'html' || ext === 'htm') return 'html'
  if (ext === 'sql') return 'sql'
  if (ext === 'toml') return 'toml'
  return 'text'
}

function formatKindLabel(node: LibraryNode): string {
  switch (node.fileCategory) {
    case 'markdown':
      return 'Markdown'
    case 'json':
      return 'JSON'
    case 'code':
      return 'Code'
    case 'image':
      return 'Image'
    default:
      return node.mimeType?.split('/').pop()?.toUpperCase() || 'File'
  }
}

export function LibraryPreviewDialog({
  projectSlug,
  node,
  threads,
  onClose,
  onOpenThread,
  onReveal,
}: {
  projectSlug: string
  node: LibraryNode | null
  threads: readonly ProjectThreadRef[]
  onClose: () => void
  onOpenThread: (threadId: string) => void
  onReveal?: (node: LibraryNode) => void
}) {
  const { t } = useI18n()
  const [loadedState, setLoadedState] = useState<{
    path: string
    result: LibraryReadFileResult
  } | null>(null)
  const [loadingPath, setLoadingPath] = useState<string | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [errorState, setErrorState] = useState<{
    path: string
    message: string
  } | null>(null)

  useOverlayLayer({
    id: 'project-library-preview-dialog',
    kind: 'dialog',
    active: node !== null,
    blocksAppShortcuts: true,
    onDismiss: onClose,
  })

  const nodePath = node?.path ?? null
  const rawLinkedId = node?.linkedFolderId
  const explicitLinkedId =
    rawLinkedId && nodePath && !nodePath.startsWith('@linked/')
      ? rawLinkedId
      : undefined
  const isLikelyMedia = Boolean(
    node &&
      (node.fileCategory === 'image' ||
        /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i.test(node.name)),
  )
  const activePathRef = useRef<string | null>(null)
  activePathRef.current = nodePath

  const {
    open,
    present,
    activeValue: activeNode,
    contentRef,
  } = useRetainedDialogPresence(node)

  useEffect(() => {
    setLoadingMore(false)
    if (!nodePath) return
    let cancelled = false
    setLoadedState((prev) => (prev?.path === nodePath ? prev : null))
    setErrorState(null)
    setLoadingPath(nodePath)
    void readProjectLibraryFile(projectSlug, nodePath, {
      offset: 0,
      ...(isLikelyMedia ? { maxBytes: LIBRARY_MAX_READ_CHUNK_BYTES } : {}),
      ...(explicitLinkedId ? { linkedFolderId: explicitLinkedId } : {}),
    })
      .then((res) => {
        if (!cancelled) setLoadedState({ path: nodePath, result: res })
      })
      .catch((cause) => {
        if (!cancelled) {
          setErrorState({ path: nodePath, message: errorMessage(cause) })
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingPath((prev) => (prev === nodePath ? null : prev))
        }
      })
    return () => {
      cancelled = true
    }
  }, [projectSlug, nodePath, explicitLinkedId, isLikelyMedia])

  useEffect(() => {
    if (open || present) return
    setLoadedState(null)
    setErrorState(null)
    setLoadingPath(null)
    setLoadingMore(false)
  }, [open, present])

  if (!present || !activeNode) return null

  const loaded =
    loadedState?.path === activeNode.path ? loadedState.result : null
  const error = errorState?.path === activeNode.path ? errorState.message : null
  const loading = Boolean(
    !loaded &&
      !error &&
      (loadingPath === activeNode.path ||
        (open && activeNode.path === nodePath)),
  )

  const sourceThreadId = loaded?.sourceThreadId ?? activeNode.sourceThreadId
  const matchedThread = sourceThreadId
    ? threads.find((item) => item.id === sourceThreadId)
    : undefined
  const threadTitle =
    matchedThread?.title ??
    loaded?.sourceThreadTitle ??
    activeNode.sourceThreadTitle ??
    sourceThreadId

  const handleLoadMore = async () => {
    if (!loaded?.hasMore || loadingMore) return
    const requestPath = activeNode.path
    setLoadingMore(true)
    try {
      const next = await readProjectLibraryFile(projectSlug, requestPath, {
        offset: loaded.nextOffset,
        ...(explicitLinkedId ? { linkedFolderId: explicitLinkedId } : {}),
      })
      if (activePathRef.current !== requestPath) return
      setLoadedState((prev) =>
        prev && prev.path === requestPath
          ? {
              path: requestPath,
              result: {
                ...next,
                content:
                  prev.result.encoding === 'utf8' && next.encoding === 'utf8'
                    ? prev.result.content + next.content
                    : prev.result.content,
                bytesRead: prev.result.bytesRead + next.bytesRead,
              },
            }
          : { path: requestPath, result: next },
      )
    } catch (cause) {
      if (activePathRef.current === requestPath) {
        setErrorState({ path: requestPath, message: errorMessage(cause) })
      }
    } finally {
      if (activePathRef.current === requestPath) {
        setLoadingMore(false)
      }
    }
  }

  const isSvg =
    loaded?.mimeType === 'image/svg+xml' ||
    activeNode.name.toLowerCase().endsWith('.svg')
  const isImage =
    isSvg ||
    activeNode.fileCategory === 'image' ||
    Boolean(loaded?.mimeType?.startsWith('image/'))
  const isMarkdown =
    activeNode.fileCategory === 'markdown' ||
    loaded?.mimeType === 'text/markdown' ||
    /\.(?:md|markdown)$/i.test(activeNode.name)

  const buildImageSrc = (file: LibraryReadFileResult): string => {
    const mime = file.mimeType || (isSvg ? 'image/svg+xml' : 'image/png')
    if (file.encoding === 'base64') return `data:${mime};base64,${file.content}`
    return `data:${mime};charset=utf-8,${encodeURIComponent(file.content)}`
  }

  const truncatedFooter = loaded?.hasMore ? (
    <div className="flex flex-none items-center justify-between gap-2 px-6 py-2.5 border-t border-hairline text-[12px] text-subtle">
      <span>
        {t('projects.v2.library.truncatedNotice', {
          loaded: formatLibraryBytes(loaded.bytesRead),
          total: formatLibraryBytes(loaded.totalBytes),
        })}
      </span>
      <button
        type="button"
        className={projectStyles.btnOutline}
        disabled={loadingMore}
        data-library-preview-load-more="true"
        onClick={() => void handleLoadMore()}
      >
        {t('projects.v2.library.loadMore', {
          loaded: formatLibraryBytes(loaded.bytesRead),
          total: formatLibraryBytes(loaded.totalBytes),
        })}
      </button>
    </div>
  ) : null

  return (
    <>
      <div
        className={styles.modalBackdrop}
        data-state={open ? 'open' : 'closed'}
        data-library-preview-backdrop="true"
        aria-hidden="true"
        onClick={open ? onClose : undefined}
      />
      <div className={styles.modalStage}>
        <div
          ref={contentRef}
          className={styles.previewDialog}
          role="dialog"
          aria-modal="true"
          aria-hidden={!open || undefined}
          inert={!open}
          data-state={open ? 'open' : 'closed'}
          data-overlay-layer="dialog"
          aria-label={activeNode.name}
          data-library-preview-dialog={activeNode.path}
        >
          <header className={styles.previewHead}>
            <div className={styles.previewTitleWrap}>
              {sourceThreadId ? (
                <Sparkles
                  size={15}
                  className="text-muted flex-none"
                  aria-hidden="true"
                />
              ) : (
                <FileText
                  size={15}
                  className="text-muted flex-none"
                  aria-hidden="true"
                />
              )}
              <h3 className={styles.previewTitle} title={activeNode.name}>
                {activeNode.name}
              </h3>
              <span className={styles.previewMetaPill}>
                {formatKindLabel(activeNode)} ·{' '}
                {formatLibraryBytes(loaded?.totalBytes ?? activeNode.sizeBytes)}
              </span>
            </div>

            <div className="flex items-center gap-1.5 flex-none">
              {sourceThreadId && threadTitle ? (
                <button
                  type="button"
                  className={projectStyles.btnOutline}
                  data-library-preview-open-thread={sourceThreadId}
                  onClick={() => {
                    onClose()
                    onOpenThread(sourceThreadId)
                  }}
                >
                  <span>
                    {t('projects.v2.library.previewOpenThread', {
                      thread: threadTitle,
                    })}
                  </span>
                  <ArrowRight size={12} aria-hidden="true" />
                </button>
              ) : null}
              <button
                type="button"
                className={projectStyles.iconBtn}
                aria-label={t('projects.v2.library.previewCloseAria')}
                title={t('projects.v2.library.previewCloseAria')}
                data-library-preview-close="true"
                onClick={onClose}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
          </header>

          <div className={styles.previewBody}>
            {loading ? (
              <div className="flex flex-1 items-center justify-center gap-2 text-[13px] text-muted">
                <StatusMark state="loading" size={15} />
                <span>{t('projects.v2.library.previewLoading')}</span>
              </div>
            ) : error ? (
              <div
                className="m-5 px-3.5 py-2.5 rounded-[10px] border border-need-ring bg-need-soft text-accent-ink text-[12.5px]"
                role="alert"
              >
                {error}
              </div>
            ) : loaded ? (
              isImage && !loaded.hasMore ? (
                <MediaArtifactStage
                  kind={isSvg ? 'svg' : 'image'}
                  src={buildImageSrc(loaded)}
                  title={loaded.name}
                  resolveSvgText={
                    isSvg && loaded.encoding === 'utf8'
                      ? async () => loaded.content
                      : undefined
                  }
                  dataAttributes={{ 'data-library-preview-stage': 'media' }}
                />
              ) : isImage || loaded.isBinary || loaded.encoding === 'base64' ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
                  <FileText
                    size={28}
                    className="text-subtle"
                    aria-hidden="true"
                  />
                  <p className="m-0 max-w-[420px] text-[13px] text-muted">
                    {t(
                      onReveal
                        ? 'projects.v2.library.binaryDesc'
                        : 'projects.v2.library.binaryDescRemote',
                      {
                        mime: loaded.mimeType,
                        size: formatLibraryBytes(loaded.totalBytes),
                      },
                    )}
                  </p>
                  {onReveal ? (
                    <button
                      type="button"
                      className={projectStyles.btnOutline}
                      onClick={() => onReveal(activeNode)}
                    >
                      {t('projects.v2.library.revealInFinder')}
                    </button>
                  ) : null}
                </div>
              ) : isMarkdown ? (
                <div className="flex flex-1 min-h-0 flex-col">
                  <MarkdownArtifactStage
                    source={loaded.content}
                    title={loaded.name}
                    artifactPath={loaded.path}
                    paddingClassName="px-6 py-5"
                    dataAttributes={{
                      'data-library-preview-stage': 'markdown',
                    }}
                  />
                  {truncatedFooter}
                </div>
              ) : (
                <div className="flex flex-1 min-h-0 flex-col">
                  <div
                    className="flex-1 min-h-0 overflow-y-auto p-5"
                    data-library-preview-stage="code"
                  >
                    <StandardCodeBlock
                      language={inferCodeLanguage(loaded.name, loaded.mimeType)}
                      source={loaded.content}
                    >
                      <code>{loaded.content}</code>
                    </StandardCodeBlock>
                  </div>
                  {truncatedFooter}
                </div>
              )
            ) : null}
          </div>
        </div>
      </div>
    </>
  )
}
