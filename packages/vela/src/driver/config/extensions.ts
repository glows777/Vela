import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { VelaExtension } from '../extensions/types.ts'

const hostLoaders: Record<string, () => Promise<unknown>> = {
  zod: () => import('zod'),
}

type JitiInstance = ReturnType<typeof import('jiti').createJiti>
const jitiPromises = new Map<string, Promise<JitiInstance>>()

/** @internal Registers lazy host module loaders for bundled single-file builds lacking sibling files. */
export function registerExtensionHostModules(
  loaders: Record<string, () => Promise<unknown>>,
): void {
  Object.assign(hostLoaders, loaders)
  jitiPromises.clear()
}

function resolveSibling(relative: string): string | undefined {
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  const path = resolve(moduleDir, relative)
  return existsSync(path) ? path : undefined
}

function resolveDiskModules(): Map<string, string> {
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js'
  const map = new Map<string, string>()
  const extensionApi = resolveSibling(`../../extension-api${ext}`)
  const velaRoot = resolveSibling(`../../index${ext}`)
  const velaTesting = resolveSibling(`../../testing/index${ext}`)
  if (extensionApi) map.set('@glows777/vela/extension-api', extensionApi)
  if (velaRoot) map.set('@glows777/vela', velaRoot)
  if (velaTesting) map.set('@glows777/vela/testing', velaTesting)
  return map
}

async function loadHostVirtualModule(
  specifier: string,
  diskPath?: string,
): Promise<unknown> {
  const loader =
    (diskPath ? () => import(pathToFileURL(diskPath).href) : undefined) ??
    hostLoaders[specifier]
  if (!loader) return undefined
  const loaded = await loader()
  return loaded && typeof loaded === 'object'
    ? { ...(loaded as Record<string, unknown>) }
    : loaded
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

interface BabelNodePath {
  node: {
    type: string
    computed?: boolean
    meta?: { name: string }
    property?: { type: string; name: string }
    object?: {
      type: string
      meta?: { name: string }
      property?: { name: string }
    }
  }
  replaceWith(replacement: Record<string, unknown>): void
}

function importMetaPathsPlugin() {
  return {
    name: 'vela-import-meta-paths',
    visitor: {
      MemberExpression(path: BabelNodePath) {
        const { node } = path
        if (
          !node.computed &&
          node.object?.type === 'MetaProperty' &&
          node.object.meta?.name === 'import' &&
          node.object.property?.name === 'meta' &&
          node.property?.type === 'Identifier'
        ) {
          if (node.property.name === 'dir') {
            path.replaceWith({ type: 'Identifier', name: '__dirname' })
          } else if (node.property.name === 'path') {
            path.replaceWith({ type: 'Identifier', name: '__filename' })
          }
        }
      },
      MetaProperty: {
        exit(path: BabelNodePath, state: { filename?: string }) {
          const { node } = path
          if (node.meta?.name !== 'import' || node.property?.name !== 'meta')
            return
          const fileUrl = state.filename
            ? pathToFileURL(state.filename).href
            : import.meta.url
          path.replaceWith({
            type: 'ObjectExpression',
            properties: [
              {
                type: 'ObjectProperty',
                key: { type: 'Identifier', name: 'url' },
                value: { type: 'StringLiteral', value: fileUrl },
              },
              {
                type: 'ObjectProperty',
                key: { type: 'Identifier', name: 'dir' },
                value: { type: 'Identifier', name: '__dirname' },
              },
              {
                type: 'ObjectProperty',
                key: { type: 'Identifier', name: 'path' },
                value: { type: 'Identifier', name: '__filename' },
              },
              {
                type: 'ObjectProperty',
                key: { type: 'Identifier', name: 'resolve' },
                value: { type: 'Identifier', name: 'jitiESMResolve' },
              },
              {
                type: 'ObjectProperty',
                key: { type: 'Identifier', name: 'env' },
                value: {
                  type: 'MemberExpression',
                  object: { type: 'Identifier', name: 'process' },
                  property: { type: 'Identifier', name: 'env' },
                  computed: false,
                },
              },
            ],
          })
        },
      },
    },
  }
}

function getJiti(
  fallbackVela: boolean,
  fallbackZod: boolean,
): Promise<JitiInstance> {
  const cacheKey = `${fallbackVela ? '1' : '0'}:${fallbackZod ? '1' : '0'}`
  const existing = jitiPromises.get(cacheKey)
  if (existing) return existing
  const pending = (async () => {
    const { createJiti } = await import('jiti/static')
    const disk = resolveDiskModules()
    const virtualModules: Record<string, unknown> = {}
    if (fallbackVela) {
      for (const spec of [
        '@glows777/vela/extension-api',
        '@glows777/vela',
        '@glows777/vela/testing',
      ] as const) {
        const mod = await loadHostVirtualModule(spec, disk.get(spec))
        if (mod !== undefined) virtualModules[spec] = mod
      }
    }
    if (fallbackZod) {
      const zod = await loadHostVirtualModule('zod')
      if (zod !== undefined) virtualModules.zod = zod
    }
    return createJiti(import.meta.url, {
      interopDefault: true,
      moduleCache: true,
      fsCache: false,
      tryNative: false,
      virtualModules,
      transformOptions: {
        babel: { plugins: [importMetaPathsPlugin] },
      },
    })
  })().catch((err) => {
    jitiPromises.delete(cacheKey)
    throw err
  })
  jitiPromises.set(cacheKey, pending)
  return pending
}

/**
 * Loads an extension file whose default export is `(vela) => {}`. The returned
 * function is named after the extension, which sets its tool prefix and config section.
 * Resolves local `node_modules` packages first, falling back to exact host virtual
 * modules for `@glows777/vela`, `@glows777/vela/extension-api`, `@glows777/vela/testing`, and `zod`.
 */
export async function importExtension(
  path: string,
  name: string,
): Promise<VelaExtension> {
  const jiti = await getJiti(
    !hasLocalPackage(path, '@glows777/vela'),
    !hasLocalPackage(path, 'zod'),
  )
  const factory = await jiti.import(path, { default: true })
  if (typeof factory !== 'function')
    throw new Error(`Extension ${path} has no default export (vela) => {}`)
  // Computed property name names the function; the runner uses extension.name as the extension name
  return {
    [name]: (vela: Parameters<VelaExtension>[0]) =>
      (factory as VelaExtension)(vela),
  }[name] as VelaExtension
}
