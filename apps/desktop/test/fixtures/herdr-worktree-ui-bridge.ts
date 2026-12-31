import type {
  ContextMenuItem,
  DesktopBridge,
  SettingsState,
} from '../../src/shared/bridge.ts'
import type {
  HerdrLaunchAgentIntent,
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../src/shared/herdr.ts'
import type {
  HerdrRemoveWorktreeInput,
  HerdrWorktreeInspection,
} from '../../src/shared/herdr-worktree.ts'
import { initialSettings } from '../renderer-test-harness.ts'
import { makeTerminal as makeBaseTerminal } from '../support/fixtures.ts'

export function makeWorktreeTerminal(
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

export type B2UiHarness = {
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

export interface WorktreeUiBridgeSeed {
  initialSettings: SettingsState
  snapshotArg: HerdrSnapshot
  transcriptsArg: Record<string, HerdrTranscriptState>
}

export function createWorktreeUiSeed(): WorktreeUiBridgeSeed {
  const makeTerminal = makeWorktreeTerminal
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

  return {
    initialSettings,
    snapshotArg: herdrSnapshot,
    transcriptsArg: transcripts,
  }
}

export const installWorktreeUiBridge = ({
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
    listDrivers: async () => [{ id: 'vela', label: 'Vela', available: true }],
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
}
