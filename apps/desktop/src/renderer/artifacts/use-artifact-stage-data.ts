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
import type {
  ArtifactRegisterInput,
  ArtifactSessionHandle,
} from '../../shared/artifacts.ts'
import type { McpAppHandle } from '../../shared/mcp-apps.ts'
import { errorMessage } from '../errors.ts'
import { inspectorTargetKey } from '../inspector/inspector-styles.ts'
import { readProjectLibraryFile } from '../projects/projects-resources-actions.ts'
import { vela } from '../vela.ts'
import {
  artifactHasSourceCode,
  buildArtifactRegisterInput,
  type SessionArtifactItem,
} from './artifact-types.ts'
import { buildMcpAppRequestKey } from './mcp-app-stage.tsx'
import { buildOpenArtifactRequestKey } from './open-artifact-stage.tsx'
import {
  buildProjectLibraryRegisterInput,
  loadProjectLibraryArtifactContent,
  type ProjectLibraryFileReader,
} from './project-library-loader.ts'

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

function resolveArtifactsBridge() {
  if (typeof window !== 'undefined' && window.vela?.artifacts) {
    return window.vela.artifacts
  }
  return vela?.artifacts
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
  readLibraryFile?: ProjectLibraryFileReader
}) {
  const {
    scope,
    active,
    mode,
    reloadNonce,
    readLibraryFile = readProjectLibraryFile,
  } = options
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
  const readLibraryFileRef = useRef<ProjectLibraryFileReader>(readLibraryFile)
  readLibraryFileRef.current = readLibraryFile

  const handle =
    active && registered?.id === active.id ? registered.handle : null
  const handleRef = useRef<ArtifactSessionHandle | null>(null)
  handleRef.current = handle
  const activeTokenRef = useRef<string | null>(null)
  const opIdRef = useRef(0)
  const lastReloadedRef = useRef<{ key: string | null; reload: number }>({
    key: null,
    reload: 0,
  })

  const resetForActiveChange = useCallback(() => {
    setLoadError(null)
    setWorkspaceText(null)
  }, [])

  const workspaceTextKey = useMemo(() => {
    if (!active || !artifactHasSourceCode(active.kind)) return null
    if (active.source.kind === 'workspace') {
      return `${active.id}\0${inspectorTargetKey(active.source.target)}\0${active.source.path}`
    }
    if (active.source.kind === 'project-library') {
      return `${active.id}\0proj-lib\0${active.source.projectKey}\0${active.source.path}\0${active.source.linkedFolderId ?? ''}`
    }
    return null
  }, [active])

  const workspaceTextKeyRef = useRef<string | null>(workspaceTextKey)
  workspaceTextKeyRef.current = workspaceTextKey
  const reloadNonceRef = useRef(reloadNonce)
  reloadNonceRef.current = reloadNonce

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
    if (active.source.kind === 'project-library') {
      return `${scope}\0${active.id}\0proj-lib\0${active.title}\0${active.source.projectKey}\0${active.source.path}\0${active.source.linkedFolderId ?? ''}\0${active.source.mime ?? ''}`
    }
    return null
  }, [scope, active])

  const commitRegisteredHandle = useCallback(
    async (
      bridge: NonNullable<ReturnType<typeof resolveArtifactsBridge>>,
      registerInput: ArtifactRegisterInput,
      activeId: string,
      isStale: () => boolean,
    ) => {
      const created = await bridge.register(registerInput)
      if (isStale()) {
        if (typeof bridge.revoke === 'function') {
          void bridge.revoke(created.token).catch(() => {})
        }
        return
      }
      const prevToken = activeTokenRef.current
      activeTokenRef.current = created.token
      setRegistered({ id: activeId, handle: created })
      if (
        prevToken &&
        prevToken !== created.token &&
        typeof bridge.revoke === 'function'
      ) {
        void bridge.revoke(prevToken).catch(() => {})
      }
    },
    [],
  )

  // Register active artifact with the main-process sandbox protocol when applicable.
  // Serialized with the reload effect via `opIdRef` so any newer op invalidates
  // older in-flight promises and revokes stale tokens before mutating state.
  useEffect(() => {
    lastReloadedRef.current = {
      key: registrationKey,
      reload: reloadNonceRef.current,
    }
    const opId = ++opIdRef.current
    const current = activeRef.current
    if (!registrationKey || !current) {
      setRegistered(null)
      setLoadError(null)
      return
    }
    const bridge = resolveArtifactsBridge()
    if (typeof bridge?.register !== 'function') {
      setRegistered(null)
      setLoadError({ key: 'artifacts.error.previewServiceUnavailable' })
      return
    }

    let cancelled = false
    const isStale = () => cancelled || opIdRef.current !== opId
    const activeId = current.id
    setLoadError(null)

    const run = async () => {
      let registerInput: ArtifactRegisterInput | null
      if (current.source.kind === 'project-library') {
        const loaded = await loadProjectLibraryArtifactContent(
          current.source,
          current.kind,
          readLibraryFileRef.current,
        )
        if (isStale()) return
        if (
          loaded.encoding === 'utf8' &&
          artifactHasSourceCode(current.kind) &&
          workspaceTextKeyRef.current
        ) {
          setWorkspaceText({
            key: workspaceTextKeyRef.current,
            reload: reloadNonceRef.current,
            content: loaded.text,
          })
        }
        registerInput = buildProjectLibraryRegisterInput(scope, current, loaded)
      } else {
        registerInput = buildArtifactRegisterInput(scope, current)
      }
      if (!registerInput) {
        if (!isStale()) setRegistered(null)
        return
      }
      await commitRegisteredHandle(bridge, registerInput, activeId, isStale)
    }

    void run().catch((cause) => {
      if (!isStale()) {
        setRegistered(null)
        setLoadError({ text: errorMessage(cause) })
      }
    })

    return () => {
      cancelled = true
      opIdRef.current += 1
      const tokenToRevoke = activeTokenRef.current
      activeTokenRef.current = null
      if (tokenToRevoke && typeof bridge.revoke === 'function') {
        void bridge.revoke(tokenToRevoke).catch(() => {})
      }
    }
  }, [scope, registrationKey, commitRegisteredHandle])

  // On manual reload (`reloadNonce > 0`) for the active `(scope, registrationKey)`,
  // refresh Project Library artifacts: update inline text in place ONLY when the
  // existing handle belongs to this scope and matches `activeTokenRef`, or register
  // fresh when retrying a failed load or reloading binary media/PDFs.
  useEffect(() => {
    if (
      reloadNonce <= 0 ||
      !registrationKey ||
      (lastReloadedRef.current.key === registrationKey &&
        lastReloadedRef.current.reload === reloadNonce)
    ) {
      return
    }
    lastReloadedRef.current = { key: registrationKey, reload: reloadNonce }
    const current = activeRef.current
    if (
      current?.source.kind !== 'project-library' ||
      !isSandboxFramedKind(current.kind)
    ) {
      return
    }
    const bridge = resolveArtifactsBridge()
    if (typeof bridge?.register !== 'function') return

    const opId = ++opIdRef.current
    let cancelled = false
    const isStale = () => cancelled || opIdRef.current !== opId
    const activeId = current.id
    const existing = handleRef.current
    setLoadError(null)

    void loadProjectLibraryArtifactContent(
      current.source,
      current.kind,
      readLibraryFileRef.current,
    )
      .then(async (loaded) => {
        if (isStale()) return
        if (
          loaded.encoding === 'utf8' &&
          artifactHasSourceCode(current.kind) &&
          workspaceTextKeyRef.current
        ) {
          setWorkspaceText({
            key: workspaceTextKeyRef.current,
            reload: reloadNonce,
            content: loaded.text,
          })
        }
        if (
          existing &&
          existing.scope === scope &&
          activeTokenRef.current === existing.token &&
          loaded.encoding === 'utf8' &&
          artifactHasSourceCode(current.kind) &&
          typeof bridge.update === 'function'
        ) {
          const updated = await bridge.update({
            token: existing.token,
            content: loaded.text,
          })
          if (!isStale() && activeTokenRef.current === existing.token) {
            setRegistered({ id: activeId, handle: updated })
          }
          return
        }
        const registerInput = buildProjectLibraryRegisterInput(
          scope,
          current,
          loaded,
        )
        if (!registerInput) return
        await commitRegisteredHandle(bridge, registerInput, activeId, isStale)
      })
      .catch((cause) => {
        if (!isStale()) setLoadError({ text: errorMessage(cause) })
      })

    return () => {
      cancelled = true
      opIdRef.current += 1
    }
  }, [scope, registrationKey, reloadNonce, commitRegisteredHandle])

  const workspaceSource =
    workspaceText && workspaceText.key === workspaceTextKey
      ? workspaceText.content
      : null
  const workspaceTextFresh =
    workspaceText !== null &&
    workspaceText.key === workspaceTextKey &&
    workspaceText.reload === reloadNonce

  // Lazily load text source for workspace and unframed Project Library artifacts
  // (Markdown, Mermaid). Framed UTF-8 Library artifacts (HTML/JSX/SVG) already
  // populate `workspaceText` in the registration/reload effects above.
  useEffect(() => {
    const current = activeRef.current
    if (!workspaceTextKey || !current) return
    const needsText =
      mode === 'code' ||
      current.kind === 'markdown' ||
      current.kind === 'mermaid'
    if (!needsText || workspaceTextFresh) return
    if (current.source.kind === 'workspace') {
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
    }
    if (current.source.kind === 'project-library') {
      if (isSandboxFramedKind(current.kind)) return
      const libSource = current.source
      let cancelled = false
      void loadProjectLibraryArtifactContent(
        libSource,
        current.kind,
        readLibraryFileRef.current,
      ).then(
        (loaded) => {
          if (cancelled) return
          if (loaded.encoding === 'utf8') {
            setWorkspaceText({
              key: workspaceTextKey,
              reload: reloadNonce,
              content: loaded.text,
            })
          } else {
            setLoadError({
              text: `Cannot display binary Project Library file "${libSource.path}" as ${current.kind}.`,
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
    }
  }, [workspaceTextKey, mode, reloadNonce, workspaceTextFresh])

  const resolveSourceText = useCallback(async (): Promise<string> => {
    if (!active) return ''
    if (active.source.kind === 'inline') return active.source.content
    if (active.source.kind === 'workspace') {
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
    }
    if (active.source.kind === 'project-library') {
      if (workspaceTextFresh && workspaceSource !== null) return workspaceSource
      const loaded = await loadProjectLibraryArtifactContent(
        active.source,
        active.kind,
        readLibraryFileRef.current,
      )
      if (loaded.encoding !== 'utf8') return ''
      if (workspaceTextKey) {
        setWorkspaceText({
          key: workspaceTextKey,
          reload: reloadNonce,
          content: loaded.text,
        })
      }
      return loaded.text
    }
    return ''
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
