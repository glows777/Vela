/**
 * Shared Desktop test utilities for synthetic raster images, POSIX script execution,
 * strict artifact HTTP headers, Claude JSONL fixtures, and fake Herdr IPC senders.
 */

import { expect } from 'bun:test'
import { Buffer } from 'node:buffer'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { $ } from 'bun'
import type { ElectronApplication, Page } from 'playwright'
import ts from 'typescript'
import type { BridgeServerHandle } from '../../src/bridge/server.ts'
import { buildArtifactCsp } from '../../src/main/artifacts/csp.ts'
import type { HerdrIpcSender } from '../../src/main/herdr/ipc-dispatch.ts'
import { encodeClaudeCwd } from '../../src/main/herdr/parsers/normalize.ts'
import {
  HERDR_MAX_PUT_BYTES,
  type HerdrAttachEvent,
  type HerdrAttachHandle,
  type HerdrExecResult,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../../src/shared/herdr.ts'
import { FakeHerdrCore } from '../herdr-fake-core.ts'
import {
  makeSnapshot as makeBaseSnapshot,
  makeTerminal as makeBaseTerminal,
  makeHerdrExecResult,
} from './fixtures.ts'

/** Builds a minimal valid PNG header buffer with the given dimensions. */
export function makePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

/** Builds a minimal valid JPEG SOF0 header buffer with the given dimensions. */
export function makeJpeg(width: number, height: number): Buffer {
  const buf = Buffer.alloc(16)
  buf[0] = 0xff
  buf[1] = 0xd8
  buf[2] = 0xff
  buf[3] = 0xc0
  buf.writeUInt16BE(11, 4)
  buf[6] = 8
  buf.writeUInt16BE(height, 7)
  buf.writeUInt16BE(width, 9)
  return buf
}

/** Builds a minimal valid WebP VP8X header buffer with the given dimensions. */
export function makeWebpVp8x(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(22, 4)
  buf.write('WEBP', 8, 'ascii')
  buf.write('VP8X', 12, 'ascii')
  buf.writeUInt32LE(10, 16)
  buf.writeUIntLE(width - 1, 24, 3)
  buf.writeUIntLE(height - 1, 27, 3)
  return buf
}

/** Writes a fixture file, creating missing parent directories first. */
export function writeFixtureFile(
  filePath: string,
  data: Buffer | string,
): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, data)
}

/** Executes a POSIX `/bin/sh` argv script and returns a full `HerdrExecResult`. */
export function execPosixScript(
  argv: string[],
  env: Record<string, string>,
): HerdrExecResult {
  const res = spawnSync('/bin/sh', argv.slice(1), {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
    maxBuffer: HERDR_MAX_PUT_BYTES + 1024 * 1024,
  })
  const stdoutBytes = Buffer.isBuffer(res.stdout)
    ? res.stdout
    : Buffer.from(res.stdout ?? '')
  const stderrBytes = Buffer.isBuffer(res.stderr)
    ? res.stderr
    : Buffer.from(res.stderr ?? '')
  return {
    stdout: stdoutBytes.toString('utf8'),
    stderr: stderrBytes.toString('utf8'),
    stdoutBytes,
    stderrBytes,
    stdoutBase64: stdoutBytes.toString('base64'),
    stderrBase64: stderrBytes.toString('base64'),
    code: res.status,
    signal: null,
    truncated: false,
    timed_out: false,
    ms: 1,
  }
}

/** Asserts the uniform strict CSP and security headers on an artifact protocol Response. */
export function expectUniformStrictHeaders(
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

/** Builds a single Claude Code JSONL transcript line for user or assistant messages. */
export function claudeJsonlLine(
  role: 'user' | 'assistant',
  text: string,
  uuid: string,
): string {
  if (role === 'user') {
    return JSON.stringify({
      type: 'user',
      uuid,
      timestamp: '2026-12-18T12:00:00.000Z',
      message: { role: 'user', content: text },
    })
  }
  return JSON.stringify({
    type: 'assistant',
    uuid,
    timestamp: '2026-12-18T12:00:01.000Z',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  })
}

/** Builds a synthetic `HerdrIpcSender` capturing sent events and destroyed state. */
export function makeHerdrIpcSender(id: number): {
  sender: HerdrIpcSender
  events: Array<{ streamId: string; event: HerdrAttachEvent }>
  destroy(): void
} {
  let destroyed = false
  const events: Array<{ streamId: string; event: HerdrAttachEvent }> = []
  return {
    sender: {
      id,
      isDestroyed: () => destroyed,
      sendEvent: (streamId, event) => {
        events.push({ streamId, event })
      },
    },
    events,
    destroy: () => {
      destroyed = true
    },
  }
}

/** Creates a `FakeHerdrCore` whose `file.read` RPC serves local files from disk. */
export function makeFileReadingFakeCore(): FakeHerdrCore {
  return new FakeHerdrCore({
    onRpc: (call) => {
      if (call.method !== 'file.read') return undefined
      const targetPath = String(call.params.path ?? '')
      const raw = readFileSync(targetPath, 'utf8')
      const allLines = raw.split('\n').filter((line) => line.length > 0)
      const offset =
        typeof call.params.offset === 'number' ? call.params.offset : 1
      const limit =
        typeof call.params.limit === 'number'
          ? call.params.limit
          : allLines.length
      const startIdx = Math.max(0, offset - 1)
      const slice = allLines.slice(startIdx, startIdx + Math.max(0, limit))
      return {
        text: slice.length > 0 ? `${slice.join('\n')}\n` : '',
        first: slice.length > 0 ? startIdx + 1 : 0,
        last: slice.length > 0 ? startIdx + slice.length : 0,
        lines: allLines.length,
      }
    },
  })
}

/** Writes a two-line Claude JSONL transcript file under `<homeDir>/.claude/projects/...`. */
export function createClaudeTranscriptFile(
  homeDir: string,
  cwd: string,
  sessionId: string,
  initialText: string,
  userText = 'hello',
): string {
  const dir = join(homeDir, '.claude', 'projects', encodeClaudeCwd(cwd))
  mkdirSync(dir, { recursive: true })
  const filePath = join(dir, `${sessionId}.jsonl`)
  writeFileSync(
    filePath,
    `${claudeJsonlLine('user', userText, `u-${sessionId}`)}\n${claudeJsonlLine('assistant', initialText, `a-${sessionId}`)}\n`,
    'utf8',
  )
  return filePath
}

/** Builds a minimal blank-status `HerdrTerminal` used by host-context / launch tests. */
export function makeBareHerdrTerminal(
  address: string,
  argv: string[],
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address,
    machine: null,
    engine: null,
    name: '',
    title: '',
    labels: {},
    argv,
    cwd: '/tmp/project',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 4242,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 0,
    reported: false,
    status: null,
    status_ms: null,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: 'test-id',
    ...overrides,
  }
}

/** Builds a no-op `HerdrAttachHandle` for live-stream/OSC-7599 unit tests. */
export function makeNoopAttachHandle(
  terminal: HerdrTerminal,
  overrides: Partial<HerdrAttachHandle> = {},
): HerdrAttachHandle {
  return {
    terminal,
    automaticInput: false,
    resizeNotifications: false,
    write: () => {},
    resize: () => {},
    focus: () => {},
    ack: () => {},
    close: async () => {},
    ...overrides,
  }
}

export const TEST_GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Vela Test',
  GIT_AUTHOR_EMAIL: 'test@vela.local',
  GIT_COMMITTER_NAME: 'Vela Test',
  GIT_COMMITTER_EMAIL: 'test@vela.local',
  GIT_TERMINAL_PROMPT: '0',
}

/** Executes a git command in `cwd` with deterministic test author/committer env. */
export function gitExec(
  cwd: string,
  args: string[],
  envOverrides?: NodeJS.ProcessEnv,
): string {
  return execFileSync('git', args, {
    cwd,
    env: envOverrides ? { ...TEST_GIT_ENV, ...envOverrides } : TEST_GIT_ENV,
    encoding: 'utf8',
  }).trim()
}

export type BridgeRpcResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } }

/** Opens an authenticated Mobile Bridge WebSocket RPC client and tracks the socket. */
export async function openBridgeRpcWsClient(
  bridge: Pick<BridgeServerHandle, 'baseUrl' | 'config'>,
  trackedSockets: WebSocket[],
  idPrefix = 'rpc',
): Promise<{
  ws: WebSocket
  request<T = unknown>(
    scope: string,
    payload: Record<string, unknown>,
  ): Promise<BridgeRpcResponse<T>>
  close(): Promise<void>
}> {
  const wsUrl = `${bridge.baseUrl.replace(/^http/, 'ws')}/v1/ws`
  const ws = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${bridge.config.token}` },
  } as unknown as string[])
  trackedSockets.push(ws)

  const pending = new Map<string, (res: BridgeRpcResponse<unknown>) => void>()
  let seq = 0

  ws.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return
    const parsed = JSON.parse(event.data) as Record<string, unknown>
    if (parsed.type === 'res' && typeof parsed.id === 'string') {
      const resolveFn = pending.get(parsed.id)
      if (!resolveFn) return
      pending.delete(parsed.id)
      resolveFn(
        parsed.ok === true
          ? { ok: true, data: parsed.data }
          : {
              ok: false,
              error: parsed.error as { code: string; message: string },
            },
      )
    }
  })

  await new Promise<void>((resolveOpen, rejectOpen) => {
    const timer = setTimeout(
      () =>
        rejectOpen(new Error('Timed out waiting for bridge WebSocket open')),
      5000,
    )
    ws.addEventListener(
      'open',
      () => {
        clearTimeout(timer)
        resolveOpen()
      },
      { once: true },
    )
    ws.addEventListener(
      'error',
      () => {
        clearTimeout(timer)
        rejectOpen(new Error('Bridge WebSocket failed to connect'))
      },
      { once: true },
    )
  })

  return {
    ws,
    request<T = unknown>(scope: string, payload: Record<string, unknown>) {
      const id = `${idPrefix}-${++seq}`
      return new Promise<BridgeRpcResponse<T>>((resolveReq, rejectReq) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          rejectReq(
            new Error(`Timeout waiting for ${scope}.${String(payload.method)}`),
          )
        }, 5000)
        pending.set(id, (res) => {
          clearTimeout(timer)
          resolveReq(res as BridgeRpcResponse<T>)
        })
        ws.send(JSON.stringify({ type: 'req', id, scope, payload }))
      })
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return
      await new Promise<void>((resolveClose) => {
        const timer = setTimeout(resolveClose, 1000)
        ws.addEventListener(
          'close',
          () => {
            clearTimeout(timer)
            resolveClose()
          },
          { once: true },
        )
        ws.close()
      })
    },
  }
}

/** Cleanly closes and drains an array of tracked WebSockets during `afterEach`. */
export async function closeTrackedWebSockets(
  sockets: WebSocket[],
): Promise<void> {
  for (const ws of sockets.splice(0)) {
    if (ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolveClose) => {
        const timer = setTimeout(resolveClose, 500)
        ws.addEventListener(
          'close',
          () => {
            clearTimeout(timer)
            resolveClose()
          },
          { once: true },
        )
        try {
          ws.close()
        } catch {
          clearTimeout(timer)
          resolveClose()
        }
      })
    }
  }
}

/** Builds a `HerdrExecResult` from string or binary stdout with minimal boilerplate. */
export function makeExecOutput(
  stdout: string | Uint8Array,
  stderr = '',
  code = 0,
  ms = 2,
): HerdrExecResult {
  const stdoutBytes =
    typeof stdout === 'string'
      ? Buffer.from(stdout, 'utf8')
      : Buffer.from(stdout)
  return makeHerdrExecResult({
    stdout: stdoutBytes.toString('utf8'),
    stderr,
    stdoutBytes,
    code,
    ms,
  })
}

/** Builds a bare-shell disconnected `HerdrTerminal` fixture for disconnect/reconnect tests. */
export function makeDisconnectedTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return makeBaseTerminal({
    address,
    machine: null,
    engine: 'shell',
    title: address,
    labels: { 'herdr.space': 'sp-main', 'vela.gui': '1' },
    argv: ['/bin/zsh', '-l'],
    cwd: '/repo/vela',
    pid: 500,
    rows: 36,
    turn: 3,
    status: { state: 'done', app: 'codex' },
    status_ms: 1_700_000_020_000,
    foreground: {
      pid: 500,
      name: 'zsh',
      argv: ['-zsh'],
      cwd: '/repo/vela',
    },
    identity: `id-${address}`,
    ...overrides,
  })
}

/** Builds a `HerdrSnapshot` fixture configured for disconnect/reconnect unit tests. */
export function makeDisconnectedSnapshot(
  terminals: HerdrTerminal[],
  extra: Partial<HerdrSnapshot> = {},
): HerdrSnapshot {
  return makeBaseSnapshot({
    socketPath: '/tmp/herdr-a4.sock',
    coreName: 'test',
    features: ['automatic_input'],
    terminals,
    ...extra,
  })
}

/** Walks relative TS/TSX imports transitively and reports any direct or nested `electron` import. */
export function collectTransitiveElectronImports(
  entryPaths: string[],
): string[] {
  const visited = new Set<string>()
  const violations: string[] = []

  const visit = (filePath: string) => {
    const abs = resolve(filePath)
    if (visited.has(abs)) return
    visited.add(abs)
    const source = readFileSync(abs, 'utf8')
    const { importedFiles } = ts.preProcessFile(source, true, true)
    for (const imported of importedFiles) {
      const spec = imported.fileName
      if (spec === 'electron' || spec.startsWith('electron/')) {
        violations.push(`${abs} -> ${spec}`)
        continue
      }
      if (!spec.startsWith('.')) continue
      const base = resolve(dirname(abs), spec)
      const candidates = [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        join(base, 'index.ts'),
      ]
      const target = candidates.find((candidate) => existsSync(candidate))
      if (target) visit(target)
    }
  }

  for (const entry of entryPaths) visit(entry)
  return violations
}

/** Builds a single-entry Vite renderer probe bundle and launches a headless Electron page for it. */
export async function launchViteProbeElectron(opts: {
  desktopRoot: string
  scratch: string
  entryTsx: string
  probeName?: string
  indexHtml?: string
  browserWindowOptions?: Record<string, unknown>
  beforeGoto?: (page: Page) => Promise<void> | void
}): Promise<{ app: ElectronApplication; page: Page }> {
  const { desktopRoot, scratch, entryTsx, probeName = 'probe' } = opts
  await symlink(
    join(desktopRoot, 'node_modules'),
    join(scratch, 'node_modules'),
  )
  await $`bunx --no-install vite build --config vite.test-renderer.config.mjs --outDir ${scratch} --mode development --logLevel error`
    .cwd(desktopRoot)
    .env({
      ...process.env,
      VELA_TEST_ENTRY: entryTsx,
      VELA_TEST_NAME: probeName,
    })
    .quiet()

  await Bun.write(
    join(scratch, 'index.html'),
    opts.indexHtml ??
      `<!doctype html><meta charset="utf-8"><div id="root"></div><script defer src="${probeName}.js"></script>`,
  )
  const winOpts = opts.browserWindowOptions ?? {
    show: false,
    width: 800,
    height: 600,
    webPreferences: { backgroundThrottling: false },
  }
  const entry = join(scratch, 'electron.cjs')
  await Bun.write(
    entry,
    `const { app, BrowserWindow } = require('electron')
app.whenReady().then(() => {
  const win = new BrowserWindow(${JSON.stringify(winOpts)})
  return win.loadURL('about:blank')
})`,
  )

  const { _electron } = await import('playwright')
  const app = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron'),
    env: {
      HOME: scratch,
      TMPDIR: scratch,
      VELA_DIR: join(scratch, 'data'),
      VELA_OFFLINE: '1',
      PATH: process.env.PATH,
    },
    args: [
      ...(process.platform === 'linux' ? ['--ozone-platform=headless'] : []),
      `--user-data-dir=${join(scratch, 'profile')}`,
      entry,
    ],
  })
  const page = await app.firstWindow()
  await opts.beforeGoto?.(page)
  await page.goto(pathToFileURL(join(scratch, 'index.html')).href)
  return { app, page }
}

/** Installs an in-memory `globalThis.localStorage` stub and returns a restorer. */
export function installMockLocalStorage(initial?: Record<string, string>): {
  store: Map<string, string>
  restore: () => void
} {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const store = new Map<string, string>(Object.entries(initial ?? {}))
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value)
      },
      removeItem: (key: string) => {
        store.delete(key)
      },
      clear: () => {
        store.clear()
      },
    },
  })
  return {
    store,
    restore: () => {
      if (original) {
        Object.defineProperty(globalThis, 'localStorage', original)
      } else {
        Reflect.deleteProperty(globalThis, 'localStorage')
      }
    },
  }
}
