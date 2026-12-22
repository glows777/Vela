/**
 * Full-bleed SEP-1865 MCP App stage rendered inside `<ArtifactsPanel />`.
 *
 * Fetches the authoritative `ui://` resource through `window.vela.mcpApps`,
 * revokes the isolated `vela-artifact://` token cleanly on unmount/reload, and
 * mounts `<McpAppFrame fill />` with live theme sync, fail-closed `tools/call`
 * approval banners, and `ui/message` chat delivery.
 */

import { useEffect, useRef, useState } from 'react'
import type { McpAppHandle, McpAppToolResult } from '../../shared/mcp-apps.ts'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { inspectorStyles as codeStyles } from '../inspector/inspector-styles.ts'
import { vela } from '../vela.ts'
import type { ArtifactFeedbackOutcome } from './artifact-context.tsx'
import { McpAppFrame } from './mcp-app-frame.tsx'
import type { VelaThemeSnapshot } from './theme-sync.ts'

export type McpAppStageProps = {
  scope: string
  server: string
  tool: string
  resourceUri: string
  title: string
  cwd?: string
  sessionId?: string
  toolArguments?: Record<string, unknown>
  toolResult?: McpAppToolResult
  reloadNonce: number
  theme: VelaThemeSnapshot
  onSendFeedback?: (
    text: string,
    mode?: 'send' | 'draft',
  ) => Promise<ArtifactFeedbackOutcome> | ArtifactFeedbackOutcome
  onNotice?: (message: string) => void
}

export function McpAppStage({
  scope,
  server,
  tool,
  resourceUri,
  title,
  cwd,
  sessionId,
  toolArguments,
  toolResult,
  reloadNonce,
  theme,
  onSendFeedback,
  onNotice,
}: McpAppStageProps) {
  const { t } = useI18n()
  const [loaded, setLoaded] = useState<{
    key: string
    handle: McpAppHandle
  } | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const requestKey = `${scope}\0${server}\0${tool}\0${resourceUri}\0${reloadNonce}`
  const handle = loaded?.key === requestKey ? loaded.handle : null

  const callbacksRef = useRef({ onSendFeedback, onNotice })
  callbacksRef.current = { onSendFeedback, onNotice }

  useEffect(() => {
    const bridge = vela?.mcpApps
    if (typeof bridge?.fetchUiResource !== 'function') {
      setLoaded(null)
      setLoadError(t('artifacts.error.mcpServiceUnavailable'))
      return
    }

    let cancelled = false
    let registeredToken: string | null = null
    setLoadError(null)

    void bridge
      .fetchUiResource({
        scope,
        server,
        tool,
        resourceUri,
        ...(cwd ? { cwd } : {}),
        ...(sessionId ? { sessionId } : {}),
        title,
      })
      .then(
        (created) => {
          if (cancelled) {
            if (typeof vela?.artifacts?.revoke === 'function') {
              void vela.artifacts.revoke(created.artifact.token).catch(() => {})
            }
            return
          }
          registeredToken = created.artifact.token
          setLoaded({ key: requestKey, handle: created })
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
      if (registeredToken && typeof vela?.artifacts?.revoke === 'function') {
        void vela.artifacts.revoke(registeredToken).catch(() => {})
      }
    }
  }, [scope, server, tool, resourceUri, cwd, sessionId, title, requestKey, t])

  if (loadError) {
    return (
      <div className={codeStyles.alert} role="alert">
        <span>{loadError}</span>
      </div>
    )
  }

  if (!handle) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-[12px] text-muted">
        {t('artifacts.loadingPreview')}
      </div>
    )
  }

  return (
    <div
      className="flex flex-1 flex-col min-h-0 size-full bg-paper"
      data-mcp-app-stage="true"
    >
      <McpAppFrame
        fill
        handle={handle}
        theme={theme.appearance}
        toolArguments={toolArguments}
        toolResult={toolResult}
        className="flex flex-1 flex-col min-h-0 size-full"
        onSendToChat={async (text) => {
          if (!callbacksRef.current.onSendFeedback) return
          const outcome = await callbacksRef.current.onSendFeedback(
            text,
            'send',
          )
          callbacksRef.current.onNotice?.(
            outcome === 'drafted'
              ? t('artifacts.feedback.drafted')
              : t('artifacts.feedback.sent'),
          )
        }}
        onError={(message) => setLoadError(message)}
      />
    </div>
  )
}
