import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { $ } from 'bun'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import type { Project, Session } from '../src/shared/bridge.ts'
import type {
  WorkspaceCommitDetail,
  WorkspaceCommitLog,
  WorkspaceDiffPatch,
  WorkspaceDirListing,
  WorkspaceFilePreview,
  WorkspaceGitStatus,
  WorkspaceInspectorTarget,
} from '../src/shared/workspace-inspector.ts'
import type { SessionDiff, SessionDiffOptions } from '../src/shared/worktree.ts'

interface CallLog {
  gitStatus: WorkspaceInspectorTarget[]
  gitDiff: Array<{ target: WorkspaceInspectorTarget; path: string }>
  commit: Array<{ target: WorkspaceInspectorTarget; message: string }>
  gitLog: WorkspaceInspectorTarget[]
  gitCommitDetail: Array<{ target: WorkspaceInspectorTarget; sha: string }>
  listDir: Array<{ target: WorkspaceInspectorTarget; dir?: string }>
  readFile: Array<{ target: WorkspaceInspectorTarget; path: string }>
  sessionDiff: Array<{ sessionId: string; options?: SessionDiffOptions }>
}

interface MountConfig {
  session: Session
  project?: Project
  initialTab?: 'Overview' | 'Changes' | 'Commits' | 'Files' | 'Branch Tree'
  withBranches?: boolean
  withSessionView?: boolean
  savedWidth?: number | null
  sidebarCollapsed?: boolean
  isMac?: boolean
}

interface HarnessFixtures {
  status: WorkspaceGitStatus
  diffs: Record<string, WorkspaceDiffPatch>
  branchDiff: SessionDiff
  branchPatches: Record<string, WorkspaceDiffPatch>
  commitLog: WorkspaceCommitLog
  commitDetails: Record<string, WorkspaceCommitDetail>
  commitDiffs: Record<string, WorkspaceDiffPatch>
  dirs: Record<string, WorkspaceDirListing>
  files: Record<string, WorkspaceFilePreview>
}

declare global {
  interface Window {
    __setSessionInspectorFixtures?: (fixtures: HarnessFixtures) => void
    __getSessionInspectorCalls?: () => CallLog
    __mountSessionInspector?: (config: MountConfig) => void
  }
}

function makePatch(path: string, text: string): WorkspaceDiffPatch {
  return { path, text, binary: false, truncated: false }
}

function makePreview(path: string, content: string): WorkspaceFilePreview {
  return {
    path,
    content,
    size: content.length,
    binary: false,
    truncated: false,
    lineCount: content.split('\n').length - 1,
  }
}

function makeFixtures(): HarnessFixtures {
  const initialCommit = {
    sha: 'aaa1111222233334444',
    shortSha: 'aaa1111',
    subject: 'Initial inspector wiring',
    author: 'Liam',
    relativeTime: '5m ago',
    unpushed: false,
  }
  const newCommit = {
    sha: 'newcommit9999888877',
    shortSha: 'newcomm',
    subject: 'feat: commit from inspector',
    author: 'Liam',
    relativeTime: 'just now',
    unpushed: true,
  }
  return {
    status: {
      isRepo: true,
      branch: 'feat/projects-inspector',
      ahead: 1,
      behind: 0,
      files: [
        {
          path: 'src/app.ts',
          status: 'M',
          staged: true,
          additions: 3,
          deletions: 1,
          binary: false,
        },
        {
          path: 'src/helper.ts',
          status: 'M',
          staged: false,
          additions: 2,
          deletions: 0,
          binary: false,
        },
      ],
      totalAdditions: 5,
      totalDeletions: 1,
    },
    diffs: {
      'staged:src/app.ts': makePatch(
        'src/app.ts',
        '@@ -1,2 +1,3 @@\n const a = 1\n-const b = 2\n+const b = 3',
      ),
      'working:src/helper.ts': makePatch(
        'src/helper.ts',
        '@@ -1,1 +1,2 @@\n export const ok = true\n+export const added = 1',
      ),
    },
    branchDiff: {
      files: [
        {
          path: 'src/worktree.ts',
          untracked: false,
          additions: 4,
          deletions: 1,
          binary: false,
        },
      ],
    },
    branchPatches: {
      'src/worktree.ts': makePatch(
        'src/worktree.ts',
        '@@ -1,1 +1,2 @@\n const wt = 1\n+const wtBranch = 2',
      ),
    },
    commitLog: {
      isRepo: true,
      branch: 'feat/projects-inspector',
      ahead: 1,
      behind: 0,
      commits: [initialCommit],
    },
    commitDetails: {
      [initialCommit.sha]: {
        commit: initialCommit,
        files: [
          {
            path: 'src/app.ts',
            status: 'M',
            additions: 3,
            deletions: 1,
            binary: false,
          },
        ],
      },
      [newCommit.sha]: {
        commit: newCommit,
        files: [
          {
            path: 'src/helper.ts',
            status: 'M',
            additions: 2,
            deletions: 0,
            binary: false,
          },
        ],
      },
    },
    commitDiffs: {
      [`${initialCommit.sha}:src/app.ts`]: makePatch(
        'src/app.ts',
        '@@ -1,1 +1,2 @@\n const a = 1\n+const committed = 1',
      ),
      [`${newCommit.sha}:src/helper.ts`]: makePatch(
        'src/helper.ts',
        '@@ -1,1 +1,2 @@\n export const ok = true\n+export const shipped = 2',
      ),
    },
    dirs: {
      '': {
        rootName: 'vela-project',
        dir: '',
        truncated: false,
        entries: [{ name: 'src', path: 'src', kind: 'dir' }],
      },
      src: {
        rootName: 'vela-project',
        dir: 'src',
        truncated: false,
        entries: [
          { name: 'app.ts', path: 'src/app.ts', kind: 'file', size: 120 },
          { name: 'helper.ts', path: 'src/helper.ts', kind: 'file', size: 80 },
        ],
      },
    },
    files: {
      'src/app.ts': makePreview('src/app.ts', 'export const appReady = true\n'),
      'src/helper.ts': makePreview(
        'src/helper.ts',
        'export const helperReady = true\n',
      ),
    },
  }
}

function makeLocalSession(overrides: Partial<Session> = {}): Session {
  return {
    channel: 'local',
    sessionId: 'sess-local-1',
    chatKind: 'direct',
    chatId: null,
    projectId: 'proj-1',
    isHub: true,
    workspaceCwd: '/fixture/repo',
    task: 'Local Session',
    state: 'idle',
    requester: { id: 'owner', name: 'You' },
    updatedAt: '2026-12-19T03:00:00.000Z',
    ...overrides,
  }
}

const LOCAL_PROJECT: Project = {
  channel: 'local',
  id: 'proj-1',
  name: 'Vela',
  cwd: '/fixture/repo',
  hubSessionId: 'sess-local-1',
}

let scratch = ''
let app: ElectronApplication | undefined
let page: Page

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'vela-session-inspector-test-'))
  const desktopRoot = resolve(import.meta.dir, '..')
  const rendererDir = join(desktopRoot, 'src/renderer')
  const entryTsx = join(scratch, 'harness.tsx')

  await Bun.write(
    entryTsx,
    `
import { useState } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import ${JSON.stringify(join(desktopRoot, 'src/styles/base.css'))}
import { discardComposerDraft } from ${JSON.stringify(join(rendererDir, 'components/composer-drafts.ts'))}
import { resetInspectorStateStoreForTest } from ${JSON.stringify(join(rendererDir, 'inspector/inspector-state-store.ts'))}
import { InspectorNavigation } from ${JSON.stringify(join(rendererDir, 'session/inspector-navigation.ts'))}
import { SessionInspector } from ${JSON.stringify(join(rendererDir, 'session/session-inspector.tsx'))}
import { SessionView } from ${JSON.stringify(join(rendererDir, 'session/session-view.tsx'))}

const rootEl = document.getElementById('root')!
const root = createRoot(rootEl)

function createCalls() {
  return {
    gitStatus: [],
    gitDiff: [],
    commit: [],
    gitLog: [],
    gitCommitDetail: [],
    listDir: [],
    readFile: [],
    sessionDiff: [],
  }
}

let fixtures = null
let calls = createCalls()
let mountSeq = 0

window.__setSessionInspectorFixtures = (next) => {
  fixtures = structuredClone(next)
  calls = createCalls()
}
window.__getSessionInspectorCalls = () => calls

window.__sessionInspectorBridge = {
  inspectSession: async (sessionId) => ({
    sessionId,
    cwd: '/fixture/repo',
    modelLabel: 'claude-sonnet',
    thinkingLevel: 'medium',
    availableThinkingLevels: ['off', 'low', 'medium', 'high'],
    usage: { tokens: 1000, contextWindow: 100000, percent: 1, costTotal: 0.01 },
    activeTools: ['read', 'edit'],
    skills: [],
    promptTemplates: [],
    commands: [],
    extensions: [],
    hooks: { pre: [], post: [] },
    runningJobs: [],
    trusted: true,
  }),
  messages: async () => ({ messages: [] }),
  listDrivers: async () => [{ id: 'vela', available: true }],
  driverModels: async () => ({ models: [], thinkingLevels: [] }),
  copyMessageCode: async () => {},
  sessionDiff: async (sessionId, options) => {
    calls.sessionDiff.push({ sessionId, options })
    if (options?.path) {
      return {
        files: fixtures.branchDiff.files,
        patch: fixtures.branchPatches[options.path] ?? {
          path: options.path,
          text: '@@ -1,1 +1,2 @@\\n base\\n+docker-fallback-line',
          binary: false,
          truncated: false,
        },
      }
    }
    return structuredClone(fixtures.branchDiff)
  },
  workspaceInspector: {
    gitStatus: async (target) => {
      calls.gitStatus.push(target)
      return structuredClone(fixtures.status)
    },
    gitDiff: async (target, options) => {
      calls.gitDiff.push({ target, path: options.path })
      const key = (options.staged ? 'staged:' : 'working:') + options.path
      return structuredClone(
        fixtures.diffs[key] ?? { path: options.path, text: '', binary: false, truncated: false },
      )
    },
    stage: async (_target, paths) => {
      const set = paths === 'all' ? null : new Set(paths)
      fixtures.status.files = fixtures.status.files.map((f) =>
        !f.staged && (!set || set.has(f.path)) ? { ...f, staged: true } : f,
      )
      return structuredClone(fixtures.status)
    },
    unstage: async (_target, paths) => {
      const set = paths === 'all' ? null : new Set(paths)
      fixtures.status.files = fixtures.status.files.map((f) =>
        f.staged && (!set || set.has(f.path)) ? { ...f, staged: false } : f,
      )
      return structuredClone(fixtures.status)
    },
    discard: async () => structuredClone(fixtures.status),
    commit: async (target, message) => {
      calls.commit.push({ target, message })
      fixtures.status.files = []
      const created = fixtures.commitDetails.newcommit9999888877.commit
      created.subject = message
      fixtures.commitLog.commits = [structuredClone(created), ...fixtures.commitLog.commits]
      fixtures.commitLog.ahead += 1
      return { sha: created.sha, status: structuredClone(fixtures.status) }
    },
    push: async () => ({ summary: 'Pushed' }),
    gitLog: async (target) => {
      calls.gitLog.push(target)
      return structuredClone(fixtures.commitLog)
    },
    gitCommitDetail: async (target, sha) => {
      calls.gitCommitDetail.push({ target, sha })
      return structuredClone(fixtures.commitDetails[sha])
    },
    gitCommitDiff: async (_target, sha, path) =>
      structuredClone(
        fixtures.commitDiffs[sha + ':' + path] ?? {
          path,
          text: '',
          binary: false,
          truncated: false,
        },
      ),
    listDir: async (target, dir) => {
      calls.listDir.push({ target, dir })
      return structuredClone(
        fixtures.dirs[dir ?? ''] ?? {
          rootName: 'vela-project',
          dir: dir ?? '',
          entries: [],
          truncated: false,
        },
      )
    },
    searchFiles: async () => ({ rootName: 'vela-project', entries: [], truncated: false }),
    readFile: async (target, path) => {
      calls.readFile.push({ target, path })
      return structuredClone(fixtures.files[path])
    },
  },
}

function Harness({ config }) {
  const [tab, select] = useState(config.initialTab ?? 'Overview')
  const snapshot = {
    projects: config.project ? [config.project] : [],
    sessions: { [config.session.sessionId]: config.session },
    messages: {},
    hidden: {},
    streams: {},
    failures: {},
    earlier: {},
    status: {},
    progress: {},
    connections: { local: { connected: true } },
    channels: [{ name: 'local', description: 'Local' }],
    settings: { homeDir: '/Users/test', theme: 'light', chatTextSize: 'default' },
    error: '',
  }
  const branches = config.withBranches
    ? { blocked: false, refresh: async () => {}, info: undefined, error: undefined }
    : undefined

  return (
    <InspectorNavigation.Provider
      value={{
        tab,
        select,
        openArtifacts: () => select('Artifacts'),
        openChanges: () => select('Changes'),
        openTree: () => select('Branch Tree'),
      }}
    >
      <div style={{ position: 'relative', display: 'flex', width: '100vw', height: '100vh' }}>
        {config.withSessionView ? (
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            <SessionView
              snapshot={snapshot}
              place="project:proj-1"
              session={config.session}
              project={config.project}
              hideTopbar
            />
          </div>
        ) : (
          <div style={{ flex: 1 }} />
        )}
        <SessionInspector
          snapshot={snapshot}
          session={config.session}
          project={config.project}
          branches={branches}
          sidebarCollapsed={Boolean(config.sidebarCollapsed)}
          isMac={Boolean(config.isMac)}
          onClose={() => {}}
        />
      </div>
    </InspectorNavigation.Provider>
  )
}

window.__mountSessionInspector = (config) => {
  mountSeq += 1
  discardComposerDraft('session:' + config.session.sessionId)
  resetInspectorStateStoreForTest()
  if (config.savedWidth === null || config.savedWidth === undefined) {
    localStorage.removeItem('vela:inspector-width')
  } else {
    localStorage.setItem('vela:inspector-width', String(config.savedWidth))
  }
  flushSync(() => {
    root.render(<Harness key={String(mountSeq)} config={config} />)
  })
}
`,
  )

  await symlink(
    join(desktopRoot, 'node_modules'),
    join(scratch, 'node_modules'),
  )
  await $`bunx --no-install vite build --config vite.test-renderer.config.mjs --outDir ${scratch} --mode development --logLevel error`
    .cwd(desktopRoot)
    .env({
      ...process.env,
      VELA_TEST_ENTRY: entryTsx,
      VELA_TEST_NAME: 'harness',
    })
    .quiet()

  await Bun.write(
    join(scratch, 'index.html'),
    `<!doctype html>
<html>
<head><meta charset="utf-8"><link rel="stylesheet" href="./harness.css"><style>html,body,#root{height:100vh;width:100vw;margin:0;padding:0;display:flex;flex-direction:column;}</style></head>
<body>
<div id="root"></div>
<script>
window.vela = new Proxy({}, {
  get(_target, prop) {
    if (prop === 'workspaceInspector') {
      return new Proxy({}, {
        get(_t, method) {
          return (...args) => window.__sessionInspectorBridge.workspaceInspector[method](...args)
        },
      })
    }
    return (...args) => window.__sessionInspectorBridge[prop](...args)
  },
})
</script>
<script defer src="./harness.js"></script>
</body>
</html>`,
  )

  const electronMain = join(scratch, 'electron.cjs')
  await Bun.write(
    electronMain,
    `const { app, BrowserWindow } = require('electron')
app.whenReady().then(() => {
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 800,
    webPreferences: { backgroundThrottling: false, nodeIntegration: false, contextIsolation: false },
  })
  return win.loadURL('about:blank')
})`,
  )

  app = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron'),
    env: {
      HOME: scratch,
      TMPDIR: scratch,
      VELA_OFFLINE: '1',
      PATH: process.env.PATH,
    },
    args: [
      ...(process.platform === 'linux' ? ['--ozone-platform=headless'] : []),
      `--user-data-dir=${join(scratch, 'profile')}`,
      electronMain,
    ],
  })
  page = await app.firstWindow()
  page.setDefaultTimeout(8_000)
  await page.goto(pathToFileURL(join(scratch, 'index.html')).href)
  await page.waitForFunction(
    () => typeof window.__mountSessionInspector === 'function',
  )
}, 40_000)

afterAll(async () => {
  try {
    await app?.close()
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true })
  }
}, 15_000)

beforeEach(async () => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.evaluate((fixtures) => {
    window.__setSessionInspectorFixtures?.(fixtures)
  }, makeFixtures())
})

test('local workspace renders Changes, Commits, Files, Branch Tree tabs with cross-panel jumps and @ Mention composer focus', async () => {
  const session = makeLocalSession({ worktreeId: 'wt-1' })
  await page.evaluate(
    ({ session, project }) => {
      window.__mountSessionInspector?.({
        session,
        project,
        withBranches: true,
        withSessionView: true,
      })
    },
    { session, project: LOCAL_PROJECT },
  )

  const inspector = page.getByRole('complementary', { name: 'Inspector' })
  const tabs = inspector.getByRole('tab')
  await expect(tabs.allTextContents()).resolves.toEqual([
    'Overview',
    'Artifacts',
    'Changes',
    'Commits',
    'Files',
    'Branch Tree',
  ])

  // Changes tab uses shared ChangePanel with worktree Branch toggle
  await inspector.getByRole('tab', { name: 'Changes', exact: true }).click()
  await inspector.getByText('Staged Changes (1)').waitFor()
  await inspector.getByText('+const b = 3').waitFor()

  // Switch to Branch diff scope and verify sessionDiff bridge call
  await inspector.getByText('Branch', { exact: true }).click()
  await inspector.getByText('+const wtBranch = 2').waitFor()
  let calls = await page.evaluate(() => window.__getSessionInspectorCalls?.())
  expect(calls?.sessionDiff.some((c) => c.options?.scope === 'branch')).toBe(
    true,
  )

  // Return to Working scope and jump from Changes -> Files via Open file
  await inspector.getByText('Working', { exact: true }).click()
  await inspector.getByText('+const b = 3').waitFor()
  await inspector.getByRole('button', { name: 'Open file' }).click()

  // Files tab is now active with src/app.ts previewed, dirty badge populated, and View diff visible
  await inspector.getByText('appReady').waitFor()
  expect(
    await inspector
      .getByRole('tab', { name: 'Files', exact: true })
      .getAttribute('aria-selected'),
  ).toBe('true')
  await inspector.getByRole('button', { name: 'View diff' }).waitFor()

  // Expand then @ Mention should append `@src/app.ts `, focus Composer, and restore split
  await inspector.getByRole('button', { name: 'Expand inspector' }).click()
  expect(await inspector.getAttribute('data-inspector-maximized')).toBe('true')
  await inspector.getByRole('button', { name: '@ Mention' }).click()
  expect(await inspector.getAttribute('data-inspector-maximized')).toBeNull()
  const composer = page.locator(
    `textarea[data-draft="session:${session.sessionId}"]`,
  )
  expect(await composer.inputValue()).toBe('@src/app.ts ')
  const focused = await composer.evaluate((el) => document.activeElement === el)
  expect(focused).toBe(true)

  // View diff jumps from Files -> Changes
  await inspector.getByRole('button', { name: 'View diff' }).click()
  await inspector.getByText('Staged Changes (1)').waitFor()
  expect(
    await inspector
      .getByRole('tab', { name: 'Changes', exact: true })
      .getAttribute('aria-selected'),
  ).toBe('true')

  // Committing jumps from Changes -> Commits at the new SHA and bumps revision
  await inspector
    .getByRole('textbox', { name: 'Commit message' })
    .fill('feat: commit from inspector')
  await inspector.getByRole('button', { name: 'Commit', exact: true }).click()
  await inspector.getByText('newcomm').first().waitFor()
  expect(
    await inspector
      .getByRole('tab', { name: 'Commits', exact: true })
      .getAttribute('aria-selected'),
  ).toBe('true')
  await inspector.getByText('+export const shipped = 2').waitFor()

  // Open file from CommitPanel jumps to Files tab at src/helper.ts
  await inspector.getByRole('button', { name: 'Open file' }).click()
  await inspector.getByText('helperReady').waitFor()
  expect(
    await inspector
      .getByRole('tab', { name: 'Files', exact: true })
      .getAttribute('aria-selected'),
  ).toBe('true')

  calls = await page.evaluate(() => window.__getSessionInspectorCalls?.())
  expect(calls?.gitStatus[0]).toEqual({
    kind: 'session',
    sessionId: session.sessionId,
  })
  expect(calls?.gitLog[0]).toEqual({
    kind: 'session',
    sessionId: session.sessionId,
  })
  expect(calls?.gitCommitDetail[0]).toEqual({
    target: { kind: 'session', sessionId: session.sessionId },
    sha: 'newcommit9999888877',
  })
}, 30_000)

test('wide >= 580px layout switches stacked <-> wide across Changes, Commits, Files and Expand/Restore toggle', async () => {
  const session = makeLocalSession()

  // Default 480px (< 580px) renders stacked layout
  await page.evaluate(
    ({ session, project }) => {
      window.__mountSessionInspector?.({
        session,
        project,
        initialTab: 'Changes',
      })
    },
    { session, project: LOCAL_PROJECT },
  )
  const inspector = page.getByRole('complementary', { name: 'Inspector' })
  await inspector.locator('[data-layout="stacked"]').waitFor()

  // Expand button maximizes inspector and switches to wide split across all workspace tabs
  await inspector.getByRole('button', { name: 'Expand inspector' }).click()
  expect(await inspector.getAttribute('data-inspector-maximized')).toBe('true')
  expect(
    await inspector
      .getByRole('separator', { name: 'Resize inspector panel' })
      .count(),
  ).toBe(0)
  await inspector.locator('[data-layout="wide"]').waitFor()

  await inspector.getByRole('tab', { name: 'Commits', exact: true }).click()
  await inspector.locator('[data-layout="wide"]').waitFor()

  await inspector.getByRole('tab', { name: 'Files', exact: true }).click()
  await inspector.locator('[data-layout="wide"]').waitFor()

  // Restore button returns to stacked at 480px
  await inspector.getByRole('button', { name: 'Restore inspector' }).click()
  expect(await inspector.getAttribute('data-inspector-maximized')).toBeNull()
  await inspector.locator('[data-layout="stacked"]').waitFor()

  // Saved width >= 580px triggers wide split without maximizing
  await page.evaluate(
    ({ session, project }) => {
      window.__mountSessionInspector?.({
        session,
        project,
        initialTab: 'Changes',
        savedWidth: 640,
      })
    },
    { session, project: LOCAL_PROJECT },
  )
  await inspector.locator('[data-layout="wide"]').waitFor()

  // At overlay breakpoint (<= 980px), unmaximized drops back to stacked
  await page.setViewportSize({ width: 900, height: 700 })
  await inspector.locator('[data-layout="stacked"]').waitFor()
  await inspector.getByRole('button', { name: 'Expand inspector' }).click()
  await inspector.locator('[data-layout="wide"]').waitFor()
}, 30_000)

test('Docker and Lark sessions fall back to ChangesView and show local-only copy on Commits and Files', async () => {
  const dockerSession = makeLocalSession({
    sessionId: 'sess-docker-1',
    location: { environment: 'docker-dev', cwd: '/workspace' },
  })
  await page.evaluate(
    ({ session, project }) => {
      window.__mountSessionInspector?.({
        session,
        project,
        initialTab: 'Changes',
      })
    },
    { session: dockerSession, project: LOCAL_PROJECT },
  )

  const inspector = page.getByRole('complementary', { name: 'Inspector' })
  await expect(inspector.getByRole('tab').allTextContents()).resolves.toEqual([
    'Overview',
    'Artifacts',
    'Changes',
    'Commits',
    'Files',
  ])
  await inspector.getByText('+const wtBranch = 2').waitFor()
  let calls = await page.evaluate(() => window.__getSessionInspectorCalls?.())
  expect(calls?.gitStatus).toHaveLength(0)
  expect(calls?.sessionDiff.length).toBeGreaterThan(0)

  await inspector.getByRole('tab', { name: 'Commits', exact: true }).click()
  await inspector
    .getByText('Commits are available for local sessions.')
    .waitFor()

  await inspector.getByRole('tab', { name: 'Files', exact: true }).click()
  await inspector
    .getByText('Workspace files are available for local sessions.')
    .waitFor()

  // Lark session also falls back cleanly
  const larkSession: Session = {
    channel: 'lark',
    sessionId: 'sess-lark-1',
    chatKind: 'group',
    chatId: 'oc_123',
    task: 'Lark Topic',
    state: 'idle',
    requester: { id: 'u1', name: 'Liam' },
    updatedAt: '2026-12-19T03:00:00.000Z',
  }
  await page.evaluate(
    ({ session }) => {
      window.__mountSessionInspector?.({ session, initialTab: 'Commits' })
    },
    { session: larkSession },
  )
  await inspector
    .getByText('Commits are available for local sessions.')
    .waitFor()
  await inspector.getByRole('tab', { name: 'Files', exact: true }).click()
  await inspector
    .getByText('Workspace files are available for local sessions.')
    .waitFor()
  calls = await page.evaluate(() => window.__getSessionInspectorCalls?.())
  expect(calls?.gitStatus).toHaveLength(0)
  expect(calls?.gitLog).toHaveLength(0)
  expect(calls?.listDir).toHaveLength(0)
}, 30_000)

test('maximized SessionInspector reserves 84px macOS traffic-light clearance when sidebar is collapsed', async () => {
  const session = makeLocalSession({ sessionId: 'sess-clearance-1' })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.evaluate(
    ({ session, project }) => {
      window.__mountSessionInspector?.({
        session,
        project,
        initialTab: 'Overview',
        sidebarCollapsed: true,
        isMac: true,
      })
    },
    { session, project: LOCAL_PROJECT },
  )

  const inspector = page.getByRole('complementary', { name: 'Inspector' })
  const header = inspector.locator('header').first()
  await header.waitFor()

  // Before maximize: standard 14px left padding
  expect(await header.getAttribute('data-maximized')).toBeNull()
  expect(await header.evaluate((el) => getComputedStyle(el).paddingLeft)).toBe(
    '14px',
  )

  // Maximized on macOS with collapsed sidebar: 84px traffic-light clearance
  await inspector.getByRole('button', { name: 'Expand inspector' }).click()
  expect(await header.getAttribute('data-maximized')).toBe('true')
  expect(await header.getAttribute('data-sidebar-collapsed')).toBe('true')
  expect(await header.getAttribute('data-mac')).toBe('true')
  expect(await header.evaluate((el) => getComputedStyle(el).paddingLeft)).toBe(
    '84px',
  )

  // Restoring split view returns header left padding to 14px
  await inspector.getByRole('button', { name: 'Restore inspector' }).click()
  expect(await header.getAttribute('data-maximized')).toBeNull()
  expect(await header.evaluate((el) => getComputedStyle(el).paddingLeft)).toBe(
    '14px',
  )

  // Expanded sidebar on macOS does not add extra traffic-light clearance
  await page.evaluate(
    ({ session, project }) => {
      window.__mountSessionInspector?.({
        session,
        project,
        initialTab: 'Overview',
        sidebarCollapsed: false,
        isMac: true,
      })
    },
    { session, project: LOCAL_PROJECT },
  )
  await inspector.getByRole('button', { name: 'Expand inspector' }).click()
  expect(await header.evaluate((el) => getComputedStyle(el).paddingLeft)).toBe(
    '14px',
  )

  // Non-macOS with collapsed sidebar stays at 14px
  await page.evaluate(
    ({ session, project }) => {
      window.__mountSessionInspector?.({
        session,
        project,
        initialTab: 'Overview',
        sidebarCollapsed: true,
        isMac: false,
      })
    },
    { session, project: LOCAL_PROJECT },
  )
  await inspector.getByRole('button', { name: 'Expand inspector' }).click()
  expect(await header.evaluate((el) => getComputedStyle(el).paddingLeft)).toBe(
    '14px',
  )
}, 30_000)

test('ResizableRightDrawer persists keyboard/pointer resize in localStorage and hides resizer in overlay viewport', async () => {
  const session = makeLocalSession({ sessionId: 'sess-drawer-resize-1' })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.evaluate(
    ({ session, project }) => {
      localStorage.removeItem('vela:inspector-width')
      window.__mountSessionInspector?.({
        session,
        project,
        initialTab: 'Overview',
      })
    },
    { session, project: LOCAL_PROJECT },
  )

  const inspector = page.getByRole('complementary', { name: 'Inspector' })
  const resizer = inspector.getByRole('separator', {
    name: 'Resize inspector panel',
  })
  await resizer.waitFor()

  const initialWidth = Number(await resizer.getAttribute('aria-valuenow'))
  expect(initialWidth).toBeGreaterThanOrEqual(320)

  // Keyboard ArrowLeft widens by 24px and writes to localStorage
  await resizer.focus()
  await page.keyboard.press('ArrowLeft')
  const widened = Number(await resizer.getAttribute('aria-valuenow'))
  expect(widened).toBe(initialWidth + 24)
  expect(
    await page.evaluate(() => localStorage.getItem('vela:inspector-width')),
  ).toBe(String(widened))

  // Double-clicking the handle resets width and clears localStorage key
  await resizer.dblclick()
  expect(Number(await resizer.getAttribute('aria-valuenow'))).toBe(initialWidth)
  expect(
    await page.evaluate(() => localStorage.getItem('vela:inspector-width')),
  ).toBeNull()

  // Narrow viewport (<= RAIL_OVERLAY_BREAKPOINT 1040px) enters overlay mode and hides resizer
  await page.setViewportSize({ width: 980, height: 800 })
  await resizer.waitFor({ state: 'detached' })
  expect(await resizer.count()).toBe(0)

  // Restoring desktop viewport brings the resizer handle back
  await page.setViewportSize({ width: 1280, height: 800 })
  await resizer.waitFor()
}, 30_000)
