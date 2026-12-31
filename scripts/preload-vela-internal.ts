/**
 * Workspace-local Bun resolver for `@glows777/vela/internal/*` imports used by
 * `apps/desktop/src/{main,bridge}` and desktop tests without expanding the public
 * `@glows777/vela` npm export map (`packages/vela/api/public-api*.txt`).
 *
 * Mirrors `apps/desktop/tsconfig.main.json` and `apps/desktop/vite.main.config.mjs`.
 */

import { existsSync } from 'node:fs'
import { resolve, sep } from 'node:path'

const REGISTERED_KEY = Symbol.for('vela.internalPluginRegistered')
const globalState = globalThis as Record<symbol, boolean | undefined>

export function createVelaInternalPlugin(
  target: 'src' | 'dist' = 'src',
): Bun.BunPlugin {
  const rootDir = resolve(import.meta.dir, '../packages/vela', target)
  const rootPrefix = `${rootDir}${sep}`
  const ext = target === 'src' ? '.ts' : '.js'

  return {
    name: `vela-internal-${target}`,
    setup(build) {
      build.onResolve({ filter: /^@glows777\/vela\/internal\// }, (args) => {
        const rawSubpath = args.path.slice('@glows777/vela/internal/'.length)
        const normalized =
          rawSubpath === 'desktop-installation'
            ? 'shared/desktop-installation'
            : rawSubpath.replace(/\.(?:js|ts)$/, '')
        const candidate = resolve(rootDir, `${normalized}${ext}`)
        if (candidate.startsWith(rootPrefix) && existsSync(candidate)) {
          return { path: candidate }
        }
        return undefined
      })
    },
  }
}

/** Bundles a Desktop main/preload test harness entry with `@glows777/vela/internal/*` resolved to `packages/vela/dist`. */
export async function bundleDesktopMain(
  entrypoint: string,
  outdir: string,
  naming: string,
  format: 'cjs' | 'esm',
): Promise<void> {
  const built = await Bun.build({
    entrypoints: [entrypoint],
    outdir,
    naming,
    target: 'node',
    format,
    external: ['electron'],
    plugins: [createVelaInternalPlugin('dist')],
  })
  if (!built.success) {
    throw new Error(built.logs.map((log) => log.message).join('\n'))
  }
}

if (!globalState[REGISTERED_KEY]) {
  globalState[REGISTERED_KEY] = true
  Bun.plugin(createVelaInternalPlugin('src'))
}
