import { afterEach, describe, expect, mock, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalExecutionEnv } from '../../../packages/vela/src/driver/execution/local.ts'
import { buildArtifactCsp } from '../src/main/artifacts/csp.ts'
import { dispatchArtifactsRequest } from '../src/main/artifacts/dispatch.ts'
import { createArtifactRequestHandler } from '../src/main/artifacts/handler.ts'
import { createArtifactRegistry } from '../src/main/artifacts/registry.ts'
import {
  ARTIFACT_MAX_BYTES,
  type ArtifactSessionHandle,
} from '../src/shared/artifacts.ts'
import type {
  HerdrExecOptions,
  HerdrExecResult,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'

mock.module('@glows777/vela/internal/driver/execution/local', () => ({
  createLocalExecutionEnv,
}))

const { createArtifactWorkspaceProxy } = await import(
  '../src/main/artifacts/workspace-proxy.ts'
)

const tempDirs: string[] = []
const cleanupCallbacks: Array<() => void> = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function makeRemoteTerminal(
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address: 'rohan/t1',
    machine: 'rohan',
    engine: 'claude',
    name: null,
    title: 'Remote Claude',
    labels: {},
    argv: ['claude'],
    cwd: '/srv/project',
    state: 'live',
    created_ms: 1000,
    finished_ms: null,
    pid: 123,
    parent: null,
    cols: 80,
    rows: 24,
    keep: false,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: false,
    status: { state: 'idle', app: 'claude' },
    status_ms: 1000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: 'remote-id-1',
    ...overrides,
  }
}

function makeSnapshot(terminals: HerdrTerminal[]): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/herdr.sock',
    version: '0.1.23',
    coreName: 'herdr-core',
    features: [],
    terminals,
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  }
}

function makeExecResult(
  stdout: string | Uint8Array,
  stderr = '',
  code = 0,
): HerdrExecResult {
  const stdoutBytes =
    typeof stdout === 'string'
      ? Buffer.from(stdout, 'utf8')
      : Buffer.from(stdout)
  const stderrBytes = Buffer.from(stderr, 'utf8')
  return {
    stdout: stdoutBytes.toString('utf8'),
    stderr,
    stdoutBytes,
    stderrBytes,
    stdoutBase64: stdoutBytes.toString('base64'),
    stderrBase64: stderrBytes.toString('base64'),
    code,
    signal: null,
    truncated: false,
    timed_out: false,
    ms: 2,
  }
}

function expectUniformStrictHeaders(
  response: Response,
  allowNetwork = false,
): void {
  expect(response.headers.get('content-security-policy')).toBe(
    buildArtifactCsp({ allowNetwork }),
  )
  expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  expect(response.headers.get('referrer-policy')).toBe('no-referrer')
  expect(response.headers.get('cache-control')).toBe('no-store')
}

afterEach(() => {
  for (const fn of cleanupCallbacks.splice(0)) fn()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('local and remote Herdr workspace proxy + confinement', () => {
  test('serves local HTML, relative CSS/JS/binary PNG/PDF, and rejects .., symlinks, and .git', async () => {
    const outside = makeTempDir('vela-art-outside-')
    const repo = makeTempDir('vela-art-local-')
    writeFileSync(join(outside, 'secret.txt'), 'TOP-SECRET')
    mkdirSync(join(outside, 'secret-dir'), { recursive: true })
    writeFileSync(join(outside, 'secret-dir/leak.txt'), 'DIR-SECRET')

    mkdirSync(join(repo, 'demo'), { recursive: true })
    mkdirSync(join(repo, 'shared'), { recursive: true })
    mkdirSync(join(repo, '.git'), { recursive: true })
    writeFileSync(join(repo, '.git/config'), '[core]\n  secret = yes\n')

    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0xff,
    ])
    const pdfBytes = new Uint8Array([
      0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x00, 0xfe, 0xff,
    ])
    writeFileSync(
      join(repo, 'demo/index.html'),
      '<!doctype html><html><head><link rel="stylesheet" href="./style.css"></head><body><script src="./app.js"></script><img src="./img.png"></body></html>',
    )
    writeFileSync(join(repo, 'demo/style.css'), 'body { color: #111; }')
    writeFileSync(join(repo, 'demo/app.js'), 'window.__loaded = true')
    writeFileSync(join(repo, 'demo/img.png'), pngBytes)
    writeFileSync(join(repo, 'demo/report.pdf'), pdfBytes)
    writeFileSync(join(repo, 'shared/tokens.css'), ':root { --x: 1; }')

    symlinkSync(join(outside, 'secret.txt'), join(repo, 'demo/escape-file.txt'))
    symlinkSync(join(outside, 'secret-dir'), join(repo, 'demo/escape-dir'))
    symlinkSync(join(repo, '.git/config'), join(repo, 'demo/git-link.txt'))

    const registry = createArtifactRegistry()
    cleanupCallbacks.push(() => registry.dispose())
    const handler = createArtifactRequestHandler(
      registry,
      createArtifactWorkspaceProxy({ resolveSessionCwd: async () => repo }),
    )
    const handle = registry.register({
      scope: 'session:local',
      source: {
        kind: 'workspace',
        target: { kind: 'session', sessionId: 's1' },
        path: 'demo/index.html',
      },
    })

    const rootRes = await handler({ method: 'GET', url: `${handle.origin}/` })
    expect(rootRes.status).toBe(200)
    expect(await rootRes.text()).toContain('data-vela-artifact-bridge="1"')
    expectUniformStrictHeaders(rootRes, false)

    const cssRes = await handler({
      method: 'GET',
      url: `${handle.origin}/demo/style.css`,
    })
    expect(cssRes.status).toBe(200)
    expect(cssRes.headers.get('content-type')).toBe('text/css; charset=utf-8')
    expect(await cssRes.text()).toBe('body { color: #111; }')

    const jsRes = await handler({
      method: 'GET',
      url: `${handle.origin}/demo/app.js`,
    })
    expect(jsRes.status).toBe(200)
    expect(await jsRes.text()).toBe('window.__loaded = true')

    const sharedCss = await handler({
      method: 'GET',
      url: `${handle.origin}/shared/tokens.css`,
    })
    expect(sharedCss.status).toBe(200)
    expect(await sharedCss.text()).toBe(':root { --x: 1; }')

    const pngRes = await handler({
      method: 'GET',
      url: `${handle.origin}/demo/img.png`,
    })
    expect(pngRes.status).toBe(200)
    expect(pngRes.headers.get('content-type')).toBe('image/png')
    expect(new Uint8Array(await pngRes.arrayBuffer())).toEqual(pngBytes)

    const pdfRes = await handler({
      method: 'GET',
      url: `${handle.origin}/demo/report.pdf`,
    })
    expect(pdfRes.status).toBe(200)
    expect(pdfRes.headers.get('content-type')).toBe('application/pdf')
    expect(new Uint8Array(await pdfRes.arrayBuffer())).toEqual(pdfBytes)

    for (const forbiddenUrl of [
      `${handle.origin}/../secret.txt`,
      `${handle.origin}/demo/../../secret.txt`,
      `${handle.origin}/%2e%2e/secret.txt`,
      `${handle.origin}/demo/%2e%2e/%2e%2e/secret.txt`,
      `${handle.origin}/demo%2f..%2fsecret.txt`,
      `${handle.origin}/demo%5c..%5csecret.txt`,
      `${handle.origin}/demo/index.html%00.png`,
      `${handle.origin}/demo/escape-file.txt`,
      `${handle.origin}/demo/escape-dir/leak.txt`,
      `${handle.origin}/.git/config`,
      `${handle.origin}/.GIT/config`,
      `${handle.origin}/demo/git-link.txt`,
    ]) {
      const res = await handler({ method: 'GET', url: forbiddenUrl })
      expect(res.status).toBe(403)
      expectUniformStrictHeaders(res, false)
    }
  })

  test('serves mocked remote Herdr HTML/CSS/JS/PNG/PDF and blocks symlink escape, FIFO, dir, and >8MiB', async () => {
    const terminal = makeRemoteTerminal()
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xab, 0xcd,
    ])
    const pdfBytes = new Uint8Array([
      0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x00, 0xff,
    ])
    const remoteFiles: Record<string, Uint8Array | string> = {
      '/srv/project/web/index.html':
        '<html><head></head><body><script src="./app.js"></script><img src="./chart.png"></body></html>',
      '/srv/project/web/app.js': 'console.log("remote")',
      '/srv/project/web/style.css': 'h1{margin:0}',
      '/srv/project/web/chart.png': pngBytes,
      '/srv/project/web/slides.pdf': pdfBytes,
    }

    const calls: HerdrExecOptions[] = []
    const herdrClient = {
      getSnapshot: () => makeSnapshot([terminal]),
      get: async () => terminal,
      machineExec: async (opts: HerdrExecOptions): Promise<HerdrExecResult> => {
        calls.push(opts)
        expect(opts.line).toBeUndefined()
        expect(Array.isArray(opts.argv)).toBe(true)
        const argv = opts.argv!
        const target = argv[argv.length - 1]!

        if (argv[0] === 'realpath') {
          if (target === '/srv/project/web/escape.txt')
            return makeExecResult('/etc/passwd\n')
          if (target === '/srv/project/web/git-upper-link.txt')
            return makeExecResult('/srv/project/.GIT/config\n')
          if (target === '/srv/project/web/missing.js')
            return makeExecResult('', 'No such file or directory', 1)
          return makeExecResult(`${target}\n`)
        }
        if (argv[0] === 'ls' && argv[1] === '-ld') {
          if (target === '/srv/project/web')
            return makeExecResult(`drwxr-xr-x 2 u g 0 Jan 1 ${target}\n`)
          if (target === '/srv/project/web/fifo.pipe')
            return makeExecResult(`prw-r--r-- 1 u g 0 Jan 1 ${target}\n`)
          return makeExecResult(`-rw-r--r-- 1 u g 100 Jan 1 ${target}\n`)
        }
        if (argv[0] === 'wc' && argv[1] === '-c') {
          if (target === '/srv/project/web/huge.bin')
            return makeExecResult(`${ARTIFACT_MAX_BYTES + 10} ${target}\n`)
          const payload = remoteFiles[target]
          const len =
            typeof payload === 'string'
              ? Buffer.byteLength(payload, 'utf8')
              : (payload?.byteLength ?? 0)
          return makeExecResult(`${len} ${target}\n`)
        }
        if (argv[0] === 'head' && argv[1] === '-c') {
          const payload = remoteFiles[target]
          return payload === undefined
            ? makeExecResult('', 'No such file or directory', 1)
            : makeExecResult(payload)
        }
        throw new Error(`Unexpected remote argv: ${JSON.stringify(argv)}`)
      },
    }

    const registry = createArtifactRegistry()
    cleanupCallbacks.push(() => registry.dispose())
    const handler = createArtifactRequestHandler(
      registry,
      createArtifactWorkspaceProxy({ getHerdrClient: () => herdrClient }),
    )
    const handle = registry.register({
      scope: 'herdr:rohan/t1',
      source: {
        kind: 'workspace',
        target: { kind: 'herdr', address: 'rohan/t1' },
        path: 'web/index.html',
      },
    })

    expect(
      await (await handler({ method: 'GET', url: handle.url })).text(),
    ).toContain('data-vela-artifact-bridge="1"')
    expect(
      await (
        await handler({ method: 'GET', url: `${handle.origin}/web/app.js` })
      ).text(),
    ).toBe('console.log("remote")')
    expect(
      await (
        await handler({ method: 'GET', url: `${handle.origin}/web/style.css` })
      ).text(),
    ).toBe('h1{margin:0}')

    const pngRes = await handler({
      method: 'GET',
      url: `${handle.origin}/web/chart.png`,
    })
    expect(pngRes.headers.get('content-type')).toBe('image/png')
    expect(new Uint8Array(await pngRes.arrayBuffer())).toEqual(pngBytes)

    const pdfRes = await handler({
      method: 'GET',
      url: `${handle.origin}/web/slides.pdf`,
    })
    expect(pdfRes.headers.get('content-type')).toBe('application/pdf')
    expect(new Uint8Array(await pdfRes.arrayBuffer())).toEqual(pdfBytes)

    for (const [subpath, expectedStatus] of [
      ['web/escape.txt', 403],
      ['web/git-upper-link.txt', 403],
      ['.GIT/config', 403],
      ['web/fifo.pipe', 403],
      ['web', 403],
      ['web/missing.js', 404],
    ] as const) {
      const res = await handler({
        method: 'GET',
        url: `${handle.origin}/${subpath}`,
      })
      expect(res.status).toBe(expectedStatus)
      expectUniformStrictHeaders(res, false)
    }

    const headCallsBefore = calls.filter((c) => c.argv?.[0] === 'head').length
    const hugeRes = await handler({
      method: 'GET',
      url: `${handle.origin}/web/huge.bin`,
    })
    expect(hugeRes.status).toBe(413)
    expectUniformStrictHeaders(hugeRes, false)
    expect(calls.filter((c) => c.argv?.[0] === 'head').length).toBe(
      headCallsBefore,
    )

    // Remote realpath returning empty or non-absolute root MUST fail closed (403), never fail open.
    for (const badRootOutput of ['\n', 'relative/project\n']) {
      const badClient = {
        getSnapshot: () => makeSnapshot([terminal]),
        get: async () => terminal,
        machineExec: async (
          opts: HerdrExecOptions,
        ): Promise<HerdrExecResult> => {
          const argv = opts.argv!
          if (argv[0] === 'realpath') {
            return argv[argv.length - 1] === '/srv/project'
              ? makeExecResult(badRootOutput)
              : makeExecResult('/etc/passwd\n')
          }
          throw new Error(`Unexpected remote call after bad realpath: ${argv}`)
        },
      }
      const badHandler = createArtifactRequestHandler(
        registry,
        createArtifactWorkspaceProxy({ getHerdrClient: () => badClient }),
      )
      const res = await badHandler({
        method: 'GET',
        url: `${handle.origin}/web/index.html`,
      })
      expect(res.status).toBe(403)
      expectUniformStrictHeaders(res, false)
    }
  })
})

describe('Artifacts IPC dispatch input validation', () => {
  test('validates renderer inputs and dispatches register/update/setNetwork/list/revoke/revokeScope', async () => {
    const registry = createArtifactRegistry()
    cleanupCallbacks.push(() => registry.dispose())
    const deps = {
      registry,
      getWorkspaceResolver: () => ({ resolveSessionCwd: async () => '/tmp' }),
    }

    const handle = (await dispatchArtifactsRequest(
      {
        method: 'register',
        input: {
          scope: 'session:ipc',
          title: 'Chart',
          source: {
            kind: 'inline',
            messageId: 'msg-1',
            blockIndex: 0,
            language: 'html',
          },
          content: '<h1>Hello</h1>',
        },
      },
      deps,
    )) as ArtifactSessionHandle
    expect(handle.allowNetwork).toBe(false)

    const updated = (await dispatchArtifactsRequest(
      {
        method: 'update',
        input: { token: handle.token, content: '<h1>V2</h1>' },
      },
      deps,
    )) as ArtifactSessionHandle
    expect(updated.token).toBe(handle.token)

    const netOn = (await dispatchArtifactsRequest(
      { method: 'setNetwork', token: handle.token, allowNetwork: true },
      deps,
    )) as ArtifactSessionHandle
    expect(netOn.allowNetwork).toBe(true)
    expect(
      (await dispatchArtifactsRequest(
        { method: 'list', scope: 'session:ipc' },
        deps,
      )) as ArtifactSessionHandle[],
    ).toHaveLength(1)

    const badRequests: unknown[] = [
      null,
      { method: 'unknown' },
      {
        method: 'register',
        input: {
          scope: 'session:ipc',
          source: {
            kind: 'workspace',
            target: { kind: 'session', sessionId: 's1' },
            path: '../escape.html',
          },
        },
      },
      {
        method: 'register',
        input: {
          scope: 'session:ipc',
          source: {
            kind: 'workspace',
            target: { kind: 'session', sessionId: 's1' },
            path: '.git/config',
          },
        },
      },
      {
        method: 'register',
        input: {
          scope: 'session:ipc',
          source: {
            kind: 'workspace',
            target: { kind: 'session', sessionId: 's1' },
            path: '.GIT/config',
          },
        },
      },
      {
        method: 'register',
        input: {
          scope: 'session:ipc',
          source: {
            kind: 'workspace',
            target: { kind: 'session', sessionId: 's1' },
            path: 'sub/.Git/HEAD',
          },
        },
      },
      {
        method: 'register',
        input: {
          scope: 'session:ipc',
          source: {
            kind: 'inline',
            messageId: 'm1',
            blockIndex: 0,
            language: 'html',
          },
          content: '<p>hi</p>',
          mime: 'text/html\r\nX-Injected: 1',
        },
      },
      { method: 'setNetwork', token: 'bad-token', allowNetwork: true },
      { method: 'setNetwork', token: handle.token, allowNetwork: 'yes' },
      {
        method: 'register',
        input: {
          scope: 'herdr:t1',
          source: {
            kind: 'workspace',
            target: { kind: 'herdr', address: 't1' },
            path: 'index.html',
          },
        },
      },
    ]
    for (const bad of badRequests) {
      await expect(dispatchArtifactsRequest(bad, deps)).rejects.toThrow()
    }

    expect(
      await dispatchArtifactsRequest(
        { method: 'revoke', token: handle.token },
        deps,
      ),
    ).toBe(true)
    expect(
      await dispatchArtifactsRequest(
        { method: 'revokeScope', scope: 'session:ipc' },
        deps,
      ),
    ).toBe(0)
  })
})
