import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import tokensJson from '../../design/tokens.json'
import { HerdrNotificationController } from '../../src/main/herdr/notifications.ts'
import { buildProjectHudAlertInput } from '../../src/main/projects/desktop-wiring.ts'
import { buildAppPaletteItems } from '../../src/renderer/frame/app-palette.ts'
import { homeSummary } from '../../src/renderer/home/home-helpers.ts'
import { applyLocalePreference } from '../../src/renderer/i18n.tsx'
import { LibraryTreeRows } from '../../src/renderer/projects/library-tree-view.tsx'
import { OverviewLibraryTab } from '../../src/renderer/projects/overview-library.tsx'
import { ProjectRoutineCard } from '../../src/renderer/projects/overview-routines.tsx'
import { resolveSubmittedRoutineEngine } from '../../src/renderer/projects/project-routine-dialog.tsx'
import { ProjectSettingsV2Dialog } from '../../src/renderer/projects/project-settings-dialog.tsx'
import {
  buildProjectsV2PaletteItems,
  isProjectV2Terminal,
} from '../../src/renderer/projects/projects-palette.ts'
import {
  resetProjectsStoreForTest,
  startProjectsStore,
} from '../../src/renderer/projects/projects-store.ts'
import { resolveProjectMainSlugForTerminal } from '../../src/renderer/projects/use-app-projects-v2.tsx'
import type { Snapshot } from '../../src/renderer/store.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../../src/shared/herdr.ts'
import { createTranslator } from '../../src/shared/i18n/index.ts'
import {
  LIBRARY_ARTIFACTS_DIR,
  type LibraryNode,
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  type ProjectRecord,
  type ProjectRoutine,
  type ProjectThreadRef,
} from '../../src/shared/projects.ts'
import type { ProjectsBridge } from '../../src/shared/projects-bridge.ts'

const DESKTOP_ROOT = resolve(import.meta.dir, '../..')
const origWindow = (globalThis as { window?: unknown }).window

afterEach(() => {
  resetProjectsStoreForTest()
  applyLocalePreference('en', undefined, false)
  if (origWindow === undefined) {
    delete (globalThis as { window?: unknown }).window
  } else {
    ;(globalThis as { window?: unknown }).window = origWindow
  }
})

function countLines(filePath: string): number {
  const src = readFileSync(filePath, 'utf8')
  const newlines = src.split('\n').length - 1
  return src.endsWith('\n') ? newlines : newlines + 1
}

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  const now = Date.UTC(2026, 11, 27, 9, 0, 0)
  return {
    schemaVersion: 1,
    id: 'proj-vela-core',
    slug: 'vela-core',
    name: 'Vela Core',
    goal: 'Ship Projects v2 Desktop UI cleanly',
    repos: [
      {
        id: 'repo-1',
        path: '/Users/dev/codes/Vela',
        machine: null,
        defaultBranch: 'main',
      },
    ],
    engineDefaults: {
      coordinator: { engine: 'claude', model: 'sonnet-4' },
      defaultThread: { engine: 'codex', model: 'gpt-5.4' },
    },
    p2pEnabled: true,
    useAccountMemory: true,
    autoSleepIdleThreads: true,
    worktreeSetupScript: '.vela/worktree-setup.sh',
    pinned: false,
    archived: false,
    mainTerminalAddress: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address,
    machine: null,
    engine: 'codex',
    name: address,
    title: address,
    labels: {},
    argv: ['codex'],
    cwd: '/tmp/wt',
    state: 'live',
    created_ms: Date.UTC(2026, 11, 27, 8, 0, 0),
    finished_ms: null,
    pid: 42,
    parent: null,
    cols: 120,
    rows: 36,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'working', app: 'codex', msg: 'Running' },
    status_ms: Date.UTC(2026, 11, 27, 8, 5, 0),
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

function collectTransitiveElectronImports(entryPath: string): string[] {
  const visited = new Set<string>()
  const violations: string[] = []
  const visit = (filePath: string) => {
    const abs = resolve(filePath)
    if (visited.has(abs)) return
    visited.add(abs)
    const { importedFiles } = ts.preProcessFile(
      readFileSync(abs, 'utf8'),
      true,
      true,
    )
    for (const imported of importedFiles) {
      const spec = imported.fileName
      if (spec === 'electron' || spec.startsWith('electron/')) {
        violations.push(`${abs} -> ${spec}`)
        continue
      }
      if (!spec.startsWith('.')) continue
      const base = resolve(dirname(abs), spec)
      const target = [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        join(base, 'index.ts'),
      ].find((c) => existsSync(c))
      if (target) visit(target)
    }
  }
  visit(entryPath)
  return violations
}

describe('Slice E3 static guardrails (<=800L, H3 hubs <550L, tokens, 0 emojis, 0 electron leaks)', () => {
  test('all E3 touched/created modules obey line ceilings, valid tokens, renderer isolation, and zero emojis', () => {
    const knownTokens = new Set(Object.keys(tokensJson.tokens))
    const dirsToCheck = [
      'src/renderer/projects',
      'src/renderer/home',
      'src/renderer/memory',
      'src/renderer/routines',
    ]
    for (const relDir of dirsToCheck) {
      const absDir = resolve(DESKTOP_ROOT, relDir)
      for (const file of readdirSync(absDir)) {
        if (!file.endsWith('.ts') && !file.endsWith('.tsx')) continue
        const abs = resolve(absDir, file)
        const src = readFileSync(abs, 'utf8')
        expect(countLines(abs)).toBeLessThanOrEqual(800)
        for (const m of src.matchAll(/var\(\s*(--[\w-]+)/g)) {
          expect(knownTokens.has(m[1]!.slice(2))).toBe(true)
        }
        expect(src).not.toMatch(/from\s+['"](?:bun:|node:|electron['"/])/)
        expect(src).not.toMatch(/[\u{1F300}-\u{1FAFF}]/u)
      }
    }

    expect(
      countLines(resolve(DESKTOP_ROOT, 'src/renderer/app.tsx')),
    ).toBeLessThanOrEqual(800)
    expect(
      countLines(resolve(DESKTOP_ROOT, 'src/renderer/frame/app-palette.ts')),
    ).toBeLessThanOrEqual(800)
    expect(
      countLines(resolve(DESKTOP_ROOT, 'src/main/index.ts')),
    ).toBeLessThanOrEqual(800)
    expect(
      countLines(
        resolve(DESKTOP_ROOT, 'src/renderer/herdr/herdr-chat-view.tsx'),
      ),
    ).toBeLessThanOrEqual(760)

    // All 5 H3 hubs strictly < 550L
    for (const rel of [
      'src/shared/herdr-contract.ts',
      'src/shared/herdr.ts',
      'src/main/herdr/runtime.ts',
      'src/bridge/server.ts',
    ]) {
      const abs = resolve(DESKTOP_ROOT, rel)
      if (existsSync(abs)) {
        expect(countLines(abs)).toBeLessThan(550)
      }
    }

    // Every E3 test file also strictly <= 800 lines
    const testProjectsDir = resolve(DESKTOP_ROOT, 'test/projects')
    for (const file of readdirSync(testProjectsDir)) {
      if (!file.startsWith('projects-v2-e3-')) continue
      expect(countLines(resolve(testProjectsDir, file))).toBeLessThanOrEqual(
        800,
      )
    }

    // desktop-wiring.ts remains 100% Electron-free
    expect(
      collectTransitiveElectronImports(
        resolve(DESKTOP_ROOT, 'src/main/projects/desktop-wiring.ts'),
      ),
    ).toEqual([])
  })
})

describe('Slice E3 anti-regression & SSR rendering (Library, Routines, 3-Tab Project Settings)', () => {
  test('OverviewLibraryTab & LibraryTreeRows enforce Claude Projects tree-table without dual cards or dropzone', () => {
    const project = makeProject()
    const html = renderToStaticMarkup(
      createElement(OverviewLibraryTab, {
        project,
        threads: [],
        onOpenThread: () => {},
      }),
    )
    expect(html).toContain('data-overview-library="vela-core"')
    expect(html).toContain('data-library-type-trigger="true"')
    expect(html).toContain('data-library-view="grid"')
    expect(html).toContain('data-library-view="list"')
    expect(html).toContain('data-library-add-btn="true"')
    expect(html).toContain('~/.vela/projects/vela-core/library')
    // Anti-regression #2: NEVER dual Uploaded/Generated cards or permanent dropzone
    expect(html).not.toContain('Uploaded files')
    expect(html).not.toContain('Generated by threads')
    expect(html).not.toContain('data-library-drag-banner="true"')

    const now = Date.UTC(2026, 11, 27, 9, 0, 0)
    const nodes: LibraryNode[] = [
      {
        path: LIBRARY_ARTIFACTS_DIR,
        name: LIBRARY_ARTIFACTS_DIR,
        kind: 'directory',
        sizeBytes: 0,
        updatedAt: now,
        readOnly: false,
        children: [
          {
            path: `${LIBRARY_ARTIFACTS_DIR}/spec.md`,
            name: 'spec.md',
            kind: 'file',
            fileCategory: 'markdown',
            sizeBytes: 2048,
            updatedAt: now,
            readOnly: false,
            sourceThreadId: 'th-1',
          },
        ],
      },
      {
        path: '@linked/docs-1',
        name: 'design-docs',
        kind: 'linked_folder',
        sizeBytes: 0,
        updatedAt: now,
        readOnly: true,
        linkedFolderId: 'docs-1',
        linkedHostPath: '/Users/dev/design-docs',
        children: [
          {
            path: '@linked/docs-1/nested',
            name: 'nested',
            kind: 'directory',
            sizeBytes: 0,
            updatedAt: now,
            readOnly: true,
            linkedFolderId: 'docs-1',
            children: [],
          },
        ],
      },
      {
        path: 'notes.md',
        name: 'notes.md',
        kind: 'file',
        fileCategory: 'markdown',
        sizeBytes: 512,
        updatedAt: now,
        readOnly: false,
      },
    ]
    const treeHtml = renderToStaticMarkup(
      createElement(LibraryTreeRows, {
        nodes,
        rootPath: '/Users/dev/.vela/projects/vela-core/library',
        threads: [
          {
            id: 'th-1',
            projectSlug: 'vela-core',
            title: 'Draft Spec',
            terminalAddress: 'local/t-1',
            machine: null,
            engine: 'codex',
            status: 'working',
            pinned: false,
            createdAt: now,
            updatedAt: now,
          } satisfies ProjectThreadRef,
        ],
        expandedPaths: { [LIBRARY_ARTIFACTS_DIR]: true },
        rowMenuPath: null,
        rowMenuRef: { current: null },
        onToggleFolder: () => {},
        onPreviewFile: () => {},
        onToggleRowMenu: () => {},
        onOpenThread: () => {},
        onRevealNode: () => {},
        onRemoveNode: () => {},
      }),
    )
    expect(treeHtml.indexOf('data-library-row="Artifacts"')).toBeLessThan(
      treeHtml.indexOf('data-library-row="notes.md"'),
    )
    expect(treeHtml).toContain('data-library-row="Artifacts/spec.md"')
    expect(treeHtml).toContain('data-library-linked-badge="@linked/docs-1"')
    expect(treeHtml).toContain('linked')
    expect(treeHtml).toContain('2.0 KB')

    // Read-only nested directory inside @linked/ must NOT expose Remove menu item
    const nestedMenuHtml = renderToStaticMarkup(
      createElement(LibraryTreeRows, {
        nodes,
        rootPath: '/Users/dev/.vela/projects/vela-core/library',
        threads: [],
        expandedPaths: { '@linked/docs-1': true },
        rowMenuPath: '@linked/docs-1/nested',
        rowMenuRef: { current: null },
        onToggleFolder: () => {},
        onPreviewFile: () => {},
        onToggleRowMenu: () => {},
        onOpenThread: () => {},
        onRevealNode: () => {},
        onRemoveNode: () => {},
      }),
    )
    expect(nestedMenuHtml).not.toContain(
      'data-library-menu-remove="@linked/docs-1/nested"',
    )
    // Linked root itself DOES expose Unlink
    const linkedRootMenuHtml = renderToStaticMarkup(
      createElement(LibraryTreeRows, {
        nodes,
        rootPath: '/Users/dev/.vela/projects/vela-core/library',
        threads: [],
        expandedPaths: {},
        rowMenuPath: '@linked/docs-1',
        rowMenuRef: { current: null },
        onToggleFolder: () => {},
        onPreviewFile: () => {},
        onToggleRowMenu: () => {},
        onOpenThread: () => {},
        onRevealNode: () => {},
        onRemoveNode: () => {},
      }),
    )
    expect(linkedRootMenuHtml).toContain(
      'data-library-menu-remove="@linked/docs-1"',
    )
  })

  test('ProjectRoutineCard renders Cron, GitHub Webhook, and (no output) quiet state cleanly', () => {
    const routine: ProjectRoutine = {
      id: 'rt-1',
      name: 'Morning PR triage',
      prompt: 'Check open PRs',
      enabled: true,
      trigger: { kind: 'cron', expression: '0 9 * * 1-5' },
      lastRunAt: Date.UTC(2026, 11, 27, 9, 0, 0),
      lastRunStatus: 'no_output',
      lastRunSummary: '(no output)',
      createdAt: Date.UTC(2026, 11, 20, 9, 0, 0),
      updatedAt: Date.UTC(2026, 11, 27, 9, 0, 0),
    }
    const html = renderToStaticMarkup(
      createElement(ProjectRoutineCard, {
        projectSlug: 'vela-core',
        routine,
        running: false,
        onToggle: () => {},
        onRunNow: () => {},
        onEdit: () => {},
        onDelete: () => {},
      }),
    )
    expect(html).toContain('data-routine-card="rt-1"')
    expect(html).toContain('data-routine-last-status="no_output"')
    expect(html).toContain('Morning PR triage')
    expect(html).toContain('0 9 * * 1-5')
    expect(html).toContain('(no output)')
  })

  test('ProjectSettingsV2Dialog enforces strictly 3 borderless tabs (General, Memory, Repositories) in en + zh-Hans', async () => {
    const project = makeProject()
    const bridge = {
      listProjects: async () => [project],
      info: async () => ({
        project,
        instructions: 'Always keep diffs focused.',
        activeWork: '',
        threads: [],
        pendingProposals: [],
        pendingP2PApprovals: [],
        p2pGrants: [],
      }),
      onEvent: () => () => {},
    } as unknown as ProjectsBridge

    ;(globalThis as { window?: unknown }).window = {
      vela: { projects: bridge },
    }
    startProjectsStore()
    await Bun.sleep(20)
    delete (globalThis as { window?: unknown }).window

    for (const locale of ['en', 'zh-Hans'] as const) {
      applyLocalePreference(locale, undefined, false)
      const html = renderToStaticMarkup(
        createElement(ProjectSettingsV2Dialog, {
          slug: 'vela-core',
          initialTab: 'general',
          isMac: true,
          onClose: () => {},
          onProjectRemoved: () => {},
        }),
      )
      expect(html).toContain('data-settings-v2-tab="general"')
      expect(html).toContain('data-settings-v2-tab="memory"')
      expect(html).toContain('data-settings-v2-tab="repositories"')
      // Anti-regression #4: NEVER a 4th Instructions tab or Routines tab
      expect(html).not.toContain('data-settings-v2-tab="instructions"')
      expect(html).not.toContain('data-settings-v2-tab="routines"')
      expect(html).toContain('data-settings-tab-panel="general"')
      // 0 active P2P grants -> no noisy grant pill section
      expect(html).not.toContain('data-settings-p2p-grants="true"')
    }
  })
})

describe('Single-core Palette, Home summary, and Coalesced Notification HUD wiring', () => {
  test('⌘K palette includes Projects v2 jump + contextual commands and excludes vela.project terminals from Agents', () => {
    const project = makeProject()
    const standalone = makeTerminal('standalone-1', { title: 'Quick Shell' })
    const projectTerm = makeTerminal('proj-t1', {
      title: 'Project Worker',
      labels: { [PROJECT_LABEL_KEY]: 'vela-core' },
    })
    expect(isProjectV2Terminal(standalone)).toBe(false)
    expect(isProjectV2Terminal(projectTerm)).toBe(true)

    const items = buildAppPaletteItems({
      locale: 'en',
      projects: [],
      projectsV2: {
        enabled: true,
        projects: [project],
        activeSlug: 'vela-core',
        openProjectV2: () => {},
        openProjectV2Settings: () => {},
        handoffProjectV2Main: () => {},
      },
      sessions: {},
      herdrSnapshot: {
        connection: 'connected',
        socketPath: '/tmp/h.sock',
        version: '0.1.24',
        coreName: 'local',
        features: [],
        terminals: [standalone, projectTerm],
        machines: [],
        docs: {},
        templates: [],
        herdrAppAvailable: false,
        sessionTitles: {},
      },
      hasSessionsRail: true,
      panelOpen: true,
      sidebarCollapsed: false,
      canInspect: false,
      inspectorOpen: false,
      mod: '⌘',
      shiftMod: '⇧⌘',
      openProjectPage: () => {},
      openSession: () => {},
      openAgent: () => {},
      newSession: () => {},
      openNewProject: () => {},
      goHome: () => {},
      goRoutines: () => {},
      goMemory: () => {},
      toggleSidebar: () => {},
      togglePanel: () => {},
      toggleInspector: () => {},
      openProjectSettings: () => {},
      openGeneralSettings: () => {},
      openSettingsSection: () => {},
      setTheme: () => {},
    })

    const ids = items.map((i) => i.id)
    expect(ids).toContain('project-v2:vela-core')
    expect(ids).toContain('cmd:v2-project-settings')
    expect(ids).toContain('cmd:v2-project-memory')
    expect(ids).toContain('cmd:v2-project-repos')
    expect(ids).toContain('cmd:v2-handoff-main')
    expect(ids).toContain('agent:standalone-1')
    expect(ids).not.toContain('agent:proj-t1')

    // Disabled context returns empty arrays
    const empty = buildProjectsV2PaletteItems({ locale: 'en' })
    expect(empty.projectItems).toEqual([])
    expect(empty.contextualCommands).toEqual([])
  })

  test('buildProjectHudAlertInput formats single + coalesced notifications in en & zh-Hans, and HerdrNotificationController skips vela.project terminals', async () => {
    const single = buildProjectHudAlertInput(
      {
        id: 'notif-1',
        projectSlug: 'vela-core',
        projectId: 'proj-vela-core',
        projectName: 'Vela Core',
        kind: 'waiting_human',
        title: 'Vela Core · Auth refactor',
        body: 'Approve migration?',
        items: [
          {
            kind: 'waiting_human',
            threadId: 'th-1',
            threadTitle: 'Auth refactor',
            engine: 'codex',
            summary: 'Approve migration?',
            timestamp: 1,
          },
        ],
        createdAt: 100,
      },
      { locale: 'en' },
    )
    expect(single.title).toContain('Vela Core')
    expect(single.body).toBe('Approve migration?')
    expect(single.state).toBe('blocked')
    expect(single.engine).toBe('codex')
    expect(single.navigation).toEqual({
      projectSlug: 'vela-core',
      threadId: 'th-1',
    })

    const coalescedZh = buildProjectHudAlertInput(
      {
        id: 'notif-2',
        projectSlug: 'vela-core',
        projectId: 'proj-vela-core',
        projectName: 'Vela Core',
        kind: 'waiting_human',
        title: 'Vela Core · 2 threads need attention',
        body: 'T1 · T2',
        items: [
          {
            kind: 'waiting_human',
            threadId: 'th-1',
            threadTitle: 'T1',
            engine: 'claude',
            summary: 'Wait 1',
            timestamp: 1,
          },
          {
            kind: 'waiting_human',
            threadId: 'th-2',
            threadTitle: 'T2',
            engine: 'codex',
            summary: 'Wait 2',
            timestamp: 2,
          },
        ],
        createdAt: 200,
      },
      { locale: 'zh-Hans', silent: true },
    )
    expect(coalescedZh.subtitle).toBe('Vela Core')
    expect(coalescedZh.silent).toBe(true)
    // Coalesced multi-thread notification jumps to project overview (no single threadId)
    expect(coalescedZh.navigation).toEqual({ projectSlug: 'vela-core' })

    // HerdrNotificationController keeps direct HUD alerts for live project Main Coordinators
    // (`vela.role === 'main'`) while suppressing worker threads, archived mains, and unlabeled project terminals.
    const presented: Array<{ address: string; state: string }> = []
    const controller = new HerdrNotificationController({
      present: (payload) => {
        presented.push({ address: payload.address, state: payload.state })
        return () => {}
      },
      onNavigateTerminal: () => {},
      isWindowFocused: () => false,
      isHerdrFrontmost: async () => false,
      getSettings: () => ({
        suppressWhenHerdrFrontmost: false,
        notifyOnTurnComplete: true,
        mutedTerminals: [],
        mutedSpaces: [],
      }),
      env: {},
    })
    const makeSnap = (terms: HerdrTerminal[]): HerdrSnapshot => ({
      connection: 'connected',
      socketPath: '/tmp/h.sock',
      version: '0.1.24',
      coreName: 'local',
      features: [],
      terminals: terms,
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    })
    const baseTerminals = (
      state: 'working' | 'blocked' | 'done',
      ms: number,
    ): HerdrTerminal[] => [
      makeTerminal('proj-main', {
        labels: {
          [PROJECT_LABEL_KEY]: 'vela-core',
          [PROJECT_ROLE_LABEL_KEY]: 'main',
        },
        status: { state, app: 'claude', msg: `Main ${state}` },
        status_ms: ms,
      }),
      makeTerminal('proj-worker', {
        labels: {
          [PROJECT_LABEL_KEY]: 'vela-core',
          [PROJECT_ROLE_LABEL_KEY]: 'thread',
        },
        status: { state, app: 'codex', msg: `Worker ${state}` },
        status_ms: ms,
      }),
      makeTerminal('proj-archive', {
        labels: {
          [PROJECT_LABEL_KEY]: 'vela-core',
          [PROJECT_ROLE_LABEL_KEY]: 'main_archive',
        },
        status: { state, app: 'claude', msg: `Archive ${state}` },
        status_ms: ms,
      }),
      makeTerminal('proj-unlabeled', {
        labels: { [PROJECT_LABEL_KEY]: 'vela-core' },
        status: { state, app: 'codex', msg: `Unlabeled ${state}` },
        status_ms: ms,
      }),
      makeTerminal('solo-1', {
        status: { state, app: 'codex', msg: `Solo ${state}` },
        status_ms: ms,
      }),
    ]
    controller.observeSnapshot(makeSnap(baseTerminals('working', 100)))
    controller.observeSnapshot(makeSnap(baseTerminals('blocked', 200)))
    controller.observeSnapshot(makeSnap(baseTerminals('working', 300)))
    controller.observeSnapshot(makeSnap(baseTerminals('done', 400)))
    await Bun.sleep(25)
    controller.dispose()

    expect(
      presented.filter((p) => p.address === 'proj-main').map((p) => p.state),
    ).toEqual(['blocked', 'done'])
    expect(
      presented.filter((p) => p.address === 'solo-1').map((p) => p.state),
    ).toEqual(['blocked', 'done'])
    const addresses = presented.map((p) => p.address)
    expect(addresses).not.toContain('proj-worker')
    expect(addresses).not.toContain('proj-archive')
    expect(addresses).not.toContain('proj-unlabeled')

    // Click-routing helper opens Project workspace for live Main Coordinators only
    const mainTerms = baseTerminals('working', 100)
    const sampleProject = makeProject({
      slug: 'vela-core',
      mainTerminalAddress: 'proj-main',
    })
    expect(
      resolveProjectMainSlugForTerminal(
        'proj-main',
        [sampleProject],
        mainTerms,
      ),
    ).toBe('vela-core')
    expect(resolveProjectMainSlugForTerminal('proj-main', [], mainTerms)).toBe(
      'vela-core',
    )
    expect(
      resolveProjectMainSlugForTerminal(
        'proj-worker',
        [sampleProject],
        mainTerms,
      ),
    ).toBeNull()
    expect(
      resolveProjectMainSlugForTerminal(
        'proj-archive',
        [sampleProject],
        mainTerms,
      ),
    ).toBeNull()
    expect(
      resolveProjectMainSlugForTerminal('solo-1', [sampleProject], mainTerms),
    ).toBeNull()
  })

  test('resolveSubmittedRoutineEngine preserves model & effort when engine is unchanged and resets when changed', () => {
    const initial = {
      engine: 'claude' as const,
      model: 'claude-sonnet-4-6',
      effort: 'high' as const,
    }
    expect(resolveSubmittedRoutineEngine('claude', initial)).toEqual(initial)
    expect(resolveSubmittedRoutineEngine('codex', initial)).toEqual({
      engine: 'codex',
    })
    expect(
      resolveSubmittedRoutineEngine('__default__', initial),
    ).toBeUndefined()
    expect(resolveSubmittedRoutineEngine('pi', undefined)).toEqual({
      engine: 'pi',
    })
  })

  test('homeSummary counts Projects v2 projects and excludes project-owned terminals from standalone agents count', () => {
    const t = createTranslator('en')
    const snap = {
      ready: true,
      projects: [],
      sessions: {},
      messages: {},
      connections: {},
    } as unknown as Snapshot
    const herdrSnap: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/h.sock',
      version: '0.1.24',
      coreName: 'local',
      features: [],
      terminals: [
        makeTerminal('proj-t1', {
          labels: { [PROJECT_LABEL_KEY]: 'vela-core' },
        }),
        makeTerminal('solo-1'),
      ],
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }
    const summary = homeSummary(snap, t, herdrSnap, {
      projectCount: 2,
      workingCount: 1,
    })
    expect(summary).toContain('2 projects')
    expect(summary).toContain('1 session running')
    expect(summary).toContain('1 agent live')
  })
})
