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
import {
  ARTIFACT_BRIDGE_SOURCE,
  type ArtifactBridgeEvent,
  type ArtifactHostCommand,
  type ArtifactSessionHandle,
} from '../../shared/artifacts.ts'
import { tokenizeCode } from '../components/code-highlight.ts'
import { ReplyText } from '../components/streaming-markdown.tsx'
import { errorMessage } from '../errors.ts'
import { splitTokensIntoLines } from '../inspector/files-helpers.ts'
import {
  inspectorStyles as codeStyles,
  inspectorTargetKey,
  SYNTAX_TOKEN_CLASS,
} from '../inspector/inspector-styles.ts'
import { cn } from '../ui/cn.ts'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { vela } from '../vela.ts'
import { SessionArtifactsContext } from './artifact-context.tsx'
import {
  ArtifactCommentNote,
  ArtifactErrorStrip,
  ArtifactOverflowMenu,
  ArtifactSwitcherPopover,
} from './artifact-stage-controls.tsx'
import {
  type ArtifactPickedElement,
  type ArtifactRuntimeError,
  artifactHasSourceCode,
  formatArtifactCommentMessage,
  formatArtifactFixMessage,
  type SessionArtifactItem,
} from './artifact-types.ts'
import { MermaidFigure } from './mermaid-figure.tsx'
import { useLiveVelaThemeSnapshot } from './theme-sync.ts'

export type ArtifactsPanelProps = {
  scope: string
  artifacts: readonly SessionArtifactItem[]
  activeArtifactId: string | null
  onSelectArtifact: (id: string) => void
  onSendFeedback?: (
    text: string,
    mode?: 'send' | 'draft',
  ) => Promise<void> | void
  /** Window-level controls provided when `<ArtifactsPanel />` owns the full right drawer header. */
  maximized?: boolean
  sidebarCollapsed?: boolean
  isMac?: boolean
  onToggleMaximize?: () => void
  onClose?: () => void
}

function isSandboxFramedKind(kind: SessionArtifactItem['kind']): boolean {
  return kind === 'html' || kind === 'svg' || kind === 'image' || kind === 'pdf'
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
  const theme = useLiveVelaThemeSnapshot()
  const active = useMemo(
    () =>
      artifacts.find((item) => item.id === activeArtifactId) ??
      artifacts.at(-1) ??
      null,
    [artifacts, activeArtifactId],
  )

  const [mode, setMode] = useState<'preview' | 'code'>(() =>
    active?.kind === 'jsx' ? 'code' : 'preview',
  )
  const [commentMode, setCommentMode] = useState(false)
  const [picked, setPicked] = useState<ArtifactPickedElement | null>(null)
  const [runtimeError, setRuntimeError] = useState<ArtifactRuntimeError | null>(
    null,
  )
  const [reloadNonce, setReloadNonce] = useState(0)
  const [registered, setRegistered] = useState<{
    id: string
    handle: ArtifactSessionHandle
  } | null>(null)
  const handle =
    active && registered?.id === active.id ? registered.handle : null
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionNotice, setActionNotice] = useState<string | null>(null)
  const [workspaceSource, setWorkspaceSource] = useState<string | null>(null)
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
    setMode(active?.kind === 'jsx' ? 'code' : 'preview')
    setCommentMode(false)
    setPicked(null)
    setRuntimeError(null)
    setLoadError(null)
    setWorkspaceSource(null)
    setReloadNonce(0)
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
    return `${scope}\0${active.id}\0ws\0${active.title}\0${inspectorTargetKey(active.source.target)}\0${active.source.path}\0${active.source.mime ?? ''}`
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
      setLoadError('Preview service is unavailable')
      return
    }
    const src = current.source
    const registerInput =
      src.kind === 'inline' && src.language !== 'markdown'
        ? {
            scope,
            title: current.title,
            source: {
              kind: 'inline' as const,
              messageId: src.messageId,
              blockIndex: src.blockIndex,
              language: src.language,
            },
            content: src.content,
          }
        : src.kind === 'workspace'
          ? {
              scope,
              title: current.title,
              source: {
                kind: 'workspace' as const,
                target: src.target,
                path: src.path,
                mime: src.mime,
              },
            }
          : null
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
          setLoadError(errorMessage(cause))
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

  // Lazily load text source for workspace-backed artifacts when needed (Code view or Markdown preview).
  useEffect(() => {
    const current = activeRef.current
    if (!workspaceTextKey || current?.source.kind !== 'workspace') return
    const needsText =
      mode === 'code' ||
      current.kind === 'markdown' ||
      current.kind === 'mermaid'
    if (!needsText || workspaceSource !== null) return
    let cancelled = false
    void vela.workspaceInspector
      .readFile(current.source.target, current.source.path)
      .then(
        (preview) => {
          if (!cancelled && !preview.binary) {
            setWorkspaceSource(preview.content)
          }
        },
        (cause) => {
          if (!cancelled) setLoadError(errorMessage(cause))
        },
      )
    return () => {
      cancelled = true
    }
  }, [workspaceTextKey, mode, workspaceSource])

  const postToIframe = useCallback((command: ArtifactHostCommand) => {
    const win = iframeRef.current?.contentWindow
    const current = handleRef.current
    if (!win || !current) return
    try {
      win.postMessage(command, current.origin)
    } catch {
      // Ignore postMessage failure if the frame is navigating or unloaded.
    }
  }, [])

  // Push live theme updates into HTML iframes whenever Light/Dark/Preset changes.
  useEffect(() => {
    if (!handle || active?.kind !== 'html' || mode !== 'preview') return
    postToIframe({
      source: ARTIFACT_BRIDGE_SOURCE,
      type: 'theme',
      appearance: theme.appearance,
      tokens: theme.tokens,
    })
  }, [handle, active?.kind, mode, theme, postToIframe])

  // Push pick-element comment mode toggle into HTML iframes.
  useEffect(() => {
    if (!handle || active?.kind !== 'html' || mode !== 'preview') return
    postToIframe({
      source: ARTIFACT_BRIDGE_SOURCE,
      type: 'pick-mode',
      enabled: commentMode,
    })
  }, [handle, active?.kind, mode, commentMode, postToIframe])

  // Listen for runtime error & element pick messages strictly matching the active iframe & token.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const current = handleRef.current
      if (!current) return
      if (event.source !== iframeRef.current?.contentWindow) return
      if (event.origin !== current.origin) return
      const data = event.data as Partial<ArtifactBridgeEvent> | null
      if (
        !data ||
        typeof data !== 'object' ||
        data.source !== ARTIFACT_BRIDGE_SOURCE ||
        data.token !== current.token
      ) {
        return
      }
      if (data.type === 'error' && typeof data.message === 'string') {
        setRuntimeError({
          id: `${Date.now()}:${Math.random().toString(36).slice(2, 7)}`,
          message: data.message,
          filename:
            typeof data.filename === 'string' ? data.filename : undefined,
          lineno: typeof data.lineno === 'number' ? data.lineno : undefined,
          colno: typeof data.colno === 'number' ? data.colno : undefined,
          stack: typeof data.stack === 'string' ? data.stack : undefined,
        })
      } else if (
        data.type === 'pick' &&
        typeof data.selector === 'string' &&
        data.rect &&
        typeof data.rect.x === 'number'
      ) {
        setPicked({
          selector: data.selector,
          textExcerpt:
            typeof data.textExcerpt === 'string' ? data.textExcerpt : '',
          rect: {
            x: data.rect.x,
            y: data.rect.y,
            width: data.rect.width,
            height: data.rect.height,
          },
        })
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])

  const showTransientNotice = useCallback((message: string) => {
    setActionNotice(message)
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = setTimeout(() => setActionNotice(null), 2400)
  }, [])

  const handleIframeLoad = useCallback(() => {
    if (active?.kind !== 'html') return
    postToIframe({
      source: ARTIFACT_BRIDGE_SOURCE,
      type: 'theme',
      appearance: theme.appearance,
      tokens: theme.tokens,
    })
    if (commentMode) {
      postToIframe({
        source: ARTIFACT_BRIDGE_SOURCE,
        type: 'pick-mode',
        enabled: true,
      })
    }
  }, [active?.kind, commentMode, postToIframe, theme])

  const resolveSourceText = useCallback(async (): Promise<string> => {
    if (!active) return ''
    if (active.source.kind === 'inline') return active.source.content
    if (workspaceSource !== null) return workspaceSource
    const preview = await vela.workspaceInspector.readFile(
      active.source.target,
      active.source.path,
    )
    if (preview.binary) return ''
    setWorkspaceSource(preview.content)
    return preview.content
  }, [active, workspaceSource])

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
    const current = handleRef.current
    if (!current || !vela?.artifacts?.openInBrowser) return
    void vela.artifacts.openInBrowser(current.token).catch((cause) => {
      showTransientNotice(errorMessage(cause))
    })
  }, [showTransientNotice])

  const handleReload = useCallback(() => {
    setRuntimeError(null)
    setPicked(null)
    setReloadNonce((n) => n + 1)
  }, [])

  const handleSubmitComment = useCallback(
    (comment: string) => {
      if (!active || !picked || !onSendFeedback) return
      const payload = formatArtifactCommentMessage({
        artifactTitle: active.title,
        artifactPath:
          active.source.kind === 'workspace'
            ? active.source.path
            : active.source.displayPath,
        selector: picked.selector,
        textExcerpt: picked.textExcerpt,
        comment,
      })
      setPicked(null)
      setCommentMode(false)
      void Promise.resolve(onSendFeedback(payload, 'send')).then(
        () => showTransientNotice('✓ Sent to agent'),
        (cause) => showTransientNotice(errorMessage(cause)),
      )
    },
    [active, onSendFeedback, picked, showTransientNotice],
  )

  const handleFixInChat = useCallback(() => {
    if (!active || !runtimeError || !onSendFeedback) return
    const location =
      runtimeError.lineno !== undefined
        ? `${runtimeError.filename ? `${runtimeError.filename}:` : 'line '}${runtimeError.lineno}${runtimeError.colno !== undefined ? `:${runtimeError.colno}` : ''}`
        : undefined
    const payload = formatArtifactFixMessage({
      artifactTitle: active.title,
      artifactPath:
        active.source.kind === 'workspace'
          ? active.source.path
          : active.source.displayPath,
      message: runtimeError.message,
      location,
      stack: runtimeError.stack,
    })
    setRuntimeError(null)
    void Promise.resolve(onSendFeedback(payload, 'send')).catch((cause) => {
      showTransientNotice(errorMessage(cause))
    })
  }, [active, onSendFeedback, runtimeError, showTransientNotice])

  const sourceText =
    active?.source.kind === 'inline'
      ? active.source.content
      : (workspaceSource ?? '')

  const highlightedLines = useMemo(() => {
    if (!active || mode !== 'code' || !sourceText) return []
    const tokens = tokenizeCode(sourceText, active.codeLanguage)
    return splitTokensIntoLines(tokens)
  }, [active, mode, sourceText])

  if (!active) {
    return (
      <section
        className="flex flex-1 flex-col min-h-0 bg-paper text-ink"
        data-artifacts-panel="true"
        aria-label="Artifacts"
      >
        {onClose || onToggleMaximize ? (
          <header
            className="flex flex-none items-center justify-between gap-2 h-[var(--vela-header-height)] px-3.5 border-b border-b-hairline data-[maximized=true]:app-drag data-[maximized=true]:data-[sidebar-collapsed=true]:data-[mac=true]:pl-[84px]"
            data-maximized={maximized ? 'true' : undefined}
            data-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
            data-mac={isMac ? 'true' : undefined}
          >
            <h2 className="m-0 text-[length:var(--vela-text-sm)] font-semibold tracking-[-0.015em] text-ink">
              Artifacts
            </h2>
            <div className="flex flex-none items-center gap-1 app-no-drag">
              {onClose ? (
                <button
                  type="button"
                  aria-label="Close artifacts"
                  title="Close"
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
          No artifacts in this session yet.
        </div>
      </section>
    )
  }

  const hasSource = artifactHasSourceCode(active.kind)
  const canComment =
    active.kind === 'html' &&
    mode === 'preview' &&
    Boolean(handle && onSendFeedback)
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
      aria-label="Artifacts"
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
              label="Artifact view mode"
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
                { value: 'preview', label: 'Preview' },
                { value: 'code', label: 'Code' },
              ]}
            />
          ) : null}

          {canComment ? (
            <button
              type="button"
              data-artifact-comment-toggle="true"
              aria-label={commentMode ? 'Exit comment mode' : 'Comment'}
              aria-pressed={commentMode}
              title={commentMode ? 'Exit comment mode' : 'Comment on element'}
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
              <span className="hidden @[500px]:inline">Comment</span>
            </button>
          ) : null}

          <ArtifactOverflowMenu
            canPopout={Boolean(handle)}
            canToggleNetwork={Boolean(handle && active.kind === 'html')}
            allowNetwork={handle?.allowNetwork === true}
            canCopySource={hasSource}
            canOpenBrowser={Boolean(handle)}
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
              aria-label={maximized ? 'Restore split view' : 'Expand drawer'}
              aria-pressed={maximized}
              title={maximized ? 'Restore split' : 'Expand'}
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
              aria-label="Close drawer"
              title="Close drawer"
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
            <span>{loadError}</span>
          </div>
        ) : null}

        {mode === 'code' && hasSource ? (
          <div className={codeStyles.codeScroll}>
            <table
              className={codeStyles.codeTable}
              aria-label={`Source code for ${active.title}`}
            >
              <tbody>
                {highlightedLines.map((line) => (
                  <tr key={line.lineNumber}>
                    <td className={codeStyles.gutter} aria-hidden="true">
                      {line.lineNumber}
                    </td>
                    <td className={codeStyles.codeCell}>
                      {line.spans.length === 0
                        ? ' '
                        : line.spans.map((span) =>
                            span.kind === 'plain' ? (
                              <span key={span.key}>{span.text}</span>
                            ) : (
                              <span
                                key={span.key}
                                className={SYNTAX_TOKEN_CLASS[span.kind]}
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
        ) : active.kind === 'mermaid' ? (
          <MermaidFigure source={sourceText} variant="stage" />
        ) : active.kind === 'markdown' ? (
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
        ) : active.kind === 'jsx' ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
            <p className="m-0 text-[13px] font-medium text-ink">
              Component source preview
            </p>
            <p className="m-0 max-w-[320px] text-[12px] text-muted">
              Switch to Code to inspect and copy this component.
            </p>
          </div>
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
                : 'allow-scripts allow-same-origin allow-forms allow-downloads'
            }
            onLoad={handleIframeLoad}
            className="block flex-1 size-full border-0 bg-paper"
            data-artifact-iframe="true"
          />
        ) : (
          <div className="flex flex-1 items-center justify-center p-6 text-[12px] text-muted">
            Loading preview…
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
