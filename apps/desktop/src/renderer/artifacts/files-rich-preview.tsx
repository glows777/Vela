/**
 * Rich file preview renderer for `FilesPanel` `[Preview | Code]` across both
 * local workspaces and remote Herdr machines:
 * - Markdown (`.md`, `.markdown`) via Vela's `ReplyText` (with inline Mermaid)
 * - Mermaid (`.mmd`, `.mermaid`) via `MermaidFigure`
 * - HTML, SVG, Images, and PDF via `vela-artifact://` (replacing binary fallback)
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ARTIFACT_BRIDGE_SOURCE,
  type ArtifactSessionHandle,
  type FilesPreviewKind,
  getArtifactMimeType,
} from '../../shared/artifacts.ts'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import { ReplyText } from '../components/streaming-markdown.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import {
  inspectorTargetKey,
  inspectorStyles as styles,
} from '../inspector/inspector-styles.ts'
import { IntelligentUiContext } from '../intelligent-ui/index.ts'
import { vela } from '../vela.ts'
import { SessionArtifactsContext } from './artifact-context.tsx'
import { MediaArtifactStage } from './media-artifact-stage.tsx'
import { MermaidFigure } from './mermaid-figure.tsx'
import { useLiveVelaThemeSnapshot } from './theme-sync.ts'

export type FilesRichPreviewProps = {
  target: WorkspaceInspectorTarget
  path: string
  kind: FilesPreviewKind
  revision: string
  /** Text content already loaded by `FilesPanel` (used for Markdown and Mermaid previews). */
  textContent?: string
  loadingText?: boolean
}

export function FilesRichPreview({
  target,
  path,
  kind,
  revision,
  textContent,
  loadingText = false,
}: FilesRichPreviewProps) {
  const { t } = useI18n()
  const theme = useLiveVelaThemeSnapshot()
  const targetKey = inspectorTargetKey(target)
  const targetRef = useRef(target)
  targetRef.current = target

  const needsProtocol =
    kind === 'html' || kind === 'svg' || kind === 'image' || kind === 'pdf'
  const requestKey = `${targetKey}\0${path}`
  const [registered, setRegistered] = useState<{
    key: string
    handle: ArtifactSessionHandle
  } | null>(null)
  const [loadError, setLoadError] = useState<
    | { key: 'artifacts.error.previewServiceUnavailable' }
    | { text: string }
    | null
  >(null)
  const [loadingHandle, setLoadingHandle] = useState(needsProtocol)
  const handle = registered?.key === requestKey ? registered.handle : null
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const handleRef = useRef<ArtifactSessionHandle | null>(null)
  handleRef.current = handle

  useEffect(() => {
    if (!needsProtocol) {
      setRegistered(null)
      setLoadError(null)
      setLoadingHandle(false)
      return
    }
    const bridge = vela?.artifacts
    if (typeof bridge?.register !== 'function') {
      setRegistered(null)
      setLoadError({ key: 'artifacts.error.previewServiceUnavailable' })
      setLoadingHandle(false)
      return
    }
    let cancelled = false
    let token: string | null = null
    setLoadingHandle(true)
    setLoadError(null)

    void bridge
      .register({
        scope: `files-preview:${targetKey}`,
        title: path,
        source: {
          kind: 'workspace',
          target: targetRef.current,
          path,
          mime: getArtifactMimeType(path),
        },
      })
      .then(
        (created) => {
          if (cancelled) {
            void bridge.revoke(created.token).catch(() => {})
            return
          }
          token = created.token
          setRegistered({ key: requestKey, handle: created })
          setLoadingHandle(false)
        },
        (cause) => {
          if (!cancelled) {
            setRegistered(null)
            setLoadError({ text: errorMessage(cause) })
            setLoadingHandle(false)
          }
        },
      )

    return () => {
      cancelled = true
      if (token && typeof bridge.revoke === 'function') {
        void bridge.revoke(token).catch(() => {})
      }
    }
  }, [needsProtocol, targetKey, path, requestKey])

  const syncIframeTheme = useCallback(() => {
    const win = iframeRef.current?.contentWindow
    const current = handleRef.current
    if (!win || !current || kind !== 'html') return
    try {
      win.postMessage(
        {
          source: ARTIFACT_BRIDGE_SOURCE,
          type: 'theme',
          appearance: theme.appearance,
          tokens: theme.tokens,
        },
        current.origin,
      )
    } catch {
      // Ignore postMessage failure if the frame is not ready yet.
    }
  }, [kind, theme])

  useEffect(() => {
    if (handle && kind === 'html') {
      syncIframeTheme()
    }
  }, [handle, kind, syncIframeTheme])

  const resolveSvgText = useCallback(async (): Promise<string> => {
    const current = handleRef.current
    if (current && typeof vela?.artifacts?.readText === 'function') {
      return vela.artifacts.readText(current.token)
    }
    if (textContent !== undefined) return textContent
    const preview = await vela.workspaceInspector.readFile(
      targetRef.current,
      path,
    )
    return preview.binary ? '' : preview.content
  }, [path, textContent])

  if (kind === 'markdown') {
    if (loadingText) {
      return (
        <div className={styles.emptyState} role="status">
          {t('artifacts.loadingPreview')}
        </div>
      )
    }
    return (
      <IntelligentUiContext.Provider value={undefined}>
        <SessionArtifactsContext.Provider value={undefined}>
          <div
            className="flex-1 min-h-0 overflow-y-auto bg-paper px-6 py-5"
            data-files-rich-preview="markdown"
          >
            <div className="mx-auto max-w-[720px]">
              <ReplyText text={textContent ?? ''} live={false} />
            </div>
          </div>
        </SessionArtifactsContext.Provider>
      </IntelligentUiContext.Provider>
    )
  }

  if (kind === 'mermaid') {
    if (loadingText) {
      return (
        <div className={styles.emptyState} role="status">
          {t('artifacts.loadingPreview')}
        </div>
      )
    }
    return (
      <div
        className="flex flex-1 min-h-0 overflow-hidden bg-paper"
        data-files-rich-preview="mermaid"
      >
        <MermaidFigure
          source={textContent ?? ''}
          title={path}
          variant="stage"
        />
      </div>
    )
  }

  if (loadError) {
    return (
      <div className={styles.alert} role="alert">
        <span>{'key' in loadError ? t(loadError.key) : loadError.text}</span>
      </div>
    )
  }

  if (loadingHandle || !handle) {
    return (
      <div className={styles.emptyState} role="status">
        {t('artifacts.loadingPreview')}
      </div>
    )
  }

  const mediaUrl = `${handle.url}?rev=${encodeURIComponent(revision)}`

  if (kind === 'image' || kind === 'svg') {
    return (
      <MediaArtifactStage
        kind={kind}
        src={mediaUrl}
        title={path}
        token={handle.token}
        resolveSvgText={kind === 'svg' ? resolveSvgText : undefined}
        dataAttributes={{ 'data-files-rich-preview': kind }}
      />
    )
  }

  return (
    <div
      className="flex flex-1 min-h-0 overflow-hidden bg-paper"
      data-files-rich-preview={kind}
    >
      <iframe
        ref={iframeRef}
        key={mediaUrl}
        title={path}
        src={mediaUrl}
        sandbox={
          kind === 'pdf'
            ? undefined
            : 'allow-scripts allow-same-origin allow-forms'
        }
        onLoad={syncIframeTheme}
        className="block flex-1 size-full border-0 bg-paper"
        data-files-preview-iframe="true"
      />
    </div>
  )
}
