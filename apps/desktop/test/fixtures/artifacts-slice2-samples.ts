/**
 * Sample HTML/SVG/PNG/PDF/Markdown assets and real Electron `vela-artifact://`
 * main+preload harness builder for Slice 2 E2E tests.
 */

import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

export const SAMPLE_PDF_BYTES = Buffer.from(
  [
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 180] /Contents 4 0 R >> endobj',
    '4 0 obj << /Length 44 >> stream',
    'BT /F1 12 Tf 40 100 Td (Vela Artifact PDF) Tj ET',
    'endstream endobj',
    'xref',
    '0 5',
    '0000000000 65535 f ',
    '0000000009 00000 n ',
    '0000000058 00000 n ',
    '0000000115 00000 n ',
    '0000000201 00000 n ',
    'trailer << /Size 5 /Root 1 0 R >>',
    'startxref',
    '295',
    '%%EOF',
  ].join('\n'),
  'utf8',
)

export const SAMPLE_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 180" width="360" height="180" aria-label="Sandbox Isolation Diagram">',
  '  <title>Sandbox Isolation Diagram</title>',
  '  <rect x="12" y="16" width="336" height="148" rx="14" fill="#f1f4f2" stroke="#2b6369" stroke-width="1.5"/>',
  '  <rect x="34" y="56" width="120" height="68" rx="10" fill="#ffffff" stroke="#94a8a4"/>',
  '  <text x="94" y="95" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#122f30">Desktop Host</text>',
  '  <rect x="206" y="56" width="120" height="68" rx="10" fill="#d6efe0" stroke="#2b6369"/>',
  '  <text x="266" y="95" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#0f3331">Artifact Frame</text>',
  '  <path d="M154 90 L204 90" stroke="#2b6369" stroke-width="2"/>',
  '</svg>',
].join('\n')

export const INTERACTIVE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Launch Readiness Board</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      margin: 0;
      padding: 28px;
      font-family: var(--vela-family-sans, -apple-system, BlinkMacSystemFont, sans-serif);
      background: var(--vela-paper, #ffffff);
      color: var(--vela-ink, #122f30);
    }
    .shell { max-width: 640px; margin: 0 auto; }
    .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 20px; }
    .metric { padding: 14px 16px; border-radius: 12px; border: 1px solid var(--vela-paper-edge, rgba(18,47,48,0.12)); background: var(--vela-white, #fafbfa); }
  </style>
</head>
<body>
  <main class="shell">
    <h1>Launch Readiness Board</h1>
    <div class="grid">
      <div class="metric" id="metric-checks"><div>Checks passing</div><div class="val">18 / 18</div></div>
      <div class="metric" id="metric-latency"><div>First paint</div><div class="val">42 ms</div></div>
      <div class="metric" id="metric-leaks"><div>Active leaks</div><div class="val">0</div></div>
    </div>
    <button id="crash-btn" type="button">Trigger error</button>
  </main>
  <script>
    document.getElementById('crash-btn').addEventListener('click', function () {
      setTimeout(function () {
        throw new Error('Preview calculation failed on row 3');
      }, 0);
    });
  </script>
</body>
</html>`

export const SAMPLE_MD_WITH_MERMAID = [
  '# Release Architecture',
  '',
  'The desktop preview pipeline renders Mermaid diagrams directly in Paper & Ink.',
  '',
  '```mermaid',
  'flowchart LR',
  '  A[Markdown] --> B[Diagram]',
  '  B --> C[Preview]',
  '```',
  '',
  'All remote workspace files flow through the same isolated protocol.',
].join('\n')

export const PLUMBING_DENYLIST = [
  'vela-artifact://',
  'mermaid@13',
  'open-artifacts',
  'SEP-1865',
  'CSP strict',
]

/** Seeds the temporary local workspace directory with realistic previewable & code files. */
export function seedLocalArtifactWorkspace(scratch: string): string {
  mkdirSync(join(scratch, 'workspace'), { recursive: true })
  const localWorkspace = realpathSync(join(scratch, 'workspace'))
  for (const dir of ['demo', 'docs', 'assets', 'src']) {
    mkdirSync(join(localWorkspace, dir), { recursive: true })
  }
  writeFileSync(
    join(localWorkspace, 'demo/board.html'),
    INTERACTIVE_HTML,
    'utf8',
  )
  writeFileSync(
    join(localWorkspace, 'assets/isolation.svg'),
    SAMPLE_SVG,
    'utf8',
  )
  writeFileSync(
    join(localWorkspace, 'assets/preview.png'),
    Buffer.from(SAMPLE_PNG_BASE64, 'base64'),
  )
  writeFileSync(join(localWorkspace, 'docs/summary.pdf'), SAMPLE_PDF_BYTES)
  writeFileSync(
    join(localWorkspace, 'docs/architecture.md'),
    SAMPLE_MD_WITH_MERMAID,
    'utf8',
  )
  writeFileSync(
    join(localWorkspace, 'src/index.ts'),
    'export const version = "0.14.14"\n',
    'utf8',
  )
  return localWorkspace
}

/** Compiles Electron main + preload bundles installing the real `vela-artifact://` sandbox & popout controller. */
export async function buildSlice2ElectronHarness(
  desktop: string,
  scratch: string,
  localWorkspace: string,
): Promise<void> {
  const mainEntrySrc = join(scratch, 's2-electron-main.ts')
  const preloadEntrySrc = join(scratch, 's2-preload.ts')

  const mainCode = `
import path from 'node:path'
import { app, BrowserWindow, ipcMain, session } from 'electron'
import { setupArtifactsIpc } from ${JSON.stringify(join(desktop, 'src/main/artifacts/ipc.ts'))}
import { createArtifactPopoutController } from ${JSON.stringify(join(desktop, 'src/main/artifacts/popout.ts'))}
import { isArtifactPopoutWindow } from ${JSON.stringify(join(desktop, 'src/main/artifacts/popout-model.ts'))}
import { installArtifactProtocol, registerArtifactScheme, shouldAllowFrameNavigation } from ${JSON.stringify(join(desktop, 'src/main/artifacts/protocol.ts'))}
import { createSubframeNavigationGuard } from ${JSON.stringify(join(desktop, 'src/main/window-bounds.ts'))}
import { createArtifactRegistry } from ${JSON.stringify(join(desktop, 'src/main/artifacts/registry.ts'))}
import { createArtifactWorkspaceProxy } from ${JSON.stringify(join(desktop, 'src/main/artifacts/workspace-proxy.ts'))}

const LOCAL_CWD = ${JSON.stringify(localWorkspace)}
const REMOTE_FILES: Record<string, Buffer> = {
  '/remote/repo/docs/remote-report.pdf': Buffer.from(${JSON.stringify(SAMPLE_PDF_BYTES.toString('base64'))}, 'base64'),
  '/remote/repo/assets/remote-shot.png': Buffer.from(${JSON.stringify(SAMPLE_PNG_BASE64)}, 'base64'),
  '/remote/repo/demo/remote-app.html': Buffer.from(${JSON.stringify(INTERACTIVE_HTML)}, 'utf8'),
}

registerArtifactScheme()

const fakeHerdrClient = {
  getSnapshot() {
    const mkTerm = (address: string, machine: string | null, cwd: string, space: string) => ({
      address, machine, id: address, name: null, title: address, state: 'live', cwd, argv: ['claude'],
      pid: 1001, cols: 120, rows: 36, parent: null, created_ms: 1700000000000, exit_code: null,
      turn: 3, engine: 'claude', status: { state: 'idle', app: 'claude' }, status_ms: 1700000010000,
      foreground: { name: 'claude', argv: ['claude'], cwd }, labels: { 'herdr.space': space },
      records: {}, unread: false,
    })
    return {
      connection: 'connected', socketPath: '/tmp/herdr.sock', version: '0.1.23', coreName: 'herdr-core',
      features: ['v1'], herdrAppAvailable: false, machines: [{ name: 'rohan', status: 'online' }],
      templates: [], docs: {}, sessionTitles: {},
      terminals: [
        mkTerm('t-artifacts', null, LOCAL_CWD, 'sp-vela'),
        mkTerm('rohan/t-remote', 'rohan', '/remote/repo', 'sp-remote'),
      ],
    }
  },
  async machineExec(opts: { argv: string[] }) {
    const argv = opts.argv
    const target = argv.at(-1) ?? ''
    if (argv[0] === 'realpath' || (argv[0] === 'sh' && argv.join(' ').includes('realpath'))) {
      const out = (target || '/remote/repo') + '\\n'
      return { stdout: out, stderr: '', stdoutBytes: Buffer.from(out), code: 0, timed_out: false, truncated: false }
    }
    if (argv[0] === 'ls' && argv[1] === '-ld') {
      if (target in REMOTE_FILES) {
        const out = '-rw-r--r-- 1 demo staff 100 Dec 20 ' + target + '\\n'
        return { stdout: out, stderr: '', stdoutBytes: Buffer.from(out), code: 0, timed_out: false, truncated: false }
      }
      return { stdout: '', stderr: 'No such file', stdoutBytes: Buffer.alloc(0), code: 1, timed_out: false, truncated: false }
    }
    const buf = REMOTE_FILES[target]
    if (!buf) return { stdout: '', stderr: 'No such file', stdoutBytes: Buffer.alloc(0), code: 1, timed_out: false, truncated: false }
    if (argv[0] === 'wc' && argv[1] === '-c') {
      const out = String(buf.byteLength) + ' ' + target + '\\n'
      return { stdout: out, stderr: '', stdoutBytes: Buffer.from(out), code: 0, timed_out: false, truncated: false }
    }
    if (argv[0] === 'head' && argv[1] === '-c') {
      return { stdout: buf.toString('utf8'), stderr: '', stdoutBytes: buf, code: 0, timed_out: false, truncated: false }
    }
    return { stdout: '', stderr: 'unsupported', stdoutBytes: Buffer.alloc(0), code: 1, timed_out: false, truncated: false }
  },
}

app.whenReady().then(() => {
  const getResolver = () => ({ getHerdrClient: () => fakeHerdrClient as never, resolveSessionCwd: () => LOCAL_CWD })
  let popout: ReturnType<typeof createArtifactPopoutController> | undefined
  const registry = createArtifactRegistry({ onRevoke: (t) => { popout?.closeByToken(t) } })
  const proxy = createArtifactWorkspaceProxy(getResolver)
  popout = createArtifactPopoutController({ registry, workspaceProxy: proxy })
  installArtifactProtocol(session.defaultSession, registry, proxy)
  setupArtifactsIpc({
    registry,
    getWorkspaceResolver: getResolver,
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
  ipcMain.handle('s2:popout-info', async () => {
    const popouts = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && isArtifactPopoutWindow(w))
    let hasPreloadExposed = false
    for (const w of popouts) {
      if (await w.webContents.executeJavaScript('typeof window.vela !== "undefined"').catch(() => false)) {
        hasPreloadExposed = true
      }
    }
    return { count: popouts.length, hasPreloadExposed }
  })
  ipcMain.handle('s2:popout-details', async () => {
    const popouts = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && isArtifactPopoutWindow(w))
    const details: Array<{ title: string; url: string; hasUserScript: boolean; hasSvg: boolean; hasImg: boolean; hasButton: boolean; text: string }> = []
    for (const w of popouts) {
      const info = await w.webContents
        .executeJavaScript('({ hasUserScript: document.querySelectorAll("script:not([data-vela-artifact-bridge])").length > 0, hasSvg: document.querySelectorAll("svg").length > 0, hasImg: Array.from(document.querySelectorAll("img")).some((el) => String(el.getAttribute("src") || "").startsWith("data:image/")), hasButton: document.querySelectorAll("button").length > 0, text: (document.body && document.body.innerText) || "" })')
        .catch(() => ({ hasUserScript: true, hasSvg: false, hasImg: false, hasButton: true, text: '' }))
      details.push({
        title: w.getTitle(),
        url: w.webContents.getURL(),
        hasUserScript: Boolean(info.hasUserScript),
        hasSvg: Boolean(info.hasSvg),
        hasImg: Boolean(info.hasImg),
        hasButton: Boolean(info.hasButton),
        text: String(info.text || ''),
      })
    }
    return details
  })
  const win = new BrowserWindow({
    show: process.platform === 'linux', width: 1440, height: 900, useContentSize: true,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false, preload: path.join(__dirname, 'preload.cjs') },
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (e) => {
    if (win.webContents.getURL() && win.webContents.getURL() !== 'about:blank') e.preventDefault()
  })
  const guardSubframe = createSubframeNavigationGuard({
    getMainFrame: () => win.webContents.mainFrame,
    shouldAllow: (details) => shouldAllowFrameNavigation(details),
  })
  win.webContents.on('will-frame-navigate', guardSubframe)
  win.webContents.on('will-redirect', guardSubframe)
  app.on('before-quit', () => { popout?.dispose(); registry.dispose() })
  return win.loadURL('about:blank')
})
`
  writeFileSync(mainEntrySrc, mainCode, 'utf8')

  const preloadCode = `
import { contextBridge, ipcRenderer } from 'electron'
import { ARTIFACTS_REQUEST, type ArtifactRequest } from ${JSON.stringify(join(desktop, 'src/shared/artifacts.ts'))}
const ask = (request: ArtifactRequest) => ipcRenderer.invoke(ARTIFACTS_REQUEST, request)
contextBridge.exposeInMainWorld('__realArtifactsBridge', {
  register: (input: unknown) => ask({ method: 'register', input } as ArtifactRequest),
  update: (input: unknown) => ask({ method: 'update', input } as ArtifactRequest),
  setNetwork: (token: string, allowNetwork: boolean) => ask({ method: 'setNetwork', token, allowNetwork }),
  revoke: (token: string) => ask({ method: 'revoke', token }),
  revokeScope: (scope: string) => ask({ method: 'revokeScope', scope }),
  list: (scope?: string) => ask({ method: 'list', scope }),
  openPopout: (token: string, title?: string) => ask({ method: 'openPopout', token, title }),
  openPopoutUrl: (input: unknown) => ask({ method: 'openPopoutUrl', input } as ArtifactRequest),
  openMcpAppPopout: (input: unknown) => ask({ method: 'openMcpAppPopout', input } as ArtifactRequest),
  openInBrowser: (token: string) => ask({ method: 'openInBrowser', token }),
  readText: (token: string) => ask({ method: 'readText', token }),
  saveFile: (input: unknown) => ask({ method: 'saveFile', input } as ArtifactRequest),
  copyImage: (input: unknown) => ask({ method: 'copyImage', input } as ArtifactRequest),
})
contextBridge.exposeInMainWorld('__s2PopoutProbe', () => ipcRenderer.invoke('s2:popout-info'))
contextBridge.exposeInMainWorld('__s2PopoutDetails', () => ipcRenderer.invoke('s2:popout-details'))
`
  writeFileSync(preloadEntrySrc, preloadCode, 'utf8')
  await bundleArtifactElectronHarness(
    desktop,
    scratch,
    mainEntrySrc,
    preloadEntrySrc,
  )
}

export async function bundleArtifactElectronHarness(
  desktop: string,
  scratch: string,
  mainEntrySrc: string,
  preloadEntrySrc: string,
): Promise<void> {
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
