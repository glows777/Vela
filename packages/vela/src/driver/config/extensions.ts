import {
  chmodSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { VelaExtension } from '../extensions/types.ts'

const nodeRequire = createRequire(import.meta.url)
const HOST_MODULES_KEY = Symbol.for('vela.jiti.hostModules')
const hostLoaders: Record<string, () => Promise<unknown>> = {
  zod: () => import('zod'),
}
let shimDir: string | undefined

type JitiInstance = ReturnType<typeof import('jiti').createJiti>
const jitiPromises = new Map<boolean, Promise<JitiInstance>>()

/** @internal Registers lazy host module loaders for bundled single-file builds lacking sibling files. */
export function registerExtensionHostModules(
  loaders: Record<string, () => Promise<unknown>>,
): void {
  Object.assign(hostLoaders, loaders)
  jitiPromises.clear()
}

function resolveOptional(id: string): string | undefined {
  try {
    return nodeRequire.resolve(id)
  } catch {
    return undefined
  }
}

function resolveSibling(relative: string): string | undefined {
  const path = fileURLToPath(new URL(relative, import.meta.url))
  return existsSync(path) ? path : undefined
}

function resolveDiskAliases(): Map<string, string> {
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js'
  const map = new Map<string, string>()
  const extensionApi = resolveSibling(`../../extension-api${ext}`)
  const velaRoot = resolveSibling(`../../index${ext}`)
  const zod = resolveOptional('zod')
  if (extensionApi) map.set('@glows777/vela/extension-api', extensionApi)
  if (velaRoot) map.set('@glows777/vela', velaRoot)
  if (zod) map.set('zod', zod)
  return map
}

function ensureShimDir(): string {
  if (!shimDir) {
    shimDir = mkdtempSync(join(tmpdir(), 'vela-ext-host-'))
    chmodSync(shimDir, 0o700)
    const dir = shimDir
    process.once('exit', () => {
      rmSync(dir, { recursive: true, force: true })
    })
  }
  return shimDir
}

function storeHostModule(specifier: string, loaded: unknown): void {
  const hostGlobal = globalThis as unknown as Record<
    symbol,
    Record<string, unknown> | undefined
  >
  let store = hostGlobal[HOST_MODULES_KEY]
  if (!store) {
    store = {}
    hostGlobal[HOST_MODULES_KEY] = store
  }
  store[specifier] =
    loaded && typeof loaded === 'object'
      ? { ...(loaded as Record<string, unknown>) }
      : loaded
}

async function loadHostModule(
  specifier: string,
  diskPath?: string,
): Promise<boolean> {
  const loader =
    (diskPath ? () => import(pathToFileURL(diskPath).href) : undefined) ??
    hostLoaders[specifier]
  if (!loader) return false
  storeHostModule(specifier, await loader())
  return true
}

async function resolveAliasWithShim(
  specifier: string,
  diskPath: string | undefined,
  shimFile: string,
  forceHostBridge = false,
): Promise<string | undefined> {
  if (!forceHostBridge && diskPath) return diskPath
  if (
    !(await loadHostModule(specifier, forceHostBridge ? diskPath : undefined))
  )
    return diskPath
  const target = join(ensureShimDir(), shimFile)
  writeFileSync(
    target,
    `module.exports = globalThis[Symbol.for('vela.jiti.hostModules')][${JSON.stringify(specifier)}]\n`,
    { mode: 0o600 },
  )
  return target
}

function hasLocalPackage(fromPath: string, specifier: string): boolean {
  let target = fromPath
  try {
    target = realpathSync(fromPath)
  } catch {
    // Fall back to the provided path if realpath fails.
  }
  let dir = dirname(target)
  while (true) {
    if (existsSync(join(dir, 'node_modules', specifier, 'package.json')))
      return true
    const parent = dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
}

function getJiti(aliasZod: boolean): Promise<JitiInstance> {
  const existing = jitiPromises.get(aliasZod)
  if (existing) return existing
  const pending = (async () => {
    const { createJiti } = await import('jiti')
    const disk = resolveDiskAliases()
    const alias: Record<string, string> = {}
    const extensionApi = await resolveAliasWithShim(
      '@glows777/vela/extension-api',
      disk.get('@glows777/vela/extension-api'),
      'extension-api.cjs',
      true,
    )
    const velaRoot = await resolveAliasWithShim(
      '@glows777/vela',
      disk.get('@glows777/vela'),
      'vela.cjs',
      true,
    )
    if (extensionApi) alias['@glows777/vela/extension-api'] = extensionApi
    if (velaRoot) alias['@glows777/vela'] = velaRoot
    if (aliasZod) {
      const zod = await resolveAliasWithShim('zod', disk.get('zod'), 'zod.cjs')
      if (zod) alias.zod = zod
    }
    // Reuse one instance per zod-resolution mode with moduleCache enabled for ESM singleton semantics.
    return createJiti(import.meta.url, {
      interopDefault: true,
      moduleCache: true,
      tryNative: false,
      alias,
    })
  })().catch((err) => {
    jitiPromises.delete(aliasZod)
    throw err
  })
  jitiPromises.set(aliasZod, pending)
  return pending
}

/**
 * Loads an extension file whose default export is `(vela) => {}`. The returned
 * function is named after the extension, which sets its tool prefix and config section.
 * Uses portable `jiti` + host module shims across Node.js and Bun so external `.ts`
 * extensions resolve `@glows777/vela`, `@glows777/vela/extension-api`, and `zod`.
 */
export async function importExtension(
  path: string,
  name: string,
): Promise<VelaExtension> {
  const jiti = await getJiti(!hasLocalPackage(path, 'zod'))
  const factory = await jiti.import(path, { default: true })
  if (typeof factory !== 'function')
    throw new Error(`Extension ${path} has no default export (vela) => {}`)
  // Computed property name names the function; the runner uses extension.name as the extension name
  return {
    [name]: (vela: Parameters<VelaExtension>[0]) =>
      (factory as VelaExtension)(vela),
  }[name] as VelaExtension
}
