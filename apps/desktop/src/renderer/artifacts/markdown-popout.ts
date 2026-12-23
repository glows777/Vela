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
import { isSafeSvgHref, sanitizeMermaidSvg } from './mermaid-renderer.ts'
import type { VelaThemeSnapshot } from './theme-sync.ts'

const STRIP_WITH_CONTENT_TAGS =
  'script|iframe|object|embed|applet|style|link|meta|base|noscript|template|form|input|textarea|select|button|foreignObject|animate|set|animateMotion|animateTransform|audio|video|source|portal|canvas|math'
const STRIP_PAIRED_RE = new RegExp(
  `<(${STRIP_WITH_CONTENT_TAGS})\\b[\\s\\S]*?<\\/\\1\\s*>`,
  'gi',
)
const STRIP_UNPAIRED_RE = new RegExp(
  `<\\/?(${STRIP_WITH_CONTENT_TAGS})\\b[^>]*\\/?>`,
  'gi',
)
const SVG_BLOCK_RE = /<svg\b[\s\S]*?<\/svg\s*>/gi
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g
const UNSAFE_CSS_RE =
  /expression\s*\(|url\s*\(|@import|javascript:|vbscript:|-moz-binding|behavior\s*:/i
const SAFE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[a-z0-9+/=]+$/i

const ALLOWED_HTML_TAGS: ReadonlySet<string> = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'br',
  'hr',
  'div',
  'span',
  'section',
  'article',
  'blockquote',
  'pre',
  'code',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
  'a',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'del',
  'ins',
  'mark',
  'small',
  'sub',
  'sup',
  'abbr',
  'kbd',
  'samp',
  'var',
  'q',
  'cite',
  'figure',
  'figcaption',
  'details',
  'summary',
  'img',
])

const VOID_HTML_TAGS: ReadonlySet<string> = new Set(['br', 'hr', 'img'])

const SAFE_PASSTHROUGH_ATTRS: ReadonlySet<string> = new Set([
  'alt',
  'title',
  'colspan',
  'rowspan',
  'scope',
  'align',
  'start',
  'reversed',
  'open',
  'id',
  'dir',
  'lang',
  'aria-label',
  'aria-hidden',
  'role',
  'width',
  'height',
  'class',
])

function sanitizeInlineSvgStyle(svg: string): string {
  return svg.replace(
    /<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi,
    (_full, css: string) => {
      if (UNSAFE_CSS_RE.test(css)) return ''
      return `<style>${css}</style>`
    },
  )
}

function isSafeImgSrc(rawValue: string): boolean {
  const normalized = rawValue
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII control/whitespace before scheme validation
    .replace(/[\x00-\x20\x7f]+/g, '')
    .trim()
  if (!normalized) return false
  return SAFE_DATA_IMAGE_RE.test(normalized) || /^https?:\/\//i.test(normalized)
}

function sanitizeTagAttributes(tagName: string, rawAttrs: string): string {
  const attrRe =
    /\s+([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  const kept: string[] = []
  let hasHref = false

  for (const match of rawAttrs.matchAll(attrRe)) {
    const rawName = match[1] ?? ''
    const name = rawName.toLowerCase()
    const value = match[2] ?? match[3] ?? match[4] ?? ''
    if (!name || name.startsWith('on')) continue
    if (name === 'srcdoc' || name === 'formaction' || name === 'action') {
      continue
    }

    if (name === 'href') {
      if (tagName === 'a' && isSafeSvgHref(value, 'a')) {
        kept.push(`href="${escapeHtml(value.trim())}"`)
        hasHref = true
      }
      continue
    }

    if (name === 'src') {
      if (tagName === 'img' && isSafeImgSrc(value)) {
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

    if (SAFE_PASSTHROUGH_ATTRS.has(name)) {
      kept.push(`${name}="${escapeHtml(value)}"`)
    }
  }

  if (tagName === 'a' && hasHref) {
    kept.push('rel="noopener noreferrer"')
  }
  return kept.length > 0 ? ` ${kept.join(' ')}` : ''
}

/**
 * Strictly sanitizes rendered Markdown HTML for zero-script pop-out windows:
 * - Preserves inline Mermaid `<svg>` blocks via `sanitizeMermaidSvg`
 * - Strips `<script>`, `<iframe>`, `<object>`, `<embed>`, `<form>`, `<button>`,
 *   and all `on*` event attributes
 * - Rejects `javascript:`, `data:`, and `vbscript:` `href` values
 */
export function sanitizeMarkdownPopoutHtmlFragment(rawHtml: string): string {
  const svgPlaceholders: string[] = []
  let working = rawHtml.replace(SVG_BLOCK_RE, (svgMatch) => {
    try {
      const cleaned = sanitizeInlineSvgStyle(sanitizeMermaidSvg(svgMatch))
      const token = `\uE000VELA_SVG_${svgPlaceholders.length}\uE001`
      svgPlaceholders.push(cleaned)
      return token
    } catch {
      return ''
    }
  })

  working = working.replace(HTML_COMMENT_RE, '')

  // Iterate paired-tag stripping until fixed point so nested tags cannot re-form.
  let prev = ''
  while (working !== prev) {
    prev = working
    working = working.replace(STRIP_PAIRED_RE, '')
  }
  working = working.replace(STRIP_UNPAIRED_RE, '')

  // Enforce strict tag and attribute allowlist on remaining HTML tags.
  working = working.replace(
    /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/?)>/g,
    (_full, slash: string, rawTag: string, rawAttrs: string) => {
      const tag = rawTag.toLowerCase()
      if (!ALLOWED_HTML_TAGS.has(tag)) return ''
      if (slash) {
        return VOID_HTML_TAGS.has(tag) ? '' : `</${tag}>`
      }
      const attrs = sanitizeTagAttributes(tag, rawAttrs)
      return VOID_HTML_TAGS.has(tag) ? `<${tag}${attrs} />` : `<${tag}${attrs}>`
    },
  )

  return working.replace(
    /\uE000VELA_SVG_(\d+)\uE001/g,
    (_m, idxStr: string) => {
      const idx = Number.parseInt(idxStr, 10)
      return svgPlaceholders[idx] ?? ''
    },
  )
}

/** Clones a rendered Markdown DOM container, removes interactive app chrome, and sanitizes its HTML. */
export function captureRenderedMarkdownHtml(container: HTMLElement): string {
  const clone = container.cloneNode(true) as HTMLElement
  for (const el of Array.from(
    clone.querySelectorAll(
      'button, [role="toolbar"], [data-markdown-toc-control="true"], [data-markdown-selection-comment="true"], [data-artifact-comment-note="true"], script, iframe',
    ),
  )) {
    el.remove()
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
