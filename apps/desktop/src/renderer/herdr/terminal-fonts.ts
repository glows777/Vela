/**
 * Renderer-side CSP-safe loader for terminal app-bundled fonts (`FontFace` from
 * in-memory `Uint8Array` bytes so `font-src 'self'` remains untouched), plus
 * xterm v6 `CharSizeService` re-measurement invalidation after async font registration.
 */

import type { Terminal } from '@xterm/xterm'
import type {
  KnownTerminalAppId,
  TerminalBundledFontFace,
} from '../../shared/terminal-profile.ts'
import { errorMessage } from '../errors.ts'
import { getTerminalBundledFonts } from '../owner-api.ts'
import { vela } from '../vela.ts'

export type FontFaceLike = {
  load(): Promise<FontFaceLike>
}

type FontFaceSetLike = {
  add(face: FontFaceLike): unknown
}

export type BundledFontLoaderDeps = {
  fetchFonts?: (
    appId: KnownTerminalAppId,
  ) => Promise<readonly TerminalBundledFontFace[]>
  createFontFace?: (
    family: string,
    source: BufferSource,
    descriptors: { weight: string; style: 'normal' | 'italic' },
  ) => FontFaceLike
  getFontSet?: () => FontFaceSetLike | null
  onError?: (message: string, cause: unknown) => void
}

export type TerminalBundledFontLoader = {
  /** Returns true once bundled font discovery for `appId` has completed (loaded or none found). */
  isSettled(appId: KnownTerminalAppId | null | undefined): boolean
  /**
   * Ensures bundled fonts for `appId` are fetched once and registered into `document.fonts`.
   * Resolves `true` when at least one face was registered for `appId`, `false` otherwise.
   * Deduplicates concurrent calls and allows retry after transient IPC failures.
   */
  ensureLoaded(appId: KnownTerminalAppId | null | undefined): Promise<boolean>
}

function resolveDefaultFetcher():
  | ((appId: KnownTerminalAppId) => Promise<TerminalBundledFontFace[]>)
  | null {
  if (typeof vela?.getTerminalBundledFonts === 'function') {
    return (appId) => getTerminalBundledFonts(appId)
  }
  if (
    typeof window !== 'undefined' &&
    typeof window.vela?.getTerminalBundledFonts === 'function'
  ) {
    return (appId) => window.vela.getTerminalBundledFonts(appId)
  }
  return null
}

function defaultCreateFontFace(
  family: string,
  source: BufferSource,
  descriptors: { weight: string; style: 'normal' | 'italic' },
): FontFaceLike {
  return new FontFace(family, source, descriptors)
}

function defaultGetFontSet(): FontFaceSetLike | null {
  if (typeof document === 'undefined' || !document.fonts) return null
  return document.fonts as unknown as FontFaceSetLike
}

function defaultReportError(message: string, cause: unknown): void {
  console.warn(message, cause)
}

/** Creates an isolated, deduplicated bundled font loader (used directly in unit tests). */
export function createTerminalBundledFontLoader(
  deps: BundledFontLoaderDeps = {},
): TerminalBundledFontLoader {
  const settledApps = new Map<KnownTerminalAppId, boolean>()
  const inFlight = new Map<KnownTerminalAppId, Promise<boolean>>()
  const reportError = deps.onError ?? defaultReportError

  return {
    isSettled(appId) {
      return Boolean(appId && settledApps.has(appId))
    },

    ensureLoaded(appId) {
      if (!appId) return Promise.resolve(false)
      const cached = settledApps.get(appId)
      if (cached !== undefined) return Promise.resolve(cached)

      const existing = inFlight.get(appId)
      if (existing) return existing

      const fetcher = deps.fetchFonts ?? resolveDefaultFetcher()
      const fontSet = (deps.getFontSet ?? defaultGetFontSet)()
      const canCreateFace =
        deps.createFontFace !== undefined || typeof FontFace === 'function'
      if (!fetcher || !fontSet || !canCreateFace) {
        return Promise.resolve(false)
      }
      const createFace = deps.createFontFace ?? defaultCreateFontFace

      const task = (async () => {
        let faces: readonly TerminalBundledFontFace[]
        try {
          faces = await fetcher(appId)
        } catch (cause) {
          reportError(
            `Failed to fetch bundled terminal fonts for ${appId}: ${errorMessage(cause)}`,
            cause,
          )
          return false
        }

        if (!Array.isArray(faces) || faces.length === 0) {
          settledApps.set(appId, false)
          return false
        }

        const results = await Promise.allSettled(
          faces.map(async (entry) => {
            const bytes =
              entry.data instanceof Uint8Array
                ? entry.data
                : new Uint8Array(entry.data)
            const face = createFace(entry.family, bytes, {
              weight: entry.weight,
              style: entry.style,
            })
            const loaded = await face.load()
            fontSet.add(loaded)
          }),
        )

        let loadedAny = false
        for (let i = 0; i < results.length; i++) {
          const outcome = results[i]!
          if (outcome.status === 'fulfilled') {
            loadedAny = true
          } else {
            const entry = faces[i]!
            reportError(
              `Failed to register bundled terminal font "${entry.family}" (${entry.weight} ${entry.style}) for ${appId}: ${errorMessage(outcome.reason)}`,
              outcome.reason,
            )
          }
        }

        // Only cache success; if every bundled face failed to register, leave unsettled so retries work.
        if (loadedAny) {
          settledApps.set(appId, true)
        }
        return loadedAny
      })().finally(() => {
        if (inFlight.get(appId) === task) {
          inFlight.delete(appId)
        }
      })

      inFlight.set(appId, task)
      return task
    },
  }
}

const sharedLoader = createTerminalBundledFontLoader()

export function isTerminalBundledFontsSettled(
  appId: KnownTerminalAppId | null | undefined,
): boolean {
  return sharedLoader.isSettled(appId)
}

export function ensureTerminalBundledFonts(
  appId: KnownTerminalAppId | null | undefined,
): Promise<boolean> {
  return sharedLoader.ensureLoaded(appId)
}

/**
 * Forces `@xterm/xterm` v6 `OptionsService` -> `CharSizeService.measure()` and
 * `DomRenderer` width-cache invalidation even when `fontFamily` is unchanged
 * (xterm's setter skips option-change notifications on identical string assignment).
 */
export function refreshTerminalFontMetrics(
  term: Pick<Terminal, 'options'>,
  fontFamily: string,
): void {
  if (term.options.fontFamily === fontFamily) {
    term.options.fontFamily = `${fontFamily} `
  }
  term.options.fontFamily = fontFamily
}
