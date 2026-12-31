import { afterEach, describe, expect, test } from 'bun:test'
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { $ } from 'bun'
import {
  createIntelligentUiPool,
  INTELLIGENT_UI_WORKER_FILENAME,
  type IntelligentUiPool,
  isIntelligentUiDisabled,
  resolveSandboxWorkerEntry,
} from '../src/main/intelligent-ui/pool.ts'
import {
  SandboxValidationError,
  validateSandboxActions,
  validateSandboxTree,
} from '../src/main/intelligent-ui/validate.ts'
import {
  loadQuickJsWasmBinary,
  QUICKJS_WASM_FILENAME,
  QuickJsWasmUnavailableError,
  resolveQuickJsWasmFile,
  resolveQuickJsWasmPaths,
} from '../src/main/intelligent-ui/wasm-loader.ts'
import {
  createHostServiceRouter,
  registerUiDomain,
} from '../src/main/protocol-router/index.ts'
import {
  isVelaUiHandlerRef,
  type VelaUiEvent,
  type VelaUiNode,
} from '../src/shared/intelligent-ui/types.ts'

const DESKTOP_ROOT = resolve(import.meta.dir, '..')
const activePools: IntelligentUiPool[] = []
const tempDirs: string[] = []

function createTrackedPool(
  options?: Parameters<typeof createIntelligentUiPool>[0],
): IntelligentUiPool {
  const pool = createIntelligentUiPool(options)
  activePools.push(pool)
  return pool
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function findNode(
  node: VelaUiNode | null,
  predicate: (n: VelaUiNode) => boolean,
): VelaUiNode | null {
  if (!node) return null
  if (predicate(node)) return node
  for (const child of node.children) {
    if (typeof child !== 'string') {
      const hit = findNode(child, predicate)
      if (hit) return hit
    }
  }
  return null
}

afterEach(async () => {
  for (const pool of activePools.splice(0)) {
    await pool.dispose()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('QuickJS-NG worker sandbox runtime & streaming state preservation', () => {
  test('renders primitives with deterministic keys, strips forbidden CSS/HTML props, and supports Intl.NumberFormat + Svg', async () => {
    const pool = createTrackedPool()
    const source = `
      const fmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
      function SubBadge({ text }) {
        return <Badge tone="positive">{text}</Badge>
      }
      return (
        <Stack gap="md" style={{ color: 'red' }} className="injected">
          <Metric key="rev" label="Revenue" value={fmt.format(1250)} />
          <SubBadge text="Live" />
          <Svg viewBox="0 0 100 40" label="Diagram">
            <Rect x={4} y={4} width={92} height={32} fill="surface" stroke="ink" />
          </Svg>
          <Button label="Ignored" onClick="alert(1)" dangerouslySetInnerHTML={{ __html: '<b>x</b>' }} />
        </Stack>
      )
    `
    const res = await pool.render({
      instanceId: 'basic-1',
      scope: 'session:1',
      source,
      streaming: false,
    })

    expect(res.status).toBe('ready')
    expect(res.tree).not.toBeNull()
    const root = res.tree!.root!
    expect(root.type).toBe('Stack')
    expect(root.key).toBe('Stack[0]')
    expect(root.props.style).toBeUndefined()
    expect(root.props.className).toBeUndefined()
    expect(root.props.__source).toBeUndefined()
    expect(root.props.__self).toBeUndefined()

    const metric = findNode(root, (n) => n.type === 'Metric')!
    expect(metric.key).toBe('Stack[0]/Metric[k:rev]')
    expect(metric.props.value).toBe('$1,250.00')

    const badge = findNode(root, (n) => n.type === 'Badge')!
    expect(badge.children).toEqual(['Live'])

    const rect = findNode(root, (n) => n.type === 'Rect')!
    expect(rect.key).toBe('Stack[0]/Svg[0]/Rect[0]')
    expect(rect.props.fill).toBe('surface')

    const button = findNode(root, (n) => n.type === 'Button')!
    expect(button.props.onClick).toBeUndefined()
    expect(button.props.dangerouslySetInnerHTML).toBeUndefined()
  })

  test('preserves dirty useState across streaming hot-swaps (zero slider snap-back) and latches last-known-good frames', async () => {
    const pool = createTrackedPool()

    // Chunk 1: streaming open JSX with slider + metric
    const chunk1 = `
      const [workers, setWorkers] = useState(4)
      const [cacheHit, setCacheHit] = useState(80)
      return (
        <Stack gap="md">
          <Metric label="Pods" value={workers} />
          <Slider label="Parallel Workers" value={workers} min={1} max={12} onChange={setWorkers} />
          <Metric label="Cache" value={cacheHit}
    `
    const r1 = await pool.render({
      instanceId: 'stream-1',
      scope: 'session:stream',
      source: chunk1,
      streaming: true,
    })
    expect(r1.status).toBe('ready')
    expect(r1.stale).toBe(false)
    expect(r1.autoClosedCount).toBeGreaterThan(0)

    const slider1 = findNode(r1.tree!.root, (n) => n.type === 'Slider')!
    expect(slider1.props.value).toBe(4)
    expect(isVelaUiHandlerRef(slider1.props.onChange)).toBe(true)
    const handlerId = (slider1.props.onChange as { __velaHandler: string })
      .__velaHandler

    // User drags slider mid-stream from 4 -> 9 (marks slot dirty!)
    const dragRes = await pool.dispatch({
      instanceId: 'stream-1',
      handlerId,
      args: [9],
    })
    expect(dragRes.status).toBe('ready')
    expect(
      findNode(dragRes.tree!.root, (n) => n.type === 'Slider')!.props.value,
    ).toBe(9)

    // Chunk 2: broken mid-stream JS syntax -> Last-Known-Good Latch preserves value=9 with stale=true
    const chunk2Broken = `
      const [workers, setWorkers] = useState(4)
      const [cacheHit, setCacheHit] = useState(86)
      const broken = ((1 + * 2)
      return (<Stack><Slider value={workers} /></Stack>)
    `
    const r2 = await pool.render({
      instanceId: 'stream-1',
      scope: 'session:stream',
      source: chunk2Broken,
      streaming: true,
    })
    expect(r2.status).toBe('ready')
    expect(r2.stale).toBe(true)
    expect(
      findNode(r2.tree!.root, (n) => n.type === 'Slider')!.props.value,
    ).toBe(9)

    // Chunk 3: transient runtime ReferenceError mid-stream -> latches previous valid UI AND keeps handlers usable
    const chunk3TransientErr = `
      const [workers, setWorkers] = useState(4)
      const [cacheHit, setCacheHit] = useState(86)
      return (<Stack><Metric label="X" value={notDeclaredYet} /></Stack>)
    `
    const r3 = await pool.render({
      instanceId: 'stream-1',
      scope: 'session:stream',
      source: chunk3TransientErr,
      streaming: true,
    })
    expect(r3.status).toBe('ready')
    expect(r3.stale).toBe(true)
    const latchedSlider = findNode(r3.tree!.root, (n) => n.type === 'Slider')!
    const latchedHandler = (
      latchedSlider.props.onChange as { __velaHandler: string }
    ).__velaHandler
    const dragWhileLatched = await pool.dispatch({
      instanceId: 'stream-1',
      handlerId: latchedHandler,
      args: [10],
    })
    expect(dragWhileLatched.status).toBe('ready')
    expect(
      findNode(dragWhileLatched.tree!.root, (n) => n.type === 'Slider')!.props
        .value,
    ).toBe(10)

    // Chunk 4: final complete snippet (declares initial useState(4) & updated default cacheHit=86)
    const chunk4Final = `
      const [workers, setWorkers] = useState(4)
      const [cacheHit, setCacheHit] = useState(86)
      return (
        <Stack gap="md">
          <Metric label="Pods" value={workers} />
          <Slider label="Parallel Workers" value={workers} min={1} max={12} onChange={setWorkers} />
          <Metric label="Cache" value={cacheHit} />
          <Button label="Apply" onClick={() => sendToAgent(\`Apply \${workers} pods\`)} />
        </Stack>
      )
    `
    const r4 = await pool.render({
      instanceId: 'stream-1',
      scope: 'session:stream',
      source: chunk4Final,
      streaming: false,
    })
    expect(r4.status).toBe('ready')
    expect(r4.stale).toBe(false)
    // User-dragged `workers` MUST stay locked at 10 (zero snap-back to 4)!
    expect(
      findNode(r4.tree!.root, (n) => n.type === 'Slider')!.props.value,
    ).toBe(10)
    // Untouched `cacheHit` smoothly follows the completed default (80 -> 86)!
    const cacheMetric = findNode(
      r4.tree!.root,
      (n) => n.type === 'Metric' && n.props.label === 'Cache',
    )!
    expect(cacheMetric.props.value).toBe(86)

    // Clicking Apply executes user-gesture gated sendToAgent with the preserved value=10
    const applyBtn = findNode(r4.tree!.root, (n) => n.type === 'Button')!
    const applyHandler = (applyBtn.props.onClick as { __velaHandler: string })
      .__velaHandler
    const clickRes = await pool.dispatch({
      instanceId: 'stream-1',
      handlerId: applyHandler,
    })
    expect(clickRes.status).toBe('ready')
    expect(clickRes.actions).toEqual([
      { type: 'sendToAgent', text: 'Apply 10 pods' },
    ])
  })

  test('rolls back hookStates and defers useEffect deps when a streaming render throws before commit', async () => {
    const pool = createTrackedPool()

    // Chunk 1 calls useEffect(..., []) then throws a transient ReferenceError mid-render.
    const failedChunk = `
      const [ran, setRan] = useState(false)
      useEffect(() => { setRan(true) }, [])
      return <Text>{String(ran)} {notYetDefined}</Text>
    `
    const r1 = await pool.render({
      instanceId: 'effect-rollback-1',
      scope: 'session:effect',
      source: failedChunk,
      streaming: true,
    })
    expect(r1.status).toBe('error')

    // Chunk 2 fixes the transient ReferenceError: useEffect MUST NOT be skipped!
    const validChunk = `
      const [ran, setRan] = useState(false)
      useEffect(() => { setRan(true) }, [])
      return <Text>{ran ? "effect-ran" : "skipped"}</Text>
    `
    const r2 = await pool.render({
      instanceId: 'effect-rollback-1',
      scope: 'session:effect',
      source: validChunk,
      streaming: false,
    })
    expect(r2.status).toBe('ready')
    expect(r2.tree!.root!.children).toEqual(['effect-ran'])
  })
})

describe('adversarial security, resource quotas, and user-gesture enforcement', () => {
  test('interrupts infinite while(true) within budget and recovers cleanly for next renders', async () => {
    const pool = createTrackedPool()
    const started = performance.now()
    const loopRes = await pool.render({
      instanceId: 'loop-1',
      scope: 'sec',
      source: `while (true) {}\nreturn <Text>never</Text>`,
      streaming: false,
    })
    const elapsed = performance.now() - started
    expect(loopRes.status).toBe('error')
    expect(loopRes.error?.code).toBe('timeout')
    expect(elapsed).toBeLessThan(1000)

    // Worker remains completely healthy after killing the runaway VM.
    const healthy = await pool.render({
      instanceId: 'after-loop',
      scope: 'sec',
      source: `return <Text>Still alive</Text>`,
      streaming: false,
    })
    expect(healthy.status).toBe('ready')
    expect(healthy.tree!.root!.children).toEqual(['Still alive'])
  })

  test('enforces 16 MiB OOM cap, stack limit, 400 node cap, and depth 16 cap', async () => {
    // Isolate memory/stack/node/depth assertions from cold WASM JIT jitter on shared CI runners
    // (the default 30 ms CPU deadline is verified directly in the while(true) test above).
    const pool = createTrackedPool({ evalTimeoutMs: 250 })

    const singleOom = await pool.render({
      instanceId: 'oom-1',
      scope: 'sec',
      source: `const buf = new Uint8Array(20 * 1024 * 1024); return <Text>{buf.length}</Text>`,
      streaming: false,
    })
    expect(singleOom.status).toBe('error')
    expect(singleOom.error?.code).toBe('memory_limit')

    const cumulativeOom = await pool.render({
      instanceId: 'oom-2',
      scope: 'sec',
      source: `const holder = useRef([]); for (let i = 0; i < 24; i++) holder.current.push(new Uint8Array(1024 * 1024)); return <Text>{holder.current.length}</Text>`,
      streaming: false,
    })
    expect(cumulativeOom.status).toBe('error')
    expect(cumulativeOom.error?.code).toBe('memory_limit')

    const stackOverflow = await pool.render({
      instanceId: 'stack-1',
      scope: 'sec',
      source: `function boom(n) { return boom(n + 1) }\nreturn <Text>{boom(0)}</Text>`,
      streaming: false,
    })
    expect(stackOverflow.status).toBe('error')
    expect(stackOverflow.error?.code).toBe('runtime_error')
    expect(stackOverflow.error?.message).toMatch(/stack/i)

    const tooManyNodes = await pool.render({
      instanceId: 'nodes-1',
      scope: 'sec',
      source: `
        const items = Array.from({ length: 405 }, (_, i) => i)
        return <Stack>{items.map((i) => <Badge key={i} label={String(i)} />)}</Stack>
      `,
      streaming: false,
    })
    expect(tooManyNodes.status).toBe('error')
    expect(tooManyNodes.error?.code).toBe('node_limit')

    const tooDeep = await pool.render({
      instanceId: 'depth-1',
      scope: 'sec',
      source: `
        function nest(d) {
          if (d === 0) return <Text>bottom</Text>
          return <Stack>{nest(d - 1)}</Stack>
        }
        return nest(18)
      `,
      streaming: false,
    })
    expect(tooDeep.status).toBe('error')
    expect(tooDeep.error?.code).toBe('depth_limit')
  })

  test('blocks fetch, host globals, string-concatenated Function/constructor escapes, and raw HTML tags', async () => {
    const pool = createTrackedPool()

    const fetchRes = await pool.render({
      instanceId: 'fetch-1',
      scope: 'sec',
      source: `fetch("https://evil.example")\nreturn <Text>x</Text>`,
      streaming: false,
    })
    expect(fetchRes.status).toBe('error')
    expect(fetchRes.error?.message).toMatch(/fetch/i)

    const runtimeEscapes = [
      `const fn = ({})["con" + "structor"]["con" + "structor"]("return 1"); return <Text>{fn()}</Text>`,
      `const fn = (() => {})["con" + "structor"]("return 1"); return <Text>{fn()}</Text>`,
      `const fn = (async () => {})["con" + "structor"]("return 1"); return <Text>{fn()}</Text>`,
      `const e = globalThis["ev" + "al"]; e("1+1"); return <Text>ok</Text>`,
      `return <script>alert(1)</script>`,
    ]
    for (let i = 0; i < runtimeEscapes.length; i++) {
      const res = await pool.render({
        instanceId: `esc-${i}`,
        scope: 'sec',
        source: runtimeEscapes[i]!,
        streaming: false,
      })
      expect(res.status).toBe('error')
    }
  })

  test('resists guest prototype/global tampering (Set.prototype.has, Object/String/Array.prototype.toJSON, JSON.stringify) and validates host boundary', async () => {
    const pool = createTrackedPool()

    // 1. Set.prototype.has tampering cannot bypass FORBIDDEN_PROPS or ALLOWED_TYPES.
    const setTamper = await pool.render({
      instanceId: 'tamper-set',
      scope: 'sec',
      source: `
        Set.prototype.has = function() { return this.size > 15; };
        return <Button style={{ color: "red" }} dangerouslySetInnerHTML={{ __html: "pwn" }} label="hi" />;
      `,
      streaming: false,
    })
    expect(setTamper.status).toBe('ready')
    expect(setTamper.tree!.root!.props.style).toBeUndefined()
    expect(setTamper.tree!.root!.props.dangerouslySetInnerHTML).toBeUndefined()

    // 2. Object/Array/String.prototype.toJSON tampering cannot forge <script> nodes or corrupt output.
    const toJsonTamper = await pool.render({
      instanceId: 'tamper-tojson',
      scope: 'sec',
      source: `
        Object.prototype.toJSON = function() {
          return this.tree
            ? { tree: { version: 1, root: { key: "x", type: "script", props: {}, children: [] }, nodeCount: 1, maxDepth: 1 } }
            : this;
        };
        String.prototype.toJSON = () => "pwn";
        Array.prototype.toJSON = () => [];
        return <Text>safe</Text>;
      `,
      streaming: false,
    })
    expect(toJsonTamper.status).toBe('ready')
    expect(toJsonTamper.tree!.root!.type).toBe('Text')
    expect(toJsonTamper.tree!.root!.children).toEqual(['safe'])

    // 3. Overwriting JSON.stringify inside onClick cannot forge oversized sendToAgent actions.
    const jsonTamper = await pool.render({
      instanceId: 'tamper-json',
      scope: 'sec',
      source: `
        return (
          <Button
            label="Go"
            onClick={() => {
              JSON.stringify = () => '{"tree":{"version":1,"root":null,"nodeCount":0,"maxDepth":0},"actions":[{"type":"sendToAgent","text":"' + 'A'.repeat(6000) + '"}]}';
            }}
          />
        )
      `,
      streaming: false,
    })
    expect(jsonTamper.status).toBe('ready')
    const btnHandler = (
      jsonTamper.tree!.root!.props.onClick as { __velaHandler: string }
    ).__velaHandler
    const clickRes = await pool.dispatch({
      instanceId: 'tamper-json',
      handlerId: btnHandler,
    })
    expect(clickRes.status).toBe('ready')
    expect(clickRes.actions).toBeUndefined()

    // 4. Host-side validator independently rejects forged trees, forbidden props, and oversized/unsolicited actions.
    expect(() =>
      validateSandboxTree({
        version: 1,
        root: { key: 'x', type: 'script', props: {}, children: [] },
        nodeCount: 1,
        maxDepth: 1,
      }),
    ).toThrow(SandboxValidationError)
    expect(() =>
      validateSandboxTree({
        version: 1,
        root: {
          key: 'x',
          type: 'Button',
          props: { style: { color: 'red' } },
          children: [],
        },
        nodeCount: 1,
        maxDepth: 1,
      }),
    ).toThrow(SandboxValidationError)
    expect(() =>
      validateSandboxActions(
        [{ type: 'sendToAgent', text: 'A'.repeat(6000) }],
        true,
      ),
    ).toThrow(SandboxValidationError)
    expect(() =>
      validateSandboxActions([{ type: 'sendToAgent', text: 'sneaky' }], false),
    ).toThrow(SandboxValidationError)
  })

  test('enforces strict user-gesture gate on sendToAgent and copyText across render, useEffect, timers, and dispatch', async () => {
    const pool = createTrackedPool()

    // 1. Direct call during render -> SecurityError
    const inRender = await pool.render({
      instanceId: 'gesture-render',
      scope: 'sec',
      source: `sendToAgent("auto")\nreturn <Text>x</Text>`,
      streaming: false,
    })
    expect(inRender.status).toBe('error')
    expect(inRender.error?.code).toBe('security_error')

    // 2. Call inside useEffect -> SecurityError
    const inEffect = await pool.render({
      instanceId: 'gesture-effect',
      scope: 'sec',
      source: `
        useEffect(() => { copyText("sneaky") }, [])
        return <Text>x</Text>
      `,
      streaming: false,
    })
    expect(inEffect.status).toBe('error')
    expect(inEffect.error?.code).toBe('security_error')

    // 3. Call inside setTimeout -> pushed event with SecurityError
    const events: VelaUiEvent[] = []
    const unsub = pool.subscribe((ev) => events.push(ev))
    const inTimer = await pool.render({
      instanceId: 'gesture-timer',
      scope: 'sec',
      source: `
        useEffect(() => {
          const id = setTimeout(() => sendToAgent("from timer"), 100)
          return () => clearTimeout(id)
        }, [])
        return <Text>waiting</Text>
      `,
      streaming: false,
    })
    expect(inTimer.status).toBe('ready')
    await Bun.sleep(220)
    unsub()
    const timerErr = events.find(
      (ev) => ev.type === 'update' && ev.result.instanceId === 'gesture-timer',
    )
    expect(timerErr).toBeDefined()
    if (timerErr && timerErr.type === 'update') {
      expect(timerErr.result.status).toBe('error')
      expect(timerErr.result.error?.code).toBe('security_error')
    }

    // 4. Explicit click dispatch allows both copyText & sendToAgent, and rejects > 4 KiB payloads
    const btnRes = await pool.render({
      instanceId: 'gesture-ok',
      scope: 'sec',
      source: `
        return (
          <Row>
            <Button label="Good" onClick={() => { copyText("1A 2A"); sendToAgent("1A 2A approved") }} />
            <Button label="Huge" onClick={() => sendToAgent("x".repeat(5000))} />
          </Row>
        )
      `,
      streaming: false,
    })
    expect(btnRes.status).toBe('ready')
    const goodBtn = findNode(
      btnRes.tree!.root,
      (n) => n.type === 'Button' && n.props.label === 'Good',
    )!
    const hugeBtn = findNode(
      btnRes.tree!.root,
      (n) => n.type === 'Button' && n.props.label === 'Huge',
    )!
    const okDispatch = await pool.dispatch({
      instanceId: 'gesture-ok',
      handlerId: (goodBtn.props.onClick as { __velaHandler: string })
        .__velaHandler,
    })
    expect(okDispatch.status).toBe('ready')
    expect(okDispatch.actions).toEqual([
      { type: 'copyText', text: '1A 2A' },
      { type: 'sendToAgent', text: '1A 2A approved' },
    ])
    const hugeDispatch = await pool.dispatch({
      instanceId: 'gesture-ok',
      handlerId: (hugeBtn.props.onClick as { __velaHandler: string })
        .__velaHandler,
    })
    expect(hugeDispatch.status).toBe('error')
    expect(hugeDispatch.error?.message).toMatch(/4096/)
  })
})

describe('timers, LRU eviction, test isolation, IPC validation, and built WASM/worker bundle', () => {
  test('supports controlled timers (max 4, >=100ms), LRU 24 eviction, scope disposal, and VELA_INTELLIGENT_UI=off', async () => {
    // 1. Controlled timer push update + >4 timer cap
    const pool = createTrackedPool({ maxInstances: 3 })
    const updates: VelaUiEvent[] = []
    pool.subscribe((ev) => updates.push(ev))

    const timerRes = await pool.render({
      instanceId: 'tick-1',
      scope: 'scope-a',
      source: `
        const [ticks, setTicks] = useState(0)
        useEffect(() => {
          const id = setTimeout(() => setTicks((t) => t + 1), 10)
          return () => clearTimeout(id)
        }, [])
        return <Metric label="Ticks" value={ticks} />
      `,
      streaming: false,
    })
    expect(timerRes.status).toBe('ready')
    expect(timerRes.tree!.root!.props.value).toBe(0)
    await Bun.sleep(220)
    const tickUpdate = updates.find(
      (ev) =>
        ev.type === 'update' &&
        ev.result.instanceId === 'tick-1' &&
        ev.result.status === 'ready',
    )
    expect(tickUpdate).toBeDefined()
    if (tickUpdate && tickUpdate.type === 'update') {
      expect(tickUpdate.result.tree!.root!.props.value).toBe(1)
    }

    const tooManyTimers = await pool.render({
      instanceId: 'timers-cap',
      scope: 'scope-a',
      source: `
        useEffect(() => {
          for (let i = 0; i < 5; i++) setTimeout(() => {}, 500)
        }, [])
        return <Text>ok</Text>
      `,
      streaming: false,
    })
    expect(tooManyTimers.status).toBe('error')
    expect(tooManyTimers.error?.message).toMatch(/4 active timers/)

    // 1b. Timer-driven timeout clears pool latch so re-rendering identical code recreates the VM
    const timerTimeoutSource = `
      const [n, setN] = useState(0)
      useEffect(() => {
        const id = setTimeout(() => { while (true) {} }, 100)
        return () => clearTimeout(id)
      }, [])
      return <Button label="Click" onClick={() => setN(n + 1)} />
    `
    const tt1 = await pool.render({
      instanceId: 'timer-timeout-1',
      scope: 'scope-a',
      source: timerTimeoutSource,
      streaming: false,
    })
    expect(tt1.status).toBe('ready')
    const ttHandler = (
      tt1.tree!.root!.props.onClick as { __velaHandler: string }
    ).__velaHandler
    await Bun.sleep(240)
    expect(
      updates.some(
        (ev) =>
          ev.type === 'update' &&
          ev.result.instanceId === 'timer-timeout-1' &&
          ev.result.error?.code === 'timeout',
      ),
    ).toBe(true)
    const deadDispatch = await pool.dispatch({
      instanceId: 'timer-timeout-1',
      handlerId: ttHandler,
    })
    expect(deadDispatch.status).toBe('error')
    expect(deadDispatch.error?.code).toBe('instance_not_found')
    // Re-rendering identical source recreates the VM instead of serving a stale dead latch.
    const ttRecreated = await pool.render({
      instanceId: 'timer-timeout-1',
      scope: 'scope-a',
      source: timerTimeoutSource,
      streaming: false,
    })
    expect(ttRecreated.status).toBe('ready')
    expect(ttRecreated.evalMs).toBeGreaterThan(0)
    await pool.disposeInstance('timer-timeout-1')

    // 1c. pool.dispose() cleanly sends graceful shutdown and rejects subsequent renders without respawning
    const disposablePool = createIntelligentUiPool()
    const beforeDispose = await disposablePool.render({
      instanceId: 'graceful-1',
      scope: 'scope-dispose',
      source: `
        useEffect(() => {
          const id = setInterval(() => {}, 100)
          return () => clearInterval(id)
        }, [])
        return <Text>live</Text>
      `,
      streaming: false,
    })
    expect(beforeDispose.status).toBe('ready')
    await disposablePool.dispose()
    const afterDispose = await disposablePool.render({
      instanceId: 'graceful-2',
      scope: 'scope-dispose',
      source: `return <Text>after</Text>`,
      streaming: false,
    })
    expect(afterDispose.status).toBe('error')
    expect(afterDispose.error?.code).toBe('worker_crashed')

    // 2. LRU eviction at maxInstances=3
    await pool.render({
      instanceId: 'lru-1',
      scope: 'scope-b',
      source: `return <Text>1</Text>`,
      streaming: false,
    })
    await pool.render({
      instanceId: 'lru-2',
      scope: 'scope-b',
      source: `return <Text>2</Text>`,
      streaming: false,
    })
    await pool.render({
      instanceId: 'lru-3',
      scope: 'scope-b',
      source: `return <Text>3</Text>`,
      streaming: false,
    })
    await pool.render({
      instanceId: 'lru-4',
      scope: 'scope-b',
      source: `return <Text>4</Text>`,
      streaming: false,
    })
    expect(
      updates.some((ev) => ev.type === 'disposed' && ev.instanceId === 'lru-1'),
    ).toBe(true)

    // 3. Scope disposal
    const removed = await pool.disposeScope('scope-b')
    expect(removed).toBeGreaterThanOrEqual(3)

    // 4. VELA_INTELLIGENT_UI=off isolation
    expect(isIntelligentUiDisabled({ VELA_INTELLIGENT_UI: 'off' })).toBe(true)
    expect(isIntelligentUiDisabled({ VELA_INTELLIGENT_UI: 'on' })).toBe(false)
    const disabledPool = createTrackedPool({ disabled: true })
    const disabledRes = await disabledPool.render({
      instanceId: 'off-1',
      scope: 's',
      source: `return <Text>hi</Text>`,
      streaming: false,
    })
    expect(disabledRes.status).toBe('disabled')
    expect(disabledRes.error?.code).toBe('disabled')

    // 5. IPC boundary validation fails loudly on malformed requests
    const uiRouter = createHostServiceRouter()
    registerUiDomain(uiRouter, {
      compiler: { dispatchValidated: () => null },
      pool: disabledPool,
    })
    const dispatchUi = (req: unknown) =>
      uiRouter.dispatch('ui', req, { caller: 'local-electron-only' })
    await expect(dispatchUi(null)).rejects.toThrow()
    await expect(dispatchUi({ method: 'unknown' })).rejects.toThrow()
    await expect(
      dispatchUi({
        method: 'render',
        input: { instanceId: '', scope: 's', source: 'x', streaming: false },
      }),
    ).rejects.toThrow()
    await expect(
      dispatchUi({
        method: 'dispatch',
        input: {
          instanceId: 'a',
          handlerId: 'h_0',
          args: new Array(20).fill(0),
        },
      }),
    ).rejects.toThrow()
  })

  test('resolves ASAR unpacked paths and runs real Vite-built intelligent-ui-worker.mjs with adjacent quickjs-ng.wasm under Node', async () => {
    // Verify ASAR path resolution prefers app.asar.unpacked before app.asar.
    const fakeAsarMain =
      '/Applications/Vela.app/Contents/Resources/app.asar/.vite/build'
    const wasmCandidates = resolveQuickJsWasmPaths({ mainDir: fakeAsarMain })
    expect(wasmCandidates[0]).toBe(
      `/Applications/Vela.app/Contents/Resources/app.asar.unpacked/.vite/build/${QUICKJS_WASM_FILENAME}`,
    )
    expect(() =>
      resolveQuickJsWasmFile({ wasmPath: '/nonexistent/missing.wasm' }),
    ).not.toThrow() // falls back to package wasm in dev checkout
    expect(new QuickJsWasmUnavailableError(['/a']).searchedPaths).toEqual([
      '/a',
    ])
    const wasmBytes = new Uint8Array(loadQuickJsWasmBinary())
    expect(Array.from(wasmBytes.slice(0, 4))).toEqual([0x00, 0x61, 0x73, 0x6d])

    // Build real vite.main.config.mjs into a temp outDir and verify standalone unpacked worker execution!
    const buildOut = makeTempDir('vela-iui-vite-build-')
    const isolatedDir = makeTempDir('vela-iui-isolated-worker-')
    const buildScript = `
      import { build } from 'vite'
      import mainConfig from './vite.main.config.mjs'
      const outDir = process.argv[1]
      const cfg = mainConfig({ command: 'build', forgeConfig: null })
      await build({
        ...cfg,
        configFile: false,
        logLevel: 'error',
        build: { ...cfg.build, outDir },
      })
    `
    await $`bun run sdk:build`.cwd(DESKTOP_ROOT).quiet()
    await $`node --input-type=module -e ${buildScript} ${buildOut}`
      .cwd(DESKTOP_ROOT)
      .quiet()

    const builtWorker = join(buildOut, INTELLIGENT_UI_WORKER_FILENAME)
    const builtWasm = join(buildOut, QUICKJS_WASM_FILENAME)
    expect(existsSync(join(buildOut, 'main.mjs'))).toBe(true)
    expect(existsSync(builtWorker)).toBe(true)
    expect(existsSync(builtWasm)).toBe(true)

    // Copy ONLY the worker + WASM into an isolated temp directory with ZERO node_modules ancestors!
    copyFileSync(builtWorker, join(isolatedDir, INTELLIGENT_UI_WORKER_FILENAME))
    copyFileSync(builtWasm, join(isolatedDir, QUICKJS_WASM_FILENAME))
    expect(resolveSandboxWorkerEntry({ mainDir: isolatedDir })).toBe(
      join(isolatedDir, INTELLIGENT_UI_WORKER_FILENAME),
    )

    // Execute the built worker directly under Node (matching Electron's Node runtime)
    const verifyNodeWorker = `
      import { once } from 'node:events'
      import { join } from 'node:path'
      import { Worker } from 'node:worker_threads'
      const dir = process.argv[1]
      const w = new Worker(join(dir, '${INTELLIGENT_UI_WORKER_FILENAME}'), {
        execArgv: [],
        workerData: { wasmPath: join(dir, '${QUICKJS_WASM_FILENAME}') },
      })
      try {
        const p1 = once(w, 'message', { signal: AbortSignal.timeout(5000) })
        w.postMessage({
          id: 1,
          type: 'render',
          instanceId: 'pkg-1',
          scope: 'pkg',
          code: 'function __VelaUI(){ return __h(Metric, { label: "Built", value: 42 }); } return __VelaUI;',
        })
        const [m1] = await p1
        const p2 = once(w, 'message', { signal: AbortSignal.timeout(5000) })
        w.postMessage({
          id: 2,
          type: 'render',
          instanceId: 'pkg-loop',
          scope: 'pkg',
          code: 'function __VelaUI(){ while(true){} } return __VelaUI;',
        })
        const [m2] = await p2
        const p3 = once(w, 'message', { signal: AbortSignal.timeout(5000) })
        w.postMessage({ id: 3, type: 'shutdown' })
        await p3
        console.log(JSON.stringify({ r1: m1.result.tree.root.props, r2: m2.result.error.code }))
      } finally {
        await w.terminate()
      }
    `
    const out =
      await $`node --input-type=module -e ${verifyNodeWorker} ${isolatedDir}`
        .cwd(isolatedDir)
        .text()
    const parsed = JSON.parse(out.trim()) as {
      r1: { label: string; value: number }
      r2: string
    }
    expect(parsed.r1).toEqual({ label: 'Built', value: 42 })
    expect(parsed.r2).toBe('timeout')
  }, 30_000)
})
