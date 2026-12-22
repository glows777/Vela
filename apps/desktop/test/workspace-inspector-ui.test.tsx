import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { $ } from 'bun'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { InspectorDiffViewer } from '../src/renderer/inspector/inspector-diff-viewer.tsx'
import { inspectorSplitClasses } from '../src/renderer/inspector/inspector-styles.ts'
import { ensureShikiLanguage } from '../src/renderer/inspector/shiki-highlighter.ts'
import type {
  WorkspaceChangedFile,
  WorkspaceCommitDetail,
  WorkspaceCommitLog,
  WorkspaceDiffPatch,
  WorkspaceDirListing,
  WorkspaceFilePreview,
  WorkspaceFileSearchResult,
  WorkspaceFileStatusCode,
  WorkspaceGitStatus,
  WorkspaceInspectorTarget,
} from '../src/shared/workspace-inspector.ts'
import type { SessionDiff } from '../src/shared/worktree.ts'

interface InspectorCallLog {
  gitStatus: WorkspaceInspectorTarget[]
  gitDiff: Array<{
    target: WorkspaceInspectorTarget
    options: { path: string; staged: boolean; untracked?: boolean }
  }>
  stage: Array<{ target: WorkspaceInspectorTarget; paths: string[] | 'all' }>
  unstage: Array<{ target: WorkspaceInspectorTarget; paths: string[] | 'all' }>
  discard: Array<{
    target: WorkspaceInspectorTarget
    path: string
    untracked?: boolean
  }>
  commit: Array<{
    target: WorkspaceInspectorTarget
    message: string
    options?: { stageAll?: boolean }
  }>
  push: WorkspaceInspectorTarget[]
  gitLog: WorkspaceInspectorTarget[]
  gitCommitDetail: Array<{ target: WorkspaceInspectorTarget; sha: string }>
  gitCommitDiff: Array<{
    target: WorkspaceInspectorTarget
    sha: string
    path: string
  }>
  listDir: Array<{ target: WorkspaceInspectorTarget; dir?: string }>
  searchFiles: Array<{ target: WorkspaceInspectorTarget; query: string }>
  readFile: Array<{ target: WorkspaceInspectorTarget; path: string }>
  copyMessageCode: string[]
  branchDiff: Array<{ scope: 'working' | 'branch'; path?: string }>
  events: {
    openedFiles: string[]
    statusUpdates: number
    committedShas: string[]
    mentionedFiles: string[]
    viewedDiffs: string[]
  }
}

interface MockFixtures {
  status: WorkspaceGitStatus
  diffs: Record<string, WorkspaceDiffPatch>
  branchDiff: SessionDiff
  branchPatches: Record<string, WorkspaceDiffPatch>
  commitLog: WorkspaceCommitLog
  commitDetails: Record<string, WorkspaceCommitDetail>
  commitDiffs: Record<string, WorkspaceDiffPatch>
  dirs: Record<string, WorkspaceDirListing>
  searchResults: Record<string, WorkspaceFileSearchResult>
  files: Record<string, WorkspaceFilePreview>
  failStage?: string
  failPush?: string
}

declare global {
  interface Window {
    __setInspectorFixtures?: (fixtures: MockFixtures) => void
    __getInspectorCalls?: () => InspectorCallLog
    __mountInspector?: (config: {
      panel: 'change' | 'commit' | 'files'
      target: WorkspaceInspectorTarget
      revision?: string
      wide: boolean
      hasWorktree?: boolean
      initialSha?: string
      initialPath?: string
      gitStatusEntries?: Array<[string, WorkspaceFileStatusCode]>
    }) => void
  }
}

const TARGET: WorkspaceInspectorTarget = { kind: 'herdr', address: 'term-1' }

function makeFixtures(): MockFixtures {
  const stagedFile: WorkspaceChangedFile = {
    path: 'src/app.ts',
    status: 'M',
    staged: true,
    additions: 4,
    deletions: 1,
    binary: false,
  }
  const unstagedFile: WorkspaceChangedFile = {
    path: 'src/utils/format.ts',
    status: 'M',
    staged: false,
    additions: 2,
    deletions: 0,
    binary: false,
  }
  const untrackedFile: WorkspaceChangedFile = {
    path: 'notes/todo.md',
    status: '?',
    staged: false,
    additions: 3,
    deletions: 0,
    binary: false,
  }

  return {
    status: {
      isRepo: true,
      branch: 'feat/inspector',
      ahead: 1,
      behind: 0,
      files: [stagedFile, unstagedFile, untrackedFile],
      totalAdditions: 9,
      totalDeletions: 1,
    },
    diffs: {
      'staged:src/app.ts': {
        path: 'src/app.ts',
        text: [
          '@@ -1,3 +1,4 @@',
          ' const a = 1',
          '-const b = 2',
          '+const b = 3',
          '+const c = 4',
        ].join('\n'),
        binary: false,
        truncated: false,
      },
      'working:src/utils/format.ts': {
        path: 'src/utils/format.ts',
        text: [
          '@@ -10,2 +10,4 @@',
          ' export const ok = true',
          '+export const extra = 1',
          '+export const more = 2',
        ].join('\n'),
        binary: false,
        truncated: false,
      },
      'working:notes/todo.md': {
        path: 'notes/todo.md',
        text: ['@@ -0,0 +1,2 @@', '+# Todo', '+Ship inspector'].join('\n'),
        binary: false,
        truncated: false,
      },
    },
    branchDiff: {
      files: [
        {
          path: 'src/worktree.ts',
          untracked: false,
          additions: 5,
          deletions: 2,
          binary: false,
        },
      ],
    },
    branchPatches: {
      'src/worktree.ts': {
        path: 'src/worktree.ts',
        text: ['@@ -1,2 +1,3 @@', ' line1', '+branch-line'].join('\n'),
        binary: false,
        truncated: false,
      },
    },
    commitLog: {
      isRepo: true,
      branch: 'feat/inspector',
      ahead: 1,
      behind: 0,
      commits: [
        {
          sha: 'aaa1111222233334444',
          shortSha: 'aaa1111',
          subject: 'Add workspace inspector panels',
          body: 'Implements Change, Commit, and Files views.',
          author: 'Liam',
          relativeTime: '2m ago',
          unpushed: true,
        },
        {
          sha: 'bbb5555666677778888',
          shortSha: 'bbb5555',
          subject: 'Add IPC contract',
          author: 'Vela',
          relativeTime: '1h ago',
          unpushed: false,
        },
      ],
    },
    commitDetails: {
      aaa1111222233334444: {
        commit: {
          sha: 'aaa1111222233334444',
          shortSha: 'aaa1111',
          subject: 'Add workspace inspector panels',
          body: 'Implements Change, Commit, and Files views.',
          author: 'Liam',
          relativeTime: '2m ago',
          unpushed: true,
        },
        files: [
          {
            path: 'src/app.ts',
            status: 'M',
            additions: 6,
            deletions: 2,
            binary: false,
          },
          {
            path: 'src/panel.tsx',
            status: 'A',
            additions: 40,
            deletions: 0,
            binary: false,
          },
        ],
      },
      bbb5555666677778888: {
        commit: {
          sha: 'bbb5555666677778888',
          shortSha: 'bbb5555',
          subject: 'Add IPC contract',
          author: 'Vela',
          relativeTime: '1h ago',
          unpushed: false,
        },
        files: [
          {
            path: 'src/ipc.ts',
            status: 'A',
            additions: 20,
            deletions: 0,
            binary: false,
          },
        ],
      },
    },
    commitDiffs: {
      'aaa1111222233334444:src/app.ts': {
        path: 'src/app.ts',
        text: [
          '@@ -1,1 +1,2 @@',
          ' export const v = 1',
          '+export const w = 2',
        ].join('\n'),
        binary: false,
        truncated: false,
      },
      'aaa1111222233334444:src/panel.tsx': {
        path: 'src/panel.tsx',
        text: ['@@ -0,0 +1,2 @@', '+export function Panel() {}'].join('\n'),
        binary: false,
        truncated: false,
      },
      'bbb5555666677778888:src/ipc.ts': {
        path: 'src/ipc.ts',
        text: ['@@ -0,0 +1,1 @@', '+export const IPC = true'].join('\n'),
        binary: false,
        truncated: false,
      },
    },
    dirs: {
      '': {
        rootName: 'vela-repo',
        dir: '',
        truncated: false,
        entries: [
          { name: 'README.md', path: 'README.md', kind: 'file', size: 128 },
          { name: 'src', path: 'src', kind: 'dir' },
        ],
      },
      src: {
        rootName: 'vela-repo',
        dir: 'src',
        truncated: false,
        entries: [
          { name: 'app.ts', path: 'src/app.ts', kind: 'file', size: 256 },
          {
            name: 'Model.swift',
            path: 'src/Model.swift',
            kind: 'file',
            size: 128,
          },
          { name: 'logo.png', path: 'src/logo.png', kind: 'file', size: 4096 },
        ],
      },
    },
    searchResults: {
      app: {
        rootName: 'vela-repo',
        truncated: false,
        entries: [
          { name: 'app.ts', path: 'src/app.ts', kind: 'file', size: 256 },
        ],
      },
    },
    files: {
      'src/app.ts': {
        path: 'src/app.ts',
        content: 'export const greeting = "hello"\nreturn greeting',
        size: 48,
        binary: false,
        truncated: false,
        lineCount: 2,
      },
      'src/Model.swift': {
        path: 'src/Model.swift',
        content: 'struct Model {\n  let title: String = "Vela"\n}',
        size: 46,
        binary: false,
        truncated: false,
        lineCount: 3,
      },
      'README.md': {
        path: 'README.md',
        content: '# Vela\nWorkspace inspector',
        size: 26,
        binary: false,
        truncated: true,
        lineCount: 2,
      },
      'src/logo.png': {
        path: 'src/logo.png',
        content: '',
        size: 4096,
        binary: true,
        truncated: false,
        lineCount: 0,
      },
    },
  }
}

let scratch = ''
let app: ElectronApplication | undefined
let page: Page

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'vela-inspector-ui-test-'))
  const desktopRoot = resolve(import.meta.dir, '..')
  const inspectorDir = join(desktopRoot, 'src/renderer/inspector')
  const entryTsx = join(scratch, 'harness.tsx')

  await Bun.write(
    entryTsx,
    `
import { createRoot } from 'react-dom/client'
import { ChangePanel } from ${JSON.stringify(join(inspectorDir, 'change-panel.tsx'))}
import { CommitPanel } from ${JSON.stringify(join(inspectorDir, 'commit-panel.tsx'))}
import { FilesPanel } from ${JSON.stringify(join(inspectorDir, 'files-panel.tsx'))}
import { resetInspectorStateStoreForTest } from ${JSON.stringify(join(inspectorDir, 'inspector-state-store.ts'))}

const rootEl = document.getElementById('root')!
const root = createRoot(rootEl)

function createEmptyCalls() {
  return {
    gitStatus: [],
    gitDiff: [],
    stage: [],
    unstage: [],
    discard: [],
    commit: [],
    push: [],
    gitLog: [],
    gitCommitDetail: [],
    gitCommitDiff: [],
    listDir: [],
    searchFiles: [],
    readFile: [],
    copyMessageCode: [],
    branchDiff: [],
    events: {
      openedFiles: [],
      statusUpdates: 0,
      committedShas: [],
      mentionedFiles: [],
      viewedDiffs: [],
    },
  }
}

let fixtures = null
let calls = createEmptyCalls()

window.__setInspectorFixtures = (next) => {
  fixtures = structuredClone(next)
  calls = createEmptyCalls()
  resetInspectorStateStoreForTest()
}
window.__getInspectorCalls = () => calls

window.__inspectorBridgeImpl = {
  copyMessageCode: async (text) => {
    calls.copyMessageCode.push(text)
  },
  workspaceInspector: {
    gitStatus: async (target) => {
      calls.gitStatus.push(target)
      return structuredClone(fixtures.status)
    },
    gitDiff: async (target, options) => {
      calls.gitDiff.push({ target, options })
      const key = (options.staged ? 'staged:' : 'working:') + options.path
      return structuredClone(
        fixtures.diffs[key] ?? { path: options.path, text: '', binary: false, truncated: false },
      )
    },
    stage: async (target, paths) => {
      calls.stage.push({ target, paths })
      if (fixtures.failStage) throw new Error(fixtures.failStage)
      const pathSet = paths === 'all' ? null : new Set(paths)
      fixtures.status.files = fixtures.status.files.map((file) => {
        if (!file.staged && (!pathSet || pathSet.has(file.path))) {
          return { ...file, staged: true, status: file.status === '?' ? 'A' : file.status }
        }
        return file
      })
      return structuredClone(fixtures.status)
    },
    unstage: async (target, paths) => {
      calls.unstage.push({ target, paths })
      const pathSet = paths === 'all' ? null : new Set(paths)
      fixtures.status.files = fixtures.status.files.map((file) => {
        if (file.staged && (!pathSet || pathSet.has(file.path))) {
          return { ...file, staged: false }
        }
        return file
      })
      return structuredClone(fixtures.status)
    },
    discard: async (target, path, untracked) => {
      calls.discard.push({ target, path, untracked })
      fixtures.status.files = fixtures.status.files.filter(
        (file) => !(file.path === path && !file.staged),
      )
      return structuredClone(fixtures.status)
    },
    commit: async (target, message, options) => {
      calls.commit.push({ target, message, options })
      if (options?.stageAll) {
        fixtures.status.files = []
      } else {
        fixtures.status.files = fixtures.status.files.filter((file) => !file.staged)
      }
      fixtures.status.ahead += 1
      return { sha: 'deadbeef12345678', status: structuredClone(fixtures.status) }
    },
    push: async (target) => {
      calls.push.push(target)
      if (fixtures.failPush) throw new Error(fixtures.failPush)
      fixtures.commitLog.ahead = 0
      fixtures.commitLog.commits = fixtures.commitLog.commits.map((c) => ({ ...c, unpushed: false }))
      return { summary: 'Pushed feat/inspector to origin/feat/inspector' }
    },
    gitLog: async (target) => {
      calls.gitLog.push(target)
      return structuredClone(fixtures.commitLog)
    },
    gitCommitDetail: async (target, sha) => {
      calls.gitCommitDetail.push({ target, sha })
      return structuredClone(fixtures.commitDetails[sha])
    },
    gitCommitDiff: async (target, sha, path) => {
      calls.gitCommitDiff.push({ target, sha, path })
      return structuredClone(
        fixtures.commitDiffs[sha + ':' + path] ?? {
          path,
          text: '',
          binary: false,
          truncated: false,
        },
      )
    },
    listDir: async (target, dir) => {
      calls.listDir.push({ target, dir })
      return structuredClone(
        fixtures.dirs[dir ?? ''] ?? { rootName: 'vela-repo', dir: dir ?? '', entries: [], truncated: false },
      )
    },
    searchFiles: async (target, query) => {
      calls.searchFiles.push({ target, query })
      return structuredClone(
        fixtures.searchResults[query] ?? { rootName: 'vela-repo', entries: [], truncated: false },
      )
    },
    readFile: async (target, path) => {
      calls.readFile.push({ target, path })
      return structuredClone(fixtures.files[path])
    },
  },
}

let mountSeq = 0

window.__mountInspector = (config) => {
  mountSeq += 1
  const key = config.panel + ':' + mountSeq
  const revision = config.revision ?? 'rev-1'
  if (config.panel === 'change') {
    const loadBranchDiff = config.hasWorktree
      ? async (options) => {
          calls.branchDiff.push(options)
          if (options.path) {
            return {
              files: fixtures.branchDiff.files,
              patch: fixtures.branchPatches[options.path],
            }
          }
          return structuredClone(fixtures.branchDiff)
        }
      : undefined
    root.render(
      <ChangePanel
        key={key}
        target={config.target}
        revision={revision}
        wide={config.wide}
        initialPath={config.initialPath}
        hasWorktree={config.hasWorktree}
        loadBranchDiff={loadBranchDiff}
        onOpenFile={(relPath) => calls.events.openedFiles.push(relPath)}
        onStatusChange={() => {
          calls.events.statusUpdates += 1
        }}
        onCommitted={(sha) => calls.events.committedShas.push(sha)}
      />,
    )
  } else if (config.panel === 'commit') {
    root.render(
      <CommitPanel
        key={key}
        target={config.target}
        revision={revision}
        wide={config.wide}
        initialSha={config.initialSha}
        onOpenFile={(relPath) => calls.events.openedFiles.push(relPath)}
      />,
    )
  } else {
    const statusMap = config.gitStatusEntries ? new Map(config.gitStatusEntries) : undefined
    root.render(
      <FilesPanel
        key={key}
        target={config.target}
        revision={revision}
        wide={config.wide}
        initialPath={config.initialPath}
        gitStatusMap={statusMap}
        onMentionFile={(relPath) => calls.events.mentionedFiles.push(relPath)}
        onViewDiff={(relPath) => calls.events.viewedDiffs.push(relPath)}
      />,
    )
  }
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
<head>
<meta charset="utf-8">
<style>html, body, #root { height: 100vh; width: 100vw; margin: 0; padding: 0; display: flex; flex-direction: column; }</style>
</head>
<body>
<div id="root"></div>
<script>
window.vela = {
  copyMessageCode: (...args) => window.__inspectorBridgeImpl.copyMessageCode(...args),
  workspaceInspector: new Proxy({}, {
    get(_target, prop) {
      return (...args) => window.__inspectorBridgeImpl.workspaceInspector[prop](...args)
    },
  }),
}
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
  const pageErrors: string[] = []
  page.on('pageerror', (err) => {
    pageErrors.push(err.message)
    console.error('[harness pageerror]', err)
  })
  page.on('console', (msg) => {
    if (msg.type() === 'error')
      console.error('[harness console.error]', msg.text())
  })
  await page.goto(pathToFileURL(join(scratch, 'index.html')).href)
  try {
    await page.waitForFunction(
      () => typeof window.__mountInspector === 'function',
    )
  } catch (err) {
    throw new Error(
      `Harness failed to mount (errors: ${pageErrors.join('; ') || 'none'}): ${String(err)}`,
    )
  }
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
    window.__setInspectorFixtures?.(fixtures)
  }, makeFixtures())
})

test('InspectorDiffViewer renders line numbers, semantic diff classes, binary, truncated, loading, and error states', () => {
  const markup = renderToStaticMarkup(
    createElement(InspectorDiffViewer, {
      patch: {
        path: 'src/a.ts',
        text: '@@ -4,2 +4,3 @@\n keep\n-old\n+new\n+more',
        binary: false,
        truncated: true,
      },
    }),
  )
  expect(markup).toContain('Showing a truncated diff.')
  expect(markup).toContain('bg-fill-quiet text-teal')
  expect(markup).toContain('bg-accent-soft text-accent-ink')
  expect(markup).toContain('bg-live-soft text-live')
  expect(markup).toContain('data-diff-kind="hunk"')
  expect(markup).toContain('data-diff-kind="del"')
  expect(markup).toContain('data-diff-kind="add"')

  const binaryMarkup = renderToStaticMarkup(
    createElement(InspectorDiffViewer, { binary: true }),
  )
  expect(binaryMarkup).toContain('Binary file')

  const errorMarkup = renderToStaticMarkup(
    createElement(InspectorDiffViewer, { error: 'git diff failed' }),
  )
  expect(errorMarkup).toContain('role="alert"')
  expect(errorMarkup).toContain('git diff failed')

  const hunkPrefixMarkup = renderToStaticMarkup(
    createElement(InspectorDiffViewer, {
      patch: {
        path: 'src/sql.ts',
        text: [
          'diff --git a/src/sql.ts b/src/sql.ts',
          '--- a/src/sql.ts',
          '+++ b/src/sql.ts',
          '@@ -1,2 +1,2 @@',
          '--- old comment',
          '+++ new comment',
          ' keep()',
        ].join('\n'),
        binary: false,
        truncated: false,
      },
    }),
  )
  expect(hunkPrefixMarkup).toContain('bg-accent-soft text-accent-ink')
  expect(hunkPrefixMarkup).toContain('bg-live-soft text-live')
  const strippedHunkText = hunkPrefixMarkup.replace(/<[^>]+>/g, '')
  expect(strippedHunkText).toContain('--- old comment')
  expect(strippedHunkText).toContain('+++ new comment')

  expect(inspectorSplitClasses(false).listPane).toContain('max-h-[44%]')
  expect(inspectorSplitClasses(true).listPane).toContain('w-[248px]')
  expect(inspectorSplitClasses(true).listPane).toContain('border-r')
})

test('InspectorDiffViewer syntax-highlights ctx/add/del rows per hunk while leaving meta and hunk rows untouched', async () => {
  await ensureShikiLanguage('typescript')
  await ensureShikiLanguage('swift')

  const tsMarkup = renderToStaticMarkup(
    createElement(InspectorDiffViewer, {
      patch: {
        path: 'src/demo.ts',
        text: [
          'diff --git a/src/demo.ts b/src/demo.ts',
          '--- a/src/demo.ts',
          '+++ b/src/demo.ts',
          '@@ -1,4 +1,5 @@',
          ' /* block comment',
          '+ * still inside comment',
          '  */',
          '-const label = "old"',
          '+const label = "new"',
        ].join('\n'),
        binary: false,
        truncated: false,
      },
    }),
  )
  const trMatches = Array.from(
    tsMarkup.matchAll(
      /<tr[^>]*data-diff-kind="([^"]+)"[^>]*>([\s\S]*?)<\/tr>/g,
    ),
  )
  const byKind = (kind: string) =>
    trMatches.filter((m) => m[1] === kind).map((m) => m[2]!)

  // meta and hunk rows never emit syntax spans
  for (const rowHtml of [...byKind('meta'), ...byKind('hunk')]) {
    expect(rowHtml).not.toContain('text-syn-')
  }
  // Multi-line comment continues across ctx -> add -> ctx
  expect(byKind('add')[0]).toContain('text-syn-cm')
  // Added and deleted code lines emit kw and str spans
  expect(byKind('del')[0]).toContain('text-syn-kw')
  expect(byKind('del')[0]).toContain('text-syn-str')
  expect(byKind('add')[1]).toContain('text-syn-kw')
  expect(byKind('add')[1]).toContain('text-syn-str')

  const swiftMarkup = renderToStaticMarkup(
    createElement(InspectorDiffViewer, {
      patch: {
        path: 'Sources/App.swift',
        text: [
          '@@ -1,2 +1,3 @@',
          ' struct App {',
          '+  let title: String = "Vela" // label',
          ' }',
        ].join('\n'),
        binary: false,
        truncated: false,
      },
    }),
  )
  expect(swiftMarkup).toContain('text-syn-kw')
  expect(swiftMarkup).toContain('text-syn-type')
  expect(swiftMarkup).toContain('text-syn-str')
  expect(swiftMarkup).toContain('text-syn-cm')
})

test('ChangePanel groups staged/unstaged files, stages/unstages, confirms discard via ConfirmDialog, and commits', async () => {
  await page.evaluate((target) => {
    window.__mountInspector?.({
      panel: 'change',
      target,
      wide: true,
    })
  }, TARGET)

  await page.getByText('Staged Changes (1)').waitFor()
  await page.getByText('Changes (2)').waitFor()

  // Wide layout classes verified in DOM
  const layoutEl = page.locator('[data-layout="wide"]')
  await layoutEl.waitFor()
  const listClass = await layoutEl
    .locator('> div')
    .first()
    .getAttribute('class')
  expect(listClass).toContain('w-[248px]')
  expect(listClass).toContain('border-r')

  // Initial selected staged file diff loaded with syntax highlighting
  await page.getByText('+const b = 3').waitFor()
  expect(
    await page.locator('tr[data-diff-kind="add"] .text-syn-kw').count(),
  ).toBeGreaterThan(0)
  expect(
    await page.locator('tr[data-diff-kind="hunk"] .text-syn-kw').count(),
  ).toBe(0)
  let calls = await page.evaluate(() => window.__getInspectorCalls?.())
  expect(calls?.events.statusUpdates).toBe(1)
  expect(calls?.gitDiff[0]?.options).toEqual({
    path: 'src/app.ts',
    staged: true,
    untracked: false,
  })

  // Click Open file in diff header
  await page.getByRole('button', { name: 'Open file' }).click()
  calls = await page.evaluate(() => window.__getInspectorCalls?.())
  expect(calls?.events.openedFiles).toEqual(['src/app.ts'])

  // Click unstaged file to inspect working diff
  await page.locator('button[title="src/utils/format.ts"]').click()
  await page.getByText('+export const extra = 1').waitFor()

  // Stage single file
  await page.getByRole('button', { name: 'Stage src/utils/format.ts' }).click()
  await page.getByText('Staged Changes (2)').waitFor()
  await page.getByText('Changes (1)').waitFor()
  expect(await page.getByText('2 staged').isVisible()).toBe(true)

  // Commit staged files via Meta/Ctrl+Enter shortcut (stageAll: false)
  const textarea = page.getByRole('textbox', { name: 'Commit message' })
  await textarea.fill('feat: commit staged subset')
  await textarea.press(
    process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter',
  )
  await page.getByText('Changes (1)').waitFor()
  await page.getByText('Staged Changes (2)').waitFor({ state: 'hidden' })
  expect(await textarea.inputValue()).toBe('')

  calls = await page.evaluate(() => window.__getInspectorCalls?.())
  expect(calls?.commit).toEqual([
    {
      target: TARGET,
      message: 'feat: commit staged subset',
      options: { stageAll: false },
    },
  ])

  // Discard opens ConfirmDialog; Cancel does not discard; Confirm discards untracked file
  await page.getByRole('button', { name: 'Discard notes/todo.md' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.waitFor()
  expect(await dialog.textContent()).toContain('notes/todo.md')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await dialog.waitFor({ state: 'hidden' })

  calls = await page.evaluate(() => window.__getInspectorCalls?.())
  expect(calls?.discard).toHaveLength(0)

  await page.getByRole('button', { name: 'Discard notes/todo.md' }).click()
  await dialog.waitFor()
  await dialog.getByRole('button', { name: 'Discard changes' }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByText('Working tree clean — no uncommitted changes.').waitFor()

  calls = await page.evaluate(() => window.__getInspectorCalls?.())
  expect(calls?.discard).toEqual([
    { target: TARGET, path: 'notes/todo.md', untracked: true },
  ])

  // Re-seed fixtures and verify Unstage all + Commit with stageAll: true
  await page.evaluate((fixtures) => {
    window.__setInspectorFixtures?.(fixtures)
  }, makeFixtures())
  await page.evaluate((target) => {
    window.__mountInspector?.({
      panel: 'change',
      target,
      wide: true,
    })
  }, TARGET)
  await page.getByText('Staged Changes (1)').waitFor()
  await page.getByRole('button', { name: 'Unstage all', exact: true }).click()
  await page.getByText('Changes (3)').waitFor()
  expect(await page.getByText('All 3 changes').isVisible()).toBe(true)

  const textarea2 = page.getByRole('textbox', { name: 'Commit message' })
  await textarea2.fill('feat: ship inspector')
  await page.getByRole('button', { name: 'Commit', exact: true }).click()
  await page.getByText('Working tree clean — no uncommitted changes.').waitFor()
  expect(await textarea2.inputValue()).toBe('')

  calls = await page.evaluate(() => window.__getInspectorCalls?.())
  expect(calls?.commit).toEqual([
    {
      target: TARGET,
      message: 'feat: ship inspector',
      options: { stageAll: true },
    },
  ])
  expect(calls?.events.committedShas).toEqual(['deadbeef12345678'])
}, 30_000)

test('ChangePanel supports narrow stacked layout, worktree Branch/Working toggle, and error alerts', async () => {
  await page.evaluate((fixtures) => {
    fixtures.failStage = 'index.lock exists'
    window.__setInspectorFixtures?.(fixtures)
  }, makeFixtures())

  await page.evaluate((target) => {
    window.__mountInspector?.({
      panel: 'change',
      target,
      wide: false,
      hasWorktree: true,
    })
  }, TARGET)

  await page.getByText('Staged Changes (1)').waitFor()

  // Narrow stacked layout check
  const stackedEl = page.locator('[data-layout="stacked"]')
  await stackedEl.waitFor()
  const listClass = await stackedEl
    .locator('> div')
    .first()
    .getAttribute('class')
  expect(listClass).toContain('max-h-[44%]')

  // Error surfaces loudly with role="alert"
  await page.getByRole('button', { name: 'Stage all', exact: true }).click()
  const alert = page.getByRole('alert')
  await alert.waitFor()
  expect(await alert.textContent()).toContain('index.lock exists')

  // Switch MacSegmented to Branch mode
  await page.getByRole('radio', { name: 'Branch' }).click({ force: true })
  await page.getByText('src/worktree.ts', { exact: true }).waitFor()
  await page.getByText('+branch-line').waitFor()

  const calls = await page.evaluate(() => window.__getInspectorCalls?.())
  expect(calls?.branchDiff).toEqual([
    { scope: 'branch' },
    { scope: 'branch', path: 'src/worktree.ts' },
  ])

  // Staged rename passes both origPath and path when unstaging
  await page.evaluate((fixtures) => {
    fixtures.status = {
      isRepo: true,
      branch: 'feat/rename',
      ahead: 0,
      behind: 0,
      files: [
        {
          path: 'src/new-name.ts',
          origPath: 'src/old-name.ts',
          status: 'R',
          staged: true,
          additions: 0,
          deletions: 0,
          binary: false,
        },
      ],
      totalAdditions: 0,
      totalDeletions: 0,
    }
    window.__setInspectorFixtures?.(fixtures)
    window.__mountInspector?.({
      panel: 'change',
      target: { kind: 'herdr', address: 't-rename' },
      wide: true,
    })
  }, makeFixtures())
  await page.getByRole('button', { name: 'Unstage src/new-name.ts' }).click()
  const renameCalls = await page.evaluate(() => window.__getInspectorCalls?.())
  expect(renameCalls?.unstage.at(-1)?.paths).toEqual([
    'src/old-name.ts',
    'src/new-name.ts',
  ])
}, 30_000)

test('CommitPanel loads log, switches commits/files, copies SHA, and pushes', async () => {
  await page.evaluate((target) => {
    window.__mountInspector?.({
      panel: 'commit',
      target,
      wide: true,
    })
  }, TARGET)

  await page.getByText('↑1 ahead').waitFor()
  await page.getByText('local').waitFor()
  await page.getByText('+export const w = 2').waitFor()

  // Copy SHA
  await page.getByRole('button', { name: 'Copy SHA' }).click()
  let calls = await page.evaluate(() => window.__getInspectorCalls?.())
  expect(calls?.copyMessageCode).toEqual(['aaa1111222233334444'])

  // Switch file chip inside first commit
  await page.getByRole('button', { name: /panel\.tsx/ }).click()
  await page.getByText('+export function Panel() {}').waitFor()

  // Switch to second commit
  await page.getByRole('button', { name: /Add IPC contract/ }).click()
  await page.getByText('+export const IPC = true').waitFor()

  // Open file callback
  await page.getByRole('button', { name: 'Open file' }).click()
  calls = await page.evaluate(() => window.__getInspectorCalls?.())
  expect(calls?.events.openedFiles).toEqual(['src/ipc.ts'])

  // Push updates log and clears ahead pill
  await page.getByRole('button', { name: 'Push' }).click()
  await page
    .getByText('Pushed feat/inspector to origin/feat/inspector')
    .waitFor()
  await page.getByText('↑1 ahead').waitFor({ state: 'hidden' })

  calls = await page.evaluate(() => window.__getInspectorCalls?.())
  expect(calls?.push).toEqual([TARGET])
}, 30_000)

test('FilesPanel expands dirs, debounces search, filters Dirty files, previews syntax-highlighted code, and handles actions', async () => {
  await page.evaluate((target) => {
    window.__mountInspector?.({
      panel: 'files',
      target,
      wide: false,
      gitStatusEntries: [
        ['src/app.ts', 'M'],
        ['README.md', '?'],
      ],
    })
  }, TARGET)

  await page.getByText('vela-repo').waitFor()
  await page.locator('[data-layout="stacked"]').waitFor()

  // Expand directory lazily
  await page.getByRole('button', { name: /src/ }).click()
  await page.getByRole('button', { name: /app\.ts/ }).waitFor()

  // Click file -> syntax highlighted preview with line numbers + View diff + @ Mention + Copy
  await page.getByRole('button', { name: /app\.ts/ }).click()
  await page.getByText('"hello"').waitFor()
  expect(await page.locator('.text-syn-kw').count()).toBeGreaterThan(0)
  expect(await page.locator('.text-syn-str').count()).toBeGreaterThan(0)

  // Swift file upgrades asynchronously via Shiki grammar loading (not supported by fallback tokenizer)
  await page.getByRole('button', { name: /Model\.swift/ }).click()
  await page.getByText('"Vela"').waitFor()
  await page.locator('.text-syn-kw', { hasText: 'struct' }).waitFor()
  await page.locator('.text-syn-type', { hasText: 'String' }).waitFor()

  // Switch back to app.ts for action assertions
  await page.getByRole('button', { name: /app\.ts/ }).click()
  await page.getByText('"hello"').waitFor()

  await page.getByRole('button', { name: 'View diff' }).click()
  await page.getByRole('button', { name: '@ Mention' }).click()
  await page.getByRole('button', { name: 'Copy' }).click()

  let calls = await page.evaluate(() => window.__getInspectorCalls?.())
  expect(calls?.events.viewedDiffs).toEqual(['src/app.ts'])
  expect(calls?.events.mentionedFiles).toEqual(['src/app.ts'])
  expect(calls?.copyMessageCode).toEqual(['src/app.ts'])

  // Binary image shows [Preview | Code] and falls back to binary notice in Code view
  await page.getByRole('button', { name: /logo\.png/ }).click()
  await page.locator('label', { hasText: /^Code$/ }).click()
  await page.getByText(/Binary file \(4\.0 KB\)/).waitFor()

  // Debounced search
  const filter = page.getByRole('textbox', { name: 'Filter files' })
  await filter.fill('app')
  await page
    .getByRole('list', { name: 'File search results' })
    .getByRole('button', { name: /app\.ts/ })
    .waitFor()
  calls = await page.evaluate(() => window.__getInspectorCalls?.())
  expect(calls?.searchFiles).toEqual([{ target: TARGET, query: 'app' }])

  // Dirty toggle filters strictly to gitStatusMap entries
  await filter.fill('')
  await page.getByRole('button', { name: /Dirty/ }).click()
  const dirtyList = page.getByRole('list', { name: 'Modified workspace files' })
  await dirtyList.waitFor()
  await dirtyList.getByRole('button', { name: /README\.md/ }).click()
  await page.locator('[data-files-rich-preview="markdown"]').waitFor()
  await page.locator('label', { hasText: /^Code$/ }).click()
  await page.getByText(/File truncated/).waitFor()
  expect(
    await dirtyList.getByRole('button', { name: /logo\.png/ }).count(),
  ).toBe(0)

  // Verify wide mode class on FilesPanel
  await page.evaluate((target) => {
    window.__mountInspector?.({
      panel: 'files',
      target,
      wide: true,
      gitStatusEntries: [['src/app.ts', 'M']],
    })
  }, TARGET)
  const wideEl = page.locator('[data-layout="wide"]')
  await wideEl.waitFor()
  expect(await wideEl.locator('> div').first().getAttribute('class')).toContain(
    'w-[248px]',
  )
}, 30_000)

test('FilesPanel, ChangePanel, and CommitPanel preserve per-target state across remounts and honor explicit jump overrides', async () => {
  const scopeTarget: WorkspaceInspectorTarget = {
    kind: 'session',
    sessionId: 'sess-preserve-1',
  }

  // FilesPanel: query + dirtyOnly + selectedPath + fileViewMode='code' survive remount; explicit initialPath overrides selection.
  await page.evaluate((target) => {
    window.__mountInspector?.({
      panel: 'files',
      target,
      wide: true,
      gitStatusEntries: [
        ['src/app.ts', 'M'],
        ['README.md', '?'],
      ],
    })
  }, scopeTarget)
  await page.getByText('vela-repo').waitFor()
  await page.getByRole('button', { name: /Dirty/ }).click()
  await page.getByRole('textbox', { name: 'Filter files' }).fill('read')
  const dirtyList = page.getByRole('list', { name: 'Modified workspace files' })
  await dirtyList.getByRole('button', { name: /README\.md/ }).click()
  await page.locator('[data-files-rich-preview="markdown"]').waitFor()
  await page.locator('label', { hasText: /^Code$/ }).click()
  await page.getByText(/File truncated/).waitFor()

  // Remount without initialPath -> restores dirtyOnly, query, README.md, and Code view mode.
  await page.evaluate((target) => {
    window.__mountInspector?.({
      panel: 'files',
      target,
      wide: true,
      gitStatusEntries: [
        ['src/app.ts', 'M'],
        ['README.md', '?'],
      ],
    })
  }, scopeTarget)
  await page.getByText(/File truncated/).waitFor()
  expect(
    await page.getByRole('textbox', { name: 'Filter files' }).inputValue(),
  ).toBe('read')
  expect(
    await page
      .getByRole('button', { name: /Dirty/ })
      .getAttribute('aria-pressed'),
  ).toBe('true')

  // Remount WITH explicit initialPath -> overrides saved selectedPath and loads its ancestor dirs.
  await page.evaluate((target) => {
    window.__mountInspector?.({
      panel: 'files',
      target,
      wide: true,
      initialPath: 'src/app.ts',
      gitStatusEntries: [
        ['src/app.ts', 'M'],
        ['README.md', '?'],
      ],
    })
  }, scopeTarget)
  await page.getByText('"hello"').waitFor()

  // ChangePanel: Branch scope persists across remount, and explicit initialPath overrides saved working selection.
  await page.evaluate((target) => {
    window.__mountInspector?.({
      panel: 'change',
      target,
      wide: true,
      hasWorktree: true,
    })
  }, scopeTarget)
  await page.getByText('Staged Changes (1)').waitFor()
  await page.locator('button[title="src/utils/format.ts"]').click()
  await page.getByText('+export const extra = 1').waitFor()
  await page.getByRole('radio', { name: 'Branch' }).click({ force: true })
  await page.getByText('+branch-line').waitFor()

  await page.evaluate((target) => {
    window.__mountInspector?.({
      panel: 'change',
      target,
      wide: true,
      hasWorktree: true,
    })
  }, scopeTarget)
  await page.getByText('+branch-line').waitFor()

  // Explicit initialPath overrides saved Branch scope + working selection -> notes/todo.md.
  await page.evaluate((target) => {
    window.__mountInspector?.({
      panel: 'change',
      target,
      wide: true,
      hasWorktree: true,
      initialPath: 'notes/todo.md',
    })
  }, scopeTarget)
  await page.getByText('+Ship inspector').waitFor()

  // CommitPanel: selectedSha + selectedFilePath persist across remount, and explicit initialSha overrides saved SHA.
  await page.evaluate((target) => {
    window.__mountInspector?.({
      panel: 'commit',
      target,
      wide: true,
    })
  }, scopeTarget)
  await page.getByRole('button', { name: /panel\.tsx/ }).click()
  await page.getByText('+export function Panel() {}').waitFor()

  await page.evaluate((target) => {
    window.__mountInspector?.({
      panel: 'commit',
      target,
      wide: true,
    })
  }, scopeTarget)
  await page.getByText('+export function Panel() {}').waitFor()

  await page.evaluate((target) => {
    window.__mountInspector?.({
      panel: 'commit',
      target,
      wide: true,
      initialSha: 'bbb5555666677778888',
    })
  }, scopeTarget)
  await page.getByText('+export const IPC = true').waitFor()
}, 30_000)
