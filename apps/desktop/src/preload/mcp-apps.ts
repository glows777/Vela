import { ipcRenderer } from 'electron'
import {
  MCP_APPS_REQUEST,
  type McpAppsBridge,
  type McpAppsRequest,
} from '../shared/mcp-apps.ts'

const ask = <T>(request: McpAppsRequest) =>
  ipcRenderer.invoke(MCP_APPS_REQUEST, request) as Promise<T>

export function createMcpAppsBridge(): McpAppsBridge {
  return {
    fetchUiResource: (input) => ask({ method: 'fetchUiResource', input }),
    callServerTool: (input) => ask({ method: 'callServerTool', input }),
    openExternalLink: (input) => ask({ method: 'openExternalLink', input }),
  }
}
