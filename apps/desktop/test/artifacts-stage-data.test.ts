import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { $ } from 'bun'
import { _electron, type ElectronApplication } from 'playwright'

type ProbeState = {
  activeTokens: string[]
  registerCalls: Array<{ scope: string; path: string; token: string }>
  updateCalls: Array<{ token: string; content: string }>
  revokedTokens: string[]
  readCount: number
  pendingReadPaths: string[]
  pendingRegisterCount: number
  token: string | null
  scope: string | null
  sourceText: string
  loadError: unknown
}

type StageProbeApi = {
  setProps: (patch: Record<string, unknown>) => void
  makeItem: (id: string, path: string) => Record<string, unknown>
  unmount: () => void
  setDeferRegister: (v: boolean) => void
  getState: () => ProbeState
  resolveRead: (idx: number, content: string) => void
  resolvePendingRegister: (idx: number) => void
}

type ProbeWindow = Window & { __probe: StageProbeApi }

let scratch = ''
let app: ElectronApplication | undefined

afterEach(async () => {
  try {
    await app?.close()
  } finally {
    app = undefined
    if (scratch) {
      await rm(scratch, { recursive: true, force: true })
      scratch = ''
    }
  }
}, 20_000)

describe('useArtifactStageData real React lifecycle & concurrency invariants', () => {
  test('serializes in-flight reload, guards scope switches with reloadNonce > 0, avoids duplicate code-mode reads, and revokes every token on fast switch & unmount', async () => {
    const desktopRoot = resolve(import.meta.dir, '..')
    scratch = await mkdtemp(join(tmpdir(), 'vela-stage-data-'))
    const entryTsx = join(scratch, 'probe.tsx')
    const hookPath = join(
      desktopRoot,
      'src/renderer/artifacts/use-artifact-stage-data.ts',
    )

    await Bun.write(
      entryTsx,
      `
import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { useArtifactStageData } from ${JSON.stringify(hookPath)}

type Deferred<T> = {
  promise: Promise<T>
  resolve: (v: T) => void
  reject: (e: unknown) => void
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

let seq = 0
const activeTokens = new Set<string>()
const registerCalls: Array<{ scope: string; path: string; token: string }> = []
const updateCalls: Array<{ token: string; content: string }> = []
const revokedTokens: string[] = []
const readQueue: Array<{ path: string; d: Deferred<any> }> = []
const pendingRegisters: Array<{ token: string; d: Deferred<any> }> = []
let deferRegister = false

;(window as unknown as { vela: unknown }).vela = {
  artifacts: {
    register: async (input: any) => {
      const token = String(++seq).padStart(32, '0')
      const handle = {
        token,
        scope: input.scope,
        url: 'vela-artifact://' + token + '/index.html',
        origin: 'vela-artifact://' + token,
        kind: 'html',
        title: input.title ?? 'Artifact',
        mime: input.mime ?? 'text/html; charset=utf-8',
        allowNetwork: false,
        source: input.source,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      registerCalls.push({
        scope: input.scope,
        path: input.source?.messageId ?? '',
        token,
      })
      if (deferRegister) {
        const d = deferred<any>()
        pendingRegisters.push({ token, d })
        await d.promise
      }
      activeTokens.add(token)
      return handle
    },
    update: async (input: { token: string; content?: string }) => {
      updateCalls.push({ token: input.token, content: input.content ?? '' })
      if (!activeTokens.has(input.token)) {
        throw new Error('Updated revoked token: ' + input.token)
      }
      return {
        token: input.token,
        scope: 'updated',
        url: 'vela-artifact://' + input.token + '/index.html',
        origin: 'vela-artifact://' + input.token,
        kind: 'html',
        title: 'Updated',
        mime: 'text/html; charset=utf-8',
        allowNetwork: true,
        source: { kind: 'inline', messageId: 'm', blockIndex: 0, language: 'html' },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
    },
    revoke: async (token: string) => {
      revokedTokens.push(token)
      activeTokens.delete(token)
      return true
    },
  },
}

const readLibraryFile = (_projectKey: string, targetPath: string) => {
  const d = deferred<any>()
  readQueue.push({ path: targetPath, d })
  return d.promise
}

function makeFileResult(path: string, content: string) {
  return {
    path,
    name: path.split('/').pop() ?? 'doc.html',
    source: 'managed' as const,
    mimeType: 'text/html',
    isBinary: false,
    encoding: 'utf8' as const,
    content,
    offset: 0,
    bytesRead: content.length,
    totalBytes: content.length,
    nextOffset: content.length,
    hasMore: false,
    truncated: false,
    updatedAt: Date.now(),
  }
}

function makeItem(id: string, path: string) {
  return {
    id,
    groupKey: id,
    version: 1,
    versionCount: 1,
    title: path,
    kind: 'html' as const,
    kindLabel: 'Interactive',
    codeLanguage: 'html',
    messageId: 'm1',
    inlineBlockCard: false,
    source: {
      kind: 'project-library' as const,
      projectKey: 'apollo',
      path,
      mime: 'text/html; charset=utf-8',
    },
  }
}

let setPropsFn: ((next: any) => void) | null = null
let unmountFn: (() => void) | null = null
let latestStage: any = null

function Harness() {
  const [props, setProps] = useState({
    scope: 'project:a',
    active: makeItem('a1', 'Artifacts/a.html') as any,
    mode: 'preview' as 'preview' | 'code',
    reloadNonce: 0,
  })
  setPropsFn = (patch: any) => setProps((prev) => ({ ...prev, ...patch }))
  const stage = useArtifactStageData({
    ...props,
    readLibraryFile,
  })
  latestStage = stage
  return (
    <div
      data-probe="stage"
      data-token={stage.handle?.token ?? ''}
      data-scope={stage.handle?.scope ?? ''}
      data-source={stage.sourceText}
      data-error={stage.loadError ? JSON.stringify(stage.loadError) : ''}
    >
      ready
    </div>
  )
}

const root = createRoot(document.getElementById('root')!)
unmountFn = () => root.unmount()
root.render(
  <StrictMode>
    <Harness />
  </StrictMode>,
)

;(window as unknown as { __probe: unknown }).__probe = {
  setProps: (patch: any) => setPropsFn?.(patch),
  makeItem,
  unmount: () => unmountFn?.(),
  setDeferRegister: (v: boolean) => {
    deferRegister = v
  },
  getState: () => ({
    activeTokens: [...activeTokens],
    registerCalls: [...registerCalls],
    updateCalls: [...updateCalls],
    revokedTokens: [...revokedTokens],
    readCount: readQueue.length,
    pendingReadPaths: readQueue.map((r) => r.path),
    pendingRegisterCount: pendingRegisters.length,
    token: latestStage?.handle?.token ?? null,
    scope: latestStage?.handle?.scope ?? null,
    sourceText: latestStage?.sourceText ?? '',
    loadError: latestStage?.loadError ?? null,
  }),
  resolveRead: (idx: number, content: string) => {
    const entry = readQueue[idx]
    if (!entry) throw new Error('Missing read index ' + idx)
    entry.d.resolve(makeFileResult(entry.path, content))
  },
  resolvePendingRegister: (idx: number) => {
    const entry = pendingRegisters[idx]
    if (!entry) throw new Error('Missing pending register index ' + idx)
    entry.d.resolve(undefined)
  },
}
`,
    )

    await symlink(
      join(desktopRoot, 'node_modules'),
      join(scratch, 'node_modules'),
    )
    await $`bunx --no-install vite build --config vite.test-renderer.config.mjs --outDir ${scratch} --mode development --logLevel error`
      .cwd(desktopRoot)
      .env({
        ...process.env,
        VELA_TEST_ENTRY: entryTsx,
        VELA_TEST_NAME: 'probe',
      })
      .quiet()

    await Bun.write(
      join(scratch, 'index.html'),
      '<!doctype html><meta charset="utf-8"><div id="root"></div><script defer src="probe.js"></script>',
    )
    const entry = join(scratch, 'electron.cjs')
    await Bun.write(
      entry,
      `const { app, BrowserWindow } = require('electron')
app.whenReady().then(() => {
  const win = new BrowserWindow({ show: false, width: 800, height: 600, webPreferences: { backgroundThrottling: false } })
  return win.loadURL('about:blank')
})`,
    )

    app = await _electron.launch({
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
        entry,
      ],
    })

    const page = await app.firstWindow()
    await page.goto(pathToFileURL(join(scratch, 'index.html')).href)
    await page.locator('[data-probe="stage"]').waitFor({ state: 'attached' })

    const waitTick = async () => {
      await page.evaluate(() => new Promise((r) => setTimeout(r, 30)))
    }
    const readProbeState = () =>
      page.evaluate(() => (window as unknown as ProbeWindow).__probe.getState())

    // (a) Reload while initial load is still in flight (including StrictMode mount):
    const beforeReload = await readProbeState()
    const initialReadIdx = beforeReload.readCount - 1
    expect(beforeReload.readCount).toBeGreaterThanOrEqual(1)

    await page.evaluate(() =>
      (window as unknown as ProbeWindow).__probe.setProps({ reloadNonce: 1 }),
    )
    await waitTick()
    const afterReloadTrigger = await readProbeState()
    const reloadReadIdx = afterReloadTrigger.readCount - 1
    expect(reloadReadIdx).toBeGreaterThan(initialReadIdx)

    // Resolve reload read FIRST, then resolve stale initial reads AFTER!
    await page.evaluate(
      ({ rIdx, iIdx }) => {
        const probe = (window as unknown as ProbeWindow).__probe
        probe.resolveRead(rIdx, '<html>v2-reload</html>')
        for (let i = 0; i <= iIdx; i++) {
          probe.resolveRead(i, '<html>v1-stale</html>')
        }
      },
      { rIdx: reloadReadIdx, iIdx: initialReadIdx },
    )
    await waitTick()

    const settledAfterRace = await readProbeState()
    expect(settledAfterRace.sourceText).toBe('<html>v2-reload</html>')
    expect(settledAfterRace.activeTokens).toHaveLength(1)
    expect(settledAfterRace.token).toBe(settledAfterRace.activeTokens[0]!)
    expect(settledAfterRace.loadError).toBeNull()

    // (b) Switching mode -> 'code' on UTF-8 framed Library HTML triggers ZERO duplicate read!
    const readsBeforeCode = settledAfterRace.readCount
    await page.evaluate(() =>
      (window as unknown as ProbeWindow).__probe.setProps({ mode: 'code' }),
    )
    await waitTick()
    const afterCodeMode = await readProbeState()
    expect(afterCodeMode.readCount).toBe(readsBeforeCode)
    expect(afterCodeMode.sourceText).toBe('<html>v2-reload</html>')

    // (c) Changing scope while reloadNonce > 0 revokes old token, NEVER calls update on revoked token,
    //     and registers a single fresh token for the new scope!
    const prevToken = afterCodeMode.token!
    await page.evaluate(() =>
      (window as unknown as ProbeWindow).__probe.setProps({
        scope: 'project:b',
        mode: 'preview',
      }),
    )
    await waitTick()
    const afterScopeSwitch = await readProbeState()
    expect(afterScopeSwitch.revokedTokens).toContain(prevToken)
    expect(afterScopeSwitch.updateCalls).toHaveLength(0)

    await page.evaluate((idx) => {
      ;(window as unknown as ProbeWindow).__probe.resolveRead(
        idx,
        '<html>scope-b</html>',
      )
    }, afterScopeSwitch.readCount - 1)
    await waitTick()
    const settledScopeB = await readProbeState()
    expect(settledScopeB.scope).toBe('project:b')
    expect(settledScopeB.sourceText).toBe('<html>scope-b</html>')
    expect(settledScopeB.activeTokens).toHaveLength(1)
    expect(settledScopeB.loadError).toBeNull()

    // (d) Fast switch while register() itself is in flight + unmount -> zero leaked tokens!
    await page.evaluate(() => {
      const probe = (window as unknown as ProbeWindow).__probe
      probe.setDeferRegister(true)
      const itemC = probe.makeItem('c1', 'Artifacts/c.html')
      probe.setProps({ active: itemC })
    })
    await waitTick()
    const midC = await readProbeState()
    await page.evaluate((idx) => {
      ;(window as unknown as ProbeWindow).__probe.resolveRead(
        idx,
        '<html>item-c</html>',
      )
    }, midC.readCount - 1)
    await waitTick()

    await page.evaluate(() => {
      const probe = (window as unknown as ProbeWindow).__probe
      const itemD = probe.makeItem('d1', 'Artifacts/d.html')
      probe.setProps({ active: itemD })
    })
    await waitTick()
    const midD = await readProbeState()
    await page.evaluate(
      ({ readIdx, regCount }) => {
        const probe = (window as unknown as ProbeWindow).__probe
        probe.setDeferRegister(false)
        probe.resolveRead(readIdx, '<html>item-d</html>')
        for (let i = 0; i < regCount; i++) {
          probe.resolvePendingRegister(i)
        }
      },
      {
        readIdx: midD.readCount - 1,
        regCount: midD.pendingRegisterCount,
      },
    )
    await waitTick()

    const settledD = await readProbeState()
    expect(settledD.sourceText).toBe('<html>item-d</html>')
    expect(settledD.activeTokens).toHaveLength(1)
    expect(settledD.token).toBe(settledD.activeTokens[0]!)

    // Unmount revokes the final active token -> 0 leaked tokens!
    await page.evaluate(() =>
      (window as unknown as ProbeWindow).__probe.unmount(),
    )
    await waitTick()
    const afterUnmount = await readProbeState()
    expect(afterUnmount.activeTokens).toEqual([])
  }, 45_000)
})
