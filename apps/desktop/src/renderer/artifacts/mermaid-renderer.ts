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
let mermaidInstancePromise: Promise<Mermaid> | null = null
let renderCounter = 0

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

/**
 * Defense-in-depth sanitizer applied after `mermaid@13`'s strict renderer:
 * rejects non-SVG output and strips any script/foreignObject/embed/event-handler/unsafe URL.
 */
export function sanitizeMermaidSvg(svg: string): string {
  const trimmed = svg.trim()
  if (!/^<svg\b/i.test(trimmed)) {
    throw new Error('Diagram renderer did not produce valid SVG output')
  }
  return trimmed
    .replace(
      /<(script|foreignObject|iframe|object|embed)\b[\s\S]*?<\/\1>/gi,
      '',
    )
    .replace(/<(script|foreignObject|iframe|object|embed)\b[^>]*\/?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(
      /(?:href|xlink:href)\s*=\s*["']\s*(?:javascript:|vbscript:|data:\s*text\/html)[^"']*["']/gi,
      '',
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
  options: { availableWidth?: number } = {},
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

  const mermaid = await getMermaidInstance()
  const id = `vela-mmd-${++renderCounter}`
  const result = await mermaid.render(id, trimmed, {
    ...(options.availableWidth
      ? { availableWidth: options.availableWidth }
      : {}),
    config: {
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'base',
      themeVariables: buildMermaidThemeVariables(theme),
    },
  })

  const output: MermaidRenderOutput = {
    svg: sanitizeMermaidSvg(result.svg),
    diagramType: result.diagramType,
    width: result.width,
    height: result.height,
  }
  cachePut(cacheKey, output)
  return output
}

/** Clears cached SVGs (used by tests to verify fresh theme renders). */
export function clearMermaidSvgCache(): void {
  svgCache.clear()
}
