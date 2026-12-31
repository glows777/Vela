/**
 * Workspace-local `Bun.build` plugin for `@glows777/vela/internal/*` imports when
 * bundling Desktop main/preload Electron E2E harnesses without expanding the public
 * `@glows777/vela` npm export map (`packages/vela/api/public-api*.txt`).
 *
 * Runtime execution (`bun run` / `bun test`) resolves `@glows777/vela/internal/*`
 * natively through `apps/desktop/tsconfig.json` `compilerOptions.paths` so Bun 1.4.x
 * and 1.5.x share the exact same resolution path without relying on Bun 1.5-only
 * runtime `Bun.plugin` interception.
 *
 * Mirrors `apps/desktop/tsconfig.main.json` and `apps/desktop/vite.main.config.mjs`.
 */

import { existsSync } from 'node:fs'
import { resolve, sep } from 'node:path'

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
