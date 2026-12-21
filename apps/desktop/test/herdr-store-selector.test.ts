import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { $ } from 'bun'
import { _electron, type ElectronApplication } from 'playwright'
import {
  getHerdrSnapshot,
  resetHerdrStoreForTest,
  sameHerdrSidebarSnapshot,
  setHerdrSnapshotForTest,
} from '../src/renderer/herdr/herdr-store.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../src/shared/herdr.ts'

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address,
    machine: null,
    engine: 'claude',
    name: null,
    title: address,
    labels: {},
    argv: ['claude'],
    cwd: '/work/vela',
    state: 'live',
    created_ms: 1_000,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'idle', app: 'claude' },
    status_ms: 2_000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

function makeSnapshot(overrides: Partial<HerdrSnapshot> = {}): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/herdr.sock',
    version: '0.1.23',
    coreName: 'herdr-core',
    features: [],
    terminals: [makeTerminal('t1'), makeTerminal('t2')],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: true,
    sessionTitles: {},
    ...overrides,
  }
}

afterEach(() => {
  resetHerdrStoreForTest()
})

describe('herdr-store granular selectors', () => {
  test('sameHerdrSidebarSnapshot ignores non-sidebar fields (version, socketPath, features, templates, error)', () => {
    const base = makeSnapshot()
    const unrelated = {
      ...base,
      version: '0.1.24',
      socketPath: '/tmp/other.sock',
      features: ['attach-v2'],
      error: 'transient warning',
    }
    expect(sameHerdrSidebarSnapshot(base, unrelated)).toBe(true)

    const changedTitles = {
      ...base,
      sessionTitles: { t1: 'Renamed session' },
    }
    expect(sameHerdrSidebarSnapshot(base, changedTitles)).toBe(false)

    setHerdrSnapshotForTest(base, true)
    expect(getHerdrSnapshot()).toBe(base)
  })

  let scratch = ''
  let app: ElectronApplication | undefined

  afterAll(async () => {
    try {
      await app?.close()
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true })
    }
  }, 15_000)

  test('useHerdrSelector isolates React re-renders on unrelated snapshot ticks', async () => {
    const desktopRoot = resolve(import.meta.dir, '..')
    scratch = await mkdtemp(join(tmpdir(), 'vela-herdr-selector-'))
    const entryTsx = join(scratch, 'probe.tsx')
    const storePath = join(desktopRoot, 'src/renderer/herdr/herdr-store.ts')
    const modelPath = join(
      desktopRoot,
      'src/renderer/herdr/herdr-sidebar-model.ts',
    )
    const agentsPath = join(
      desktopRoot,
      'src/renderer/herdr/sidebar-agents.tsx',
    )

    await Bun.write(
      entryTsx,
      `
import { createRoot } from 'react-dom/client'
import { Profiler } from 'react'
import {
  setHerdrSnapshotForTest,
  useHerdrSelector,
} from ${JSON.stringify(storePath)}
import { herdrNeedsYou } from ${JSON.stringify(modelPath)}
import { SidebarHerdrFooter } from ${JSON.stringify(agentsPath)}

const counts = { needs: 0, t1Title: 0, footer: 0 }
;(window as unknown as { __selectorCounts: typeof counts }).__selectorCounts = counts
;(window as unknown as { __pushHerdrSnapshot: typeof setHerdrSnapshotForTest }).__pushHerdrSnapshot =
  setHerdrSnapshotForTest

function NeedsProbe() {
  counts.needs += 1
  const count = useHerdrSelector((s) => herdrNeedsYou(s).length)
  return <span data-probe="needs">{count}</span>
}

function TitleProbe() {
  counts.t1Title += 1
  const title = useHerdrSelector(
    (s) => s.terminals.find((t) => t.address === 't1')?.title ?? '',
  )
  return <span data-probe="title">{title}</span>
}

function AppProbe() {
  return (
    <div>
      <NeedsProbe />
      <TitleProbe />
      <Profiler
        id="footer"
        onRender={() => {
          counts.footer += 1
        }}
      >
        <SidebarHerdrFooter onOpenSettings={() => {}} />
      </Profiler>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<AppProbe />)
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
    await page.locator('[data-probe="needs"]').waitFor()

    const initial = makeSnapshot()
    await page.evaluate(
      (snap) =>
        (
          window as unknown as {
            __pushHerdrSnapshot: (s: HerdrSnapshot) => void
          }
        ).__pushHerdrSnapshot(snap),
      initial,
    )
    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => r())),
    )

    const afterInit = await page.evaluate(
      () =>
        (
          window as unknown as {
            __selectorCounts: { needs: number; t1Title: number; footer: number }
          }
        ).__selectorCounts,
    )

    // Emit 4 snapshot ticks that change t2 title/status_ms/version without affecting t1, needsCount, or footer counts.
    for (let i = 0; i < 4; i++) {
      const next = makeSnapshot({
        version: `0.1.2${i}`,
        terminals: [
          makeTerminal('t1'),
          makeTerminal('t2', { title: `t2-tick-${i}`, status_ms: 3_000 + i }),
        ],
      })
      await page.evaluate(
        (snap) =>
          (
            window as unknown as {
              __pushHerdrSnapshot: (s: HerdrSnapshot) => void
            }
          ).__pushHerdrSnapshot(snap),
        next,
      )
    }
    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => r())),
    )

    const afterUnrelated = await page.evaluate(
      () =>
        (
          window as unknown as {
            __selectorCounts: { needs: number; t1Title: number; footer: number }
          }
        ).__selectorCounts,
    )
    expect(afterUnrelated.needs).toBe(afterInit.needs)
    expect(afterUnrelated.t1Title).toBe(afterInit.t1Title)
    expect(afterUnrelated.footer).toBe(afterInit.footer)

    // Now update t1's title AND mark t2 blocked: only relevant selectors re-render.
    await page.evaluate(
      (snap) =>
        (
          window as unknown as {
            __pushHerdrSnapshot: (s: HerdrSnapshot) => void
          }
        ).__pushHerdrSnapshot(snap),
      makeSnapshot({
        terminals: [
          makeTerminal('t1', { title: 't1-updated' }),
          makeTerminal('t2', {
            status: { state: 'blocked', app: 'claude' },
          }),
        ],
      }),
    )
    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => r())),
    )

    const afterRelevant = await page.evaluate(
      () =>
        (
          window as unknown as {
            __selectorCounts: { needs: number; t1Title: number; footer: number }
          }
        ).__selectorCounts,
    )
    expect(afterRelevant.needs).toBe(afterInit.needs + 1)
    expect(afterRelevant.t1Title).toBe(afterInit.t1Title + 1)
    expect(afterRelevant.footer).toBe(afterInit.footer)
    expect(await page.locator('[data-probe="needs"]').textContent()).toBe('1')
    expect(await page.locator('[data-probe="title"]').textContent()).toBe(
      't1-updated',
    )
  }, 30_000)
})
