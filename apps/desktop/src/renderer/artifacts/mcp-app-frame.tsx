/**
 * Standalone interactive React component for sandboxed MCP App previews.
 * Mounts an isolated `vela-artifact://<token>/index.html` iframe and connects
 * it to the host bridge without touching any other renderer panels.
 */

import { useEffect, useRef, useState } from 'react'
import type {
  McpAppHandle,
  McpAppsBridge,
  McpAppToolResult,
} from '../../shared/mcp-apps.ts'
import { useI18n } from '../i18n.tsx'
import { vela } from '../vela.ts'
import {
  attachMcpAppBridge,
  isSafeMcpAppArtifactUrl,
  type McpAppBridgeController,
  type McpAppToolApprovalRequest,
} from './mcp-app-bridge.ts'

const DEFAULT_FRAME_HEIGHT = 360
const MIN_FRAME_HEIGHT = 120
const MAX_FRAME_HEIGHT = 2400

export type McpAppFrameProps = {
  handle: McpAppHandle
  theme: 'light' | 'dark'
  toolArguments?: Record<string, unknown>
  toolResult?: McpAppToolResult
  onSendToChat?: (text: string) => Promise<void> | void
  onRequestToolApproval?: (
    request: McpAppToolApprovalRequest,
  ) => Promise<boolean>
  onUpdateModelContext?: (context: {
    content?: unknown[]
    structuredContent?: Record<string, unknown>
  }) => void
  onError?: (message: string) => void
  bridgeApi?: McpAppsBridge
  className?: string
  /** When true, stretches the iframe to fill its flex parent (used in `<ArtifactsPanel />`). */
  fill?: boolean
}

type PendingApproval = {
  request: McpAppToolApprovalRequest
  resolve: (approved: boolean) => void
}

/** Standalone interactive frame rendering a sandboxed MCP App preview. */
export function McpAppFrame(props: McpAppFrameProps) {
  const { t } = useI18n()
  const {
    handle,
    theme,
    toolArguments,
    toolResult,
    className,
    fill = false,
  } = props
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const controllerRef = useRef<McpAppBridgeController | null>(null)
  const callbacksRef = useRef(props)
  callbacksRef.current = props
  const tRef = useRef(t)
  tRef.current = t

  const [height, setHeight] = useState(DEFAULT_FRAME_HEIGHT)
  const [approvals, setApprovals] = useState<PendingApproval[]>([])
  const approvalsRef = useRef<PendingApproval[]>([])
  approvalsRef.current = approvals
  const safeUrl = isSafeMcpAppArtifactUrl(handle)

  useEffect(() => {
    if (!safeUrl) {
      callbacksRef.current.onError?.(
        tRef.current('artifacts.error.previewUrlDisallowed'),
      )
      return
    }
    const contentWindow = iframeRef.current?.contentWindow
    if (!contentWindow) return

    let cancelled = false
    let active: McpAppBridgeController | null = null
    const bridgeApi = callbacksRef.current.bridgeApi ?? vela.mcpApps

    const requestApproval = (
      request: McpAppToolApprovalRequest,
    ): Promise<boolean> => {
      if (callbacksRef.current.onRequestToolApproval) {
        return callbacksRef.current.onRequestToolApproval(request)
      }
      return new Promise<boolean>((resolve) => {
        setApprovals((prev) => [...prev, { request, resolve }])
      })
    }

    void attachMcpAppBridge({
      handle,
      contentWindow,
      theme: callbacksRef.current.theme,
      bridgeApi,
      toolArguments: callbacksRef.current.toolArguments,
      toolResult: callbacksRef.current.toolResult,
      onSendToChat: (text) => callbacksRef.current.onSendToChat?.(text),
      onRequestToolApproval: requestApproval,
      onUpdateModelContext: (ctx) =>
        callbacksRef.current.onUpdateModelContext?.(ctx),
      onSizeChange: ({ height: nextHeight }) => {
        if (typeof nextHeight === 'number' && Number.isFinite(nextHeight)) {
          const clamped = Math.max(
            MIN_FRAME_HEIGHT,
            Math.min(MAX_FRAME_HEIGHT, Math.round(nextHeight)),
          )
          setHeight(clamped)
        }
      },
      onError: (msg) => callbacksRef.current.onError?.(msg),
    })
      .then((ctrl) => {
        if (cancelled) {
          void ctrl.dispose()
          return
        }
        active = ctrl
        controllerRef.current = ctrl
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          callbacksRef.current.onError?.(
            error instanceof Error ? error.message : String(error),
          )
        }
      })

    return () => {
      cancelled = true
      controllerRef.current = null
      for (const item of approvalsRef.current) item.resolve(false)
      approvalsRef.current = []
      setApprovals([])
      void active?.dispose()
    }
  }, [handle, safeUrl])

  useEffect(() => {
    controllerRef.current?.setTheme(theme)
  }, [theme])

  useEffect(() => {
    if (toolArguments !== undefined) {
      controllerRef.current?.sendToolInput(toolArguments)
    }
  }, [toolArguments])

  useEffect(() => {
    if (toolResult !== undefined) {
      controllerRef.current?.sendToolResult(toolResult)
    }
  }, [toolResult])

  const activeApproval = approvals[0]
  const resolveActiveApproval = (approved: boolean) => {
    const current = activeApproval
    if (!current) return
    setApprovals((prev) => prev.filter((item) => item !== current))
    current.resolve(approved)
  }

  if (!safeUrl) {
    return (
      <div className="p-3 text-sm text-[var(--vela-subtle)]">
        {t('artifacts.error.previewUnavailable')}
      </div>
    )
  }

  return (
    <div
      className={className}
      data-prefers-border={handle.prefersBorder === true ? 'true' : undefined}
    >
      {activeApproval ? (
        <div
          role="alertdialog"
          aria-label={t('artifacts.approval.requiredAria')}
          data-mcp-app-approval="true"
          className="flex flex-none items-center justify-between gap-2 border-b border-b-hairline bg-note-paper px-3.5 py-2 text-[12px] text-ink"
        >
          <span
            className="min-w-0 flex-1 leading-[1.35]"
            title={activeApproval.request.reason}
          >
            {activeApproval.request.reason}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => resolveActiveApproval(false)}
              className="h-[26px] rounded-[var(--vela-radius-pill)] border border-hairline bg-paper px-2.5 text-[11.5px] font-medium text-muted cursor-default hover:bg-menu-hover hover:text-ink"
            >
              {t('artifacts.actions.deny')}
            </button>
            <button
              type="button"
              onClick={() => resolveActiveApproval(true)}
              className="h-[26px] rounded-[var(--vela-radius-pill)] border-0 bg-button px-3 text-[11.5px] font-medium text-on-button cursor-default hover:bg-button-hover active:bg-button-active"
            >
              {t('artifacts.actions.allow')}
            </button>
          </div>
        </div>
      ) : null}
      <iframe
        ref={iframeRef}
        src={handle.artifact.url}
        title={handle.artifact.title}
        sandbox="allow-scripts allow-same-origin allow-forms"
        data-mcp-app-iframe="true"
        className={
          fill ? 'block flex-1 size-full border-0 bg-paper' : undefined
        }
        style={
          fill ? undefined : { width: '100%', height: `${height}px`, border: 0 }
        }
      />
    </div>
  )
}
