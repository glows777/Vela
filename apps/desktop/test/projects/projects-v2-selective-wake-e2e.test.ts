import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  Message,
  SettingsState,
} from '../../src/shared/bridge.ts'
import {
  formatProjectUpdatesTrailer,
  normalizeUserTurnDisplay,
} from '../../src/shared/display-projection/plain-preview.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../src/shared/herdr.ts'
import {
  PROJECT_LABEL_KEY,
  type ProjectPendingMainUpdate,
  type ProjectRecord,
  type ProjectRoutine,
  type ProjectThreadProposal,
} from '../../src/shared/projects.ts'
import type {
  ProjectsBridge,
  ProjectsBridgeEvent,
} from '../../src/shared/projects-bridge.ts'
import {
  initialSettings,
  setupRendererHarness,
} from '../renderer-test-harness.ts'

type SelectiveWakeHarness = {
  pushProposal: (slug: string, proposal: ProjectThreadProposal) => void
  setPendingUpdates: (slug: string, updates: ProjectPendingMainUpdate[]) => void
  setNextSyncResult: (res: { delivered: boolean; reason?: string }) => void
  startItemCalls: Array<{
    proposalId: string
    itemId: string
    overrides?: { notifyMain?: boolean }
  }>
  startAllCalls: Array<{
    proposalId: string
    overrides?: { notifyMain?: boolean }
  }>
  pendingRpcCalls: Array<{ action: string; projectSlug: string }>
  routineUpserts: Array<{
    projectSlug: string
    routine: Record<string, unknown>
  }>
}

declare global {
  interface Window {
    __selectiveWakeE2E?: SelectiveWakeHarness
  }
}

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

function installSelectiveWakeBridge({
  settingsArg,
  nowMs,
  projLabelKey,
  cleanedUserDisplay,
}: {
  settingsArg: SettingsState
  nowMs: number
  projLabelKey: string
  cleanedUserDisplay: string
}): void {
  const noopUnsub = () => () => {}
  const noopAsync = async () => {}
  const defaults = {
    coordinator: { engine: 'claude' as const, model: 'sonnet-4' },
    defaultThread: { engine: 'codex' as const, model: 'gpt-5.4' },
  }
  const projects: ProjectRecord[] = [
    {
      schemaVersion: 1,
      id: 'proj-vela-core',
      slug: 'vela-core',
      name: 'Vela Core',
      goal: 'Selective Main wake policy UI',
      repos: [
        {
          id: 'repo-1',
          path: '/fixture/vela-core',
          machine: null,
          defaultBranch: 'main',
        },
      ],
      engineDefaults: defaults,
      useAccountMemory: true,
      p2pEnabled: true,
      autoSleepIdleThreads: true,
      worktreeSetupScript: '',
      pinned: true,
      archived: false,
      mainTerminalAddress: 'local/main-vela-core',
      createdAt: nowMs - 60_000,
      updatedAt: nowMs,
    },
    {
      schemaVersion: 1,
      id: 'proj-notes',
      slug: 'no-repo-notes',
      name: 'No Repo Notes',
      goal: 'Research workspace with zero connected repos',
      repos: [],
      engineDefaults: defaults,
      useAccountMemory: true,
      p2pEnabled: true,
      autoSleepIdleThreads: true,
      worktreeSetupScript: '',
      pinned: false,
      archived: false,
      mainTerminalAddress: null,
      createdAt: nowMs - 120_000,
      updatedAt: nowMs - 30_000,
    },
  ]

  const proposalsBySlug = new Map<string, ProjectThreadProposal[]>([
    ['vela-core', []],
    ['no-repo-notes', []],
  ])
  const pendingUpdatesBySlug = new Map<string, ProjectPendingMainUpdate[]>([
    ['vela-core', []],
    ['no-repo-notes', []],
  ])
  const routinesBySlug = new Map<string, ProjectRoutine[]>([
    ['vela-core', []],
    ['no-repo-notes', []],
  ])
  const startItemCalls: SelectiveWakeHarness['startItemCalls'] = []
  const startAllCalls: SelectiveWakeHarness['startAllCalls'] = []
  const pendingRpcCalls: SelectiveWakeHarness['pendingRpcCalls'] = []
  const routineUpserts: SelectiveWakeHarness['routineUpserts'] = []
  let nextSyncResult: { delivered: boolean; reason?: string } = {
    delivered: true,
  }
  const listeners = new Set<(ev: ProjectsBridgeEvent) => void>()
  const emitProjectEvent = (ev: ProjectsBridgeEvent) => {
    for (const cb of listeners) cb(ev)
  }

  const mainTerm: HerdrTerminal = {
    address: 'local/main-vela-core',
    machine: null,
    engine: 'claude',
    name: 'Vela Core Main',
    title: 'Vela Core Main',
    labels: {
      'herdr.space': 'sp-1',
      'vela.gui': '1',
      [projLabelKey]: 'vela-core',
      'vela.role': 'main',
    },
    argv: ['claude'],
    cwd: '/fixture/vela-core',
    state: 'live',
    created_ms: nowMs - 30_000,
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
    status: { state: 'idle', app: 'claude' },
    status_ms: nowMs - 2_000,
    records: {},
    foreground: {
      pid: 101,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/vela-core',
    },
    first_message: null,
    template: null,
    identity: 'id-main-vela-core',
  }

  const herdrSnap: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-sw-e2e.sock',
    version: '0.1.24',
    coreName: 'default',
    features: ['automatic_input'],
    terminals: [mainTerm],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  }

  const userMsg: Message = {
    id: 'main-u1',
    sessionId: mainTerm.address,
    role: 'user',
    text: cleanedUserDisplay,
    createdAt: new Date(nowMs - 5_000).toISOString(),
  }
  const assistantMsg: Message = {
    id: 'main-a1',
    sessionId: mainTerm.address,
    role: 'assistant',
    text: 'I saw the latest updates and kept everything synced.',
    createdAt: new Date(nowMs - 2_000).toISOString(),
  }
  const mainTranscript: HerdrTranscriptState<Message> = {
    terminal: mainTerm.address,
    binding: {
      kind: 'file',
      engine: 'claude',
      sessionId: 'main-sess-sw',
      source: 'label',
    },
    messages: [userMsg, assistantMsg],
    canonicalTurns: [
      {
        id: 'main-u1',
        role: 'user',
        message: userMsg,
        mergedMessageIds: ['main-u1'],
        segments: [],
        displayText: cleanedUserDisplay,
        plainPreview: cleanedUserDisplay,
      },
      {
        id: 'main-a1',
        role: 'assistant',
        message: assistantMsg,
        mergedMessageIds: ['main-a1'],
        segments: [],
        displaySegments: [
          {
            kind: 'prose',
            id: 'seg-a1',
            markdown: 'I saw the latest updates and kept everything synced.',
          },
        ],
        plainPreview: assistantMsg.text,
      },
    ],
    totalLines: 2,
    hasEarlier: false,
  }

  const projectsBridge = {
    listProjects: async () => structuredClone(projects),
    info: async ({ projectSlug }: { projectSlug: string }) => {
      const project =
        projects.find((p) => p.slug === projectSlug) ?? projects[0]!
      return structuredClone({
        project,
        instructions: '',
        activeWork: '',
        threads: [],
        pendingProposals: proposalsBySlug.get(projectSlug) ?? [],
        pendingP2PApprovals: [],
        p2pGrants: [],
        pendingMainUpdates: pendingUpdatesBySlug.get(projectSlug) ?? [],
      })
    },
    startProposedThread: async (input: {
      projectSlug: string
      proposalId: string
      itemId: string
      overrides?: { notifyMain?: boolean }
    }) => {
      startItemCalls.push({
        proposalId: input.proposalId,
        itemId: input.itemId,
        overrides: input.overrides,
      })
      const prop = (proposalsBySlug.get(input.projectSlug) ?? []).find(
        (p) => p.id === input.proposalId,
      )!
      const item = prop.items.find((i) => i.id === input.itemId)!
      item.status = 'started'
      item.threadId = `thr-${item.id}`
      if (prop.items.every((i) => i.status !== 'pending'))
        prop.status = 'resolved'
      emitProjectEvent({
        type: 'proposal_updated',
        proposal: structuredClone(prop),
      })
      return { proposal: structuredClone(prop) }
    },
    startAllProposedThreads: async (input: {
      projectSlug: string
      proposalId: string
      overrides?: { notifyMain?: boolean }
    }) => {
      startAllCalls.push({
        proposalId: input.proposalId,
        overrides: input.overrides,
      })
      const prop = (proposalsBySlug.get(input.projectSlug) ?? []).find(
        (p) => p.id === input.proposalId,
      )!
      for (const item of prop.items) {
        if (item.status === 'pending') {
          item.status = 'started'
          item.threadId = `thr-${item.id}`
        }
      }
      prop.status = 'resolved'
      emitProjectEvent({
        type: 'proposal_updated',
        proposal: structuredClone(prop),
      })
      return { proposal: structuredClone(prop), started: [], failed: [] }
    },
    dismissProposedThread: async (input: {
      projectSlug: string
      proposalId: string
      itemId?: string
    }) => {
      const prop = (proposalsBySlug.get(input.projectSlug) ?? []).find(
        (p) => p.id === input.proposalId,
      )!
      for (const item of prop.items) {
        if (!input.itemId || item.id === input.itemId) item.status = 'dismissed'
      }
      if (prop.items.every((i) => i.status !== 'pending'))
        prop.status = 'dismissed'
      emitProjectEvent({
        type: 'proposal_updated',
        proposal: structuredClone(prop),
      })
      return structuredClone(prop)
    },
    pendingMainUpdates: async (input: {
      action: 'list' | 'sync' | 'dismiss'
      projectSlug: string
    }) => {
      pendingRpcCalls.push({
        action: input.action,
        projectSlug: input.projectSlug,
      })
      const current = pendingUpdatesBySlug.get(input.projectSlug) ?? []
      if (input.action === 'list') return structuredClone(current)
      if (input.action === 'dismiss') {
        pendingUpdatesBySlug.set(input.projectSlug, [])
        emitProjectEvent({
          type: 'pending_main_updates_changed',
          projectSlug: input.projectSlug,
          updates: [],
        })
        return {
          projectSlug: input.projectSlug,
          dismissedCount: current.length,
        }
      }
      if (!nextSyncResult.delivered) {
        return {
          projectSlug: input.projectSlug,
          syncedCount: 0,
          delivered: false,
          mainTerminalAddress: null,
          reason: nextSyncResult.reason ?? 'main_offline',
        }
      }
      pendingUpdatesBySlug.set(input.projectSlug, [])
      emitProjectEvent({
        type: 'pending_main_updates_changed',
        projectSlug: input.projectSlug,
        updates: [],
      })
      return {
        projectSlug: input.projectSlug,
        syncedCount: current.length,
        delivered: true,
        mainTerminalAddress: 'local/main-vela-core',
      }
    },
    routines: async (input: {
      action: 'list' | 'upsert' | 'delete' | 'runNow'
      projectSlug: string
      routine?: Partial<ProjectRoutine> & {
        name: string
        prompt: string
        enabled: boolean
        trigger: ProjectRoutine['trigger']
      }
      routineId?: string
    }) => {
      const current = routinesBySlug.get(input.projectSlug) ?? []
      if (input.action === 'list')
        return { routines: structuredClone(current), recentRuns: [] }
      if (input.action === 'upsert' && input.routine) {
        routineUpserts.push({
          projectSlug: input.projectSlug,
          routine: structuredClone(
            input.routine as unknown as Record<string, unknown>,
          ),
        })
        const r = input.routine
        const record: ProjectRoutine = {
          id: r.id ?? `rtn-${current.length + 1}`,
          name: r.name,
          prompt: r.prompt,
          enabled: r.enabled,
          trigger: r.trigger,
          ...(r.target ? { target: r.target } : {}),
          ...(r.target !== 'main' && r.notifyMain !== undefined
            ? { notifyMain: r.notifyMain }
            : {}),
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }
        routinesBySlug.set(input.projectSlug, [
          ...current.filter((i) => i.id !== record.id),
          record,
        ])
        return structuredClone(record)
      }
      if (input.action === 'delete' && input.routineId) {
        routinesBySlug.set(
          input.projectSlug,
          current.filter((r) => r.id !== input.routineId),
        )
        return { deleted: true }
      }
      return {}
    },
    onEvent: (cb: (ev: ProjectsBridgeEvent) => void) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
  } as unknown as ProjectsBridge

  const herdrBridge = {
    getSnapshot: async () => structuredClone(herdrSnap),
    onSnapshot: noopUnsub,
    onNavigateTerminal: noopUnsub,
    getTranscript: async (addr: string) =>
      structuredClone(
        addr === mainTerm.address
          ? mainTranscript
          : {
              terminal: addr,
              binding: { kind: 'unbound', reason: 'not_found' },
              messages: [],
              totalLines: 0,
              hasEarlier: false,
            },
      ),
    unwatchTranscript: noopAsync,
    onTranscriptUpdate: noopUnsub,
    onLivePreview: noopUnsub,
    getApproval: async () => null,
    setActiveTerminal: noopAsync,
    markSeen: noopAsync,
    setLabel: noopAsync,
    getModelControl: async () => null,
    listCommands: async () => [],
    setPinned: async () => ({ pinned: true }),
    getSettings: async () => ({
      enabled: true,
      socketPath: '',
      defaultEngine: 'claude',
    }),
    attach: async () => ({
      id: 'att-1',
      write: noopAsync,
      resize: noopAsync,
      close: noopAsync,
    }),
    send: async () => ({ ok: true }),
    readScreen: async () => ({ text: '$ ready\n', lines: ['$ ready'] }),
    openInHerdr: noopAsync,
  }

  let currentSettings = structuredClone(settingsArg)
  const emptyList = async () => []
  const bridge: Partial<DesktopBridge> = {
    channels: async () => [{ name: 'local', description: 'Local' }],
    connection: async () => ({ connected: false }),
    legacyProjects: emptyList,
    sessions: emptyList,
    messages: async () => ({ messages: [] }),
    listApprovals: emptyList,
    settings: async () => ({ ...currentSettings, homeDir: '/fixture/home' }),
    savePreferences: async (patch) => {
      currentSettings = { ...currentSettings, ...patch }
      return structuredClone(currentSettings)
    },
    listRoutines: async () => ({ timezone: 'UTC', routines: [] }),
    listMemory: emptyList,
    listDrivers: async () => [{ id: 'vela', label: 'Vela', available: true }],
    driverModels: async () => ({
      driver: 'vela',
      models: [{ id: 'test-provider/original', name: 'Original' }],
      thinkingLevels: ['off', 'medium', 'high'],
    }),
    listEnvironments: emptyList,
    searchMessages: emptyList,
    onEvent: noopUnsub,
    herdr: herdrBridge as unknown as DesktopBridge['herdr'],
    projects: projectsBridge,
  }

  ;(window as unknown as { vela: DesktopBridge }).vela = {
    ...(window as unknown as { vela?: DesktopBridge }).vela,
    ...bridge,
  } as DesktopBridge

  window.__selectiveWakeE2E = {
    pushProposal: (slug, proposal) => {
      const list = proposalsBySlug.get(slug) ?? []
      list.push(proposal)
      proposalsBySlug.set(slug, list)
      emitProjectEvent({
        type: 'proposal_created',
        proposal: structuredClone(proposal),
      })
    },
    setPendingUpdates: (slug, updates) => {
      pendingUpdatesBySlug.set(slug, structuredClone(updates))
      emitProjectEvent({
        type: 'pending_main_updates_changed',
        projectSlug: slug,
        updates: structuredClone(updates),
      })
    },
    setNextSyncResult: (res) => {
      nextSyncResult = res
    },
    startItemCalls,
    startAllCalls,
    pendingRpcCalls,
    routineUpserts,
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

test('Slice 3 Renderer E2E: proposal notifyMain toggle, quiet Main pending-updates bar, clean user bubble, Routine Main|Thread targets + 0-repo guard', async () => {
  const now = Date.UTC(2026, 11, 28, 12, 0, 0)
  const rawPiggybackedUserText = `What changed while I was reviewing?\n\n${formatProjectUpdatesTrailer(
    [
      {
        threadId: 'thr_oauth',
        threadTitle: 'Fix OAuth redirect',
        status: 'ready_for_review',
        summary: 'Updated callback validation and tests pass.',
      },
    ],
  )}`
  const cleanedUserDisplay = normalizeUserTurnDisplay(
    rawPiggybackedUserText,
  ).displayText

  const script = await page.addInitScript(installSelectiveWakeBridge, {
    settingsArg: initialSettings,
    nowMs: now,
    projLabelKey: PROJECT_LABEL_KEY,
    cleanedUserDisplay,
  })

  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  try {
    await openRenderer()

    await page.locator('[data-sidebar-project-v2="vela-core"]').click()
    await page.locator('[data-project-workspace="vela-core"]').waitFor()

    // Clean Main user bubble with ZERO leaked piggyback trailer text
    const mainPaneText = await page
      .locator('[data-project-main-pane="vela-core"]')
      .innerText()
    expect(mainPaneText).toContain('What changed while I was reviewing?')
    expect(mainPaneText).not.toContain('[Vela project updates')
    expect(mainPaneText).not.toContain('vela project read')

    // 1. Start new threads proposal card: notifyMain false -> toggle ON -> single Start
    await page.evaluate((ts) => {
      window.__selectiveWakeE2E!.pushProposal('vela-core', {
        id: 'prop-s3-1',
        projectSlug: 'vela-core',
        summary: 'Single start notify override',
        notifyMain: false,
        status: 'pending',
        items: [
          {
            id: 'item-a',
            title: 'Audit OAuth callback',
            prompt: 'Verify redirect host matching',
            status: 'pending',
          },
        ],
        createdAt: ts,
        updatedAt: ts,
      })
    }, now)

    const notifyCheckbox1 = page.locator(
      '[data-proposal-notify-main="prop-s3-1"]',
    )
    await notifyCheckbox1.waitFor({ state: 'attached' })
    expect(await notifyCheckbox1.isChecked()).toBe(false)
    await page.locator('[data-proposal-notify-toggle="prop-s3-1"]').click()
    expect(await notifyCheckbox1.isChecked()).toBe(true)
    await page.locator('[data-proposal-start="item-a"]').click()

    await waitUntil(
      () =>
        page.evaluate(
          () => window.__selectiveWakeE2E!.startItemCalls.length === 1,
        ),
      'startProposedThread received notifyMain: true',
    )
    expect(
      await page.evaluate(() => window.__selectiveWakeE2E!.startItemCalls[0]),
    ).toEqual({
      proposalId: 'prop-s3-1',
      itemId: 'item-a',
      overrides: { notifyMain: true },
    })

    // Proposal 2: notifyMain preset true -> toggle OFF -> Start all batch
    await page.evaluate((ts) => {
      window.__selectiveWakeE2E!.pushProposal('vela-core', {
        id: 'prop-s3-2',
        projectSlug: 'vela-core',
        summary: 'Batch start override',
        notifyMain: true,
        status: 'pending',
        items: [
          { id: 'item-b1', title: 'Slice A', status: 'pending' },
          { id: 'item-b2', title: 'Slice B', status: 'pending' },
        ],
        createdAt: ts + 10,
        updatedAt: ts + 10,
      })
    }, now)

    const notifyCheckbox2 = page.locator(
      '[data-proposal-notify-main="prop-s3-2"]',
    )
    await notifyCheckbox2.waitFor({ state: 'attached' })
    expect(await notifyCheckbox2.isChecked()).toBe(true)
    await page.locator('[data-proposal-notify-toggle="prop-s3-2"]').click()
    expect(await notifyCheckbox2.isChecked()).toBe(false)
    await page.locator('[data-proposal-start-all="prop-s3-2"]').click()

    await waitUntil(
      () =>
        page.evaluate(
          () => window.__selectiveWakeE2E!.startAllCalls.length === 1,
        ),
      'startAllProposedThreads received notifyMain: false',
    )
    expect(
      await page.evaluate(() => window.__selectiveWakeE2E!.startAllCalls[0]),
    ).toEqual({
      proposalId: 'prop-s3-2',
      overrides: { notifyMain: false },
    })

    // 2. Main quiet pending-updates bar directly above Main composer
    await page.evaluate((ts) => {
      window.__selectiveWakeE2E!.setPendingUpdates('vela-core', [
        {
          seq: 1,
          projectSlug: 'vela-core',
          threadId: 'thr_1',
          threadTitle: 'Fix OAuth redirect',
          status: 'ready_for_review',
          kind: 'completed',
          summary: 'Updated callback validation.',
          updatedAt: ts,
        },
        {
          seq: 2,
          projectSlug: 'vela-core',
          threadId: 'thr_2',
          threadTitle: 'Update docs',
          status: 'done',
          kind: 'resolved',
          summary: 'Synced desktop docs.',
          updatedAt: ts + 5,
        },
      ])
    }, now)

    const pendingBar = page.locator(
      '[data-pending-main-updates-bar="vela-core"]',
    )
    await pendingBar.waitFor()
    expect(await pendingBar.innerText()).toContain('2 thread updates ready')
    expect(await pendingBar.innerText()).toContain('Summarize in Main')

    // Geometry: single-line bar sits directly above Main composer
    const geometry = await page.evaluate(() => {
      const bar = document
        .querySelector('[data-pending-main-updates-bar="vela-core"]')!
        .getBoundingClientRect()
      const composer = document
        .querySelector('[data-project-main-pane="vela-core"] textarea')!
        .getBoundingClientRect()
      return {
        barBottom: bar.bottom,
        barHeight: bar.height,
        composerTop: composer.top,
      }
    })
    expect(geometry.barHeight).toBeGreaterThan(24)
    expect(geometry.barHeight).toBeLessThan(60)
    expect(geometry.barBottom).toBeLessThanOrEqual(geometry.composerTop + 16)

    // Sync failure surfaces loudly without dismissing the bar
    await page.evaluate(() => {
      window.__selectiveWakeE2E!.setNextSyncResult({
        delivered: false,
        reason: 'main_offline',
      })
    })
    await page.locator('[data-pending-updates-sync="vela-core"]').click()
    await page.locator('[data-pending-updates-error="vela-core"]').waitFor()
    expect(
      await page
        .locator('[data-pending-updates-error="vela-core"]')
        .innerText(),
    ).toContain('main_offline')
    expect(await pendingBar.isVisible()).toBe(true)

    // Sync succeeds -> clears bar cleanly
    await page.evaluate(() => {
      window.__selectiveWakeE2E!.setNextSyncResult({ delivered: true })
    })
    await page.locator('[data-pending-updates-sync="vela-core"]').click()
    await waitUntil(
      async () => (await pendingBar.count()) === 0,
      'pending-updates bar cleared after sync',
    )

    // Dismiss button calls dismiss RPC and clears bar
    await page.evaluate((ts) => {
      window.__selectiveWakeE2E!.setPendingUpdates('vela-core', [
        {
          seq: 3,
          projectSlug: 'vela-core',
          threadId: 'thr_3',
          threadTitle: 'Polish styles',
          status: 'ready_for_review',
          kind: 'completed',
          summary: 'Checked Mono contrast.',
          updatedAt: ts + 20,
        },
      ])
    }, now)
    await pendingBar.waitFor()
    expect(await pendingBar.innerText()).toContain('1 thread update ready')
    await page.locator('[data-pending-updates-dismiss="vela-core"]').click()
    await waitUntil(
      async () => (await pendingBar.count()) === 0,
      'pending-updates bar cleared after dismiss',
    )
    expect(
      await page.evaluate(() => window.__selectiveWakeE2E!.pendingRpcCalls),
    ).toEqual([
      { action: 'sync', projectSlug: 'vela-core' },
      { action: 'sync', projectSlug: 'vela-core' },
      { action: 'dismiss', projectSlug: 'vela-core' },
    ])

    // 3. Routine Main | Thread target & Notify Main switch (project WITH repo)
    await page.locator('[data-overview-tab="routines"]').click()
    await page.locator('[data-overview-routines="vela-core"]').waitFor()
    await page.locator('[data-overview-add-routine="true"]').click()
    await page.locator('[data-routine-target-section="true"]').waitFor()

    const threadRadio = page.locator(
      '[data-routine-target-section="true"] input[value="thread"]',
    )
    expect(await threadRadio.isChecked()).toBe(true)
    expect(await threadRadio.isDisabled()).toBe(false)
    await page.locator('[data-routine-notify-main-switch="true"]').click()
    await page.locator('#proj-v2-routine-name').fill('Nightly CI Audit')
    await page.locator('#proj-v2-routine-prompt').fill('Check main CI')
    await page.locator('[data-project-routine-submit="true"]').click()

    await page.locator('[data-routine-card="rtn-1"]').waitFor()
    expect(
      await page
        .locator('[data-routine-card="rtn-1"] [data-routine-target="thread"]')
        .isVisible(),
    ).toBe(true)
    expect(
      await page
        .locator(
          '[data-routine-card="rtn-1"] [data-routine-notify-main="true"]',
        )
        .isVisible(),
    ).toBe(true)
    expect(
      await page.evaluate(
        () => window.__selectiveWakeE2E!.routineUpserts[0]?.routine,
      ),
    ).toMatchObject({
      name: 'Nightly CI Audit',
      target: 'thread',
      notifyMain: true,
    })

    // Edit routine -> switch to Main -> Notify Main collapses -> save -> target becomes Main
    await page.locator('[data-routine-edit="rtn-1"]').click()
    await page.locator('[data-routine-target-section="true"]').waitFor()
    await page
      .locator('[data-routine-target-section="true"] label', {
        hasText: /^Main$/,
      })
      .click()
    await page.locator('[data-project-routine-submit="true"]').click()
    await page
      .locator('[data-routine-card="rtn-1"] [data-routine-target="main"]')
      .waitFor()
    expect(
      await page
        .locator(
          '[data-routine-card="rtn-1"] [data-routine-notify-main="true"]',
        )
        .count(),
    ).toBe(0)

    // Toggle enabled -> preserves target: 'main'
    await page.locator('[data-routine-toggle="rtn-1"]').click()
    await waitUntil(
      () =>
        page.evaluate(
          () => window.__selectiveWakeE2E!.routineUpserts.length === 3,
        ),
      'toggle preserved routine target',
    )
    expect(
      await page.evaluate(
        () => window.__selectiveWakeE2E!.routineUpserts[2]?.routine,
      ),
    ).toMatchObject({ target: 'main', enabled: false })

    // 4. 0-repo project -> Thread disabled with explanation & defaults to Main
    await page.locator('[data-sidebar-project-v2="no-repo-notes"]').click()
    await page.locator('[data-project-workspace="no-repo-notes"]').waitFor()
    await page.locator('[data-project-overview-toggle="true"]').click()
    await page.locator('[data-overview-tab="routines"]').click()
    await page.locator('[data-overview-add-routine="true"]').click()
    await page.locator('[data-routine-target-section="true"]').waitFor()

    const noRepoMainRadio = page.locator(
      '[data-routine-target-section="true"] input[value="main"]',
    )
    const noRepoThreadRadio = page.locator(
      '[data-routine-target-section="true"] input[value="thread"]',
    )
    expect(await noRepoMainRadio.isChecked()).toBe(true)
    expect(await noRepoThreadRadio.isDisabled()).toBe(true)
    await page.locator('[data-routine-thread-requires-repo="true"]').waitFor()
    expect(
      await page.locator('[data-routine-notify-main-switch="true"]').count(),
    ).toBe(0)

    await page.keyboard.press('Escape')
    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 45_000)
