import type { Message, SettingsState } from '../../src/shared/bridge.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../../src/shared/herdr.ts'
import type {
  HerdrWorktreeInspection,
  HerdrWorktreePrStatus,
} from '../../src/shared/herdr-worktree.ts'
import {
  type LibraryNode,
  type P2PApprovalRequest,
  type P2PGrant,
  PROJECT_LABEL_KEY,
  type ProjectMemoryEntry,
  type ProjectRecord,
  type ProjectRoutine,
  type ProjectThreadRef,
} from '../../src/shared/projects.ts'
import type { WorkspaceGitStatus } from '../../src/shared/workspace-inspector.ts'
import { initialSettings } from '../renderer-test-harness.ts'
import { makeProject, makeTerminal } from '../support/fixtures.ts'

/** Builds the canonical base `HerdrTerminal` used across Projects Electron E2E bridges. */
export function makeBaseE2ETerminal(
  nowMs: number,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  const engine = overrides.engine ?? 'claude'
  const cwd = overrides.cwd ?? '/Users/dev/codes/Vela'
  return makeTerminal('base', {
    engine,
    name: 'base',
    title: 'base',
    labels: { 'herdr.space': 'sp-1', 'vela.gui': '1' },
    argv: [engine ?? 'claude'],
    cwd,
    created_ms: nowMs - 60_000,
    pid: 100,
    rows: 36,
    status: { state: 'idle', app: engine ?? 'claude' },
    status_ms: nowMs - 5_000,
    foreground: {
      pid: 101,
      name: engine ?? 'claude',
      argv: [engine ?? 'claude'],
      cwd,
    },
    identity: 'id-base',
    ...overrides,
  })
}

/** Builds a canonical `HerdrWorktreeInspection` for Projects Electron E2E bridges. */
export function makeE2EWorktreeInspection(
  overrides: Partial<HerdrWorktreeInspection> = {},
): HerdrWorktreeInspection {
  const dirty = overrides.dirty ?? false
  const landed = overrides.landed ?? false
  return {
    machine: null,
    isGitRepo: true,
    isWorktree: true,
    repoRoot: '/Users/dev/codes/Vela',
    worktreePath: '/fixture/wt/vela-core/th-1',
    branchName: 'feat/th-1',
    detached: false,
    defaultBranch: 'main',
    headSha: 'abc1234',
    dirty,
    dirtyCount: dirty ? 2 : 0,
    stagedCount: dirty ? 1 : 0,
    unstagedCount: dirty ? 1 : 0,
    untrackedCount: 0,
    dirtyFiles: dirty ? ['src/auth.ts', 'src/policy.ts'] : [],
    unpushedCount: dirty ? 1 : 0,
    aheadOfDefaultCount: dirty ? 1 : 0,
    landed,
    landedState: {
      landed,
      reason: landed ? 'ancestor' : dirty ? 'dirty' : 'unmerged',
      headSha: 'abc1234',
      baseRef: 'main',
      baseSha: landed ? 'abc1234' : 'def5678',
      cached: false,
    },
    safeToRemove: !dirty,
    warnings: [],
    ...overrides,
  }
}

/** Builds typed arguments for `installProjectsE2EBridge` without repeating 90-line fixture literals. */
export function buildProjectsE2EInitArgs(
  nowMs: number,
  opts: {
    settingsArg?: SettingsState
    locale?: 'en' | 'zh-Hans'
    project?: Partial<ProjectRecord>
    terminal?: Partial<HerdrTerminal>
    dirtyInspection?: Partial<HerdrWorktreeInspection>
    prStatus?: HerdrWorktreePrStatus
    gitStatus?: WorkspaceGitStatus
  } = {},
) {
  return {
    settingsArg:
      opts.settingsArg ??
      (opts.locale
        ? { ...initialSettings, locale: opts.locale }
        : initialSettings),
    nowMs,
    projLabelKey: PROJECT_LABEL_KEY,
    baseProject: makeProject({
      id: 'proj-vela-core',
      slug: 'vela-core',
      name: 'Vela Core',
      createdAt: nowMs - 300_000,
      updatedAt: nowMs - 60_000,
      ...opts.project,
    }),
    baseTerminal: makeBaseE2ETerminal(nowMs, opts.terminal),
    dirtyInspection: makeE2EWorktreeInspection(opts.dirtyInspection),
    prStatus: opts.prStatus ?? {
      available: false,
      branch: null,
      pr: null,
      checkedAtMs: nowMs,
      cached: false,
    },
    gitStatus:
      opts.gitStatus ??
      ({
        isRepo: true,
        branch: 'main',
        ahead: 0,
        behind: 0,
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
      } as WorkspaceGitStatus),
  }
}

export type E3FixtureSeed = {
  settingsArg: SettingsState
  nowMs: number
  projects: ProjectRecord[]
  threads: ProjectThreadRef[]
  p2pGrants: P2PGrant[]
  pendingP2P: P2PApprovalRequest[]
  libraryNodes: LibraryNode[]
  fileContents: Array<[string, string]>
  routines: ProjectRoutine[]
  accountMemory: ProjectMemoryEntry[]
  projectMemory: ProjectMemoryEntry[]
  herdrSnap: HerdrSnapshot
  baseTerminal: HerdrTerminal
  transcripts: Array<[string, Message[]]>
  dirtyInspection: HerdrWorktreeInspection
  prStatus: HerdrWorktreePrStatus
}

export function createE3FixtureSeed({
  settingsArg,
  nowMs,
  projLabelKey,
}: {
  settingsArg: SettingsState
  nowMs: number
  projLabelKey: string
}): E3FixtureSeed {
  const baseTerminal = makeBaseE2ETerminal(nowMs, {
    labels: {},
    cwd: '/fixture/vela',
    created_ms: nowMs - 30_000,
  })

  const makeTerm = (
    address: string,
    overrides: Partial<HerdrTerminal> = {},
  ): HerdrTerminal => ({
    ...structuredClone(baseTerminal),
    address,
    name: address,
    title: address,
    identity: `id-${address}`,
    ...overrides,
  })

  const project = makeProject({
    id: 'proj-vela-core',
    slug: 'vela-core',
    name: 'Vela Core',
    goal: 'Ship Projects v2 end to end',
    repos: [
      {
        id: 'repo-1',
        path: '/fixture/vela',
        machine: null,
        defaultBranch: 'main',
      },
    ],
    worktreeSetupScript: '.vela/worktree-setup.sh',
    mainTerminalAddress: 'local/proj-vela-core-main',
    createdAt: nowMs - 120_000,
    updatedAt: nowMs - 60_000,
  })

  const peerProject: ProjectRecord = {
    ...structuredClone(project),
    id: 'proj-vela-website',
    slug: 'vela-website',
    name: 'Vela Website',
    goal: 'Keep docs synced',
    repos: [
      {
        id: 'repo-web',
        path: '/fixture/vela-website',
        machine: null,
        defaultBranch: 'main',
      },
    ],
    mainTerminalAddress: null,
  }

  return {
    settingsArg,
    nowMs,
    baseTerminal,
    projects: [project, peerProject],
    threads: [
      {
        id: 'th-1',
        projectSlug: 'vela-core',
        title: 'Auth Refactor',
        terminalAddress: 'local/proj-vela-core-th-1',
        machine: null,
        engine: 'codex',
        status: 'waiting_human',
        pinned: false,
        branch: 'feat/auth-refactor',
        worktreePath: '/fixture/wt/vela-core/th-1',
        createdAt: nowMs - 30_000,
        updatedAt: nowMs - 10_000,
      },
      {
        id: 'th-2',
        projectSlug: 'vela-core',
        title: 'Build Library UI',
        terminalAddress: 'local/proj-vela-core-th-2',
        machine: null,
        engine: 'claude',
        status: 'working',
        pinned: false,
        branch: 'feat/library-ui',
        worktreePath: '/fixture/wt/vela-core/th-2',
        createdAt: nowMs - 25_000,
        updatedAt: nowMs - 5_000,
      },
    ],
    p2pGrants: [
      {
        key: 'vela-core:vela-website',
        projects: ['vela-core', 'vela-website'],
        grantedAt: nowMs - 50_000,
        grantedBy: 'user',
      },
    ],
    pendingP2P: [
      {
        id: 'p2p-home-1',
        fromProjectSlug: 'vela-core',
        toProjectSlug: 'vela-website',
        mode: 'ask',
        body: 'Publish Projects v2 changelog?',
        status: 'pending',
        createdAt: nowMs - 15_000,
      },
    ],
    libraryNodes: [
      {
        path: 'Artifacts',
        name: 'Artifacts',
        kind: 'directory',
        sizeBytes: 0,
        updatedAt: nowMs - 20_000,
        readOnly: false,
        children: [
          {
            path: 'Artifacts/auth-review.md',
            name: 'auth-review.md',
            kind: 'file',
            fileCategory: 'markdown',
            sizeBytes: 1536,
            updatedAt: nowMs - 12_000,
            readOnly: false,
            sourceThreadId: 'th-1',
          },
        ],
      },
      {
        path: '@linked/design-kit',
        name: 'design-kit',
        kind: 'linked_folder',
        sizeBytes: 0,
        updatedAt: nowMs - 40_000,
        readOnly: true,
        linkedFolderId: 'design-kit',
        linkedHostPath: '/fixture/design-kit',
        children: [
          {
            path: '@linked/design-kit/tokens.json',
            name: 'tokens.json',
            kind: 'file',
            fileCategory: 'json',
            sizeBytes: 420,
            updatedAt: nowMs - 40_000,
            readOnly: true,
            linkedFolderId: 'design-kit',
          },
        ],
      },
      {
        path: 'projects-v2.md',
        name: 'projects-v2.md',
        kind: 'file',
        fileCategory: 'markdown',
        sizeBytes: 2400,
        updatedAt: nowMs - 18_000,
        readOnly: false,
      },
    ],
    fileContents: [
      [
        'Artifacts/auth-review.md',
        '# Auth Review\n\nAll token rotation invariants verified cleanly.\n',
      ],
      ['@linked/design-kit/tokens.json', '{"paper": "#fcfbfa"}\n'],
      ['projects-v2.md', '# Projects v2 Spec\n\nSingle-core architecture.\n'],
    ],
    routines: [
      {
        id: 'rt-cron-1',
        name: 'Nightly audit',
        prompt: 'Check CI status and summarize regressions.',
        enabled: true,
        trigger: { kind: 'cron', expression: '0 9 * * 1-5' },
        lastRunAt: nowMs - 3_600_000,
        lastRunStatus: 'no_output',
        createdAt: nowMs - 86_400_000,
        updatedAt: nowMs - 3_600_000,
      },
    ],
    accountMemory: [
      {
        layer: 'account',
        filename: 'style.md',
        name: 'Code style',
        description: 'Keep modules small',
        type: 'feedback',
        content: 'Prefer <= 800 lines per file.',
        filePath: '/fixture/home/.vela/memory/style.md',
        lastWriteAt: nowMs - 45_000,
      },
    ],
    projectMemory: [
      {
        layer: 'project',
        projectSlug: 'vela-core',
        filename: 'architecture.md',
        name: 'Architecture notes',
        description: 'Single-core runtime',
        type: 'project',
        content: 'Use ProjectRuntime + HerdrRuntime.',
        filePath:
          '/fixture/home/.vela/projects/vela-core/memory/architecture.md',
        lastWriteAt: nowMs - 25_000,
      },
    ],
    herdrSnap: {
      connection: 'connected',
      socketPath: '/tmp/herdr-e3.sock',
      version: '0.1.24',
      coreName: 'local',
      features: ['automatic_input'],
      terminals: [
        makeTerm('local/proj-vela-core-main', {
          engine: 'claude',
          title: 'Vela Core Main',
          labels: { 'herdr.space': 'sp-1', [projLabelKey]: 'vela-core' },
          status: { state: 'idle', app: 'claude' },
        }),
        makeTerm('local/proj-vela-core-th-1', {
          engine: 'codex',
          title: 'Auth Refactor',
          labels: { 'herdr.space': 'sp-1', [projLabelKey]: 'vela-core' },
          status: {
            state: 'blocked',
            app: 'codex',
            msg: 'Approve schema diff',
          },
        }),
        makeTerm('local/proj-vela-core-th-2', {
          engine: 'claude',
          title: 'Build Library UI',
          labels: { 'herdr.space': 'sp-1', [projLabelKey]: 'vela-core' },
          status: { state: 'working', app: 'claude', msg: 'Editing tree rows' },
        }),
        makeTerm('standalone-blocked', {
          engine: 'codex',
          title: 'Standalone Codex',
          labels: { 'herdr.space': 'sp-1', 'vela.gui': '1' },
          status: {
            state: 'blocked',
            app: 'codex',
            msg: 'Confirm standalone run',
          },
        }),
      ],
      machines: [
        {
          name: 'buildbox',
          host: 'buildbox.internal',
          state: 'connected',
          version: '0.1.24',
        } as HerdrSnapshot['machines'][number],
      ],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    },
    transcripts: [
      [
        'local/proj-vela-core-th-1',
        [
          {
            id: 'th-1-a1',
            sessionId: 'local/proj-vela-core-th-1',
            role: 'assistant',
            text: 'Wrote Artifacts/auth-review.md for your review.',
            createdAt: new Date(nowMs - 10_000).toISOString(),
          },
        ],
      ],
    ],
    dirtyInspection: makeE2EWorktreeInspection({
      repoRoot: '/fixture/vela',
      branchName: 'feat/auth-refactor',
      dirty: true,
      dirtyCount: 1,
      stagedCount: 0,
      unstagedCount: 1,
      dirtyFiles: ['src/auth.ts'],
    }),
    prStatus: {
      available: false,
      branch: 'feat/auth-refactor',
      pr: null,
      checkedAtMs: nowMs,
      cached: false,
    },
  }
}
