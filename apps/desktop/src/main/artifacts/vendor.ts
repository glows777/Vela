/**
 * Strict allowlisted loader for pre-bundled offline ESM vendor modules served
 * under `vela-artifact://<token>/_vendor/<name>.js`. Works identically in dev
 * builds (`.vite/build/artifact-vendor/`) and packaged Electron ASAR archives.
 */

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

export const ARTIFACT_VENDOR_PREFIX = '_vendor/'
export const ARTIFACT_VENDOR_MIME = 'application/javascript; charset=utf-8'

export const ARTIFACT_VENDOR_FILES = [
  'react.js',
  'react-jsx-runtime.js',
  'react-dom.js',
  'react-dom-client.js',
  'lucide-react.js',
] as const

export type ArtifactVendorFilename = (typeof ARTIFACT_VENDOR_FILES)[number]

/** Bare specifier import map pointing to the fixed same-origin `_vendor/` runtime. */
export const ARTIFACT_IMPORT_MAP: Readonly<Record<string, string>> = {
  react: '/_vendor/react.js',
  'react/jsx-runtime': '/_vendor/react-jsx-runtime.js',
  'react/jsx-dev-runtime': '/_vendor/react-jsx-runtime.js',
  'react-dom': '/_vendor/react-dom.js',
  'react-dom/client': '/_vendor/react-dom-client.js',
  'lucide-react': '/_vendor/lucide-react.js',
}

const VENDOR_FILE_SET = new Set<string>(ARTIFACT_VENDOR_FILES)

export class ArtifactVendorUnavailableError extends Error {
  constructor(
    filename: ArtifactVendorFilename,
    searchedDirs: readonly string[],
  ) {
    super(
      `Offline artifact vendor module "${filename}" is unavailable (searched: ${searchedDirs.join(', ') || 'none'}). Build desktop main assets to generate artifact-vendor bundles.`,
    )
    this.name = 'ArtifactVendorUnavailableError'
  }
}

export type ArtifactVendorLoader = {
  load(filename: ArtifactVendorFilename): Uint8Array
  dispose(): void
}

export type ArtifactVendorLoaderOptions = {
  /** Directory containing `main.mjs` (dev `.vite/build` or packaged `app.asar/.vite/build`). */
  mainDir?: string
  /** Explicit candidate directories containing the 5 vendor `.js` bundles (checked first). */
  vendorDirs?: readonly string[]
}

/**
 * Validates that a relative artifact path targets one of the 5 allowlisted
 * `_vendor/*.js` modules. Returns `null` for any other path, traversal, or subfolder.
 */
export function resolveArtifactVendorFilename(
  relPath: string,
): ArtifactVendorFilename | null {
  if (!relPath.startsWith(ARTIFACT_VENDOR_PREFIX)) return null
  const name = relPath.slice(ARTIFACT_VENDOR_PREFIX.length)
  if (!VENDOR_FILE_SET.has(name)) return null
  return name as ArtifactVendorFilename
}

/** Builds ordered candidate directories for packaged ASAR and dev checkouts. */
export function resolveArtifactVendorDirs(
  options: ArtifactVendorLoaderOptions = {},
): string[] {
  const dirs: string[] = []
  const pushUnique = (dir: string) => {
    const resolved = path.resolve(dir)
    if (!dirs.includes(resolved)) dirs.push(resolved)
  }

  for (const explicit of options.vendorDirs ?? []) {
    if (explicit) pushUnique(explicit)
  }
  if (options.mainDir) {
    pushUnique(path.join(options.mainDir, 'artifact-vendor'))
    pushUnique(
      path.resolve(options.mainDir, '../../.vite/build/artifact-vendor'),
    )
    pushUnique(
      path.resolve(options.mainDir, '../../../.vite/build/artifact-vendor'),
    )
  }
  return dirs
}

/** Creates an in-memory cached loader for the fixed offline ESM vendor runtime. */
export function createArtifactVendorLoader(
  options: ArtifactVendorLoaderOptions = {},
): ArtifactVendorLoader {
  const candidateDirs = resolveArtifactVendorDirs(options)
  const cache = new Map<ArtifactVendorFilename, Uint8Array>()

  return {
    load(filename) {
      const cached = cache.get(filename)
      if (cached) return cached

      for (const dir of candidateDirs) {
        const candidate = path.join(dir, filename)
        if (!existsSync(candidate)) continue
        const buf = readFileSync(candidate)
        const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
        cache.set(filename, bytes)
        return bytes
      }

      throw new ArtifactVendorUnavailableError(filename, candidateDirs)
    },

    dispose() {
      cache.clear()
    },
  }
}
