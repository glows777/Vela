import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
} from '../../src/shared/projects.ts'
import {
  initialSettings,
  setupRendererHarness,
} from '../renderer-test-harness.ts'
import { installProjectsV2E2EBridge } from './projects-v2-e2e-fixture.ts'

async function waitUntil(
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

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

test('Projects v2 forwarded & runtime-injected messages default-collapse across Main, Drilldown, and Fullscreen', async () => {
  const now = Date.UTC(2026, 11, 28, 10, 12, 0)
  const mainAddr = 'local/proj-duplex-main'
  const threadAddr = 'local/proj-duplex-th-1'

  const handoffText = [
    '# Project Main Coordinator Handoff — Duplex Gateway (`duplex-gateway`)',
    '',
    'Previous Main session `main_prev_1` (agy, terminal `t0`) has been archived as read-only.',
    '',
    '## Next Steps',
    '- Run `vela project info` first.',
  ].join('\n')

  const singleUpdateText = [
    '[Wake Context — applies to this wake turn only]',
    'current_time: 2026-12-30T01:29:00.000Z',
    'wake_reason: thread_message',
    'user_presence: present',
    '',
    '--- Event (type=thread_message, time=2026-12-30T01:29:00.000Z, thread_id=th-1, thread_title="Diagnose handoff failure logs") ---',
    'Approval required: Do you trust the contents of this project?',
    'Sign in required',
  ].join('\n')

  const coalescedUpdateText = [
    '[Wake Context — applies to this wake turn only]',
    'current_time: 2026-12-30T01:30:00.000Z',
    'wake_reason: thread_message',
    'user_presence: present',
    '',
    '--- Event (type=thread_message, time=2026-12-30T01:29:00.000Z, thread_id=th-1, thread_title="Diagnose handoff failure logs") ---',
    'Completed.',
    '',
    '--- Event (type=thread_message, time=2026-12-30T01:30:00.000Z, thread_id=th-2, thread_title="Verify patch") ---',
    'Failed with exit 1.',
  ].join('\n')

  const crossProjectText = [
    '[Cross-Project Message · ask · from Vela Core (vela-core)]',
    'correlationId: corr_42 | hop: 1/3',
    '',
    'Please confirm audio gap threshold.',
  ].join('\n')

  const routineTriggerText = [
    '[Routine: Nightly Log Audit (cron)]',
    'Check overnight handoff failures.',
    'If anything requires attention or reporting, post your findings with post_message(target="channel", ...). If nothing requires action or reporting, conclude silently with no_reply_needed({ reason: "nothing_to_add" }).',
  ].join('\n')

  const humanPromptText =
    'Open a thread to inspect handoff failure logs; also explain [Project Thread Update] behavior.'
  const forwardedTaskText =
    'Inspect local main recordings and locate the exact handoff failure root cause.\n\n### Steps\n1. Read recordings\n2. Check timeline.py'
  const humanSteerText = 'Also check pipecat_gateway/engine/gateway_session.py.'

  const baseBridgeScript = await page.addInitScript(
    installProjectsV2E2EBridge,
    {
      settingsArg: initialSettings,
      nowMs: now,
      projLabelKey: PROJECT_LABEL_KEY,
      baseProject: {
        schemaVersion: 1,
        id: 'proj-duplex',
        slug: 'duplex-gateway',
        name: 'Duplex Gateway',
        goal: 'Debug voice handoff',
        repos: [
          {
            id: 'r1',
            path: '/fixture/duplex',
            machine: null,
            defaultBranch: 'main',
          },
        ],
        engineDefaults: {
          coordinator: { engine: 'agy', model: 'gemini-4-neon-medium' },
          defaultThread: { engine: 'agy', model: 'gemini-4-neon-medium' },
        },
        useAccountMemory: true,
        p2pEnabled: true,
        autoSleepIdleThreads: true,
        worktreeSetupScript: '',
        pinned: false,
        archived: false,
        mainTerminalAddress: mainAddr,
        previousMainSessions: [
          {
            id: 'main_prev_1',
            terminalAddress: 'local/proj-duplex-prev-main',
            engine: 'agy',
            model: 'gemini-4-neon-medium',
            startedAt: now - 120_000,
            handedOffAt: now - 30_000,
            readOnly: true,
          },
        ],
        createdAt: now - 60_000,
        updatedAt: now - 60_000,
      },
      baseTerminal: {
        address: 'base',
        machine: null,
        engine: 'agy',
        name: 'base',
        title: 'base',
        labels: { 'herdr.space': 'sp-1', 'vela.gui': '1' },
        argv: ['agy'],
        cwd: '/fixture/duplex',
        state: 'live',
        created_ms: now - 30_000,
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
        status: { state: 'idle', app: 'agy' },
        status_ms: now - 5_000,
        records: {},
        foreground: {
          pid: 101,
          name: 'agy',
          argv: ['agy'],
          cwd: '/fixture/duplex',
        },
        first_message: null,
        template: null,
        identity: 'id-base',
      },
      dirtyInspection: {
        machine: null,
        isGitRepo: true,
        isWorktree: true,
        repoRoot: '/fixture/duplex',
        worktreePath: '/fixture/wt',
        branchName: 'feat/th-1',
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
          reason: 'unmerged',
          headSha: 'abc1234',
          baseRef: 'main',
          baseSha: 'def5678',
          cached: false,
        },
        safeToRemove: true,
        warnings: [],
      },
      prStatus: {
        available: true,
        branch: 'feat/th-1',
        pr: null,
        checkedAtMs: now,
        cached: false,
      },
      gitStatus: {
        isRepo: true,
        branch: 'main',
        ahead: 0,
        behind: 0,
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
      },
    },
  )

  const overlayScript = await page.addInitScript(
    (cfg: {
      mainAddr: string
      threadAddr: string
      roleKey: string
      projKey: string
      nowMs: number
      mainMsgs: Array<{ id: string; role: 'user' | 'assistant'; text: string }>
      threadMsgs: Array<{
        id: string
        role: 'user' | 'assistant'
        text: string
      }>
    }) => {
      const w = window as unknown as {
        vela: {
          herdr: {
            getSnapshot: () => Promise<{
              terminals: Array<Record<string, unknown>>
            }>
            getTranscript: (addr: string) => Promise<Record<string, unknown>>
          }
          projects: {
            info: (arg: { projectSlug: string }) => Promise<{
              threads: Array<Record<string, unknown>>
              [k: string]: unknown
            }>
            read: (arg: {
              projectSlug: string
              threadId?: string
            }) => Promise<Record<string, unknown>>
          }
        }
      }
      const makeMsg = (
        addr: string,
        m: { id: string; role: 'user' | 'assistant'; text: string },
        idx: number,
      ) => ({
        id: m.id,
        sessionId: addr,
        role: m.role,
        text: m.text,
        createdAt: new Date(cfg.nowMs + idx * 1000).toISOString(),
      })
      const mainMessages = cfg.mainMsgs.map((m, i) =>
        makeMsg(cfg.mainAddr, m, i),
      )
      const threadMessages = cfg.threadMsgs.map((m, i) =>
        makeMsg(cfg.threadAddr, m, i),
      )
      const mainTerminal = {
        address: cfg.mainAddr,
        machine: null,
        engine: 'agy',
        name: 'Duplex Gateway',
        title: 'Duplex Gateway',
        labels: {
          'herdr.space': 'sp-1',
          'vela.gui': '1',
          [cfg.projKey]: 'duplex-gateway',
          [cfg.roleKey]: 'main',
        },
        argv: ['agy'],
        cwd: '/fixture/duplex',
        state: 'live',
        created_ms: cfg.nowMs - 20_000,
        finished_ms: null,
        pid: 201,
        parent: null,
        cols: 120,
        rows: 36,
        keep: true,
        reason: null,
        exit_code: null,
        signal: null,
        turn: 6,
        reported: true,
        status: { state: 'idle', app: 'agy' },
        status_ms: cfg.nowMs,
        records: {},
        foreground: {
          pid: 202,
          name: 'agy',
          argv: ['agy'],
          cwd: '/fixture/duplex',
        },
        first_message: null,
        template: null,
        identity: 'id-main',
      }
      const threadTerminal = {
        ...mainTerminal,
        address: cfg.threadAddr,
        name: 'Diagnose handoff failure logs',
        title: 'Diagnose handoff failure logs',
        labels: {
          'herdr.space': 'sp-1',
          'vela.gui': '1',
          [cfg.projKey]: 'duplex-gateway',
          [cfg.roleKey]: 'thread',
        },
        pid: 301,
        identity: 'id-th-1',
      }
      const seededThread = {
        id: 'th-1',
        projectSlug: 'duplex-gateway',
        title: 'Diagnose handoff failure logs',
        terminalAddress: cfg.threadAddr,
        machine: null,
        engine: 'agy',
        status: 'waiting_human',
        pinned: false,
        branch: 'feat/diag-handoff',
        worktreePath: '/fixture/wt/th-1',
        createdAt: cfg.nowMs,
        updatedAt: cfg.nowMs,
      }
      const origGetSnap = w.vela.herdr.getSnapshot.bind(w.vela.herdr)
      w.vela.herdr.getSnapshot = async () => {
        const snap = await origGetSnap()
        const existing = snap.terminals.filter(
          (t) => t.address !== cfg.mainAddr && t.address !== cfg.threadAddr,
        )
        return {
          ...snap,
          terminals: [...existing, mainTerminal, threadTerminal],
        }
      }
      const origGetTx = w.vela.herdr.getTranscript.bind(w.vela.herdr)
      w.vela.herdr.getTranscript = async (addr: string) => {
        if (addr === cfg.mainAddr) {
          return {
            terminal: cfg.mainAddr,
            binding: {
              kind: 'file',
              engine: 'agy',
              sessionId: 'sess-main',
              source: 'label',
            },
            messages: mainMessages,
            hasEarlier: false,
            totalLines: mainMessages.length,
          }
        }
        if (addr === cfg.threadAddr) {
          return {
            terminal: cfg.threadAddr,
            binding: {
              kind: 'file',
              engine: 'agy',
              sessionId: 'sess-th-1',
              source: 'label',
            },
            messages: threadMessages,
            hasEarlier: false,
            totalLines: threadMessages.length,
          }
        }
        if (addr === 'local/proj-duplex-prev-main') {
          return {
            terminal: addr,
            binding: {
              kind: 'file',
              engine: 'agy',
              sessionId: 'sess-prev-main',
              source: 'label',
            },
            messages: [
              makeMsg(addr, cfg.mainMsgs[0]!, 0),
              makeMsg(addr, cfg.mainMsgs[4]!, 1),
              makeMsg(addr, cfg.mainMsgs[2]!, 2),
            ],
            hasEarlier: false,
            totalLines: 3,
          }
        }
        return await origGetTx(addr)
      }
      const origInfo = w.vela.projects.info.bind(w.vela.projects)
      w.vela.projects.info = async (arg: { projectSlug: string }) => {
        const res = await origInfo(arg)
        if (arg.projectSlug === 'duplex-gateway') {
          return { ...res, threads: [seededThread] }
        }
        return res
      }
      const origRead = w.vela.projects.read.bind(w.vela.projects)
      w.vela.projects.read = async (arg: {
        projectSlug: string
        threadId?: string
      }) => {
        if (arg.projectSlug === 'duplex-gateway' && arg.threadId === 'th-1') {
          return {
            projectSlug: 'duplex-gateway',
            thread: seededThread,
            terminal: null,
            messages: threadMessages,
            todo: null,
          }
        }
        return await origRead(arg)
      }
    },
    {
      mainAddr,
      threadAddr,
      roleKey: PROJECT_ROLE_LABEL_KEY,
      projKey: PROJECT_LABEL_KEY,
      nowMs: now,
      mainMsgs: [
        { id: 'm-handoff', role: 'user', text: handoffText },
        { id: 'm-a0', role: 'assistant', text: 'Loaded project context.' },
        { id: 'm-human', role: 'user', text: humanPromptText },
        {
          id: 'm-a1',
          role: 'assistant',
          text: 'Started diagnostic thread [[thread:th-1]].',
        },
        { id: 'm-upd-1', role: 'user', text: singleUpdateText },
        {
          id: 'm-a2',
          role: 'assistant',
          text: 'The thread is waiting for trust confirmation.',
        },
        { id: 'm-upd-2', role: 'user', text: coalescedUpdateText },
        { id: 'm-a3', role: 'assistant', text: 'Reviewed both updates.' },
        { id: 'm-p2p', role: 'user', text: crossProjectText },
        { id: 'm-a4', role: 'assistant', text: 'Replied to Vela Core.' },
        { id: 'm-routine', role: 'user', text: routineTriggerText },
        { id: 'm-a5', role: 'assistant', text: 'No overnight regressions.' },
      ],
      threadMsgs: [
        { id: 't-u0', role: 'user', text: forwardedTaskText },
        { id: 't-a0', role: 'assistant', text: 'Reading recordings now.' },
        { id: 't-u1', role: 'user', text: humanSteerText },
        { id: 't-a1', role: 'assistant', text: 'Checked gateway_session.py.' },
      ],
    },
  )

  const pageErrors: string[] = []
  const onPageError = (err: Error) => {
    pageErrors.push(err.message)
    console.error('[projects-forwarded-e2e pageerror]', err.message)
  }
  page.on('pageerror', onPageError)

  try {
    await openRenderer()
    await page.locator('[data-sidebar-project-v2="duplex-gateway"]').click()

    const mainPane = page.locator('[data-project-main-pane="duplex-gateway"]')
    await mainPane
      .locator('[data-project-mode-switch="main:duplex-gateway"] label', {
        hasText: 'Session',
      })
      .click()
    const mainFolded = mainPane.locator('[data-project-forwarded]')
    await waitUntil(
      async () => (await mainFolded.count()) === 5,
      '5 folded runtime-injected messages in Main chat',
    )

    for (let i = 0; i < 5; i++) {
      expect(
        await mainFolded
          .nth(i)
          .locator('button[aria-expanded]')
          .getAttribute('aria-expanded'),
      ).toBe('false')
    }
    expect(
      await mainPane
        .locator('[data-project-forwarded-body][data-open="true"]')
        .count(),
    ).toBe(0)
    expect(
      await mainPane
        .locator('[data-project-forwarded-body]')
        .first()
        .isVisible(),
    ).toBe(false)

    const mainUserBubbles = mainPane.locator('[data-role="user"]')
    expect(await mainUserBubbles.count()).toBe(1)
    expect(await mainUserBubbles.first().innerText()).toContain(
      'explain [Project Thread Update] behavior',
    )

    // Expand and collapse the single v3 thread_message disclosure with zero horizontal overflow.
    const singleUpdateRow = page.locator('[data-reading-id="m-upd-1"]')
    const singleToggle = singleUpdateRow.locator('button[aria-expanded]')
    expect(await singleToggle.innerText()).toContain(
      'Thread update · Diagnose handoff failure logs',
    )
    await singleToggle.click()
    expect(await singleToggle.getAttribute('aria-expanded')).toBe('true')
    const expandedBody = singleUpdateRow.locator(
      '[data-project-forwarded-body="thread_update"]',
    )
    await expandedBody.waitFor({ state: 'visible' })
    expect(await expandedBody.innerText()).toContain('Sign in required')
    const overflowPx = await expandedBody.evaluate(
      (el) => el.scrollWidth - el.clientWidth,
    )
    expect(overflowPx).toBeLessThanOrEqual(1)
    await singleToggle.click()
    expect(await singleToggle.getAttribute('aria-expanded')).toBe('false')
    await expandedBody.waitFor({ state: 'hidden' })

    // Session Find (⌘F / Ctrl+F) discovers text inside a collapsed forwarded body and auto-reveals it.
    const findMod = process.platform === 'darwin' ? 'Meta' : 'Control'
    await page.keyboard.press(`${findMod}+KeyF`)
    const findInput = mainPane.locator('input[placeholder*="Find"]').first()
    await findInput.waitFor({ state: 'visible' })
    await findInput.fill('Sign in required')
    await waitUntil(
      async () =>
        (await singleToggle.getAttribute('aria-expanded')) === 'true' &&
        (await expandedBody.isVisible()),
      'session find auto-revealed collapsed forwarded message body',
    )
    await page.keyboard.press('Escape')

    // Previous main sessions archive dialog also folds runtime-injected forwarded messages.
    await mainPane.locator('[data-project-more-btn="true"]').click()
    await page.locator('[data-project-menu-prev-mains="true"]').click()
    const prevDialog = page.locator('[role="dialog"]').last()
    await prevDialog.waitFor({ state: 'visible' })
    await waitUntil(
      async () =>
        (await prevDialog.locator('[data-project-forwarded]').count()) === 2,
      'archived PreviousMainSessionsDialog folded 2 runtime-injected messages',
    )
    expect(await prevDialog.locator('[data-role="user"]').count()).toBe(1)
    await page.keyboard.press('Escape')
    await waitUntil(
      async () => (await page.locator('[role="dialog"]').count()) === 0,
      'PreviousMainSessionsDialog closed',
    )

    // Right-panel ThreadDrilldown folds leading forwarded prompt in Session mode while keeping human steer as user bubble.
    await page.locator('[data-thread-row="th-1"]').click()
    const drilldown = page.locator('[data-project-thread-drilldown="th-1"]')
    await drilldown.waitFor()
    await drilldown
      .locator('[data-project-mode-switch="thread:th-1"] label', {
        hasText: 'Session',
      })
      .click()
    const drilldownToggle = drilldown.locator(
      '[data-project-forwarded-toggle="forwarded_prompt"]',
    )
    await drilldownToggle.waitFor()
    expect(await drilldownToggle.getAttribute('aria-expanded')).toBe('false')
    expect(await drilldownToggle.innerText()).toContain(
      '1 message forwarded from project chat',
    )
    const drilldownUsers = drilldown.locator('[data-role="user"]')
    await waitUntil(
      async () => (await drilldownUsers.count()) === 1,
      'single human steer user bubble in ThreadDrilldown',
    )
    expect(await drilldownUsers.first().innerText()).toContain(humanSteerText)

    // Fullscreen Thread Dialog (`⤢`) also folds leading forwarded prompt by default in Session mode and expands on click.
    await page.locator('[data-thread-fullscreen-btn="th-1"]').click()
    const fullscreen = page.locator('[data-thread-fullscreen-dialog="th-1"]')
    await fullscreen.waitFor()
    await fullscreen
      .locator('[data-project-mode-switch="fullscreen:th-1"] label', {
        hasText: 'Session',
      })
      .click()
    const fsToggle = fullscreen.locator(
      '[data-project-forwarded-toggle="forwarded_prompt"]',
    )
    await fsToggle.waitFor()
    expect(await fsToggle.getAttribute('aria-expanded')).toBe('false')
    expect(await fsToggle.innerText()).toContain(
      '1 message forwarded from project chat',
    )
    expect(await fullscreen.locator('[data-role="user"]').count()).toBe(1)
    expect(
      await fullscreen.locator('[data-role="user"]').first().innerText(),
    ).toContain(humanSteerText)
    await fsToggle.click()
    expect(await fsToggle.getAttribute('aria-expanded')).toBe('true')
    const fsBody = fullscreen.locator(
      '[data-project-forwarded-body="forwarded_prompt"]',
    )
    await fsBody.waitFor({ state: 'visible' })
    expect(await fsBody.innerText()).toContain('Check timeline.py')

    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await overlayScript.dispose()
    await baseBridgeScript.dispose()
  }
}, 45_000)
