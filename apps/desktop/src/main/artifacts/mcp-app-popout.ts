/**
 * Pure, zero-Electron builder for standalone read-only SEP-1865 MCP App
 * pop-out host documents.
 *
 * The host page runs inside an isolated `vela-artifact://<hostToken>/index.html`
 * `BrowserWindow` with zero `preload` / `window.vela` access and strict CSP
 * (`default-src 'none'; connect-src 'none'; frame-src vela-artifact://<childToken>`).
 * It embeds the cloned MCP App under `<iframe src="vela-artifact://<childToken>/index.html">`,
 * completes the read-only `ui/initialize` + `tool-input` + `tool-result` postMessage
 * handshake, and refuses every privileged RPC (`tools/call`, `ui/message`, `ui/open-link`).
 */

import { assertSafeArtifactFrameOrigin } from './csp.ts'

const DEFAULT_READ_ONLY_MESSAGE =
  'Read-only pop-out window: return to the Artifacts panel to run actions.'

export type BuildMcpAppPopoutHostOptions = {
  childUrl: string
  childOrigin: string
  title: string
  theme: 'light' | 'dark'
  toolArguments?: Record<string, unknown>
  toolResult?: unknown
  readOnlyMessage?: string
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function escapeInlineScriptJson(value: unknown): string {
  const raw = JSON.stringify(value)
  if (raw === undefined) return 'undefined'
  return raw
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function assertValidChildArtifactTarget(
  childUrl: string,
  childOrigin: string,
): void {
  const safeOrigin = assertSafeArtifactFrameOrigin(childOrigin)
  let parsed: URL
  try {
    parsed = new URL(childUrl)
  } catch {
    throw new TypeError(`Invalid MCP App child URL: ${childUrl}`)
  }
  const parsedOrigin = `${parsed.protocol}//${parsed.hostname.toLowerCase()}`
  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== '' ||
    parsedOrigin !== safeOrigin
  ) {
    throw new TypeError(
      `Disallowed MCP App pop-out child target: ${childUrl} (${childOrigin})`,
    )
  }
}

/**
 * Generates the static read-only SEP-1865 host HTML document for a popped-out
 * MCP App window. Never exposes `window.vela`, IPC, or privileged `tools/call`.
 */
export function buildMcpAppPopoutHostHtml(
  options: BuildMcpAppPopoutHostOptions,
): string {
  assertValidChildArtifactTarget(options.childUrl, options.childOrigin)
  const safeTitle = escapeHtmlAttr(options.title.trim() || 'App')
  const safeChildUrl = escapeHtmlAttr(options.childUrl)
  const isDark = options.theme === 'dark'
  const bg = isDark ? '#16201e' : '#ffffff'
  const childOriginJson = escapeInlineScriptJson(options.childOrigin)
  const themeJson = escapeInlineScriptJson(options.theme)
  const toolArgsJson =
    options.toolArguments !== undefined
      ? escapeInlineScriptJson(options.toolArguments)
      : 'undefined'
  const toolResultJson =
    options.toolResult !== undefined
      ? escapeInlineScriptJson(options.toolResult)
      : 'undefined'
  const readOnlyJson = escapeInlineScriptJson(
    options.readOnlyMessage?.trim() || DEFAULT_READ_ONLY_MESSAGE,
  )

  return `<!doctype html>
<html lang="en" data-theme="${options.theme}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle}</title>
  <style>
    html, body {
      margin: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: ${bg};
    }
    iframe {
      display: block;
      width: 100%;
      height: 100%;
      border: 0;
      background: ${bg};
    }
  </style>
</head>
<body>
  <iframe
    id="mcp-app-frame"
    title="${safeTitle}"
    src="${safeChildUrl}"
    sandbox="allow-scripts allow-same-origin allow-forms"
  ></iframe>
  <script>
    (function () {
      var CHILD_ORIGIN = ${childOriginJson};
      var THEME = ${themeJson};
      var TOOL_ARGUMENTS = ${toolArgsJson};
      var TOOL_RESULT = ${toolResultJson};
      var READ_ONLY_MSG = ${readOnlyJson};
      var frame = document.getElementById('mcp-app-frame');
      var pushed = false;

      function postToApp(message) {
        try {
          if (frame && frame.contentWindow) {
            frame.contentWindow.postMessage(message, CHILD_ORIGIN);
          }
        } catch (_e) {}
      }

      function pushSnapshot() {
        if (pushed) return;
        pushed = true;
        if (TOOL_ARGUMENTS !== undefined) {
          postToApp({
            jsonrpc: '2.0',
            method: 'ui/notifications/tool-input',
            params: { arguments: TOOL_ARGUMENTS },
          });
        }
        if (TOOL_RESULT !== undefined) {
          postToApp({
            jsonrpc: '2.0',
            method: 'ui/notifications/tool-result',
            params: TOOL_RESULT,
          });
        }
      }

      window.addEventListener('message', function (ev) {
        if (!frame || ev.source !== frame.contentWindow) return;
        if (ev.origin !== CHILD_ORIGIN) return;
        var msg = ev.data;
        if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
        var method = typeof msg.method === 'string' ? msg.method : '';

        if (method === 'ui/initialize' && msg.id !== undefined) {
          var proto =
            msg.params && typeof msg.params.protocolVersion === 'string'
              ? msg.params.protocolVersion
              : '2026-01-26';
          postToApp({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: proto,
              hostInfo: { name: 'Vela Desktop', version: '1.0.0' },
              hostCapabilities: {},
              hostContext: {
                theme: THEME,
                platform: 'desktop',
                displayMode: 'inline',
                availableDisplayModes: ['inline'],
              },
            },
          });
          return;
        }

        if (method === 'ui/notifications/initialized') {
          pushSnapshot();
          return;
        }

        if (msg.id === undefined) return;

        if (method === 'tools/call') {
          postToApp({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: READ_ONLY_MSG }],
            },
          });
          return;
        }

        if (
          method === 'ui/message' ||
          method === 'ui/open-link' ||
          method === 'ui/update-model-context'
        ) {
          postToApp({
            jsonrpc: '2.0',
            id: msg.id,
            result: { isError: true },
          });
          return;
        }

        postToApp({
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: -32601,
            message: READ_ONLY_MSG,
          },
        });
      });
    })();
  </script>
</body>
</html>`
}
