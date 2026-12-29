import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import { APPROVAL_FOLLOW_UP_DELAYS_MS } from '../src/renderer/herdr/use-herdr-approval-poll.ts'
import type {
  DesktopBridge,
  Message,
  PendingApproval,
  Project,
  ResolveApprovalInput,
  Session,
} from '../src/shared/bridge.ts'
import type {
  HerdrApprovalSnapshot,
  HerdrBridge,
  HerdrLivePreview,
  HerdrResolveApprovalInput,
  HerdrResolveApprovalResult,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

declare global {
  interface Window {
    __b2UxTest?: {
      sendCalls: Array<{ terminal: string; text: string }>
      interruptCalls: string[]
      copyCalls: string[]
      resolveHerdrCalls: HerdrResolveApprovalInput[]
      resolveSessionApprovals: ResolveApprovalInput[]
      probeCalls: Array<{ terminal: string; probeUnreported: boolean }>
      setTerminalStatus: (
        address: string,
        status: HerdrTerminal['status'],
      ) => void
      setBlockedApproval: (snapshot: HerdrApprovalSnapshot | null) => void
      setUnreportedApproval: (snapshot: HerdrApprovalSnapshot | null) => void
      setNextResolveResult: (result: HerdrResolveApprovalResult | null) => void
      holdNextResolve: () => void
      finishHeldResolve: (result?: HerdrResolveApprovalResult) => void
      emitTranscript: (next: HerdrTranscriptState<Message>) => void
      emitLivePreview: (preview: HerdrLivePreview) => void
    }
  }
}

const LONG_BASH_CMD = Array.from(
  { length: 16 },
  (_, i) => `echo "build-step-${i + 1}"`,
).join('\n')

function makeRichBlockedSnapshot(now: number): HerdrApprovalSnapshot {
  return {
    address: 't-claude',
    foregroundPid: 3001,
    turn: 2,
    statusKind: 'question',
    observedAtMs: now,
    promptKey: 'rich-multi-v1',
    parsed: {
      kind: 'question',
      mode: 'numbered',
      header: 'Build Targets',
      title: 'Which packages should we rebuild?',
      screen: 'Which packages should we rebuild?',
      cursor: 0,
      cancel: true,
      spaceToggles: true,
      moreBelow: 4,
      hints: '↑/↓ Navigate · space Toggle · Enter to submit · Esc to cancel',
      submit: { label: 'Submit', row: 4 },
      context: {
        title: 'Bash command',
        detail: ['Rebuild workspace packages'],
        command: LONG_BASH_CMD,
        notes: ['Runs offline'],
        queue: '1 of 3',
        fromCall: true,
      },
      options: [
        {
          number: '1',
          label: 'core',
          detail: 'Core runtime',
          keys: ['1', 'enter'],
          checked: true,
          selected: true,
          primary: true,
        },
        {
          number: '2',
          label: 'cli',
          detail: 'CLI entrypoint',
          keys: ['2', 'enter'],
          checked: false,
        },
        {
          number: '3',
          label: 'Type something.',
          keys: ['3', 'enter'],
          checked: false,
          freeText: true,
        },
        {
          number: '4',
          label: 'Mode',
          keys: ['4', 'enter'],
          value: 'Balanced',
          cycles: true,
        },
      ],
    },
  }
}

function makeSimpleBlockedSnapshot(now: number): HerdrApprovalSnapshot {
  return {
    address: 't-claude',
    foregroundPid: 3001,
    turn: 2,
    statusKind: 'permission',
    observedAtMs: now,
    promptKey: 'simple-perm-v1',
    parsed: {
      kind: 'permission',
      mode: 'numbered',
      title: 'Do you want to proceed?',
      screen: 'Do you want to proceed?',
      cursor: 0,
      cancel: true,
      hints: 'Enter to confirm · Esc to cancel',
      options: [
        {
          number: '1',
          label: 'Yes',
          keys: ['1', 'enter'],
          selected: true,
          primary: true,
        },
        {
          number: '2',
          label: 'No',
          keys: ['2', 'enter'],
        },
      ],
    },
  }
}

function makeUnreportedAskSnapshot(now: number): HerdrApprovalSnapshot {
  return {
    address: 't-claude',
    foregroundPid: 3001,
    turn: 2,
    statusKind: 'question',
    observedAtMs: now,
    unreported: true,
    promptKey: 'unreported-ask-v1',
    parsed: {
      kind: 'question',
      mode: 'numbered',
      header: 'Storage',
      title: 'Which database adapter should we use?',
      screen: 'Which database adapter should we use?',
      cursor: -1,
      cancel: true,
      fromCall: true,
      options: [
        {
          number: '1',
          label: 'SQLite',
          detail: 'Zero-config local DB',
          keys: ['1', 'enter'],
          primary: true,
        },
        {
          number: '2',
          label: 'Postgres',
          detail: 'Production cluster',
          keys: ['2', 'enter'],
        },
      ],
    },
  }
}

async function installB2Fixture() {
  const now = Date.UTC(2026, 11, 25, 12, 0, 0)
  const project: Project = {
    id: 'proj-vela',
    channel: 'local',
    name: 'Vela',
    cwd: '/fixture/vela',
    hubSessionId: 'hub-vela',
  }
  const sessionApproval: PendingApproval = {
    id: 'appr-session-1',
    sessionId: 'hub-vela',
    channel: 'local',
    kind: 'question',
    replyMode: 'choice',
    question: 'Choose a release channel',
    options: [
      { id: 'opt-canary', label: 'Canary' },
      { id: 'opt-stable', label: 'Stable' },
    ],
    createdAt: '2026-12-25T12:00:00.000Z',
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
    state: 'waiting',
    pendingApproval: sessionApproval,
    requester: { id: 'local-user', name: 'You' },
    updatedAt: '2026-12-25T12:00:00.000Z',
  }
  const claudeTerminal: HerdrTerminal = {
    address: 't-claude',
    machine: null,
    engine: 'claude',
    name: null,
    title: 'Claude B2',
    labels: { 'herdr.space': 'sp-vela' },
    argv: ['claude'],
    cwd: '/fixture/vela',
    state: 'live',
    created_ms: now - 60_000,
    finished_ms: null,
    pid: 3001,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 2,
    reported: true,
    status: {
      state: 'blocked',
      app: 'claude-code',
      kind: 'question',
      msg: 'Which packages should we rebuild?',
    },
    status_ms: now - 5_000,
    records: {},
    foreground: {
      pid: 3001,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/vela',
    },
    first_message: { sent: true, started: true, turn: 1 },
    template: null,
    identity: 'id-t-claude',
  }

  const initialHerdr: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-b2-ui.sock',
    version: '0.1.23',
    coreName: 'default',
    features: ['automatic_input'],
    herdrAppAvailable: false,
    sessionTitles: {},
    machines: [],
    templates: [],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-vela',
            name: 'vela',
            folder: '/fixture/vela',
            tabs: [{ id: 'tab-1', name: '1', terminals: ['t-claude'] }],
          },
        ],
      },
    },
    terminals: [claudeTerminal],
  }

  const initialBlocked = makeRichBlockedSnapshot(now)

  return page.addInitScript(
    ({
      settings,
      project,
      hubSession,
      sessionApproval,
      initialHerdr,
      initialBlocked,
    }) => {
      const sendCalls: Array<{ terminal: string; text: string }> = []
      const interruptCalls: string[] = []
      const copyCalls: string[] = []
      const resolveHerdrCalls: HerdrResolveApprovalInput[] = []
      const resolveSessionApprovals: ResolveApprovalInput[] = []
      const probeCalls: Array<{ terminal: string; probeUnreported: boolean }> =
        []

      let currentHerdr: HerdrSnapshot = structuredClone(initialHerdr)
      let blockedApproval: HerdrApprovalSnapshot | null =
        structuredClone(initialBlocked)
      let unreportedApproval: HerdrApprovalSnapshot | null = null
      let nextResolveResult: HerdrResolveApprovalResult | null = null
      let holdNextResolveFlag = false
      let heldResolve: ((res: HerdrResolveApprovalResult) => void) | null = null
      let activeSessionApprovals: PendingApproval[] = [
        structuredClone(sessionApproval),
      ]
      const snapshotListeners = new Set<(s: HerdrSnapshot) => void>()
      const transcriptListeners = new Set<
        (s: HerdrTranscriptState<Message>) => void
      >()
      const livePreviewListeners = new Set<(p: HerdrLivePreview) => void>()

      const emitSnapshot = () => {
        const clone = structuredClone(currentHerdr)
        for (const listener of snapshotListeners) listener(clone)
      }

      let transcript: HerdrTranscriptState<Message> = {
        terminal: 't-claude',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-claude-b2',
          source: 'pid',
        },
        messages: [
          {
            id: 'u1',
            sessionId: 'sess-claude-b2',
            role: 'user',
            text: 'Run workspace build checks',
            createdAt: '2026-12-25T11:59:00.000Z',
          },
        ],
        hasEarlier: false,
        totalLines: 1,
      }

      window.__b2UxTest = {
        sendCalls,
        interruptCalls,
        copyCalls,
        resolveHerdrCalls,
        resolveSessionApprovals,
        probeCalls,
        setTerminalStatus: (address, status) => {
          currentHerdr = {
            ...currentHerdr,
            terminals: currentHerdr.terminals.map((t) =>
              t.address === address
                ? { ...t, status, status_ms: Date.now() }
                : t,
            ),
          }
          emitSnapshot()
        },
        setBlockedApproval: (snapshot) => {
          blockedApproval = snapshot ? structuredClone(snapshot) : null
        },
        setUnreportedApproval: (snapshot) => {
          unreportedApproval = snapshot ? structuredClone(snapshot) : null
        },
        setNextResolveResult: (result) => {
          nextResolveResult = result ? structuredClone(result) : null
        },
        holdNextResolve: () => {
          holdNextResolveFlag = true
        },
        finishHeldResolve: (result) => {
          const resolve = heldResolve
          heldResolve = null
          resolve?.(
            result ? structuredClone(result) : { ok: true, via: 'keys' },
          )
        },
        emitTranscript: (next) => {
          transcript = structuredClone(next)
          for (const listener of transcriptListeners) {
            listener(structuredClone(transcript))
          }
        },
        emitLivePreview: (preview) => {
          const clone = structuredClone(preview)
          for (const listener of livePreviewListeners) {
            listener(clone)
          }
        },
      }

      const herdrBridge: HerdrBridge<Message> = {
        getSnapshot: async () => structuredClone(currentHerdr),
        onSnapshot(listener) {
          snapshotListeners.add(listener)
          return () => snapshotListeners.delete(listener)
        },
        reconnect: async () => {},
        run: async () => structuredClone(currentHerdr.terminals[0]!),
        get: async (addr) =>
          structuredClone(
            currentHerdr.terminals.find((t) => t.address === addr) ??
              currentHerdr.terminals[0]!,
          ),
        kill: async () => structuredClone(currentHerdr.terminals[0]!),
        rm: async () => {},
        label: async () => structuredClone(currentHerdr.terminals[0]!),
        rename: async () => structuredClone(currentHerdr.terminals[0]!),
        markSeen: async () => {},
        markUnread: async () => {},
        setPinned: async () => structuredClone(currentHerdr.terminals[0]!),
        send: async (terminal, text) => {
          sendCalls.push({ terminal, text })
          return { turn: 3, started: true, status: 'working' }
        },
        keys: async () => ({ turn: 2, status: 'working' }),
        interrupt: async (terminal) => {
          interruptCalls.push(terminal)
          return { outcome: 'interrupted', key: 'esc' }
        },
        put: async (_t, name) => ({ path: `/tmp/${name}`, bytes: 1 }),
        readAttachmentImage: async () => undefined,
        readScreen: async () => ({
          text: '',
          complete: true,
          how: 'screen',
          why: null,
        }),
        openInHerdr: async () => {},
        renameSpace: async () => {},
        machineConnect: async () => ({
          name: 'm',
          target: 'm',
          id: 'm',
          host: 'm',
          version: '0.1.23',
          state: 'connected',
          session: null,
          temporary: false,
          via: false,
          since_ms: null,
          why: null,
        }),
        machineAdd: async () => ({
          name: 'm',
          target: 'm',
          id: 'm',
          host: 'm',
          version: '0.1.23',
          state: 'connected',
          session: null,
          temporary: false,
          via: false,
          since_ms: null,
          why: null,
        }),
        machineRename: async () => ({
          name: 'm',
          target: 'm',
          id: 'm',
          host: 'm',
          version: '0.1.23',
          state: 'connected',
          session: null,
          temporary: false,
          via: false,
          since_ms: null,
          why: null,
        }),
        machineRm: async () => {},
        attach: async (opts) => ({
          terminal:
            currentHerdr.terminals.find((t) => t.address === opts.terminal) ??
            currentHerdr.terminals[0]!,
          automaticInput: true,
          resizeNotifications: false,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }),
        getTranscript: async () => structuredClone(transcript),
        unwatchTranscript: async () => {},
        loadEarlierTranscript: async () => structuredClone(transcript),
        listTranscriptCandidates: async () => [],
        bindTranscript: async () => structuredClone(transcript),
        onTranscriptUpdate: (listener) => {
          transcriptListeners.add(listener)
          return () => transcriptListeners.delete(listener)
        },
        onLivePreview: (listener) => {
          livePreviewListeners.add(listener)
          return () => livePreviewListeners.delete(listener)
        },
        listCommands: async () => [],
        getApproval: async (terminal, options) => {
          const probeUnreported = options?.probeUnreported === true
          probeCalls.push({ terminal, probeUnreported })
          if (probeUnreported) {
            return unreportedApproval
              ? structuredClone(unreportedApproval)
              : null
          }
          return blockedApproval ? structuredClone(blockedApproval) : null
        },
        resolveApproval: async (input) => {
          resolveHerdrCalls.push(structuredClone(input))
          if (holdNextResolveFlag) {
            holdNextResolveFlag = false
            return await new Promise<HerdrResolveApprovalResult>((resolve) => {
              heldResolve = resolve
            })
          }
          if (nextResolveResult) {
            const out = nextResolveResult
            nextResolveResult = null
            return out
          }
          return { ok: true, via: 'keys' }
        },
        setActiveTerminal: async () => {},
        onNavigateTerminal: () => () => {},
        getSettings: async () => ({
          suppressWhenHerdrFrontmost: true,
          bypassPermissionsByDefault: true,
          injectHostContext: false,
          notifyOnTurnComplete: true,
          mutedTerminals: [],
          mutedSpaces: [],
        }),
        saveSettings: async (patch) => ({
          suppressWhenHerdrFrontmost: patch.suppressWhenHerdrFrontmost ?? true,
          bypassPermissionsByDefault: patch.bypassPermissionsByDefault ?? true,
          injectHostContext: patch.injectHostContext ?? false,
          notifyOnTurnComplete: patch.notifyOnTurnComplete ?? true,
          mutedTerminals: patch.mutedTerminals ?? [],
          mutedSpaces: patch.mutedSpaces ?? [],
        }),
        askSideChat: async (input) => ({
          ok: true,
          answer: `Side answer: ${input.question}`,
          via: 'summary',
          thread: null,
        }),
        cancelSideChat: async () => {},
        closeSideChat: async () => {},
        getModelControl: async () => null,
        applyModelChange: async () => ({
          ok: false,
          code: 'unsupported',
          message: 'n/a',
        }),
        enqueueMessage: async (input) => ({
          id: 'q1',
          text: input.text,
          createdAt: Date.now(),
          attachments: [],
        }),
        steerMessage: async () => ({
          dispatched: true,
          steered: true,
          engine: 'claude',
          uploadedPaths: [],
        }),
        sendQueuedNow: async () => ({
          dispatched: false,
          steered: false,
          uploadedPaths: [],
        }),
        takeQueuedMessage: async () => null,
        removeQueuedMessage: async () => false,
        clearQueue: async () => {},
      }

      const bridge: Partial<DesktopBridge> = {
        settings: async () => ({ ...settings, homeDir: '/fixture/home' }),
        savePreferences: async (patch) => ({ ...settings, ...patch }),
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async (channel) => ({
          channel,
          connected: channel === 'local',
        }),
        legacyProjects: async () => [project],
        sessions: async () => [hubSession],
        messages: async () => ({ messages: [] }),
        inspectSession: async (sessionId) => ({
          sessionId,
          cwd: '/fixture/vela',
          modelLabel: 'test-provider/original',
          thinkingLevel: 'off',
          availableThinkingLevels: ['off'],
          usage: { tokens: 0, contextWindow: 1000, percent: 0, costTotal: 0 },
          activeTools: [],
          skills: [],
          promptTemplates: [],
          commands: [],
          extensions: [],
          hooks: { pre: [], post: [] },
          runningJobs: [],
          trusted: true,
        }),
        listDrivers: async () => [
          { id: 'vela', label: 'Vela', available: true },
        ],
        driverModels: async () => ({
          driver: 'vela',
          models: [{ id: 'test-provider/original', name: 'Original' }],
          thinkingLevels: ['off'],
        }),
        listApprovals: async () => structuredClone(activeSessionApprovals),
        resolveApproval: async (input) => {
          resolveSessionApprovals.push(structuredClone(input))
          activeSessionApprovals = activeSessionApprovals.filter(
            (a) => a.id !== input.approvalId,
          )
          return true
        },
        listEnvironments: async () => [],
        listRoutines: async () => ({ timezone: 'UTC', routines: [] }),
        listMemory: async () => [],
        branchInfo: async () => ({
          native: false,
          busy: false,
          leafId: null,
          canClone: false,
          entries: [],
        }),
        forkPreview: async () => null,
        copyMessageCode: async (code) => {
          copyCalls.push(code)
        },
        onEvent: () => () => {},
        onStatus: () => () => {},
        onFocus: () => () => {},
        onStateChanged: () => () => {},
        onNavigateSession: () => () => {},
        onOpenSettings: () => () => {},
        chooseFiles: async () => [],
        herdr: herdrBridge,
        workspaceInspector: {
          gitStatus: async () => ({
            isRepo: true,
            branch: 'main',
            ahead: 0,
            behind: 0,
            files: [],
            totalAdditions: 0,
            totalDeletions: 0,
          }),
        } as DesktopBridge['workspaceInspector'],
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
    },
    {
      settings: initialSettings,
      project,
      hubSession,
      sessionApproval,
      initialHerdr,
      initialBlocked,
    },
  )
}

async function waitForEval<T>(
  fn: () => Promise<T>,
  predicate: (val: T) => boolean,
  timeoutMs = 3_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last = await fn()
  while (!predicate(last) && Date.now() < deadline) {
    await page.waitForTimeout(30)
    last = await fn()
  }
  return last
}

test('Slice B2 Electron UI: rich prompt modes, 1500ms typing guard, bare-Enter rejection, unreported poll, and 350/500ms Stop->Send coyote guard', async () => {
  const now = Date.UTC(2026, 11, 25, 12, 0, 0)
  await installB2Fixture()
  await page.setViewportSize({ width: 1200, height: 820 })
  await openRenderer()

  const sidebar = page.getByLabel('Sidebar')
  await sidebar.getByRole('button', { name: /Claude B2/ }).click()

  // 1. AlignPrompt >12-line folding + queue counter + Copy + rich prompt modes
  const card = page.locator('[data-herdr-approval-mode="numbered"]')
  await card.waitFor()
  expect(
    await page.locator('[data-herdr-approval-queue="1 of 3"]').count(),
  ).toBe(1)
  const cmdWrap = page.locator('[data-herdr-approval-command="true"]')
  expect(await cmdWrap.getAttribute('data-command-folded')).toBe('true')
  const toggleFold = page.locator('[data-herdr-approval-toggle-fold="true"]')
  expect(await toggleFold.textContent()).toBe('Show all 16 lines')
  await toggleFold.click()
  expect(await cmdWrap.getAttribute('data-command-folded')).toBe('false')
  expect(await toggleFold.textContent()).toBe('Show less')

  await page.locator('[data-herdr-approval-copy="true"]').click()
  expect(await page.evaluate(() => window.__b2UxTest?.copyCalls ?? [])).toEqual(
    [LONG_BASH_CMD],
  )

  // 2. Checkbox optimistic tick + rollback on `prompt_changed` stale rejection,
  //    AND clearing stale `pendingChecks` when a fresh snapshot reflects an external Terminal untick
  await page.evaluate(() => {
    window.__b2UxTest?.setNextResolveResult({
      ok: false,
      stale: true,
      reason: 'prompt_changed',
    })
  })
  const cliOption = page.locator('[data-herdr-approval-option="1"]')
  expect(await cliOption.getAttribute('data-herdr-approval-checked')).toBe(
    'false',
  )
  await cliOption.click()
  await card
    .getByText('The prompt changed on the terminal. Nothing was sent.')
    .waitFor()
  // Rolled back to false cleanly!
  expect(await cliOption.getAttribute('data-herdr-approval-checked')).toBe(
    'false',
  )

  // Now toggle cli checkbox ON -> live snapshot confirms checked: true ->
  // Terminal externally unticks it to checked: false -> refresh MUST clear stale pendingChecks!
  await page.evaluate(() => {
    const cur = window.__b2UxTest
    if (!cur) return
    cur.setNextResolveResult({ ok: true, via: 'keys' })
  })
  await cliOption.click()
  await waitForEval(
    () => cliOption.getAttribute('data-herdr-approval-checked'),
    (val) => val === 'true',
  )
  // Refresh returns live snapshot with cli checked: false -> stale pendingChecks MUST clear!
  await card.getByRole('button', { name: 'Refresh prompt' }).click()
  expect(
    await waitForEval(
      () => cliOption.getAttribute('data-herdr-approval-checked'),
      (val) => val === 'false',
    ),
  ).toBe('false')

  // 3. Inline `"Type something."` editable option row -> dispatches `inline-text`
  await page.locator('[data-herdr-approval-option="2"]').click()
  const inlineInput = page.locator(
    '[data-herdr-approval-inline-edit="true"] input',
  )
  await inlineInput.waitFor()
  await inlineInput.fill('custom-pkg')
  await inlineInput.press('Enter')
  const inlineAction = await waitForEval(
    () =>
      page.evaluate(
        () =>
          window.__b2UxTest?.resolveHerdrCalls.find(
            (c) => c.action.kind === 'inline-text',
          )?.action,
      ),
    (val) => Boolean(val),
  )
  expect(inlineAction).toEqual({
    kind: 'inline-text',
    optionIndex: 2,
    text: 'custom-pkg',
  })

  // 4. Scrollable `… +4 more` pagination + Cycleable `< Value >` row + Submit button
  await page.locator('[data-herdr-approval-more="below"]').click()
  const scrollAction = await waitForEval(
    () =>
      page.evaluate(
        () =>
          window.__b2UxTest?.resolveHerdrCalls.find(
            (c) => c.action.kind === 'scroll',
          )?.action,
      ),
    (val) => Boolean(val),
  )
  expect(scrollAction).toEqual({
    kind: 'scroll',
    delta: 4,
    expectedMoreAbove: 0,
  })

  await page.locator('[data-herdr-approval-cycle="right"]').click()
  const cycleAction = await waitForEval(
    () =>
      page.evaluate(
        () =>
          window.__b2UxTest?.resolveHerdrCalls.find(
            (c) => c.action.kind === 'cycle',
          )?.action,
      ),
    (val) => Boolean(val),
  )
  expect(cycleAction).toEqual({
    kind: 'cycle',
    optionIndex: 3,
    direction: 'right',
  })

  await page.locator('[data-herdr-approval-submit="true"]').click()
  const submitAction = await waitForEval(
    () =>
      page.evaluate(
        () =>
          window.__b2UxTest?.resolveHerdrCalls.find(
            (c) => c.action.kind === 'submit',
          )?.action,
      ),
    (val) => Boolean(val),
  )
  expect(submitAction).toEqual({ kind: 'submit' })

  // 5. Switch to a clean numbered prompt -> verify 1500ms typing guard, bare-Enter rejection, ArrowDown+Enter, digit 1, and Esc!
  const simpleSnap = makeSimpleBlockedSnapshot(now)
  await page.evaluate((snap) => {
    window.__b2UxTest!.resolveHerdrCalls.length = 0
    window.__b2UxTest!.setBlockedApproval(snap)
    window.__b2UxTest!.setTerminalStatus('t-claude', {
      state: 'blocked',
      app: 'claude-code',
      kind: 'permission',
      msg: 'Do you want to proceed?',
    })
  }, simpleSnap)
  await card.getByRole('heading', { name: 'Do you want to proceed?' }).waitFor()

  const composer = page.getByRole('textbox', {
    name: 'Message Claude B2',
    exact: true,
  })
  await composer.click()
  // Type & clear -> arms 1500ms typing guard (`ux1TypingGuard`)
  await composer.type('a')
  await composer.press('Backspace')
  // Pressing `1` immediately (< 1500ms) MUST NOT trigger approval shortcut
  await composer.press('1')
  await page.waitForTimeout(100)
  expect(
    await page.evaluate(() => window.__b2UxTest?.resolveHerdrCalls.length ?? 0),
  ).toBe(0)
  // Clean up the typed '1' from composer, wait past 1500ms guard
  await composer.press('Backspace')
  await page.waitForTimeout(1_600)

  // Push 2 items to Prompt Stash so Cmd/Ctrl+S on empty composer opens Stash drawer:
  // ArrowDown -> Enter AND Escape MUST NOT hijack the stash drawer to approve/cancel!
  const stashShortcut = process.platform === 'darwin' ? 'Meta+s' : 'Control+s'
  await composer.fill('first stashed follow-up')
  await page.keyboard.press(stashShortcut)
  await composer.fill('second stashed follow-up')
  await page.keyboard.press(stashShortcut)
  await page.waitForTimeout(1_600)
  // Open stash drawer -> Escape closes stash drawer without cancelling terminal prompt
  await page.keyboard.press(stashShortcut)
  await page.locator('form[data-stash-open="true"]').waitFor()
  await composer.press('Escape')
  await page.waitForTimeout(80)
  expect(
    await page.evaluate(() => window.__b2UxTest?.resolveHerdrCalls.length ?? 0),
  ).toBe(0)
  expect(await page.locator('form[data-stash-open="true"]').count()).toBe(0)
  // Re-open stash drawer -> ArrowDown + Enter restores first stashed item without approving terminal prompt!
  await page.keyboard.press(stashShortcut)
  await page.locator('form[data-stash-open="true"]').waitFor()
  await composer.press('ArrowDown')
  await composer.press('Enter')
  await page.waitForTimeout(80)
  expect(
    await page.evaluate(() => window.__b2UxTest?.resolveHerdrCalls.length ?? 0),
  ).toBe(0)
  expect(await composer.inputValue()).toBe('first stashed follow-up')
  await composer.fill('')
  await page.waitForTimeout(1_600)

  // Bare Enter in empty Composer MUST NEVER approve!
  await composer.press('Enter')
  await page.waitForTimeout(100)
  expect(
    await page.evaluate(() => window.__b2UxTest?.resolveHerdrCalls.length ?? 0),
  ).toBe(0)

  // ArrowDown moves highlight -> Enter confirms highlighted option!
  await composer.press('ArrowDown')
  await composer.press('Enter')
  const arrowConfirm = await waitForEval(
    () => page.evaluate(() => window.__b2UxTest?.resolveHerdrCalls[0]?.action),
    (val) => Boolean(val),
  )
  expect(arrowConfirm).toEqual({ kind: 'select', optionIndex: 1 })

  // Wait briefly for submitting=false, then digit `1` selects option 0, and `Escape` cancels!
  await page.waitForTimeout(80)
  await composer.press('1')
  const digitPick = await waitForEval(
    () => page.evaluate(() => window.__b2UxTest?.resolveHerdrCalls[1]?.action),
    (val) => Boolean(val),
  )
  expect(digitPick).toEqual({ kind: 'select', optionIndex: 0 })

  await page.waitForTimeout(80)
  await composer.press('Escape')
  const escCancel = await waitForEval(
    () => page.evaluate(() => window.__b2UxTest?.resolveHerdrCalls[2]?.action),
    (val) => Boolean(val),
  )
  expect(escCancel).toEqual({ kind: 'cancel' })

  // 6. Unreported-dialog 1500ms screen poll catches Claude fake-done AskUserQuestion!
  const unreportedSnap = makeUnreportedAskSnapshot(now)
  await page.evaluate((snap) => {
    window.__b2UxTest!.setBlockedApproval(null)
    window.__b2UxTest!.setUnreportedApproval(snap)
    window.__b2UxTest!.setTerminalStatus('t-claude', {
      state: 'done',
      app: 'claude-code',
    })
  }, unreportedSnap)
  await card
    .getByRole('heading', { name: 'Which database adapter should we use?' })
    .waitFor({
      timeout: 4_000,
    })
  expect(
    await page.evaluate(
      () =>
        window.__b2UxTest?.probeCalls.some((p) => p.probeUnreported) ?? false,
    ),
  ).toBe(true)

  // Clear unreported prompt before testing Stop->Send coyote-time guard
  await page.evaluate(() => {
    window.__b2UxTest!.setUnreportedApproval(null)
    window.__b2UxTest!.setTerminalStatus('t-claude', {
      state: 'working',
      app: 'claude-code',
      msg: 'Running tests',
    })
  })
  await page.locator('[data-composer-stop="true"]').waitFor()

  // 7. Natural turn completion -> 350ms pointer coyote guard absorbs mouse click, keyboard Enter unaffected!
  await composer.fill('follow up after natural end')
  await page.evaluate(() => {
    window.__b2UxTest!.setTerminalStatus('t-claude', {
      state: 'idle',
      app: 'claude-code',
    })
  })
  const sendBtn = page.locator('[data-composer-submit-mode="send"]')
  await sendBtn.waitFor()
  expect(await sendBtn.getAttribute('data-coyote-guarded')).toBe('true')
  // Pointer click during 350ms coyote window is absorbed!
  await sendBtn.click({ force: true })
  await page.waitForTimeout(50)
  expect(
    await page.evaluate(() => window.__b2UxTest?.sendCalls.length ?? 0),
  ).toBe(0)
  // Keyboard Enter during the exact same coyote window sends IMMEDIATELY!
  await composer.focus()
  await composer.press('Enter')
  expect(
    await waitForEval(
      () => page.evaluate(() => window.__b2UxTest?.sendCalls.length ?? 0),
      (n) => n === 1,
    ),
  ).toBe(1)

  // 8. Stop click -> shows Stopping… (`data-composer-stopping="true"`) -> 500ms pointer coyote guard after stop!
  await page.evaluate(() => {
    window.__b2UxTest!.setTerminalStatus('t-claude', {
      state: 'working',
      app: 'claude-code',
      msg: 'Building',
    })
  })
  const stopBtn = page.locator('[data-composer-stop="true"]')
  await stopBtn.waitFor()
  await composer.fill('post stop prompt')
  await stopBtn.click()
  expect(await stopBtn.getAttribute('data-composer-stopping')).toBe('true')
  expect(await page.evaluate(() => window.__b2UxTest?.interruptCalls)).toEqual([
    't-claude',
  ])

  // Terminal stops -> morphs to Send with 500ms coyote guard!
  await page.evaluate(() => {
    window.__b2UxTest!.setTerminalStatus('t-claude', {
      state: 'idle',
      app: 'claude-code',
    })
  })
  await sendBtn.waitFor()
  expect(await sendBtn.getAttribute('data-coyote-guarded')).toBe('true')
  await sendBtn.click({ force: true })
  await page.waitForTimeout(100)
  expect(
    await page.evaluate(() => window.__b2UxTest?.sendCalls.length ?? 0),
  ).toBe(1)
  // After 500ms coyote window expires, pointer click sends cleanly!
  await page.waitForTimeout(480)
  expect(await sendBtn.getAttribute('data-coyote-guarded')).toBeNull()
  await sendBtn.click()
  expect(
    await waitForEval(
      () => page.evaluate(() => window.__b2UxTest?.sendCalls.length ?? 0),
      (n) => n === 2,
    ),
  ).toBe(2)
}, 45_000)

test('#1274 Electron UI: AskUserQuestion keeps preceding analysis outside step rollup, restores follow on answer, and keeps working post-answer steps compact', async () => {
  const now = Date.UTC(2026, 11, 28, 3, 37, 0)
  await installB2Fixture()
  await page.setViewportSize({ width: 1200, height: 820 })
  await openRenderer()

  const sidebar = page.getByLabel('Sidebar')
  await sidebar.getByRole('button', { name: /Claude B2/ }).click()
  await page.locator('[data-conversation-scroll="true"]').waitFor()

  const longAnalysis = Array.from(
    { length: 14 },
    (_, i) =>
      `${i + 1}. Analysis finding line ${i + 1} with concrete API and template details before asking the user.`,
  ).join('\n\n')
  const priorTools = Array.from({ length: 12 }, (_, i) => ({
    id: `t-prior-${i + 1}`,
    name: 'Bash',
    input: { command: `echo step-${i + 1}` },
    output: `step-${i + 1}`,
    status: 'done' as const,
  }))
  const fillerHistory: Message[] = Array.from({ length: 6 }, (_, i) => ({
    id: `hist-${i}`,
    sessionId: 'sess-claude-b2',
    role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
    text: `Earlier context message ${i + 1}.\n\n${'Background line.\n'.repeat(6)}`,
    createdAt: `2026-12-28T03:30:0${i}.000Z`,
  }))
  const userTurn: Message = {
    id: 'u-1274',
    sessionId: 'sess-claude-b2',
    role: 'user',
    text: 'Download portal memo implementation and analyze first.',
    createdAt: '2026-12-28T03:34:18.000Z',
  }
  const preStepsMsg: Message = {
    id: 'a-1274-pre',
    sessionId: 'sess-claude-b2',
    role: 'assistant',
    text: '',
    thinking: 'Inspecting repo and downloaded portal files.\n'.repeat(16),
    tools: priorTools,
    blocks: [
      {
        type: 'thinking',
        text: 'Inspecting repo and downloaded portal files.\n'.repeat(16),
      },
      ...priorTools.map((t) => ({ type: 'tool' as const, id: t.id })),
    ],
    createdAt: '2026-12-28T03:34:23.000Z',
  }
  const analysisOnlyMsg: Message = {
    id: 'a-1274-ask',
    sessionId: 'sess-claude-b2',
    role: 'assistant',
    text: longAnalysis,
    thinking: 'Ready to share analysis and ask questions.',
    blocks: [
      { type: 'thinking', text: 'Ready to share analysis and ask questions.' },
      { type: 'text', text: longAnalysis },
    ],
    createdAt: '2026-12-28T03:37:31.000Z',
  }
  const analysisWithAskMsg = (status: 'pending' | 'done'): Message => ({
    ...analysisOnlyMsg,
    tools: [
      {
        id: 't-ask-1274',
        name: 'AskUserQuestion',
        input: { questions: [{ question: 'Dedupe existing memo?' }] },
        ...(status === 'done'
          ? { output: 'The user answered: "Always add"' }
          : {}),
        status,
      },
    ],
    blocks: [...analysisOnlyMsg.blocks!, { type: 'tool', id: 't-ask-1274' }],
  })

  // 1. Start at analysis-only (working), scroll up to read top of analysis, then AskUserQuestion arrives.
  await page.evaluate(
    ({ messages }) => {
      const api = window.__b2UxTest!
      api.setBlockedApproval(null)
      api.setTerminalStatus('t-claude', {
        state: 'working',
        app: 'claude-code',
      })
      api.emitTranscript({
        terminal: 't-claude',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-claude-b2',
          source: 'pid',
        },
        messages,
        hasEarlier: false,
        totalLines: 40,
      })
    },
    { messages: [...fillerHistory, userTurn, preStepsMsg, analysisOnlyMsg] },
  )
  await page.getByText('Analysis finding line 14').waitFor()

  const beforeScroll = await page.evaluate(() => {
    const box = document.querySelector<HTMLElement>(
      '[data-conversation-scroll="true"]',
    )!
    box.scrollTop = Math.max(0, box.scrollTop - 220)
    return box.scrollTop
  })
  await page.waitForTimeout(100)

  const askApproval = makeSimpleBlockedSnapshot(now)
  askApproval.statusKind = 'question'
  askApproval.parsed.kind = 'question'
  askApproval.parsed.title = 'Dedupe existing memo?'

  await page.evaluate(
    ({ messages, approval }) => {
      const api = window.__b2UxTest!
      api.setBlockedApproval(approval)
      api.setTerminalStatus('t-claude', {
        state: 'blocked',
        app: 'claude-code',
        kind: 'question',
        msg: 'Dedupe existing memo?',
      })
      api.emitTranscript({
        terminal: 't-claude',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-claude-b2',
          source: 'pid',
        },
        messages,
        hasEarlier: false,
        totalLines: 41,
      })
    },
    {
      messages: [
        ...fillerHistory,
        userTurn,
        preStepsMsg,
        analysisWithAskMsg('pending'),
      ],
      approval: askApproval,
    },
  )
  await page.locator('[data-herdr-approval="t-claude"]').waitFor()
  await page.waitForTimeout(150)

  // Analysis stays outside the collapsed step rollup, and scrollTop stays anchored (no jump to earlier history).
  const duringAsk = await page.evaluate(() => {
    const box = document.querySelector<HTMLElement>(
      '[data-conversation-scroll="true"]',
    )!
    const step = document.querySelector<HTMLElement>('[data-step-block="true"]')
    const trigger = step?.querySelector<HTMLElement>('button[aria-expanded]')
    const analysisOutside = Array.from(document.querySelectorAll('p, li')).some(
      (el) =>
        el.textContent?.includes('Analysis finding line 1 ') &&
        !el.closest('[data-step-block="true"]'),
    )
    return {
      scrollTop: Math.round(box.scrollTop),
      following: box.parentElement?.getAttribute('data-following'),
      stepLive: step?.getAttribute('data-step-live'),
      stepExpanded: trigger?.getAttribute('aria-expanded'),
      analysisOutside,
    }
  })
  expect(duringAsk.analysisOutside).toBe(true)
  expect(duringAsk.stepLive).toBe('false')
  expect(duringAsk.stepExpanded).toBe('false')
  expect(duringAsk.following).toBe('false')
  expect(Math.abs(duringAsk.scrollTop - beforeScroll)).toBeLessThan(80)

  // 2. Answering Q1 of a multi-question card then fast-closing Cancel on Q2 while scrolled up does NOT jump.
  await page.locator('[data-herdr-approval-option="0"]').click()
  await page.waitForTimeout(80)
  // Card stays open (simulating Q2); now hold Cancel's resolveApproval so terminal closes before IPC returns.
  await page.evaluate(() => {
    window.__b2UxTest!.holdNextResolve()
  })
  await page.locator('[data-herdr-approval-cancel="true"]').click()
  await page.evaluate(() => {
    window.__b2UxTest!.setBlockedApproval(null)
    window.__b2UxTest!.setTerminalStatus('t-claude', {
      state: 'idle',
      app: 'claude-code',
    })
  })
  await page
    .locator('[data-herdr-approval="t-claude"]')
    .waitFor({ state: 'hidden' })
  await page.evaluate(() => {
    window.__b2UxTest!.finishHeldResolve({ ok: true, via: 'keys' })
  })
  await page.waitForTimeout(80)
  expect(
    await page
      .locator('[data-conversation-scroll="true"]')
      .evaluate((el) => el.parentElement?.getAttribute('data-following')),
  ).toBe('false')

  // 3. Fast-close race on answering: terminal transitions blocked -> working (card closes) BEFORE
  //    resolveApproval returns; finishing resolveApproval({ ok: true }) still restores bottom-following.
  await page.evaluate((approval) => {
    window.__b2UxTest!.setBlockedApproval(approval)
    window.__b2UxTest!.setTerminalStatus('t-claude', {
      state: 'blocked',
      app: 'claude-code',
      kind: 'question',
      msg: 'Dedupe existing memo?',
    })
    window.__b2UxTest!.holdNextResolve()
  }, askApproval)
  await page.locator('[data-herdr-approval="t-claude"]').waitFor()
  await page.locator('[data-herdr-approval-option="0"]').click()

  const postAnswerStep: Message = {
    id: 'a-1274-post-1',
    sessionId: 'sess-claude-b2',
    role: 'assistant',
    text: '',
    thinking: 'Applying memo creation step.\n'.repeat(25),
    tools: [
      {
        id: 't-read-post',
        name: 'Read',
        input: { file_path: 'src/memo.ts' },
        output: 'ok',
        status: 'done',
      },
    ],
    blocks: [
      {
        type: 'thinking',
        text: 'Applying memo creation step.\n'.repeat(25),
      },
      { type: 'tool', id: 't-read-post' },
    ],
    createdAt: '2026-12-28T03:39:43.000Z',
  }

  await page.evaluate(
    ({ messages }) => {
      const api = window.__b2UxTest!
      api.setBlockedApproval(null)
      api.setTerminalStatus('t-claude', {
        state: 'working',
        app: 'claude-code',
      })
      api.emitTranscript({
        terminal: 't-claude',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-claude-b2',
          source: 'pid',
        },
        messages,
        hasEarlier: false,
        totalLines: 44,
      })
    },
    {
      messages: [
        ...fillerHistory,
        userTurn,
        preStepsMsg,
        analysisWithAskMsg('done'),
        postAnswerStep,
      ],
    },
  )
  await page
    .locator('[data-herdr-approval="t-claude"]')
    .waitFor({ state: 'hidden' })
  await page.evaluate(() => {
    window.__b2UxTest!.finishHeldResolve({ ok: true, via: 'keys' })
  })
  await page.waitForTimeout(200)

  const readSteps = () =>
    page.evaluate(() => {
      const box = document.querySelector<HTMLElement>(
        '[data-conversation-scroll="true"]',
      )!
      const steps = Array.from(
        document.querySelectorAll<HTMLElement>('[data-step-block="true"]'),
      ).map((step) => ({
        live: step.getAttribute('data-step-live'),
        expanded: step
          .querySelector<HTMLElement>('button[aria-expanded]')
          ?.getAttribute('aria-expanded'),
        full:
          step
            .querySelector<HTMLElement>('.vela-step-live-window')
            ?.getAttribute('data-full') ?? null,
      }))
      return {
        following: box.parentElement?.getAttribute('data-following'),
        distFromBottom: Math.round(
          box.scrollHeight - box.clientHeight - box.scrollTop,
        ),
        steps,
      }
    })

  const afterAnswer = await readSteps()
  expect(afterAnswer.following).toBe('true')
  expect(afterAnswer.distFromBottom).toBeLessThanOrEqual(4)
  // Turn 1 remains collapsed; Turn 2 (still working with completed Read tool) stays in compact live window.
  expect(afterAnswer.steps).toEqual([
    { live: 'false', expanded: 'false', full: null },
    { live: 'true', expanded: 'true', full: 'false' },
  ])

  // 4. Streaming livePreview (thinking/prose before JSONL commits) must NOT explode Turn 2's step window.
  await page.evaluate(() => {
    window.__b2UxTest!.emitLivePreview({
      terminal: 't-claude',
      engine: 'claude',
      text: 'Creating the memo now...',
      thinking: 'Checking final response',
      source: 'pty',
      phase: 'streaming',
      baseTotalLines: 44,
      baseLastMessageId: 'a-1274-post-1',
      turn: 2,
      updatedAt: Date.now(),
    })
  })
  await page.getByText('Creating the memo now...').waitFor()
  await page.waitForTimeout(150)

  const duringLivePreview = await readSteps()
  expect(duringLivePreview.steps).toEqual([
    { live: 'false', expanded: 'false', full: null },
    { live: 'true', expanded: 'true', full: 'false' },
  ])

  // 5. G1 + G2 + G10:
  //    - G1: false-blocked (`getApproval -> null`) renders ZERO empty red approval box and unlocks actions
  //    - G2: clicking `Write-in...` opens inline input with empty draft `""` (not `"Write-in..."`)
  //    - G10: `[150, 350, 700, 1500]ms` follow-up poll catches Question 1/2 -> 2/2 arriving at ~650ms
  expect(APPROVAL_FOLLOW_UP_DELAYS_MS).toEqual([150, 350, 700, 1_500])

  await page.evaluate(() => {
    const api = window.__b2UxTest!
    api.setBlockedApproval(null)
    api.setTerminalStatus('t-claude', {
      state: 'blocked',
      app: 'agy',
      kind: 'permission',
    })
  })
  await page.waitForTimeout(420)
  expect(await page.locator('[data-herdr-approval="t-claude"]').count()).toBe(0)

  // G2 + G10: Question 1/2 with `3. Write-in...` -> empty draft -> submit -> Question 2/2 arrives 650ms later
  const q1WriteIn: HerdrApprovalSnapshot = {
    address: 't-claude',
    foregroundPid: 3001,
    turn: 9,
    statusKind: 'question',
    observedAtMs: Date.now(),
    promptKey: 'agy-q1-of-2',
    parsed: {
      kind: 'question',
      mode: 'numbered',
      title: 'Question 1/2: Which colour?',
      screen: 'Question 1/2: Which colour?',
      cursor: 0,
      cancel: true,
      options: [
        {
          number: '1',
          label: 'Red',
          keys: ['1', 'enter'],
          selected: true,
          primary: true,
        },
        {
          number: '2',
          label: 'Blue',
          keys: ['2', 'enter'],
        },
        {
          number: '3',
          label: 'Write-in...',
          keys: ['3', 'enter'],
          freeText: true,
        },
      ],
    },
  }
  const q2FollowUp: HerdrApprovalSnapshot = {
    ...q1WriteIn,
    observedAtMs: Date.now() + 700,
    promptKey: 'agy-q2-of-2',
    parsed: {
      ...q1WriteIn.parsed,
      title: 'Question 2/2: Which size?',
      screen: 'Question 2/2: Which size?',
      options: [
        {
          number: '1',
          label: 'Compact',
          keys: ['1', 'enter'],
          selected: true,
          primary: true,
        },
        {
          number: '2',
          label: 'Full',
          keys: ['2', 'enter'],
        },
      ],
    },
  }

  await page.evaluate((snap) => {
    const api = window.__b2UxTest!
    api.setBlockedApproval(snap)
    api.setTerminalStatus('t-claude', {
      state: 'blocked',
      app: 'agy',
      kind: 'question',
      msg: 'Question 1/2',
    })
  }, q1WriteIn)

  await page
    .getByRole('heading', { name: 'Question 1/2: Which colour?' })
    .waitFor()
  await page.locator('[data-herdr-approval-option="2"]').click()
  const writeInInput = page.locator(
    '[data-herdr-approval-inline-edit="true"] input',
  )
  await writeInInput.waitFor()
  expect(await writeInInput.inputValue()).toBe('')

  // Schedule Question 2/2 to land 650ms after answer (beyond legacy 480ms window, caught by 700ms/1500ms step)
  await page.evaluate((nextSnap) => {
    setTimeout(() => {
      window.__b2UxTest!.setBlockedApproval(nextSnap)
    }, 650)
  }, q2FollowUp)
  await writeInInput.fill('teal 2')
  await writeInInput.press('Enter')

  await page
    .getByRole('heading', { name: 'Question 2/2: Which size?' })
    .waitFor({ timeout: 3_000 })
}, 45_000)
