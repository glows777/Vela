/**
 * Shared `<ArtifactsPanel />` used in both Herdr right drawer and Projects `SessionInspector`.
 *
 * Design invariants (Approved v3 Style A):
 * - ONE single 52px header aligned with `HerdrTopbar` (no nested double headers, no permanent side rail)
 * - Full-bleed 100% canvas with live theme sync, runtime error `Fix in chat`, and anchored warm-paper comments
 * - Zero implementation plumbing vocabulary in primary UI chrome
 */

import { Maximize2, MessageSquarePlus, Minimize2, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ArtifactSessionHandle } from '../../shared/artifacts.ts'
import { ReplyText } from '../components/streaming-markdown.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import {
  inspectorStyles as codeStyles,
  inspectorTargetKey,
} from '../inspector/inspector-styles.ts'
import { IntelligentUiContext } from '../intelligent-ui/index.ts'
import { cn } from '../ui/cn.ts'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { vela } from '../vela.ts'
import {
  type ArtifactFeedbackOutcome,
  SessionArtifactsContext,
} from './artifact-context.tsx'
import { useArtifactIframeBridge } from './artifact-iframe-bridge.ts'
import {
  ArtifactCodeView,
  ArtifactCommentNote,
  ArtifactErrorStrip,
  ArtifactOverflowMenu,
  ArtifactSwitcherPopover,
} from './artifact-stage-controls.tsx'
import {
  type ArtifactPickedElement,
  type ArtifactRuntimeError,
  artifactFeedbackPath,
  artifactHasSourceCode,
  buildArtifactRegisterInput,
  formatArtifactCommentMessage,
  formatArtifactFixMessage,
  type SessionArtifactItem,
} from './artifact-types.ts'
import { McpAppStage } from './mcp-app-stage.tsx'
import { MermaidFigure } from './mermaid-figure.tsx'
import { OpenArtifactStage } from './open-artifact-stage.tsx'
import { useLiveVelaThemeSnapshot } from './theme-sync.ts'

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

function isSandboxFramedKind(kind: SessionArtifactItem['kind']): boolean {
  return (
    kind === 'html' ||
    kind === 'jsx' ||
    kind === 'svg' ||
    kind === 'image' ||
    kind === 'pdf'
  )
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
  const [commentMode, setCommentMode] = useState(false)
  const [picked, setPicked] = useState<ArtifactPickedElement | null>(null)
  const [runtimeError, setRuntimeError] = useState<ArtifactRuntimeError | null>(
    null,
  )
  const [reloadNonce, setReloadNonce] = useState(0)
  const [oaViewUrl, setOaViewUrl] = useState<string | null>(null)
  const [registered, setRegistered] = useState<{
    id: string
    handle: ArtifactSessionHandle
  } | null>(null)
  const handle =
    active && registered?.id === active.id ? registered.handle : null
  const [loadError, setLoadError] = useState<
    | { key: 'artifacts.error.previewServiceUnavailable' }
    | { text: string }
    | null
  >(null)
  const [actionNotice, setActionNotice] = useState<string | null>(null)
  const [workspaceText, setWorkspaceText] = useState<{
    key: string
    reload: number
    content: string
  } | null>(null)
  const [copiedSource, setCopiedSource] = useState(false)
  const [canvasSize, setCanvasSize] = useState({ width: 640, height: 480 })

  const iframeRef = useRef<HTMLIFrameElement>(null)
  const canvasRef = useRef<HTMLDivElement>(null)
  const activeRef = useRef<SessionArtifactItem | null>(active)
  const handleRef = useRef<ArtifactSessionHandle | null>(null)
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  const prevActiveIdRef = useRef<string | null>(active?.id ?? null)

  activeRef.current = active
  handleRef.current = handle

  // Reset per-artifact transient UI state on selection change.
  if (prevActiveIdRef.current !== (active?.id ?? null)) {
    prevActiveIdRef.current = active?.id ?? null
    setMode('preview')
    setCommentMode(false)
    setPicked(null)
    setRuntimeError(null)
    setLoadError(null)
    setWorkspaceText(null)
    setReloadNonce(0)
    setOaViewUrl(
      active?.source.kind === 'open-artifacts' ? active.source.viewUrl : null,
    )
  }

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  // Measure canvas bounds for clamping anchored warm-paper comments.
  useEffect(() => {
    const node = canvasRef.current
    if (!node) return
    const measure = () => {
      setCanvasSize({
        width: node.clientWidth || 640,
        height: node.clientHeight || 480,
      })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const registrationKey = useMemo(() => {
    if (!active || !isSandboxFramedKind(active.kind)) return null
    if (active.source.kind === 'inline') {
      if (active.source.language === 'markdown') return null
      const { messageId, blockIndex, language, content } = active.source
      return `${scope}\0${active.id}\0inline\0${active.title}\0${messageId}\0${blockIndex}\0${language}\0${content}`
    }
    if (active.source.kind === 'workspace') {
      return `${scope}\0${active.id}\0ws\0${active.title}\0${inspectorTargetKey(active.source.target)}\0${active.source.path}\0${active.source.mime ?? ''}`
    }
    return null
  }, [scope, active])

  // Register active artifact with the main-process sandbox protocol when applicable.
  // Keyed on immutable fields so unrelated chat streaming updates never reload the iframe.
  useEffect(() => {
    const current = activeRef.current
    if (!registrationKey || !current) {
      setRegistered(null)
      setLoadError(null)
      return
    }
    const bridge = vela?.artifacts
    if (typeof bridge?.register !== 'function') {
      setRegistered(null)
      setLoadError({ key: 'artifacts.error.previewServiceUnavailable' })
      return
    }
    const registerInput = buildArtifactRegisterInput(scope, current)
    if (!registerInput) {
      setRegistered(null)
      return
    }

    let cancelled = false
    let registeredToken: string | null = null
    const activeId = current.id
    setLoadError(null)

    void bridge.register(registerInput).then(
      (created) => {
        if (cancelled) {
          void bridge.revoke(created.token).catch(() => {})
          return
        }
        registeredToken = created.token
        setRegistered({ id: activeId, handle: created })
      },
      (cause) => {
        if (!cancelled) {
          setRegistered(null)
          setLoadError({ text: errorMessage(cause) })
        }
      },
    )

    return () => {
      cancelled = true
      if (registeredToken && typeof bridge.revoke === 'function') {
        void bridge.revoke(registeredToken).catch(() => {})
      }
    }
  }, [scope, registrationKey])

  const workspaceTextKey =
    active?.source.kind === 'workspace' && artifactHasSourceCode(active.kind)
      ? `${active.id}\0${inspectorTargetKey(active.source.target)}\0${active.source.path}`
      : null
  const workspaceSource =
    workspaceText && workspaceText.key === workspaceTextKey
      ? workspaceText.content
      : null
  const workspaceTextFresh =
    workspaceText !== null &&
    workspaceText.key === workspaceTextKey &&
    workspaceText.reload === reloadNonce

  // Lazily load text source for workspace-backed artifacts when needed (Code view, Markdown, or Mermaid).
  // Keyed on `reloadNonce` so Reload invalidates cached workspace text and re-reads fresh content.
  useEffect(() => {
    const current = activeRef.current
    if (!workspaceTextKey || current?.source.kind !== 'workspace') return
    const needsText =
      mode === 'code' ||
      current.kind === 'markdown' ||
      current.kind === 'mermaid'
    if (!needsText || workspaceTextFresh) return
    let cancelled = false
    void vela.workspaceInspector
      .readFile(current.source.target, current.source.path)
      .then(
        (preview) => {
          if (!cancelled && !preview.binary) {
            setWorkspaceText({
              key: workspaceTextKey,
              reload: reloadNonce,
              content: preview.content,
            })
          }
        },
        (cause) => {
          if (!cancelled) setLoadError({ text: errorMessage(cause) })
        },
      )
    return () => {
      cancelled = true
    }
  }, [workspaceTextKey, mode, reloadNonce, workspaceTextFresh])

  const { handleIframeLoad } = useArtifactIframeBridge({
    iframeRef,
    handle,
    interactive: isBridgeInteractiveKind(active?.kind),
    previewVisible: mode === 'preview',
    commentMode,
    theme,
    onRuntimeError: setRuntimeError,
    onPickElement: setPicked,
  })

  const showTransientNotice = useCallback((message: string) => {
    setActionNotice(message)
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = setTimeout(() => setActionNotice(null), 2400)
  }, [])

  const resolveSourceText = useCallback(async (): Promise<string> => {
    if (!active) return ''
    if (active.source.kind === 'inline') return active.source.content
    if (active.source.kind !== 'workspace') return ''
    if (workspaceTextFresh && workspaceSource !== null) return workspaceSource
    const preview = await vela.workspaceInspector.readFile(
      active.source.target,
      active.source.path,
    )
    if (preview.binary) return ''
    if (workspaceTextKey) {
      setWorkspaceText({
        key: workspaceTextKey,
        reload: reloadNonce,
        content: preview.content,
      })
    }
    return preview.content
  }, [
    active,
    reloadNonce,
    workspaceSource,
    workspaceTextFresh,
    workspaceTextKey,
  ])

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
        setReloadNonce((n) => n + 1)
      },
      (cause) => showTransientNotice(errorMessage(cause)),
    )
  }, [active, showTransientNotice])

  const handlePopout = useCallback(() => {
    const current = handleRef.current
    if (!current || !vela?.artifacts?.openPopout) return
    void vela.artifacts
      .openPopout(current.token, active?.title)
      .catch((cause) => {
        showTransientNotice(errorMessage(cause))
      })
  }, [active?.title, showTransientNotice])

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
  }, [active, oaViewUrl, showTransientNotice])

  const handleReload = useCallback(() => {
    setRuntimeError(null)
    setPicked(null)
    setLoadError(null)
    setReloadNonce((n) => n + 1)
  }, [])

  const handleSubmitComment = useCallback(
    (comment: string) => {
      if (!active || !picked || !onSendFeedback) return
      const payload = formatArtifactCommentMessage({
        artifactTitle: active.title,
        artifactPath: artifactFeedbackPath(active),
        selector: picked.selector,
        textExcerpt: picked.textExcerpt,
        comment,
      })
      setPicked(null)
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
    [active, onSendFeedback, picked, showTransientNotice, t],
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

  const sourceText =
    active?.source.kind === 'inline'
      ? active.source.content
      : (workspaceSource ?? '')

  if (!active) {
    return (
      <section
        className="flex flex-1 flex-col min-h-0 bg-paper text-ink"
        data-artifacts-panel="true"
        aria-label={t('artifacts.panel.title')}
      >
        {onClose || onToggleMaximize ? (
          <header
            className="flex flex-none items-center justify-between gap-2 h-[var(--vela-header-height)] px-3.5 border-b border-b-hairline data-[maximized=true]:app-drag data-[maximized=true]:data-[sidebar-collapsed=true]:data-[mac=true]:pl-[84px]"
            data-maximized={maximized ? 'true' : undefined}
            data-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
            data-mac={isMac ? 'true' : undefined}
          >
            <h2 className="m-0 text-[length:var(--vela-text-sm)] font-semibold tracking-[-0.015em] text-ink">
              {t('artifacts.panel.title')}
            </h2>
            <div className="flex flex-none items-center gap-1 app-no-drag">
              {onClose ? (
                <button
                  type="button"
                  aria-label={t('artifacts.actions.closeArtifacts')}
                  title={t('common.action.close')}
                  onClick={onClose}
                  className="grid place-items-center size-[var(--vela-control-xs)] p-0 border-0 rounded-control bg-transparent text-muted cursor-default hover:bg-menu-hover hover:text-ink"
                >
                  <X size={14} aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </header>
        ) : null}
        <div className="flex flex-1 items-center justify-center p-6 text-center text-[length:var(--vela-text-xs)] text-muted">
          {t('artifacts.empty')}
        </div>
      </section>
    )
  }

  const hasSource = artifactHasSourceCode(active.kind)
  const canComment =
    isBridgeInteractiveKind(active.kind) &&
    mode === 'preview' &&
    Boolean(handle && onSendFeedback)
  const canOpenBrowser =
    active.source.kind === 'open-artifacts'
      ? Boolean(oaViewUrl ?? active.source.viewUrl)
      : Boolean(handle && active.kind !== 'jsx')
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
                  setPicked(null)
                }
              }}
              className="[&>label]:h-[22px] [&>label]:px-2"
              options={[
                { value: 'preview', label: t('artifacts.mode.preview') },
                { value: 'code', label: t('artifacts.mode.code') },
              ]}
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
                  if (!next) setPicked(null)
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
            canPopout={Boolean(handle)}
            canToggleNetwork={Boolean(
              handle && isBridgeInteractiveKind(active.kind),
            )}
            allowNetwork={handle?.allowNetwork === true}
            canCopySource={hasSource}
            canOpenBrowser={canOpenBrowser}
            copied={copiedSource}
            onPopout={handlePopout}
            onToggleNetwork={handleToggleNetwork}
            onReload={handleReload}
            onCopySource={handleCopySource}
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
          <MermaidFigure source={sourceText} variant="stage" />
        ) : active.kind === 'markdown' ? (
          <IntelligentUiContext.Provider value={undefined}>
            <SessionArtifactsContext.Provider value={undefined}>
              <div
                className="flex-1 min-h-0 overflow-y-auto px-7 py-6 bg-paper"
                data-artifact-markdown-preview="true"
              >
                <div className="mx-auto max-w-[720px]">
                  <ReplyText text={sourceText} live={false} />
                </div>
              </div>
            </SessionArtifactsContext.Provider>
          </IntelligentUiContext.Provider>
        ) : active.source.kind === 'open-artifacts' ? (
          <OpenArtifactStage
            scope={scope}
            url={active.source.url}
            title={active.title}
            fallbackViewUrl={active.source.viewUrl}
            reloadNonce={reloadNonce}
            theme={theme}
            onViewUrlChange={setOaViewUrl}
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
            onSendFeedback={onSendFeedback}
            onNotice={showTransientNotice}
          />
        ) : (active.kind === 'svg' || active.kind === 'image') && iframeSrc ? (
          <div
            className="flex flex-1 min-h-0 items-center justify-center overflow-auto bg-canvas p-6"
            data-artifact-media-preview={active.kind}
          >
            <img
              key={iframeSrc}
              src={iframeSrc}
              alt={active.title}
              className="max-w-full max-h-full object-contain rounded-inner"
            />
          </div>
        ) : iframeSrc ? (
          <iframe
            ref={iframeRef}
            key={`${active.id}:${reloadNonce}:${handle?.allowNetwork ? 'net' : 'off'}`}
            title={active.title}
            src={iframeSrc}
            sandbox={
              active.kind === 'pdf'
                ? undefined
                : 'allow-scripts allow-same-origin allow-forms'
            }
            onLoad={handleIframeLoad}
            className="block flex-1 size-full border-0 bg-paper"
            data-artifact-iframe="true"
          />
        ) : (
          <div className="flex flex-1 items-center justify-center p-6 text-[12px] text-muted">
            {t('artifacts.loadingPreview')}
          </div>
        )}

        {picked && commentMode ? (
          <ArtifactCommentNote
            key={`${picked.selector}:${picked.rect.x}:${picked.rect.y}`}
            picked={picked}
            containerSize={canvasSize}
            onCancel={() => setPicked(null)}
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
