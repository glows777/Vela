import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Page } from 'playwright'
import tokensJson from '../design/tokens.json'
import { formatHerdrOngoingElapsed } from '../src/renderer/herdr/herdr-ongoing-chip.tsx'
import { herdrNeedsYou } from '../src/renderer/herdr/herdr-sidebar-model.ts'
import { formatHerdrSnoozeCountdown } from '../src/renderer/herdr/herdr-snooze-shelf.tsx'
import type { DesktopBridge, SettingsState } from '../src/shared/bridge.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import {
  applyHerdrSnapshotDelta,
  diffHerdrSnapshot,
} from '../src/shared/herdr-snapshot-delta.ts'
import { createTranslator } from '../src/shared/i18n/index.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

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
    labels: { 'herdr.space': 'sp-vela', 'vela.gui': '1' },
    argv: ['claude'],
    cwd: '/fixture/vela-app',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 100,
    parent: null,
    cols: 120,
    rows: 36,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 2,
    reported: true,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 1_700_000_050_000,
    records: {},
    foreground: {
      pid: 101,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/vela-app',
    },
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

describe('Slice 5 static guardrails, delta round-trip & formatting', () => {
  test('all new/modified Slice 5 files obey <= 800 line ceiling, tokens.json vars, and renderer isolation', () => {
    const desktopRoot = resolve(import.meta.dir, '..')
    const knownTokens = new Set(Object.keys(tokensJson.tokens))
    const files = [
      'src/shared/herdr-snooze-ongoing.ts',
      'src/shared/protocol/herdr-snooze-ongoing-schemas.ts',
      'src/main/herdr/snooze-parse.ts',
      'src/main/herdr/snooze-store.ts',
      'src/main/herdr/snooze-service.ts',
      'src/main/herdr/ongoing-cron.ts',
      'src/main/herdr/ongoing-detect-engines.ts',
      'src/main/herdr/ongoing-detect.ts',
      'src/main/herdr/ongoing-service.ts',
      'src/main/herdr/sleep-service.ts',
      'src/main/herdr/client.ts',
      'src/renderer/herdr/herdr-snooze-shelf.tsx',
      'src/renderer/herdr/herdr-ongoing-chip.tsx',
      'src/renderer/herdr/sidebar-agents.tsx',
      'src/renderer/herdr/herdr-chat-stage.tsx',
    ]
    for (const rel of files) {
      const src = readFileSync(resolve(desktopRoot, rel), 'utf8')
      const lineCount = src.endsWith('\n')
        ? src.split('\n').length - 1
        : src.split('\n').length
      expect(lineCount).toBeLessThanOrEqual(800)
      for (const match of src.matchAll(/var\(\s*(--[\w-]+)/g)) {
        expect(knownTokens.has(match[1]!.slice(2))).toBe(true)
      }
      if (rel.startsWith('src/renderer/')) {
        expect(src).not.toMatch(/from\s+['"](?:bun:|node:|electron['"/])/)
      }
    }
  })

  test('HerdrSnapshotDelta round-trips snoozed & ongoing updates and clears', () => {
    const base: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/s.sock',
      version: '0.1.24',
      coreName: 'test',
      features: [],
      terminals: [makeTerminal('t-1')],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }
    const withState: HerdrSnapshot = {
      ...base,
      snoozed: {
        't-1': {
          terminal: 't-1',
          resumeAtMs: 1_700_009_000_000,
          snoozedAtMs: 1_700_000_000_000,
          reason: 'usage_limit',
          auto: true,
        },
      },
      ongoing: {
        't-1': {
          goal: {
            objective: 'All checks green',
            status: 'active',
            sinceMs: 1_700_000_000_000,
            updatedAtMs: 1_700_000_050_000,
          },
          blocksAutoSleep: true,
        },
      },
    }

    const delta1 = diffHerdrSnapshot(base, withState)
    expect(delta1).not.toBeNull()
    const applied1 = applyHerdrSnapshotDelta(base, delta1!)
    expect(applied1.snoozed).toEqual(withState.snoozed)
    expect(applied1.ongoing).toEqual(withState.ongoing)

    const delta2 = diffHerdrSnapshot(withState, base)
    expect(delta2).not.toBeNull()
    const applied2 = applyHerdrSnapshotDelta(withState, delta2!)
    expect(applied2.snoozed).toBeUndefined()
    expect(applied2.ongoing).toBeUndefined()
  })

  test('herdrNeedsYou excludes snoozed error/blocked terminals', () => {
    const errTerm = makeTerminal('t-err', {
      status: { state: 'error', app: 'claude-code', msg: 'Hit your limit' },
    })
    const blockedTerm = makeTerminal('t-ask', {
      status: { state: 'blocked', app: 'codex', msg: 'Approve tool?' },
    })
    const snap: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/s.sock',
      version: '0.1.24',
      coreName: 'test',
      features: [],
      terminals: [errTerm, blockedTerm],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
      snoozed: {
        't-err': {
          terminal: 't-err',
          resumeAtMs: Date.now() + 300_000,
          snoozedAtMs: Date.now(),
          reason: 'usage_limit',
          auto: true,
        },
      },
    }
    expect(herdrNeedsYou(snap).map((t) => t.address)).toEqual(['t-ask'])
  })

  test('formats snooze countdowns and ongoing elapsed time in en and zh-Hans', () => {
    const enT = createTranslator('en')
    const zhT = createTranslator('zh-Hans')
    const now = 1_700_000_000_000
    expect(
      formatHerdrSnoozeCountdown(now + (2 * 60 + 15) * 60_000, now, enT),
    ).toBe('2h 15m')
    expect(
      formatHerdrSnoozeCountdown(now + (2 * 60 + 15) * 60_000, now, zhT),
    ).toBe('2 小时 15 分')
    expect(formatHerdrSnoozeCountdown(now - 500, now, enT)).toBe('soon')
    expect(formatHerdrOngoingElapsed(now - 90 * 60_000, now, enT)).toBe(
      '1h 30m',
    )
    expect(formatHerdrOngoingElapsed(now - 90 * 60_000, now, zhT)).toBe(
      '1 小时 30 分',
    )
  })
})

type SnoozeUiHarness = {
  resumed: string[]
  cancelled: string[]
  emitSnapshot: (snap: HerdrSnapshot) => void
}

declare global {
  interface Window {
    __herdrSnoozeUiTest?: SnoozeUiHarness
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

test('Slice 5 end-to-end in real Electron: Snoozed shelf, Snooze banner, Ongoing header chip & sidebar marks', async () => {
  const now = Date.now()
  const snoozedClaude = makeTerminal('t-snoozed', {
    engine: 'claude',
    title: 'API Rate-Limit Worker',
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.title': 'API Rate-Limit Worker',
    },
    status: {
      state: 'error',
      app: 'claude-code',
      msg: "You've hit your limit · resets 5pm (Asia/Shanghai)",
    },
    status_ms: now - 30_000,
  })
  const goalCodex = makeTerminal('t-goal', {
    engine: 'codex',
    argv: ['codex'],
    title: 'Release Verification Goal',
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.title': 'Release Verification Goal',
    },
    status: { state: 'idle', app: 'codex' },
    foreground: {
      pid: 202,
      name: 'codex',
      argv: ['codex'],
      cwd: '/fixture/vela-app',
    },
    status_ms: now - 20_000,
  })
  const loopAgy = makeTerminal('t-loop', {
    engine: 'agy',
    argv: ['agy'],
    title: 'CI Monitor Loop',
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.title': 'CI Monitor Loop',
    },
    status: { state: 'idle', app: 'antigravity' },
    foreground: {
      pid: 203,
      name: 'agy',
      argv: ['agy'],
      cwd: '/fixture/vela-app',
    },
    status_ms: now - 10_000,
  })

  const baseSnap: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-snooze-ui.sock',
    version: '0.1.24',
    coreName: 'herdr-s5',
    features: ['automatic_input'],
    terminals: [snoozedClaude, goalCodex, loopAgy],
    machines: [],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-vela',
            name: 'vela-app',
            folder: '/fixture/vela-app',
            tabs: [
              {
                id: 'tab-1',
                name: 'Main',
                terminals: ['t-snoozed', 't-goal', 't-loop'],
              },
            ],
          },
        ],
      },
    },
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  }

  const enrichedSnap: HerdrSnapshot = {
    ...baseSnap,
    snoozed: {
      't-snoozed': {
        terminal: 't-snoozed',
        resumeAtMs: now + (2 * 60 + 15) * 60_000,
        snoozedAtMs: now - 60_000,
        reason: 'usage_limit',
        auto: true,
        prompt: 'continue',
        detail: "You've hit your limit · resets 5pm (Asia/Shanghai)",
        windowKind: 'five_hour',
      },
    },
    ongoing: {
      't-goal': {
        goal: {
          objective: 'Keep all desktop and iOS checks green before release',
          status: 'active',
          sinceMs: now - 25 * 60_000,
          updatedAtMs: now - 60_000,
          checks: 4,
          tokenBudget: 120_000,
          tokensUsed: 38_400,
        },
        blocksAutoSleep: true,
      },
      't-loop': {
        loop: {
          prompt: 'Check PR CI status every 15 minutes',
          cron: '*/15 * * * *',
          nextAtMs: now + 12 * 60_000,
          runs: 3,
          sinceMs: now - 45 * 60_000,
        },
        blocksAutoSleep: true,
      },
    },
  }

  const transcripts: Record<string, HerdrTranscriptState> = {
    't-snoozed': {
      terminal: 't-snoozed',
      binding: {
        kind: 'file',
        engine: 'claude',
        path: '/fixture/.claude/projects/vela/s1.jsonl',
        sessionId: '11111111-2222-4333-8444-555555555501',
      },
      messages: [
        {
          id: 's-1',
          role: 'user',
          text: 'Finish migrating the snapshot delta tests.',
          at: new Date(now - 90_000).toISOString(),
        },
        {
          id: 's-2',
          role: 'assistant',
          text: "You've hit your limit · resets 5pm (Asia/Shanghai)",
          at: new Date(now - 30_000).toISOString(),
        },
      ],
      totalLines: 2,
      hasEarlier: false,
      model: 'claude-sonnet-4-5',
    },
    't-goal': {
      terminal: 't-goal',
      binding: {
        kind: 'file',
        engine: 'codex',
        path: '/fixture/.codex/sessions/2026/12/28/rollout-1.jsonl',
        sessionId: '11111111-2222-4333-8444-555555555502',
      },
      messages: [
        {
          id: 'g-1',
          role: 'assistant',
          text: 'Goal active: monitoring verification suite across Desktop and iOS.',
          at: new Date(now - 20_000).toISOString(),
        },
      ],
      totalLines: 1,
      hasEarlier: false,
      model: 'gpt-5.4',
    },
    't-loop': {
      terminal: 't-loop',
      binding: {
        kind: 'file',
        engine: 'agy',
        path: '/fixture/.gemini/antigravity-cli/brain/1/transcript.jsonl',
        sessionId: '11111111-2222-4333-8444-555555555503',
      },
      messages: [
        {
          id: 'l-1',
          role: 'assistant',
          text: 'Scheduled recurring CI monitor every 15 minutes.',
          at: new Date(now - 10_000).toISOString(),
        },
      ],
      totalLines: 1,
      hasEarlier: false,
    },
  }

  await page.addInitScript(
    ({
      initialSettings: settingsArg,
      initialSnap,
      transcriptsArg,
    }: {
      initialSettings: SettingsState
      initialSnap: HerdrSnapshot
      transcriptsArg: Record<string, HerdrTranscriptState>
    }) => {
      const resumed: string[] = []
      const cancelled: string[] = []
      let liveSnap = structuredClone(initialSnap)
      const snapListeners = new Set<(snap: HerdrSnapshot) => void>()

      const emitSnapshot = (next: HerdrSnapshot) => {
        liveSnap = structuredClone(next)
        for (const fn of snapListeners) fn(structuredClone(liveSnap))
      }

      const herdrBridge = {
        getSnapshot: async () => structuredClone(liveSnap),
        onSnapshot: (listener: (snap: HerdrSnapshot) => void) => {
          snapListeners.add(listener)
          return () => snapListeners.delete(listener)
        },
        reconnect: async () => structuredClone(liveSnap),
        run: async () => structuredClone(liveSnap.terminals[0]!),
        get: async (addr: string) =>
          structuredClone(liveSnap.terminals.find((t) => t.address === addr)!),
        kill: async (addr: string) =>
          structuredClone(liveSnap.terminals.find((t) => t.address === addr)!),
        rm: async () => {},
        label: async (addr: string) =>
          structuredClone(liveSnap.terminals.find((t) => t.address === addr)!),
        rename: async (addr: string) =>
          structuredClone(liveSnap.terminals.find((t) => t.address === addr)!),
        markSeen: async () => {},
        markUnread: async () => {},
        setPinned: async () => {},
        send: async () => ({ turn: 2, started: true, status: 'working' }),
        keys: async () => ({ turn: 2, status: 'idle' }),
        interrupt: async () => ({ outcome: 'sent', key: 'ctrl+c' }),
        put: async (_t: string, name: string) => ({
          path: `/tmp/${name}`,
          bytes: 8,
        }),
        readAttachmentImage: async () => undefined,
        readScreen: async () => ({
          text: '',
          complete: true,
          how: 'screen',
          why: null,
        }),
        openInHerdr: async () => {},
        renameSpace: async () => {},
        machineConnect: async () => {
          throw new Error('unused')
        },
        machineAdd: async () => {
          throw new Error('unused')
        },
        machineRename: async () => {
          throw new Error('unused')
        },
        machineRm: async () => {},
        attach: async (opts: { terminal: string }) => ({
          terminal: structuredClone(
            liveSnap.terminals.find((t) => t.address === opts.terminal) ??
              liveSnap.terminals[0]!,
          ),
          automaticInput: true,
          resizeNotifications: true,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }),
        getTranscript: async (addr: string) =>
          structuredClone(transcriptsArg[addr]!),
        unwatchTranscript: async () => {},
        loadEarlierTranscript: async (addr: string) =>
          structuredClone(transcriptsArg[addr]!),
        listTranscriptCandidates: async () => [],
        bindTranscript: async (addr: string) =>
          structuredClone(transcriptsArg[addr]!),
        onTranscriptUpdate: () => () => {},
        onLivePreview: () => () => {},
        getApproval: async () => null,
        resolveApproval: async () => ({
          ok: true as const,
          via: 'keys' as const,
        }),
        setActiveTerminal: async () => {},
        onNavigateTerminal: () => () => {},
        getSettings: async () => ({
          suppressWhenHerdrFrontmost: true,
          bypassPermissionsByDefault: false,
          injectHostContext: false,
          notifyOnTurnComplete: true,
          mutedTerminals: [],
          mutedSpaces: [],
        }),
        saveSettings: async () => ({
          suppressWhenHerdrFrontmost: true,
          bypassPermissionsByDefault: false,
          injectHostContext: false,
          notifyOnTurnComplete: true,
          mutedTerminals: [],
          mutedSpaces: [],
        }),
        askSideChat: async () => ({
          ok: true as const,
          answer: 'ok',
          via: 'fork' as const,
          thread: null,
        }),
        cancelSideChat: async () => {},
        closeSideChat: async () => {},
        getModelControl: async () => null,
        applyModelChange: async () => ({
          ok: false as const,
          code: 'unsupported' as const,
          message: 'none',
        }),
        listCommands: async () => [],
        resumeSnoozedNow: async (addr: string) => {
          resumed.push(addr)
          if (liveSnap.snoozed) {
            const next = { ...liveSnap.snoozed }
            delete next[addr]
            emitSnapshot({
              ...liveSnap,
              snoozed: Object.keys(next).length > 0 ? next : undefined,
            })
          }
          return true
        },
        cancelSnooze: async (addr: string) => {
          cancelled.push(addr)
          if (liveSnap.snoozed) {
            const next = { ...liveSnap.snoozed }
            delete next[addr]
            emitSnapshot({
              ...liveSnap,
              snoozed: Object.keys(next).length > 0 ? next : undefined,
            })
          }
          return true
        },
      }

      const bridge: Partial<DesktopBridge> = {
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async (channel) => ({
          channel,
          connected: channel === 'local',
        }),
        legacyProjects: async () => [
          {
            channel: 'local',
            id: 'proj-vela',
            name: 'Vela',
            cwd: '/fixture/vela-app',
            hubSessionId: 'hub-1',
          },
        ],
        sessions: async () => [],
        messages: async () => ({ messages: [] }),
        listApprovals: async () => [],
        settings: async () => ({ ...settingsArg, homeDir: '/fixture/home' }),
        savePreferences: async (patch) => ({ ...settingsArg, ...patch }),
        listRoutines: async () => ({ timezone: 'UTC', routines: [] }),
        listMemory: async () => [],
        listDrivers: async () => [
          { id: 'vela', label: 'Vela', available: true },
        ],
        driverModels: async () => ({
          driver: 'vela',
          models: [{ id: 'test-provider/original', name: 'Original' }],
          thinkingLevels: ['off', 'medium', 'high'],
        }),
        listEnvironments: async () => [],
        showContextMenu: async () => null,
        searchMessages: async () => [],
        onEvent: () => () => {},
        onNavigateSession: () => () => {},
        onOpenSettings: () => () => {},
        herdr: herdrBridge as unknown as DesktopBridge['herdr'],
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
      window.__herdrSnoozeUiTest = { resumed, cancelled, emitSnapshot }
      localStorage.removeItem('vela:herdr-sidebar-collapsed')
      localStorage.removeItem('vela:herdr-snoozed-shelf-open')
    },
    {
      initialSettings: {
        ...initialSettings,
        language: 'en',
      },
      initialSnap: baseSnap,
      transcriptsArg: transcripts,
    },
  )

  await openRenderer()

  // 1. Snoozed shelf is NOT rendered when `snoozed` is empty.
  await page.locator('[data-herdr-row="t-goal"]').waitFor({ state: 'visible' })
  expect(await page.locator('[data-herdr-snoozed-shelf="true"]').count()).toBe(
    0,
  )

  // 2. Push snapshot containing snoozed + ongoing goal + ongoing loop.
  await page.evaluate((snap: HerdrSnapshot) => {
    window.__herdrSnoozeUiTest?.emitSnapshot(snap)
  }, enrichedSnap)

  // Snoozed shelf appears with countdown & calm styling.
  const shelf = page.locator('[data-herdr-snoozed-shelf="true"]')
  await shelf.waitFor({ state: 'visible' })
  const countdownText = await page
    .locator('[data-snooze-countdown="t-snoozed"]')
    .textContent()
  expect(countdownText).toContain('resumes in')

  // Ongoing sidebar marks appear on both /goal and /loop rows.
  await page
    .locator('[data-herdr-row="t-goal"] [data-sidebar-ongoing-mark="goal"]')
    .waitFor({ state: 'visible' })
  await page
    .locator('[data-herdr-row="t-loop"] [data-sidebar-ongoing-mark="loop"]')
    .waitFor({ state: 'visible' })

  // 3. Click t-goal -> topbar shows Ongoing Goal chip and popover shows auto-sleep protection note.
  await page.locator('[data-herdr-row="t-goal"] button').first().click()
  const goalChip = page.locator('[data-herdr-ongoing-chip="goal"]')
  await goalChip.waitFor({ state: 'visible' })
  await goalChip.click()
  await page
    .locator('[data-ongoing-autosleep-note="true"]')
    .waitFor({ state: 'visible' })
  expect(
    await page.locator('[data-herdr-ongoing-popover="true"]').textContent(),
  ).toContain('Keep all desktop and iOS checks green')

  // 4. Click t-snoozed -> in-chat Snooze banner appears (and redundant UsageLimitBanner is suppressed).
  await page
    .locator('[data-herdr-snoozed-item="t-snoozed"] button')
    .first()
    .click()
  const snoozeBanner = page.locator('[data-herdr-snooze-banner="true"]')
  await snoozeBanner.waitFor({ state: 'visible' })
  expect(await snoozeBanner.textContent()).toContain('Snoozed · resumes in')
  expect(await page.locator('[data-herdr-usage-limit="true"]').count()).toBe(0)

  // 4b. Failed auto-resume (`lastError`) surfaces explicit error on both shelf and banner instead of "resuming soon".
  const failedSnap: HerdrSnapshot = {
    ...enrichedSnap,
    snoozed: {
      't-snoozed': {
        ...enrichedSnap.snoozed!['t-snoozed']!,
        resumeAtMs: now - 5_000,
        lastError: 'PTY wake timed out',
      },
    },
  }
  await page.evaluate((snap: HerdrSnapshot) => {
    window.__herdrSnoozeUiTest?.emitSnapshot(snap)
  }, failedSnap)
  await page
    .locator('[data-herdr-snoozed-item="t-snoozed"][data-snooze-failed="true"]')
    .waitFor({ state: 'visible' })
  const failedRowText = await page
    .locator('[data-snooze-countdown="t-snoozed"]')
    .textContent()
  expect(failedRowText).toContain('Auto-resume failed')
  expect(failedRowText).toContain('PTY wake timed out')
  expect(failedRowText).not.toContain('resuming soon')
  const failedBannerText = await snoozeBanner.textContent()
  expect(failedBannerText).toContain('Snoozed · auto-resume failed')
  expect(failedBannerText).toContain('PTY wake timed out')
  expect(failedBannerText).not.toContain('resuming soon')

  // 5. Clicking inline Resume now invokes resumeSnoozedNow (manual retry) and clears the shelf + banner.
  await page.locator('[data-snooze-banner-action="resume-now"]').click()
  await shelf.waitFor({ state: 'hidden' })
  const harness = await page.evaluate(() => ({
    resumed: window.__herdrSnoozeUiTest?.resumed ?? [],
    cancelled: window.__herdrSnoozeUiTest?.cancelled ?? [],
  }))
  expect(harness.resumed).toEqual(['t-snoozed'])

  // 6. Non-limit live `status.state === 'error'` renders compact dismissible HerdrErrorBanner with detail & Open Terminal,
  //    while quota errors without snooze still surface HerdrUsageLimitBanner instead.
  const genericErrSnap: HerdrSnapshot = {
    ...baseSnap,
    terminals: baseSnap.terminals.map((term) =>
      term.address === 't-goal'
        ? {
            ...term,
            status: {
              state: 'error',
              app: 'antigravity',
              msg: 'Upstream transport error: stream closed unexpectedly (502)',
            },
            status_ms: now + 10_000,
          }
        : term,
    ),
  }
  await page.evaluate((snap: HerdrSnapshot) => {
    window.__herdrSnoozeUiTest?.emitSnapshot(snap)
  }, genericErrSnap)
  await page.locator('[data-herdr-row="t-goal"] button').first().click()
  const errBanner = page.locator('[data-herdr-error-banner="true"]')
  await errBanner.waitFor({ state: 'visible' })
  expect(await errBanner.textContent()).toContain(
    'Upstream transport error: stream closed unexpectedly (502)',
  )
  await page.locator('[data-herdr-error-open-terminal="true"]').waitFor({
    state: 'visible',
  })
  expect(await page.locator('[data-herdr-usage-limit="true"]').count()).toBe(0)

  // Dismissing hides the error banner cleanly and stays dismissed across status_ms churn.
  await page.locator('[data-herdr-error-dismiss="true"]').click()
  await errBanner.waitFor({ state: 'hidden' })
  await page.evaluate((snap: HerdrSnapshot) => {
    window.__herdrSnoozeUiTest?.emitSnapshot({
      ...snap,
      terminals: snap.terminals.map((term) =>
        term.address === 't-goal'
          ? { ...term, status_ms: (term.status_ms ?? 0) + 5_000 }
          : term,
      ),
    })
  }, genericErrSnap)
  expect(await errBanner.count()).toBe(0)

  // Agy Gemini Individual quota error without snooze renders HerdrUsageLimitBanner (not generic error banner).
  const agyQuotaSnap: HerdrSnapshot = {
    ...baseSnap,
    terminals: baseSnap.terminals.map((term) =>
      term.address === 't-goal'
        ? {
            ...term,
            status: {
              state: 'error',
              app: 'antigravity',
              msg: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h54m5s.',
            },
            status_ms: now + 20_000,
          }
        : term,
    ),
  }
  await page.evaluate((snap: HerdrSnapshot) => {
    window.__herdrSnoozeUiTest?.emitSnapshot(snap)
  }, agyQuotaSnap)
  const limitBanner = page.locator('[data-herdr-usage-limit="true"]')
  await limitBanner.waitFor({ state: 'visible' })
  expect(await limitBanner.textContent()).toContain('Individual quota reached')
  expect(await errBanner.count()).toBe(0)

  // Dismissing HerdrUsageLimitBanner MUST NOT pop up HerdrErrorBanner for the same quota notice.
  await limitBanner.locator('button[aria-label]').click()
  await limitBanner.waitFor({ state: 'hidden' })
  expect(await errBanner.count()).toBe(0)
}, 30_000)
