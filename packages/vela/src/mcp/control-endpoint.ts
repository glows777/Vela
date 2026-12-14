import { randomBytes } from 'node:crypto'
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'

interface ControlTools {
  instructions?: string
  list(): Promise<Tool[]>
  call(name: string, input: Record<string, unknown>): Promise<unknown>
}

/** One stateless MCP endpoint per runtime. Each bearer resolves to one live child generation. */
export async function listenForRuntimeControl() {
  const scopes = new Map<string, ControlTools>()
  let authority: string
  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (
      req.url !== '/mcp' ||
      req.headers.host !== authority ||
      (req.headers.origin && req.headers.origin !== `http://${authority}`)
    ) {
      res.writeHead(403).end()
      return
    }
    const auth = req.headers.authorization ?? ''
    const tools = scopes.get(auth)
    if (!tools) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end()
      return
    }
    function current() {
      if (!tools || scopes.get(auth) !== tools)
        throw Error('Runtime Control credential expired')
      return tools
    }
    const server = new Server(
      { name: 'vela_runtime', version: '1' },
      { capabilities: { tools: {} }, instructions: tools.instructions },
    )
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: await current().list(),
    }))
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      try {
        const result = await current().call(params.name, params.arguments ?? {})
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text:
                error instanceof Error ? error.message : 'Runtime tool failed',
            },
          ],
        }
      }
    })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    res.once('close', () => {
      void server.close()
    })
    await server.connect(transport)
    await transport.handleRequest(req, res)
  }
  const http = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject)
    http.listen(0, '127.0.0.1', () => {
      http.off('error', reject)
      resolve()
    })
  })
  const address = http.address()
  if (!address || typeof address !== 'object')
    throw Error('Runtime Control failed to bind loopback')
  authority = `127.0.0.1:${address.port}`
  http.unref()
  return {
    grant(tools: ControlTools) {
      const token = randomBytes(32).toString('base64url')
      const auth = `Bearer ${token}`
      scopes.set(auth, tools)
      return {
        url: `http://${authority}/mcp`,
        token,
        revoke: () => {
          scopes.delete(auth)
        },
      }
    },
    async close() {
      scopes.clear()
      const stopped = new Promise<void>((resolve, reject) =>
        http.close((error) => (error ? reject(error) : resolve())),
      )
      http.closeAllConnections()
      await stopped
    },
  }
}
