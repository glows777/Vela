import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BRIDGE_UI_COMPILE_CACHE_LIMIT,
  type BridgeUiCompileResponse,
  createBridgeUiCompiler,
} from '../src/bridge/intelligent-ui.ts'
import { type BridgeServer, createBridgeServer } from '../src/bridge/server.ts'
import { VELA_UI_RUNTIME_SOURCE } from '../src/shared/intelligent-ui/runtime-source.ts'
import { VELA_UI_LIMITS } from '../src/shared/intelligent-ui/types.ts'
import { FakeHerdrCore } from './herdr-fake-core.ts'

const activeBridges: BridgeServer[] = []
const activeCores: FakeHerdrCore[] = []
const activeSockets: WebSocket[] = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

type RpcResponse<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } }

async function openUiWsClient(bridge: BridgeServer): Promise<{
  request<T = BridgeUiCompileResponse>(
    payload: Record<string, unknown>,
  ): Promise<RpcResponse<T>>
  close(): Promise<void>
}> {
  const wsUrl = `${bridge.baseUrl.replace(/^http/, 'ws')}/v1/ws`
  const ws = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${bridge.config.token}` },
  } as unknown as string[])
  activeSockets.push(ws)

  const pending = new Map<string, (res: RpcResponse<unknown>) => void>()
  let seq = 0

  ws.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return
    const parsed = JSON.parse(event.data) as Record<string, unknown>
    if (parsed.type === 'res' && typeof parsed.id === 'string') {
      const resolve = pending.get(parsed.id)
      if (!resolve) return
      pending.delete(parsed.id)
      if (parsed.ok === true) {
        resolve({ ok: true, data: parsed.data })
      } else {
        resolve({
          ok: false,
          error: parsed.error as { code: string; message: string },
        })
      }
    }
  })

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Timed out waiting for bridge WebSocket open')),
      5000,
    )
    ws.addEventListener(
      'open',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
    ws.addEventListener(
      'error',
      () => {
        clearTimeout(timer)
        reject(new Error('Bridge WebSocket failed to connect'))
      },
      { once: true },
    )
  })

  return {
    request<T = BridgeUiCompileResponse>(payload: Record<string, unknown>) {
      const id = `ui-${++seq}`
      return new Promise<RpcResponse<T>>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`Timed out waiting for RPC ${id}`))
        }, 5000)
        pending.set(id, (res) => {
          clearTimeout(timer)
          resolve(res as RpcResponse<T>)
        })
        ws.send(JSON.stringify({ type: 'req', id, scope: 'ui', payload }))
      })
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000)
        ws.addEventListener(
          'close',
          () => {
            clearTimeout(timer)
            resolve()
          },
          { once: true },
        )
        ws.close()
      })
    },
  }
}

afterEach(async () => {
  for (const ws of activeSockets.splice(0)) {
    if (ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 500)
        ws.addEventListener(
          'close',
          () => {
            clearTimeout(timer)
            resolve()
          },
          { once: true },
        )
        try {
          ws.close()
        } catch {
          clearTimeout(timer)
          resolve()
        }
      })
    }
  }
  for (const bridge of activeBridges.splice(0)) {
    await bridge.dispose()
  }
  for (const core of activeCores.splice(0)) {
    await core.close()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Mobile Bridge ui.compile RPC and bounded SHA-256 LRU cache', () => {
  test('enforces bounded LRU eviction and refreshes MRU order on cache hits', () => {
    expect(BRIDGE_UI_COMPILE_CACHE_LIMIT).toBe(256)
    const compiler = createBridgeUiCompiler({ maxEntries: 3 })

    const s1 = 'return (<Text>one</Text>)'
    const s2 = 'return (<Text>two</Text>)'
    const s3 = 'return (<Text>three</Text>)'
    const s4 = 'return (<Text>four</Text>)'

    const r1 = compiler.dispatch({ method: 'compile', source: s1 })
    const r2 = compiler.dispatch({ method: 'compile', source: s2 })
    const r3 = compiler.dispatch({ method: 'compile', source: s3 })
    expect(r1.status).toBe('ok')
    expect(r1.cached).toBe(false)
    expect(r2.cached).toBe(false)
    expect(r3.cached).toBe(false)
    expect(compiler.size()).toBe(3)

    // Touch s1 so s2 becomes the least-recently-used entry.
    const r1Hit = compiler.dispatch({ method: 'compile', source: s1 })
    expect(r1Hit.cached).toBe(true)
    expect(r1Hit.hash).toBe(r1.hash)
    expect(r1Hit.runtimeSource).toBeUndefined()

    // Insert s4 -> evicts s2, keeps s1 and s3.
    const r4 = compiler.dispatch({
      method: 'compile',
      source: s4,
      includeRuntime: true,
    })
    expect(r4.cached).toBe(false)
    expect(r4.runtimeSource).toBe(VELA_UI_RUNTIME_SOURCE)
    expect(compiler.size()).toBe(3)

    expect(compiler.dispatch({ method: 'compile', source: s1 }).cached).toBe(
      true,
    )
    expect(compiler.dispatch({ method: 'compile', source: s3 }).cached).toBe(
      true,
    )
    expect(compiler.dispatch({ method: 'compile', source: s2 }).cached).toBe(
      false,
    )
  })

  test('compiles over WebSocket with cache hits, streaming auto-close, security blocks, and strict validation', async () => {
    const dir = makeTempDir('vela-bridge-ui-')
    const core = new FakeHerdrCore({ socketPath: join(dir, 'herdr.sock') })
    activeCores.push(core)
    await core.listen()

    const bridge = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      configOptions: { configPath: join(dir, 'mobile-bridge.json') },
      herdrOptions: { socketPath: core.socketPath },
      userDataDir: join(dir, 'userdata'),
      enableVelaDaemon: false,
      heartbeatIntervalMs: 0,
    })
    activeBridges.push(bridge)

    const client = await openUiWsClient(bridge)

    // 1. Shorthand component compile + optional canonical runtime bootstrap.
    const source = `
      const [workers, setWorkers] = useState(4)
      return (
        <Stack gap="md">
          <Metric label="Workers" value={String(workers)} />
          <Slider label="Scale" value={workers} min={1} max={12} onChange={setWorkers} />
        </Stack>
      )
    `
    const first = await client.request({
      method: 'compile',
      source,
      streaming: false,
      includeRuntime: true,
    })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.data.status).toBe('ok')
    expect(first.data.cached).toBe(false)
    expect(first.data.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(first.data.runtimeSource).toBe(VELA_UI_RUNTIME_SOURCE)
    if (first.data.status === 'ok') {
      expect(first.data.code).toContain('__h(Stack')
      expect(first.data.code).toContain('__h(Slider')
    }

    // 2. Identical compile hits SHA-256 cache and omits runtime when not requested.
    const second = await client.request({
      method: 'compile',
      source,
      streaming: false,
    })
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.data.status).toBe('ok')
    expect(second.data.cached).toBe(true)
    expect(second.data.hash).toBe(first.data.hash)
    expect(second.data.runtimeSource).toBeUndefined()

    // 3. Streaming mode auto-closes partial JSX and uses an independent cache key.
    const partialJsx = `
      const [n, setN] = useState(2)
      return (
        <Stack gap="sm">
          <Metric label="Pods" value={String(n)}
    `
    const streamed = await client.request({
      method: 'compile',
      source: partialJsx,
      streaming: true,
    })
    expect(streamed.ok).toBe(true)
    if (!streamed.ok) return
    expect(streamed.data.status).toBe('ok')
    expect(streamed.data.autoClosedCount).toBeGreaterThan(0)
    expect(streamed.data.cached).toBe(false)

    const settledPartial = await client.request({
      method: 'compile',
      source: partialJsx,
      streaming: false,
    })
    expect(settledPartial.ok).toBe(true)
    if (!settledPartial.ok) return
    expect(settledPartial.data.status).toBe('error')
    expect(settledPartial.data.cached).toBe(false)

    // 4. Pre-JSX streaming snippet returns pending without error.
    const pending = await client.request({
      method: 'compile',
      source: 'const [x, setX] = useState(1)\nconst y = x * 2',
      streaming: true,
    })
    expect(pending.ok).toBe(true)
    if (!pending.ok) return
    expect(pending.data.status).toBe('pending')

    // 5. Security rejections (imports, eval, prototype escape) fail with security_error.
    for (const malicious of [
      'import fs from "node:fs"\nreturn (<Text>{String(fs)}</Text>)',
      'const x = eval("1+1")\nreturn (<Text>{x}</Text>)',
      'const p = ({}).__proto__\nreturn (<Text>{String(p)}</Text>)',
      'const c = ("").constructor\nreturn (<Text>{String(c)}</Text>)',
    ]) {
      const blocked = await client.request({
        method: 'compile',
        source: malicious,
        streaming: false,
      })
      expect(blocked.ok).toBe(true)
      if (!blocked.ok) return
      expect(blocked.data.status).toBe('error')
      if (blocked.data.status === 'error') {
        expect(blocked.data.error.code).toBe('security_error')
      }
    }

    // 6. Oversized source (>128 KiB) fails cleanly without polluting cache.
    const oversized = await client.request({
      method: 'compile',
      source: `<Text>${'a'.repeat(VELA_UI_LIMITS.maxSourceBytes + 16)}</Text>`,
      streaming: false,
    })
    expect(oversized.ok).toBe(true)
    if (!oversized.ok) return
    expect(oversized.data.status).toBe('error')
    expect(oversized.data.cached).toBe(false)
    if (oversized.data.status === 'error') {
      expect(oversized.data.error.code).toBe('compile_error')
    }

    // 7. Full-message MDX mode + ptySoftWrap compile over WebSocket with independent cache keys.
    const mdxSource = [
      `For **{qps} QPS**, SQLite WAL costs **\${sqCost}/mo**.`,
      '',
      '<vela-js>',
      'const [qps, setQps] = useState(1000)',
      'const sqCost = Math.round(qps * 0.012 + 8)',
      '</vela-js>',
      '',
      '<Choice options={[{ id: "wal", label: "SQLite WAL", description: "Single-node SSD simplicity\n  worldwide" }]} />',
    ].join('\n')

    const mdxWrapped = await client.request({
      method: 'compile',
      source: mdxSource,
      streaming: false,
      mode: 'mdx',
      ptySoftWrap: true,
    })
    expect(mdxWrapped.ok).toBe(true)
    if (!mdxWrapped.ok) return
    expect(mdxWrapped.data.status).toBe('ok')
    expect(mdxWrapped.data.cached).toBe(false)
    if (mdxWrapped.data.status === 'ok') {
      expect(mdxWrapped.data.code).toContain('__velaSafe')
      expect(mdxWrapped.data.code).toContain('__velaText')
      expect(mdxWrapped.data.code).toContain(
        'Single-node SSD simplicity worldwide',
      )
    }

    // Identical MDX + ptySoftWrap request hits cache.
    const mdxWrappedHit = await client.request({
      method: 'compile',
      source: mdxSource,
      streaming: false,
      mode: 'mdx',
      ptySoftWrap: true,
    })
    expect(mdxWrappedHit.ok).toBe(true)
    if (!mdxWrappedHit.ok) return
    expect(mdxWrappedHit.data.status).toBe('ok')
    expect(mdxWrappedHit.data.cached).toBe(true)

    // Same source with ptySoftWrap=false must NOT collide with ptySoftWrap=true cache entry
    // and leaves the raw newline un-normalized.
    const mdxUnwrapped = await client.request({
      method: 'compile',
      source: mdxSource,
      streaming: false,
      mode: 'mdx',
      ptySoftWrap: false,
    })
    expect(mdxUnwrapped.ok).toBe(true)
    if (!mdxUnwrapped.ok) return
    expect(mdxUnwrapped.data.cached).toBe(false)
    if (mdxUnwrapped.data.status === 'ok') {
      expect(mdxUnwrapped.data.code).not.toContain(
        'Single-node SSD simplicity worldwide',
      )
      expect(mdxUnwrapped.data.code).toContain(
        'Single-node SSD simplicity\n  worldwide',
      )
    }

    // Same source with mode='fenced' uses its own independent cache entry.
    const fencedSameSource = await client.request({
      method: 'compile',
      source: '<Text>ok</Text>',
      streaming: false,
      mode: 'fenced',
    })
    const mdxSameSource = await client.request({
      method: 'compile',
      source: '<Text>ok</Text>',
      streaming: false,
      mode: 'mdx',
    })
    expect(fencedSameSource.ok && mdxSameSource.ok).toBe(true)
    if (fencedSameSource.ok && mdxSameSource.ok) {
      expect(fencedSameSource.data.cached).toBe(false)
      expect(mdxSameSource.data.cached).toBe(false)
      expect(fencedSameSource.data.status).toBe('ok')
      expect(mdxSameSource.data.status).toBe('ok')
      if (
        fencedSameSource.data.status === 'ok' &&
        mdxSameSource.data.status === 'ok'
      ) {
        expect(fencedSameSource.data.code).not.toContain('__mdxRoot')
        expect(mdxSameSource.data.code).toContain('__mdxRoot')
      }
    }

    // Streaming MDX tolerates unclosed <vela-js> + partial array prop; settled rejects unclosed <vela-js>.
    const partialMdx = [
      'Estimated **{qps} QPS**.',
      '',
      '<Choice options={[{ id: "wal", label: "WAL" }, { id: "red',
    ].join('\n')
    const partialMdxStream = await client.request({
      method: 'compile',
      source: partialMdx,
      streaming: true,
      mode: 'mdx',
    })
    expect(partialMdxStream.ok).toBe(true)
    if (!partialMdxStream.ok) return
    expect(partialMdxStream.data.status).toBe('ok')
    expect(partialMdxStream.data.autoClosedCount).toBeGreaterThan(0)

    const unclosedJsMdx = await client.request({
      method: 'compile',
      source: 'Summary\n\n<vela-js>\nconst qps = 100',
      streaming: false,
      mode: 'mdx',
    })
    expect(unclosedJsMdx.ok).toBe(true)
    if (!unclosedJsMdx.ok) return
    expect(unclosedJsMdx.data.status).toBe('error')
    if (unclosedJsMdx.data.status === 'error') {
      expect(unclosedJsMdx.data.error.code).toBe('compile_error')
    }

    // MDX mode blocks static security escapes in <vela-js> and inline {expr}.
    for (const badMdx of [
      '<vela-js>\nimport fs from "node:fs"\n</vela-js>\n<Divider />',
      'Leak: **{({}).constructor}**\n<Divider />',
    ]) {
      const blockedMdx = await client.request({
        method: 'compile',
        source: badMdx,
        streaming: false,
        mode: 'mdx',
      })
      expect(blockedMdx.ok).toBe(true)
      if (!blockedMdx.ok) return
      expect(blockedMdx.data.status).toBe('error')
      if (blockedMdx.data.status === 'error') {
        expect(blockedMdx.data.error.code).toBe('security_error')
      }
    }

    // 8. Invalid RPC payloads return invalid_request.
    for (const badPayload of [
      { method: 'unknown' },
      { method: 'compile' },
      { method: 'compile', source: 123 },
      { method: 'compile', source: '<Text>ok</Text>', streaming: 'yes' },
      { method: 'compile', source: '<Text>ok</Text>', includeRuntime: 1 },
      { method: 'compile', source: '<Text>ok</Text>', mode: 'html' },
      { method: 'compile', source: '<Text>ok</Text>', mode: 42 },
      { method: 'compile', source: '<Text>ok</Text>', ptySoftWrap: 'true' },
    ]) {
      const res = await client.request(badPayload)
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error.code).toBe('invalid_request')
      }
    }

    await client.close()
  })
})
