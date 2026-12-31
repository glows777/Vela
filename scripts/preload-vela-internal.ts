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

if (!globalState[REGISTERED_KEY]) {
  globalState[REGISTERED_KEY] = true
  const velaSrcRoot = resolve(import.meta.dir, '../packages/vela/src')
  const velaSrcPrefix = `${velaSrcRoot}${sep}`

  Bun.plugin({
    name: 'vela-internal',
    setup(build) {
      build.onResolve({ filter: /^@glows777\/vela\/internal\// }, (args) => {
        const rawSubpath = args.path.slice('@glows777/vela/internal/'.length)
        const normalized =
          rawSubpath === 'desktop-installation'
            ? 'shared/desktop-installation'
            : rawSubpath.replace(/\.(?:js|ts)$/, '')
        const candidate = resolve(velaSrcRoot, `${normalized}.ts`)
        if (candidate.startsWith(velaSrcPrefix) && existsSync(candidate)) {
          return { path: candidate }
        }
        return undefined
      })
    },
  })
}
