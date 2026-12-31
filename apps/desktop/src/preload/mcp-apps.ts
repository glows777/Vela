import { ipcRenderer } from 'electron'
import {
  MCP_APPS_REQUEST,
  type McpAppsBridge,
  type McpAppsRequest,
} from '../shared/mcp-apps.ts'
import { createContractMethodProxy } from './contract-proxy.ts'

const ask = <TResult = unknown>(request: McpAppsRequest): Promise<TResult> =>
  ipcRenderer.invoke(MCP_APPS_REQUEST, request) as Promise<TResult>

export function createMcpAppsBridge(): McpAppsBridge {
  return createContractMethodProxy<McpAppsBridge, McpAppsRequest>(ask, {
    fetchUiResource: ['input'],
    callServerTool: ['input'],
    openExternalLink: ['input'],
  })
}
