import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const CLI_MAIN = resolve(import.meta.dir, '../../src/cli/main.ts')
const scratchDirs: string[] = []
const closeFns: Array<() => Promise<void>> = []

function makeShortTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const close of closeFns.splice(0).reverse()) {
    await close()
  }
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

type RpcAuthState = {
  controllerToken: string
  mainToken: string
  threadToken: string
  libraryFiles: Map<string, Buffer>
  memories: Map<string, { name: string; type: string; content: string }>
}

function handleMockRpc(
  auth: RpcAuthState,
  token: string,
  req: Record<string, unknown>,
): { status: number; body: Record<string, unknown> } {
  const role =
    token === auth.controllerToken
      ? 'controller'
      : token === auth.mainToken
        ? 'main'
        : token === auth.threadToken
          ? 'thread'
          : null
  if (!role) {
    return {
      status: 401,
      body: {
        ok: false,
        status: 401,
        error: { code: 'unauthorized', message: 'Invalid or revoked token.' },
      },
    }
  }

  const method = String(req.method ?? '')
  if (
    role === 'thread' &&
    ['spawn', 'steer', 'resolve', 'propose', 'message', 'handoff'].includes(
      method,
    )
  ) {
    return {
      status: 403,
      body: {
        ok: false,
        status: 403,
        error: {
          code: 'unauthorized',
          message: `Project token with role "thread" is not authorized to invoke "projects.${method}".`,
        },
      },
    }
  }

  if (method === 'info') {
    const slug = String(req.projectSlug ?? 'alpha')
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          project: {
            id: 'proj_alpha',
            slug,
            name: 'Alpha Project',
            goal: 'End-to-end CLI verification',
            repos: [],
            engineDefaults: {
              coordinator: { engine: 'claude' },
              defaultThread: { engine: 'codex' },
            },
            useAccountMemory: false,
            p2pEnabled: true,
            autoSleepIdleThreads: true,
            pinned: false,
            archived: false,
            mainTerminalAddress: 't1',
          },
          instructions: 'Stay concise.',
          activeWork: '## Active work\n_None._',
          threads: [],
          pendingProposals: [],
          pendingP2PApprovals: [],
          p2pGrants: [],
        },
      },
    }
  }

  if (method === 'memory') {
    const action = String(req.action ?? '')
    if (action === 'save') {
      const filename = `${String(req.name).toLowerCase().replace(/\s+/g, '-')}.md`
      auth.memories.set(filename, {
        name: String(req.name),
        type: String(req.type),
        content: String(req.content),
      })
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            layer: 'project',
            filename,
            name: req.name,
            type: req.type,
            content: req.content,
          },
        },
      }
    }
    if (action === 'list') {
      return {
        status: 200,
        body: {
          ok: true,
          data: [...auth.memories.entries()].map(([filename, entry]) => ({
            layer: 'project',
            filename,
            name: entry.name,
            type: entry.type,
            sizeBytes: Buffer.byteLength(entry.content, 'utf8'),
          })),
        },
      }
    }
  }

  if (method === 'library') {
    const action = String(req.action ?? '')
    if (action === 'registerArtifact') {
      const rel = String(req.relativePath)
      const path = rel.startsWith('Artifacts/') ? rel : `Artifacts/${rel}`
      const buf =
        req.encoding === 'base64'
          ? Buffer.from(String(req.content ?? ''), 'base64')
          : Buffer.from(String(req.content ?? ''), 'utf8')
      auth.libraryFiles.set(path, buf)
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            path,
            name: path.split('/').pop(),
            kind: 'file',
            sizeBytes: buf.length,
            description: req.description,
          },
        },
      }
    }
    if (action === 'readFile') {
      const targetPath = String(req.targetPath)
      const buf = auth.libraryFiles.get(targetPath)
      if (!buf) {
        return {
          status: 400,
          body: {
            ok: false,
            status: 400,
            error: {
              code: 'invalid_request',
              message: `File not found: ${targetPath}`,
            },
          },
        }
      }
      const offset = Number(req.offset ?? 0)
      const maxBytes = Number(req.maxBytes ?? 262_144)
      const slice = buf.subarray(offset, offset + maxBytes)
      const nextOffset = offset + slice.length
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            path: targetPath,
            name: targetPath.split('/').pop(),
            source: 'managed',
            mimeType: 'text/plain',
            isBinary: false,
            encoding: 'utf8',
            content: slice.toString('utf8'),
            offset,
            bytesRead: slice.length,
            totalBytes: buf.length,
            nextOffset,
            hasMore: nextOffset < buf.length,
            truncated: nextOffset < buf.length,
            updatedAt: Date.now(),
          },
        },
      }
    }
  }

  if (method === 'resolve' && req.threadId === 'thr_conflict') {
    return {
      status: 409,
      body: {
        ok: false,
        status: 409,
        error: {
          code: 'invalid_request',
          message: 'Thread state changed concurrently.',
          conflictCode: 'proposal_conflict',
          reason: 'stale_state',
        },
      },
    }
  }

  return { status: 200, body: { ok: true, data: { echo: req } } }
}

async function runCli(
  args: string[],
  env: Record<string, string>,
  cwd?: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(
    [process.execPath, '--no-env-file', CLI_MAIN, ...args],
    {
      cwd,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? tmpdir(),
        ...env,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { exitCode, stdout, stderr }
}

describe('vela project CLI integration (real Unix socket + real HTTP RPC server)', () => {
  test('executes real CLI binary over Unix socket and remote HTTP including chunked library read & 401/403/409 exit codes', async () => {
    const dir = makeShortTempDir('vp-int-')
    const sockPath = join(dir, 'projects.sock')
    const auth: RpcAuthState = {
      controllerToken: 'vpc_integration_controller_token',
      mainToken: 'vpt_integration_main_token_1234567890',
      threadToken: 'vpt_integration_thread_token_1234567890',
      libraryFiles: new Map(),
      memories: new Map(),
    }
    writeFileSync(
      join(dir, '.projects-controller.token'),
      `${auth.controllerToken}\n`,
      { mode: 0o600 },
    )

    // Real Unix Domain Socket NDJSON RPC server (mode 0600)
    const sockClients = new Set<Socket>()
    const sockServer = createNetServer((socket) => {
      sockClients.add(socket)
      socket.on('close', () => sockClients.delete(socket))
      let buf = Buffer.alloc(0)
      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        let nl = buf.indexOf(0x0a)
        while (nl >= 0) {
          const line = buf.subarray(0, nl).toString('utf8').trim()
          buf = buf.subarray(nl + 1)
          if (line) {
            const frame = JSON.parse(line) as {
              id?: string
              token?: string
              request: Record<string, unknown>
            }
            const res = handleMockRpc(auth, frame.token ?? '', frame.request)
            socket.write(
              `${JSON.stringify({ id: frame.id ?? null, ...res.body })}\n`,
            )
          }
          nl = buf.indexOf(0x0a)
        }
      })
    })
    await new Promise<void>((resolveListen) =>
      sockServer.listen(sockPath, resolveListen),
    )
    chmodSync(sockPath, 0o600)
    closeFns.push(() => {
      for (const socket of [...sockClients]) socket.destroy()
      sockClients.clear()
      return new Promise<void>((resolveClose) =>
        sockServer.close(() => resolveClose()),
      )
    })

    // Real HTTP POST /v1/projects/rpc server
    const httpServer = createHttpServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/projects/rpc') {
        res.writeHead(404)
        res.end()
        return
      }
      const rawAuth = req.headers.authorization ?? ''
      const token = rawAuth.startsWith('Bearer ') ? rawAuth.slice(7).trim() : ''
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const payload = JSON.parse(
          Buffer.concat(chunks).toString('utf8'),
        ) as Record<string, unknown>
        const result = handleMockRpc(auth, token, payload)
        res.writeHead(result.status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(result.body))
      })
    })
    await new Promise<void>((resolveListen) =>
      httpServer.listen(0, '127.0.0.1', resolveListen),
    )
    const { port } = httpServer.address() as { port: number }
    const apiBase = `http://127.0.0.1:${port}`
    closeFns.push(() => {
      httpServer.closeAllConnections?.()
      return new Promise<void>((resolveClose) =>
        httpServer.close(() => resolveClose()),
      )
    })

    // 1. Human local CLI over Unix socket using controller token fallback + --agent-dir
    const humanInfo = await runCli(
      ['--agent-dir', dir, 'project', 'info', '--project', 'alpha', '--json'],
      {},
    )
    expect(humanInfo.exitCode).toBe(0)
    expect(JSON.parse(humanInfo.stdout).project.name).toBe('Alpha Project')

    // 2. Scoped Main token over local Unix socket saving & listing memory
    const mainEnv = {
      VELA_PROJECT_SOCK: sockPath,
      VELA_PROJECT_TOKEN: auth.mainToken,
      VELA_PROJECT_SLUG: 'alpha',
      VELA_THREAD_ID: 'main_1',
      VELA_PROJECT_ROLE: 'main',
    }
    const saveMem = await runCli(
      [
        'project',
        'memory',
        'save',
        '--name',
        'CLI Rules',
        '--content',
        'Keep zero public API diffs',
        '--json',
      ],
      mainEnv,
    )
    expect(saveMem.exitCode).toBe(0)
    expect(JSON.parse(saveMem.stdout).filename).toBe('cli-rules.md')

    const listMem = await runCli(
      ['project', 'memory', 'list', '--json'],
      mainEnv,
    )
    expect(listMem.exitCode).toBe(0)
    expect(JSON.parse(listMem.stdout)).toHaveLength(1)

    // 2b. C3 P2P ask delivery emits `vela project message reply --correlation-id <id> "<reply>"`
    const p2pReply = await runCli(
      [
        'project',
        'message',
        'reply',
        '--correlation-id',
        'corr_c3_ask',
        'Yes, green across the board!',
        '--json',
      ],
      mainEnv,
    )
    expect(p2pReply.exitCode).toBe(0)
    expect(JSON.parse(p2pReply.stdout).echo).toMatchObject({
      method: 'message',
      action: 'reply',
      fromProjectSlug: 'alpha',
      correlationId: 'corr_c3_ask',
      body: 'Yes, green across the board!',
      fromThreadId: 'main_1',
    })

    // 3. Scoped Thread token ACL rejection -> exit code 4 (403)
    const threadEnv = {
      VELA_PROJECT_SOCK: sockPath,
      VELA_PROJECT_TOKEN: auth.threadToken,
      VELA_PROJECT_SLUG: 'alpha',
      VELA_THREAD_ID: 'thr_7',
      VELA_PROJECT_ROLE: 'thread',
    }
    const forbiddenHandoff = await runCli(['project', 'handoff'], threadEnv)
    expect(forbiddenHandoff.exitCode).toBe(4)
    expect(forbiddenHandoff.stderr).toContain('[403 Forbidden]')

    // 4. Forged token -> exit code 3 (401)
    const unauth = await runCli(['project', 'info'], {
      VELA_PROJECT_SOCK: sockPath,
      VELA_PROJECT_TOKEN: 'vpt_forged',
    })
    expect(unauth.exitCode).toBe(3)
    expect(unauth.stderr).toContain('[401 Unauthorized]')

    // 5. Optimistic lock conflict -> exit code 5 (409)
    const conflict = await runCli(
      ['project', 'resolve', 'thr_conflict'],
      mainEnv,
    )
    expect(conflict.exitCode).toBe(5)
    expect(conflict.stderr).toContain('409 Conflict')

    // 6. Remote HTTP RPC: register-artifact from local file + lazy chunked library read
    const remoteEnv = {
      VELA_PROJECT_API: `${apiBase}/`,
      VELA_PROJECT_TOKEN: auth.threadToken,
      VELA_PROJECT_SLUG: 'alpha',
      VELA_THREAD_ID: 'thr_remote',
      VELA_PROJECT_ROLE: 'thread',
    }
    const localReport = join(dir, 'report.txt')
    const fullContent = '0123456789abcdefghijABCDEFGHIJ'
    writeFileSync(localReport, fullContent, 'utf8')

    const reg = await runCli(
      [
        'project',
        'library',
        'register-artifact',
        'report.txt',
        '--title',
        'Remote Report',
        '--json',
      ],
      remoteEnv,
      dir,
    )
    expect(reg.exitCode).toBe(0)
    expect(JSON.parse(reg.stdout).path).toBe('Artifacts/report.txt')

    let assembled = ''
    let offset = 0
    while (true) {
      const chunkRes = await runCli(
        [
          'project',
          'library',
          'read',
          'Artifacts/report.txt',
          '--offset',
          String(offset),
          '--max-bytes',
          '10',
          '--json',
        ],
        remoteEnv,
      )
      expect(chunkRes.exitCode).toBe(0)
      const parsed = JSON.parse(chunkRes.stdout) as {
        content: string
        hasMore: boolean
        nextOffset: number
      }
      assembled += parsed.content
      if (!parsed.hasMore) break
      offset = parsed.nextOffset
    }
    expect(assembled).toBe(fullContent)
  })
})
