/**
 * Zero-script, self-contained HTML sanitization and Paper & Ink pop-out builder
 * for rendered Markdown artifacts (preserving safe semantic markup and inline
 * Mermaid SVGs while stripping scripts, frames, event handlers, and unsafe URLs).
 */

import type { ArtifactBridge } from '../../shared/artifacts.ts'
import {
  escapeHtml,
  openTransientHtmlPopout,
  readPopoutThemeColors,
} from './media-export.ts'
import { isSafeSvgHref } from './mermaid-renderer.ts'
import type { VelaThemeSnapshot } from './theme-sync.ts'

const UNSAFE_CSS_RE =
  /expression\s*\(|url\s*\(|@import|javascript:|vbscript:|-moz-binding|behavior\s*:/i
const SAFE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[a-z0-9+/=]+$/i

const wordSet = (words: string): ReadonlySet<string> =>
  new Set(words.trim().split(/\s+/))

const DROP_SUBTREE_TAGS = wordSet(
  'script iframe object embed applet link meta base noscript template form input textarea select button foreignobject animate set animatemotion animatetransform audio video source portal canvas math',
)

const ALLOWED_HTML_TAGS = wordSet(
  'h1 h2 h3 h4 h5 h6 p br hr div span section article blockquote pre code ul ol li dl dt dd table thead tbody tfoot tr th td caption a strong b em i u s del ins mark small sub sup abbr kbd samp var q cite figure figcaption details summary img',
)

const VOID_HTML_TAGS = wordSet('br hr img')

const ALLOWED_SVG_TAGS = wordSet(
  'svg g path rect circle ellipse line polyline polygon text tspan defs marker clippath lineargradient radialgradient stop pattern mask symbol use title desc switch style a',
)

const SVG_CANONICAL_TAG_MAP: Readonly<Record<string, string>> = {
  clippath: 'clipPath',
  lineargradient: 'linearGradient',
  radialgradient: 'radialGradient',
}

const SVG_CANONICAL_ATTR_MAP: Readonly<Record<string, string>> = {
  viewbox: 'viewBox',
  preserveaspectratio: 'preserveAspectRatio',
  markerwidth: 'markerWidth',
  markerheight: 'markerHeight',
  markerunits: 'markerUnits',
  refx: 'refX',
  refy: 'refY',
  gradientunits: 'gradientUnits',
  gradienttransform: 'gradientTransform',
  patternunits: 'patternUnits',
  patterntransform: 'patternTransform',
  clippathunits: 'clipPathUnits',
  maskunits: 'maskUnits',
  textlength: 'textLength',
  pathlength: 'pathLength',
  spreadmethod: 'spreadMethod',
}

const SAFE_HTML_ATTRS = wordSet(
  'alt title colspan rowspan scope align start reversed open id dir lang aria-label aria-hidden role width height class',
)

const SAFE_SVG_ATTRS = wordSet(
  'xmlns viewbox preserveaspectratio width height x y x1 y1 x2 y2 cx cy r rx ry dx dy fx fy fr d points fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit opacity transform text-anchor dominant-baseline alignment-baseline font-family font-size font-weight font-style letter-spacing marker-start marker-mid marker-end markerwidth markerheight markerunits refx refy orient clip-path clip-rule clippathunits mask maskunits offset stop-color stop-opacity gradientunits gradienttransform patternunits patterntransform spreadmethod textlength pathlength paint-order vector-effect shape-rendering color display visibility overflow id class role aria-label aria-hidden aria-roledescription data-mermaid-version',
)

function isSafeImgSrc(rawValue: string): boolean {
  const normalized = rawValue
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII control/whitespace before scheme validation
    .replace(/[\x00-\x20\x7f]+/g, '')
    .trim()
  if (!normalized) return false
  return SAFE_DATA_IMAGE_RE.test(normalized) || /^https?:\/\//i.test(normalized)
}

function isSafeInlineSvgCss(css: string): boolean {
  return !UNSAFE_CSS_RE.test(css) && !css.includes('<') && !css.includes('>')
}

type RawAttr = { name: string; value: string }

function sanitizeAllowedAttrs(
  tag: string,
  attrs: readonly RawAttr[],
  inSvg: boolean,
): string {
  const kept: string[] = []
  let hasHtmlHref = false

  for (const attr of attrs) {
    const name = attr.name.toLowerCase()
    const value = attr.value
    if (!name || name.startsWith('on')) continue
    if (
      name === 'srcdoc' ||
      name === 'formaction' ||
      name === 'action' ||
      name === 'xlink:actuate'
    ) {
      continue
    }

    if (name === 'href' || (inSvg && name === 'xlink:href')) {
      const targetTag = inSvg ? tag : 'a'
      if (
        (inSvg ? tag === 'a' || tag === 'use' : tag === 'a') &&
        isSafeSvgHref(value, targetTag)
      ) {
        const outName = name === 'xlink:href' ? 'href' : name
        kept.push(`${outName}="${escapeHtml(value.trim())}"`)
        if (!inSvg) hasHtmlHref = true
      }
      continue
    }

    if (name === 'src') {
      if (!inSvg && tag === 'img' && isSafeImgSrc(value)) {
        kept.push(`src="${escapeHtml(value.trim())}"`)
      }
      continue
    }

    if (name === 'style') {
      const trimmed = value.trim()
      if (trimmed && !UNSAFE_CSS_RE.test(trimmed)) {
        kept.push(`style="${escapeHtml(trimmed)}"`)
      }
      continue
    }

    if (inSvg) {
      if (SAFE_SVG_ATTRS.has(name)) {
        const canonical = SVG_CANONICAL_ATTR_MAP[name] ?? name
        kept.push(`${canonical}="${escapeHtml(value)}"`)
      }
    } else if (SAFE_HTML_ATTRS.has(name)) {
      kept.push(`${name}="${escapeHtml(value)}"`)
    }
  }

  if (!inSvg && tag === 'a' && hasHtmlHref) {
    kept.push('rel="noopener noreferrer"')
  }
  return kept.length > 0 ? ` ${kept.join(' ')}` : ''
}

function serializeDomNode(node: Node, inSvg: boolean): string {
  if (node.nodeType === 3) {
    return escapeHtml(node.nodeValue ?? '')
  }
  if (node.nodeType !== 1) return ''

  const el = node as Element
  const tag = el.localName.toLowerCase()
  const isSvgNode =
    inSvg || el.namespaceURI === 'http://www.w3.org/2000/svg' || tag === 'svg'

  if (DROP_SUBTREE_TAGS.has(tag)) return ''
  if (tag === 'style') {
    if (!inSvg) return ''
    const css = el.textContent ?? ''
    return isSafeInlineSvgCss(css) ? `<style>${css}</style>` : ''
  }

  const rawAttrs: RawAttr[] = Array.from(el.attributes, (a) => ({
    name: a.name,
    value: a.value,
  }))

  if (isSvgNode) {
    if (!ALLOWED_SVG_TAGS.has(tag)) return ''
    const outTag = SVG_CANONICAL_TAG_MAP[tag] ?? tag
    const attrs = sanitizeAllowedAttrs(tag, rawAttrs, true)
    let inner = ''
    for (const child of Array.from(el.childNodes)) {
      inner += serializeDomNode(child, true)
    }
    return `<${outTag}${attrs}>${inner}</${outTag}>`
  }

  if (!ALLOWED_HTML_TAGS.has(tag)) {
    let inner = ''
    for (const child of Array.from(el.childNodes)) {
      inner += serializeDomNode(child, false)
    }
    return inner
  }

  const attrs = sanitizeAllowedAttrs(tag, rawAttrs, false)
  if (VOID_HTML_TAGS.has(tag)) {
    return `<${tag}${attrs} />`
  }
  let inner = ''
  for (const child of Array.from(el.childNodes)) {
    inner += serializeDomNode(child, false)
  }
  return `<${tag}${attrs}>${inner}</${tag}>`
}

function isTagNameChar(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    ch === '-' ||
    ch === ':'
  )
}

function isAttrNameChar(ch: string): boolean {
  return isTagNameChar(ch) || ch === '_' || ch === '.'
}

function isAsciiSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f'
}

/**
 * Character-level state-machine sanitizer used when `DOMParser` is unavailable.
 * Every text byte is HTML-escaped and every kept tag/attribute is rebuilt from
 * the explicit allowlist, preventing nested-tag re-formation (`<<foo>script>`),
 * slash-delimited attributes (`<svg/onload=...>`, `<a/href="javascript:...">`),
 * and HTML-in-SVG breakout tags (`<svg><img/onerror=...></svg>`).
 */
export function sanitizeMarkdownPopoutHtmlString(rawHtml: string): string {
  const len = rawHtml.length
  let i = 0
  let out = ''
  let svgDepth = 0
  const dropStack: string[] = []
  let inSvgStyle = false
  let svgStyleBuf = ''

  const appendText = (text: string) => {
    if (dropStack.length > 0) return
    if (inSvgStyle) {
      svgStyleBuf += text
      return
    }
    out += text.replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  }

  while (i < len) {
    const lt = rawHtml.indexOf('<', i)
    if (lt < 0) {
      appendText(rawHtml.slice(i))
      break
    }
    if (lt > i) {
      appendText(rawHtml.slice(i, lt))
    }

    // HTML comments are discarded cleanly.
    if (rawHtml.startsWith('<!--', lt)) {
      const end = rawHtml.indexOf('-->', lt + 4)
      i = end >= 0 ? end + 3 : len
      continue
    }

    let pos = lt + 1
    let isClosing = false
    if (pos < len && rawHtml[pos] === '/') {
      isClosing = true
      pos += 1
    }

    const nameStart = pos
    if (pos < len && /[a-zA-Z]/.test(rawHtml[pos]!)) {
      pos += 1
      while (pos < len && isTagNameChar(rawHtml[pos]!)) pos += 1
    }

    // Not a valid tag opener (for example `<<foo>script>` or `a < b`): emit `<` as escaped text.
    if (
      pos === nameStart ||
      (pos < len &&
        !isAsciiSpace(rawHtml[pos]!) &&
        rawHtml[pos] !== '/' &&
        rawHtml[pos] !== '>')
    ) {
      appendText('<')
      i = lt + 1
      continue
    }

    const tag = rawHtml.slice(nameStart, pos).toLowerCase()
    const attrs: RawAttr[] = []
    let selfClosing = false
    let closedTag = false

    while (pos < len) {
      while (
        pos < len &&
        (isAsciiSpace(rawHtml[pos]!) || rawHtml[pos] === '/')
      ) {
        if (rawHtml[pos] === '/' && pos + 1 < len && rawHtml[pos + 1] === '>') {
          selfClosing = true
        }
        pos += 1
      }
      if (pos >= len) break
      if (rawHtml[pos] === '>') {
        pos += 1
        closedTag = true
        break
      }

      const attrStart = pos
      while (pos < len && isAttrNameChar(rawHtml[pos]!)) pos += 1
      if (pos === attrStart) {
        pos += 1
        continue
      }
      const attrName = rawHtml.slice(attrStart, pos)
      while (pos < len && isAsciiSpace(rawHtml[pos]!)) pos += 1

      let attrValue = ''
      if (pos < len && rawHtml[pos] === '=') {
        pos += 1
        while (pos < len && isAsciiSpace(rawHtml[pos]!)) pos += 1
        if (pos < len && (rawHtml[pos] === '"' || rawHtml[pos] === "'")) {
          const quote = rawHtml[pos]!
          pos += 1
          const valStart = pos
          while (pos < len && rawHtml[pos] !== quote) pos += 1
          attrValue = rawHtml.slice(valStart, pos)
          if (pos < len && rawHtml[pos] === quote) pos += 1
        } else {
          const valStart = pos
          while (
            pos < len &&
            !isAsciiSpace(rawHtml[pos]!) &&
            rawHtml[pos] !== '>' &&
            rawHtml[pos] !== '/'
          ) {
            pos += 1
          }
          attrValue = rawHtml.slice(valStart, pos)
        }
      }
      attrs.push({ name: attrName, value: attrValue })
    }

    if (!closedTag) {
      appendText('<')
      i = lt + 1
      continue
    }

    i = pos

    if (inSvgStyle) {
      if (isClosing && tag === 'style') {
        if (isSafeInlineSvgCss(svgStyleBuf)) {
          out += `<style>${svgStyleBuf}</style>`
        }
        inSvgStyle = false
        svgStyleBuf = ''
      }
      continue
    }

    if (dropStack.length > 0) {
      if (isClosing && dropStack.at(-1) === tag) {
        dropStack.pop()
      } else if (!isClosing && !selfClosing && dropStack.at(-1) === tag) {
        dropStack.push(tag)
      }
      continue
    }

    const inSvg = svgDepth > 0 || tag === 'svg'

    if (tag === 'style') {
      if (!isClosing && !selfClosing && svgDepth > 0) {
        inSvgStyle = true
        svgStyleBuf = ''
      } else if (!isClosing && !selfClosing) {
        dropStack.push('style')
      }
      continue
    }

    if (DROP_SUBTREE_TAGS.has(tag)) {
      if (!isClosing && !selfClosing) {
        dropStack.push(tag)
      }
      continue
    }

    if (inSvg) {
      if (!ALLOWED_SVG_TAGS.has(tag)) {
        // Drop HTML-in-SVG breakout tags (e.g. `<svg><img/onerror=...></svg>`) cleanly.
        continue
      }
      const outTag = SVG_CANONICAL_TAG_MAP[tag] ?? tag
      if (isClosing) {
        if (tag === 'svg' && svgDepth > 0) svgDepth -= 1
        out += `</${outTag}>`
      } else {
        const sanitizedAttrs = sanitizeAllowedAttrs(tag, attrs, true)
        if (tag === 'svg' && !selfClosing) svgDepth += 1
        out += selfClosing
          ? `<${outTag}${sanitizedAttrs} />`
          : `<${outTag}${sanitizedAttrs}>`
      }
      continue
    }

    if (!ALLOWED_HTML_TAGS.has(tag)) {
      continue
    }

    if (isClosing) {
      if (!VOID_HTML_TAGS.has(tag)) {
        out += `</${tag}>`
      }
    } else {
      const sanitizedAttrs = sanitizeAllowedAttrs(tag, attrs, false)
      out += VOID_HTML_TAGS.has(tag)
        ? `<${tag}${sanitizedAttrs} />`
        : `<${tag}${sanitizedAttrs}>`
    }
  }

  return out
}

/**
 * Strictly sanitizes rendered Markdown HTML for zero-script pop-out windows:
 * - Uses `DOMParser` + explicit element/attribute allowlist rebuild in browser/Electron
 * - Falls back to the allowlist state-machine tokenizer (`sanitizeMarkdownPopoutHtmlString`)
 *   in DOM-free Node/Bun environments
 * - Preserves safe semantic HTML and inline Mermaid `<svg>` blocks while stripping
 *   `<script>`, `<iframe>`, `on*` event attributes, HTML-in-SVG breakouts, and unsafe URLs
 */
export function sanitizeMarkdownPopoutHtmlFragment(rawHtml: string): string {
  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(rawHtml, 'text/html')
    let rebuilt = ''
    for (const child of Array.from(doc.body.childNodes)) {
      rebuilt += serializeDomNode(child, false)
    }
    return rebuilt
  }
  return sanitizeMarkdownPopoutHtmlString(rawHtml)
}

/** Clones a rendered Markdown DOM container, removes interactive app chrome, and sanitizes its HTML. */
export function captureRenderedMarkdownHtml(container: HTMLElement): string {
  const clone = container.cloneNode(true) as HTMLElement
  for (const el of Array.from(
    clone.querySelectorAll(
      '[role="toolbar"], [data-markdown-toc-control="true"], [data-markdown-selection-comment="true"], [data-artifact-comment-note="true"], script, iframe',
    ),
  )) {
    el.remove()
  }
  for (const btn of Array.from(clone.querySelectorAll('button'))) {
    if (!btn.parentNode) continue
    const imgs = Array.from(btn.querySelectorAll('img'))
    if (imgs.length > 0) {
      btn.replaceWith(...imgs)
    } else {
      btn.remove()
    }
  }
  return sanitizeMarkdownPopoutHtmlFragment(clone.innerHTML)
}

/**
 * Builds a clean, zero-script, self-contained HTML document styled with Vela's
 * Paper & Ink typography and active `--vela-*` theme tokens.
 */
export function buildMarkdownPopoutHtml(
  rawBodyHtml: string,
  theme: VelaThemeSnapshot,
  title: string,
): string {
  const safeBody = sanitizeMarkdownPopoutHtmlFragment(rawBodyHtml)
  const safeTitle = escapeHtml(title.trim() || 'Document')
  const {
    isDark,
    paper,
    ink,
    muted,
    teal,
    line,
    fillQuiet,
    codeBg,
    codeHead,
    sans,
    mono,
  } = readPopoutThemeColors(theme)

  return `<!doctype html>
<html lang="en" data-theme="${isDark ? 'dark' : 'light'}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle}</title>
  <style>
    :root {
      color-scheme: ${isDark ? 'dark' : 'light'};
      --vela-paper: ${paper};
      --vela-ink: ${ink};
      --vela-muted: ${muted};
      --vela-teal: ${teal};
      --vela-line: ${line};
      --vela-fill-quiet: ${fillQuiet};
      --vela-code-bg: ${codeBg};
      --vela-code-head: ${codeHead};
      --vela-family-sans: ${sans};
      --vela-family-mono: ${mono};
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      min-height: 100%;
      background: var(--vela-paper);
      color: var(--vela-ink);
      font-family: var(--vela-family-sans);
      font-size: 14px;
      line-height: 1.65;
      letter-spacing: -0.006em;
    }
    main {
      max-width: 740px;
      margin: 0 auto;
      padding: 36px 32px 64px;
      overflow-wrap: anywhere;
    }
    h1, h2, h3, h4 {
      margin: 1.35em 0 0.55em;
      font-weight: 600;
      letter-spacing: -0.015em;
      line-height: 1.3;
    }
    main > :first-child { margin-top: 0; }
    h1 { font-size: 1.45em; }
    h2 { font-size: 1.2em; }
    h3, h4 { font-size: 1.02em; }
    p, ul, ol, blockquote, pre, table { margin: 0 0 0.85em; }
    ul, ol { padding-left: 1.5em; }
    li + li { margin-top: 0.25em; }
    a { color: var(--vela-teal); text-decoration: none; }
    a:hover { text-decoration: underline; }
    blockquote {
      padding: 2px 0 2px 14px;
      border-left: 2px solid var(--vela-line);
      color: var(--vela-muted);
    }
    hr { border: 0; border-top: 1px solid var(--vela-line); margin: 1.5em 0; }
    code {
      font-family: var(--vela-family-mono);
      font-size: 0.9em;
      padding: 0.12em 0.36em;
      border-radius: 5px;
      background: var(--vela-fill-quiet);
    }
    pre {
      padding: 12px 14px;
      overflow-x: auto;
      border: 1px solid var(--vela-line);
      border-radius: 10px;
      background: var(--vela-code-bg);
      font-family: var(--vela-family-mono);
      font-size: 13px;
      line-height: 1.55;
    }
    pre code { padding: 0; background: transparent; border-radius: 0; font-size: inherit; }
    table {
      width: 100%;
      border-collapse: collapse;
      border: 1px solid var(--vela-line);
      border-radius: 8px;
      overflow: hidden;
      font-size: 13px;
    }
    th, td {
      padding: 7px 10px;
      border-bottom: 1px solid var(--vela-line);
      text-align: left;
    }
    th {
      background: var(--vela-code-head);
      color: var(--vela-muted);
      font-weight: 600;
      font-size: 12px;
    }
    tr:last-child td { border-bottom: 0; }
    svg { display: block; max-width: 100%; height: auto; margin: 1em auto; }
    img { max-width: 100%; height: auto; border-radius: 8px; }
  </style>
</head>
<body>
  <main>${safeBody}</main>
</body>
</html>`
}

/**
 * Registers a transient zero-script inline HTML document for a rendered Markdown
 * artifact, opens it in an isolated pop-out window (which clones its own token),
 * and immediately revokes the transient token inside `finally`.
 */
export async function openMarkdownPopout(options: {
  bridge: Pick<ArtifactBridge, 'register' | 'openPopout' | 'revoke'>
  scope: string
  artifactId: string
  title: string
  htmlFragment: string
  theme: VelaThemeSnapshot
}): Promise<boolean> {
  const html = buildMarkdownPopoutHtml(
    options.htmlFragment,
    options.theme,
    options.title,
  )
  return openTransientHtmlPopout({
    bridge: options.bridge,
    scope: options.scope,
    messageId: `markdown-popout:${options.artifactId.slice(0, 180)}`,
    title: options.title,
    html,
  })
}
