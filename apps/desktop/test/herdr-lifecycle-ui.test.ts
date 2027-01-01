import { describe, expect, test } from 'bun:test'
import type { Page } from 'playwright'
import { formatHerdrSnoozeCountdown } from '../src/renderer/conversation-chrome/snooze-banner.tsx'
import { formatHerdrOngoingElapsed } from '../src/renderer/herdr/herdr-ongoing-chip.tsx'
import {
  herdrActiveAgents,
  herdrNeedsYou,
} from '../src/renderer/herdr/herdr-sidebar-model.ts'
import { extractHerdrSubagents } from '../src/renderer/herdr/herdr-subagent-pill.tsx'
import { formatSubagentTranscriptForCopy } from '../src/renderer/herdr/herdr-subagent-transcript-view.tsx'
import type { Message } from '../src/shared/bridge.ts'
import type {
  HerdrDisconnectedInfo,
  HerdrReconnectDisconnectedResult,
  HerdrSnapshot,
  HerdrSubagentTranscriptInput,
  HerdrSubagentTranscriptResult,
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
import {
  makeTerminal as makeBaseTerminal,
  makeLocalSpaceDocs,
  makeSnapshot,
} from './support/fixtures.ts'
import { installHerdrUiBridge } from './support/herdr-ui-bridge.ts'

const CODEX_UUID = '019d9444-1111-7222-8333-444455556666'

function makeDisconnectedTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return makeBaseTerminal(address, {
    engine: 'codex',
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.session': `codex:id:${CODEX_UUID}`,
    },
    argv: ['/bin/zsh', '-l'],
    pid: 500,
    rows: 36,
    turn: 4,
    status: null,
    status_ms: 1_700_000_050_000,
    foreground: {
      pid: 500,
      name: 'zsh',
      argv: ['-zsh'],
      cwd: '/fixture/vela-app',
    },
    ...overrides,
  })
}

function makeAgentTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return makeBaseTerminal(address, {
    labels: { 'herdr.space': 'sp-vela', 'vela.gui': '1' },
    pid: 100,
    rows: 36,
    turn: 2,
    status_ms: 1_700_000_050_000,
    foreground: {
      pid: 101,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/vela-app',
    },
    ...overrides,
  })
}

function makeSimpleTranscript(
  terminal: string,
  engine: 'claude' | 'codex' | 'agy',
  path: string,
  sessionId: string,
  messages: HerdrTranscriptState['messages'],
  model?: string,
): HerdrTranscriptState {
  return {
    terminal,
    binding: { kind: 'file', engine, path, sessionId },
    messages,
    totalLines: messages.length,
    hasEarlier: false,
    ...(model ? { model } : {}),
  }
}

describe('Herdr lifecycle sidebar models, snapshot deltas, and pure helpers', () => {
  test('herdrNeedsYou includes disconnected terminals and herdrActiveAgents excludes them', () => {
    const discTerm = makeDisconnectedTerminal('t-disc')
    const activeTerm = makeDisconnectedTerminal('t-ok', {
      status: { state: 'working', app: 'codex' },
      foreground: { pid: 501, name: 'codex', argv: ['codex'], cwd: '/fixture' },
    })
    const snap = makeSnapshot([discTerm, activeTerm], {
      disconnected: {
        't-disc': {
          agent: 'codex',
          sessionId: CODEX_UUID,
          command: `codex resume ${CODEX_UUID}`,
          reason: 'Disconnected from task',
          detectedAtMs: 1_700_000_050_000,
        },
      },
    })
    expect(herdrNeedsYou(snap).map((t) => t.address)).toEqual(['t-disc'])
    expect(herdrActiveAgents(snap).map((t) => t.address)).toEqual(['t-ok'])
  })

  test('HerdrSnapshotDelta round-trips snoozed & ongoing updates and clears', () => {
    const base = makeSnapshot([makeAgentTerminal('t-1')])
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
    const errTerm = makeAgentTerminal('t-err', {
      status: { state: 'error', app: 'claude-code', msg: 'Hit your limit' },
    })
    const blockedTerm = makeAgentTerminal('t-ask', {
      status: { state: 'blocked', app: 'codex', msg: 'Approve tool?' },
    })
    const snap = makeSnapshot([errTerm, blockedTerm], {
      snoozed: {
        't-err': {
          terminal: 't-err',
          resumeAtMs: Date.now() + 300_000,
          snoozedAtMs: Date.now(),
          reason: 'usage_limit',
          auto: true,
        },
      },
    })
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

  test('HerdrSnapshotDelta round-trips activeSubagents add, update, and clear', () => {
    const base = makeSnapshot([makeAgentTerminal('t-1')])
    const withActive: HerdrSnapshot = {
      ...base,
      activeSubagents: {
        't-1': {
          count: 1,
          checkedAtMs: 1_700_000_100_000,
          entries: [
            {
              id: 'claude_bg:toolu_1',
              kind: 'claude_bg',
              callId: 'toolu_1',
              agentId: 'a1',
              description: 'Audit tests',
              launchedAtMs: 1_700_000_090_000,
            },
          ],
        },
      },
    }
    const d1 = diffHerdrSnapshot(base, withActive)
    expect(d1).not.toBeNull()
    const applied1 = applyHerdrSnapshotDelta(base, d1!)
    expect(applied1.activeSubagents).toEqual(withActive.activeSubagents)

    const d2 = diffHerdrSnapshot(withActive, base)
    expect(d2).not.toBeNull()
    const applied2 = applyHerdrSnapshotDelta(withActive, d2!)
    expect(applied2.activeSubagents).toBeUndefined()
  })

  test('extractHerdrSubagents correlates toolUseId, activeSubagents keep-alive, teammates, and formats copy log', () => {
    const messages: Message[] = [
      {
        id: 'm1',
        sessionId: 's1',
        role: 'assistant',
        text: '',
        createdAt: '2026-12-28T09:00:00.000Z',
        tools: [
          {
            id: 'toolu_bg_a',
            name: 'Agent',
            input: {
              description: 'Audit desktop protocol',
              subagent_type: 'Explore',
              prompt: 'Check HerdrProtocol.generated.swift',
            },
            status: 'running',
            background: true,
          },
        ],
      },
    ]
    const items = extractHerdrSubagents(messages, false, undefined, 't-1', {
      count: 2,
      checkedAtMs: 1_700_000_200_000,
      entries: [
        {
          id: 'claude_bg:toolu_bg_a',
          kind: 'claude_bg',
          callId: 'toolu_bg_a',
          description: 'Audit desktop protocol',
          launchedAtMs: 1_700_000_190_000,
        },
        {
          id: 'claude_teammate:verifier',
          kind: 'claude_teammate',
          name: 'verifier',
          description: 'Review PR #1299',
          launchedAtMs: 1_700_000_195_000,
        },
      ],
    })
    expect(items).toHaveLength(2)
    expect(items[0]?.toolUseId).toBe('toolu_bg_a')
    expect(items[0]?.status).toBe('running')
    expect(items[0]?.background).toBe(true)
    expect(items[1]?.title).toBe('verifier')
    expect(items[1]?.agentKind).toBe('teammate')
    expect(items[1]?.status).toBe('running')

    const formatted = formatSubagentTranscriptForCopy({
      status: 'ready',
      toolUseId: 'toolu_bg_a',
      finished: true,
      totalLines: 2,
      hasEarlier: false,
      messages: [
        {
          id: 'u1',
          sessionId: 'sub',
          role: 'user',
          text: 'Check protocol',
          createdAt: '2026-12-28T09:00:01.000Z',
        },
        {
          id: 'a1',
          sessionId: 'sub',
          role: 'assistant',
          text: 'All schemas verified.',
          createdAt: '2026-12-28T09:00:04.000Z',
          tools: [
            {
              id: 't1',
              name: 'Read',
              input: { file_path: 'protocol.ts' },
              output: 'ok',
              status: 'done',
            },
          ],
        },
      ],
    })
    expect(formatted).toContain('Task:\nCheck protocol')
    expect(formatted).toContain('[Read] protocol.ts')
    expect(formatted).toContain('All schemas verified.')
  })
})

type DisconnectedUiHarness = {
  reconnectCalls: string[]
  setNextResult: (res: HerdrReconnectDisconnectedResult) => void
  emitSnapshot: (snap: HerdrSnapshot) => void
}

type SnoozeUiHarness = {
  resumed: string[]
  cancelled: string[]
  emitSnapshot: (snap: HerdrSnapshot) => void
}

type SubagentUiHarness = {
  subagentCalls: HerdrSubagentTranscriptInput[]
  emitSnapshot: (snap: HerdrSnapshot) => void
  setSubagentResult: (res: HerdrSubagentTranscriptResult) => void
}

declare global {
  interface Window {
    __herdrDisconnectedUiTest?: DisconnectedUiHarness
    __herdrSnoozeUiTest?: SnoozeUiHarness
    __herdrSubagentUiTest?: SubagentUiHarness
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

describe('Herdr lifecycle Electron E2E (disconnected, snooze/ongoing, active subagents)', () => {
  test('disconnected agent: sidebar indicator, Home Needs you, in-chat & terminal banners, error & one-click Reconnect', async () => {
    const now = Date.now()
    const disconnectedCodex = makeDisconnectedTerminal('t-disc', {
      title: 'Migration Worker',
      labels: {
        'herdr.space': 'sp-vela',
        'vela.gui': '1',
        'vela.title': 'Migration Worker',
        'vela.session': `codex:id:${CODEX_UUID}`,
      },
      status_ms: now - 15_000,
    })
    const healthyClaude = makeDisconnectedTerminal('t-ok', {
      engine: 'claude',
      argv: ['claude'],
      title: 'Docs Reviewer',
      labels: {
        'herdr.space': 'sp-vela',
        'vela.gui': '1',
        'vela.title': 'Docs Reviewer',
      },
      status: { state: 'idle', app: 'claude-code' },
      foreground: {
        pid: 601,
        name: 'claude',
        argv: ['claude'],
        cwd: '/fixture/vela-app',
      },
      status_ms: now - 30_000,
    })

    const disconnectedInfo: HerdrDisconnectedInfo = {
      agent: 'codex',
      sessionId: CODEX_UUID,
      command: `codex resume ${CODEX_UUID}`,
      reason: 'Disconnected from this task due to upstream socket reset',
      detectedAtMs: now - 10_000,
    }

    const initialSnap = makeSnapshot([disconnectedCodex, healthyClaude], {
      socketPath: '/tmp/herdr-disc-ui.sock',
      coreName: 'herdr-disc',
      docs: makeLocalSpaceDocs(['t-disc', 't-ok']),
      disconnected: { 't-disc': disconnectedInfo },
    })

    const transcripts: Record<string, HerdrTranscriptState> = {
      't-disc': makeSimpleTranscript(
        't-disc',
        'codex',
        `/fixture/.codex/sessions/2026/12/28/rollout-${CODEX_UUID}.jsonl`,
        CODEX_UUID,
        [
          {
            id: 'd-1',
            role: 'user',
            text: 'Finish updating the bare-shell disconnect tests.',
            at: new Date(now - 60_000).toISOString(),
          },
          {
            id: 'd-2',
            role: 'assistant',
            text: 'Running the snapshot delta verification suite before final cleanup.',
            at: new Date(now - 25_000).toISOString(),
          },
        ],
        'gpt-5.4',
      ),
      't-ok': makeSimpleTranscript(
        't-ok',
        'claude',
        '/fixture/.claude/projects/vela/s1.jsonl',
        '11111111-2222-4333-8444-555555555501',
        [
          {
            id: 'ok-1',
            role: 'assistant',
            text: 'All documentation sections look consistent.',
            at: new Date(now - 30_000).toISOString(),
          },
        ],
        'claude-sonnet-4-5',
      ),
    }

    const handle = await installHerdrUiBridge(
      page,
      {
        settings: { ...initialSettings, locale: 'en' },
        snapshot: initialSnap,
        transcripts,
      },
      () => {
        const b = window.__velaTestBridge!
        const reconnectCalls: string[] = []
        let nextResult: HerdrReconnectDisconnectedResult | null = null
        b.patchHerdr({
          reconnectDisconnected: async (
            addr: string,
          ): Promise<HerdrReconnectDisconnectedResult> => {
            reconnectCalls.push(addr)
            if (nextResult) {
              const out = structuredClone(nextResult)
              nextResult = null
              return out
            }
            const snap = b.getSnapshot()
            const updatedTerminals = snap.terminals.map((term) =>
              term.address === addr
                ? {
                    ...term,
                    engine: 'codex',
                    status: { state: 'idle', app: 'codex' },
                    foreground: {
                      pid: 888,
                      name: 'codex',
                      argv: ['codex', 'resume'],
                      cwd: term.cwd,
                    },
                  }
                : term,
            )
            const nextDisc = { ...(snap.disconnected ?? {}) }
            delete nextDisc[addr]
            b.emitSnapshot({
              ...snap,
              terminals: updatedTerminals,
              disconnected:
                Object.keys(nextDisc).length > 0 ? nextDisc : undefined,
            })
            return {
              reconnected: true,
              mode: 'in-place',
              terminal: updatedTerminals.find((t) => t.address === addr)!,
            }
          },
        })
        window.__herdrDisconnectedUiTest = {
          reconnectCalls,
          setNextResult: (res) => {
            nextResult = res
          },
          emitSnapshot: (snap) => b.emitSnapshot(snap),
        }
      },
    )

    try {
      await openRenderer()

      const sidebarRow = page.locator('[data-herdr-row="t-disc"]')
      await sidebarRow.waitFor({ state: 'visible', timeout: 10_000 })
      expect(await sidebarRow.getAttribute('data-disconnected')).toBe('true')
      expect(
        await sidebarRow
          .locator('button')
          .first()
          .getAttribute('data-agent-status'),
      ).toBe('disconnected')
      await sidebarRow
        .locator('[data-disconnected-indicator="true"]')
        .waitFor({ state: 'visible' })

      await page
        .getByText('Disconnected from this task due to upstream socket reset')
        .waitFor({ state: 'visible' })

      await sidebarRow.locator('button').first().click()
      const chatBanner = page.locator(
        '[data-herdr-disconnected-banner="t-disc"]',
      )
      await chatBanner.waitFor({ state: 'visible', timeout: 10_000 })
      expect(await chatBanner.innerText()).toContain('Codex exited to shell')
      expect(await chatBanner.innerText()).toContain(
        'Disconnected from this task due to upstream socket reset',
      )
      expect(await chatBanner.innerText()).toContain(
        `codex resume ${CODEX_UUID}`,
      )
      await page
        .getByText(
          'Running the snapshot delta verification suite before final cleanup.',
        )
        .waitFor({ state: 'visible' })
      expect(await page.locator('textarea').count()).toBe(0)

      await page
        .locator('[data-herdr-disconnected-terminal-btn="t-disc"]')
        .click()
      const terminalStageBanner = page.locator(
        '[data-herdr-disconnected-banner="t-disc"]',
      )
      await terminalStageBanner.waitFor({ state: 'visible' })
      expect(await terminalStageBanner.innerText()).toContain(
        'Codex exited to shell',
      )

      await page
        .locator('[role="radiogroup"] label', { hasText: 'Chat' })
        .click()
      await chatBanner.waitFor({ state: 'visible' })

      await page.evaluate(() => {
        window.__herdrDisconnectedUiTest?.setNextResult({
          reconnected: false,
          reason: 'reconnect_timeout',
        })
      })
      await page.locator('[data-herdr-reconnect-btn="t-disc"]').click()
      const errEl = chatBanner.locator('[data-disconnected-error="true"]')
      await errEl.waitFor({ state: 'visible' })
      expect(await errEl.innerText()).toContain('Reconnect timed out')

      await page.locator('[data-herdr-reconnect-btn="t-disc"]').click()
      await chatBanner.waitFor({ state: 'hidden', timeout: 5_000 })
      await page
        .locator('textarea:not(.xterm-helper-textarea)')
        .first()
        .waitFor({ state: 'visible' })
      const calls = await page.evaluate(
        () => window.__herdrDisconnectedUiTest?.reconnectCalls ?? [],
      )
      expect(calls).toEqual(['t-disc', 't-disc'])
      expect(await sidebarRow.getAttribute('data-disconnected')).toBeNull()
    } finally {
      await handle.dispose()
    }
  }, 30_000)

  test('snoozed shelf, snooze & error banners, and ongoing header chip & sidebar marks', async () => {
    const now = Date.now()
    const snoozedClaude = makeAgentTerminal('t-snoozed', {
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
    const goalCodex = makeAgentTerminal('t-goal', {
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
    const loopAgy = makeAgentTerminal('t-loop', {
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

    const baseSnap = makeSnapshot([snoozedClaude, goalCodex, loopAgy], {
      socketPath: '/tmp/herdr-snooze-ui.sock',
      coreName: 'herdr-snooze',
      docs: makeLocalSpaceDocs(['t-snoozed', 't-goal', 't-loop']),
    })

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
      't-snoozed': makeSimpleTranscript(
        't-snoozed',
        'claude',
        '/fixture/.claude/projects/vela/s1.jsonl',
        '11111111-2222-4333-8444-555555555501',
        [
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
        'claude-sonnet-4-5',
      ),
      't-goal': makeSimpleTranscript(
        't-goal',
        'codex',
        '/fixture/.codex/sessions/g1.jsonl',
        '11111111-2222-4333-8444-555555555502',
        [
          {
            id: 'g-1',
            role: 'assistant',
            text: 'All checks currently green.',
            at: new Date(now - 20_000).toISOString(),
          },
        ],
      ),
      't-loop': makeSimpleTranscript(
        't-loop',
        'agy',
        '/fixture/.agy/sessions/l1.jsonl',
        '11111111-2222-4333-8444-555555555503',
        [
          {
            id: 'l-1',
            role: 'assistant',
            text: 'Monitoring PR checks.',
            at: new Date(now - 10_000).toISOString(),
          },
        ],
      ),
    }

    const handle = await installHerdrUiBridge(
      page,
      {
        settings: { ...initialSettings, locale: 'en' },
        snapshot: baseSnap,
        transcripts,
      },
      () => {
        const b = window.__velaTestBridge!
        const resumed: string[] = []
        const cancelled: string[] = []
        b.patchBridge({
          legacyProjects: async () => [
            {
              channel: 'local',
              id: 'proj-vela',
              name: 'Vela',
              cwd: '/fixture/vela-app',
              hubSessionId: 'hub-1',
            },
          ],
        })
        const deleteSnooze = (addr: string) => {
          const snap = b.getSnapshot()
          if (!snap.snoozed) return
          const next = { ...snap.snoozed }
          delete next[addr]
          b.emitSnapshot({
            ...snap,
            snoozed: Object.keys(next).length > 0 ? next : undefined,
          })
        }
        b.patchHerdr({
          resumeSnoozedNow: async (addr: string) => {
            resumed.push(addr)
            deleteSnooze(addr)
            return true
          },
          cancelSnooze: async (addr: string) => {
            cancelled.push(addr)
            deleteSnooze(addr)
            return true
          },
        })
        localStorage.removeItem('vela:herdr-snoozed-shelf-open')
        window.__herdrSnoozeUiTest = {
          resumed,
          cancelled,
          emitSnapshot: (snap) => b.emitSnapshot(snap),
        }
      },
    )

    try {
      await openRenderer()

      await page
        .locator('[data-herdr-row="t-goal"]')
        .waitFor({ state: 'visible' })
      expect(
        await page.locator('[data-herdr-snoozed-shelf="true"]').count(),
      ).toBe(0)

      await page.evaluate((snap: HerdrSnapshot) => {
        window.__herdrSnoozeUiTest?.emitSnapshot(snap)
      }, enrichedSnap)

      const shelf = page.locator('[data-herdr-snoozed-shelf="true"]')
      await shelf.waitFor({ state: 'visible' })
      const countdownText = await page
        .locator('[data-snooze-countdown="t-snoozed"]')
        .textContent()
      expect(countdownText).toContain('resumes in')

      await page
        .locator('[data-herdr-row="t-goal"] [data-sidebar-ongoing-mark="goal"]')
        .waitFor({ state: 'visible' })
      await page
        .locator('[data-herdr-row="t-loop"] [data-sidebar-ongoing-mark="loop"]')
        .waitFor({ state: 'visible' })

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

      await page
        .locator('[data-herdr-snoozed-item="t-snoozed"] button')
        .first()
        .click()
      const snoozeBanner = page.locator('[data-herdr-snooze-banner="true"]')
      await snoozeBanner.waitFor({ state: 'visible' })
      expect(await snoozeBanner.textContent()).toContain('Snoozed · resumes in')
      expect(
        await page.locator('[data-herdr-usage-limit="true"]').count(),
      ).toBe(0)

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
        .locator(
          '[data-herdr-snoozed-item="t-snoozed"][data-snooze-failed="true"]',
        )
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

      await page.locator('[data-snooze-banner-action="resume-now"]').click()
      await shelf.waitFor({ state: 'hidden' })
      const harness = await page.evaluate(() => ({
        resumed: window.__herdrSnoozeUiTest?.resumed ?? [],
        cancelled: window.__herdrSnoozeUiTest?.cancelled ?? [],
      }))
      expect(harness.resumed).toEqual(['t-snoozed'])

      const updateGoalError = (
        msg: string,
        offsetMs: number,
      ): HerdrSnapshot => ({
        ...baseSnap,
        terminals: baseSnap.terminals.map((term) =>
          term.address === 't-goal'
            ? {
                ...term,
                status: { state: 'error', app: 'antigravity', msg },
                status_ms: now + offsetMs,
              }
            : term,
        ),
      })
      const genericErrSnap = updateGoalError(
        'Upstream transport error: stream closed unexpectedly (502)',
        10_000,
      )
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
      expect(
        await page.locator('[data-herdr-usage-limit="true"]').count(),
      ).toBe(0)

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

      const agyQuotaSnap = updateGoalError(
        'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h54m5s.',
        20_000,
      )
      await page.evaluate((snap: HerdrSnapshot) => {
        window.__herdrSnoozeUiTest?.emitSnapshot(snap)
      }, agyQuotaSnap)
      const limitBanner = page.locator('[data-herdr-usage-limit="true"]')
      await limitBanner.waitFor({ state: 'visible' })
      expect(await limitBanner.textContent()).toContain(
        'Individual quota reached',
      )
      expect(await errBanner.count()).toBe(0)

      await limitBanner.locator('button[aria-label]').click()
      await limitBanner.waitFor({ state: 'hidden' })
      expect(await errBanner.count()).toBe(0)
    } finally {
      await handle.dispose()
    }
  }, 30_000)

  test('active subagent Working keep-alive, sidechain JSONL drill-down, and archived read-only drawer', async () => {
    const now = Date.now()
    const parentClaude = makeAgentTerminal('t-parent', {
      engine: 'claude',
      title: 'Release Coordinator',
      labels: {
        'herdr.space': 'sp-vela',
        'vela.gui': '1',
        'vela.title': 'Release Coordinator',
      },
      status: { state: 'idle', app: 'claude-code' },
      status_ms: now - 15_000,
    })

    const initialSnap = makeSnapshot([parentClaude], {
      socketPath: '/tmp/herdr-subagent-ui.sock',
      coreName: 'herdr-subagent',
      docs: makeLocalSpaceDocs(['t-parent']),
      activeSubagents: {
        't-parent': {
          count: 1,
          checkedAtMs: now,
          entries: [
            {
              id: 'claude_bg:toolu_live_bg',
              kind: 'claude_bg',
              callId: 'toolu_live_bg',
              agentId: 'a1',
              description: 'Inspect desktop build scripts',
              launchedAtMs: now - 12_000,
            },
          ],
        },
      },
      archivedChats: [
        {
          id: 'arch-1',
          title: 'Archived Subagent Audit',
          engine: 'claude',
          machine: null,
          cwd: '/fixture/vela-app',
          spaceId: 'sp-vela',
          spaceName: 'vela-app',
          sessionId: 'sess-arch-1',
          transcriptPath: '/fixture/.claude/projects/vela/sess-arch-1.jsonl',
          terminalAddress: 't-old',
          archivedAt: now - 3_600_000,
          canReopen: true,
        },
      ],
    })

    const liveTranscript: HerdrTranscriptState = {
      terminal: 't-parent',
      binding: {
        kind: 'file',
        engine: 'claude',
        path: '/fixture/.claude/projects/vela/s1.jsonl',
        sessionId: 's1',
      },
      messages: [
        {
          id: 'u-1',
          sessionId: 's1',
          role: 'user',
          text: 'Kick off a background audit of the desktop build.',
          createdAt: new Date(now - 20_000).toISOString(),
        },
        {
          id: 'a-1',
          sessionId: 's1',
          role: 'assistant',
          text: 'Launched background subagent to audit the build scripts.',
          createdAt: new Date(now - 12_000).toISOString(),
          tools: [
            {
              id: 'toolu_live_bg',
              name: 'Agent',
              input: {
                description: 'Inspect desktop build scripts',
                subagent_type: 'Explore',
                prompt: 'Audit package.json and build scripts for regressions.',
                run_in_background: true,
              },
              status: 'running',
              background: true,
            },
          ],
        },
      ],
      totalLines: 2,
      hasEarlier: false,
      model: 'claude-sonnet-4-6',
    }

    const initialSubagentResult: HerdrSubagentTranscriptResult = {
      status: 'ready',
      toolUseId: 'toolu_live_bg',
      engine: 'claude',
      agentType: 'Explore',
      description: 'Inspect desktop build scripts',
      finished: false,
      totalLines: 3,
      hasEarlier: false,
      messages: [
        {
          id: 'sub-u1',
          sessionId: 'sub',
          role: 'user',
          text: 'Audit package.json and build scripts for regressions.',
          createdAt: new Date(now - 11_000).toISOString(),
        },
        {
          id: 'sub-a1',
          sessionId: 'sub',
          role: 'assistant',
          text: 'Verified `bun run desktop:check` and Vite build outputs.',
          createdAt: new Date(now - 6_000).toISOString(),
          tools: [
            {
              id: 'sub-tool-1',
              name: 'Read',
              input: { file_path: 'apps/desktop/package.json' },
              output: '{"name":"@vela/desktop"}',
              status: 'done',
            },
          ],
        },
      ],
    }

    const handle = await installHerdrUiBridge(
      page,
      {
        settings: { ...initialSettings, locale: 'en', theme: 'light' },
        snapshot: initialSnap,
        transcripts: { 't-parent': liveTranscript },
      },
      ({ subagentArg }: { subagentArg: HerdrSubagentTranscriptResult }) => {
        const b = window.__velaTestBridge!
        let currentSubagent = structuredClone(subagentArg)
        const subagentCalls: HerdrSubagentTranscriptInput[] = []
        b.patchBridge({
          copyMessageCode: async () => {},
          legacyProjects: async () => [
            {
              channel: 'local',
              id: 'proj-vela',
              name: 'Vela',
              cwd: '/fixture/vela-app',
              hubSessionId: 'hub-1',
            },
          ],
        })
        b.patchHerdr({
          getReplySuggestions: async () => ({ suggestions: [] }),
          getStepSummaries: async () => ({ summaries: {} }),
          getSubagentTranscript: async (
            input: HerdrSubagentTranscriptInput,
          ) => {
            subagentCalls.push(structuredClone(input))
            return structuredClone(currentSubagent)
          },
          listRewindPoints: async () => ({ points: [] }),
          previewRewind: async () => ({ files: [] }),
          executeRewind: async () => ({ ok: true }),
          branchSession: async () => ({ ok: false }),
          archiveTerminal: async () => b.getSnapshot().archivedChats![0]!,
          getArchivedTranscript: async () => ({
            ...structuredClone(b.getTranscript('t-parent')!),
            terminal: 'archived:arch-1',
          }),
          deleteArchivedChat: async () => {},
          reopenArchivedChat: async () =>
            structuredClone(b.getSnapshot().terminals[0]!),
          searchTranscripts: async () => ({ matches: [] }),
          sleepTerminal: async () => ({ slept: false }),
          wakeTerminal: async () => ({ woken: false }),
          resumeTerminal: async () => ({ resumed: false }),
          listWorktreeBranches: async () => ({
            branches: [],
            defaultBranch: null,
          }),
          inspectWorktree: async () => null,
          removeWorktree: async () => ({ ok: true }),
          getWorktreePrStatus: async () => null,
        })
        window.__herdrSubagentUiTest = {
          subagentCalls,
          emitSnapshot: (snap) => b.emitSnapshot(snap),
          setSubagentResult: (next) => {
            currentSubagent = structuredClone(next)
          },
        }
      },
      { subagentArg: initialSubagentResult },
    )

    try {
      await openRenderer()

      await page
        .locator('[data-herdr-row="t-parent"]')
        .waitFor({ state: 'visible' })
      await page.locator('[data-herdr-row="t-parent"]').click()
      await page
        .getByRole('status')
        .filter({ hasText: 'Inspect desktop build scripts' })
        .waitFor({ timeout: 8_000 })

      const pill = page.locator('[data-herdr-subagent-pill="true"]')
      await pill.waitFor({ timeout: 8_000 })
      await pill.click()
      const drawer = page.locator('[data-herdr-subagent-drawer="true"]')
      await drawer.waitFor({ timeout: 5_000 })
      await drawer.getByText('Inspect desktop build scripts').click()

      await drawer.getByText('Vite build outputs').waitFor({ timeout: 5_000 })
      const calls = await page.evaluate(
        () => window.__herdrSubagentUiTest?.subagentCalls ?? [],
      )
      expect(calls.length).toBeGreaterThanOrEqual(1)
      expect(calls[0]).toEqual({
        terminal: 't-parent',
        toolUseId: 'toolu_live_bg',
      })

      await page.evaluate(
        ({ snap, doneSub }) => {
          window.__herdrSubagentUiTest?.setSubagentResult(doneSub)
          window.__herdrSubagentUiTest?.emitSnapshot({
            ...snap,
            activeSubagents: undefined,
          })
        },
        {
          snap: initialSnap,
          doneSub: { ...initialSubagentResult, finished: true },
        },
      )
      await page.waitForTimeout(300)
    } finally {
      await handle.dispose()
    }
  }, 30_000)
})
