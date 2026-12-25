import { createContext, useCallback, useEffect, useRef, useState } from 'react'
import type { ComposerAttachment } from '../../shared/bridge.ts'

export type LoadImage = () => Promise<string | undefined>

export type ImageAnnotateContextValue = {
  /** Attaches an annotated PNG directly into the active Composer draft and focuses it. */
  onAttachAnnotatedImage?: (attachment: ComposerAttachment) => void
}

export const ImageAnnotateContext =
  createContext<ImageAnnotateContextValue | null>(null)

/** Loads an async image data URL when `enabled` and `src` is unset, cancelling cleanly on unmount. */
export function useAsyncImageSrc(
  load: LoadImage | undefined,
  options?: { enabled?: boolean; initialSrc?: string },
) {
  const enabled = options?.enabled ?? true
  const [src, setSrc] = useState<string | null | undefined>(options?.initialSrc)

  useEffect(() => {
    if (!enabled || src !== undefined || !load) return
    let active = true
    void load().then(
      (value) => {
        if (active) setSrc(value ?? null)
      },
      () => {
        if (active) setSrc(null)
      },
    )
    return () => {
      active = false
    }
  }, [enabled, load, src])

  return [src, setSrc] as const
}

/** Auto-clearing inline status/error feedback state shared by image overlays and canvases. */
export function useTimedFeedback() {
  const [feedback, setFeedback] = useState<{
    kind: 'ok' | 'error'
    text: string
  } | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  const clearFeedback = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = undefined
    }
    setFeedback(null)
  }, [])

  const showFeedback = useCallback((kind: 'ok' | 'error', text: string) => {
    setFeedback({ kind, text })
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(
      () => setFeedback(null),
      kind === 'error' ? 3200 : 1800,
    )
  }, [])

  return { feedback, showFeedback, clearFeedback }
}
