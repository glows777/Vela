/**
 * MCP server pooling, config parsing, and runtime adapter.
 * Connects to MCP servers over stdio, Streamable HTTP, or legacy SSE and registers
 * their tools as `mcp__<server>__<tool>`, deferred by default so `tool_search` loads them on demand.
 */

export {
  type McpExposure,
  type McpHttpServerConfig,
  type McpServerConfig,
  type McpServersFile,
  type McpStdioServerConfig,
  mcpConfig,
} from './config.ts'
export { McpPool } from './pool.ts'
export { createRuntimeMcpAdapter } from './runtime-adapter.ts'
