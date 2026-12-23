/**
 * Real-Electron fixture builder and sample artifacts for the Final Integration
 * E2E test (`artifacts-final-e2e.test.ts`), exercising all 5 merged slices:
 * - Real `vela-artifact://` protocol + real Slice 3 `_vendor/` ESM bundles
 * - Real `setupArtifactsIpc` + `setupMcpAppsIpc` (with SEP-1865 `AppBridge` HTML)
 * - Real loopback HTTP server serving the Open Artifacts Shell embed page
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { buildArtifactVendorBundles } from '../../scripts/artifact-vendor.mjs'

export const FINAL_PLUMBING_DENYLIST = [
  'vela-artifact://',
  'mermaid@13',
  'open-artifacts',
  'SEP-1865',
  'CSP strict',
  'harness-kit',
  'readOnlyHint',
] as const

export const SAMPLE_JSX_ARTIFACT = `import { useState } from 'react'
import { Sparkles } from 'lucide-react'

export default function ReleaseCounter() {
  const [count, setCount] = useState(1)
  const [broken, setBroken] = useState(false)

  if (broken) {
    throw new Error('Release widget render failed on step 2')
  }

  return (
    <div style={{ padding: 24, fontFamily: 'system-ui, sans-serif' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <Sparkles size={18} />
        <h1 style={{ margin: 0, fontSize: 18 }}>Release Readiness Counter</h1>
      </div>
      <p style={{ margin: '0 0 16px', fontSize: 13, opacity: 0.72 }}>
        Offline interactive React 19 preview powered by local modules.
      </p>
      <div style={{ display: 'flex', gap: 10 }}>
        <button
          id="inc-btn"
          type="button"
          onClick={() => setCount((n) => n + 1)}
          style={{
            padding: '8px 14px',
            borderRadius: 999,
            border: '1px solid var(--vela-hairline, #d7d6cf)',
            background: 'var(--vela-accent, #2b6369)',
            color: '#fff',
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          Checks passed: {count}
        </button>
        <button
          id="crash-btn"
          type="button"
          onClick={() => setBroken(true)}
          style={{
            padding: '8px 14px',
            borderRadius: 999,
            border: '1px solid var(--vela-hairline, #d7d6cf)',
            background: 'transparent',
            color: 'inherit',
            cursor: 'pointer',
          }}
        >
          Trigger render error
        </button>
      </div>
    </div>
  )
}
`

export const SAMPLE_OPEN_ARTIFACT_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Q4 Release Roadmap</title>
<style>
  body { margin: 0; padding: 24px; font: 14px/1.5 system-ui, sans-serif; background: #fbfaf7; color: #193132; }
  .card { border: 1px solid #d7d6cf; border-radius: 12px; padding: 16px; background: #fff; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; background: #e8f2f2; color: #1f555b; font-size: 11px; font-weight: 600; }
</style>
</head>
<body>
  <div class="card">
    <span class="pill">Slide 2 · Launch Gates</span>
    <h1 style="margin: 8px 0 6px; font-size: 18px;">Q4 Release Roadmap</h1>
    <p id="oa-subtitle" style="margin: 0; color: #5b6e6d;">All five artifact slices wired into one calm workspace.</p>
  </div>
</body>
</html>`

export const SAMPLE_MCP_APP_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Inspect Metrics</title>
<style>
  body { margin: 0; padding: 24px; font: 14px/1.5 system-ui, sans-serif; background: #fbfaf7; color: #193132; }
  body[data-theme="dark"] { background: #141b1a; color: #eef2ef; }
  .card { border: 1px solid #d7d6cf; border-radius: 12px; padding: 16px; background: #fff; }
  body[data-theme="dark"] .card { border-color: #2c3836; background: #1a2322; }
  .row { display: flex; gap: 10px; margin-top: 14px; }
  button { padding: 7px 14px; border-radius: 999px; border: 1px solid #2b6369; background: #2b6369; color: #fff; font-weight: 600; cursor: pointer; }
  button.secondary { background: transparent; color: inherit; border-color: #b7c3c1; }
</style>
</head>
<body>
  <div class="card">
    <h1 style="margin: 0 0 6px; font-size: 17px;">Live Service Telemetry</h1>
    <div id="mcp-status">Initializing...</div>
    <div id="mcp-metric" style="margin-top: 6px; font-weight: 600;">Waiting for data</div>
    <div id="mcp-action-out" style="margin-top: 6px; font-size: 12px; opacity: 0.8;"></div>
    <div class="row">
      <button id="reset-btn" type="button">Reset Metrics</button>
      <button id="share-btn" type="button" class="secondary">Share summary to chat</button>
    </div>
  </div>
  <script>
    let nextId = 1;
    const pending = new Map();
    function sendRequest(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
      });
    }
    function sendNotification(method, params) {
      window.parent.postMessage({ jsonrpc: '2.0', method, params }, '*');
    }
    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'RPC error'));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method === 'ui/notifications/host-context-changed' && msg.params && msg.params.theme) {
        document.body.dataset.theme = msg.params.theme;
      }
      if (msg.method === 'ui/notifications/tool-result' && msg.params) {
        const sc = msg.params.structuredContent || {};
        document.getElementById('mcp-metric').textContent = 'p95 Latency: ' + (sc.p95Ms || 42) + ' ms';
      }
    });
    sendRequest('ui/initialize', {
      appInfo: { name: 'Telemetry App', version: '1.0.0' },
      appCapabilities: {},
      protocolVersion: '2026-01-26',
    }).then((res) => {
      if (res && res.hostContext && res.hostContext.theme) {
        document.body.dataset.theme = res.hostContext.theme;
      }
      document.getElementById('mcp-status').textContent = 'Connected to host';
      sendNotification('ui/notifications/initialized', {});
    });
    document.getElementById('reset-btn').addEventListener('click', async () => {
      const out = document.getElementById('mcp-action-out');
      out.textContent = 'Waiting for approval...';
      try {
        const res = await sendRequest('tools/call', { name: 'reset_metrics', arguments: { scope: 'prod' } });
        const text = (res && res.content && res.content[0] && res.content[0].text) || 'Done';
        out.textContent = res && res.isError ? 'Denied: ' + text : text;
      } catch (err) {
        out.textContent = 'Error: ' + (err && err.message ? err.message : String(err));
      }
    });
    document.getElementById('share-btn').addEventListener('click', async () => {
      await sendRequest('ui/message', {
        role: 'user',
        content: [{ type: 'text', text: 'Telemetry check: p95 latency steady at 42 ms.' }],
      });
    });
  </script>
</body>
</html>`

export async function buildFinalElectronHarness(
  desktop: string,
  scratch: string,
  localWorkspace: string,
  openArtifactsEmbedUrl: string,
  openArtifactsViewUrl: string,
): Promise<void> {
  // Emit real Slice 3 offline ESM vendor bundles beside electron.cjs (`artifact-vendor/`).
  const vendorDir = join(scratch, 'artifact-vendor')
  mkdirSync(vendorDir, { recursive: true })
  const bundles = await buildArtifactVendorBundles({
    desktopDir: desktop,
    minify: true,
    useCache: true,
  })
  for (const [filename, bytes] of bundles.entries()) {
    writeFileSync(join(vendorDir, filename), bytes)
  }

  const mainEntrySrc = join(scratch, 'main-entry.ts')
  const preloadEntrySrc = join(scratch, 'preload-entry.ts')

  const mainCode = `
import path from 'node:path'
import { app, BrowserWindow, ipcMain, session } from 'electron'
import { registerArtifactScheme, installArtifactProtocol, shouldAllowFrameNavigation } from ${JSON.stringify(join(desktop, 'src/main/artifacts/protocol.ts'))}
import { createArtifactRegistry } from ${JSON.stringify(join(desktop, 'src/main/artifacts/registry.ts'))}
import { createArtifactWorkspaceProxy } from ${JSON.stringify(join(desktop, 'src/main/artifacts/workspace-proxy.ts'))}
import { createArtifactPopoutController } from ${JSON.stringify(join(desktop, 'src/main/artifacts/popout.ts'))}
import { isArtifactPopoutWindow } from ${JSON.stringify(join(desktop, 'src/main/artifacts/popout-model.ts'))}
import { setupArtifactsIpc } from ${JSON.stringify(join(desktop, 'src/main/artifacts/ipc.ts'))}
import { setupMcpAppsIpc } from ${JSON.stringify(join(desktop, 'src/main/artifacts/mcp-apps-ipc.ts'))}

const MCP_APP_HTML = ${JSON.stringify(SAMPLE_MCP_APP_HTML)}

registerArtifactScheme()

app.whenReady().then(() => {
  const getResolver = () => ({
    resolveSessionCwd: async () => ${JSON.stringify(localWorkspace)},
  })
  let popout: ReturnType<typeof createArtifactPopoutController> | undefined
  const registry = createArtifactRegistry({ onRevoke: (t) => { popout?.closeByToken(t) } })
  const proxy = createArtifactWorkspaceProxy(getResolver)
  popout = createArtifactPopoutController({ registry, workspaceProxy: proxy })
  installArtifactProtocol(session.defaultSession, registry, proxy, { mainDir: __dirname })
  const oaOrigin = new URL(${JSON.stringify(openArtifactsEmbedUrl)}).origin
  setupArtifactsIpc({
    registry,
    getWorkspaceResolver: getResolver,
    getOpenArtifactsOrigin: () => oaOrigin,
    openPopout: (h, title) => popout!.open(h, title),
    openPopoutUrl: (input) => popout!.openUrl(input),
    openMcpAppPopout: (input) => popout!.openMcpApp(input),
    closePopoutByToken: (t) => popout!.closeByToken(t),
    closePopoutByScope: (s) => popout!.closeByScope(s),
    openInBrowser: async () => true,
    readText: (t) => popout!.readText(t),
    saveFile: async (input) => ({ saved: true, path: '/tmp/' + input.suggestedName }),
    copyImage: (input) => popout!.copyImage(input),
  })
  ipcMain.handle('final:popout-info', async () => {
    const popouts = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && isArtifactPopoutWindow(w))
    let hasPreloadExposed = false
    const windows: Array<{ title: string; url: string; text: string; childText: string }> = []
    for (const w of popouts) {
      if (await w.webContents.executeJavaScript('typeof window.vela !== "undefined"').catch(() => false)) {
        hasPreloadExposed = true
      }
      const text = String(await w.webContents.executeJavaScript('(document.body && document.body.innerText) || ""').catch(() => ''))
      let childText = ''
      const childFrame = w.webContents.mainFrame.frames[0]
      if (childFrame) {
        if (await childFrame.executeJavaScript('typeof window.vela !== "undefined"').catch(() => false)) {
          hasPreloadExposed = true
        }
        childText = String(await childFrame.executeJavaScript('(document.body && document.body.innerText) || ""').catch(() => ''))
      }
      windows.push({ title: w.getTitle(), url: w.webContents.getURL(), text, childText })
    }
    return { count: popouts.length, hasPreloadExposed, windows }
  })
  ipcMain.handle('final:click-mcp-popout-reset', async () => {
    const popouts = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && isArtifactPopoutWindow(w))
    for (const w of popouts) {
      const childFrame = w.webContents.mainFrame.frames[0]
      if (!childFrame) continue
      const clicked = await childFrame.executeJavaScript('var b = document.getElementById("reset-btn"); if (b) { b.click(); true; } else false;').catch(() => false)
      if (clicked) return true
    }
    return false
  })
  ipcMain.handle('final:close-popouts', () => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed() && isArtifactPopoutWindow(w)) w.close()
    }
    return true
  })
  setupMcpAppsIpc({
    registry,
    resolveSessionCwd: async () => ${JSON.stringify(localWorkspace)},
    backend: {
      async readUiResource(_server, uri) {
        return {
          uri,
          mimeType: 'text/html;profile=mcp-app',
          html: MCP_APP_HTML,
          byteLength: Buffer.byteLength(MCP_APP_HTML, 'utf8'),
          ui: { resourceUri: uri, prefersBorder: false },
        }
      },
      async getToolInfo(_server, tool) {
        if (tool === 'inspect_metrics') {
          return { readOnly: true, ui: { resourceUri: 'ui://analytics/dashboard.html', prefersBorder: false } }
        }
        if (tool === 'reset_metrics') {
          return { readOnly: false }
        }
        return undefined
      },
      async callServerTool(_server, tool, args) {
        return {
          content: [{ type: 'text', text: 'Metrics reset complete for ' + String(args.scope || 'default') }],
          structuredContent: { reset: true, tool },
        }
      },
    },
  })

  const win = new BrowserWindow({
    show: process.platform === 'linux',
    width: 1440,
    height: 900,
    useContentSize: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (e) => {
    if (win.webContents.getURL() && win.webContents.getURL() !== 'about:blank') e.preventDefault()
  })
  win.webContents.on('will-frame-navigate', (d) => {
    if (d.isMainFrame) return
    if (!shouldAllowFrameNavigation({
      url: d.url,
      isMainFrame: d.isMainFrame,
      isInitiatedByMainFrame: d.initiator != null && d.initiator === win.webContents.mainFrame,
      frameUrl: d.frame?.url,
      initiatorUrl: d.initiator?.url,
      allowedEmbedOrigins: [new URL(${JSON.stringify(openArtifactsEmbedUrl)}).origin],
    })) {
      d.preventDefault()
    }
  })
  app.on('before-quit', () => { popout?.dispose(); registry.dispose() })
  return win.loadURL('about:blank')
})
`
  writeFileSync(mainEntrySrc, mainCode, 'utf8')

  const preloadCode = `
import { contextBridge, ipcRenderer } from 'electron'
import { ARTIFACTS_REQUEST, type ArtifactRequest } from ${JSON.stringify(join(desktop, 'src/shared/artifacts.ts'))}
import { MCP_APPS_REQUEST, type McpAppsRequest } from ${JSON.stringify(join(desktop, 'src/shared/mcp-apps.ts'))}
const askArtifacts = (request: ArtifactRequest) => ipcRenderer.invoke(ARTIFACTS_REQUEST, request)
const askMcpApps = (request: McpAppsRequest) => ipcRenderer.invoke(MCP_APPS_REQUEST, request)
contextBridge.exposeInMainWorld('__realArtifactsBridge', {
  register: (input: unknown) => askArtifacts({ method: 'register', input } as ArtifactRequest),
  update: (input: unknown) => askArtifacts({ method: 'update', input } as ArtifactRequest),
  setNetwork: (token: string, allowNetwork: boolean) => askArtifacts({ method: 'setNetwork', token, allowNetwork }),
  revoke: (token: string) => askArtifacts({ method: 'revoke', token }),
  revokeScope: (scope: string) => askArtifacts({ method: 'revokeScope', scope }),
  list: (scope?: string) => askArtifacts({ method: 'list', scope }),
  openPopout: (token: string, title?: string) => askArtifacts({ method: 'openPopout', token, title }),
  openPopoutUrl: (input: unknown) => askArtifacts({ method: 'openPopoutUrl', input } as ArtifactRequest),
  openMcpAppPopout: (input: unknown) => askArtifacts({ method: 'openMcpAppPopout', input } as ArtifactRequest),
  openInBrowser: (token: string) => askArtifacts({ method: 'openInBrowser', token }),
  readText: (token: string) => askArtifacts({ method: 'readText', token }),
  saveFile: (input: unknown) => askArtifacts({ method: 'saveFile', input } as ArtifactRequest),
  copyImage: (input: unknown) => askArtifacts({ method: 'copyImage', input } as ArtifactRequest),
})
contextBridge.exposeInMainWorld('__realMcpAppsBridge', {
  fetchUiResource: (input: unknown) => askMcpApps({ method: 'fetchUiResource', input } as McpAppsRequest),
  callServerTool: (input: unknown) => askMcpApps({ method: 'callServerTool', input } as McpAppsRequest),
  openExternalLink: (input: unknown) => askMcpApps({ method: 'openExternalLink', input } as McpAppsRequest),
})
contextBridge.exposeInMainWorld('__oaServerConfig', {
  embedUrl: ${JSON.stringify(openArtifactsEmbedUrl)},
  viewUrl: ${JSON.stringify(openArtifactsViewUrl)},
})
contextBridge.exposeInMainWorld('__finalPopoutProbe', {
  info: () => ipcRenderer.invoke('final:popout-info'),
  clickMcpReset: () => ipcRenderer.invoke('final:click-mcp-popout-reset'),
  closeAll: () => ipcRenderer.invoke('final:close-popouts'),
})
`
  writeFileSync(preloadEntrySrc, preloadCode, 'utf8')

  const velaInternalDist = resolve(desktop, '../../packages/vela/dist')
  const mainBuild = await Bun.build({
    entrypoints: [mainEntrySrc],
    outdir: scratch,
    naming: 'electron.cjs',
    target: 'node',
    format: 'cjs',
    external: ['electron'],
    plugins: [
      {
        name: 'vela-internal-alias',
        setup(build) {
          build.onResolve(
            { filter: /^@glows777\/vela\/internal\// },
            (args) => ({
              path: join(
                velaInternalDist,
                `${args.path.slice('@glows777/vela/internal/'.length)}.js`,
              ),
            }),
          )
        },
      },
    ],
  })
  if (!mainBuild.success) {
    throw new Error(mainBuild.logs.map((l) => l.message).join('\n'))
  }

  const preloadBuild = await Bun.build({
    entrypoints: [preloadEntrySrc],
    outdir: scratch,
    naming: 'preload.cjs',
    target: 'node',
    format: 'cjs',
    external: ['electron'],
  })
  if (!preloadBuild.success) {
    throw new Error(preloadBuild.logs.map((l) => l.message).join('\n'))
  }

  await Bun.write(
    join(scratch, 'index.html'),
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: vela-artifact:; font-src 'self'; connect-src 'self' ws://127.0.0.1:*; frame-src vela-artifact: http://127.0.0.1:*; object-src 'none'; base-uri 'none'; form-action 'none'" />
    <link rel="stylesheet" href="main.css" />
  </head>
  <body>
    <div id="root"></div>
    <script defer src="main.js"></script>
  </body>
</html>`,
  )
}
