import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  Message,
  Project,
  Session,
} from '../src/shared/bridge.ts'
import type {
  HerdrBridge,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import type { SessionBranchInfo } from '../src/shared/session-branching.ts'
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
    __msgActionTest?: {
      copied: string[]
      submits: Array<{
        sessionId?: string
        text: string
        expectedLeafId?: string | null
        attachments?: Array<{
          id: string
          name: string
          mimeType?: string
          size: number
          isImage: boolean
          dataBase64?: string
        }>
      }>
      branchActions: Array<{
        sessionId: string
        action: unknown
      }>
      readImageCalls: Array<{
        sessionId: string
        messageId: string
        index: number
      }>
      herdrSends: Array<{ terminal: string; text: string }>
      herdrKeys: Array<{ terminal: string; keys: string[] }>
      herdrRewinds: Array<{
        terminal: string
        messageId: string
        mode: string
      }>
      herdrResends: Array<{
        terminal: string
        messageId: string
        text: string
      }>
      herdrBranches: Array<{
        terminal: string
        messageId?: string
        mode: 'after' | 'before'
      }>
      failNextSubmit: boolean
      failNextImageRead: boolean
      failNextResend: boolean
      nextPreviewUnavailable: boolean
      navigateTerminal: (address: string) => void
    }
  }
}

function makeTerminal(
  address: string,
  engine: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0)
  return {
    address,
    machine: null,
    engine,
    name: null,
    title: `${engine} session`,
    labels: { 'herdr.space': 'sp-vela' },
    argv: [engine],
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
    status: { state: 'done', app: engine },
    status_ms: now - 5_000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

async function installActionsFixture() {
  const project: Project = {
    id: 'proj-vela',
    channel: 'local',
    name: 'Vela Core',
    cwd: '/fixture/vela',
    hubSessionId: 'sess-native',
  }
  const session: Session = {
    channel: 'local',
    sessionId: 'sess-native',
    chatId: project.id,
    chatKind: 'direct',
    projectId: project.id,
    isHub: true,
    task: 'Debug timeout',
    state: 'done',
    requester: { id: 'owner', name: 'You' },
    updatedAt: '2026-12-20T09:47:00.000Z',
  }
  const projectMessages: Message[] = [
    {
      id: 'u1',
      sessionId: 'sess-native',
      role: 'user',
      text: 'Check **audio** `commit` latency',
      createdAt: '2026-12-20T09:44:00.000Z',
    },
    {
      id: 'a1',
      sessionId: 'sess-native',
      role: 'assistant',
      text: '## Diagnosis\n\n| Round | Result |\n|---|---|\n| #1 | **FAIL** |\n\nSee [docs](https://velab.si) and `commit`.',
      createdAt: '2026-12-20T09:45:00.000Z',
    },
    {
      id: 'u2',
      sessionId: 'sess-native',
      role: 'user',
      text: 'Run verification on turn 2',
      images: [{ source: 'original', name: 'trace.png' }],
      createdAt: '2026-12-20T09:46:00.000Z',
    },
    {
      id: 'a2',
      sessionId: 'sess-native',
      role: 'assistant',
      text: 'Turn 2 verified with `bun test`.',
      createdAt: '2026-12-20T09:47:00.000Z',
    },
  ]

  const terminals: HerdrTerminal[] = [
    makeTerminal('t-claude', 'claude', { title: 'Claude Agent' }),
    makeTerminal('t-codex', 'codex', { title: 'Codex Agent' }),
    makeTerminal('t-pi', 'pi', { title: 'Pi Agent' }),
    makeTerminal('t-vela', 'vela', { title: 'Vela Agent' }),
    makeTerminal('t-agy', 'agy', { title: 'AGY Agent' }),
    makeTerminal('t-busy', 'claude', {
      title: 'Working Claude',
      status: { state: 'working', app: 'claude', msg: 'Running tests' },
    }),
    makeTerminal('t-done', 'claude', {
      title: 'Finished Claude',
      state: 'finished',
      finished_ms: Date.UTC(2026, 11, 20, 12, 5, 0),
      status: { state: 'done', app: 'claude' },
    }),
  ]

  const herdrSnapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr.sock',
    version: '0.1.24',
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
            tabs: [
              {
                id: 'tab-1',
                name: 'main',
                terminals: terminals.map((t) => t.address),
              },
            ],
          },
        ],
      },
    },
    terminals,
  }

  return page.addInitScript(
    ({ settings, project, session, projectMessages, herdrSnapshot }) => {
      const copied: string[] = []
      const submits: Array<{
        sessionId?: string
        text: string
        expectedLeafId?: string | null
        attachments?: Array<{
          id: string
          name: string
          mimeType?: string
          size: number
          isImage: boolean
          dataBase64?: string
        }>
      }> = []
      const branchActions: Array<{ sessionId: string; action: unknown }> = []
      const readImageCalls: Array<{
        sessionId: string
        messageId: string
        index: number
      }> = []
      const herdrSends: Array<{ terminal: string; text: string }> = []
      const herdrKeys: Array<{ terminal: string; keys: string[] }> = []
      const herdrRewinds: Array<{
        terminal: string
        messageId: string
        mode: string
      }> = []
      const herdrResends: Array<{
        terminal: string
        messageId: string
        text: string
      }> = []
      const herdrBranches: Array<{
        terminal: string
        messageId?: string
        mode: 'after' | 'before'
      }> = []
      const navListeners = new Set<(address: string) => void>()
      const snapListeners = new Set<(snap: HerdrSnapshot) => void>()
      const liveSnapshot: HerdrSnapshot = structuredClone(herdrSnapshot)
      const publishSnapshot = () => {
        const clone = structuredClone(liveSnapshot)
        for (const listener of snapListeners) listener(clone)
      }
      const addMockTerminal = (
        baseAddr: string,
        nextAddr: string,
        titleSuffix: string,
      ) => {
        const base =
          liveSnapshot.terminals.find((t) => t.address === baseAddr) ??
          liveSnapshot.terminals[0]!
        const spawned: HerdrTerminal = {
          ...structuredClone(base),
          address: nextAddr,
          title: `${base.title} (${titleSuffix})`,
          identity: `id-${nextAddr}`,
        }
        liveSnapshot.terminals = [
          ...liveSnapshot.terminals.filter((t) => t.address !== nextAddr),
          spawned,
        ]
        transcripts[nextAddr] = structuredClone(transcripts[baseAddr]!)
        transcripts[nextAddr]!.terminal = nextAddr
        publishSnapshot()
        return spawned
      }

      const state = {
        copied,
        submits,
        branchActions,
        readImageCalls,
        herdrSends,
        herdrKeys,
        herdrRewinds,
        herdrResends,
        herdrBranches,
        failNextSubmit: false,
        failNextImageRead: false,
        failNextResend: false,
        nextPreviewUnavailable: false,
        navigateTerminal: (address: string) => {
          for (const listener of navListeners) listener(address)
        },
      }
      window.__msgActionTest = state

      const branchInfoState: SessionBranchInfo = {
        native: true,
        busy: false,
        leafId: 'a2',
        canClone: true,
        entries: [
          {
            id: 'u1',
            parentId: null,
            tipId: 'a2',
            role: 'user',
            text: projectMessages[0]!.text,
            active: true,
            forkPosition: 'before',
          },
          {
            id: 'a1',
            parentId: 'u1',
            tipId: 'a2',
            role: 'assistant',
            text: projectMessages[1]!.text,
            active: true,
            forkPosition: 'at',
          },
          {
            id: 'u2',
            parentId: 'a1',
            tipId: 'a2',
            role: 'user',
            text: projectMessages[2]!.text,
            active: true,
            forkPosition: 'before',
          },
          {
            id: 'a2',
            parentId: 'u2',
            tipId: 'a2',
            role: 'assistant',
            text: projectMessages[3]!.text,
            active: true,
            forkPosition: 'at',
          },
        ],
      }

      const transcripts: Record<string, HerdrTranscriptState<Message>> = {}
      for (const term of herdrSnapshot.terminals) {
        transcripts[term.address] = {
          terminal: term.address,
          binding: {
            kind: 'file',
            engine: term.engine as 'claude' | 'codex' | 'pi' | 'agy' | 'vela',
            sessionId: `sid-${term.address}`,
            source: 'pid',
          },
          messages: [
            {
              id: `${term.address}-u1`,
              sessionId: term.address,
              role: 'user',
              text: `Prompt for **${term.engine}**`,
              createdAt: '2026-12-20T10:10:00.000Z',
            },
            {
              id: `${term.address}-a1`,
              sessionId: term.address,
              role: 'assistant',
              text: `Reply from **${term.engine}** with \`code\`.`,
              createdAt: '2026-12-20T10:11:00.000Z',
            },
          ],
          hasEarlier: false,
          totalLines: 2,
        }
      }

      const bridge: Partial<DesktopBridge> = {
        settings: async () => ({ ...settings, homeDir: '/fixture/home' }),
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async () => ({ connected: true }),
        legacyProjects: async () => [project],
        sessions: async () => [session],
        messages: async () => ({ messages: projectMessages }),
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
        listDrivers: async () => [{ id: 'vela', available: true }],
        driverModels: async () => ({
          models: [{ id: 'test-provider/original', name: 'Original' }],
          thinkingLevels: ['off'],
        }),
        listApprovals: async () => [],
        listEnvironments: async () => [],
        listRoutines: async () => ({ timezone: 'UTC', routines: [] }),
        listMemory: async () => [],
        branchInfo: async () => structuredClone(branchInfoState),
        forkPreview: async () => null,
        branchAction: async (sessionId, action) => {
          branchActions.push({ sessionId, action })
          if (action.kind === 'navigate') {
            if (action.expectedLeafId !== branchInfoState.leafId) {
              throw Error('The active branch changed. Refresh and try again.')
            }
            const entry = branchInfoState.entries.find(
              (e) => e.id === action.entryId,
            )
            const nextLeaf = action.exact
              ? action.entryId
              : (entry?.parentId ?? null)
            branchInfoState.leafId = nextLeaf
            return { cancelled: false, leafId: nextLeaf }
          }
          return { cancelled: true }
        },
        copyMessageCode: async (text) => {
          copied.push(text)
        },
        readUserImage: async (input) => {
          if (input.thumbnail) return 'data:image/png;base64,iVBORw0KGgo='
          readImageCalls.push({
            sessionId: input.sessionId,
            messageId: input.messageId,
            index: input.index,
          })
          if (state.failNextImageRead) {
            state.failNextImageRead = false
            throw Error('Simulated image read failure')
          }
          return 'data:image/png;base64,iVBORw0KGgo='
        },
        submit: async (_channel, payload) => {
          submits.push({
            sessionId: payload.sessionId,
            text: payload.text,
            expectedLeafId: payload.expectedLeafId,
            ...(payload.attachments?.length
              ? { attachments: payload.attachments }
              : {}),
          })
          if (state.failNextSubmit) {
            state.failNextSubmit = false
            throw Error('Simulated submit failure')
          }
          return { outcome: 'posted', sessionId: payload.sessionId ?? '' }
        },
        onEvent: () => () => {},
        onNavigateSession: () => () => {},
        onOpenSettings: () => () => {},
        herdr: {
          getSnapshot: async () => structuredClone(liveSnapshot),
          onSnapshot: (listener) => {
            snapListeners.add(listener)
            return () => snapListeners.delete(listener)
          },
          reconnect: async () => {},
          run: async () => liveSnapshot.terminals[0]!,
          get: async (addr) =>
            liveSnapshot.terminals.find((t) => t.address === addr)!,
          kill: async (addr) =>
            liveSnapshot.terminals.find((t) => t.address === addr)!,
          rm: async () => {},
          label: async (addr) =>
            liveSnapshot.terminals.find((t) => t.address === addr)!,
          rename: async (addr) =>
            liveSnapshot.terminals.find((t) => t.address === addr)!,
          markSeen: async () => {},
          markUnread: async () => {},
          setPinned: async (addr) =>
            liveSnapshot.terminals.find((t) => t.address === addr)!,
          send: async (terminal, text) => {
            herdrSends.push({ terminal, text })
            return { turn: 3, started: true, status: 'working' }
          },
          keys: async (terminal, keys) => {
            herdrKeys.push({ terminal, keys })
            return { turn: 3, status: 'idle' }
          },
          interrupt: async () => ({ outcome: 'sent', key: 'ctrl+c' }),
          put: async () => ({ path: '/tmp/file', bytes: 4 }),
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
            throw Error('no machines')
          },
          machineAdd: async () => {
            throw Error('no machines')
          },
          machineRename: async () => {
            throw Error('no machines')
          },
          machineRm: async () => {},
          attach: async (opts) => ({
            terminal:
              herdrSnapshot.terminals.find(
                (t) => t.address === opts.terminal,
              ) ?? herdrSnapshot.terminals[0]!,
            automaticInput: false,
            resizeNotifications: false,
            write: () => {},
            resize: () => {},
            focus: () => {},
            ack: () => {},
            close: async () => {},
          }),
          getTranscript: async (addr) => structuredClone(transcripts[addr]!),
          unwatchTranscript: async () => {},
          loadEarlierTranscript: async (addr) =>
            structuredClone(transcripts[addr]!),
          listTranscriptCandidates: async () => [],
          bindTranscript: async (addr) => structuredClone(transcripts[addr]!),
          onTranscriptUpdate: () => () => {},
          onLivePreview: () => () => {},
          getApproval: async () => null,
          resolveApproval: async () => ({ ok: true, via: 'keys' }),
          setActiveTerminal: async () => {},
          onNavigateTerminal: (listener) => {
            navListeners.add(listener)
            return () => navListeners.delete(listener)
          },
          getSettings: async () => ({
            suppressWhenHerdrFrontmost: true,
            bypassPermissionsByDefault: true,
            notifyOnTurnComplete: true,
            mutedTerminals: [],
            mutedSpaces: [],
          }),
          saveSettings: async () => ({
            suppressWhenHerdrFrontmost: true,
            bypassPermissionsByDefault: true,
            notifyOnTurnComplete: true,
            mutedTerminals: [],
            mutedSpaces: [],
          }),
          askSideChat: async () => ({
            status: 'answered',
            answer: '',
            thread: null,
            via: 'summary',
          }),
          cancelSideChat: async () => {},
          closeSideChat: async () => {},
          getModelControl: async () => null,
          applyModelChange: async () => ({
            ok: false,
            status: 'unsupported',
            message: '',
            state: null,
          }),
          listCommands: async () => [],
          enqueueMessage: async (input) => ({
            id: 'hq-mock',
            text: input.text,
            createdAt: Date.now(),
            attachments: [],
          }),
          steerMessage: async () => ({
            dispatched: true,
            steered: false,
            engine: null,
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
          listRewindPoints: async (addr) => {
            const term = liveSnapshot.terminals.find((t) => t.address === addr)
            if (!term || term.engine === 'agy') {
              return {
                supported: false,
                reason: 'unsupported_agent',
                agent: term?.engine,
                canRestoreConversation: false,
                canRestoreCode: false,
                points: [],
              }
            }
            return {
              supported: true,
              agent: term.engine,
              canRestoreConversation: true,
              canRestoreCode: true,
              points: [
                {
                  id: `${addr}-u1`,
                  text: `Prompt for **${term.engine}**`,
                  time: '2026-12-20T10:10:00.000Z',
                  canRestoreCode: true,
                  modes: ['both', 'conversation', 'code'],
                  checkpointSource: 'git-shadow',
                },
              ],
            }
          },
          previewRewind: async (_addr, _messageId) => {
            if (state.nextPreviewUnavailable) {
              state.nextPreviewUnavailable = false
              return {
                available: false,
                filesChanged: 0,
                insertions: 0,
                deletions: 0,
                files: [],
              }
            }
            return {
              available: true,
              source: 'git-shadow',
              filesChanged: 1,
              insertions: 1,
              deletions: 1,
              files: [
                {
                  path: 'src/app.ts',
                  status: 'modified',
                  added: 1,
                  removed: 1,
                  rows: [
                    {
                      op: 'context',
                      oldLine: 1,
                      newLine: 1,
                      text: 'const a = 1',
                    },
                    {
                      op: 'remove',
                      oldLine: 2,
                      newLine: null,
                      text: 'const b = 2',
                    },
                    {
                      op: 'add',
                      oldLine: null,
                      newLine: 2,
                      text: 'const b = 1',
                    },
                  ],
                },
              ],
            }
          },
          executeRewind: async (input) => {
            herdrRewinds.push({
              terminal: input.terminal,
              messageId: input.messageId,
              mode: input.mode,
            })
            const base =
              liveSnapshot.terminals.find(
                (t) => t.address === input.terminal,
              ) ?? liveSnapshot.terminals[0]!
            const nextTerm =
              input.mode === 'code'
                ? base
                : addMockTerminal(
                    input.terminal,
                    `${input.terminal}-rewound`,
                    'rewound',
                  )
            return {
              ok: true,
              mode: input.mode,
              terminal: nextTerm,
              ...(nextTerm.address !== input.terminal
                ? { replacedTerminal: input.terminal }
                : {}),
              text: `Prompt for **${base.engine}**`,
              filesChanged: input.mode === 'conversation' ? 0 : 1,
            }
          },
          rewindForResend: async (input) => {
            herdrResends.push({
              terminal: input.terminal,
              messageId: input.messageId,
              text: input.text,
            })
            const base = liveSnapshot.terminals.find(
              (t) => t.address === input.terminal,
            )
            if (base?.engine === 'agy') {
              return {
                ok: false,
                rewound: false,
                code: 'unsupported_agent',
                message: 'Antigravity does not support conversation rewind.',
              }
            }
            if (state.failNextResend) {
              state.failNextResend = false
              return {
                ok: false,
                rewound: false,
                code: 'rewind_failed',
                message: 'Simulated rewind failure',
              }
            }
            const nextTerm = addMockTerminal(
              input.terminal,
              `${input.terminal}-resend`,
              'resend',
            )
            return {
              ok: true,
              terminal: nextTerm,
              replacedTerminal: input.terminal,
              send: { turn: 3, started: true, status: 'working' },
            }
          },
          branchSession: async (input) => {
            herdrBranches.push({
              terminal: input.terminal,
              messageId: input.messageId,
              mode: input.mode,
            })
            const base =
              liveSnapshot.terminals.find(
                (t) => t.address === input.terminal,
              ) ?? liveSnapshot.terminals[0]!
            const nextTerm = addMockTerminal(
              input.terminal,
              `${input.terminal}-branch-${input.mode}`,
              'branch',
            )
            return {
              ok: true,
              terminal: nextTerm,
              sessionId: `branch-${input.terminal}`,
              ...(input.mode === 'before'
                ? { text: `Prompt for **${base.engine}**` }
                : {}),
            }
          },
        } satisfies HerdrBridge<Message>,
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
      session,
      projectMessages,
      herdrSnapshot,
    },
  )
}

test('Herdr Chat: native GUI RewindDialog, /rewind interception, destructive Retry/Edit, Create Branch, and 5-engine matrix', async () => {
  const script = await installActionsFixture()
  try {
    await page.setViewportSize({ width: 1024, height: 720 })
    await openRenderer()
    const sidebar = page.getByLabel('Sidebar')

    // 1. Claude live idle: Edit & resend banner, Cancel restores prior draft, failure keeps edited draft, success rewinds & restores prior draft.
    await sidebar.getByRole('button', { name: /Claude Agent/ }).click()
    const claudeUser = page.locator('[data-reading-id="t-claude-u1"]')
    const claudeAsst = page.locator('[data-reading-id="t-claude-a1"]')
    await claudeAsst.waitFor()

    const claudeComposer = page.locator('textarea[data-draft="herdr:t-claude"]')
    await claudeComposer.fill('Existing unsent note')
    await claudeUser.hover()
    await claudeUser.getByRole('button', { name: 'Edit & resend' }).click()
    const editBanner = page.locator('[data-herdr-edit-banner="true"]')
    await editBanner.waitFor()
    expect(await claudeComposer.inputValue()).toBe('Prompt for **claude**')

    // Switch to Codex: banner must NOT leak onto Codex; switch back to Claude: Cancel restores prior draft.
    await sidebar.getByRole('button', { name: /Codex Agent/ }).click()
    await page.locator('[data-reading-id="t-codex-a1"]').waitFor()
    expect(await editBanner.count()).toBe(0)
    await sidebar.getByRole('button', { name: /Claude Agent/ }).click()
    await editBanner.waitFor()
    await editBanner
      .getByRole('button', { name: 'Cancel editing message' })
      .click()
    await editBanner.waitFor({ state: 'detached' })
    expect(await claudeComposer.inputValue()).toBe('Existing unsent note')

    // Failed Edit & resend keeps edited draft and shows explicit error notice without calling plain herdr.send.
    await claudeUser.hover()
    await claudeUser.getByRole('button', { name: 'Edit & resend' }).click()
    await editBanner.waitFor()
    await claudeComposer.fill('Edited Claude prompt')
    await page.evaluate(() => {
      window.__msgActionTest!.failNextResend = true
    })
    await claudeComposer.press('Enter')
    await page.getByText('Simulated rewind failure').waitFor()
    expect(await claudeComposer.inputValue()).toBe('Edited Claude prompt')
    expect(
      await page.evaluate(() => window.__msgActionTest!.herdrSends.length),
    ).toBe(0)

    // Cancel restores prior note, then clear draft for Reply test.
    await editBanner
      .getByRole('button', { name: 'Cancel editing message' })
      .click()
    await editBanner.waitFor({ state: 'detached' })
    expect(await claudeComposer.inputValue()).toBe('Existing unsent note')
    await claudeComposer.fill('')

    // Reply attaches chip and prepends blockquote on send.
    await claudeAsst.hover()
    await claudeAsst.getByRole('button', { name: 'Reply to message' }).click()
    const chip = page.locator('[data-reply-quote="true"]')
    await chip.waitFor()
    expect(await chip.textContent()).toContain('Replying to Claude')
    await claudeComposer.fill('Can you elaborate?')
    await claudeComposer.press('Enter')
    await page.waitForFunction(
      () => window.__msgActionTest!.herdrSends.length === 1,
    )
    expect(
      await page.evaluate(() => window.__msgActionTest!.herdrSends[0]),
    ).toEqual({
      terminal: 't-claude',
      text: '> Reply from claude with code.\n\nCan you elaborate?',
    })

    // 2. Native GUI HerdrRewindDialog opened from message `Rewind to here`:
    // displays 3 mode cards, live diff preview, gates Restore behind safety checkbox, renders in all 3 themes,
    // executes rewind, navigates to rewound terminal, and restores prompt into Composer.
    await claudeAsst.hover()
    await claudeAsst.getByRole('button', { name: 'Rewind to here' }).click()
    const rewindDialog = page.getByRole('dialog', { name: 'Rewind' })
    await rewindDialog.waitFor()
    const previewBox = rewindDialog.locator('[data-rewind-preview="true"]')
    await previewBox.waitFor()
    expect(await previewBox.textContent()).toContain('1 file will change')
    expect(await previewBox.textContent()).toContain('src/app.ts')
    expect(await previewBox.textContent()).toContain('const b = 1')

    expect(
      await rewindDialog
        .getByRole('radio', { name: /Restore code and conversation/ })
        .count(),
    ).toBe(1)
    expect(
      await rewindDialog
        .getByRole('radio', { name: /Restore conversation only/ })
        .count(),
    ).toBe(1)
    expect(
      await rewindDialog
        .getByRole('radio', { name: /Restore code only/ })
        .count(),
    ).toBe(1)

    // Theme parity check (light, dark, high-contrast) while dialog is open.
    for (const theme of ['light', 'dark', 'high-contrast'] as const) {
      await page.evaluate((t) => {
        document.documentElement.dataset.theme = t
      }, theme)
      const box = (await rewindDialog.boundingBox())!
      expect(box.width).toBeGreaterThan(360)
      expect(box.x).toBeGreaterThanOrEqual(8)
    }
    await page.evaluate(() => {
      delete document.documentElement.dataset.theme
    })

    const confirmSubmitBtn = rewindDialog.getByRole('button', {
      name: 'Restore 1 file & rewind',
    })
    expect(await confirmSubmitBtn.isDisabled()).toBe(true)
    await rewindDialog.getByText('Confirm modifying 1 workspace file').click()
    expect(await confirmSubmitBtn.isDisabled()).toBe(false)
    await confirmSubmitBtn.click()
    await rewindDialog.waitFor({ state: 'hidden' })

    const rewoundComposer = page.locator(
      'textarea[data-draft="herdr:t-claude-rewound"]',
    )
    await rewoundComposer.waitFor()
    expect(await rewoundComposer.inputValue()).toBe('Prompt for **claude**')
    expect(
      await page.evaluate(() => window.__msgActionTest!.herdrRewinds),
    ).toEqual([
      { terminal: 't-claude', messageId: 't-claude-u1', mode: 'both' },
    ])

    // 3. Codex: `/rewind` typed in Composer intercepts and opens native HerdrRewindDialog without calling herdr.send.
    // Also verify unavailable preview (available: false, no error) shows explicit alert rather than "No changes".
    await sidebar.getByRole('button', { name: /Codex Agent/ }).click()
    const codexAsst = page.locator('[data-reading-id="t-codex-a1"]')
    await codexAsst.waitFor()
    await page.evaluate(() => {
      window.__msgActionTest!.nextPreviewUnavailable = true
    })
    const codexComposer = page.locator('textarea[data-draft="herdr:t-codex"]')
    await codexComposer.fill('/rewind')
    await codexComposer.press('Enter')
    await rewindDialog.waitFor()
    await rewindDialog.locator('[data-rewind-point="t-codex-u1"]').click()
    const codexPreview = rewindDialog.locator('[data-rewind-preview="true"]')
    await codexPreview.getByRole('alert').waitFor()
    expect(await codexPreview.textContent()).toContain(
      'No code snapshot for this turn',
    )
    expect(await codexPreview.textContent()).not.toContain('has not changed')
    expect(
      await rewindDialog
        .getByRole('button', { name: 'Rewind', exact: true })
        .isDisabled(),
    ).toBe(true)
    expect(
      await page.evaluate(() => window.__msgActionTest!.herdrSends.length),
    ).toBe(1)
    await page.keyboard.press('Escape')
    await rewindDialog.waitFor({ state: 'hidden' })

    // Assistant Retry on Codex calls true destructive `rewindForResend` (NOT herdr.send).
    await codexAsst.hover()
    await codexAsst.getByRole('button', { name: 'Retry message' }).click()
    await page.locator('textarea[data-draft="herdr:t-codex-resend"]').waitFor()
    expect(
      await page.evaluate(() => window.__msgActionTest!.herdrResends.at(-1)),
    ).toEqual({
      terminal: 't-codex',
      messageId: 't-codex-u1',
      text: 'Prompt for **codex**',
    })
    expect(
      await page.evaluate(() => window.__msgActionTest!.herdrSends.length),
    ).toBe(1)

    // 4. pi (`before` on user -> prefills composer) and Vela (`after` on assistant -> no prefill): Create Branch in ⋯ menu.
    await sidebar.getByRole('button', { name: /Pi Agent/ }).click()
    const piUser = page.locator('[data-reading-id="t-pi-u1"]')
    await piUser.waitFor()
    await piUser.hover()
    await piUser.getByRole('button', { name: 'More message actions' }).click()
    await page
      .getByRole('menu', { name: 'Message actions' })
      .getByRole('menuitem', { name: 'Create Branch' })
      .click()
    const piBranchComposer = page.locator(
      'textarea[data-draft="herdr:t-pi-branch-before"]',
    )
    await piBranchComposer.waitFor()
    expect(await piBranchComposer.inputValue()).toBe('Prompt for **pi**')

    await sidebar.getByRole('button', { name: /Vela Agent/ }).click()
    const velaAsst = page.locator('[data-reading-id="t-vela-a1"]')
    await velaAsst.waitFor()
    await velaAsst.hover()
    await velaAsst.getByRole('button', { name: 'More message actions' }).click()
    await page
      .getByRole('menu', { name: 'Message actions' })
      .getByRole('menuitem', { name: 'Create Branch' })
      .click()
    const velaBranchComposer = page.locator(
      'textarea[data-draft="herdr:t-vela-branch-after"]',
    )
    await velaBranchComposer.waitFor()
    expect(await velaBranchComposer.inputValue()).toBe('')
    expect(
      await page.evaluate(() => window.__msgActionTest!.herdrBranches),
    ).toEqual([
      { terminal: 't-pi', messageId: 't-pi-u1', mode: 'before' },
      { terminal: 't-vela', messageId: 't-vela-a1', mode: 'after' },
    ])

    // 5. AGY live idle: Rewind & Create Branch honestly omitted; Retry surfaces explicit unsupported error without silent herdr.send.
    await sidebar.getByRole('button', { name: /AGY Agent/ }).click()
    const agyUser = page.locator('[data-reading-id="t-agy-u1"]')
    await agyUser.waitFor()
    expect(
      await agyUser.getByRole('button', { name: 'Rewind to here' }).count(),
    ).toBe(0)
    await agyUser.hover()
    await agyUser.getByRole('button', { name: 'More message actions' }).click()
    const agyMenu = page.getByRole('menu', { name: 'Message actions' })
    await agyMenu.waitFor()
    expect(
      await agyMenu.getByRole('menuitem', { name: 'Create Branch' }).count(),
    ).toBe(0)
    await page.keyboard.press('Escape')
    await agyMenu.waitFor({ state: 'hidden' })

    await agyUser.hover()
    await agyUser.getByRole('button', { name: 'Retry message' }).click()
    await page
      .getByText('Antigravity does not support conversation rewind.')
      .waitFor()
    expect(
      await page.evaluate(() => window.__msgActionTest!.herdrSends.length),
    ).toBe(1)

    // 6. Working terminal: Copy & Reply present; Retry, Edit, Rewind omitted.
    await sidebar.getByRole('button', { name: /Working Claude/ }).click()
    const busyUser = page.locator('[data-reading-id="t-busy-u1"]')
    await busyUser.waitFor()
    expect(
      await busyUser.getByRole('button', { name: 'Copy message' }).count(),
    ).toBe(1)
    expect(
      await busyUser.getByRole('button', { name: 'Reply to message' }).count(),
    ).toBe(1)
    expect(
      await busyUser.getByRole('button', { name: 'Retry message' }).count(),
    ).toBe(0)
    expect(
      await busyUser.getByRole('button', { name: 'Edit & resend' }).count(),
    ).toBe(0)
    expect(
      await busyUser.getByRole('button', { name: 'Rewind to here' }).count(),
    ).toBe(0)

    // 7. Finished terminal: Copy MD & Copy Plain Text enabled; Reply, Retry, Edit, Rewind omitted.
    await page.evaluate(() =>
      window.__msgActionTest!.navigateTerminal('t-done'),
    )
    const doneAsst = page.locator('[data-reading-id="t-done-a1"]')
    await doneAsst.waitFor()
    await doneAsst.hover()
    expect(
      await doneAsst.getByRole('button', { name: 'Copy message' }).count(),
    ).toBe(1)
    expect(
      await doneAsst.getByRole('button', { name: 'Reply to message' }).count(),
    ).toBe(0)
    expect(
      await doneAsst.getByRole('button', { name: 'Retry message' }).count(),
    ).toBe(0)
    expect(
      await doneAsst.getByRole('button', { name: 'Rewind to here' }).count(),
    ).toBe(0)
    await doneAsst.getByRole('button', { name: 'More message actions' }).click()
    await page
      .getByRole('menu', { name: 'Message actions' })
      .getByRole('menuitem', { name: 'Copy as Plain Text' })
      .click()
    expect(
      await page.evaluate(() => window.__msgActionTest!.copied.at(-1)),
    ).toBe('Reply from claude with code.')
  } finally {
    await script.dispose()
  }
}, 60_000)
