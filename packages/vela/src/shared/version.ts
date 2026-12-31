import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

declare const __VELA_SDK_VERSION__: string | undefined

let cachedVersion: string | undefined

/** Reads the Vela package version (cached), honoring build-time injection in single-file bundles. */
export function getAppVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion
  if (
    typeof __VELA_SDK_VERSION__ === 'string' &&
    __VELA_SDK_VERSION__.length > 0
  ) {
    cachedVersion = __VELA_SDK_VERSION__
    return cachedVersion
  }
  let cur = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 6; depth++) {
    const pkgPath = join(cur, 'package.json')
    if (existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
          name?: string
          version?: string
        }
        if (
          typeof parsed.version === 'string' &&
          parsed.version !== '0.0.0' &&
          (parsed.name === '@glows777/vela' || parsed.name === 'vela-workspace')
        ) {
          cachedVersion = parsed.version
          return cachedVersion
        }
      } catch {}
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  cachedVersion = '0.0.0'
  return cachedVersion
}
