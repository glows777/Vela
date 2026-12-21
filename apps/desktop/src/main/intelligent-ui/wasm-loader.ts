/**
 * Offline loader for the QuickJS-NG WebAssembly binary (`quickjs-ng.wasm`).
 *
 * Mirrors Vela Desktop's `photon_rs_bg.wasm` / `daemon.mjs` resolution order so
 * dev builds, packaged ASAR builds (`app.asar.unpacked/.vite/build/`), and Bun
 * tests all load the exact same MIT WASM artifact with zero network access.
 */

import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import quickjsVariant from '@jitl/quickjs-ng-wasmfile-release-sync'
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core'

export const QUICKJS_WASM_FILENAME = 'quickjs-ng.wasm'

export class QuickJsWasmUnavailableError extends Error {
  readonly searchedPaths: readonly string[]

  constructor(searchedPaths: readonly string[]) {
    super(
      `QuickJS-NG WASM binary (${QUICKJS_WASM_FILENAME}) not found. Searched: ${searchedPaths.join(', ')}`,
    )
    this.name = 'QuickJsWasmUnavailableError'
    this.searchedPaths = searchedPaths
  }
}

export type QuickJsWasmOptions = {
  readonly mainDir?: string
  readonly wasmPath?: string
}

const binaryCache = new Map<string, Uint8Array>()

function unpackAsarPath(dirPath: string): string {
  return dirPath.replace(/app\.asar(?=[\\/]|$)/, 'app.asar.unpacked')
}

function addDirCandidates(out: string[], seen: Set<string>, dir: string): void {
  const unpacked = unpackAsarPath(dir)
  for (const base of unpacked === dir ? [dir] : [unpacked, dir]) {
    const candidate = join(base, QUICKJS_WASM_FILENAME)
    if (!seen.has(candidate)) {
      seen.add(candidate)
      out.push(candidate)
    }
  }
}

/**
 * Returns the ordered candidate filesystem paths for `quickjs-ng.wasm`,
 * preferring explicit overrides and unpacked ASAR directories first.
 */
export function resolveQuickJsWasmPaths(
  options: QuickJsWasmOptions = {},
): string[] {
  const candidates: string[] = []
  const seen = new Set<string>()

  if (options.wasmPath) {
    const unpacked = unpackAsarPath(options.wasmPath)
    for (const p of unpacked === options.wasmPath
      ? [options.wasmPath]
      : [unpacked, options.wasmPath]) {
      if (!seen.has(p)) {
        seen.add(p)
        candidates.push(p)
      }
    }
  }

  if (options.mainDir) {
    addDirCandidates(candidates, seen, options.mainDir)
  }

  // Standalone worker bundles (`.vite/build/intelligent-ui-worker.mjs`) sit beside `quickjs-ng.wasm`.
  try {
    const selfDir = dirname(fileURLToPath(import.meta.url))
    addDirCandidates(candidates, seen, selfDir)
  } catch {
    // Ignore when import.meta.url is not a file URL.
  }

  // Development & Bun test fallback directly from node_modules.
  try {
    const req = createRequire(import.meta.url)
    const pkgWasm = req.resolve('@jitl/quickjs-ng-wasmfile-release-sync/wasm')
    if (!seen.has(pkgWasm)) {
      seen.add(pkgWasm)
      candidates.push(pkgWasm)
    }
  } catch {
    // Expected in packaged ASAR builds where node_modules is absent.
  }

  return candidates
}

/**
 * Resolves the first existing `quickjs-ng.wasm` file path on disk, or throws
 * `QuickJsWasmUnavailableError` loudly if missing.
 */
export function resolveQuickJsWasmFile(
  options: QuickJsWasmOptions = {},
): string {
  const candidates = resolveQuickJsWasmPaths(options)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new QuickJsWasmUnavailableError(candidates)
}

/**
 * Loads `quickjs-ng.wasm` bytes from disk (cached per resolved path) as a fresh
 * `ArrayBuffer` copy suitable for `newVariant(..., { wasmBinary })`.
 */
export function loadQuickJsWasmBinary(
  options: QuickJsWasmOptions = {},
): ArrayBuffer {
  const filePath = resolveQuickJsWasmFile(options)
  let bytes = binaryCache.get(filePath)
  if (!bytes) {
    const buf = readFileSync(filePath)
    bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    binaryCache.set(filePath, bytes)
  }
  return bytes.slice().buffer
}

/**
 * Instantiates an isolated QuickJS-NG WASM module strictly from local bytes
 * with zero network or `locateFile` fetches.
 */
export async function createQuickJsModule(
  options: QuickJsWasmOptions = {},
): Promise<QuickJSWASMModule> {
  const wasmBinary = loadQuickJsWasmBinary(options)
  const offlineVariant = newVariant(quickjsVariant, { wasmBinary })
  return newQuickJSWASMModuleFromVariant(offlineVariant)
}

/**
 * Runs a tiny throwaway warmup pass once per instantiated WASM module so host
 * WebAssembly JIT tier-up completes outside any guest component's 30 ms CPU
 * budget. Prevents cold-start false timeouts on the first non-trivial UI block
 * while keeping the 30 ms interrupt guard strictly enforced for real loops.
 */
export function warmQuickJsModule(
  qjs: QuickJSWASMModule,
  runtimeSource: string,
): void {
  const runtime = qjs.newRuntime()
  const context = runtime.newContext()
  const noop = context.newFunction('__warmNoop', () => context.undefined)
  let factory: ReturnType<typeof context.evalCode> | null = null
  let bridge: ReturnType<typeof context.callFunction> | null = null
  let setRenderFn: ReturnType<typeof context.getProp> | null = null
  try {
    runtime.setInterruptHandler(() => false)
    factory = context.evalCode(runtimeSource, 'vela-ui-warmup-runtime.js')
    if (factory.error) {
      factory.error.dispose()
      return
    }
    bridge = context.callFunction(factory.value, context.undefined, noop, noop)
    if (bridge.error) {
      bridge.error.dispose()
      return
    }
    setRenderFn = context.getProp(bridge.value, 'setRenderFn')
    for (let pass = 0; pass < 3; pass++) {
      const comp = context.evalCode(
        `(function(){
          const [v, setV] = useState(${pass});
          const rows = useMemo(() => Array.from({ length: 28 }, (_, i) => ({ ...{ id: \`r\${i}\` }, n: i + v })), [v]);
          return __h(Stack, { gap: "sm" },
            __h(Button, { onClick: () => setV(v + 1) }, v > 0 ? "Next" : "Go"),
            rows.map((r) => __h(Text, { key: r.id, tone: "muted" }, \`\${r.id}:\${r.n}\`))
          );
        })`,
        'vela-ui-warmup.js',
      )
      if (comp.error) {
        comp.error.dispose()
        break
      }
      const res = context.callFunction(setRenderFn, bridge.value, comp.value)
      if (res.error) res.error.dispose()
      else res.value.dispose()
      comp.value.dispose()
    }
  } finally {
    runtime.removeInterruptHandler()
    setRenderFn?.dispose()
    if (bridge && !bridge.error) bridge.value.dispose()
    if (factory && !factory.error) factory.value.dispose()
    noop.dispose()
    context.dispose()
    runtime.dispose()
  }
}
