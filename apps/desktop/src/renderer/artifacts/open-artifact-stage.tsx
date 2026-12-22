/**
 * Full-bleed Open Artifacts embed stage rendered inside `<ArtifactsPanel />`.
 *
 * Mounts `<iframe src={embedUrl}>` (`?oa_view=<ticket>`), syncs Vela Light/Dark
 * theme & host capabilities (`caps.toolbar`, `caps.switcher`, `caps.browser`)
 * via `sendShellCommand`, forwards `comment_summon` / `new_session` feedback
 * directly to the active chat, and tracks the active artifact URL for turn-time
 * selection context injection.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  buildVelaHostHello,
  isValidOpenArtifactsThemeAccent,
  type OpenArtifactsTheme,
  type OpenArtifactsViewResult,
} from '../../shared/open-artifacts.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { inspectorStyles as codeStyles } from '../inspector/inspector-styles.ts'
import { vela } from '../vela.ts'
import type { ArtifactFeedbackOutcome } from './artifact-context.tsx'
import {
  setActiveOpenArtifactForScope,
  subscribeOpenArtifactsShellEvents,
} from './open-artifacts-store.ts'
import type { VelaThemeSnapshot } from './theme-sync.ts'

export type OpenArtifactStageProps = {
  scope: string
  url: string
  title: string
  fallbackViewUrl: string | null
  reloadNonce: number
  theme: VelaThemeSnapshot
  onViewUrlChange?: (viewUrl: string | null) => void
  onSendFeedback?: (
    text: string,
    mode?: 'send' | 'draft',
  ) => Promise<ArtifactFeedbackOutcome> | ArtifactFeedbackOutcome
  onNotice?: (message: string) => void
  onClose?: () => void
}

function isSafeEmbedUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    if (parsed.username !== '' || parsed.password !== '') return false
    if (parsed.protocol === 'https:') return true
    if (parsed.protocol === 'http:') {
      const host = parsed.hostname.toLowerCase()
      return host === '127.0.0.1' || host === 'localhost' || host === '[::1]'
    }
    return false
  } catch {
    return false
  }
}

function toOpenArtifactsTheme(theme: VelaThemeSnapshot): OpenArtifactsTheme {
  const accent = theme.tokens['--vela-accent']?.trim()
  return {
    scheme: theme.appearance,
    ...(accent && isValidOpenArtifactsThemeAccent(accent) ? { accent } : {}),
  }
}

export function OpenArtifactStage({
  scope,
  url,
  title,
  fallbackViewUrl,
  reloadNonce,
  theme,
  onViewUrlChange,
  onSendFeedback,
  onNotice,
  onClose,
}: OpenArtifactStageProps) {
  const { t } = useI18n()
  const requestKey = `${url}\0${reloadNonce}`
  const [loaded, setLoaded] = useState<{
    key: string
    result: OpenArtifactsViewResult
  } | null>(null)
  const viewResult = loaded?.key === requestKey ? loaded.result : null
  const [loadError, setLoadError] = useState<string | null>(null)
  const viewTicketRef = useRef<string | null>(null)
  const callbacksRef = useRef({
    onViewUrlChange,
    onSendFeedback,
    onNotice,
    onClose,
  })
  callbacksRef.current = {
    onViewUrlChange,
    onSendFeedback,
    onNotice,
    onClose,
  }

  const oaTheme = useMemo(() => toOpenArtifactsTheme(theme), [theme])
  const oaThemeRef = useRef(oaTheme)
  oaThemeRef.current = oaTheme

  // Track active Open Artifact URL for turn-time selection context injection.
  useEffect(() => {
    setActiveOpenArtifactForScope(scope, url)
    return () => {
      setActiveOpenArtifactForScope(scope, null)
    }
  }, [scope, url])

  // Request a ticketed embed URL (`?oa_view=<ticket>`) from the shared daemon.
  useEffect(() => {
    const bridge = vela?.openArtifacts
    if (typeof bridge?.view !== 'function') {
      setLoaded(null)
      setLoadError(t('artifacts.error.openArtifactServiceUnavailable'))
      callbacksRef.current.onViewUrlChange?.(fallbackViewUrl)
      return
    }

    let cancelled = false
    setLoadError(null)
    viewTicketRef.current = null
    callbacksRef.current.onViewUrlChange?.(fallbackViewUrl)

    void bridge.view(url).then(
      (result) => {
        if (cancelled) return
        if (!isSafeEmbedUrl(result.embedUrl)) {
          setLoadError(t('artifacts.error.previewUrlDisallowed'))
          return
        }
        viewTicketRef.current = result.view ?? null
        setLoaded({ key: requestKey, result })
        callbacksRef.current.onViewUrlChange?.(
          result.viewUrl || fallbackViewUrl,
        )
      },
      (cause) => {
        if (!cancelled) {
          setLoaded(null)
          setLoadError(errorMessage(cause))
        }
      },
    )

    return () => {
      cancelled = true
      viewTicketRef.current = null
    }
  }, [url, requestKey, fallbackViewUrl, t])

  // Sync live Light/Dark/accent theme into the active Shell view.
  useEffect(() => {
    const viewTicket = viewResult?.view
    const bridge = vela?.openArtifacts
    if (!viewTicket || typeof bridge?.sendShellCommand !== 'function') return
    void bridge
      .sendShellCommand(viewTicket, buildVelaHostHello(oaTheme))
      .catch(() => {})
  }, [viewResult?.view, oaTheme])

  // Route Shell events (`shell_hello`, `comment_summon`, `new_session`, `close`).
  useEffect(() => {
    const viewTicket = viewResult?.view
    if (!viewTicket) return
    return subscribeOpenArtifactsShellEvents((incomingView, event) => {
      if (incomingView !== viewTicket) return
      if (event.openArtifacts === 'shell_hello') {
        const bridge = vela?.openArtifacts
        if (typeof bridge?.sendShellCommand === 'function') {
          void bridge
            .sendShellCommand(
              viewTicket,
              buildVelaHostHello(oaThemeRef.current),
            )
            .catch(() => {})
        }
        return
      }
      if (event.openArtifacts === 'comment_summon') {
        const text = event.text.trim()
        if (!text || !callbacksRef.current.onSendFeedback) return
        void Promise.resolve(
          callbacksRef.current.onSendFeedback(text, 'send'),
        ).then(
          (outcome) =>
            callbacksRef.current.onNotice?.(
              outcome === 'drafted'
                ? t('artifacts.feedback.drafted')
                : t('artifacts.feedback.sent'),
            ),
          (cause) => callbacksRef.current.onNotice?.(errorMessage(cause)),
        )
        return
      }
      if (event.openArtifacts === 'new_session') {
        const prompt = event.prompt.trim()
        if (!prompt || !callbacksRef.current.onSendFeedback) return
        void Promise.resolve(
          callbacksRef.current.onSendFeedback(prompt, 'send'),
        ).catch((cause) => callbacksRef.current.onNotice?.(errorMessage(cause)))
        return
      }
      if (event.openArtifacts === 'close') {
        callbacksRef.current.onClose?.()
      }
    })
  }, [viewResult?.view, t])

  if (loadError) {
    return (
      <div className={codeStyles.alert} role="alert">
        <span>{loadError}</span>
      </div>
    )
  }

  if (!viewResult) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-[12px] text-muted">
        {t('artifacts.loadingPreview')}
      </div>
    )
  }

  return (
    <iframe
      key={`${viewResult.embedUrl}:${reloadNonce}`}
      title={title}
      src={viewResult.embedUrl}
      sandbox="allow-scripts allow-same-origin allow-forms"
      onLoad={() => {
        const viewTicket = viewTicketRef.current
        const bridge = vela?.openArtifacts
        if (viewTicket && typeof bridge?.sendShellCommand === 'function') {
          void bridge
            .sendShellCommand(
              viewTicket,
              buildVelaHostHello(oaThemeRef.current),
            )
            .catch(() => {})
        }
      }}
      className="block flex-1 size-full border-0 bg-paper"
      data-open-artifact-iframe="true"
    />
  )
}
