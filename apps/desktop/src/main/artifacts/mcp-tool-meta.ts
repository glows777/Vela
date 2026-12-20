/**
 * Pure main-process extractor projecting validated SEP-1865 `_meta.ui` metadata
 * from `packages/vela` MCP `ToolExecutionResult.value` (`details`) onto Desktop's
 * serializable `MessageToolMcpApp` contract.
 */

import type { MessageToolMcpApp } from '../../shared/bridge-messages.ts'
import type { McpAppToolResult } from '../../shared/mcp-apps.ts'

const MAX_TOOL_RESULT_JSON_BYTES = 256 * 1024
const MAX_MCP_ID_LENGTH = 256
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII controls in ui:// URIs and MCP identifiers
const CONTROL_OR_SPACE_RE = /[\x00-\x1f\x7f\s]/
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII controls in MCP identifiers
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyMcpId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_MCP_ID_LENGTH &&
    !CONTROL_CHAR_RE.test(value)
  )
}

function extractAuthoritativeMcpTarget(
  meta: Record<string, unknown>,
): { server: string; tool: string } | undefined {
  const velaMcp = isRecord(meta.velaMcp) ? meta.velaMcp : undefined
  if (!velaMcp) return undefined
  if (!isNonEmptyMcpId(velaMcp.server) || !isNonEmptyMcpId(velaMcp.tool)) {
    return undefined
  }
  return { server: velaMcp.server, tool: velaMcp.tool }
}

function isBasicUiUri(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith('ui://') &&
    value.length > 5 &&
    value.length <= 2048 &&
    !CONTROL_OR_SPACE_RE.test(value)
  )
}

/**
 * Parses Vela's canonical `mcp__<server>__<tool>` tool name back to `{ server, tool }`.
 * Returns `undefined` for non-MCP built-in or extension tools.
 */
export function parseMcpToolName(
  toolName: string,
): { server: string; tool: string } | undefined {
  if (!toolName.startsWith('mcp__')) return undefined
  const rest = toolName.slice('mcp__'.length)
  const sep = rest.indexOf('__')
  if (sep <= 0) return undefined
  const server = rest.slice(0, sep)
  const tool = rest.slice(sep + 2)
  if (!server || !tool) return undefined
  return { server, tool }
}

function extractBoundedToolResult(
  details: Record<string, unknown>,
): McpAppToolResult | undefined {
  if (!Array.isArray(details.content)) return undefined
  const structured = isRecord(details.structuredContent)
    ? details.structuredContent
    : undefined
  const candidate: McpAppToolResult = {
    content: details.content as McpAppToolResult['content'],
    ...(structured !== undefined ? { structuredContent: structured } : {}),
    ...(details.isError === true ? { isError: true } : {}),
  }
  try {
    if (
      Buffer.byteLength(JSON.stringify(candidate), 'utf8') >
      MAX_TOOL_RESULT_JSON_BYTES
    ) {
      return undefined
    }
  } catch {
    return undefined
  }
  return candidate
}

/**
 * Extracts validated SEP-1865 MCP App metadata from a tool's `details` payload
 * (`ToolExecutionResult.value`). Returns `undefined` for regular non-UI tools.
 */
export function extractToolMcpApp(
  toolName: string,
  details: unknown,
): MessageToolMcpApp | undefined {
  if (!isRecord(details)) return undefined
  const meta = isRecord(details._meta) ? details._meta : undefined
  const ui = isRecord(meta?.ui) ? meta.ui : undefined
  if (!ui) return undefined
  const resourceUri = ui.resourceUri
  if (!isBasicUiUri(resourceUri)) return undefined

  // Prefer authoritative un-normalized `{ server, tool }` stamped by `convertMcpResult`;
  // fall back to splitting the wire tool name only for legacy persisted rows.
  const target =
    (meta ? extractAuthoritativeMcpTarget(meta) : undefined) ??
    parseMcpToolName(toolName)
  if (!target) return undefined

  const prefersBorder =
    typeof ui.prefersBorder === 'boolean' ? ui.prefersBorder : undefined
  const toolResult = extractBoundedToolResult(details)

  return {
    server: target.server,
    tool: target.tool,
    resourceUri,
    ...(prefersBorder !== undefined ? { prefersBorder } : {}),
    ...(toolResult !== undefined ? { toolResult } : {}),
  }
}
