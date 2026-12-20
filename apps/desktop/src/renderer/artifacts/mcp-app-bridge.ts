/**
 * Host-side SEP-1865 AppBridge controller connecting a sandboxed MCP App iframe
 * (`vela-artifact://<token>/index.html`) to Vela Desktop via `PostMessageTransport`.
 */

import {
  AppBridge,
  type McpUiHostContext,
  PostMessageTransport,
} from '@modelcontextprotocol/ext-apps/app-bridge'
import { ARTIFACT_SCHEME } from '../../shared/artifacts.ts'
import type {
  McpAppHandle,
  McpAppsBridge,
  McpAppToolResult,
} from '../../shared/mcp-apps.ts'

const TEARDOWN_TIMEOUT_MS = 150

export type McpAppToolApprovalRequest = {
  server: string
  tool: string
  arguments: Record<string, unknown>
  reason: string
}

export type AttachMcpAppBridgeOptions = {
  handle: McpAppHandle
  contentWindow: Window
  theme: 'light' | 'dark'
  bridgeApi: McpAppsBridge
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
  onSizeChange?: (size: { width?: number; height?: number }) => void
  onInitialized?: () => void
  onError?: (message: string) => void
}

export type McpAppBridgeController = {
  setTheme(theme: 'light' | 'dark'): void
  sendToolInput(args: Record<string, unknown>): void
  sendToolResult(result: McpAppToolResult): void
  dispose(): Promise<void>
}

type BridgeToolResult = Awaited<
  ReturnType<NonNullable<AppBridge['oncalltool']>>
>

function buildHostContext(theme: 'light' | 'dark'): McpUiHostContext {
  return {
    theme,
    platform: 'desktop',
    displayMode: 'inline',
    availableDisplayModes: ['inline'],
  }
}

const ARTIFACT_TOKEN_RE = /^[0-9a-f]{32}$/

/** Verifies that an MCP App handle points strictly to its own `vela-artifact://` origin. */
export function isSafeMcpAppArtifactUrl(handle: McpAppHandle): boolean {
  try {
    const parsed = new URL(handle.artifact.url)
    const token = parsed.hostname.toLowerCase()
    return (
      parsed.protocol === `${ARTIFACT_SCHEME}:` &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.port === '' &&
      ARTIFACT_TOKEN_RE.test(token) &&
      `${ARTIFACT_SCHEME}://${token}` === handle.artifact.origin
    )
  } catch {
    return false
  }
}

function extractMessageText(content: readonly unknown[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (
      block &&
      typeof block === 'object' &&
      'type' in block &&
      block.type === 'text' &&
      'text' in block &&
      typeof block.text === 'string'
    ) {
      const trimmed = block.text.trim()
      if (trimmed.length > 0) parts.push(trimmed)
    }
  }
  return parts.join('\n').trim()
}

/**
 * Connects an `@modelcontextprotocol/ext-apps` `AppBridge` over `PostMessageTransport`
 * with strict `eventSource` verification (`contentWindow`) and approval-gated `tools/call`.
 */
export async function attachMcpAppBridge(
  options: AttachMcpAppBridgeOptions,
): Promise<McpAppBridgeController> {
  const { handle, contentWindow, bridgeApi } = options
  if (!isSafeMcpAppArtifactUrl(handle)) {
    throw new TypeError(
      `Disallowed MCP App artifact URL: ${handle.artifact.url}`,
    )
  }

  let disposed = false
  let initialized = false
  let pendingArgs = options.toolArguments
  let pendingResult = options.toolResult

  const bridge = new AppBridge(
    null,
    { name: 'Vela Desktop', version: '1.0.0' },
    {
      openLinks: {},
      serverTools: {},
      message: { text: {} },
      updateModelContext: { text: {}, structuredContent: {} },
    },
    { hostContext: buildHostContext(options.theme) },
  )

  const transport = new PostMessageTransport(contentWindow, contentWindow)

  bridge.oncalltool = async (params) => {
    try {
      const args = (params.arguments ?? {}) as Record<string, unknown>
      const invoke = (approved: boolean) =>
        bridgeApi.callServerTool({
          server: handle.server,
          tool: params.name,
          arguments: args,
          ...(handle.cwd ? { cwd: handle.cwd } : {}),
          ...(handle.sessionId ? { sessionId: handle.sessionId } : {}),
          ...(approved ? { approved: true } : {}),
        })

      let response = await invoke(false)
      if (!response.ok && response.kind === 'approval_required') {
        if (!options.onRequestToolApproval) {
          return {
            isError: true,
            content: [{ type: 'text', text: response.reason }],
          }
        }
        const approved =
          (await options.onRequestToolApproval({
            server: response.server,
            tool: response.tool,
            arguments: args,
            reason: response.reason,
          })) === true
        if (!approved) {
          return {
            isError: true,
            content: [
              { type: 'text', text: `Action "${response.tool}" was denied.` },
            ],
          }
        }
        response = await invoke(true)
      }

      if (!response.ok) {
        const message =
          response.kind === 'error' ? response.message : response.reason
        return {
          isError: true,
          content: [{ type: 'text', text: message }],
        }
      }

      return response.result as BridgeToolResult
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      options.onError?.(message)
      return {
        isError: true,
        content: [{ type: 'text', text: message }],
      }
    }
  }

  bridge.onmessage = async (params) => {
    const text = extractMessageText(params.content)
    if (!text || !options.onSendToChat) {
      return { isError: true }
    }
    try {
      await options.onSendToChat(text)
      return {}
    } catch (error) {
      options.onError?.(error instanceof Error ? error.message : String(error))
      return { isError: true }
    }
  }

  bridge.onopenlink = async ({ url }) => {
    try {
      await bridgeApi.openExternalLink({ url })
      return {}
    } catch {
      return { isError: true }
    }
  }

  bridge.onupdatemodelcontext = async ({ content, structuredContent }) => {
    options.onUpdateModelContext?.({ content, structuredContent })
    return {}
  }

  const flushPending = () => {
    if (disposed || !initialized) return
    if (pendingArgs !== undefined) {
      const nextArgs = pendingArgs
      pendingArgs = undefined
      void bridge.sendToolInput({ arguments: nextArgs }).catch(() => {})
    }
    if (pendingResult !== undefined) {
      const nextResult = pendingResult
      pendingResult = undefined
      void bridge.sendToolResult(nextResult as BridgeToolResult).catch(() => {})
    }
  }

  bridge.addEventListener('initialized', () => {
    if (disposed) return
    initialized = true
    flushPending()
    options.onInitialized?.()
  })

  bridge.addEventListener('sizechange', ({ width, height }) => {
    if (disposed) return
    options.onSizeChange?.({ width, height })
  })

  await bridge.connect(transport)

  return {
    setTheme(nextTheme) {
      if (disposed) return
      bridge.setHostContext(buildHostContext(nextTheme))
    },
    sendToolInput(args) {
      if (disposed) return
      pendingArgs = args
      flushPending()
    },
    sendToolResult(result) {
      if (disposed) return
      pendingResult = result
      flushPending()
    },
    async dispose() {
      if (disposed) return
      disposed = true
      if (initialized) {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            bridge.teardownResource({}).catch(() => {}),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, TEARDOWN_TIMEOUT_MS)
            }),
          ])
        } finally {
          clearTimeout(timer)
        }
      }
      await bridge.close().catch(() => {})
    },
  }
}
