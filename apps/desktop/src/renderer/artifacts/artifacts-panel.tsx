/**
 * Shared `<ArtifactsPanel />` used in both Herdr right drawer and Projects `SessionInspector`.
 *
 * Design invariants (Approved v3 Style A):
 * - ONE single 52px header aligned with `HerdrTopbar` (no nested double headers, no permanent side rail)
 * - Full-bleed 100% canvas (with Fill/Tablet/Mobile viewport switcher for HTML/JSX),
 *   live theme sync, runtime error `Fix in chat`, universal `Save as…`, and anchored warm-paper comments
 * - Zero implementation plumbing vocabulary in primary UI chrome
 */

import { Maximize2, MessageSquarePlus, Minimize2, X } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { isOfficeOrZipArtifactKind } from '../../shared/artifacts.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { inspectorStyles as codeStyles } from '../inspector/inspector-styles.ts'
import { cn } from '../ui/cn.ts'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { vela } from '../vela.ts'
import type { ArtifactFeedbackOutcome } from './artifact-context.tsx'
import { useArtifactIframeBridge } from './artifact-iframe-bridge.ts'
import {
  ArtifactCodeView,
  ArtifactCommentNote,
  ArtifactErrorStrip,
  ArtifactOverflowMenu,
  ArtifactSwitcherPopover,
  ArtifactsEmptyState,
  ArtifactViewportFrame,
  ArtifactViewportToggle,
} from './artifact-stage-controls.tsx'
import {
  type ArtifactPickedElement,
  type ArtifactRuntimeError,
  type ArtifactViewportMode,
  artifactFeedbackPath,
  artifactHasSourceCode,
  formatArtifactCommentMessage,
  formatArtifactFixMessage,
  isArtifactExportableKind,
  offsetPickedElementRect,
  type SessionArtifactItem,
  saveArtifactItem,
} from './artifact-types.ts'
import { MarkdownArtifactStage } from './markdown-artifact-stage.tsx'
import {
  captureRenderedMarkdownHtml,
  openMarkdownPopout,
} from './markdown-popout.ts'
import { McpAppStage } from './mcp-app-stage.tsx'
import { MediaArtifactStage } from './media-artifact-stage.tsx'
import { escapeHtml, openMermaidPopout } from './media-export.ts'
import { MermaidFigure } from './mermaid-figure.tsx'
import { OpenArtifactStage } from './open-artifact-stage.tsx'
import { useLiveVelaThemeSnapshot } from './theme-sync.ts'
import {
  useArtifactStageData,
  useElementSize,
  useExternalArtifactStageState,
} from './use-artifact-stage-data.ts'

export type ArtifactsPanelProps = {
  scope: string
  artifacts: readonly SessionArtifactItem[]
  activeArtifactId: string | null
  onSelectArtifact: (id: string) => void
  onSendFeedback?: (
    text: string,
    mode?: 'send' | 'draft',
  ) => Promise<ArtifactFeedbackOutcome> | ArtifactFeedbackOutcome
  /** Window-level controls provided when `<ArtifactsPanel />` owns the full right drawer header. */
  maximized?: boolean
  sidebarCollapsed?: boolean
  isMac?: boolean
  onToggleMaximize?: () => void
  onClose?: () => void
}

function isBridgeInteractiveKind(
  kind: SessionArtifactItem['kind'] | undefined,
): boolean {
  return kind === 'html' || kind === 'jsx'
}

export function ArtifactsPanel({
  scope,
  artifacts,
  activeArtifactId,
  onSelectArtifact,
  onSendFeedback,
  maximized = false,
  sidebarCollapsed = false,
  isMac = false,
  onToggleMaximize,
  onClose,
}: ArtifactsPanelProps) {
  const { t } = useI18n()
  const theme = useLiveVelaThemeSnapshot()
  const active = useMemo(
    () =>
      artifacts.find((item) => item.id === activeArtifactId) ??
      artifacts.at(-1) ??
      null,
    [artifacts, activeArtifactId],
  )

  const [mode, setMode] = useState<'preview' | 'code'>('preview')
  const [viewport, setViewport] = useState<ArtifactViewportMode>('fill')
  const [commentMode, setCommentMode] = useState(false)
  // Iframe-local pick; the note position is projected from it on every layout change.
  const [rawPicked, setRawPicked] = useState<ArtifactPickedElement | null>(null)
  const [pickKey, setPickKey] = useState(0)
  const [projectedPick, setProjectedPick] =
    useState<ArtifactPickedElement | null>(null)
  const [runtimeError, setRuntimeError] = useState<ArtifactRuntimeError | null>(
    null,
  )
  const [reloadNonce, setReloadNonce] = useState(0)
  const [actionNotice, setActionNotice] = useState<string | null>(null)
  const [copiedSource, setCopiedSource] = useState(false)

  const iframeRef = useRef<HTMLIFrameElement>(null)
  const canvasRef = useRef<HTMLDivElement>(null)
  const canvasSize = useElementSize(canvasRef)
  const markdownContentRef = useRef<HTMLDivElement | null>(null)
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const prevActiveIdRef = useRef<string | null>(active?.id ?? null)

  const {
    handle,
    handleRef,
    setRegistered,
    loadError,
    setLoadError,
    sourceText,
    resolveSourceText,
    resetForActiveChange,
  } = useArtifactStageData({ scope, active, mode, reloadNonce })

  // Reset per-artifact transient UI state on selection change.
  if (prevActiveIdRef.current !== (active?.id ?? null)) {
    prevActiveIdRef.current = active?.id ?? null
    setMode('preview')
    setViewport('fill')
    setCommentMode(false)
    setRawPicked(null)
    setRuntimeError(null)
    setReloadNonce(0)
    setActionNotice(null)
    if (noticeTimerRef.current) {
      clearTimeout(noticeTimerRef.current)
      noticeTimerRef.current = undefined
    }
    resetForActiveChange()
  }

  const {
    oaViewUrl,
    oaEmbedUrl,
    mcpAppHandle,
    handleOaViewUrlChange,
    handleOaEmbedUrlChange,
    handleMcpAppHandleChange,
  } = useExternalArtifactStageState({ scope, active, reloadNonce })

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  // Re-project before paint whenever the canvas or the (scaled) iframe resizes,
  // so an open note follows its element through separator drags and Expand.
  useLayoutEffect(() => {
    const iframeEl = iframeRef.current
    const canvasEl = canvasRef.current
    if (!rawPicked || !iframeEl || !canvasEl) {
      setProjectedPick(rawPicked)
      return
    }
    const project = () => {
      if (!iframeEl.isConnected || !canvasEl.isConnected) return
      setProjectedPick(
        offsetPickedElementRect(
          rawPicked,
          iframeEl.getBoundingClientRect(),
          canvasEl.getBoundingClientRect(),
          { width: iframeEl.offsetWidth, height: iframeEl.offsetHeight },
        ),
      )
    }
    project()
    // `ArtifactViewportFrame` observed its area first, so its scale is applied
    // before this observer reads the iframe bounds in the same frame.
    const observer = new ResizeObserver(project)
    observer.observe(canvasEl)
    observer.observe(iframeEl)
    return () => observer.disconnect()
  }, [rawPicked])

  const handleNewPick = useCallback((picked: ArtifactPickedElement) => {
    setRawPicked(picked)
    setPickKey((n) => n + 1)
  }, [])

  const handlePickRectUpdate = useCallback(
    (rect: ArtifactPickedElement['rect']) => {
      setRawPicked((prev) => (prev ? { ...prev, rect } : null))
    },
    [],
  )

  const { handleIframeLoad } = useArtifactIframeBridge({
    iframeRef,
    handle,
    interactive: isBridgeInteractiveKind(active?.kind),
    themeSync:
      isBridgeInteractiveKind(active?.kind) ||
      isOfficeOrZipArtifactKind(active?.kind),
    previewVisible: mode === 'preview',
    commentMode,
    theme,
    onRuntimeError: setRuntimeError,
    onPickElement: handleNewPick,
    onPickRectUpdate: handlePickRectUpdate,
  })

  const showTransientNotice = useCallback((message: string) => {
    setActionNotice(message)
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = setTimeout(() => setActionNotice(null), 2400)
  }, [])

  const resolveSvgText = useCallback(async (): Promise<string> => {
    if (!active) return ''
    if (active.source.kind === 'inline') return active.source.content
    const current = handleRef.current
    if (current && typeof vela?.artifacts?.readText === 'function') {
      return vela.artifacts.readText(current.token)
    }
    return resolveSourceText()
  }, [active, handleRef, resolveSourceText])
  const handleCopySource = useCallback(() => {
    void resolveSourceText()
      .then((text) => vela.copyMessageCode(text))
      .then(
        () => {
          setCopiedSource(true)
          if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
          copyTimerRef.current = setTimeout(() => setCopiedSource(false), 1600)
        },
        (cause) => showTransientNotice(errorMessage(cause)),
      )
  }, [resolveSourceText, showTransientNotice])

  const handleSaveAs = useCallback(() => {
    const bridge = vela?.artifacts
    if (!active || !bridge?.saveFile) return
    void saveArtifactItem({
      bridge,
      scope,
      item: active,
      activeHandle: handleRef.current,
      resolveSourceText,
    }).then(
      (result) => {
        if (result.saved) {
          showTransientNotice(t('artifacts.feedback.saved'))
        }
      },
      (cause) => showTransientNotice(errorMessage(cause)),
    )
  }, [active, handleRef, resolveSourceText, scope, showTransientNotice, t])

  const handleToggleNetwork = useCallback(() => {
    const current = handleRef.current
    if (!current || !active || !vela?.artifacts) return
    const activeId = active.id
    const token = current.token
    const nextAllow = !current.allowNetwork
    void vela.artifacts.setNetwork(token, nextAllow).then(
      (updated) => {
        if (handleRef.current?.token !== token) return
        setRegistered({ id: activeId, handle: updated })
        setRuntimeError(null)
        setRawPicked(null)
        setReloadNonce((n) => n + 1)
      },
      (cause) => showTransientNotice(errorMessage(cause)),
    )
  }, [active, handleRef, setRegistered, showTransientNotice])

  const handlePopout = useCallback(() => {
    const bridge = vela?.artifacts
    if (!active || !bridge) return

    if (active.kind === 'mermaid') {
      if (typeof bridge.register !== 'function' || !bridge.openPopout) return
      const targetTitle = active.title
      const targetId = active.id
      void resolveSourceText()
        .then((source) =>
          openMermaidPopout({
            bridge,
            scope,
            artifactId: targetId,
            title: targetTitle,
            source,
            theme,
            labels: {
              fit: t('artifacts.canvas.fit'),
              actualSize: t('artifacts.canvas.actualSize'),
              zoomIn: t('artifacts.canvas.zoomIn'),
              zoomOut: t('artifacts.canvas.zoomOut'),
            },
          }),
        )
        .catch((cause) => showTransientNotice(errorMessage(cause)))
      return
    }

    if (active.kind === 'markdown') {
      if (typeof bridge.register !== 'function' || !bridge.openPopout) return
      const targetTitle = active.title
      const targetId = active.id
      const domNode = markdownContentRef.current
      const fragmentPromise = domNode
        ? Promise.resolve(captureRenderedMarkdownHtml(domNode))
        : resolveSourceText().then(
            (source) => `<pre><code>${escapeHtml(source)}</code></pre>`,
          )
      void fragmentPromise
        .then((htmlFragment) =>
          openMarkdownPopout({
            bridge,
            scope,
            artifactId: targetId,
            title: targetTitle,
            htmlFragment,
            theme,
          }),
        )
        .catch((cause) => showTransientNotice(errorMessage(cause)))
      return
    }

    if (active.source.kind === 'open-artifacts') {
      if (!oaEmbedUrl || typeof bridge.openPopoutUrl !== 'function') return
      void bridge
        .openPopoutUrl({
          scope,
          artifactId: active.source.artifactId,
          url: oaEmbedUrl,
          title: active.title,
        })
        .catch((cause) => showTransientNotice(errorMessage(cause)))
      return
    }

    if (active.source.kind === 'mcp-app') {
      if (!mcpAppHandle || typeof bridge.openMcpAppPopout !== 'function') return
      void bridge
        .openMcpAppPopout({
          token: mcpAppHandle.artifact.token,
          title: active.title,
          theme: theme.appearance,
          toolArguments: active.source.toolArguments,
          toolResult: active.source.toolResult,
        })
        .catch((cause) => showTransientNotice(errorMessage(cause)))
      return
    }

    const current = handleRef.current
    if (!current || !bridge.openPopout) return
    void bridge.openPopout(current.token, active.title).catch((cause) => {
      showTransientNotice(errorMessage(cause))
    })
  }, [
    active,
    handleRef,
    mcpAppHandle,
    oaEmbedUrl,
    resolveSourceText,
    scope,
    showTransientNotice,
    t,
    theme,
  ])

  const handleOpenInBrowser = useCallback(() => {
    if (active?.source.kind === 'open-artifacts') {
      const targetUrl = oaViewUrl ?? active.source.viewUrl
      if (!targetUrl) return
      void vela.openMessageLink(targetUrl).catch((cause) => {
        showTransientNotice(errorMessage(cause))
      })
      return
    }
    const current = handleRef.current
    if (!current || !vela?.artifacts?.openInBrowser) return
    void vela.artifacts.openInBrowser(current.token).catch((cause) => {
      showTransientNotice(errorMessage(cause))
    })
  }, [active, handleRef, oaViewUrl, showTransientNotice])

  const handleReload = useCallback(() => {
    setRuntimeError(null)
    setRawPicked(null)
    setLoadError(null)
    setReloadNonce((n) => n + 1)
  }, [setLoadError])

  const handleSubmitComment = useCallback(
    (comment: string) => {
      if (!active || !rawPicked || !onSendFeedback) return
      const payload = formatArtifactCommentMessage({
        artifactTitle: active.title,
        artifactPath: artifactFeedbackPath(active),
        selector: rawPicked.selector,
        textExcerpt: rawPicked.textExcerpt,
        comment,
      })
      setRawPicked(null)
      setCommentMode(false)
      void Promise.resolve(onSendFeedback(payload, 'send')).then(
        (outcome) =>
          showTransientNotice(
            outcome === 'drafted'
              ? t('artifacts.feedback.drafted')
              : t('artifacts.feedback.sent'),
          ),
        (cause) => showTransientNotice(errorMessage(cause)),
      )
    },
    [active, onSendFeedback, rawPicked, showTransientNotice, t],
  )

  const handleFixInChat = useCallback(() => {
    if (!active || !runtimeError || !onSendFeedback) return
    const location =
      runtimeError.lineno !== undefined
        ? `${runtimeError.filename ? `${runtimeError.filename}:` : 'line '}${runtimeError.lineno}${runtimeError.colno !== undefined ? `:${runtimeError.colno}` : ''}`
        : undefined
    const payload = formatArtifactFixMessage({
      artifactTitle: active.title,
      artifactPath: artifactFeedbackPath(active),
      message: runtimeError.message,
      location,
      stack: runtimeError.stack,
    })
    setRuntimeError(null)
    void Promise.resolve(onSendFeedback(payload, 'send')).then(
      (outcome) => {
        if (outcome === 'drafted')
          showTransientNotice(t('artifacts.feedback.drafted'))
      },
      (cause) => showTransientNotice(errorMessage(cause)),
    )
  }, [active, onSendFeedback, runtimeError, showTransientNotice, t])

  if (!active) {
    return (
      <ArtifactsEmptyState
        maximized={maximized}
        sidebarCollapsed={sidebarCollapsed}
        isMac={isMac}
        onClose={onClose}
        showHeader={Boolean(onClose || onToggleMaximize)}
      />
    )
  }

  const hasSource = artifactHasSourceCode(active.kind)
  const isInteractivePreview =
    isBridgeInteractiveKind(active.kind) && mode === 'preview'
  const canComment = isInteractivePreview && Boolean(handle && onSendFeedback)
  const canPopout =
    Boolean(handle) ||
    active.kind === 'mermaid' ||
    active.kind === 'markdown' ||
    (active.source.kind === 'open-artifacts' && Boolean(oaEmbedUrl)) ||
    (active.source.kind === 'mcp-app' && Boolean(mcpAppHandle))
  const canSaveAs =
    isArtifactExportableKind(active.kind) &&
    (active.kind === 'markdown' || active.kind === 'mermaid' || Boolean(handle))
  const canOpenBrowser =
    active.source.kind === 'open-artifacts'
      ? Boolean(oaViewUrl ?? active.source.viewUrl)
      : Boolean(
          handle &&
            active.kind !== 'jsx' &&
            !isOfficeOrZipArtifactKind(active.kind),
        )
  const iframeSrc = handle
    ? reloadNonce > 0
      ? `${handle.url}?r=${reloadNonce}`
      : handle.url
    : undefined

  return (
    <section
      className="@container flex flex-1 flex-col min-h-0 overflow-hidden bg-paper text-ink"
      data-artifacts-panel="true"
      data-artifact-active={active.id}
      aria-label={t('artifacts.panel.title')}
    >
      <header
        data-artifacts-header="true"
        data-maximized={maximized ? 'true' : undefined}
        data-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
        data-mac={isMac ? 'true' : undefined}
        className="flex flex-none items-center justify-between gap-2 h-[var(--vela-header-height)] px-3 border-b border-b-hairline bg-paper data-[maximized=true]:app-drag data-[maximized=true]:data-[sidebar-collapsed=true]:data-[mac=true]:pl-[84px]"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <ArtifactSwitcherPopover
            artifacts={artifacts}
            active={active}
            onSelect={onSelectArtifact}
          />
          {actionNotice ? (
            <span
              role="status"
              className="flex-none truncate text-[11px] font-medium text-teal"
            >
              {actionNotice}
            </span>
          ) : null}
        </div>

        <div className="flex flex-none items-center gap-1 app-no-drag">
          {hasSource ? (
            <MacSegmented<'preview' | 'code'>
              label={t('artifacts.mode.viewModeAria')}
              value={mode}
              onChange={(next) => {
                setMode(next)
                if (next === 'code') {
                  setCommentMode(false)
                  setRawPicked(null)
                }
              }}
              className="[&>label]:h-[22px] [&>label]:px-2"
              options={[
                { value: 'preview', label: t('artifacts.mode.preview') },
                { value: 'code', label: t('artifacts.mode.code') },
              ]}
            />
          ) : null}

          {isInteractivePreview ? (
            <ArtifactViewportToggle
              value={viewport}
              onChange={(next) => {
                setViewport(next)
                setRawPicked(null)
              }}
            />
          ) : null}

          {canComment ? (
            <button
              type="button"
              data-artifact-comment-toggle="true"
              aria-label={
                commentMode
                  ? t('artifacts.actions.exitCommentMode')
                  : t('artifacts.actions.comment')
              }
              aria-pressed={commentMode}
              title={
                commentMode
                  ? t('artifacts.actions.exitCommentMode')
                  : t('artifacts.actions.commentOnElement')
              }
              onClick={() => {
                setCommentMode((prev) => {
                  const next = !prev
                  if (!next) setRawPicked(null)
                  return next
                })
              }}
              className={cn(
                'inline-flex items-center gap-1 h-[26px] px-1.5 @[500px]:px-2 rounded-control border text-[11.5px] font-medium cursor-default transition-colors duration-micro ease-standard',
                commentMode
                  ? 'border-border-strong bg-nav-selected text-on-nav-selected'
                  : 'border-transparent bg-transparent text-muted hover:bg-menu-hover hover:text-ink',
              )}
            >
              <MessageSquarePlus size={13} aria-hidden="true" />
              <span className="hidden @[500px]:inline">
                {t('artifacts.actions.comment')}
              </span>
            </button>
          ) : null}

          <ArtifactOverflowMenu
            canPopout={canPopout}
            canToggleNetwork={Boolean(
              handle && isBridgeInteractiveKind(active.kind),
            )}
            allowNetwork={handle?.allowNetwork === true}
            canCopySource={hasSource}
            canSaveAs={canSaveAs}
            canOpenBrowser={canOpenBrowser}
            copied={copiedSource}
            onPopout={handlePopout}
            onToggleNetwork={handleToggleNetwork}
            onReload={handleReload}
            onCopySource={handleCopySource}
            onSaveAs={handleSaveAs}
            onOpenInBrowser={handleOpenInBrowser}
          />

          {onToggleMaximize ? (
            <button
              type="button"
              aria-label={
                maximized
                  ? t('artifacts.actions.restoreSplitView')
                  : t('artifacts.actions.expandDrawer')
              }
              aria-pressed={maximized}
              title={
                maximized
                  ? t('artifacts.actions.restoreSplit')
                  : t('artifacts.actions.expand')
              }
              onMouseDown={(event) => event.preventDefault()}
              onClick={onToggleMaximize}
              className="grid flex-none place-items-center size-[var(--vela-control-xs)] p-0 border-0 rounded-control bg-transparent text-muted cursor-default hover:bg-menu-hover hover:text-ink"
            >
              {maximized ? (
                <Minimize2 size={13.5} aria-hidden="true" />
              ) : (
                <Maximize2 size={13.5} aria-hidden="true" />
              )}
            </button>
          ) : null}

          {onClose ? (
            <button
              type="button"
              aria-label={t('artifacts.actions.closeDrawer')}
              title={t('artifacts.actions.closeDrawer')}
              onMouseDown={(event) => event.preventDefault()}
              onClick={onClose}
              className="grid flex-none place-items-center size-[var(--vela-control-xs)] p-0 border-0 rounded-control bg-transparent text-muted cursor-default hover:bg-menu-hover hover:text-ink"
            >
              <X size={14} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </header>

      <div
        ref={canvasRef}
        className="relative flex flex-1 flex-col min-h-0 overflow-hidden bg-paper"
        data-artifacts-canvas="true"
      >
        {loadError ? (
          <div className={codeStyles.alert} role="alert">
            <span>
              {'key' in loadError ? t(loadError.key) : loadError.text}
            </span>
          </div>
        ) : null}

        {mode === 'code' && hasSource ? (
          <ArtifactCodeView
            title={active.title}
            sourceText={sourceText}
            language={active.codeLanguage}
          />
        ) : active.kind === 'mermaid' ? (
          <MermaidFigure
            source={sourceText}
            title={active.title}
            variant="stage"
          />
        ) : active.kind === 'markdown' ? (
          <MarkdownArtifactStage
            source={sourceText}
            title={active.title}
            artifactPath={artifactFeedbackPath(active)}
            onSendFeedback={onSendFeedback}
            onNotice={showTransientNotice}
            contentElementRef={markdownContentRef}
            dataAttributes={{ 'data-artifact-markdown-preview': 'true' }}
          />
        ) : active.source.kind === 'open-artifacts' ? (
          <OpenArtifactStage
            scope={scope}
            url={active.source.url}
            title={active.title}
            fallbackViewUrl={active.source.viewUrl}
            reloadNonce={reloadNonce}
            theme={theme}
            onViewUrlChange={handleOaViewUrlChange}
            onEmbedUrlChange={handleOaEmbedUrlChange}
            onSendFeedback={onSendFeedback}
            onNotice={showTransientNotice}
            onClose={onClose}
          />
        ) : active.source.kind === 'mcp-app' ? (
          <McpAppStage
            scope={scope}
            server={active.source.server}
            tool={active.source.tool}
            resourceUri={active.source.resourceUri}
            title={active.title}
            cwd={active.source.cwd}
            sessionId={active.source.sessionId}
            toolArguments={active.source.toolArguments}
            toolResult={active.source.toolResult}
            reloadNonce={reloadNonce}
            theme={theme}
            onHandleChange={handleMcpAppHandleChange}
            onSendFeedback={onSendFeedback}
            onNotice={showTransientNotice}
          />
        ) : (active.kind === 'svg' || active.kind === 'image') && iframeSrc ? (
          <MediaArtifactStage
            kind={active.kind}
            src={iframeSrc}
            title={active.title}
            token={handle?.token}
            resolveSvgText={active.kind === 'svg' ? resolveSvgText : undefined}
            dataAttributes={{ 'data-artifact-media-preview': active.kind }}
          />
        ) : iframeSrc ? (
          <ArtifactViewportFrame
            interactive={isInteractivePreview}
            viewport={viewport}
          >
            <iframe
              ref={iframeRef}
              key={`${active.id}:${reloadNonce}:${handle?.allowNetwork ? 'net' : 'off'}`}
              title={active.title}
              src={iframeSrc}
              sandbox={
                active.kind === 'pdf'
                  ? undefined
                  : isOfficeOrZipArtifactKind(active.kind)
                    ? 'allow-scripts allow-same-origin'
                    : 'allow-scripts allow-same-origin allow-forms'
              }
              onLoad={handleIframeLoad}
              className="block flex-1 size-full border-0 bg-paper"
              data-artifact-iframe="true"
            />
          </ArtifactViewportFrame>
        ) : (
          <div className="flex flex-1 items-center justify-center p-6 text-[12px] text-muted">
            {t('artifacts.loadingPreview')}
          </div>
        )}

        {rawPicked && projectedPick && commentMode ? (
          <ArtifactCommentNote
            key={pickKey}
            picked={projectedPick}
            containerSize={canvasSize}
            onCancel={() => setRawPicked(null)}
            onSubmit={handleSubmitComment}
          />
        ) : null}
      </div>

      {runtimeError ? (
        <ArtifactErrorStrip
          error={runtimeError}
          onFixInChat={handleFixInChat}
          onDismiss={() => setRuntimeError(null)}
        />
      ) : null}
    </section>
  )
}
