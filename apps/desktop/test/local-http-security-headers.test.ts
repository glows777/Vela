import { afterEach, describe, expect, test } from 'bun:test'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'
import {
  rejectUpgradeResponse,
  sendJsonResponse,
} from '../src/bridge/server-ws.ts'
import { handleProjectMcpHttpRequest } from '../src/main/projects/mcp-server.ts'
import { ProjectRpcAuthService } from '../src/main/projects/rpc-auth.ts'

const servers: Server[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    })
  }
})

async function startServer(
  handler: Parameters<typeof createServer>[0],
): Promise<{ url: string }> {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const port = (server.address() as AddressInfo).port
  return { url: `http://127.0.0.1:${port}` }
}

describe('P3-6: X-Content-Type-Options: nosniff on local Desktop HTTP endpoints', () => {
  test('bridge/server-ws sendJsonResponse and rejectUpgradeResponse emit X-Content-Type-Options: nosniff', async () => {
    const { url } = await startServer((_req, res) => {
      sendJsonResponse(res, 200, JSON.stringify({ ok: true }))
    })
    const res = await fetch(url)
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')

    const sock = new PassThrough()
    let raw = ''
    sock.on('data', (chunk) => {
      raw += chunk.toString('utf8')
    })
    rejectUpgradeResponse(sock, 401, 'Unauthorized', '{"ok":false}')
    await new Promise((r) => setTimeout(r, 10))
    expect(raw.toLowerCase()).toContain('x-content-type-options: nosniff')
  })

  test('projects/mcp-server emits X-Content-Type-Options: nosniff on JSON, 405, and 202 responses', async () => {
    const rpcAuth = new ProjectRpcAuthService()
    const minted = rpcAuth.mintToken({
      projectId: 'proj-1',
      projectSlug: 'demo',
      threadId: 'main',
      role: 'main',
    })
    const token = minted.token

    const { url } = await startServer((req, res) => {
      void handleProjectMcpHttpRequest({
        req,
        res,
        rpcAuth,
        ports: {
          store: {
            getProject: async () => ({
              id: 'proj-1',
              slug: 'demo',
              archived: false,
              name: 'Demo',
              repos: [],
            }),
          },
        } as never,
      })
    })

    // 405 Method Not Allowed
    const getRes = await fetch(`${url}/mcp`, { method: 'GET' })
    expect(getRes.status).toBe(405)
    expect(getRes.headers.get('x-content-type-options')).toBe('nosniff')

    // 401 Unauthorized JSON
    const unauth = await fetch(`${url}/mcp`, { method: 'POST', body: '{}' })
    expect(unauth.status).toBe(401)
    expect(unauth.headers.get('x-content-type-options')).toBe('nosniff')

    // 202 Accepted JSON-RPC notification
    const notif = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      }),
    })
    expect(notif.status).toBe(202)
    expect(notif.headers.get('x-content-type-options')).toBe('nosniff')
  })
})
