/**
 * Shared serializable IPC contract for SEP-1865 MCP Apps in Vela Desktop.
 * Kept strictly free of Node, Electron, and SDK runtime imports.
 */

import type { ArtifactSessionHandle } from './artifacts.ts'

export const MCP_APPS_REQUEST = 'vela:mcp-apps:request'

export type McpAppCspPolicy = {
  connectDomains: string[]
  resourceDomains: string[]
  frameDomains: string[]
  baseUriDomains: string[]
}

type McpAppFetchInput = {
  scope: string
  server: string
  tool: string
  resourceUri: string
  cwd?: string
  sessionId?: string
  title?: string
}

export type McpAppHandle = {
  artifact: ArtifactSessionHandle
  server: string
  tool: string
  resourceUri: string
  mimeType: string
  csp: McpAppCspPolicy
  prefersBorder?: boolean
  cwd?: string
  sessionId?: string
}

type McpAppContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'audio'; data: string; mimeType: string }
  | {
      type: 'resource'
      resource:
        | { uri: string; mimeType?: string; text: string }
        | { uri: string; mimeType?: string; blob: string }
    }
  | {
      type: 'resource_link'
      uri: string
      name: string
      title?: string
      description?: string
      mimeType?: string
      size?: number
    }

export type McpAppToolResult = {
  content: McpAppContentBlock[]
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

type McpAppCallToolInput = {
  server: string
  tool: string
  arguments: Record<string, unknown>
  cwd?: string
  sessionId?: string
  /** Must be explicitly set true after host/user confirmation for non-readOnly tools. */
  approved?: boolean
}

export type McpAppCallToolResponse =
  | { ok: true; result: McpAppToolResult }
  | {
      ok: false
      kind: 'approval_required'
      server: string
      tool: string
      reason: string
    }
  | { ok: false; kind: 'error'; message: string }

type McpAppOpenLinkInput = {
  url: string
}

export type McpAppsRequest =
  | { method: 'fetchUiResource'; input: McpAppFetchInput }
  | { method: 'callServerTool'; input: McpAppCallToolInput }
  | { method: 'openExternalLink'; input: McpAppOpenLinkInput }

export interface McpAppsBridge {
  fetchUiResource(input: McpAppFetchInput): Promise<McpAppHandle>
  callServerTool(input: McpAppCallToolInput): Promise<McpAppCallToolResponse>
  openExternalLink(input: McpAppOpenLinkInput): Promise<{ ok: true }>
}
