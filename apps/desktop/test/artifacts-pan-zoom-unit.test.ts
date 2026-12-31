import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  dispatchArtifactsRequest,
  type ResolvedArtifactCopyImageInput,
  type ResolvedArtifactSaveInput,
  sanitizeSaveFilename,
} from '../src/main/artifacts/dispatch.ts'
import { createArtifactRegistry } from '../src/main/artifacts/registry.ts'
import { createArtifactWorkspaceProxy } from '../src/main/artifacts/workspace-proxy.ts'
import {
  buildMermaidPopoutHtml,
  clampSuggestedFilename,
  normalizeSvgForExport,
  parseDataUrlBase64,
  suggestedExportStem,
} from '../src/renderer/artifacts/media-export.ts'
import {
  isSafeSvgHref,
  sanitizeMermaidSvg,
} from '../src/renderer/artifacts/mermaid-renderer.ts'
import { readVelaThemeSnapshot } from '../src/renderer/artifacts/theme-sync.ts'
import {
  clampScale,
  computeCenteredTransform,
  computeFitScale,
  PAN_ZOOM_MAX_SCALE,
  PAN_ZOOM_MIN_SCALE,
  parseSvgIntrinsicSize,
  toggleDoubleClickZoom,
  wheelScaleFromDelta,
  zoomAtPoint,
} from '../src/renderer/components/pan-zoom-math.ts'
import {
  ARTIFACT_MAX_BYTES,
  isTextReadableArtifactMime,
} from '../src/shared/artifacts.ts'
import { SAMPLE_PNG_BASE64 } from './fixtures/artifacts-slice2-samples.ts'
import { makeLocalWorkspaceResolverDeps } from './support/fixtures.ts'

describe('pan-zoom pure geometry & SVG intrinsic sizing', () => {
  test('clampScale enforces [0.25, 8] bounds and handles non-finite inputs', () => {
    expect(clampScale(0.05)).toBe(PAN_ZOOM_MIN_SCALE)
    expect(clampScale(12)).toBe(PAN_ZOOM_MAX_SCALE)
    expect(clampScale(1.5)).toBe(1.5)
    expect(clampScale(Number.NaN)).toBe(1)
    expect(clampScale(-2)).toBe(1)
    expect(clampScale(Number.POSITIVE_INFINITY)).toBe(1)
  })

  test('computeFitScale scales wide diagrams down cleanly and caps small diagrams at 100%', () => {
    // Wide 7-swimlane Mermaid sequence diagram scales down to fit viewport with 32px padding.
    const wideFit = computeFitScale(
      { width: 640, height: 480 },
      { width: 1450, height: 411 },
      32,
    )
    expect(wideFit).toBeCloseTo((640 - 64) / 1450, 5)
    expect(wideFit).toBeLessThan(0.5)

    // Small icon/diagram stays capped at 1 (never blown up blurry).
    const smallFit = computeFitScale(
      { width: 800, height: 600 },
      { width: 120, height: 80 },
      32,
    )
    expect(smallFit).toBe(1)

    // Extreme oversized content still respects PAN_ZOOM_MIN_SCALE (0.25).
    const hugeFit = computeFitScale(
      { width: 400, height: 300 },
      { width: 8000, height: 4000 },
      32,
    )
    expect(hugeFit).toBe(PAN_ZOOM_MIN_SCALE)

    // Degenerate zero sizes fall back to 1.
    expect(
      computeFitScale({ width: 0, height: 400 }, { width: 200, height: 200 }),
    ).toBe(1)
  })

  test('zoomAtPoint preserves the content coordinate under the cursor and clamps scale', () => {
    const start = computeCenteredTransform(
      { width: 800, height: 600 },
      { width: 400, height: 300 },
      1,
    )
    expect(start).toEqual({ scale: 1, tx: 200, ty: 150 })

    const anchor = { x: 320, y: 240 }
    const contentBeforeX = (anchor.x - start.tx) / start.scale
    const contentBeforeY = (anchor.y - start.ty) / start.scale

    const zoomed = zoomAtPoint(start, 2.5, anchor)
    expect(zoomed.scale).toBe(2.5)
    expect((anchor.x - zoomed.tx) / zoomed.scale).toBeCloseTo(contentBeforeX, 6)
    expect((anchor.y - zoomed.ty) / zoomed.scale).toBeCloseTo(contentBeforeY, 6)

    // Clamping at ceiling still keeps the anchor pinned.
    const maxed = zoomAtPoint(zoomed, 99, anchor)
    expect(maxed.scale).toBe(PAN_ZOOM_MAX_SCALE)
    expect((anchor.x - maxed.tx) / maxed.scale).toBeCloseTo(contentBeforeX, 6)
    expect((anchor.y - maxed.ty) / maxed.scale).toBeCloseTo(contentBeforeY, 6)
  })

  test('wheelScaleFromDelta zooms smoothly and toggleDoubleClickZoom toggles Fit <-> 100%', () => {
    expect(wheelScaleFromDelta(1, -20)).toBeGreaterThan(1)
    expect(wheelScaleFromDelta(1, 20)).toBeLessThan(1)
    expect(wheelScaleFromDelta(8, -100)).toBe(PAN_ZOOM_MAX_SCALE)
    expect(wheelScaleFromDelta(0.25, 100)).toBe(PAN_ZOOM_MIN_SCALE)

    const viewport = { width: 640, height: 480 }
    const wide = { width: 1280, height: 600 }
    const fitScale = computeFitScale(viewport, wide, 32)
    const atFit = computeCenteredTransform(viewport, wide, fitScale)
    const anchor = { x: 400, y: 260 }

    // Fit -> 100% anchored at click point
    const toActual = toggleDoubleClickZoom(atFit, viewport, wide, anchor, 32)
    expect(toActual.scale).toBe(1)
    expect((anchor.x - toActual.tx) / toActual.scale).toBeCloseTo(
      (anchor.x - atFit.tx) / atFit.scale,
      6,
    )

    // 100% -> back to centered Fit
    const backToFit = toggleDoubleClickZoom(
      toActual,
      viewport,
      wide,
      anchor,
      32,
    )
    expect(backToFit.scale).toBeCloseTo(fitScale, 5)
    expect(backToFit.tx).toBeCloseTo(atFit.tx, 5)
    expect(backToFit.ty).toBeCloseTo(atFit.ty, 5)

    // Small content (Fit === 100%): toggles 100% <-> 200%
    const small = { width: 200, height: 120 }
    const smallAt100 = computeCenteredTransform(viewport, small, 1)
    const smallZoomed = toggleDoubleClickZoom(
      smallAt100,
      viewport,
      small,
      anchor,
      32,
    )
    expect(smallZoomed.scale).toBe(2)
    const smallReset = toggleDoubleClickZoom(
      smallZoomed,
      viewport,
      small,
      anchor,
      32,
    )
    expect(smallReset.scale).toBe(1)
  })

  test('parseSvgIntrinsicSize handles Mermaid percentage widths, viewBox, explicit dimensions, and ignores hyphenated attrs', () => {
    expect(
      parseSvgIntrinsicSize(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-50 -10 1450 411" width="100%"></svg>',
      ),
    ).toEqual({ width: 1450, height: 411 })

    expect(
      parseSvgIntrinsicSize(
        '<svg width="360px" height="180px" viewBox="0 0 360 180"></svg>',
      ),
    ).toEqual({ width: 360, height: 180 })

    expect(
      parseSvgIntrinsicSize('<svg width="300" viewBox="0 0 600 300"></svg>'),
    ).toEqual({ width: 300, height: 150 })

    // Regression: stroke-width / data-width / data-height must never match as width/height.
    expect(
      parseSvgIntrinsicSize(
        '<svg stroke-width="2" viewBox="0 0 800 400"></svg>',
      ),
    ).toEqual({ width: 800, height: 400 })

    expect(
      parseSvgIntrinsicSize(
        '<svg data-width="10" data-height="5" stroke-width="2" width="600" height="300" viewBox="0 0 600 300"></svg>',
      ),
    ).toEqual({ width: 600, height: 300 })

    expect(parseSvgIntrinsicSize('<div>not svg</div>')).toBeNull()
  })
})

describe('media-export pure helpers & CSP-safe Mermaid pop-out HTML', () => {
  test('normalizeSvgForExport strips BOM/XML prolog/DOCTYPE/comments, sanitizes unsafe markup, and enforces pixel dimensions', () => {
    const raw =
      '<svg viewBox="0 0 1200 400" width="100%"><script>alert(1)</script><rect width="1200" height="400" onload="evil()"/></svg>'
    const { svg, width, height } = normalizeSvgForExport(raw)
    expect(width).toBe(1200)
    expect(height).toBe(400)
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"')
    expect(svg).toContain('width="1200" height="400"')
    expect(svg).not.toMatch(/<script|onload/i)

    // Regression: standard SVGs with UTF-8 BOM, XML PI, comments, DOCTYPE (with internal subset), and stroke-width.
    const illustratorSvg = [
      '\uFEFF<?xml version="1.0" encoding="UTF-8"?>',
      '<!-- Generated by Illustrator -->',
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [<!ENTITY ns "x">]>',
      '<!-- Another leading comment -->',
      '<svg stroke-width="2" viewBox="0 0 1200 600"><rect width="1200" height="600"/></svg>',
    ].join('\n')
    const exported = normalizeSvgForExport(illustratorSvg)
    expect(exported.width).toBe(1200)
    expect(exported.height).toBe(600)
    expect(exported.svg.startsWith('<svg')).toBe(true)
    expect(exported.svg).toContain('stroke-width="2"')
    expect(exported.svg).toContain('width="1200" height="600"')
    expect(exported.svg).toContain('xmlns="http://www.w3.org/2000/svg"')

    expect(() =>
      normalizeSvgForExport('<?xml version="1.0"?><div>not svg</div>'),
    ).toThrow(/valid SVG/)
  })

  test('normalizeSvgForExport preserves safe raster data:image URIs strictly on <image> while stripping unsafe data URIs and non-<image> tags', () => {
    const pngUri = `data:image/png;base64,${SAMPLE_PNG_BASE64}`
    const svgWithEmbedded = [
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 200 100">',
      `  <image id="good-png" href="${pngUri}" width="10" height="10"/>`,
      `  <image id="good-xlink" xlink:href="data:image/jpeg;base64,/9j/4AAQ" width="10" height="10"/>`,
      '  <image id="bad-svg" href="data:image/svg+xml;base64,PHN2Zz4=" width="10" height="10"/>',
      `  <a id="bad-link" href="${pngUri}"><text>x</text></a>`,
      `  <use id="bad-use" href="${pngUri}"/>`,
      '  <image id="bad-js" href="javascript:alert(1)" width="10" height="10"/>',
      '</svg>',
    ].join('\n')

    const { svg } = normalizeSvgForExport(svgWithEmbedded)
    expect(svg).toContain(`id="good-png" href="${pngUri}"`)
    expect(svg).toContain(
      'id="good-xlink" xlink:href="data:image/jpeg;base64,/9j/4AAQ"',
    )
    expect(svg).not.toContain('data:image/svg+xml')
    expect(svg).toContain('<a id="bad-link"><text>x</text></a>')
    expect(svg).toContain('<use id="bad-use"/>')
    expect(svg).not.toContain('javascript:')

    // Default Mermaid sanitizer stays strict and strips even raster data:image URIs.
    expect(isSafeSvgHref(pngUri, 'image')).toBe(false)
    expect(
      isSafeSvgHref(pngUri, 'image', { allowRasterImageDataUrls: true }),
    ).toBe(true)
    expect(
      isSafeSvgHref('data:image/svg+xml;base64,PHN2Zz4=', 'image', {
        allowRasterImageDataUrls: true,
      }),
    ).toBe(false)
    expect(isSafeSvgHref(pngUri, 'a', { allowRasterImageDataUrls: true })).toBe(
      false,
    )
    expect(sanitizeMermaidSvg(svgWithEmbedded)).not.toContain('data:image/png')
  })

  test('parseDataUrlBase64, suggestedExportStem, and clampSuggestedFilename handle valid, malformed, and long inputs', () => {
    expect(
      parseDataUrlBase64(`data:image/png;base64,${SAMPLE_PNG_BASE64}`),
    ).toEqual({
      mime: 'image/png',
      base64: SAMPLE_PNG_BASE64,
    })
    expect(parseDataUrlBase64('https://example.com/a.png')).toBeNull()
    expect(parseDataUrlBase64('data:image/png;base64,')).toBeNull()

    expect(suggestedExportStem('docs/Artifact Render Flow.mmd')).toBe(
      'artifact-render-flow',
    )
    expect(suggestedExportStem('///', 'diagram')).toBe('diagram')

    // Regression: >256-char Markdown alt text clamps cleanly inside IPC limits.
    const longAlt = `${'Long screenshot description '.repeat(15)}end.png`
    expect(longAlt.length).toBeGreaterThan(256)
    const clamped = clampSuggestedFilename(longAlt, 'image')
    expect(clamped.length).toBeLessThanOrEqual(120)
    expect(clamped.length).toBeGreaterThan(0)
    expect(clampSuggestedFilename('   \n\t  ', 'image')).toBe('image')
  })

  test('buildMermaidPopoutHtml embeds sanitized SVG, escaped title, theme tokens (preserving Geist Mono), and pan/zoom HUD', () => {
    const dark = readVelaThemeSnapshot('dark')
    const html = buildMermaidPopoutHtml(
      '<svg viewBox="0 0 900 300" width="100%"><script>bad()</script><rect width="900" height="300"/></svg>',
      dark,
      'A <script> & "Flow"',
      { fit: '适配', actualSize: '1:1', zoomIn: '放大', zoomOut: '缩小' },
    )
    expect(html).toContain('data-theme="dark"')
    expect(html).toContain(
      '<title>A &lt;script&gt; &amp; &quot;Flow&quot;</title>',
    )
    expect(html).not.toContain('bad()')
    expect(html).toContain('width="900" height="300"')
    expect(html).toContain('"Geist Mono"')
    expect(html).toContain('适配')
    expect(html).toContain('id="hud"')
    expect(html).not.toMatch(/https?:\/\/(?!www\.w3\.org\/2000\/svg)/)
  })
})

describe('dispatch.ts saveFile & copyImage validation boundaries', () => {
  const disposables: Array<() => void> = []

  afterEach(() => {
    for (const fn of disposables.splice(0)) fn()
  })

  test('sanitizeSaveFilename strips traversal, separators, control chars, Windows reserved names, and enforces MIME extensions', () => {
    expect(sanitizeSaveFilename('../../etc/passwd', 'image/png')).toBe(
      'passwd.png',
    )
    expect(sanitizeSaveFilename('C:\\temp\\chart.svg', 'image/svg+xml')).toBe(
      'chart.svg',
    )
    expect(sanitizeSaveFilename('bad\x00name\n.png', 'image/png')).toBe(
      'badname.png',
    )
    expect(sanitizeSaveFilename('.hidden', 'image/png')).toBe('hidden.png')
    expect(sanitizeSaveFilename('../..', 'image/svg+xml')).toBe('artifact.svg')
    expect(sanitizeSaveFilename('Diagram 1', 'image/png')).toBe('Diagram 1.png')

    // Regression: Windows reserved device names are prefixed safely.
    expect(sanitizeSaveFilename('CON', 'image/png')).toBe('_CON.png')
    expect(sanitizeSaveFilename('nul.svg', 'image/svg+xml')).toBe('_nul.svg')
    expect(sanitizeSaveFilename('LPT1', 'image/png')).toBe('_LPT1.png')
    expect(sanitizeSaveFilename('com9.txt', 'text/plain')).toBe('_com9.txt')
    expect(sanitizeSaveFilename('AUX.backup', 'image/png')).toBe(
      '_AUX.backup.png',
    )

    // Regression: non-matching/untrusted extensions cannot override validated MIME; aliases are preserved.
    expect(sanitizeSaveFilename('Release v1.2', 'image/png')).toBe(
      'Release v1.2.png',
    )
    expect(sanitizeSaveFilename('shot.exe', 'image/png')).toBe('shot.exe.png')
    expect(sanitizeSaveFilename('preview.command', 'image/png')).toBe(
      'preview.command.png',
    )
    expect(sanitizeSaveFilename('shot.exe', 'application/octet-stream')).toBe(
      'shot.exe.bin',
    )
    expect(sanitizeSaveFilename('photo.jpeg', 'image/jpeg')).toBe('photo.jpeg')
    expect(sanitizeSaveFilename('board.htm', 'text/html')).toBe('board.htm')
  })

  test('saveFile validates token, base64, text, mutual exclusion, size limits, traversal, and cancel return', async () => {
    const registry = createArtifactRegistry()
    disposables.push(() => registry.dispose())

    const svgHandle = registry.register({
      scope: 's:save',
      title: 'arch.svg',
      source: {
        kind: 'inline',
        messageId: 'm1',
        blockIndex: 0,
        language: 'svg',
      },
      content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    })
    const mcpHandle = registry.registerMcpApp({
      scope: 's:save',
      source: {
        kind: 'mcp-app',
        server: 'analytics',
        tool: 'chart',
        resourceUri: 'ui://analytics/chart',
      },
      html: '<html><body>app</body></html>',
      csp: {},
    })

    const savedInputs: ResolvedArtifactSaveInput[] = []
    let nextResult: { saved: boolean; path?: string } = {
      saved: true,
      path: '/Users/demo/Downloads/out.png',
    }
    const deps = {
      registry,
      saveFile: async (input: ResolvedArtifactSaveInput) => {
        savedInputs.push(input)
        return nextResult
      },
    }

    // 1. Token save succeeds and sanitizes suggestedName
    const tokenRes = await dispatchArtifactsRequest(
      {
        method: 'saveFile',
        input: {
          token: svgHandle.token,
          suggestedName: '../../nested/arch.svg',
        },
      },
      deps,
    )
    expect(tokenRes).toEqual(nextResult)
    expect(savedInputs[0]).toEqual({
      kind: 'token',
      token: svgHandle.token,
      suggestedName: 'arch.svg',
      mime: 'image/svg+xml',
    })

    // 2. Direct text save & direct base64 save succeed
    await dispatchArtifactsRequest(
      {
        method: 'saveFile',
        input: {
          suggestedName: '../export',
          text: '<svg></svg>',
          mime: 'image/svg+xml',
        },
      },
      deps,
    )
    expect(savedInputs[1]).toMatchObject({
      kind: 'bytes',
      suggestedName: 'export.svg',
      mime: 'image/svg+xml',
    })

    await dispatchArtifactsRequest(
      {
        method: 'saveFile',
        input: {
          suggestedName: 'shot',
          dataBase64: SAMPLE_PNG_BASE64,
          mime: 'image/png',
        },
      },
      deps,
    )
    expect(savedInputs[2]).toMatchObject({
      kind: 'bytes',
      suggestedName: 'shot.png',
      mime: 'image/png',
    })

    // 3. Cancel returns { saved: false } cleanly without throwing
    nextResult = { saved: false }
    expect(
      await dispatchArtifactsRequest(
        { method: 'saveFile', input: { token: svgHandle.token } },
        deps,
      ),
    ).toEqual({ saved: false })

    // 4. Rejects mcp-app token, unknown token, mixed payloads, invalid/empty/oversized payloads, bad MIME
    await expect(
      dispatchArtifactsRequest(
        { method: 'saveFile', input: { token: mcpHandle.token } },
        deps,
      ),
    ).rejects.toThrow(/MCP App/)

    await expect(
      dispatchArtifactsRequest(
        { method: 'saveFile', input: { token: '0'.repeat(32) } },
        deps,
      ),
    ).rejects.toThrow(/Unknown artifact token/)

    await expect(
      dispatchArtifactsRequest(
        {
          method: 'saveFile',
          input: {
            token: svgHandle.token,
            text: 'conflict',
          },
        },
        deps,
      ),
    ).rejects.toThrow(/cannot combine token/)

    await expect(
      dispatchArtifactsRequest(
        {
          method: 'saveFile',
          input: {
            suggestedName: 'a.png',
            dataBase64: SAMPLE_PNG_BASE64,
            text: 'both',
          },
        },
        deps,
      ),
    ).rejects.toThrow(/exactly one of dataBase64 or text/)

    await expect(
      dispatchArtifactsRequest(
        { method: 'saveFile', input: { suggestedName: 'a.png' } },
        deps,
      ),
    ).rejects.toThrow(/exactly one of dataBase64 or text/)

    await expect(
      dispatchArtifactsRequest(
        {
          method: 'saveFile',
          input: { suggestedName: 'a.png', dataBase64: 'not!valid!base64' },
        },
        deps,
      ),
    ).rejects.toThrow(/not valid base64/)

    await expect(
      dispatchArtifactsRequest(
        { method: 'saveFile', input: { suggestedName: 'a.svg', text: '' } },
        deps,
      ),
    ).rejects.toThrow(/non-empty/)

    await expect(
      dispatchArtifactsRequest(
        {
          method: 'saveFile',
          input: {
            suggestedName: 'huge.txt',
            text: 'a'.repeat(ARTIFACT_MAX_BYTES + 1),
          },
        },
        deps,
      ),
    ).rejects.toThrow(/exceeds/)

    await expect(
      dispatchArtifactsRequest(
        {
          method: 'saveFile',
          input: {
            suggestedName: 'huge.png',
            dataBase64: 'A'.repeat(
              Math.ceil(((ARTIFACT_MAX_BYTES + 10) * 4) / 3),
            ),
          },
        },
        deps,
      ),
    ).rejects.toThrow(/exceeds/)

    await expect(
      dispatchArtifactsRequest(
        {
          method: 'saveFile',
          input: {
            suggestedName: 'x.bin',
            text: 'hi',
            mime: 'application/x-shockwave-flash',
          },
        },
        deps,
      ),
    ).rejects.toThrow(/allowed artifact MIME/)
  })

  test('copyImage validates PNG signature, size limits, base64 syntax, and token access', async () => {
    const registry = createArtifactRegistry()
    disposables.push(() => registry.dispose())

    const imgHandle = registry.register({
      scope: 's:copy',
      source: {
        kind: 'workspace',
        target: { kind: 'herdr', address: 'local-1' },
        path: 'assets/preview.png',
      },
    })
    const mcpHandle = registry.registerMcpApp({
      scope: 's:copy',
      source: {
        kind: 'mcp-app',
        server: 'analytics',
        tool: 'chart',
        resourceUri: 'ui://analytics/chart',
      },
      html: '<html></html>',
      csp: {},
    })

    const copied: ResolvedArtifactCopyImageInput[] = []
    const deps = {
      registry,
      copyImage: (input: ResolvedArtifactCopyImageInput) => {
        copied.push(input)
        return true
      },
    }

    // Valid PNG base64 succeeds
    expect(
      await dispatchArtifactsRequest(
        { method: 'copyImage', input: { pngBase64: SAMPLE_PNG_BASE64 } },
        deps,
      ),
    ).toBe(true)
    expect(copied[0]?.kind).toBe('png')

    // Valid workspace token succeeds
    expect(
      await dispatchArtifactsRequest(
        { method: 'copyImage', input: { token: imgHandle.token } },
        deps,
      ),
    ).toBe(true)
    expect(copied[1]).toEqual({ kind: 'token', token: imgHandle.token })

    // Rejects non-PNG bytes, invalid base64, empty, oversized, unknown token, and mcp-app
    await expect(
      dispatchArtifactsRequest(
        {
          method: 'copyImage',
          input: {
            pngBase64: Buffer.from('not a png file').toString('base64'),
          },
        },
        deps,
      ),
    ).rejects.toThrow(/valid PNG/)

    await expect(
      dispatchArtifactsRequest(
        { method: 'copyImage', input: { pngBase64: '$$$' } },
        deps,
      ),
    ).rejects.toThrow(/not valid base64/)

    await expect(
      dispatchArtifactsRequest(
        { method: 'copyImage', input: { pngBase64: '' } },
        deps,
      ),
    ).rejects.toThrow(/must not be empty/)

    await expect(
      dispatchArtifactsRequest(
        {
          method: 'copyImage',
          input: {
            pngBase64: 'A'.repeat(
              Math.ceil(((ARTIFACT_MAX_BYTES + 12) * 4) / 3),
            ),
          },
        },
        deps,
      ),
    ).rejects.toThrow(/exceeds/)

    await expect(
      dispatchArtifactsRequest(
        { method: 'copyImage', input: { token: mcpHandle.token } },
        deps,
      ),
    ).rejects.toThrow(/MCP App/)

    await expect(
      dispatchArtifactsRequest(
        { method: 'copyImage', input: { token: '0'.repeat(32) } },
        deps,
      ),
    ).rejects.toThrow(/Unknown artifact token/)

    await expect(
      dispatchArtifactsRequest(
        {
          method: 'copyImage',
          input: { token: imgHandle.token, pngBase64: SAMPLE_PNG_BASE64 },
        },
        deps,
      ),
    ).rejects.toThrow(/cannot combine token/)
  })

  test('readText returns full untruncated >512 KiB SVG text and rejects binary, mcp-app, and unknown tokens', async () => {
    const workspaceDir = realpathSync(
      mkdtempSync(join(tmpdir(), 'vela-svg-rt-')),
    )
    disposables.push(() =>
      rmSync(workspaceDir, { recursive: true, force: true }),
    )

    // > 512 KiB valid workspace SVG (above workspaceInspector.readFile's 512 KiB preview cap, well under 8 MiB).
    const filler = `<!-- ${'x'.repeat(1024)} -->\n`.repeat(560)
    const largeSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 600">\n${filler}<rect width="1200" height="600"/></svg>`
    expect(Buffer.byteLength(largeSvg, 'utf8')).toBeGreaterThan(512 * 1024)
    writeFileSync(join(workspaceDir, 'large.svg'), largeSvg, 'utf8')
    writeFileSync(
      join(workspaceDir, 'shot.png'),
      Buffer.from(SAMPLE_PNG_BASE64, 'base64'),
    )

    const registry = createArtifactRegistry()
    disposables.push(() => registry.dispose())
    const proxy = createArtifactWorkspaceProxy(
      makeLocalWorkspaceResolverDeps(workspaceDir, 'local-1'),
    )

    const largeSvgHandle = registry.register({
      scope: 's:readtext',
      source: {
        kind: 'workspace',
        target: { kind: 'herdr', address: 'local-1' },
        path: 'large.svg',
      },
    })
    const pngHandle = registry.register({
      scope: 's:readtext',
      source: {
        kind: 'workspace',
        target: { kind: 'herdr', address: 'local-1' },
        path: 'shot.png',
      },
    })
    const mcpHandle = registry.registerMcpApp({
      scope: 's:readtext',
      source: {
        kind: 'mcp-app',
        server: 'analytics',
        tool: 'chart',
        resourceUri: 'ui://analytics/chart',
      },
      html: '<html></html>',
      csp: {},
    })

    const deps = {
      registry,
      readText: async (token: string) => {
        const entry = registry.peek(token)
        if (entry?.mode !== 'workspace') {
          throw new Error('Unexpected entry')
        }
        const asset = await proxy.readAsset(entry.target, entry.entryPath, {
          mimeOverride: entry.mimeOverride,
        })
        return Buffer.from(
          asset.bytes.buffer,
          asset.bytes.byteOffset,
          asset.bytes.byteLength,
        ).toString('utf8')
      },
    }

    const fullText = (await dispatchArtifactsRequest(
      { method: 'readText', token: largeSvgHandle.token },
      deps,
    )) as string
    expect(fullText.length).toBe(largeSvg.length)
    expect(fullText.endsWith('</svg>')).toBe(true)
    expect(normalizeSvgForExport(fullText).width).toBe(1200)

    expect(isTextReadableArtifactMime('image/svg+xml')).toBe(true)
    expect(isTextReadableArtifactMime('text/plain; charset=utf-8')).toBe(true)
    expect(isTextReadableArtifactMime('image/png')).toBe(false)
    expect(isTextReadableArtifactMime('application/pdf')).toBe(false)

    await expect(
      dispatchArtifactsRequest(
        { method: 'readText', token: pngHandle.token },
        deps,
      ),
    ).rejects.toThrow(/not readable as text/)

    await expect(
      dispatchArtifactsRequest(
        { method: 'readText', token: mcpHandle.token },
        deps,
      ),
    ).rejects.toThrow(/MCP App/)

    await expect(
      dispatchArtifactsRequest(
        { method: 'readText', token: '0'.repeat(32) },
        deps,
      ),
    ).rejects.toThrow(/Unknown artifact token/)
  })
})
