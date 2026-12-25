/**
 * Shared registration and lazy workspace source-text hook for `<ArtifactsPanel />`.
 * Manages `vela-artifact://` protocol token lifecycles (revoking cleanly on change
 * or unmount) and on-demand workspace text reads for Code, Markdown, and Mermaid views.
 */

import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ArtifactSessionHandle } from '../../shared/artifacts.ts'
import type { McpAppHandle } from '../../shared/mcp-apps.ts'
import { errorMessage } from '../errors.ts'
import { inspectorTargetKey } from '../inspector/inspector-styles.ts'
import { vela } from '../vela.ts'
import {
  artifactHasSourceCode,
  buildArtifactRegisterInput,
  type SessionArtifactItem,
} from './artifact-types.ts'
import { buildMcpAppRequestKey } from './mcp-app-stage.tsx'
import { buildOpenArtifactRequestKey } from './open-artifact-stage.tsx'

/** Observes an element's live client dimensions for clamping anchored popovers/notes. */
export function useElementSize(
  ref: RefObject<HTMLElement | null>,
  fallback = { width: 640, height: 480 },
): { width: number; height: number } {
  const [size, setSize] = useState(fallback)
  const fallbackWidth = fallback.width
  const fallbackHeight = fallback.height

  useEffect(() => {
    const node = ref.current
    if (!node) return
    const measure = () => {
      setSize({
        width: node.clientWidth || fallbackWidth,
        height: node.clientHeight || fallbackHeight,
      })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [ref, fallbackWidth, fallbackHeight])

  return size
}

function isSandboxFramedKind(kind: SessionArtifactItem['kind']): boolean {
  return (
    kind === 'html' ||
    kind === 'jsx' ||
    kind === 'svg' ||
    kind === 'image' ||
    kind === 'pdf' ||
    kind === 'spreadsheet' ||
    kind === 'document' ||
    kind === 'presentation' ||
    kind === 'archive'
  )
}

export type ArtifactPanelLoadError =
  | { key: 'artifacts.error.previewServiceUnavailable' }
  | { text: string }
  | null

export function useArtifactStageData(options: {
  scope: string
  active: SessionArtifactItem | null
  mode: 'preview' | 'code'
  reloadNonce: number
}) {
  const { scope, active, mode, reloadNonce } = options
  const [registered, setRegistered] = useState<{
    id: string
    handle: ArtifactSessionHandle
  } | null>(null)
  const [loadError, setLoadError] = useState<ArtifactPanelLoadError>(null)
  const [workspaceText, setWorkspaceText] = useState<{
    key: string
    reload: number
    content: string
  } | null>(null)

  const activeRef = useRef<SessionArtifactItem | null>(active)
  activeRef.current = active

  const handle =
    active && registered?.id === active.id ? registered.handle : null
  const handleRef = useRef<ArtifactSessionHandle | null>(null)
  handleRef.current = handle

  const resetForActiveChange = useCallback(() => {
    setLoadError(null)
    setWorkspaceText(null)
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

  const sourceText =
    active?.source.kind === 'inline'
      ? active.source.content
      : (workspaceSource ?? '')

  return {
    handle,
    handleRef,
    setRegistered,
    loadError,
    setLoadError,
    sourceText,
    resolveSourceText,
    resetForActiveChange,
  }
}

/**
 * Tracks Open Artifacts (`viewUrl`/`embedUrl`) and MCP App (`McpAppHandle`) stage handles
 * keyed by each child stage's request key so switching between revisions of the same
 * underlying resource preserves pop-out availability without stale handles across reloads
 * or resource switches.
 */
export function useExternalArtifactStageState(options: {
  scope: string
  active: SessionArtifactItem | null
  reloadNonce: number
}) {
  const { scope, active, reloadNonce } = options
  const [oaStageState, setOaStageState] = useState<{
    key: string
    viewUrl: string | null
    embedUrl: string | null
  } | null>(null)
  const [mcpAppState, setMcpAppState] = useState<{
    key: string
    handle: McpAppHandle
  } | null>(null)

  const oaStageKey =
    active?.source.kind === 'open-artifacts'
      ? buildOpenArtifactRequestKey({
          url: active.source.url,
          fallbackViewUrl: active.source.viewUrl,
          reloadNonce,
        })
      : null
  const activeOaFallbackViewUrl =
    active?.source.kind === 'open-artifacts' ? active.source.viewUrl : null
  const oaEmbedUrl =
    oaStageKey && oaStageState?.key === oaStageKey
      ? oaStageState.embedUrl
      : null
  const oaViewUrl =
    oaStageKey && oaStageState?.key === oaStageKey
      ? oaStageState.viewUrl
      : activeOaFallbackViewUrl

  const mcpStageKey =
    active?.source.kind === 'mcp-app'
      ? buildMcpAppRequestKey({
          scope,
          server: active.source.server,
          tool: active.source.tool,
          resourceUri: active.source.resourceUri,
          cwd: active.source.cwd,
          sessionId: active.source.sessionId,
          title: active.title,
          reloadNonce,
        })
      : null
  const mcpAppHandle =
    mcpStageKey && mcpAppState?.key === mcpStageKey ? mcpAppState.handle : null

  const handleOaViewUrlChange = useCallback(
    (nextViewUrl: string | null) => {
      setOaStageState((prev) => {
        if (!oaStageKey) return null
        return {
          key: oaStageKey,
          viewUrl: nextViewUrl,
          embedUrl: prev?.key === oaStageKey ? prev.embedUrl : null,
        }
      })
    },
    [oaStageKey],
  )

  const handleOaEmbedUrlChange = useCallback(
    (nextEmbedUrl: string | null) => {
      setOaStageState((prev) => {
        if (!oaStageKey) return null
        if (!nextEmbedUrl) {
          return prev?.key === oaStageKey
            ? { key: oaStageKey, viewUrl: prev.viewUrl, embedUrl: null }
            : null
        }
        return {
          key: oaStageKey,
          viewUrl:
            prev?.key === oaStageKey ? prev.viewUrl : activeOaFallbackViewUrl,
          embedUrl: nextEmbedUrl,
        }
      })
    },
    [oaStageKey, activeOaFallbackViewUrl],
  )

  const handleMcpAppHandleChange = useCallback(
    (nextHandle: McpAppHandle | null) => {
      setMcpAppState(
        nextHandle && mcpStageKey
          ? { key: mcpStageKey, handle: nextHandle }
          : null,
      )
    },
    [mcpStageKey],
  )

  return {
    oaViewUrl,
    oaEmbedUrl,
    mcpAppHandle,
    handleOaViewUrlChange,
    handleOaEmbedUrlChange,
    handleMcpAppHandleChange,
  }
}
