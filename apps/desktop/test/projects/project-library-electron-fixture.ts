import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import { bundleDesktopMain } from '../../../../scripts/preload-vela-internal.ts'
import { PROJECT_LABEL_KEY } from '../../src/shared/projects.ts'
import {
  ensureTestRendererBundle,
  initialSettings,
} from '../renderer-test-harness.ts'
import { installUpdates } from '../renderer-updates.ts'

export async function waitUntil(
  check: () => Promise<boolean>,
  label: string,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(40)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

export type ProjectLibraryElectronHarness = {
  scratch: string
  libraryRoot: string
  linkedRoot: string
  app: ElectronApplication
  page: Page
  close: () => Promise<void>
}

export async function launchProjectLibraryElectron(options: {
  prefix: string
  linkedFolderId?: string
  linkedFolderName?: string
  setupFiles: (roots: { libraryRoot: string; linkedRoot: string }) => void
}): Promise<ProjectLibraryElectronHarness> {
  const scratch = await mkdtemp(join(tmpdir(), options.prefix))
  const libraryRoot = join(scratch, 'library')
  const linkedRoot = join(scratch, options.linkedFolderName ?? 'linked-folder')
  mkdirSync(join(libraryRoot, 'Artifacts'), { recursive: true })
  mkdirSync(linkedRoot, { recursive: true })
  options.setupFiles({ libraryRoot, linkedRoot })

  const desktop = resolve(import.meta.dir, '../..')
  await ensureTestRendererBundle(desktop, scratch)

  const mainSrc = join(scratch, 'lib-main.ts')
  const preloadSrc = join(scratch, 'lib-preload.ts')
  const linkedFolderId = options.linkedFolderId ?? ''

  writeFileSync(
    mainSrc,
    `
import { app, BrowserWindow, ipcMain, session } from 'electron'
import path from 'node:path'
import { setupArtifactsIpc } from ${JSON.stringify(join(desktop, 'src/main/artifacts/ipc.ts'))}
import { createArtifactPopoutController } from ${JSON.stringify(join(desktop, 'src/main/artifacts/popout.ts'))}
import { installArtifactProtocol, registerArtifactScheme, shouldAllowFrameNavigation } from ${JSON.stringify(join(desktop, 'src/main/artifacts/protocol.ts'))}
import { createArtifactRegistry } from ${JSON.stringify(join(desktop, 'src/main/artifacts/registry.ts'))}
import { createArtifactWorkspaceProxy } from ${JSON.stringify(join(desktop, 'src/main/artifacts/workspace-proxy.ts'))}
import { readLibraryFileChunk } from ${JSON.stringify(join(desktop, 'src/main/projects/library-content.ts'))}
import { createSubframeNavigationGuard } from ${JSON.stringify(join(desktop, 'src/main/window-bounds.ts'))}

registerArtifactScheme()

app.whenReady().then(() => {
  const libraryRoot = ${JSON.stringify(libraryRoot)}
  const linkedRoot = ${JSON.stringify(linkedRoot)}
  const linkedFolderId = ${JSON.stringify(linkedFolderId)}
  const registry = createArtifactRegistry()
  const proxy = createArtifactWorkspaceProxy({})
  installArtifactProtocol(session.defaultSession, registry, proxy)
  const popout = createArtifactPopoutController({ registry, workspaceProxy: proxy })
  setupArtifactsIpc({
    registry,
    getWorkspaceResolver: () => ({}),
    openPopout: (h, t) => popout.open(h, t),
    closePopoutByToken: (tok) => popout.closeByToken(tok),
    closePopoutByScope: (s) => popout.closeByScope(s),
    openInBrowser: (tok) => popout.openInBrowser(tok),
    readText: (tok) => popout.readText(tok),
    saveFile: (i, ctx) => popout.saveFile(i, ctx),
    copyImage: (i) => popout.copyImage(i),
  })

  ipcMain.handle('test:read-library-file', async (_e, relPath: string, offset: number, maxBytes: number) => {
    const linkedPrefix = linkedFolderId ? \`@linked/\${linkedFolderId}/\` : ''
    if (linkedPrefix && relPath.startsWith(linkedPrefix)) {
      const sub = relPath.slice(linkedPrefix.length)
      return readLibraryFileChunk({
        fileAbsPath: path.join(linkedRoot, sub),
        displayPath: relPath,
        fileName: path.posix.basename(sub),
        source: 'linked',
        linkedFolderId,
        offset,
        maxBytes,
      })
    }
    return readLibraryFileChunk({
      fileAbsPath: path.join(libraryRoot, relPath),
      displayPath: relPath,
      fileName: path.posix.basename(relPath),
      source: 'managed',
      offset,
      maxBytes,
    })
  })

  const win = new BrowserWindow({
    show: process.platform === 'linux',
    width: 1360,
    height: 860,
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
    if (win.webContents.getURL() && win.webContents.getURL() !== 'about:blank') {
      e.preventDefault()
    }
  })
  const guardSubframeNavigation = createSubframeNavigationGuard({
    getMainFrame: () => win.webContents.mainFrame,
    shouldAllow: (details) => shouldAllowFrameNavigation(details),
  })
  win.webContents.on('will-frame-navigate', guardSubframeNavigation)
  win.webContents.on('will-redirect', guardSubframeNavigation)

  app.on('before-quit', () => {
    popout.dispose()
    registry.dispose()
  })
  return win.loadURL('about:blank')
})
`,
  )

  writeFileSync(
    preloadSrc,
    `
import { contextBridge, ipcRenderer } from 'electron'
import { ARTIFACTS_REQUEST, type ArtifactRequest } from ${JSON.stringify(join(desktop, 'src/shared/artifacts.ts'))}
const askArtifacts = (request: ArtifactRequest) => ipcRenderer.invoke(ARTIFACTS_REQUEST, request)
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
contextBridge.exposeInMainWorld('__testReadLibraryFile', (relPath: string, offset: number, maxBytes: number) =>
  ipcRenderer.invoke('test:read-library-file', relPath, offset, maxBytes),
)
`,
  )

  await bundleDesktopMain(mainSrc, scratch, 'electron.cjs', 'cjs')
  const preloadBuild = await Bun.build({
    entrypoints: [preloadSrc],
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

  const app = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron'),
    env: {
      HOME: scratch,
      TMPDIR: scratch,
      VELA_DIR: join(scratch, 'data'),
      VELA_OFFLINE: '1',
      PATH: process.env.PATH,
    },
    args: [
      ...(process.platform === 'linux' ? ['--ozone-platform=headless'] : []),
      `--user-data-dir=${join(scratch, 'profile')}`,
      join(scratch, 'electron.cjs'),
    ],
  })
  const page = await app.firstWindow()
  await page.addInitScript(installUpdates)
  await page.setViewportSize({ width: 1360, height: 860 })
  page.setDefaultTimeout(process.env.CI ? 15_000 : 10_000)

  return {
    scratch,
    libraryRoot,
    linkedRoot,
    app,
    page,
    close: async () => {
      try {
        await app.close()
      } finally {
        await rm(scratch, { recursive: true, force: true })
      }
    },
  }
}

export function createProjectLibraryE2EBridgeArgs(options: {
  slug: string
  name: string
  goal: string
  now: number
  repoId: string
  branch: string
}) {
  const { slug, name, goal, now, repoId, branch } = options
  return {
    settingsArg: initialSettings,
    nowMs: now,
    projLabelKey: PROJECT_LABEL_KEY,
    baseProject: {
      schemaVersion: 1 as const,
      id: `proj-${slug}`,
      slug,
      name,
      goal,
      repos: [
        {
          id: repoId,
          path: '/Users/dev/codes/Vela',
          machine: null,
          defaultBranch: 'main',
        },
      ],
      engineDefaults: {
        coordinator: { engine: 'claude' as const, model: 'claude-sonnet-4-6' },
        defaultThread: { engine: 'codex' as const, model: 'gpt-5.4' },
      },
      useAccountMemory: true,
      p2pEnabled: false,
      autoSleepIdleThreads: true,
      worktreeSetupScript: '',
      pinned: true,
      archived: false,
      mainTerminalAddress: `main-${slug}`,
      createdAt: now - 300_000,
      updatedAt: now - 60_000,
    },
    baseTerminal: {
      address: 'base',
      machine: null,
      engine: 'claude' as const,
      name: 'base',
      title: 'base',
      labels: { 'herdr.space': 'sp-1', 'vela.gui': '1' },
      argv: ['claude'],
      cwd: '/Users/dev/codes/Vela',
      state: 'live' as const,
      created_ms: now - 60_000,
      finished_ms: null,
      pid: 100,
      parent: null,
      cols: 120,
      rows: 36,
      keep: true,
      reason: null,
      exit_code: null,
      signal: null,
      turn: 1,
      reported: true,
      status: { state: 'idle' as const, app: 'claude' },
      status_ms: now - 5_000,
      records: {},
      foreground: {
        pid: 101,
        name: 'claude',
        argv: ['claude'],
        cwd: '/Users/dev/codes/Vela',
      },
      first_message: null,
      template: null,
      identity: 'id-base',
    },
    dirtyInspection: {
      machine: null,
      isGitRepo: true,
      isWorktree: true,
      repoRoot: '/Users/dev/codes/Vela',
      worktreePath: `/fixture/wt/${slug}/th-1`,
      branchName: branch,
      detached: false,
      defaultBranch: 'main',
      headSha: 'abc1234',
      dirty: false,
      dirtyCount: 0,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      dirtyFiles: [],
      unpushedCount: 0,
      aheadOfDefaultCount: 0,
      landed: false,
      landedState: {
        landed: false,
        reason: 'unmerged' as const,
        headSha: 'abc1234',
        baseRef: 'main',
        baseSha: 'def5678',
        cached: false,
      },
    },
    gitStatus: {
      branch,
      ahead: 0,
      behind: 0,
      files: [],
    },
  }
}
