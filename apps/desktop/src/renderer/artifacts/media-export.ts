/**
 * SVG / raster image export, 2x PNG rasterization, and CSP-compliant
 * interactive Mermaid pop-out HTML assembly.
 *
 * Uses `data:image/svg+xml;base64,...` rather than `blob:` URLs so SVG-to-PNG
 * rasterization works cleanly under Desktop's strict `img-src 'self' data: vela-artifact:`
 * CSP without tainting the offscreen `<canvas>`.
 */

import type { ArtifactBridge } from '../../shared/artifacts.ts'
import { parseSvgIntrinsicSize } from '../components/pan-zoom-math.ts'
import { renderMermaidSvg, sanitizeMermaidSvg } from './mermaid-renderer.ts'
import type { VelaThemeSnapshot } from './theme-sync.ts'

const MAX_EXPORT_CANVAS_DIM = 8192
const DEFAULT_SVG_WIDTH = 800
const DEFAULT_SVG_HEIGHT = 600
const DATA_URL_BASE64_RE =
  /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)(?:;[^,]*)?;base64,([A-Za-z0-9+/=\s]+)$/i

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  const chunk = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function sanitizeCssValue(value: string | undefined, fallback: string): string {
  if (!value) return fallback
  const trimmed = value.trim()
  if (!trimmed || /[{}<>;"\\]/.test(trimmed)) return fallback
  return trimmed
}

function sanitizeCssFontStack(
  value: string | undefined,
  fallback: string,
): string {
  if (!value) return fallback
  const trimmed = value.trim()
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control characters in embedded CSS font stacks
  if (!trimmed || /[{}<>;\\\x00-\x1f\x7f]/.test(trimmed)) return fallback
  if (/(?:url|expression)\s*\(|@import/i.test(trimmed)) return fallback
  const doubleQuotes = (trimmed.match(/"/g) ?? []).length
  const singleQuotes = (trimmed.match(/'/g) ?? []).length
  if (doubleQuotes % 2 !== 0 || singleQuotes % 2 !== 0) return fallback
  return trimmed
}

/**
 * Strips leading UTF-8 BOM, XML declarations/PIs, `<!DOCTYPE ...>`, and
 * leading XML comments so real-world SVGs from Illustrator/Inkscape/Figma/Graphviz
 * start cleanly at `<svg` before sanitization.
 */
function stripLeadingSvgProlog(raw: string): string {
  let rest = raw.replace(/^\uFEFF/, '').trimStart()
  while (rest.length > 0) {
    if (rest.startsWith('<!--')) {
      const end = rest.indexOf('-->', 4)
      if (end < 0) break
      rest = rest.slice(end + 3).trimStart()
      continue
    }
    if (rest.startsWith('<?')) {
      const end = rest.indexOf('?>', 2)
      if (end < 0) break
      rest = rest.slice(end + 2).trimStart()
      continue
    }
    if (/^<!doctype\b/i.test(rest)) {
      let i = 9
      let inSubset = false
      let quote: string | null = null
      while (i < rest.length) {
        const ch = rest[i]!
        if (quote) {
          if (ch === quote) quote = null
        } else if (ch === '"' || ch === "'") {
          quote = ch
        } else if (ch === '[') {
          inSubset = true
        } else if (ch === ']') {
          inSubset = false
        } else if (ch === '>' && !inSubset) {
          i += 1
          break
        }
        i += 1
      }
      rest = rest.slice(i).trimStart()
      continue
    }
    break
  }
  return rest
}

/**
 * Clamps a user/alt-text filename candidate cleanly inside the IPC filename length
 * limit (`<= 120` chars) while preserving readable basename text.
 */
export function clampSuggestedFilename(
  raw: string | undefined,
  fallback = 'image',
): string {
  const base = (raw ?? '').replaceAll('\\', '/').split('/').at(-1) ?? ''
  const cleaned = base
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip control chars before clamping suggested filename
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
    .trim()
  return cleaned || fallback
}

/**
 * Produces a clean filename stem from an artifact title or path for `.svg`/`.png` export.
 */
export function suggestedExportStem(
  title: string | undefined,
  fallback = 'diagram',
): string {
  const base = (title ?? '').replaceAll('\\', '/').split('/').at(-1) ?? ''
  const noExt = base.replace(/\.[a-z0-9]{1,8}$/i, '')
  const cleaned = noExt
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff._-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
  return cleaned || fallback
}

/** Parses a `data:<mime>;base64,<payload>` URL into its MIME essence and clean base64 string. */
export function parseDataUrlBase64(
  url: string,
): { mime: string; base64: string } | null {
  const match = DATA_URL_BASE64_RE.exec(url.trim())
  if (!match) return null
  const mime = match[1]!.toLowerCase()
  const base64 = match[2]!.replace(/\s+/g, '')
  if (!base64) return null
  return { mime, base64 }
}

/**
 * Sanitizes an SVG string and guarantees an explicit `xmlns`, `width`, `height`,
 * and `viewBox` on the root `<svg>` element so standalone exports and Chromium
 * `<img>` rasterization always preserve crisp natural dimensions.
 */
export function normalizeSvgForExport(
  svgMarkup: string,
  options: { allowRasterImageDataUrls?: boolean } = {},
): {
  svg: string
  width: number
  height: number
} {
  const stripped = stripLeadingSvgProlog(svgMarkup)
  const sanitized = sanitizeMermaidSvg(stripped, {
    allowRasterImageDataUrls: options.allowRasterImageDataUrls ?? true,
  })
  const parsed = parseSvgIntrinsicSize(sanitized)
  const width = Math.max(1, Math.ceil(parsed?.width ?? DEFAULT_SVG_WIDTH))
  const height = Math.max(1, Math.ceil(parsed?.height ?? DEFAULT_SVG_HEIGHT))

  const normalized = sanitized.replace(
    /<svg\b([^>]*)>/i,
    (_full, rawAttrs: string) => {
      let attrs = rawAttrs
        .replace(/\s+width\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
        .replace(/\s+height\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      if (!/(?:^|\s)xmlns\s*=/i.test(attrs)) {
        attrs += ' xmlns="http://www.w3.org/2000/svg"'
      }
      if (!/(?:^|\s)viewBox\s*=/i.test(attrs)) {
        attrs += ` viewBox="0 0 ${width} ${height}"`
      }
      return `<svg${attrs} width="${width}" height="${height}">`
    },
  )

  return { svg: normalized, width, height }
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.decoding = 'async'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('Could not decode image for export'))
    img.src = src
  })
}

function clampCanvasDimensions(
  width: number,
  height: number,
  scale: number,
): { width: number; height: number } {
  const scaledW = Math.max(1, Math.round(width * scale))
  const scaledH = Math.max(1, Math.round(height * scale))
  const largest = Math.max(scaledW, scaledH)
  if (largest <= MAX_EXPORT_CANVAS_DIM) {
    return { width: scaledW, height: scaledH }
  }
  const ratio = MAX_EXPORT_CANVAS_DIM / largest
  return {
    width: Math.max(1, Math.floor(scaledW * ratio)),
    height: Math.max(1, Math.floor(scaledH * ratio)),
  }
}

/**
 * Rasterizes sanitized SVG markup to a high-DPI PNG base64 string (default `2x`,
 * clamped to `8192px` max edge so massive diagrams never exhaust GPU memory).
 */
export async function rasterizeSvgToPngBase64(
  svgMarkup: string,
  options: { scale?: number; backgroundColor?: string } = {},
): Promise<string> {
  const scale =
    options.scale && Number.isFinite(options.scale) && options.scale > 0
      ? options.scale
      : 2
  const { svg, width, height } = normalizeSvgForExport(svgMarkup)
  const target = clampCanvasDimensions(width, height, scale)
  const dataUrl = `data:image/svg+xml;base64,${utf8ToBase64(svg)}`
  const img = await loadImageElement(dataUrl)

  const canvas = document.createElement('canvas')
  canvas.width = target.width
  canvas.height = target.height
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    throw new Error('2D canvas context is unavailable for PNG export')
  }
  if (options.backgroundColor) {
    ctx.fillStyle = options.backgroundColor
    ctx.fillRect(0, 0, target.width, target.height)
  }
  ctx.drawImage(img, 0, 0, target.width, target.height)
  const pngDataUrl = canvas.toDataURL('image/png')
  const parsed = parseDataUrlBase64(pngDataUrl)
  if (!parsed) {
    throw new Error('Could not encode PNG export data')
  }
  return parsed.base64
}

/**
 * Converts a same-origin or `data:` image URL into a PNG base64 string suitable
 * for `window.vela.artifacts.copyImage({ pngBase64 })`.
 */
export async function rasterizeImageUrlToPngBase64(
  url: string,
): Promise<string> {
  const direct = parseDataUrlBase64(url)
  if (direct && direct.mime === 'image/png') {
    return direct.base64
  }
  const img = await loadImageElement(url)
  const w = img.naturalWidth || img.width
  const h = img.naturalHeight || img.height
  if (w <= 0 || h <= 0) {
    throw new Error('Image has empty dimensions')
  }
  const target = clampCanvasDimensions(w, h, 1)
  const canvas = document.createElement('canvas')
  canvas.width = target.width
  canvas.height = target.height
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    throw new Error('2D canvas context is unavailable for image copy')
  }
  ctx.drawImage(img, 0, 0, target.width, target.height)
  const pngDataUrl = canvas.toDataURL('image/png')
  const parsed = parseDataUrlBase64(pngDataUrl)
  if (!parsed) {
    throw new Error('Could not encode PNG clipboard image')
  }
  return parsed.base64
}

export type MermaidPopoutLabels = {
  fit: string
  actualSize: string
  zoomIn: string
  zoomOut: string
}

/**
 * Registers a transient inline HTML artifact, opens it in an isolated pop-out
 * window (which clones its own owned token), and unconditionally revokes the
 * transient token inside `finally`.
 */
export async function openTransientHtmlPopout(options: {
  bridge: Pick<ArtifactBridge, 'register' | 'openPopout' | 'revoke'>
  scope: string
  messageId: string
  title: string
  html: string
}): Promise<boolean> {
  const created = await options.bridge.register({
    scope: options.scope,
    title: options.title,
    source: {
      kind: 'inline',
      messageId: options.messageId,
      blockIndex: 0,
      language: 'html',
    },
    content: options.html,
  })
  try {
    return await options.bridge.openPopout(created.token, options.title)
  } finally {
    void options.bridge.revoke(created.token).catch(() => {})
  }
}

/** Reads sanitized base Paper & Ink CSS values for standalone pop-out HTML documents. */
export function readPopoutThemeColors(theme: VelaThemeSnapshot) {
  const t = theme.tokens
  const isDark = theme.appearance === 'dark'
  return {
    isDark,
    paper: sanitizeCssValue(t['--vela-paper'], isDark ? '#16201e' : '#ffffff'),
    ink: sanitizeCssValue(t['--vela-ink'], isDark ? '#f2f1eb' : '#122f30'),
    muted: sanitizeCssValue(t['--vela-muted'], isDark ? '#9eb0aa' : '#4e6260'),
    teal: sanitizeCssValue(t['--vela-teal'], isDark ? '#8fd0ca' : '#2b6369'),
    edge: sanitizeCssValue(
      t['--vela-paper-edge'],
      isDark ? 'rgba(230,242,236,0.14)' : 'rgba(18,47,48,0.14)',
    ),
    line: sanitizeCssValue(
      t['--vela-line'],
      isDark ? 'rgba(230,242,236,0.12)' : 'rgba(18,47,48,0.12)',
    ),
    selected: sanitizeCssValue(
      t['--vela-nav-selected'],
      isDark ? '#1c312b' : '#d6efe0',
    ),
    onSelected: sanitizeCssValue(
      t['--vela-on-nav-selected'],
      isDark ? '#d7f6e2' : '#0f3331',
    ),
    fillQuiet: sanitizeCssValue(
      t['--vela-fill-quiet'],
      isDark ? 'rgba(230,242,236,0.08)' : 'rgba(18,47,48,0.06)',
    ),
    codeBg: sanitizeCssValue(
      t['--vela-code-bg'],
      isDark ? '#0c1312' : '#f4f6f5',
    ),
    codeHead: sanitizeCssValue(
      t['--vela-code-head'],
      isDark ? '#131d1b' : '#ecf0ed',
    ),
    sans: sanitizeCssFontStack(
      t['--vela-family-sans'],
      '-apple-system, BlinkMacSystemFont, sans-serif',
    ),
    mono: sanitizeCssFontStack(
      t['--vela-family-mono'],
      'ui-monospace, monospace',
    ),
  }
}

/**
 * Renders a Mermaid diagram into a CSP-safe interactive HTML document,
 * registers a transient inline token, pops it out into an isolated window
 * (which clones its own owned token), and immediately revokes the transient token.
 */
export async function openMermaidPopout(options: {
  bridge: Pick<ArtifactBridge, 'register' | 'openPopout' | 'revoke'>
  scope: string
  artifactId: string
  title: string
  source: string
  theme: VelaThemeSnapshot
  labels?: Partial<MermaidPopoutLabels>
}): Promise<boolean> {
  const rendered = await renderMermaidSvg(options.source, options.theme)
  const html = buildMermaidPopoutHtml(
    rendered.svg,
    options.theme,
    options.title,
    options.labels,
  )
  return openTransientHtmlPopout({
    bridge: options.bridge,
    scope: options.scope,
    messageId: `mermaid-popout:${options.artifactId.slice(0, 180)}`,
    title: options.title,
    html,
  })
}

/**
 * Builds a self-contained, zero-network HTML document for Mermaid pop-out windows
 * compliant with `vela-artifact://` strict CSP (`script-src 'self' 'unsafe-inline' blob:`).
 */
export function buildMermaidPopoutHtml(
  svgMarkup: string,
  theme: VelaThemeSnapshot,
  title: string,
  labels?: Partial<MermaidPopoutLabels>,
): string {
  const { svg, width, height } = normalizeSvgForExport(svgMarkup, {
    allowRasterImageDataUrls: false,
  })
  const safeTitle = escapeHtml(title.trim() || 'Diagram')
  const {
    isDark,
    paper,
    ink,
    muted,
    edge,
    selected,
    onSelected,
    fillQuiet: hoverBg,
    sans,
    mono,
  } = readPopoutThemeColors(theme)

  const fitLabel = escapeHtml(labels?.fit || 'Fit')
  const actualLabel = escapeHtml(labels?.actualSize || '1:1')
  const zoomInLabel = escapeHtml(labels?.zoomIn || 'Zoom in')
  const zoomOutLabel = escapeHtml(labels?.zoomOut || 'Zoom out')

  return `<!doctype html>
<html lang="en" data-theme="${isDark ? 'dark' : 'light'}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle}</title>
  <style>
    :root {
      color-scheme: ${isDark ? 'dark' : 'light'};
      --p-bg: ${paper};
      --p-ink: ${ink};
      --p-muted: ${muted};
      --p-edge: ${edge};
      --p-sel: ${selected};
      --p-on-sel: ${onSelected};
      --p-hover: ${hoverBg};
      --p-sans: ${sans};
      --p-mono: ${mono};
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: var(--p-bg);
      color: var(--p-ink);
      font-family: var(--p-sans);
      user-select: none;
    }
    #stage {
      position: relative;
      width: 100%;
      height: 100%;
      overflow: hidden;
      cursor: grab;
      touch-action: none;
    }
    #stage.dragging { cursor: grabbing; }
    #content {
      position: absolute;
      top: 0;
      left: 0;
      transform-origin: 0 0;
      will-change: transform;
    }
    #content > svg {
      display: block;
      max-width: none !important;
      width: ${width}px;
      height: ${height}px;
    }
    #hud {
      position: fixed;
      right: 12px;
      bottom: 12px;
      display: inline-flex;
      align-items: center;
      gap: 2px;
      padding: 2px;
      border-radius: 8px;
      border: 1px solid var(--p-edge);
      background: color-mix(in srgb, var(--p-bg) 92%, transparent);
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12);
      backdrop-filter: blur(8px);
      z-index: 10;
    }
    #hud button {
      height: 24px;
      min-width: 24px;
      padding: 0 7px;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--p-muted);
      font: 500 11px/1 var(--p-sans);
      cursor: default;
    }
    #hud button:hover { background: var(--p-hover); color: var(--p-ink); }
    #hud button.active { background: var(--p-sel); color: var(--p-on-sel); }
    #hud button.mono { font-family: var(--p-mono); font-variant-numeric: tabular-nums; }
  </style>
</head>
<body>
  <div id="stage" tabindex="0">
    <div id="content">${svg}</div>
  </div>
  <div id="hud" role="toolbar">
    <button id="btn-out" type="button" aria-label="${zoomOutLabel}" title="${zoomOutLabel}">&minus;</button>
    <button id="btn-pct" type="button" class="mono">100%</button>
    <button id="btn-in" type="button" aria-label="${zoomInLabel}" title="${zoomInLabel}">+</button>
    <button id="btn-fit" type="button">${fitLabel}</button>
    <button id="btn-actual" type="button" class="mono">${actualLabel}</button>
  </div>
  <script>
    (function () {
      var MIN = 0.25, MAX = 8, STEP = 1.25, PAD = 32;
      var CW = ${width}, CH = ${height};
      var stage = document.getElementById('stage');
      var content = document.getElementById('content');
      var btnOut = document.getElementById('btn-out');
      var btnPct = document.getElementById('btn-pct');
      var btnIn = document.getElementById('btn-in');
      var btnFit = document.getElementById('btn-fit');
      var btnActual = document.getElementById('btn-actual');
      var state = { scale: 1, tx: 0, ty: 0 };
      var touched = false;
      var drag = null;

      function clamp(s) { return Math.min(MAX, Math.max(MIN, s)); }
      function fitScale() {
        var vw = Math.max(1, stage.clientWidth - PAD * 2);
        var vh = Math.max(1, stage.clientHeight - PAD * 2);
        return clamp(Math.min(vw / CW, vh / CH, 1));
      }
      function centerAt(s) {
        s = clamp(s);
        state.scale = s;
        state.tx = (stage.clientWidth - CW * s) / 2;
        state.ty = (stage.clientHeight - CH * s) / 2;
        render();
      }
      function zoomAt(nextScale, ax, ay) {
        var s = clamp(nextScale);
        var ratio = s / state.scale;
        state.tx = ax - (ax - state.tx) * ratio;
        state.ty = ay - (ay - state.ty) * ratio;
        state.scale = s;
        render();
      }
      function render() {
        content.style.transform = 'translate3d(' + state.tx + 'px,' + state.ty + 'px,0) scale(' + state.scale + ')';
        btnPct.textContent = Math.round(state.scale * 100) + '%';
        var fs = fitScale();
        var atFit = Math.abs(state.scale - fs) <= 0.02;
        var atOne = Math.abs(state.scale - 1) <= 0.02;
        btnFit.className = atFit ? 'active' : '';
        btnActual.className = atOne && !atFit ? 'mono active' : 'mono';
      }

      centerAt(fitScale());
      window.addEventListener('resize', function () {
        if (!touched) centerAt(fitScale());
      });

      stage.addEventListener('wheel', function (e) {
        e.preventDefault();
        touched = true;
        if (e.ctrlKey || e.metaKey) {
          var r = stage.getBoundingClientRect();
          var d = Math.max(-120, Math.min(120, e.deltaY));
          var sens = Math.abs(e.deltaY) < 40 ? 0.01 : 0.003;
          zoomAt(state.scale * Math.exp(-d * sens), e.clientX - r.left, e.clientY - r.top);
        } else {
          state.tx -= e.deltaX;
          state.ty -= e.deltaY;
          render();
        }
      }, { passive: false });

      stage.addEventListener('pointerdown', function (e) {
        if (e.button !== 0) return;
        stage.setPointerCapture(e.pointerId);
        drag = { id: e.pointerId, x: e.clientX, y: e.clientY, tx: state.tx, ty: state.ty };
        stage.classList.add('dragging');
      });
      stage.addEventListener('pointermove', function (e) {
        if (!drag || drag.id !== e.pointerId) return;
        touched = true;
        state.tx = drag.tx + (e.clientX - drag.x);
        state.ty = drag.ty + (e.clientY - drag.y);
        render();
      });
      function stopDrag(e) {
        if (!drag || drag.id !== e.pointerId) return;
        drag = null;
        stage.classList.remove('dragging');
      }
      stage.addEventListener('pointerup', stopDrag);
      stage.addEventListener('pointercancel', stopDrag);

      stage.addEventListener('dblclick', function (e) {
        var r = stage.getBoundingClientRect();
        var ax = e.clientX - r.left, ay = e.clientY - r.top;
        var fs = fitScale();
        touched = true;
        if (fs < 0.98) {
          if (Math.abs(state.scale - fs) <= 0.02) zoomAt(1, ax, ay);
          else centerAt(fs);
        } else {
          if (Math.abs(state.scale - 1) <= 0.02) zoomAt(2, ax, ay);
          else centerAt(1);
        }
      });

      window.addEventListener('keydown', function (e) {
        var cx = stage.clientWidth / 2, cy = stage.clientHeight / 2;
        if (e.key === '+' || e.key === '=') { e.preventDefault(); touched = true; zoomAt(state.scale * STEP, cx, cy); }
        else if (e.key === '-' || e.key === '_') { e.preventDefault(); touched = true; zoomAt(state.scale / STEP, cx, cy); }
        else if (e.key === '0') { e.preventDefault(); touched = false; centerAt(fitScale()); }
        else if (e.key === '1') { e.preventDefault(); touched = true; centerAt(1); }
      });

      btnIn.addEventListener('click', function () { touched = true; zoomAt(state.scale * STEP, stage.clientWidth / 2, stage.clientHeight / 2); });
      btnOut.addEventListener('click', function () { touched = true; zoomAt(state.scale / STEP, stage.clientWidth / 2, stage.clientHeight / 2); });
      btnFit.addEventListener('click', function () { touched = false; centerAt(fitScale()); });
      btnActual.addEventListener('click', function () { touched = true; centerAt(1); });
      btnPct.addEventListener('click', function () {
        var fs = fitScale();
        if (Math.abs(state.scale - fs) <= 0.02 && fs < 0.99) { touched = true; centerAt(1); }
        else { touched = false; centerAt(fs); }
      });
    })();
  </script>
</body>
</html>`
}
