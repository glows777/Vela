/**
 * Lazy-loaded `mermaid@13.0.0` (MIT, zero external deps, DOM-free) renderer
 * with `securityLevel: 'strict'`, Paper & Ink `themeVariables`, and bounded
 * LRU SVG caching so Vite cleanly code-splits Mermaid out of the initial bundle.
 */

import type { Mermaid } from 'mermaid'
import {
  buildMermaidThemeVariables,
  type VelaThemeSnapshot,
} from './theme-sync.ts'

export type MermaidRenderOutput = {
  svg: string
  diagramType: string
  width?: number
  height?: number
}

const MAX_SVG_CACHE = 64
const svgCache = new Map<string, MermaidRenderOutput>()
const inFlightRenders = new Map<string, Promise<MermaidRenderOutput>>()
let renderQueue: Promise<unknown> = Promise.resolve()
let mermaidInstancePromise: Promise<Mermaid> | null = null
let renderCounter = 0

export type MermaidRenderImpl = (
  id: string,
  source: string,
  config: {
    availableWidth?: number
    config: {
      startOnLoad: false
      securityLevel: 'strict'
      theme: 'base'
      themeVariables: ReturnType<typeof buildMermaidThemeVariables>
    }
  },
) => Promise<{
  svg: string
  diagramType: string
  width?: number
  height?: number
}>

function enqueueSerialRender<T>(task: () => Promise<T>): Promise<T> {
  const next = renderQueue.then(task, task)
  renderQueue = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

async function getMermaidInstance(): Promise<Mermaid> {
  if (!mermaidInstancePromise) {
    mermaidInstancePromise = import('mermaid')
      .then((mod) => {
        const instance = mod.createMermaid()
        instance.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: 'base',
        })
        return instance
      })
      .catch((error) => {
        mermaidInstancePromise = null
        throw error
      })
  }
  return mermaidInstancePromise
}

export const UNSAFE_SVG_TAGS: ReadonlySet<string> = new Set([
  'script',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'animate',
  'set',
  'animatemotion',
  'animatetransform',
])

const UNSAFE_SVG_TAG_ALT =
  'script|foreignObject|iframe|object|embed|animate|set|animateMotion|animateTransform'
const UNSAFE_SVG_PAIRED_RE = new RegExp(
  `<(${UNSAFE_SVG_TAG_ALT})\\b[\\s\\S]*?<\\/\\1>`,
  'gi',
)
const UNSAFE_SVG_SELF_RE = new RegExp(
  `<(${UNSAFE_SVG_TAG_ALT})\\b[^>]*\\/?>`,
  'gi',
)
const NAMED_XML_ENTITIES: Readonly<Record<string, string>> = {
  tab: '\t',
  newline: '\n',
  colon: ':',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ''
    })
    .replace(/&#([0-9]+);?/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ''
    })
    .replace(/&([a-z]+);/gi, (full, name: string) => {
      return NAMED_XML_ENTITIES[name.toLowerCase()] ?? full
    })
}

const SAFE_RASTER_IMAGE_DATA_URL_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif|avif|bmp);base64,[A-Za-z0-9+/=]+$/i

export type SvgSanitizeOptions = {
  /**
   * Allows safe raster `data:image/<raster>;base64,...` URIs strictly on
   * `<image>` elements (never `image/svg+xml`, never `<a>`/`<use>`).
   * Defaults to `false` for Mermaid diagrams; enabled for SVG artifact export.
   */
  allowRasterImageDataUrls?: boolean
}

/**
 * Strict SVG `href` / `xlink:href` allowlist shared by string and DOM sanitizers:
 * - Decodes XML character references and strips ASCII controls/whitespace
 *   (which Chromium ignores when parsing URL schemes like `java\tscript:`).
 * - Allows ONLY `#...` local fragments (and ONLY `#...` on `<use>`),
 *   explicit `http://` / `https://` URLs on links, or (when opted in) safe
 *   base64 raster `data:image/...` URLs strictly on `<image>` elements.
 */
export function isSafeSvgHref(
  rawValue: string,
  tagName: string,
  options?: SvgSanitizeOptions,
): boolean {
  const normalized = decodeXmlEntities(rawValue)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII control/whitespace that browsers ignore in URL schemes
    .replace(/[\x00-\x20\x7f]+/g, '')
    .trim()
  if (!normalized) return false
  if (normalized.startsWith('#')) return true
  const lowerTag = tagName.toLowerCase()
  const localTag = lowerTag.includes(':')
    ? lowerTag.slice(lowerTag.indexOf(':') + 1)
    : lowerTag
  if (
    options?.allowRasterImageDataUrls &&
    localTag === 'image' &&
    SAFE_RASTER_IMAGE_DATA_URL_RE.test(normalized)
  ) {
    return true
  }
  if (localTag === 'use') return false
  return /^https?:\/\//i.test(normalized)
}

/**
 * Defense-in-depth sanitizer applied after `mermaid@13`'s strict renderer:
 * rejects non-SVG output, strips script/foreignObject/embed/SMIL tags and event
 * handlers, and enforces the strict `isSafeSvgHref` allowlist on every `href`.
 */
export function sanitizeMermaidSvg(
  svg: string,
  options?: SvgSanitizeOptions,
): string {
  const trimmed = svg.trim()
  if (!/^<svg\b/i.test(trimmed)) {
    throw new Error('Diagram renderer did not produce valid SVG output')
  }
  return trimmed
    .replace(UNSAFE_SVG_PAIRED_RE, '')
    .replace(UNSAFE_SVG_SELF_RE, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(
      /<([a-zA-Z][\w:-]*)(\b[^>]*?)(\/?)>/g,
      (_match, tagName: string, attrs: string, selfClose: string) => {
        const cleanedAttrs = attrs.replace(
          /\s+(?:[a-z][\w-]*:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
          (
            attrMatch: string,
            dbl?: string,
            sgl?: string,
            bare?: string,
          ): string => {
            const val = dbl ?? sgl ?? bare ?? ''
            return isSafeSvgHref(val, tagName, options) ? attrMatch : ''
          },
        )
        return `<${tagName}${cleanedAttrs}${selfClose}>`
      },
    )
}

function cachePut(key: string, value: MermaidRenderOutput): void {
  svgCache.delete(key)
  svgCache.set(key, value)
  if (svgCache.size <= MAX_SVG_CACHE) return
  const oldest = svgCache.keys().next().value
  if (oldest !== undefined) svgCache.delete(oldest)
}

/** Renders a Mermaid diagram source string to strict themed SVG. */
export async function renderMermaidSvg(
  source: string,
  theme: VelaThemeSnapshot,
  options: { availableWidth?: number; renderImpl?: MermaidRenderImpl } = {},
): Promise<MermaidRenderOutput> {
  const trimmed = source.trim()
  if (!trimmed) {
    throw new Error('Diagram source is empty')
  }
  const cacheKey = `${theme.signature}\0${options.availableWidth ?? 0}\0${trimmed}`
  const cached = svgCache.get(cacheKey)
  if (cached) {
    svgCache.delete(cacheKey)
    svgCache.set(cacheKey, cached)
    return cached
  }

  const existing = inFlightRenders.get(cacheKey)
  if (existing) return existing

  const pending = enqueueSerialRender(async () => {
    const again = svgCache.get(cacheKey)
    if (again) return again
    const id = `vela-mmd-${++renderCounter}`
    const renderOpts = {
      ...(options.availableWidth
        ? { availableWidth: options.availableWidth }
        : {}),
      config: {
        startOnLoad: false as const,
        securityLevel: 'strict' as const,
        theme: 'base' as const,
        themeVariables: buildMermaidThemeVariables(theme),
      },
    }
    const result = options.renderImpl
      ? await options.renderImpl(id, trimmed, renderOpts)
      : await (await getMermaidInstance()).render(id, trimmed, renderOpts)

    const output: MermaidRenderOutput = {
      svg: sanitizeMermaidSvg(result.svg),
      diagramType: result.diagramType,
      width: result.width,
      height: result.height,
    }
    cachePut(cacheKey, output)
    return output
  }).finally(() => {
    if (inFlightRenders.get(cacheKey) === pending) {
      inFlightRenders.delete(cacheKey)
    }
  })

  inFlightRenders.set(cacheKey, pending)
  return pending
}

/** Clears cached SVGs (used by tests to verify fresh theme renders). */
export function clearMermaidSvgCache(): void {
  svgCache.clear()
  inFlightRenders.clear()
}
