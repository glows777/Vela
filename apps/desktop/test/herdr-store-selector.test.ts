import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { $ } from 'bun'
import { _electron, type ElectronApplication } from 'playwright'
import {
  discardComposerDraft,
  listHerdrDraftAddresses,
  seedComposerDraft,
} from '../src/renderer/components/composer-drafts.ts'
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

    const changedPastCount = {
      ...base,
      pastChatsCount: 4,
    }
    expect(sameHerdrSidebarSnapshot(base, changedPastCount)).toBe(false)
    expect(
      sameHerdrSidebarSnapshot(changedPastCount, {
        ...base,
        pastChatsCount: 4,
      }),
    ).toBe(true)
    expect(
      sameHerdrSidebarSnapshot(changedPastCount, {
        ...base,
        pastChatsCount: 7,
      }),
    ).toBe(false)

    setHerdrSnapshotForTest(base, true)
    expect(getHerdrSnapshot()).toBe(base)

    // Verify listHerdrDraftAddresses tracks `herdr:` composer drafts cleanly.
    seedComposerDraft('herdr:t2', 'unsent draft')
    seedComposerDraft('herdr:t1', 'another draft')
    seedComposerDraft('session:s1', 'non-herdr draft')
    expect(listHerdrDraftAddresses()).toEqual(['t1', 't2'])
    discardComposerDraft('herdr:t1')
    discardComposerDraft('herdr:t2')
    discardComposerDraft('session:s1')
    expect(listHerdrDraftAddresses()).toEqual([])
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
    const routeViewPath = join(
      desktopRoot,
      'src/renderer/herdr/herdr-route-view.tsx',
    )
    const draftsPath = join(
      desktopRoot,
      'src/renderer/components/composer-drafts.ts',
    )

    await Bun.write(
      entryTsx,
      `
import { createRoot } from 'react-dom/client'
import { Profiler, StrictMode, useState } from 'react'
import {
  setHerdrSnapshotForTest,
  useHerdrSelector,
} from ${JSON.stringify(storePath)}
import { herdrNeedsYou } from ${JSON.stringify(modelPath)}
import { SidebarHerdrFooter } from ${JSON.stringify(agentsPath)}
import {
  useHerdrActiveAgentGrace,
  useHerdrDraftPresenceSync,
} from ${JSON.stringify(routeViewPath)}
import {
  discardComposerDraft,
  seedComposerDraft,
} from ${JSON.stringify(draftsPath)}

const counts = { needs: 0, t1Title: 0, footer: 0, grace: 0 }
const draftSyncCalls: string[][] = []
;(window as unknown as { vela?: unknown }).vela = {
  herdr: {
    onSnapshot: () => () => {},
    getSnapshot: () => new Promise(() => {}),
    setDraftTerminals: async (terminals: string[]) => {
      draftSyncCalls.push(terminals)
    },
  },
}
let graceApi: {
  setTerminals: (t: unknown[]) => void
  markRemoved: (addr: string) => void
} | null = null
;(window as unknown as { __selectorCounts: typeof counts }).__selectorCounts = counts
;(window as unknown as { __draftSyncCalls: string[][] }).__draftSyncCalls = draftSyncCalls
;(window as unknown as { __seedDraft: typeof seedComposerDraft }).__seedDraft = seedComposerDraft
;(window as unknown as { __discardDraft: typeof discardComposerDraft }).__discardDraft = discardComposerDraft
;(window as unknown as { __pushHerdrSnapshot: typeof setHerdrSnapshotForTest }).__pushHerdrSnapshot =
  setHerdrSnapshotForTest
;(window as unknown as { __getGraceApi: () => typeof graceApi }).__getGraceApi = () => graceApi

function DraftSyncProbe() {
  useHerdrDraftPresenceSync()
  return null
}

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

function GraceProbe() {
  const [terms, setTerms] = useState<any[]>([])
  const { terminal, markRemoved } = useHerdrActiveAgentGrace('t1', terms, null, 80)
  graceApi = { setTerminals: setTerms, markRemoved }
  return (
    <Profiler
      id="grace"
      onRender={() => {
        counts.grace += 1
      }}
    >
      <span data-probe="grace">{terminal?.title ?? 'none'}</span>
    </Profiler>
  )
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
      <StrictMode>
        <DraftSyncProbe />
        <GraceProbe />
      </StrictMode>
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

    // Verify useHerdrActiveAgentGrace under StrictMode: zero double-render on live ticks,
    // retains terminal across transient disconnect, and clears on grace expiry / markRemoved.
    await page.evaluate(
      (t) => {
        ;(
          window as unknown as {
            __getGraceApi: () => { setTerminals: (x: unknown[]) => void }
          }
        )
          .__getGraceApi()
          .setTerminals([t])
      },
      makeTerminal('t1', { title: 'tick-0' }),
    )
    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => r())),
    )
    const graceBefore = await page.evaluate(
      () =>
        (window as unknown as { __selectorCounts: { grace: number } })
          .__selectorCounts.grace,
    )
    for (let i = 1; i <= 4; i++) {
      await page.evaluate(
        (t) => {
          ;(
            window as unknown as {
              __getGraceApi: () => { setTerminals: (x: unknown[]) => void }
            }
          )
            .__getGraceApi()
            .setTerminals([t])
        },
        makeTerminal('t1', { title: `tick-${i}`, status_ms: 5_000 + i }),
      )
      await page.evaluate(
        () => new Promise<void>((r) => requestAnimationFrame(() => r())),
      )
    }
    const graceAfterTicks = await page.evaluate(
      () =>
        (window as unknown as { __selectorCounts: { grace: number } })
          .__selectorCounts.grace,
    )
    // Exactly 1 committed render per live tick (4 ticks -> +4 commits, ZERO extra setState double-renders!).
    expect(graceAfterTicks - graceBefore).toBe(4)
    expect(await page.locator('[data-probe="grace"]').textContent()).toBe(
      'tick-4',
    )

    // Transient disconnect retains `tick-4` during grace window, then expires cleanly.
    await page.evaluate(() => {
      ;(
        window as unknown as {
          __getGraceApi: () => { setTerminals: (x: unknown[]) => void }
        }
      )
        .__getGraceApi()
        .setTerminals([])
    })
    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => r())),
    )
    expect(await page.locator('[data-probe="grace"]').textContent()).toBe(
      'tick-4',
    )
    await page.waitForFunction(
      () =>
        document.querySelector('[data-probe="grace"]')?.textContent === 'none',
      undefined,
      { timeout: 2_000 },
    )
    expect(await page.locator('[data-probe="grace"]').textContent()).toBe(
      'none',
    )

    // Explicit markRemoved clears immediately without waiting for graceMs.
    await page.evaluate(
      (t) => {
        ;(
          window as unknown as {
            __getGraceApi: () => { setTerminals: (x: unknown[]) => void }
          }
        )
          .__getGraceApi()
          .setTerminals([t])
      },
      makeTerminal('t1', { title: 'tick-5' }),
    )
    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => r())),
    )
    expect(await page.locator('[data-probe="grace"]').textContent()).toBe(
      'tick-5',
    )
    await page.evaluate(() => {
      const api = (
        window as unknown as {
          __getGraceApi: () => {
            setTerminals: (x: unknown[]) => void
            markRemoved: (a: string) => void
          }
        }
      ).__getGraceApi()
      api.markRemoved('t1')
      api.setTerminals([])
    })
    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => r())),
    )
    expect(await page.locator('[data-probe="grace"]').textContent()).toBe(
      'none',
    )

    // Verify useHerdrDraftPresenceSync mirrors `herdr:` GUI Composer drafts to bridge.setDraftTerminals.
    await page.evaluate(() => {
      const w = window as unknown as {
        __seedDraft: (k: string, t: string) => void
        __discardDraft: (k: string) => void
      }
      w.__seedDraft('herdr:t-bg', 'draft text')
      w.__seedDraft('session:ignore', 'not herdr')
      w.__discardDraft('herdr:t-bg')
      w.__discardDraft('session:ignore')
    })
    const draftCalls = await page.evaluate(
      () =>
        (window as unknown as { __draftSyncCalls: string[][] })
          .__draftSyncCalls,
    )
    expect(draftCalls).toEqual([['t-bg'], []])
  }, 30_000)
})
