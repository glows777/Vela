import type { SettingsState } from '../../src/shared/bridge.ts'
import type {
  HerdrWorktreeInspection,
  HerdrWorktreePrStatus,
} from '../../src/shared/herdr-worktree.ts'
import {
  PROJECT_LABEL_KEY,
  type ProjectRecord,
} from '../../src/shared/projects.ts'
import type { WorkspaceGitStatus } from '../../src/shared/workspace-inspector.ts'
import { makeProject, makeTerminal } from '../support/fixtures.ts'

function makeCleanWorktreeInspection(
  slug: string,
  repoPath: string,
  overrides?: Partial<HerdrWorktreeInspection>,
): HerdrWorktreeInspection {
  const zeroCounts = {
    dirty: false,
    dirtyCount: 0,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    unpushedCount: 0,
    aheadOfDefaultCount: 0,
  }
  const landedState: HerdrWorktreeInspection['landedState'] = {
    landed: true,
    reason: 'ancestor',
    headSha: 'abc1234',
    baseRef: 'main',
    baseSha: 'abc1234',
    cached: false,
  }
  return {
    machine: null,
    isGitRepo: true,
    isWorktree: true,
    repoRoot: repoPath,
    worktreePath: `/fixture/wt/${slug}/th-1`,
    branchName: 'feat/th-1',
    detached: false,
    defaultBranch: 'main',
    headSha: 'abc1234',
    dirtyFiles: [],
    warnings: [],
    landed: true,
    landedState,
    safeToRemove: true,
    ...zeroCounts,
    ...overrides,
  }
}

export function buildProjectsE2EInitArgs(opts: {
  settingsArg: SettingsState
  nowMs: number
  slug: string
  name: string
  goal: string
  repoPath: string
  repoId?: string
  p2pEnabled?: boolean
  defaultThread?: ProjectRecord['engineDefaults']['defaultThread']
  terminalCwd?: string
  dirtyInspection?: Partial<HerdrWorktreeInspection>
  prStatus?: HerdrWorktreePrStatus
  gitStatus?: WorkspaceGitStatus
}) {
  const { settingsArg, nowMs, slug, name, goal, repoPath } = opts
  const termCwd = opts.terminalCwd ?? repoPath
  const baseProject = makeProject(slug, name, {
    id: `proj-${slug}`,
    goal,
    repos: [
      {
        id: opts.repoId ?? 'r-1',
        path: repoPath,
        machine: null,
        defaultBranch: 'main',
      },
    ],
    engineDefaults: {
      coordinator: { engine: 'claude', model: 'sonnet-4' },
      defaultThread: opts.defaultThread ?? {
        engine: 'codex',
        model: 'gpt-5.4',
      },
    },
    p2pEnabled: opts.p2pEnabled ?? false,
    createdAt: nowMs - 60_000,
    updatedAt: nowMs - 60_000,
  })
  const baseTerminal = makeTerminal('base', {
    engine: 'claude',
    name: 'base',
    title: 'base',
    labels: { 'herdr.space': 'sp-1', 'vela.gui': '1' },
    argv: ['claude'],
    cwd: termCwd,
    created_ms: nowMs - 30_000,
    pid: 100,
    rows: 36,
    status: { state: 'idle', app: 'claude' },
    status_ms: nowMs - 5_000,
    foreground: { pid: 101, name: 'claude', argv: ['claude'], cwd: termCwd },
    identity: 'id-base',
  })
  const dirtyInspection = makeCleanWorktreeInspection(
    slug,
    repoPath,
    opts.dirtyInspection,
  )
  return {
    settingsArg,
    nowMs,
    projLabelKey: PROJECT_LABEL_KEY,
    baseProject,
    baseTerminal,
    dirtyInspection,
    prStatus:
      opts.prStatus ??
      ({
        available: false,
        branch: null,
        pr: null,
        checkedAtMs: nowMs,
      } satisfies HerdrWorktreePrStatus),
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
      } satisfies WorkspaceGitStatus),
  }
}
