/**
 * Shared React hook driving `postMessage` theme sync, pick-element mode, and
 * runtime error / pick-event capture for sandboxed `vela-artifact://` HTML/JSX iframes.
 */

import { type RefObject, useCallback, useEffect, useRef } from 'react'
import {
  ARTIFACT_BRIDGE_SOURCE,
  type ArtifactBridgeEvent,
  type ArtifactHostCommand,
  type ArtifactSessionHandle,
} from '../../shared/artifacts.ts'
import type {
  ArtifactPickedElement,
  ArtifactRuntimeError,
} from './artifact-types.ts'
import type { VelaThemeSnapshot } from './theme-sync.ts'

export function useArtifactIframeBridge(options: {
  iframeRef: RefObject<HTMLIFrameElement | null>
  handle: ArtifactSessionHandle | null
  interactive: boolean
  themeSync?: boolean
  previewVisible: boolean
  commentMode: boolean
  theme: VelaThemeSnapshot
  onRuntimeError: (error: ArtifactRuntimeError) => void
  onPickElement: (picked: ArtifactPickedElement) => void
  onPickRectUpdate?: (rect: ArtifactPickedElement['rect']) => void
}): { handleIframeLoad: () => void } {
  const {
    iframeRef,
    handle,
    interactive,
    themeSync = interactive,
    previewVisible,
    commentMode,
    theme,
    onRuntimeError,
    onPickElement,
    onPickRectUpdate,
  } = options

  const handleRef = useRef<ArtifactSessionHandle | null>(handle)
  handleRef.current = handle
  const callbacksRef = useRef({
    onRuntimeError,
    onPickElement,
    onPickRectUpdate,
  })
  callbacksRef.current = { onRuntimeError, onPickElement, onPickRectUpdate }

  const postToIframe = useCallback(
    (command: ArtifactHostCommand) => {
      const win = iframeRef.current?.contentWindow
      const current = handleRef.current
      if (!win || !current) return
      try {
        win.postMessage(command, current.origin)
      } catch {
        // Ignore postMessage failure if the frame is navigating or unloaded.
      }
    },
    [iframeRef],
  )

  useEffect(() => {
    if (!handle || !themeSync || !previewVisible) return
    postToIframe({
      source: ARTIFACT_BRIDGE_SOURCE,
      type: 'theme',
      appearance: theme.appearance,
      tokens: theme.tokens,
    })
  }, [handle, themeSync, previewVisible, theme, postToIframe])

  useEffect(() => {
    if (!handle || !interactive || !previewVisible) return
    postToIframe({
      source: ARTIFACT_BRIDGE_SOURCE,
      type: 'pick-mode',
      enabled: commentMode,
    })
  }, [handle, interactive, previewVisible, commentMode, postToIframe])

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
        callbacksRef.current.onRuntimeError({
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
        callbacksRef.current.onPickElement({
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
      } else if (
        data.type === 'pick-rect' &&
        data.rect &&
        typeof data.rect.x === 'number'
      ) {
        callbacksRef.current.onPickRectUpdate?.({
          x: data.rect.x,
          y: data.rect.y,
          width: data.rect.width,
          height: data.rect.height,
        })
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [iframeRef])

  const handleIframeLoad = useCallback(() => {
    if (!themeSync && !interactive) return
    if (themeSync) {
      postToIframe({
        source: ARTIFACT_BRIDGE_SOURCE,
        type: 'theme',
        appearance: theme.appearance,
        tokens: theme.tokens,
      })
    }
    if (interactive && commentMode) {
      postToIframe({
        source: ARTIFACT_BRIDGE_SOURCE,
        type: 'pick-mode',
        enabled: true,
      })
    }
  }, [themeSync, interactive, commentMode, postToIframe, theme])

  return { handleIframeLoad }
}
