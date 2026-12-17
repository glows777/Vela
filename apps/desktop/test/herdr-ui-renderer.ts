import { expect } from 'bun:test'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  Project,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'
import type {
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../src/shared/herdr.ts'

declare global {
  interface Window {
    __herdrUiTest?: {
      runCalls: HerdrRunInput[]
      activeTerminals: Array<string | null>
      openInHerdrCalls: string[]
      emitNavigate(address: string): void
    }
  }
}

async function settleFrames(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  )
}

async function captureThemePair(
  page: Page,
  shotDir: string | undefined,
  baseName: string,
) {
  if (!shotDir) return
  await mkdir(shotDir, { recursive: true })
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((next) => {
      document.documentElement.dataset.theme = next
    }, theme)
    await settleFrames(page)
    await page.screenshot({ path: join(shotDir, `${baseName}-${theme}.png`) })
  }
  await page.evaluate(() => {
    delete document.documentElement.dataset.theme
  })
}

export async function verifyHerdrUi(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
  shotDirOverride?: string,
) {
  const shotDir = shotDirOverride ?? process.env.VELA_HERDR_SHOT_DIR
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  const now = Date.UTC(2026, 11, 17, 15, 0, 0)

  const project: Project = {
    id: 'proj-vela',
    channel: 'local',
    name: 'Vela',
    cwd: '/fixture/vela',
    hubSessionId: 'hub-vela',
  }

  const waitingSession: Session = {
    channel: 'local',
    sessionId: 'thread-vela-1',
    source: 'Desktop',
    chatId: project.id,
    chatKind: 'direct',
    projectId: project.id,
    task: 'Confirm release checklist',
    state: 'waiting',
    waitingReason: 'Approve shipping the nightly build?',
    pendingApproval: {
      id: 'ap-1',
      sessionId: 'thread-vela-1',
      kind: 'question',
      question: 'Approve shipping the nightly build?',
      createdAt: '2026-12-17T14:55:00.000Z',
    },
    requester: { id: 'local-user', name: 'You' },
    updatedAt: '2026-12-17T14:55:00.000Z',
  }

  const hubSession: Session = {
    channel: 'local',
    sessionId: 'hub-vela',
    source: 'Desktop',
    chatId: project.id,
    chatKind: 'direct',
    projectId: project.id,
    isHub: true,
    task: '',
    state: 'done',
    requester: { id: 'local-user', name: 'You' },
    updatedAt: '2026-12-17T14:40:00.000Z',
  }

  const baseTerminal = (
    address: string,
    overrides: Partial<HerdrTerminal>,
  ): HerdrTerminal => {
    const slash = address.indexOf('/')
    return {
      address,
      machine: slash > 0 ? address.slice(0, slash) : null,
      engine: 'claude',
      name: null,
      title: '',
      labels: {},
      argv: ['claude'],
      cwd: '/fixture/vela',
      state: 'live',
      created_ms: now - 300_000,
      finished_ms: null,
      pid: 2000,
      parent: null,
      cols: 120,
      rows: 40,
      keep: true,
      reason: null,
      exit_code: null,
      signal: null,
      turn: 2,
      reported: true,
      status: null,
      status_ms: now - 60_000,
      records: {},
      foreground: null,
      first_message: null,
      template: null,
      identity: `id-${address}`,
      ...overrides,
    }
  }

  const initialHerdr: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-fixture.sock',
    version: '0.1.23',
    coreName: 'default',
    features: ['automatic_input'],
    herdrAppAvailable: true,
    machines: [
      {
        name: 'buildbox',
        target: 'dev@buildbox',
        id: 'm-buildbox',
        host: 'buildbox.internal',
        version: '0.1.23',
        state: 'connected',
        session: 'default',
        temporary: false,
        via: false,
        since_ms: now - 900_000,
        why: null,
      },
    ],
    templates: [
      {
        name: 'reviewer',
        description: 'Read-only reviewer',
        command: 'claude',
        error: null,
      },
    ],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-vela',
            name: 'vela-app',
            folder: '/fixture/vela',
            tabs: [{ id: 'tab-1', name: 'main', terminals: ['t1', 't2'] }],
          },
        ],
      },
      buildbox: {
        machine: 'buildbox',
        version: 1,
        spaces: [
          {
            id: 'sp-api',
            name: 'api-server',
            folder: '/srv/api',
            tabs: [
              {
                id: 'tab-r1',
                name: 'oauth',
                terminals: ['buildbox/t10', 'buildbox/t11'],
              },
            ],
          },
        ],
      },
    },
    terminals: [
      baseTerminal('t1', {
        title: 'Refactor sidebar navigation',
        engine: 'agy',
        argv: ['agy'],
        labels: { 'herdr.space': 'sp-vela', 'herdr.pinned': '1' },
        status: {
          state: 'working',
          app: 'agy',
          msg: 'Updating sidebar layout',
        },
        status_ms: now - 15_000,
      }),
      baseTerminal('t2', {
        title: 'Audit diff parser',
        engine: 'codex',
        argv: ['codex', '--no-daemon'],
        labels: { 'herdr.space': 'sp-vela', 'herdr.seen': '3' },
        turn: 4,
        status: { state: 'done', app: 'codex' },
        status_ms: now - 45_000,
      }),
      baseTerminal('buildbox/t10', {
        title: 'Fix OAuth refresh race',
        engine: 'claude',
        cwd: '/srv/api',
        labels: { 'herdr.space': 'sp-api', 'git.branch': 'fix/oauth-race' },
        status: {
          state: 'blocked',
          app: 'claude',
          kind: 'permission',
          msg: 'Allow running cargo test?',
        },
        status_ms: now - 10_000,
      }),
      baseTerminal('buildbox/t11', {
        title: 'Verify token tests',
        engine: 'pi',
        parent: 'buildbox/t10',
        cwd: '/srv/api',
        labels: { 'herdr.space': 'sp-api' },
        status: { state: 'working', app: 'pi', msg: 'Running test matrix' },
        status_ms: now - 20_000,
      }),
      baseTerminal('t20', {
        title: 'Nightly lint sweep',
        engine: 'claude',
        labels: {},
        status: { state: 'working', app: 'claude' },
        status_ms: now - 30_000,
      }),
      baseTerminal('t30', {
        title: 'zsh',
        engine: 'shell',
        argv: ['/bin/zsh', '-l'],
        labels: { 'herdr.space': 'sp-vela' },
        status: null,
        status_ms: now - 120_000,
      }),
    ],
  }

  const script = await page.addInitScript(
    ({ settings, projects, sessions, herdrSnapshot }) => {
      let currentHerdr: HerdrSnapshot = structuredClone(herdrSnapshot)
      const snapshotListeners = new Set<(snap: HerdrSnapshot) => void>()
      const navigateListeners = new Set<(address: string) => void>()
      const runCalls: HerdrRunInput[] = []
      const activeTerminals: Array<string | null> = []
      const openInHerdrCalls: string[] = []
      let herdrSettings = { suppressWhenHerdrFrontmost: true }
      let nextCreatedId = 50

      const emitSnapshot = () => {
        const copy = structuredClone(currentHerdr)
        for (const listener of snapshotListeners) listener(copy)
      }

      window.__herdrUiTest = {
        runCalls,
        activeTerminals,
        openInHerdrCalls,
        emitNavigate(address: string) {
          for (const listener of navigateListeners) listener(address)
        },
      }

      const bridge: Partial<DesktopBridge> = {
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async (channel) => ({
          channel,
          connected: channel === 'local',
        }),
        projects: async () => projects,
        sessions: async () => sessions,
        messages: async () => ({ messages: [] }),
        listApprovals: async () => [],
        settings: async () => ({ ...settings, homeDir: '/fixture/home' }),
        savePreferences: async (patch) => ({ ...settings, ...patch }),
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
        chooseFolder: async () => '/fixture/picked',
        showContextMenu: async () => null,
        copyMessageCode: async () => {},
        onEvent: () => () => {},
        onNavigateSession: () => () => {},
        onOpenSettings: () => () => {},
        herdr: {
          getSnapshot: async () => structuredClone(currentHerdr),
          onSnapshot(listener) {
            snapshotListeners.add(listener)
            return () => snapshotListeners.delete(listener)
          },
          reconnect: async () => {},
          run: async (input) => {
            runCalls.push(input)
            const id = `t${nextCreatedId++}`
            const address = input.on ? `${input.on}/${id}` : id
            const created: HerdrTerminal = {
              address,
              machine: input.on ?? null,
              engine: input.argv?.[0] ?? 'claude',
              name: input.name ?? null,
              title: input.name ?? input.argv?.[0] ?? 'agent',
              labels: { 'herdr.space': 'sp-vela', 'herdr.seen': '0' },
              argv: input.argv ?? ['claude'],
              cwd: input.cwd ?? '/fixture/vela',
              state: 'live',
              created_ms: Date.now(),
              finished_ms: null,
              pid: 9001,
              parent: null,
              cols: 120,
              rows: 40,
              keep: input.keep ?? true,
              reason: null,
              exit_code: null,
              signal: null,
              turn: 0,
              reported: false,
              status: { state: 'idle', app: input.argv?.[0] ?? 'claude' },
              status_ms: Date.now(),
              records: {},
              foreground: null,
              first_message:
                input.argv && input.argv.length > 1
                  ? { sent: false, reason: 'trust_prompt' }
                  : null,
              template: null,
              identity: `id-${address}`,
            }
            currentHerdr = {
              ...currentHerdr,
              terminals: [...currentHerdr.terminals, created],
            }
            emitSnapshot()
            return created
          },
          get: async (addr) => {
            const found = currentHerdr.terminals.find((t) => t.address === addr)
            if (!found) throw new Error(`Not found: ${addr}`)
            return found
          },
          kill: async (addr) => {
            const found = currentHerdr.terminals.find((t) => t.address === addr)
            currentHerdr = {
              ...currentHerdr,
              terminals: currentHerdr.terminals.filter(
                (t) => t.address !== addr,
              ),
            }
            emitSnapshot()
            return found!
          },
          rm: async () => {},
          label: async (addr) =>
            currentHerdr.terminals.find((t) => t.address === addr)!,
          markSeen: async () => {},
          markUnread: async () => {},
          setPinned: async (addr) =>
            currentHerdr.terminals.find((t) => t.address === addr)!,
          send: async () => ({ turn: 1, started: true, status: 'working' }),
          keys: async () => ({ turn: 1, status: 'working' }),
          interrupt: async () => ({ outcome: 'sent', key: 'ctrl+c' }),
          put: async (_t, name) => ({ path: `/tmp/${name}`, bytes: 10 }),
          readScreen: async () => ({
            text: 'Allow running cargo test?',
            complete: true,
            how: 'screen',
            why: null,
          }),
          diff: async () => ({
            files: [],
            truncated: false,
            stats: { files: 0, additions: 0, deletions: 0 },
          }),
          openInHerdr: async (addr) => {
            openInHerdrCalls.push(addr)
          },
          machineConnect: async () => currentHerdr.machines[0]!,
          attach: async (opts) => {
            const found = currentHerdr.terminals.find(
              (t) => t.address === opts.terminal,
            )!
            return {
              terminal: found,
              automaticInput: true,
              resizeNotifications: true,
              write: () => {},
              resize: () => {},
              focus: () => {},
              ack: () => {},
              close: async () => {},
            }
          },
          getTranscript: async (addr) => {
            if (addr === 'buildbox/t10') {
              return {
                terminal: addr,
                binding: {
                  kind: 'file',
                  engine: 'claude',
                  sessionId: 'sess-oauth',
                  source: 'pid',
                },
                messages: [
                  {
                    id: 'hm-1',
                    sessionId: 'sess-oauth',
                    role: 'user',
                    text: 'Investigate the OAuth token refresh race.',
                    createdAt: '2026-12-17T14:50:00.000Z',
                  },
                  {
                    id: 'hm-2',
                    sessionId: 'sess-oauth',
                    role: 'assistant',
                    text: 'Found concurrent refresh callers in `auth/refresh.ts`. Running `cargo test` to verify the mutex fix.',
                    createdAt: '2026-12-17T14:52:00.000Z',
                  },
                ],
                model: 'claude-sonnet-4-6',
                hasEarlier: false,
                totalLines: 2,
              }
            }
            return {
              terminal: addr,
              binding: { kind: 'unbound', engine: 'claude', reason: 'fresh' },
              messages: [],
              hasEarlier: false,
              totalLines: 0,
            }
          },
          unwatchTranscript: async () => {},
          loadEarlierTranscript: async (addr) => ({
            terminal: addr,
            binding: { kind: 'unbound', engine: 'claude', reason: 'fresh' },
            messages: [],
            hasEarlier: false,
            totalLines: 0,
          }),
          listTranscriptCandidates: async () => [],
          bindTranscript: async (addr) => ({
            terminal: addr,
            binding: { kind: 'unbound', engine: 'claude', reason: 'fresh' },
            messages: [],
            hasEarlier: false,
            totalLines: 0,
          }),
          onTranscriptUpdate: () => () => {},
          getApproval: async (addr) =>
            addr === 'buildbox/t10'
              ? {
                  address: addr,
                  foregroundPid: 2000,
                  turn: 2,
                  statusKind: 'permission',
                  observedAtMs: Date.now(),
                  parsed: {
                    kind: 'permission',
                    mode: 'numbered',
                    title: 'Permission requested',
                    screen: 'Allow running cargo test?\n1. Yes\n2. No',
                    options: [
                      { label: '1. Yes', keys: ['1', 'enter'], primary: true },
                      { label: '2. No', keys: ['2', 'enter'] },
                    ],
                  },
                }
              : null,
          resolveApproval: async () => ({ ok: true, via: 'automatic_input' }),
          setActiveTerminal: async (addr) => {
            activeTerminals.push(addr)
          },
          onNavigateTerminal(listener) {
            navigateListeners.add(listener)
            return () => navigateListeners.delete(listener)
          },
          getSettings: async () => herdrSettings,
          saveSettings: async (patch) => {
            herdrSettings = { ...herdrSettings, ...patch }
            return herdrSettings
          },
        },
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
      localStorage.removeItem('vela:herdr-sidebar-collapsed')
      localStorage.removeItem('vela:rail-width')
      localStorage.removeItem('vela:theme')
    },
    {
      settings: initialSettings,
      projects: [project],
      sessions: [hubSession, waitingSession],
      herdrSnapshot: initialHerdr,
    },
  )

  const pageErrors: string[] = []
  const onPageError = (err: Error) => {
    pageErrors.push(err.stack ?? err.message)
  }
  page.on('pageerror', onPageError)

  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await openRenderer()

    const sidebar = page.getByLabel('Sidebar')
    const agentsSection = sidebar.getByRole('region', { name: 'Agents' })
    await agentsSection.waitFor({ timeout: 10_000 })

    // 1. Unified Home Needs you badge (1 Vela + 1 Herdr = 2), non-shell agent count, and deduped Active & recent.
    await page
      .getByRole('heading', { name: 'Two things need you', exact: true })
      .waitFor()
    await page.getByText('1 project · 5 agents live', { exact: true }).waitFor()
    await page.getByText('Approve shipping the nightly build?').waitFor()
    await page.getByText('Allow running cargo test?').waitFor()
    await page
      .getByRole('heading', { name: 'Active & recent', exact: true })
      .waitFor()
    const activeRegion = page.getByRole('region', { name: 'Active & recent' })
    expect(await activeRegion.getByText('Fix OAuth refresh race').count()).toBe(
      0,
    )

    // Selecting a Herdr launcher target updates the Home composer placeholder.
    await page.getByRole('combobox', { name: 'Project' }).click()
    await page
      .getByRole('option', { name: 'Claude Code · Herdr', exact: true })
      .click()
    await page
      .getByRole('textbox', {
        name: 'Start a Claude Code session…',
        exact: true,
      })
      .waitFor()
    await page.getByRole('combobox', { name: 'Project' }).click()
    await page
      .getByRole('option', { name: 'Vela · Local', exact: true })
      .click()
    await page
      .getByRole('textbox', { name: 'Message Vela', exact: true })
      .waitFor()

    // 2. Sidebar grouping: local space without redundant header, remote machine, child row, Background/Shells collapsed.
    await agentsSection.getByText('vela-app', { exact: true }).waitFor()
    expect(await agentsSection.getByText('This computer').count()).toBe(0)
    await agentsSection.getByText('buildbox', { exact: true }).waitFor()
    await agentsSection
      .getByRole('button', { name: /Refactor sidebar navigation/ })
      .waitFor()
    await agentsSection
      .getByRole('button', { name: /Fix OAuth refresh race/ })
      .waitFor()
    await agentsSection
      .getByRole('button', { name: /Verify token tests/ })
      .waitFor()
    // Background & Shells start collapsed.
    const bgToggle = agentsSection.getByRole('button', { name: /Background/ })
    expect(await bgToggle.getAttribute('aria-expanded')).toBe('false')
    const shellsToggle = agentsSection.getByRole('button', { name: /Shells/ })
    expect(await shellsToggle.getAttribute('aria-expanded')).toBe('false')
    // Footer shows Herdr · 2 hosts · 6.
    await sidebar.getByRole('button', { name: /Herdr.*2 hosts · 6/ }).waitFor()

    // Capture Light + Dark full-window screenshots of Home + live Agents sidebar.
    await captureThemePair(page, shotDir, 'slice2b-herdr')

    // Expand Background & Shells buckets.
    await bgToggle.click()
    await agentsSection
      .getByRole('button', { name: /Nightly lint sweep/ })
      .waitFor()
    await shellsToggle.click()
    await agentsSection.getByRole('button', { name: /zsh/ }).waitFor()

    // 3. Clicking a remote blocked agent opens HerdrChatView with <main>, Claude label, Tier 1 transcript + approval card.
    await agentsSection
      .getByRole('button', { name: /Fix OAuth refresh race/ })
      .click()
    await page
      .getByRole('main', { name: 'Fix OAuth refresh race', exact: true })
      .waitFor()
    await page
      .getByRole('heading', { name: 'Fix OAuth refresh race', exact: true })
      .waitFor()
    await page
      .getByText('Found concurrent refresh callers', { exact: false })
      .waitFor()
    expect(
      await page.evaluate(
        () =>
          document.querySelector('main [data-turn-header] span')?.textContent,
      ),
    ).toBe('Claude')
    await page.getByRole('button', { name: /1\. Yes/ }).waitFor()

    // 800x600 with Changes drawer open keeps all topbar controls inside header bounds (no clipping).
    await page.setViewportSize({ width: 800, height: 600 })
    await page.getByRole('button', { name: 'Changes', exact: true }).click()
    await page.getByRole('complementary', { name: 'Changes drawer' }).waitFor()
    const topbarOverflow = await page.evaluate(() => {
      const header = document.querySelector('main header')
      if (!header) return 999
      const hRect = header.getBoundingClientRect()
      const buttons = [...header.querySelectorAll('button')]
      return Math.max(
        0,
        ...buttons.map((b) =>
          Math.ceil(b.getBoundingClientRect().right - hRect.right),
        ),
      )
    })
    expect(topbarOverflow).toBe(0)
    await page
      .getByRole('button', { name: 'Close drawer', exact: true })
      .click()
    await page.setViewportSize({ width: 1280, height: 800 })

    await page.getByRole('button', { name: 'Open in Herdr' }).click()
    expect(
      await page.evaluate(() => window.__herdrUiTest?.openInHerdrCalls),
    ).toEqual(['buildbox/t10'])

    // 4. Clicking footer Herdr row opens Settings > Herdr.
    await sidebar.getByRole('button', { name: /Herdr.*2 hosts · 6/ }).click()
    await page
      .getByText('Connected · herdr-core 0.1.23 (default)', { exact: true })
      .waitFor()

    // 5. ⌘K palette lists Agents group and New agent…
    await page.keyboard.press(`${mod}+k`)
    const palette = page.getByRole('dialog', { name: 'Command palette' })
    await palette.waitFor()
    await palette.getByRole('combobox').fill('buildbox')
    await palette
      .getByRole('option', { name: /Fix OAuth refresh race/ })
      .waitFor()
    await page.keyboard.press('Escape')
    await palette.waitFor({ state: 'hidden' })

    // 6. Clicking + opens NewAgentDialog and submits herdr.run, surfacing first_message.sent === false notice.
    await agentsSection
      .getByRole('button', { name: 'New agent', exact: true })
      .click()
    const newAgentDlg = page.getByRole('dialog', { name: 'New agent' })
    await newAgentDlg.waitFor()
    await newAgentDlg.getByLabel('Folder').fill('/fixture/vela')
    await newAgentDlg.getByLabel('Name').fill('pr-audit')
    await newAgentDlg.getByLabel('First message').fill('Audit slice 2b changes')
    await newAgentDlg.getByRole('button', { name: 'Launch agent' }).click()
    await newAgentDlg.waitFor({ state: 'hidden' })

    await page.getByRole('heading', { name: 'pr-audit', exact: true }).waitFor()
    await page
      .getByRole('alert')
      .filter({ hasText: /First message was not delivered.*trust_prompt/ })
      .waitFor()
    const runCalls = await page.evaluate(
      () => window.__herdrUiTest?.runCalls ?? [],
    )
    expect(runCalls).toEqual([
      {
        argv: ['claude', '--', 'Audit slice 2b changes'],
        keep: true,
        cwd: '/fixture/vela',
        name: 'pr-audit',
      },
    ])

    // 7. Desktop notification click navigation jumps directly to target agent.
    await page.evaluate(() => window.__herdrUiTest?.emitNavigate('t1'))
    await page
      .getByRole('heading', {
        name: 'Refactor sidebar navigation',
        exact: true,
      })
      .waitFor()
    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}
