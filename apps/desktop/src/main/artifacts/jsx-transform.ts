/**
 * Main-process offline JSX/TSX transpiler (`sucrase`, MIT, zero WASM) and
 * standalone HTML runtime shell generator with `<script type="importmap">`,
 * Vela CSS theme defaults, React ErrorBoundary, and Slice 1 bridge error forwarding.
 */

import { transform } from 'sucrase'
import { ARTIFACT_IMPORT_MAP } from './vendor.ts'

export type JsxTransformResult =
  | { ok: true; code: string }
  | {
      ok: false
      message: string
      filePath: string
      line?: number
      column?: number
    }

const JSX_EXTENSION_RE = /\.(?:jsx|tsx)$/i
const TRANSPILABLE_MODULE_RE = /\.(?:jsx|tsx|ts|mts|cts)$/i

/** True when a file path is a top-level JSX/TSX artifact that renders in the React shell. */
export function isJsxArtifactPath(filePath: string): boolean {
  const clean = filePath.split(/[?#]/, 1)[0] ?? ''
  return JSX_EXTENSION_RE.test(clean)
}

/** True when an imported subresource module requires Sucrase TS/JSX transpilation. */
export function isTranspilableModulePath(filePath: string): boolean {
  const clean = filePath.split(/[?#]/, 1)[0] ?? ''
  return TRANSPILABLE_MODULE_RE.test(clean)
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function escapeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function extractSucraseLoc(error: unknown): {
  line?: number
  column?: number
} {
  if (typeof error !== 'object' || error === null || !('loc' in error)) {
    return {}
  }
  const loc = (error as { loc?: unknown }).loc
  if (typeof loc !== 'object' || loc === null) return {}
  const line =
    'line' in loc && typeof (loc as { line?: unknown }).line === 'number'
      ? (loc as { line: number }).line
      : undefined
  const column =
    'column' in loc && typeof (loc as { column?: unknown }).column === 'number'
      ? (loc as { column: number }).column
      : undefined
  return {
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
  }
}

/**
 * Transpiles JSX/TSX/TS source to clean browser ESM using Sucrase's automatic
 * React 19 production JSX runtime (`import { jsx, jsxs } from "react/jsx-runtime"`).
 */
export function transformJsxSource(
  source: string,
  filePath: string,
): JsxTransformResult {
  try {
    const result = transform(source, {
      transforms: ['typescript', 'jsx'],
      jsxRuntime: 'automatic',
      production: true,
      filePath,
    })
    return { ok: true, code: result.code }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const loc = extractSucraseLoc(error)
    return {
      ok: false,
      message,
      filePath,
      ...loc,
    }
  }
}

/** Serializes the offline `<script type="importmap">` JSON payload. */
export function buildArtifactImportMapJson(): string {
  return escapeInlineJson({ imports: ARTIFACT_IMPORT_MAP })
}

/** Builds a valid ESM module that throws a formatted SyntaxError when a subresource fails to compile. */
export function buildCompileErrorModule(
  failure: Extract<JsxTransformResult, { ok: false }>,
): string {
  return `throw new SyntaxError(${escapeInlineJson(failure.message)});\n`
}

const SHARED_SHELL_STYLES = `:root{color-scheme:light;--vela-bg:#fcfbf9;--vela-surface:#f5f2eb;--vela-border:#e6e1d6;--vela-ink:#1c1b18;--vela-muted:#6b665c;--vela-accent:#2d6a4f;--vela-danger:#b42318;--vela-danger-bg:#fef3f2;--vela-danger-border:#fecdca;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;}
:root[data-theme="dark"]{color-scheme:dark;--vela-bg:#161614;--vela-surface:#1f1f1c;--vela-border:#2e2e29;--vela-ink:#eceae4;--vela-muted:#a39f95;--vela-accent:#52b788;--vela-danger:#fda29b;--vela-danger-bg:#2a1716;--vela-danger-border:#592522;}
*{box-sizing:border-box;}
html,body,#root{margin:0;min-height:100%;background:var(--vela-bg);color:var(--vela-ink);}
body{padding:16px;line-height:1.5;-webkit-font-smoothing:antialiased;}
.vela-jsx-err{max-width:680px;margin:24px auto;padding:16px 18px;border-radius:10px;border:1px solid var(--vela-danger-border);background:var(--vela-danger-bg);color:var(--vela-danger);font-size:13px;}
.vela-jsx-err-title{font-weight:600;margin:0 0 6px;font-size:14px;}
.vela-jsx-err-meta{color:var(--vela-muted);font-size:12px;margin:0 0 8px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;}
.vela-jsx-err-msg{margin:0;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:1.45;}`

/**
 * Builds the standalone offline HTML shell for a JSX/TSX artifact.
 * Includes the fixed `_vendor/` importmap, Vela light/dark CSS variable defaults,
 * React ErrorBoundary, and Slice 1 bridge error forwarding for render/import failures.
 */
export function buildJsxRuntimeHtml(options: {
  title: string
  moduleUrl: string
}): string {
  const safeTitle = escapeHtml(options.title || 'Artifact')
  const importMapJson = buildArtifactImportMapJson()
  const moduleUrlJson = escapeInlineJson(options.moduleUrl)

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeTitle}</title>
<style>${SHARED_SHELL_STYLES}</style>
<script type="importmap">${importMapJson}</script>
</head>
<body>
<div id="root"></div>
<script type="module">
import React from 'react';
import { createRoot } from 'react-dom/client';

const MODULE_URL = ${moduleUrlJson};

function reportBridgeError(err, filename) {
  const message = err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err || 'Render error');
  window.dispatchEvent(new ErrorEvent('error', {
    message,
    filename: filename || MODULE_URL,
    error: err instanceof Error ? err : new Error(message),
  }));
}

function ErrorCard({ heading, detail }) {
  return React.createElement(
    'div',
    { className: 'vela-jsx-err', role: 'alert' },
    React.createElement('p', { className: 'vela-jsx-err-title' }, heading),
    React.createElement('pre', { className: 'vela-jsx-err-msg' }, detail),
  );
}

class VelaArtifactErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error) {
    reportBridgeError(error, MODULE_URL);
  }
  render() {
    if (this.state.error) {
      const msg = this.state.error && this.state.error.message ? String(this.state.error.message) : String(this.state.error);
      return React.createElement(ErrorCard, { heading: 'Preview render error', detail: msg });
    }
    return this.props.children;
  }
}

const container = document.getElementById('root');
const root = createRoot(container);

const REACT_MEMO_TYPE = Symbol.for('react.memo');
const REACT_FORWARD_REF_TYPE = Symbol.for('react.forward_ref');
const REACT_LAZY_TYPE = Symbol.for('react.lazy');

function isReactComponentType(value) {
  if (typeof value === 'function') return true;
  if (!value || typeof value !== 'object') return false;
  const tag = value.$$typeof;
  return (
    tag === REACT_MEMO_TYPE ||
    tag === REACT_FORWARD_REF_TYPE ||
    tag === REACT_LAZY_TYPE
  );
}

function resolveArtifactComponent(mod) {
  if (isReactComponentType(mod.default)) return mod.default;
  if (React.isValidElement(mod.default)) return () => mod.default;
  if (isReactComponentType(mod.App)) return mod.App;
  if (React.isValidElement(mod.App)) return () => mod.App;
  for (const value of Object.values(mod)) {
    if (isReactComponentType(value)) return value;
  }
  return null;
}

try {
  const mod = await import(MODULE_URL);
  const candidate = resolveArtifactComponent(mod);

  if (candidate) {
    root.render(
      React.createElement(
        VelaArtifactErrorBoundary,
        null,
        React.createElement(
          React.Suspense,
          { fallback: null },
          React.createElement(candidate, null),
        ),
      ),
    );
  } else if (container && container.childNodes.length === 0) {
    const missingErr = new Error('Artifact module must export a React component (export default function App() { ... })');
    reportBridgeError(missingErr, MODULE_URL);
    root.render(React.createElement(ErrorCard, { heading: 'No component exported', detail: missingErr.message }));
  }
} catch (err) {
  const msg = err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err);
  reportBridgeError(err, MODULE_URL);
  root.render(React.createElement(ErrorCard, { heading: 'Failed to load preview', detail: msg }));
}
</script>
</body>
</html>`
}

/**
 * Builds a clean, escaped HTML error page for JSX/TSX compile errors and
 * dispatches an ErrorEvent so the Slice 1 bridge triggers "Fix in chat".
 */
export function buildJsxErrorHtml(
  failure: Extract<JsxTransformResult, { ok: false }> & { title?: string },
): string {
  const safeTitle = escapeHtml(
    failure.title || failure.filePath || 'Compile error',
  )
  const locText =
    failure.line !== undefined
      ? `${failure.filePath}:${failure.line}${failure.column !== undefined ? `:${failure.column}` : ''}`
      : failure.filePath
  const safeLoc = escapeHtml(locText)
  const safeMessage = escapeHtml(failure.message)
  const payload = escapeInlineJson({
    message: failure.message,
    filename: failure.filePath,
    lineno: failure.line,
    colno: failure.column,
  })

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeTitle}</title>
<style>${SHARED_SHELL_STYLES}</style>
</head>
<body>
<div class="vela-jsx-err" role="alert">
  <p class="vela-jsx-err-title">JSX/TSX compile error</p>
  <p class="vela-jsx-err-meta">${safeLoc}</p>
  <pre class="vela-jsx-err-msg">${safeMessage}</pre>
</div>
<script>
(function(){
  var info=${payload};
  window.dispatchEvent(new ErrorEvent('error',{
    message:info.message,
    filename:info.filename,
    lineno:info.lineno,
    colno:info.colno
  }));
})();
</script>
</body>
</html>`
}
