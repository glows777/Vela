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
import { vela } from '../vela.ts'
import type { ArtifactFeedbackOutcome } from './artifact-context.tsx'
import {
  type ArtifactLoadError,
  ArtifactStageFallback,
} from './artifact-stage-controls.tsx'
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
  onHandleChange?: (handle: McpAppHandle | null) => void
  onSendFeedback?: (
    text: string,
    mode?: 'send' | 'draft',
  ) => Promise<ArtifactFeedbackOutcome> | ArtifactFeedbackOutcome
  onNotice?: (message: string) => void
}

export function buildMcpAppRequestKey(input: {
  scope: string
  server: string
  tool: string
  resourceUri: string
  cwd?: string
  sessionId?: string
  title: string
  reloadNonce: number
}): string {
  return [
    input.scope,
    input.server,
    input.tool,
    input.resourceUri,
    input.cwd ?? '',
    input.sessionId ?? '',
    input.title,
    String(input.reloadNonce),
  ].join('\0')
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
  onHandleChange,
  onSendFeedback,
  onNotice,
}: McpAppStageProps) {
  const { t } = useI18n()
  const [loaded, setLoaded] = useState<{
    key: string
    handle: McpAppHandle
  } | null>(null)
  const [loadError, setLoadError] = useState<ArtifactLoadError | null>(null)
  const requestKey = buildMcpAppRequestKey({
    scope,
    server,
    tool,
    resourceUri,
    cwd,
    sessionId,
    title,
    reloadNonce,
  })
  const handle = loaded?.key === requestKey ? loaded.handle : null

  const callbacksRef = useRef({ onHandleChange, onSendFeedback, onNotice })
  callbacksRef.current = { onHandleChange, onSendFeedback, onNotice }

  useEffect(() => {
    const bridge = vela?.mcpApps
    if (typeof bridge?.fetchUiResource !== 'function') {
      setLoaded(null)
      setLoadError({ key: 'artifacts.error.mcpServiceUnavailable' })
      callbacksRef.current.onHandleChange?.(null)
      return
    }

    let cancelled = false
    let registeredToken: string | null = null
    setLoadError(null)
    callbacksRef.current.onHandleChange?.(null)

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
          callbacksRef.current.onHandleChange?.(created)
        },
        (cause) => {
          if (!cancelled) {
            setLoaded(null)
            setLoadError({ text: errorMessage(cause) })
            callbacksRef.current.onHandleChange?.(null)
          }
        },
      )

    return () => {
      cancelled = true
      callbacksRef.current.onHandleChange?.(null)
      if (registeredToken && typeof vela?.artifacts?.revoke === 'function') {
        void vela.artifacts.revoke(registeredToken).catch(() => {})
      }
    }
  }, [scope, server, tool, resourceUri, cwd, sessionId, title, requestKey])

  if (loadError || !handle) {
    return <ArtifactStageFallback loadError={loadError} />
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
        onError={(message) => setLoadError({ text: message })}
      />
    </div>
  )
}
