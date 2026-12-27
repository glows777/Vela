import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Page } from 'playwright'
import tokensJson from '../design/tokens.json'
import type {
  ContextMenuItem,
  DesktopBridge,
  SettingsState,
} from '../src/shared/bridge.ts'
import type {
  HerdrLaunchAgentIntent,
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import type {
  HerdrListWorktreeBranchesResult,
  HerdrRemoveWorktreeInput,
  HerdrWorktreeInspection,
  HerdrWorktreePrStatus,
} from '../src/shared/herdr-worktree.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  const slash = address.indexOf('/')
  return {
    address,
    machine: slash > 0 ? address.slice(0, slash) : null,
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

describe('Slice B2 static token & <=800-line ceiling guardrails', () => {
  test('all new and modified B2 source files obey <=800 lines, tokens.json vars, and renderer isolation', () => {
    const desktopRoot = resolve(import.meta.dir, '..')
    const knownTokens = new Set(Object.keys(tokensJson.tokens))
    const files = [
      'src/main/workspace-inspector/git-branch-diff.ts',
      'src/renderer/herdr/worktree-prefs.ts',
      'src/renderer/herdr/use-worktree-branches.ts',
      'src/renderer/herdr/worktree-launch-controls.tsx',
      'src/renderer/herdr/herdr-drawer-worktree.tsx',
      'src/renderer/herdr/use-sidebar-worktree-status.ts',
      'src/renderer/herdr/herdr-agent-context-menu.ts',
      'src/renderer/herdr/worktree-cleanup-dialog.tsx',
      'src/renderer/herdr/new-agent-dialog.tsx',
      'src/renderer/herdr/fast-agent-launcher.tsx',
      'src/renderer/herdr/fast-agent-launcher-model.ts',
      'src/renderer/herdr/herdr-space-menu.tsx',
      'src/renderer/herdr/herdr-chat-drawer.tsx',
      'src/renderer/herdr/sidebar-agent-row.tsx',
      'src/renderer/herdr/sidebar-agents.tsx',
      'src/renderer/herdr/herdr-finished-bar.tsx',
      'src/renderer/home/home.tsx',
      'src/renderer/home/home-helpers.ts',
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
})

type B2UiHarness = {
  launchIntents: HerdrLaunchAgentIntent[]
  runInputs: HerdrRunInput[]
  branchListCalls: Array<{ machine: string | null; repoPath: string }>
  inspectCalls: Array<{ machine: string | null; worktreePath: string }>
  removeCalls: HerdrRemoveWorktreeInput[]
  prStatusCalls: Array<{
    machine: string | null
    repoPath: string
    branch?: string
  }>
  branchDiffCalls: Array<{ address: string; baseRef?: string; path?: string }>
  openedUrls: string[]
  sentPrompts: Array<{ address: string; text: string }>
  killedAddresses: string[]
  removedAddresses: string[]
  archivedAddresses: string[]
  setNextContextMenuAction: (action: string | null) => void
  setNextRemoveError: (message: string | null) => void
  emitNoopDelta: () => void
  bumpTerminalTurn: (address: string) => void
  addTestTerminals: (terminals: HerdrTerminal[], spaceId?: string) => void
  navigateToTerminal: (address: string) => void
  holdBranchList: (repoPath: string) => void
  releaseBranchList: (repoPath: string) => void
  holdInspect: (worktreePath: string) => void
  releaseInspect: (worktreePath: string) => void
  resetInspectStats: () => void
  getInspectStats: () => { inFlight: number; maxConcurrent: number }
  lastContextMenuItems: ContextMenuItem[]
}

declare global {
  interface Window {
    __herdrB2UiTest?: B2UiHarness
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

test('Slice B2 end-to-end in Electron: full-entry worktree launch, real Drawer hasWorktree/Branch diff, sidebar PR/Landed badges & actions, and safe cleanup dialog', async () => {
  const now = Date.UTC(2026, 11, 26, 9, 0, 0)
  const dirtyWorktreeAgent = makeTerminal('t-dirty', {
    title: 'Worktree Dirty PR',
    cwd: '/fixture/worktrees/vela-dirty',
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.title': 'Worktree Dirty PR',
      'git.branch': 'feat/worktree-ui',
    },
    foreground: {
      pid: 201,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/worktrees/vela-dirty',
    },
    status_ms: now - 10_000,
  })
  const landedWorktreeAgent = makeTerminal('t-landed', {
    title: 'Worktree Landed PR',
    cwd: '/fixture/worktrees/vela-landed',
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.title': 'Worktree Landed PR',
      'git.branch': 'feat/landed-slice',
    },
    foreground: {
      pid: 202,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/worktrees/vela-landed',
    },
    status_ms: now - 20_000,
  })
  const mainRepoAgent = makeTerminal('gpu-box/t-remote', {
    machine: 'gpu-box',
    engine: 'codex',
    argv: ['codex'],
    title: 'Remote Main Checkout',
    cwd: '/srv/ml-gateway',
    labels: {
      'herdr.space': 'sp-gpu',
      'vela.gui': '1',
      'vela.title': 'Remote Main Checkout',
    },
    foreground: {
      pid: 301,
      name: 'codex',
      argv: ['codex'],
      cwd: '/srv/ml-gateway',
    },
    status_ms: now - 30_000,
  })

  const herdrSnapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-b2-ui.sock',
    version: '0.1.24',
    coreName: 'herdr-b2',
    features: ['automatic_input'],
    terminals: [dirtyWorktreeAgent, landedWorktreeAgent, mainRepoAgent],
    machines: [
      {
        name: 'gpu-box',
        target: 'gpu-box',
        id: 'm-gpu',
        host: 'gpu-box.internal',
        version: '0.1.24',
        state: 'connected',
        session: 'default',
        temporary: false,
        via: false,
        since_ms: now - 60_000,
        why: null,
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
            folder: '/fixture/vela-app',
            tabs: [
              {
                id: 'tab-local',
                name: 'Local',
                terminals: ['t-dirty', 't-landed'],
              },
            ],
          },
          {
            id: 'sp-nogit',
            name: 'plain-notes',
            folder: '/fixture/plain-notes',
            tabs: [{ id: 'tab-nogit', name: 'Notes', terminals: [] }],
          },
          {
            id: 'sp-slow-repo',
            name: 'slow-repo',
            folder: '/fixture/slow-repo',
            tabs: [{ id: 'tab-slow-repo', name: 'Slow', terminals: [] }],
          },
        ],
      },
      'gpu-box': {
        machine: 'gpu-box',
        version: 1,
        spaces: [
          {
            id: 'sp-gpu',
            name: 'ml-gateway',
            folder: '/srv/ml-gateway',
            tabs: [
              {
                id: 'tab-gpu',
                name: 'GPU',
                terminals: ['gpu-box/t-remote'],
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

  const transcripts: Record<string, HerdrTranscriptState> = {
    't-dirty': {
      terminal: 't-dirty',
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: '11111111-1111-4111-8111-111111111111',
        source: 'label',
      },
      messages: [
        {
          id: 'm-1',
          role: 'assistant',
          text: 'Working on worktree UI changes.',
          at: new Date(now - 10_000).toISOString(),
        },
      ],
      totalLines: 1,
      hasEarlier: false,
    },
    't-landed': {
      terminal: 't-landed',
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: '22222222-2222-4222-8222-222222222222',
        source: 'label',
      },
      messages: [
        {
          id: 'm-2',
          role: 'assistant',
          text: 'PR merged and landed on main.',
          at: new Date(now - 20_000).toISOString(),
        },
      ],
      totalLines: 1,
      hasEarlier: false,
    },
    'gpu-box/t-remote': {
      terminal: 'gpu-box/t-remote',
      binding: {
        kind: 'file',
        engine: 'codex',
        sessionId: '33333333-3333-4333-8333-333333333333',
        source: 'label',
      },
      messages: [
        {
          id: 'm-3',
          role: 'assistant',
          text: 'Running on main checkout on gpu-box.',
          at: new Date(now - 30_000).toISOString(),
        },
      ],
      totalLines: 1,
      hasEarlier: false,
    },
  }

  await page.addInitScript(
    ({
      initialSettings: settingsArg,
      snapshotArg,
      transcriptsArg,
    }: {
      initialSettings: SettingsState
      snapshotArg: HerdrSnapshot
      transcriptsArg: Record<string, HerdrTranscriptState>
    }) => {
      const launchIntents: HerdrLaunchAgentIntent[] = []
      const runInputs: HerdrRunInput[] = []
      const branchListCalls: Array<{
        machine: string | null
        repoPath: string
      }> = []
      const inspectCalls: Array<{
        machine: string | null
        worktreePath: string
      }> = []
      const removeCalls: HerdrRemoveWorktreeInput[] = []
      const prStatusCalls: Array<{
        machine: string | null
        repoPath: string
        branch?: string
      }> = []
      const branchDiffCalls: Array<{
        address: string
        baseRef?: string
        path?: string
      }> = []
      const openedUrls: string[] = []
      const sentPrompts: Array<{ address: string; text: string }> = []
      const killedAddresses: string[] = []
      const removedAddresses: string[] = []
      const archivedAddresses: string[] = []
      let nextContextMenuAction: string | null = null
      let nextRemoveError: string | null = null
      let lastContextMenuItems: ContextMenuItem[] = []
      let liveSnap = structuredClone(snapshotArg)
      const snapListeners = new Set<(snap: HerdrSnapshot) => void>()
      const navigateListeners = new Set<(address: string) => void>()
      const branchGates = new Map<
        string,
        { promise: Promise<void>; resolve: () => void }
      >()
      const inspectGates = new Map<
        string,
        { promise: Promise<void>; resolve: () => void }
      >()
      let inFlightInspects = 0
      let maxConcurrentInspects = 0

      const emitSnap = () => {
        const clone = structuredClone(liveSnap)
        for (const fn of snapListeners) fn(clone)
      }

      const inspectionFor = (
        machine: string | null,
        worktreePath: string,
      ): HerdrWorktreeInspection => {
        if (worktreePath === '/fixture/worktrees/vela-dirty') {
          return {
            machine: null,
            isGitRepo: true,
            isWorktree: true,
            repoRoot: '/fixture/vela-app',
            worktreePath,
            branchName: 'feat/worktree-ui',
            detached: false,
            defaultBranch: 'main',
            headSha: 'aaaa1111',
            dirty: true,
            dirtyCount: 2,
            stagedCount: 0,
            unstagedCount: 1,
            untrackedCount: 1,
            dirtyFiles: ['src/ui.tsx', 'notes.md'],
            unpushedCount: 1,
            aheadOfDefaultCount: 2,
            landed: false,
            landedState: {
              landed: false,
              reason: 'dirty',
              headSha: 'aaaa1111',
              baseRef: 'origin/main',
              baseSha: '00001111',
              cached: false,
            },
            safeToRemove: false,
            warnings: ['2 uncommitted changes', '1 unpushed commit'],
          }
        }
        if (
          worktreePath === '/fixture/worktrees/vela-landed' ||
          worktreePath === '/fixture/worktrees/vela-slow' ||
          worktreePath === '/fixture/worktrees/vela-finished' ||
          worktreePath.startsWith('/fixture/worktrees/vela-queued-')
        ) {
          return {
            machine: null,
            isGitRepo: true,
            isWorktree: true,
            repoRoot: '/fixture/vela-app',
            worktreePath,
            branchName:
              worktreePath === '/fixture/worktrees/vela-slow'
                ? 'feat/slow-probe'
                : worktreePath === '/fixture/worktrees/vela-finished'
                  ? 'feat/finished-wt'
                  : worktreePath.startsWith('/fixture/worktrees/vela-queued-')
                    ? `feat/${worktreePath.slice('/fixture/worktrees/'.length)}`
                    : 'feat/landed-slice',
            detached: false,
            defaultBranch: 'main',
            headSha: 'bbbb2222',
            dirty: false,
            dirtyCount: 0,
            stagedCount: 0,
            unstagedCount: 0,
            untrackedCount: 0,
            dirtyFiles: [],
            unpushedCount: 0,
            aheadOfDefaultCount: 0,
            landed: true,
            landedState: {
              landed: true,
              reason: 'patch_equivalent',
              headSha: 'bbbb2222',
              baseRef: 'origin/main',
              baseSha: 'cccc3333',
              cached: true,
            },
            safeToRemove: true,
            warnings: [],
          }
        }
        return {
          machine,
          isGitRepo: true,
          isWorktree: false,
          repoRoot: worktreePath,
          worktreePath,
          branchName: 'main',
          detached: false,
          defaultBranch: 'main',
          headSha: '00001111',
          dirty: false,
          dirtyCount: 0,
          stagedCount: 0,
          unstagedCount: 0,
          untrackedCount: 0,
          dirtyFiles: [],
          unpushedCount: 0,
          aheadOfDefaultCount: 0,
          landed: true,
          landedState: {
            landed: true,
            reason: 'same_commit',
            headSha: '00001111',
            baseRef: 'origin/main',
            baseSha: '00001111',
            cached: true,
          },
          safeToRemove: false,
          warnings: [],
        }
      }

      const prStatusFor = (
        repoPath: string,
        branch?: string,
      ): HerdrWorktreePrStatus => {
        if (repoPath === '/fixture/worktrees/vela-dirty') {
          return {
            available: true,
            branch: branch ?? 'feat/worktree-ui',
            pr: {
              number: 42,
              url: 'https://github.com/glows777/Vela/pull/42',
              title: 'Worktree UI',
              state: 'OPEN',
              isDraft: false,
              ci: 'failing',
              headRefName: 'feat/worktree-ui',
              baseRefName: 'main',
            },
            checkedAtMs: Date.now(),
            cached: false,
          }
        }
        if (repoPath === '/fixture/worktrees/vela-landed') {
          return {
            available: true,
            branch: branch ?? 'feat/landed-slice',
            pr: {
              number: 43,
              url: 'https://github.com/glows777/Vela/pull/43',
              title: 'Landed Slice',
              state: 'MERGED',
              isDraft: false,
              ci: 'passing',
              headRefName: 'feat/landed-slice',
              baseRefName: 'main',
            },
            checkedAtMs: Date.now(),
            cached: true,
          }
        }
        return {
          available: true,
          reason: 'no_pr',
          branch: branch ?? 'main',
          pr: null,
          checkedAtMs: Date.now(),
          cached: false,
        }
      }

      const herdr = {
        getSnapshot: async () => structuredClone(liveSnap),
        onSnapshot: (listener: (s: HerdrSnapshot) => void) => {
          snapListeners.add(listener)
          return () => snapListeners.delete(listener)
        },
        reconnect: async () => {},
        run: async (input: HerdrRunInput) => {
          runInputs.push(structuredClone(input))
          const addr = input.on
            ? `${input.on}/t-run-${runInputs.length}`
            : `t-run-${runInputs.length}`
          const created = structuredClone(snapshotArg.terminals[0]!)
          created.address = addr
          created.machine = input.on ?? null
          created.cwd = input.cwd ?? '/fixture/vela-app'
          return created
        },
        launchAgent: async (intent: HerdrLaunchAgentIntent) => {
          launchIntents.push(structuredClone(intent))
          const addr = intent.machine
            ? `${intent.machine}/t-new-${launchIntents.length}`
            : `t-new-${launchIntents.length}`
          const created = structuredClone(snapshotArg.terminals[0]!)
          created.address = addr
          created.machine = intent.machine ?? null
          created.cwd = intent.folder ?? '/fixture/vela-app'
          created.title = intent.name || `Launched ${launchIntents.length}`
          created.labels = { 'vela.gui': '1' }
          transcriptsArg[addr] = {
            terminal: addr,
            binding: {
              kind: 'file',
              engine: 'claude',
              sessionId: `00000000-0000-4000-8000-00000000000${launchIntents.length}`,
              source: 'label',
            },
            messages: [],
            totalLines: 0,
            hasEarlier: false,
          }
          liveSnap = {
            ...liveSnap,
            terminals: [...liveSnap.terminals, created],
          }
          emitSnap()
          return created
        },
        get: async (addr: string) =>
          liveSnap.terminals.find((t) => t.address === addr) ??
          liveSnap.terminals[0]!,
        kill: async (addr: string) => {
          killedAddresses.push(addr)
          const target = liveSnap.terminals.find((t) => t.address === addr)
          liveSnap = {
            ...liveSnap,
            terminals: liveSnap.terminals.filter((t) => t.address !== addr),
          }
          emitSnap()
          return target ?? snapshotArg.terminals[0]!
        },
        rm: async (addr: string) => {
          removedAddresses.push(addr)
          liveSnap = {
            ...liveSnap,
            terminals: liveSnap.terminals.filter((t) => t.address !== addr),
          }
          emitSnap()
        },
        archiveTerminal: async (addr: string) => {
          archivedAddresses.push(addr)
          liveSnap = {
            ...liveSnap,
            terminals: liveSnap.terminals.filter((t) => t.address !== addr),
          }
          emitSnap()
          return { archived: true }
        },
        label: async (addr: string) =>
          liveSnap.terminals.find((t) => t.address === addr) ??
          liveSnap.terminals[0]!,
        rename: async (addr: string) =>
          liveSnap.terminals.find((t) => t.address === addr) ??
          liveSnap.terminals[0]!,
        markSeen: async () => {},
        markUnread: async () => {},
        setPinned: async (addr: string) =>
          liveSnap.terminals.find((t) => t.address === addr) ??
          liveSnap.terminals[0]!,
        send: async (addr: string, text: string) => {
          sentPrompts.push({ address: addr, text })
          return { turn: 3, started: true, status: 'working' }
        },
        keys: async () => ({ turn: 1, status: null }),
        interrupt: async () => ({ outcome: 'ok', key: 'ctrl+c' }),
        put: async () => ({ path: '/tmp/p', bytes: 1 }),
        readAttachmentImage: async () => undefined,
        readScreen: async () => ({
          text: '',
          complete: true,
          how: 'screen',
          why: null,
        }),
        openInHerdr: async () => {},
        renameSpace: async () => {},
        machineConnect: async () => liveSnap.machines[0]!,
        machineAdd: async () => liveSnap.machines[0]!,
        machineRename: async () => liveSnap.machines[0]!,
        machineRm: async () => {},
        attach: async () => {
          throw new Error('attach not needed')
        },
        getTranscript: async (addr: string) =>
          transcriptsArg[addr] ?? {
            terminal: addr,
            binding: { kind: 'unbound', engine: 'claude', reason: 'none' },
            messages: [],
            totalLines: 0,
            hasEarlier: false,
          },
        unwatchTranscript: async () => {},
        loadEarlierTranscript: async (addr: string) => transcriptsArg[addr]!,
        listTranscriptCandidates: async () => [],
        bindTranscript: async (addr: string) => transcriptsArg[addr]!,
        onTranscriptUpdate: () => () => {},
        onLivePreview: () => () => {},
        getApproval: async () => null,
        resolveApproval: async () => ({ ok: true as const }),
        setActiveTerminal: async () => {},
        setDraftTerminals: async () => {},
        onNavigateTerminal: (listener: (address: string) => void) => {
          navigateListeners.add(listener)
          return () => navigateListeners.delete(listener)
        },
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
        listWorktreeBranches: async (input: {
          machine?: string | null
          repoPath: string
        }): Promise<HerdrListWorktreeBranchesResult> => {
          branchListCalls.push({
            machine: input.machine ?? null,
            repoPath: input.repoPath,
          })
          const gate = branchGates.get(input.repoPath)
          if (gate) await gate.promise
          if (input.repoPath === '/fixture/plain-notes') {
            throw new Error('Selected folder is not a Git repository')
          }
          if (input.repoPath === '/fixture/slow-repo') {
            return {
              repoRoot: '/fixture/slow-repo',
              currentBranch: 'develop-slow',
              defaultBranch: 'develop-slow',
              branches: [
                {
                  name: 'develop-slow',
                  kind: 'local',
                  isCurrent: true,
                  isDefault: true,
                  commitSha: '9999',
                },
                {
                  name: 'origin/develop-slow',
                  kind: 'remote',
                  isCurrent: false,
                  isDefault: false,
                  commitSha: '9999',
                },
              ],
              worktrees: [],
            }
          }
          if (input.machine === 'gpu-box') {
            return {
              repoRoot: '/srv/ml-gateway',
              currentBranch: 'main',
              defaultBranch: 'main',
              branches: [
                {
                  name: 'main',
                  kind: 'local',
                  isCurrent: true,
                  isDefault: true,
                  commitSha: '1111',
                },
                {
                  name: 'origin/release-gpu',
                  kind: 'remote',
                  isCurrent: false,
                  isDefault: false,
                  commitSha: '2222',
                },
              ],
              worktrees: [],
            }
          }
          return {
            repoRoot: '/fixture/vela-app',
            currentBranch: 'main',
            defaultBranch: 'main',
            branches: [
              {
                name: 'main',
                kind: 'local',
                isCurrent: true,
                isDefault: true,
                commitSha: 'aaaa',
              },
              {
                name: 'origin/release',
                kind: 'remote',
                isCurrent: false,
                isDefault: false,
                commitSha: 'bbbb',
              },
            ],
            worktrees: [],
          }
        },
        inspectWorktree: async (input: {
          machine?: string | null
          worktreePath: string
        }): Promise<HerdrWorktreeInspection> => {
          inspectCalls.push({
            machine: input.machine ?? null,
            worktreePath: input.worktreePath,
          })
          inFlightInspects += 1
          if (inFlightInspects > maxConcurrentInspects) {
            maxConcurrentInspects = inFlightInspects
          }
          try {
            const gate = inspectGates.get(input.worktreePath)
            if (gate) await gate.promise
            if (input.worktreePath === '/fixture/worktrees/vela-broken') {
              throw new Error('SSH host unreachable')
            }
            if (input.worktreePath === '/fixture/worktrees/vela-slow') {
              await new Promise((resolve) => setTimeout(resolve, 60))
            }
            return inspectionFor(input.machine ?? null, input.worktreePath)
          } finally {
            inFlightInspects -= 1
          }
        },
        removeWorktree: async (input: HerdrRemoveWorktreeInput) => {
          removeCalls.push(structuredClone(input))
          if (nextRemoveError) {
            const msg = nextRemoveError
            nextRemoveError = null
            throw new Error(msg)
          }
          const inspection = inspectionFor(
            input.machine ?? null,
            input.worktreePath,
          )
          return {
            removed: true,
            worktreePath: input.worktreePath,
            branchDeleted: Boolean(input.deleteBranch),
            deletedBranch: input.deleteBranch ? inspection.branchName : null,
            inspection,
          }
        },
        getWorktreePrStatus: async (input: {
          machine?: string | null
          repoPath: string
          branch?: string
        }): Promise<HerdrWorktreePrStatus> => {
          prStatusCalls.push({
            machine: input.machine ?? null,
            repoPath: input.repoPath,
            branch: input.branch,
          })
          return prStatusFor(input.repoPath, input.branch)
        },
      }

      const workspaceInspector = {
        gitStatus: async () => ({
          isRepo: true,
          branch: 'feat/worktree-ui',
          ahead: 1,
          behind: 0,
          files: [
            {
              path: 'src/ui.tsx',
              status: 'M' as const,
              staged: false,
              additions: 12,
              deletions: 3,
              binary: false,
            },
          ],
          totalAdditions: 12,
          totalDeletions: 3,
        }),
        gitDiff: async (_target: unknown, opts: { path: string }) => ({
          path: opts.path,
          text: '@@ -1 +1 @@\n-old\n+new\n',
          binary: false,
          truncated: false,
        }),
        gitBranchDiff: async (
          target: { kind: string; address?: string },
          opts?: { baseRef?: string; path?: string },
        ) => {
          branchDiffCalls.push({
            address: target.address ?? '',
            baseRef: opts?.baseRef,
            path: opts?.path,
          })
          if (opts?.path) {
            return {
              baseRef: opts.baseRef ?? 'origin/main',
              files: [],
              patch: {
                path: opts.path,
                text: '@@ -1 +1 @@\n-branchOld\n+branchNew\n',
                binary: false,
                truncated: false,
              },
            }
          }
          return {
            baseRef: opts?.baseRef ?? 'origin/main',
            files: [
              {
                path: 'src/worktree-branch-change.tsx',
                status: 'A' as const,
                additions: 24,
                deletions: 0,
                binary: false,
              },
            ],
          }
        },
        stage: async () => ({
          isRepo: true,
          branch: 'feat/worktree-ui',
          ahead: 1,
          behind: 0,
          files: [],
          totalAdditions: 0,
          totalDeletions: 0,
        }),
        unstage: async () => ({
          isRepo: true,
          branch: 'feat/worktree-ui',
          ahead: 1,
          behind: 0,
          files: [],
          totalAdditions: 0,
          totalDeletions: 0,
        }),
        discard: async () => ({
          isRepo: true,
          branch: 'feat/worktree-ui',
          ahead: 1,
          behind: 0,
          files: [],
          totalAdditions: 0,
          totalDeletions: 0,
        }),
        commit: async () => ({
          sha: 'abc',
          status: {
            isRepo: true,
            branch: 'feat/worktree-ui',
            ahead: 2,
            behind: 0,
            files: [],
            totalAdditions: 0,
            totalDeletions: 0,
          },
        }),
        push: async () => ({ summary: 'ok' }),
        gitLog: async () => ({
          isRepo: true,
          branch: 'feat/worktree-ui',
          ahead: 1,
          behind: 0,
          commits: [],
        }),
        gitCommitDetail: async () => {
          throw new Error('unused')
        },
        gitCommitDiff: async () => {
          throw new Error('unused')
        },
        listDir: async () => ({
          rootName: 'vela-app',
          dir: '',
          entries: [],
          truncated: false,
        }),
        searchFiles: async () => ({
          rootName: 'vela-app',
          entries: [],
          truncated: false,
        }),
        readFile: async () => ({
          path: 'README.md',
          content: '# Vela',
          size: 6,
          binary: false,
          truncated: false,
          lineCount: 1,
        }),
      }

      const bridge: Partial<DesktopBridge> = {
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async (channel) => ({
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
        searchMessages: async () => [],
        showContextMenu: async (items: ContextMenuItem[]) => {
          lastContextMenuItems = structuredClone(items)
          const action = nextContextMenuAction
          nextContextMenuAction = null
          return action
        },
        openMessageLink: async (url: string) => {
          openedUrls.push(url)
        },
        copyMessageCode: async () => {},
        onEvent: () => () => {},
        herdr: herdr as unknown as DesktopBridge['herdr'],
        workspaceInspector:
          workspaceInspector as unknown as DesktopBridge['workspaceInspector'],
      }

      ;(window as unknown as { vela: DesktopBridge }).vela = {
        ...(window as unknown as { vela?: DesktopBridge }).vela,
        ...bridge,
      } as DesktopBridge
      localStorage.removeItem('vela:herdr-sidebar-collapsed')
      localStorage.removeItem('vela:herdr-worktree-prefs')
      localStorage.removeItem('vela:rail-width')
      localStorage.removeItem('vela:theme')
      window.__herdrB2UiTest = {
        launchIntents,
        runInputs,
        branchListCalls,
        inspectCalls,
        removeCalls,
        prStatusCalls,
        branchDiffCalls,
        openedUrls,
        sentPrompts,
        killedAddresses,
        removedAddresses,
        archivedAddresses,
        setNextContextMenuAction: (action) => {
          nextContextMenuAction = action
        },
        setNextRemoveError: (message) => {
          nextRemoveError = message
        },
        emitNoopDelta: () => {
          liveSnap = {
            ...liveSnap,
            terminals: liveSnap.terminals.map((t) => ({
              ...t,
              status_ms: (t.status_ms ?? 0) + 1000,
              cols: t.cols === 120 ? 121 : 120,
            })),
          }
          emitSnap()
        },
        bumpTerminalTurn: (address) => {
          liveSnap = {
            ...liveSnap,
            terminals: liveSnap.terminals.map((t) =>
              t.address === address ? { ...t, turn: t.turn + 1 } : t,
            ),
          }
          emitSnap()
        },
        addTestTerminals: (terminals, spaceId = 'sp-vela') => {
          liveSnap = {
            ...liveSnap,
            terminals: [...liveSnap.terminals, ...structuredClone(terminals)],
          }
          const localDoc = liveSnap.docs['']
          const space = localDoc?.spaces.find((s) => s.id === spaceId)
          if (space?.tabs[0]) {
            space.tabs[0].terminals = [
              ...space.tabs[0].terminals,
              ...terminals.map((t) => t.address),
            ]
          }
          for (const t of terminals) {
            transcriptsArg[t.address] = {
              terminal: t.address,
              binding: {
                kind: 'file',
                engine: 'claude',
                sessionId: `99999999-0000-4000-8000-${String(Math.floor(Math.random() * 1e12)).padStart(12, '0')}`,
                source: 'label',
              },
              messages: [
                {
                  id: `m-${t.address}`,
                  role: 'assistant',
                  text: `Transcript for ${t.address}`,
                  at: new Date().toISOString(),
                },
              ],
              totalLines: 1,
              hasEarlier: false,
            }
          }
          emitSnap()
        },
        navigateToTerminal: (address) => {
          for (const fn of navigateListeners) fn(address)
        },
        holdBranchList: (repoPath) => {
          let resolve!: () => void
          const promise = new Promise<void>((res) => {
            resolve = res
          })
          branchGates.set(repoPath, { promise, resolve })
        },
        releaseBranchList: (repoPath) => {
          const gate = branchGates.get(repoPath)
          branchGates.delete(repoPath)
          gate?.resolve()
        },
        holdInspect: (worktreePath) => {
          let resolve!: () => void
          const promise = new Promise<void>((res) => {
            resolve = res
          })
          inspectGates.set(worktreePath, { promise, resolve })
        },
        releaseInspect: (worktreePath) => {
          const gate = inspectGates.get(worktreePath)
          inspectGates.delete(worktreePath)
          gate?.resolve()
        },
        resetInspectStats: () => {
          maxConcurrentInspects = inFlightInspects
        },
        getInspectStats: () => ({
          inFlight: inFlightInspects,
          maxConcurrent: maxConcurrentInspects,
        }),
        get lastContextMenuItems() {
          return lastContextMenuItems
        },
      }
    },
    {
      initialSettings,
      snapshotArg: herdrSnapshot,
      transcriptsArg: transcripts,
    },
  )

  await openRenderer()

  // 1. Sidebar PR badges (#42 failing, #43 passing) + Landed / dirty indicators
  const dirtyRow = page.locator('[data-herdr-row="t-dirty"]')
  const landedRow = page.locator('[data-herdr-row="t-landed"]')
  await dirtyRow.waitFor({ state: 'visible' })
  await landedRow.waitFor({ state: 'visible' })

  await dirtyRow
    .locator('[data-sidebar-pr-badge="42"][data-sidebar-pr-ci="failing"]')
    .waitFor({ state: 'visible' })
  await dirtyRow
    .locator('[data-sidebar-worktree-state="dirty"]')
    .waitFor({ state: 'visible' })
  await landedRow
    .locator('[data-sidebar-pr-badge="43"][data-sidebar-pr-ci="passing"]')
    .waitFor({ state: 'visible' })
  await landedRow
    .locator('[data-sidebar-worktree-state="landed"]')
    .waitFor({ state: 'visible' })

  // 2. Context menu: Open PR & Fix CI on #42
  await page.evaluate(() =>
    window.__herdrB2UiTest?.setNextContextMenuAction('open-pr'),
  )
  await dirtyRow.locator('button').first().click({ button: 'right' })
  await page.waitForFunction(
    () => (window.__herdrB2UiTest?.openedUrls.length ?? 0) === 1,
  )
  const openedUrls = await page.evaluate(
    () => window.__herdrB2UiTest?.openedUrls ?? [],
  )
  expect(openedUrls).toEqual(['https://github.com/glows777/Vela/pull/42'])

  await page.evaluate(() =>
    window.__herdrB2UiTest?.setNextContextMenuAction('fix-ci'),
  )
  await dirtyRow.locator('button').first().click({ button: 'right' })
  await page.waitForFunction(
    () => (window.__herdrB2UiTest?.sentPrompts.length ?? 0) === 1,
  )
  const sentPrompts = await page.evaluate(
    () => window.__herdrB2UiTest?.sentPrompts ?? [],
  )
  expect(sentPrompts[0]?.address).toBe('t-dirty')
  expect(sentPrompts[0]?.text).toContain('PR #42')

  // 3. Real `hasWorktree` wiring in HerdrChatDrawer + Branch diff + PM-463 route switch
  await page.locator('[data-inspector-trigger="change"]').click()
  const wtStrip = page.locator('[data-herdr-drawer-worktree="true"]')
  await wtStrip.waitFor({ state: 'visible' })
  expect(await wtStrip.textContent()).toContain('feat/worktree-ui')
  expect(await wtStrip.textContent()).toContain('2 dirty')
  expect(await wtStrip.textContent()).toContain('1 unpushed')

  const branchToggle = page.locator('label', { hasText: 'Branch' })
  await branchToggle.waitFor({ state: 'visible' })
  await branchToggle.click()
  await page
    .getByText('src/worktree-branch-change.tsx', { exact: true })
    .waitFor({ state: 'visible' })

  // Switch to non-worktree remote terminal -> hasWorktree is false
  await page
    .locator('[data-herdr-row="gpu-box/t-remote"] button')
    .first()
    .click()
  await page.waitForFunction(
    () => !document.querySelector('[data-herdr-drawer-worktree="true"]'),
  )
  expect(await page.getByRole('radio', { name: 'Branch' }).count()).toBe(0)

  // 4. NewAgentDialog via Space '+' -> Worktree toggle + base branch + persisted preference
  await page
    .locator('[data-space-id="sp-vela"] [data-space-row="true"]')
    .hover()
  await page
    .locator('[data-space-id="sp-vela"] button[aria-label*="New agent"]')
    .click()
  const wtCard = page.locator('[data-worktree-launch-card="true"]')
  await wtCard.waitFor({ state: 'visible' })
  await wtCard.getByRole('switch').click()
  await page.waitForFunction(
    () => (window.__herdrB2UiTest?.branchListCalls.length ?? 0) >= 1,
  )
  await page.getByRole('button', { name: 'Launch agent' }).click()
  await page.waitForFunction(
    () => (window.__herdrB2UiTest?.launchIntents.length ?? 0) === 1,
  )
  const firstIntent = await page.evaluate(
    () => window.__herdrB2UiTest?.launchIntents[0],
  )
  expect(firstIntent?.worktree).toBe(true)
  expect(firstIntent?.worktreeBaseRef).toBe('main')

  // 5. Fast Cmd+N launcher on REMOTE SSH space -> Tab enables worktree + loads remote branches
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+n' : 'Control+n',
  )
  const fastLauncher = page.locator('[data-fast-agent-launcher="true"]')
  await fastLauncher.waitFor({ state: 'visible' })
  // Switch workspace to remote gpu-box space (`ml-gateway`)
  const spaceLabel = fastLauncher.locator('[data-fast-launcher-space]')
  for (let step = 0; step < 6; step++) {
    if ((await spaceLabel.textContent())?.includes('ml-gateway')) break
    await page.keyboard.press('ArrowRight')
  }
  await page.waitForFunction(() =>
    document
      .querySelector('[data-fast-launcher-space]')
      ?.textContent?.includes('ml-gateway'),
  )
  await page.keyboard.press('Tab')
  await fastLauncher
    .locator('[data-fast-launcher-worktree="on"]')
    .waitFor({ state: 'visible' })
  await fastLauncher
    .locator('[data-fast-launcher-branch-bar="true"]')
    .waitFor({ state: 'visible' })
  await page.waitForFunction(() =>
    (window.__herdrB2UiTest?.branchListCalls ?? []).some(
      (c) => c.machine === 'gpu-box' && c.repoPath === '/srv/ml-gateway',
    ),
  )
  await page.keyboard.press('Enter')
  await page.waitForFunction(
    () => (window.__herdrB2UiTest?.launchIntents.length ?? 0) === 2,
  )
  const remoteFastIntent = await page.evaluate(
    () => window.__herdrB2UiTest?.launchIntents[1],
  )
  expect(remoteFastIntent?.machine).toBe('gpu-box')
  expect(remoteFastIntent?.worktree).toBe(true)
  expect(remoteFastIntent?.worktreeBaseRef).toBe('main')

  // 6. Home quick-launch Worktree popover chip + submit with worktreeBaseRef
  await page.getByRole('button', { name: 'Home' }).click()
  const inspectCountAfterHomeNav = await page.evaluate(
    () => window.__herdrB2UiTest?.inspectCalls.length ?? 0,
  )
  await page.waitForTimeout(150)
  // PM-463: Drawer worktree inspection must stop cleanly after switching routes to Home.
  expect(
    await page.evaluate(() => window.__herdrB2UiTest?.inspectCalls.length ?? 0),
  ).toBe(inspectCountAfterHomeNav)

  const projectSelect = page.getByRole('combobox', { name: 'Project' })
  await projectSelect.waitFor({ state: 'visible' })
  await projectSelect.click()
  await page.getByRole('option', { name: 'Claude Code · Herdr' }).click()
  const homeWtChip = page.locator('[data-home-worktree-chip]')
  await homeWtChip.waitFor({ state: 'visible' })
  expect(await homeWtChip.getAttribute('data-home-worktree-chip')).toBe('on')
  const homeComposer = page.getByRole('textbox')
  await homeComposer.fill('Verify worktree launch from Home')
  await homeComposer.press('Enter')
  await page.waitForFunction(
    () => (window.__herdrB2UiTest?.launchIntents.length ?? 0) === 3,
  )
  const homeIntent = await page.evaluate(
    () => window.__herdrB2UiTest?.launchIntents[2],
  )
  expect(homeIntent?.worktree).toBe(true)
  expect(homeIntent?.worktreeBaseRef).toBe('main')
  expect(homeIntent?.firstMessage).toBe('Verify worktree launch from Home')

  // 7. WorktreeCleanupDialog on Archive (landed -> clean safe removal without force)
  await landedRow.hover()
  await landedRow.locator('[data-row-action="archive"]').click()
  const archiveDialog = page.locator('[data-worktree-cleanup-dialog="archive"]')
  await archiveDialog.waitFor({ state: 'visible' })
  await archiveDialog
    .locator('[data-cleanup-landed="true"]')
    .waitFor({ state: 'visible' })
  await archiveDialog.getByText('Remove Git worktree').click()
  await archiveDialog.locator('[data-worktree-cleanup-confirm="true"]').click()
  await page.waitForFunction(
    () => (window.__herdrB2UiTest?.removeCalls.length ?? 0) === 1,
  )
  const safeRemoval = await page.evaluate(
    () => window.__herdrB2UiTest?.removeCalls[0],
  )
  expect(safeRemoval?.worktreePath).toBe('/fixture/worktrees/vela-landed')
  expect(safeRemoval?.deleteBranch).toBe(true)
  expect(safeRemoval?.force).toBeUndefined()

  // 8. WorktreeCleanupDialog on Close/Kill (dirty -> blocks confirm until explicit force opt-in,
  //    and partial failure after `kill` retries ONLY `removeWorktree` without re-running `kill`)
  await dirtyRow.hover()
  await dirtyRow.locator('[data-row-action="close"]').click()
  const killDialog = page.locator('[data-worktree-cleanup-dialog="kill"]')
  await killDialog.waitFor({ state: 'visible' })
  await killDialog
    .locator('[data-cleanup-landed="false"]')
    .waitFor({ state: 'visible' })
  await killDialog.getByText('Remove Git worktree').click()
  await killDialog
    .locator('[data-worktree-force-warning="true"]')
    .waitFor({ state: 'visible' })
  const confirmBtn = killDialog.locator(
    '[data-worktree-cleanup-confirm="true"]',
  )
  expect(await confirmBtn.isDisabled()).toBe(true)
  await killDialog.getByText('Discard uncommitted or unmerged changes').click()
  expect(await confirmBtn.isDisabled()).toBe(false)
  await page.evaluate(() =>
    window.__herdrB2UiTest?.setNextRemoveError('worktree locked by git index'),
  )
  await confirmBtn.click()
  await killDialog
    .getByRole('alert')
    .filter({ hasText: 'worktree locked by git index' })
    .waitFor({ state: 'visible' })
  expect(
    await page.evaluate(
      () =>
        (window.__herdrB2UiTest?.killedAddresses ?? []).filter(
          (a) => a === 't-dirty',
        ).length,
    ),
  ).toBe(1)
  // Retry confirm: must NOT re-run `kill` and must complete `removeWorktree`.
  await confirmBtn.click()
  await killDialog.waitFor({ state: 'detached' })
  const killRetries = await page.evaluate(() => ({
    kills: (window.__herdrB2UiTest?.killedAddresses ?? []).filter(
      (a) => a === 't-dirty',
    ).length,
    removes: window.__herdrB2UiTest?.removeCalls ?? [],
  }))
  expect(killRetries.kills).toBe(1)
  const forcedRemoval = killRetries.removes.at(-1)
  expect(forcedRemoval?.worktreePath).toBe('/fixture/worktrees/vela-dirty')
  expect(forcedRemoval?.deleteBranch).toBe(true)
  expect(forcedRemoval?.force).toBe(true)

  // 9. Blocker 1 regression: routine snapshot deltas must NOT cancel in-flight sidebar probes,
  //    and failed workspace probes record TTL backoff so unrelated changes do not re-probe them.
  const slowAgent = makeTerminal('t-slow', {
    title: 'Slow Probe Agent',
    cwd: '/fixture/worktrees/vela-slow',
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.title': 'Slow Probe Agent',
      'git.branch': 'feat/slow-probe',
    },
    foreground: {
      pid: 401,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/worktrees/vela-slow',
    },
  })
  const brokenAgent = makeTerminal('t-broken', {
    title: 'Broken Probe Agent',
    cwd: '/fixture/worktrees/vela-broken',
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.title': 'Broken Probe Agent',
    },
    foreground: {
      pid: 402,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/worktrees/vela-broken',
    },
  })
  await page.evaluate(
    (items) => window.__herdrB2UiTest?.addTestTerminals(items),
    [slowAgent, brokenAgent],
  )
  // Emit several routine status_ms/cols deltas while `t-slow` probe (60ms) is in flight.
  for (let i = 0; i < 4; i++) {
    await page.waitForTimeout(8)
    await page.evaluate(() => window.__herdrB2UiTest?.emitNoopDelta())
  }
  await page
    .locator('[data-herdr-row="t-slow"] [data-sidebar-worktree-state="landed"]')
    .waitFor({ state: 'visible' })
  // Now bump `t-slow` turn so `targetsKey` genuinely changes, forcing a re-run of the probe effect.
  await page.evaluate(() => window.__herdrB2UiTest?.bumpTerminalTurn('t-slow'))
  await page.waitForFunction(
    () =>
      (window.__herdrB2UiTest?.inspectCalls ?? []).filter(
        (c) => c.worktreePath === '/fixture/worktrees/vela-slow',
      ).length === 2,
  )
  const probeCounts = await page.evaluate(() => {
    const calls = window.__herdrB2UiTest?.inspectCalls ?? []
    return {
      slow: calls.filter(
        (c) => c.worktreePath === '/fixture/worktrees/vela-slow',
      ).length,
      broken: calls.filter(
        (c) => c.worktreePath === '/fixture/worktrees/vela-broken',
      ).length,
    }
  })
  expect(probeCounts.slow).toBe(2)
  expect(probeCounts.broken).toBe(1)

  // 10. Blocker 2 regression: finished-bar `rm` runs `removeWorktree` FIRST so errors stay visible
  //     in `WorktreeCleanupDialog` before `bridge.rm` drops the terminal from snapshot.
  const finishedWtAgent = makeTerminal('t-finished-wt', {
    title: 'Finished Worktree Agent',
    state: 'finished',
    exit_code: 0,
    finished_ms: now - 5_000,
    cwd: '/fixture/worktrees/vela-finished',
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.title': 'Finished Worktree Agent',
    },
    foreground: null,
  })
  await page.evaluate((item) => {
    window.__herdrB2UiTest?.addTestTerminals([item])
    window.__herdrB2UiTest?.navigateToTerminal(item.address)
  }, finishedWtAgent)
  const finishedBar = page.locator('[data-herdr-finished-bar="t-finished-wt"]')
  await finishedBar.waitFor({ state: 'visible' })
  await finishedBar.getByRole('button', { name: 'Remove' }).click()
  const rmDialog = page.locator('[data-worktree-cleanup-dialog="rm"]')
  await rmDialog.waitFor({ state: 'visible' })
  await rmDialog.getByText('Remove Git worktree').click()
  await page.evaluate(() =>
    window.__herdrB2UiTest?.setNextRemoveError('worktree directory busy'),
  )
  await rmDialog.locator('[data-worktree-cleanup-confirm="true"]').click()
  await rmDialog
    .getByRole('alert')
    .filter({ hasText: 'worktree directory busy' })
    .waitFor({ state: 'visible' })
  // Terminal must NOT have been removed yet while `removeWorktree` failed.
  expect(
    await page.evaluate(() => window.__herdrB2UiTest?.removedAddresses ?? []),
  ).toEqual([])
  await rmDialog.locator('[data-worktree-cleanup-confirm="true"]').click()
  await page.waitForFunction(() =>
    (window.__herdrB2UiTest?.removedAddresses ?? []).includes('t-finished-wt'),
  )

  // 11. Blocker 4 regression: non-Git folder blocks launch while Worktree is ON across all entries.
  // 11a. NewAgentDialog switched to non-Git space (`plain-notes`)
  await page
    .locator('[data-space-id="sp-vela"] [data-space-row="true"]')
    .hover()
  await page
    .locator('[data-space-id="sp-vela"] button[aria-label*="New agent"]')
    .click()
  await page.locator('#new-agent-space').click()
  await page.getByRole('option', { name: /plain-notes/ }).click()
  const noGitCard = page.locator('[data-worktree-launch-card="true"]')
  await noGitCard.waitFor({ state: 'visible' })
  await noGitCard.getByRole('switch').click()
  await noGitCard
    .getByText('Not a Git repository.')
    .waitFor({ state: 'visible' })
  const launchAgentBtn = page.getByRole('button', { name: 'Launch agent' })
  expect(await launchAgentBtn.isDisabled()).toBe(true)
  await noGitCard.getByRole('switch').click()
  expect(await launchAgentBtn.isDisabled()).toBe(false)
  await page.keyboard.press('Escape')

  // 11b. FastAgentLauncher on non-Git space (`plain-notes`)
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+n' : 'Control+n',
  )
  const fastNoGit = page.locator('[data-fast-agent-launcher="true"]')
  await fastNoGit.waitFor({ state: 'visible' })
  for (let step = 0; step < 6; step++) {
    const label = await fastNoGit
      .locator('[data-fast-launcher-space]')
      .textContent()
    if (label?.includes('plain-notes')) break
    await page.keyboard.press('ArrowRight')
  }
  await page.waitForFunction(() =>
    document
      .querySelector('[data-fast-launcher-space]')
      ?.textContent?.includes('plain-notes'),
  )
  await page.keyboard.press('Tab')
  await fastNoGit
    .locator('[data-fast-launcher-not-git="true"]')
    .waitFor({ state: 'visible' })
  const firstFastRow = fastNoGit.locator('[data-fast-launcher-row]').first()
  expect(await firstFastRow.isDisabled()).toBe(true)
  const intentsBeforeFastBlocked = await page.evaluate(
    () => window.__herdrB2UiTest?.launchIntents.length ?? 0,
  )
  await page.keyboard.press('Enter')
  await page.waitForTimeout(80)
  expect(
    await page.evaluate(
      () => window.__herdrB2UiTest?.launchIntents.length ?? 0,
    ),
  ).toBe(intentsBeforeFastBlocked)
  await page.keyboard.press('Tab')
  expect(await firstFastRow.isDisabled()).toBe(false)
  await page.keyboard.press('Escape')

  // 11c. Home quick-launch on non-Git space (`plain-notes`)
  await page.getByRole('button', { name: 'Home' }).click()
  const homeProjectSelect = page.getByRole('combobox', { name: 'Project' })
  await homeProjectSelect.waitFor({ state: 'visible' })
  await homeProjectSelect.click()
  await page.getByRole('option', { name: 'Claude Code · Herdr' }).click()
  const homeChip = page.locator('[data-home-worktree-chip]')
  await homeChip.waitFor({ state: 'visible' })
  await homeChip.click()
  const homePopover = page.locator('[data-home-worktree-popover="true"]')
  await homePopover.waitFor({ state: 'visible' })
  await homePopover.getByRole('combobox', { name: 'Workspace' }).click()
  await page.getByRole('option', { name: /plain-notes/ }).click()
  await homePopover.getByRole('switch').click()
  await homePopover
    .locator('[data-home-worktree-not-git="true"]')
    .waitFor({ state: 'visible' })
  await page.keyboard.press('Escape')
  const intentsBeforeHomeBlocked = await page.evaluate(
    () => window.__herdrB2UiTest?.launchIntents.length ?? 0,
  )
  const homeBox = page.getByRole('textbox')
  await homeBox.fill('Should block on non-Git worktree')
  await homeBox.press('Enter')
  await page
    .getByRole('alert')
    .filter({ hasText: 'Not a Git repository.' })
    .waitFor({ state: 'visible' })
  expect(
    await page.evaluate(
      () => window.__herdrB2UiTest?.launchIntents.length ?? 0,
    ),
  ).toBe(intentsBeforeHomeBlocked)

  // 12. Codex P2 #1 regression: switching workspace clears stale branches immediately and
  //     blocks worktree launch while branches are loading across NewAgentDialog, FastAgentLauncher, and Home.
  // 12a. NewAgentDialog: switch from loaded `vela-app` (`main`) to gated `slow-repo` (`develop-slow`)
  await page.evaluate(() => {
    window.__herdrB2UiTest?.holdBranchList('/fixture/slow-repo')
  })
  await page
    .locator('[data-space-id="sp-vela"] [data-space-row="true"]')
    .hover()
  await page
    .locator('[data-space-id="sp-vela"] button[aria-label*="New agent"]')
    .click()
  const dialogCard = page.locator('[data-worktree-launch-card="true"]')
  await dialogCard.waitFor({ state: 'visible' })
  const dialogLaunchBtn = page.getByRole('button', { name: 'Launch agent' })
  await page.waitForFunction(
    () =>
      !document
        .querySelector('[data-worktree-launch-card="true"]')
        ?.textContent?.includes('Loading branches'),
  )
  await page.locator('#new-agent-space').click()
  await page.getByRole('option', { name: /slow-repo/ }).click()
  await dialogCard.getByRole('switch').click()
  // While `/fixture/slow-repo` is still loading, stale `main` must NOT be launchable.
  expect(await dialogLaunchBtn.isDisabled()).toBe(true)
  expect(await dialogCard.textContent()).not.toContain('origin/release')
  await page.evaluate(() =>
    window.__herdrB2UiTest?.releaseBranchList('/fixture/slow-repo'),
  )
  await page.waitForFunction(() => {
    const btn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Launch agent'),
    )
    return Boolean(btn && !btn.disabled)
  })
  const intentsBeforeSlowDialog = await page.evaluate(
    () => window.__herdrB2UiTest?.launchIntents.length ?? 0,
  )
  await dialogLaunchBtn.click()
  await page.waitForFunction(
    (prev) => (window.__herdrB2UiTest?.launchIntents.length ?? 0) === prev + 1,
    intentsBeforeSlowDialog,
  )
  expect(
    await page.evaluate(
      () => window.__herdrB2UiTest?.launchIntents.at(-1)?.worktreeBaseRef,
    ),
  ).toBe('develop-slow')

  // 12b. FastAgentLauncher: switching to gated `slow-repo` (persisted Worktree ON) blocks Enter while loading
  await page.evaluate(() =>
    window.__herdrB2UiTest?.holdBranchList('/fixture/slow-repo'),
  )
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+n' : 'Control+n',
  )
  const fastSlow = page.locator('[data-fast-agent-launcher="true"]')
  await fastSlow.waitFor({ state: 'visible' })
  for (let step = 0; step < 6; step++) {
    const label = await fastSlow
      .locator('[data-fast-launcher-space]')
      .textContent()
    if (label?.includes('slow-repo')) break
    await page.keyboard.press('ArrowRight')
  }
  await page.waitForFunction(() =>
    document
      .querySelector('[data-fast-launcher-space]')
      ?.textContent?.includes('slow-repo'),
  )
  const fastSlowRow = fastSlow.locator('[data-fast-launcher-row]').first()
  expect(await fastSlowRow.isDisabled()).toBe(true)
  const intentsBeforeSlowFast = await page.evaluate(
    () => window.__herdrB2UiTest?.launchIntents.length ?? 0,
  )
  await page.keyboard.press('Enter')
  await page.waitForTimeout(80)
  expect(
    await page.evaluate(
      () => window.__herdrB2UiTest?.launchIntents.length ?? 0,
    ),
  ).toBe(intentsBeforeSlowFast)
  await page.evaluate(() =>
    window.__herdrB2UiTest?.releaseBranchList('/fixture/slow-repo'),
  )
  await page.waitForFunction(() => {
    const btn = document.querySelector<HTMLButtonElement>(
      '[data-fast-agent-launcher="true"] [data-fast-launcher-row]',
    )
    return Boolean(btn && !btn.disabled)
  })
  await page.keyboard.press('Enter')
  await page.waitForFunction(
    (prev) => (window.__herdrB2UiTest?.launchIntents.length ?? 0) === prev + 1,
    intentsBeforeSlowFast,
  )
  expect(
    await page.evaluate(
      () => window.__herdrB2UiTest?.launchIntents.at(-1)?.worktreeBaseRef,
    ),
  ).toBe('develop-slow')

  // 12c. Home quick-launch: switching to gated `slow-repo` blocks submit while branches load
  await page.evaluate(() =>
    window.__herdrB2UiTest?.holdBranchList('/fixture/slow-repo'),
  )
  await page.getByRole('button', { name: 'Home' }).click()
  const slowHomeProj = page.getByRole('combobox', { name: 'Project' })
  await slowHomeProj.waitFor({ state: 'visible' })
  await slowHomeProj.click()
  await page.getByRole('option', { name: 'Claude Code · Herdr' }).click()
  const slowHomeChip = page.locator('[data-home-worktree-chip]')
  await slowHomeChip.waitFor({ state: 'visible' })
  await slowHomeChip.click()
  const slowHomePopover = page.locator('[data-home-worktree-popover="true"]')
  await slowHomePopover.waitFor({ state: 'visible' })
  await slowHomePopover.getByRole('combobox', { name: 'Workspace' }).click()
  await page.getByRole('option', { name: /slow-repo/ }).click()
  await page.keyboard.press('Escape')
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-home-worktree-chip]')
        ?.getAttribute('data-home-worktree-loading') === 'true',
  )
  const intentsBeforeSlowHome = await page.evaluate(
    () => window.__herdrB2UiTest?.launchIntents.length ?? 0,
  )
  const slowHomeBox = page.getByRole('textbox')
  await slowHomeBox.fill('Wait for slow-repo branches')
  await slowHomeBox.press('Enter')
  await page.waitForTimeout(80)
  expect(
    await page.evaluate(
      () => window.__herdrB2UiTest?.launchIntents.length ?? 0,
    ),
  ).toBe(intentsBeforeSlowHome)
  await page.evaluate(() =>
    window.__herdrB2UiTest?.releaseBranchList('/fixture/slow-repo'),
  )
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-home-worktree-chip]')
        ?.getAttribute('data-home-worktree-loading') === 'false',
  )
  await slowHomeBox.press('Enter')
  await page.waitForFunction(
    (prev) => (window.__herdrB2UiTest?.launchIntents.length ?? 0) === prev + 1,
    intentsBeforeSlowHome,
  )
  expect(
    await page.evaluate(
      () => window.__herdrB2UiTest?.launchIntents.at(-1)?.worktreeBaseRef,
    ),
  ).toBe('develop-slow')

  // 13. Codex P2 #2 regression: sidebar probe queue preserves `MAX_CONCURRENT_PROBES <= 2`,
  //     never duplicates in-flight slow probes across `targetsKey` restarts, and commits settled results.
  const q1 = makeTerminal('t-q1', {
    title: 'Queued Probe 1',
    cwd: '/fixture/worktrees/vela-queued-1',
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.title': 'Queued Probe 1',
    },
    foreground: {
      pid: 501,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/worktrees/vela-queued-1',
    },
  })
  const q2 = makeTerminal('t-q2', {
    title: 'Queued Probe 2',
    cwd: '/fixture/worktrees/vela-queued-2',
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.title': 'Queued Probe 2',
    },
    foreground: {
      pid: 502,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/worktrees/vela-queued-2',
    },
  })
  const q3 = makeTerminal('t-q3', {
    title: 'Queued Probe 3',
    cwd: '/fixture/worktrees/vela-queued-3',
    labels: {
      'herdr.space': 'sp-vela',
      'vela.gui': '1',
      'vela.title': 'Queued Probe 3',
    },
    foreground: {
      pid: 503,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/worktrees/vela-queued-3',
    },
  })
  await page.evaluate(
    ([t1, t2]) => {
      const h = window.__herdrB2UiTest
      if (!h) return
      h.holdInspect('/fixture/worktrees/vela-queued-1')
      h.holdInspect('/fixture/worktrees/vela-queued-2')
      h.holdInspect('/fixture/worktrees/vela-queued-3')
      h.resetInspectStats()
      h.addTestTerminals([t1, t2])
    },
    [q1, q2] as const,
  )
  await page.waitForFunction(
    () => (window.__herdrB2UiTest?.getInspectStats().inFlight ?? 0) === 2,
  )
  // Trigger effect restarts while q1 & q2 are in flight: add q3 AND bump q1 turn.
  await page.evaluate((t3) => {
    const h = window.__herdrB2UiTest
    h?.addTestTerminals([t3])
    h?.bumpTerminalTurn('t-q1')
  }, q3)
  await page.waitForTimeout(60)
  const midStats = await page.evaluate(() => {
    const h = window.__herdrB2UiTest
    const calls = h?.inspectCalls ?? []
    return {
      stats: h?.getInspectStats(),
      q1: calls.filter(
        (c) => c.worktreePath === '/fixture/worktrees/vela-queued-1',
      ).length,
      q2: calls.filter(
        (c) => c.worktreePath === '/fixture/worktrees/vela-queued-2',
      ).length,
      q3: calls.filter(
        (c) => c.worktreePath === '/fixture/worktrees/vela-queued-3',
      ).length,
    }
  })
  expect(midStats.stats?.maxConcurrent).toBe(2)
  expect(midStats.q1).toBe(1)
  expect(midStats.q2).toBe(1)
  expect(midStats.q3).toBe(0)

  // Release q1: its settled result MUST commit to UI (not discarded by effect restart!),
  // and slot frees up for queued work while preserving maxConcurrent === 2.
  await page.evaluate(() =>
    window.__herdrB2UiTest?.releaseInspect('/fixture/worktrees/vela-queued-1'),
  )
  await page
    .locator('[data-herdr-row="t-q1"] [data-sidebar-worktree-state="landed"]')
    .waitFor({ state: 'visible' })
  // Release q2 & q3 and verify every queued workspace renders cleanly with peak concurrency === 2.
  await page.evaluate(() => {
    window.__herdrB2UiTest?.releaseInspect('/fixture/worktrees/vela-queued-2')
    window.__herdrB2UiTest?.releaseInspect('/fixture/worktrees/vela-queued-3')
  })
  await page
    .locator('[data-herdr-row="t-q2"] [data-sidebar-worktree-state="landed"]')
    .waitFor({ state: 'visible' })
  await page
    .locator('[data-herdr-row="t-q3"] [data-sidebar-worktree-state="landed"]')
    .waitFor({ state: 'visible' })
  await page.waitForFunction(
    () =>
      (window.__herdrB2UiTest?.inspectCalls ?? []).filter(
        (c) => c.worktreePath === '/fixture/worktrees/vela-queued-1',
      ).length === 2,
  )
  const finalStats = await page.evaluate(() => {
    const h = window.__herdrB2UiTest
    const calls = h?.inspectCalls ?? []
    return {
      stats: h?.getInspectStats(),
      q1: calls.filter(
        (c) => c.worktreePath === '/fixture/worktrees/vela-queued-1',
      ).length,
      q2: calls.filter(
        (c) => c.worktreePath === '/fixture/worktrees/vela-queued-2',
      ).length,
      q3: calls.filter(
        (c) => c.worktreePath === '/fixture/worktrees/vela-queued-3',
      ).length,
    }
  })
  expect(finalStats.stats?.maxConcurrent).toBe(2)
  expect(finalStats.q1).toBe(2)
  expect(finalStats.q2).toBe(1)
  expect(finalStats.q3).toBe(1)
}, 50_000)
