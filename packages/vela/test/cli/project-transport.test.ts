import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import {
  createServer as createNetServer,
  type Server as NetServer,
  type Socket,
} from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createProjectRpcClient,
  exitCodeForProjectError,
  formatProjectError,
  normalizeProjectApiEndpoint,
  ProjectRpcError,
  parseProjectEnv,
  resolveProjectTransportConfig,
} from '../../src/cli/project/transport.ts'

const scratchDirs: string[] = []
const closeFns: Array<() => Promise<void>> = []

function makeShortTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

function trackNetServer(server: NetServer): () => Promise<void> {
  const sockets = new Set<Socket>()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  return () => {
    for (const socket of [...sockets]) socket.destroy()
    sockets.clear()
    return new Promise<void>((resolveClose) =>
      server.close(() => resolveClose()),
    )
  }
}

afterEach(async () => {
  for (const close of closeFns.splice(0).reverse()) {
    await close()
  }
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('vela project transport', () => {
  test('parses env context and normalizes VELA_PROJECT_API endpoints cleanly', () => {
    const envCtx = parseProjectEnv({
      VELA_PROJECT_SLUG: ' alpha ',
      VELA_PROJECT_ID: 'proj_123',
      VELA_THREAD_ID: 'thr_9',
      VELA_PROJECT_ROLE: 'main',
      VELA_PROJECT_SOCK: '/tmp/projects.sock',
      VELA_PROJECT_API: 'https://host.tailnet:4747/',
      VELA_PROJECT_TOKEN: 'vpt_secret',
      VELA_PROJECT_TIMEOUT_MS: '5000',
    })
    expect(envCtx).toEqual({
      projectSlug: 'alpha',
      projectId: 'proj_123',
      threadId: 'thr_9',
      role: 'main',
      sockPath: '/tmp/projects.sock',
      apiUrl: 'https://host.tailnet:4747/',
      token: 'vpt_secret',
      timeoutMs: 5000,
    })

    expect(normalizeProjectApiEndpoint('http://127.0.0.1:4747')).toBe(
      'http://127.0.0.1:4747/v1/projects/rpc',
    )
    expect(normalizeProjectApiEndpoint('http://127.0.0.1:4747///')).toBe(
      'http://127.0.0.1:4747/v1/projects/rpc',
    )
    expect(
      normalizeProjectApiEndpoint('https://host.tailnet:4747/v1/projects/rpc/'),
    ).toBe('https://host.tailnet:4747/v1/projects/rpc')
    expect(() => normalizeProjectApiEndpoint('ftp://host/api')).toThrow(
      'Invalid VELA_PROJECT_API protocol',
    )
    expect(() => normalizeProjectApiEndpoint('not-a-url')).toThrow(
      'Invalid VELA_PROJECT_API URL',
    )

    const httpCfg = resolveProjectTransportConfig({
      agentDir: '/tmp/agent',
      env: {
        VELA_PROJECT_API: 'http://127.0.0.1:4747/',
        VELA_PROJECT_SOCK: '/tmp/ignored.sock',
        VELA_PROJECT_TOKEN: 'vpt_abc',
      },
    })
    expect(httpCfg.config.mode).toBe('http')

    const sockCfg = resolveProjectTransportConfig({
      agentDir: '/tmp/agent',
      env: {},
    })
    expect(sockCfg.config).toMatchObject({
      mode: 'socket',
      socketPath: '/tmp/agent/projects.sock',
      controllerTokenCandidates: ['/tmp/agent/.projects-controller.token'],
    })
  })

  test('reassembles multibyte UTF-8 NDJSON frames split mid-codepoint over Unix socket and uses controller token fallback', async () => {
    const dir = makeShortTempDir('vp-utf8-')
    const sockPath = join(dir, 'projects.sock')
    const controllerToken = 'vpc_controller_test_token_123456'
    writeFileSync(
      join(dir, '.projects-controller.token'),
      `${controllerToken}\n`,
      { mode: 0o600 },
    )

    const multibyteReply = '你好世界 🚀 résumé — 日本語テスト'
    let receivedFrame: Record<string, unknown> | null = null

    const server = createNetServer((socket) => {
      let buf = Buffer.alloc(0)
      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        const nl = buf.indexOf(0x0a)
        if (nl < 0) return
        receivedFrame = JSON.parse(
          buf.subarray(0, nl).toString('utf8'),
        ) as Record<string, unknown>
        const payload = Buffer.from(
          `${JSON.stringify({ id: receivedFrame.id, ok: true, data: { text: multibyteReply } })}\n`,
          'utf8',
        )
        // Deliberately write 1 byte at a time so every multibyte UTF-8 sequence is split across chunks.
        let offset = 0
        const pump = () => {
          if (offset >= payload.length || socket.destroyed) return
          socket.write(payload.subarray(offset, offset + 1))
          offset += 1
          if (offset < payload.length) setTimeout(pump, 0)
        }
        pump()
      })
    })
    const closeServer = trackNetServer(server)
    await new Promise<void>((resolveListen) =>
      server.listen(sockPath, resolveListen),
    )
    closeFns.push(closeServer)

    const client = createProjectRpcClient({
      agentDir: dir,
      env: {},
    })
    expect(client.mode).toBe('socket')
    const data = await client.call<{ text: string }>({
      method: 'info',
      projectSlug: 'alpha',
    })
    expect(data.text).toBe(multibyteReply)
    expect(receivedFrame).toMatchObject({
      token: controllerToken,
      request: { method: 'info', projectSlug: 'alpha' },
    })
  })

  test('reports actionable errors on missing socket, missing token, and timeout', async () => {
    const dir = makeShortTempDir('vp-err-')
    // When both projects.sock and controller token are absent (controller stopped), report missing_socket.
    const stoppedControllerClient = createProjectRpcClient({
      agentDir: dir,
      env: {},
    })
    await expect(
      stoppedControllerClient.call({ method: 'info' }),
    ).rejects.toMatchObject({
      kind: 'missing_socket',
      code: 'ENOENT',
    })

    const missingSocketClient = createProjectRpcClient({
      agentDir: dir,
      env: { VELA_PROJECT_TOKEN: 'vpt_dummy' },
    })
    await expect(
      missingSocketClient.call({ method: 'info' }),
    ).rejects.toMatchObject({
      kind: 'missing_socket',
      code: 'ENOENT',
    })

    const hangSock = join(dir, 'hang.sock')
    const hangServer = createNetServer((socket) => {
      // Intentionally never replies to exercise timeout cleanup.
      socket.on('error', () => {})
    })
    const closeHangServer = trackNetServer(hangServer)
    await new Promise<void>((resolveListen) =>
      hangServer.listen(hangSock, resolveListen),
    )
    closeFns.push(closeHangServer)

    // When socket exists but both VELA_PROJECT_TOKEN and controller token file are absent, report missing_token.
    const missingTokenClient = createProjectRpcClient({
      agentDir: dir,
      env: { VELA_PROJECT_SOCK: hangSock },
    })
    await expect(
      missingTokenClient.call({ method: 'info' }),
    ).rejects.toMatchObject({
      kind: 'missing_token',
    })

    const timeoutClient = createProjectRpcClient({
      agentDir: dir,
      env: {
        VELA_PROJECT_SOCK: hangSock,
        VELA_PROJECT_TOKEN: 'vpt_dummy',
        VELA_PROJECT_TIMEOUT_MS: '80',
      },
    })
    await expect(timeoutClient.call({ method: 'info' })).rejects.toMatchObject({
      kind: 'timeout',
    })
  })

  test('sends remote HTTP POST /v1/projects/rpc with Bearer token and maps 401/403/409 exit codes', async () => {
    let lastAuth: string | undefined
    let lastPath: string | undefined
    let lastBody: unknown

    const server = createHttpServer((req, res) => {
      lastAuth = req.headers.authorization
      lastPath = req.url
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        lastBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const reqObj = lastBody as { method?: string }
        if (lastAuth !== 'Bearer vpt_valid_token') {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: false,
              error: {
                code: 'unauthorized',
                message: 'Invalid project token.',
              },
            }),
          )
          return
        }
        if (reqObj.method === 'handoff') {
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: false,
              error: {
                code: 'unauthorized',
                message: 'Role "thread" cannot invoke projects.handoff.',
              },
            }),
          )
          return
        }
        if (reqObj.method === 'resolveApproval') {
          res.writeHead(409, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: false,
              error: {
                code: 'invalid_request',
                message: 'Prompt fingerprint mismatch.',
                conflictCode: 'approval_conflict',
                reason: 'fingerprint_mismatch',
              },
            }),
          )
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, data: { remote: true } }))
      })
    })
    await new Promise<void>((resolveListen) =>
      server.listen(0, '127.0.0.1', resolveListen),
    )
    const addr = server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}/`
    closeFns.push(() => {
      server.closeAllConnections?.()
      return new Promise<void>((resolveClose) =>
        server.close(() => resolveClose()),
      )
    })

    const okClient = createProjectRpcClient({
      agentDir: '/tmp/unused',
      env: {
        VELA_PROJECT_API: baseUrl,
        VELA_PROJECT_TOKEN: 'vpt_valid_token',
      },
    })
    expect(okClient.mode).toBe('http')
    expect(
      await okClient.call<{ remote: boolean }>({ method: 'info' }),
    ).toEqual({ remote: true })
    expect(lastPath).toBe('/v1/projects/rpc')
    expect(lastAuth).toBe('Bearer vpt_valid_token')

    const missingTokClient = createProjectRpcClient({
      agentDir: '/tmp/unused',
      env: { VELA_PROJECT_API: baseUrl },
    })
    try {
      await missingTokClient.call({ method: 'info' })
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(ProjectRpcError)
      expect(exitCodeForProjectError(error)).toBe(3)
      expect(formatProjectError(error)).toContain('401 Unauthorized')
    }

    const badTokClient = createProjectRpcClient({
      agentDir: '/tmp/unused',
      env: { VELA_PROJECT_API: baseUrl, VELA_PROJECT_TOKEN: 'vpt_bad' },
    })
    try {
      await badTokClient.call({ method: 'info' })
      expect.unreachable()
    } catch (error) {
      expect(exitCodeForProjectError(error)).toBe(3)
      expect(formatProjectError(error)).toContain('Invalid project token')
    }

    try {
      await okClient.call({ method: 'handoff' })
      expect.unreachable()
    } catch (error) {
      expect(exitCodeForProjectError(error)).toBe(4)
      expect(
        formatProjectError(error, { role: 'thread', projectSlug: 'alpha' }),
      ).toContain('[403 Forbidden]')
    }

    try {
      await okClient.call({ method: 'resolveApproval' })
      expect.unreachable()
    } catch (error) {
      expect(exitCodeForProjectError(error)).toBe(5)
      expect(formatProjectError(error)).toContain(
        '409 Conflict (approval_conflict: fingerprint_mismatch)',
      )
    }
  })
})
