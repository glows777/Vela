import { afterEach, describe, expect, test } from 'bun:test'
import { buildArtifactHeaders } from '../src/main/artifacts/csp.ts'
import {
  clearMermaidSvgCache,
  renderMermaidSvg,
} from '../src/renderer/artifacts/mermaid-renderer.ts'
import type { VelaThemeSnapshot } from '../src/renderer/artifacts/theme-sync.ts'

const THEME: VelaThemeSnapshot = {
  appearance: 'light',
  signature: 'light:test',
  tokens: {
    '--vela-canvas': '#ffffff',
    '--vela-paper': '#f7f7f5',
    '--vela-ink': '#111111',
    '--vela-muted': '#555555',
    '--vela-line': '#dddddd',
    '--vela-accent': '#111111',
  },
}

afterEach(() => {
  clearMermaidSvgCache()
})

describe('P3-6: SVG artifact CSP sandbox + Mermaid render dedup & serial lock', () => {
  test('enforces script-src none and sandbox CSP on image/svg+xml responses regardless of network policy', () => {
    const svgHeaders = buildArtifactHeaders({
      contentType: 'image/svg+xml; charset=utf-8',
      policy: { allowNetwork: true },
    })
    const csp = svgHeaders.get('Content-Security-Policy') ?? ''
    expect(csp).toContain("script-src 'none'")
    expect(csp).toMatch(/(?:^|;\s*)sandbox(?:;|$)/)
    expect(csp).not.toContain("'unsafe-inline'")
    expect(svgHeaders.get('X-Content-Type-Options')).toBe('nosniff')

    // HTML artifacts still retain inline script support for interactive previews.
    const htmlHeaders = buildArtifactHeaders({
      contentType: 'text/html; charset=utf-8',
      policy: { allowNetwork: false },
    })
    expect(htmlHeaders.get('Content-Security-Policy')).toContain(
      "script-src 'self' 'unsafe-inline' blob:",
    )
  })

  test('deduplicates concurrent in-flight renders for the same key and serializes distinct renders', async () => {
    let activeRenders = 0
    let maxConcurrentRenders = 0
    let totalCalls = 0

    const fakeRender = async (id: string, source: string) => {
      totalCalls++
      activeRenders++
      maxConcurrentRenders = Math.max(maxConcurrentRenders, activeRenders)
      await new Promise((r) => setTimeout(r, 25))
      activeRenders--
      return {
        svg: `<svg id="${id}" data-src="${source.length}"></svg>`,
        diagramType: 'flowchart',
      }
    }

    const [a1, a2, b1] = await Promise.all([
      renderMermaidSvg('graph TD\n  A --> B', THEME, {
        renderImpl: fakeRender,
      } as never),
      renderMermaidSvg('graph TD\n  A --> B', THEME, {
        renderImpl: fakeRender,
      } as never),
      renderMermaidSvg('graph TD\n  X --> Y', THEME, {
        renderImpl: fakeRender,
      } as never),
    ])

    expect(a1.svg).toBe(a2.svg)
    expect(totalCalls).toBe(2)
    expect(maxConcurrentRenders).toBe(1)
    expect(b1.svg).toContain('<svg')
  })
})
