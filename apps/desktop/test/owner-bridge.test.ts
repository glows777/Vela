import { afterEach, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import { createFauxModel } from '@glows777/vela/testing'
import {
  loadPreferences,
  normalizeWorkspacePreferences,
  pinWorkspacePreference,
  savePreferences,
} from '../src/main/preferences.ts'
import { createDesktopSession } from '../src/main/runtime-bridge.ts'
import { listDesktopProjects } from '../src/main/runtime-listing.ts'
import {
  handleDesktopOwnerRequest,
  isAllowedRevealPath,
  resolveWorkspaceSessionDefaults,
} from '../src/main/runtime-owner.ts'
import {
  collectSettledMemoryScopes,
  filterMemoryNotes,
  flattenMemoryLintIssues,
  formatMemoryScopeLabel,
  memoryNoteKey,
  shouldSyncMemoryDraft,
} from '../src/renderer/memory/memory-model.ts'
import { buildEnvironmentDefinition } from '../src/renderer/settings/environment-model.ts'
import type { LocalProject, MemoryNote } from '../src/shared/bridge.ts'
import { createTranslator } from '../src/shared/i18n/index.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('normalizeWorkspacePreferences and preferences persistence preserve valid workspace overrides', () => {
  const userDataDir = tempDir('vela-owner-prefs-')
  const wsDir = join(userDataDir, 'my-repo')
  mkdirSync(wsDir)
  const canonical = realpathSync(wsDir)

  const normalized = normalizeWorkspacePreferences({
    [`${wsDir}/`]: {
      name: '  Website  ',
      defaultModel: 'openai/gpt-5',
    },
    '': { name: 'Ignored' },
  })
  expect(normalized).toEqual({
    [canonical]: {
      name: 'Website',
      defaultModel: 'openai/gpt-5',
    },
  })

  savePreferences({ workspacePreferences: normalized }, userDataDir)
  const loaded = loadPreferences(userDataDir)
  expect(loaded.workspacePreferences).toEqual(normalized)
  expect(resolveWorkspaceSessionDefaults(userDataDir, wsDir)).toEqual({
    model: 'openai/gpt-5',
  })
})

test('isAllowedRevealPath permits descendants of allowed roots and rejects outside paths', () => {
  const root = tempDir('vela-reveal-root-')
  const sub = join(root, 'nested', 'file.log')
  const outside = tempDir('vela-reveal-outside-')

  expect(isAllowedRevealPath(root, [root])).toBe(true)
  expect(isAllowedRevealPath(sub, [root])).toBe(true)
  expect(isAllowedRevealPath(join(outside, 'secret.txt'), [root])).toBe(false)
  expect(isAllowedRevealPath('relative/path.txt', [root])).toBe(false)
  expect(isAllowedRevealPath(`${root}-sibling/file.txt`, [root])).toBe(false)
  expect(isAllowedRevealPath('/', ['/'])).toBe(false)
  expect(isAllowedRevealPath('/etc/passwd', ['/'])).toBe(false)
  expect(isAllowedRevealPath('/', [root])).toBe(false)
})

test('Quick chat at homeDir or root does not allowlist home/root for revealPath or openFolderInApp (#941)', async () => {
  const prevHome = process.env.VELA_DESKTOP_HOME
  const fakeHome = tempDir('vela-home-allow-')
  const secretDir = join(fakeHome, 'secret')
  const projectDir = tempDir('vela-proj-allow-')
  const worktreeDir = tempDir('vela-wt-allow-')
  const archivedWorktreeDir = tempDir('vela-wt-archived-')
  const quickWorkspace = tempDir('vela-quick-ws-')
  const agentDir = tempDir('vela-agent-allow-')
  const userDataDir = tempDir('vela-user-allow-')
  const homeLink = join(tempDir('vela-link-allow-'), 'home-link')
  mkdirSync(secretDir)
  symlinkSync(fakeHome, homeLink)
  process.env.VELA_DESKTOP_HOME = fakeHome
  cleanups.push(() => {
    if (prevHome === undefined) delete process.env.VELA_DESKTOP_HOME
    else process.env.VELA_DESKTOP_HOME = prevHome
  })

  const fakeRt = {
    settings: { get: async () => ({ folder: agentDir }) },
    projects: {
      list: async () => [
        {
          id: 'p-local',
          cwd: projectDir,
          defaultLocation: { environment: 'local', cwd: projectDir },
        },
      ],
    },
    bindings: { list: async () => [] },
    worktrees: {
      list: async () => [
        {
          id: 'wt-1',
          projectId: 'p-local',
          environment: 'local',
          path: worktreeDir,
          status: 'active',
        },
        {
          id: 'wt-archived-proj',
          projectId: 'p-archived',
          environment: 'local',
          path: archivedWorktreeDir,
          status: 'active',
        },
      ],
    },
    sessions: {
      list: async () => [
        {
          id: 'q-home',
          projectId: null,
          location: { environment: 'local', cwd: fakeHome },
        },
        {
          id: 'q-home-link',
          projectId: null,
          location: { environment: 'local', cwd: homeLink },
        },
        {
          id: 'q-root',
          projectId: null,
          location: { environment: 'local', cwd: '/' },
        },
        {
          id: 'q-ws',
          projectId: null,
          location: { environment: 'local', cwd: quickWorkspace },
        },
      ],
    },
  } as unknown as import('@glows777/vela').VelaRuntime

  const revealed: string[] = []
  const opened: string[] = []
  const openStub = async (p: string) => {
    opened.push(p)
  }

  for (const blocked of [
    fakeHome,
    secretDir,
    join(secretDir, 'id_rsa'),
    '/',
    archivedWorktreeDir,
  ]) {
    await expect(
      handleDesktopOwnerRequest(
        fakeRt,
        userDataDir,
        { method: 'revealPath', path: blocked },
        (p) => revealed.push(p),
        openStub,
      ),
    ).rejects.toThrow(/outside Vela/i)
    await expect(
      handleDesktopOwnerRequest(
        fakeRt,
        userDataDir,
        { method: 'openFolderInApp', path: blocked, target: 'terminal' },
        (p) => revealed.push(p),
        openStub,
      ),
    ).rejects.toThrow()
  }

  // settings.folder stays allowed for revealPath; local project, active local worktree, and non-home Quick chat work for both.
  await handleDesktopOwnerRequest(
    fakeRt,
    userDataDir,
    { method: 'revealPath', path: join(agentDir, 'daemon.log') },
    (p) => revealed.push(p),
    openStub,
  )
  for (const allowed of [projectDir, worktreeDir, quickWorkspace]) {
    await handleDesktopOwnerRequest(
      fakeRt,
      userDataDir,
      { method: 'revealPath', path: allowed },
      (p) => revealed.push(p),
      openStub,
    )
    await handleDesktopOwnerRequest(
      fakeRt,
      userDataDir,
      { method: 'openFolderInApp', path: allowed, target: 'editor' },
      (p) => revealed.push(p),
      openStub,
    )
  }
  expect(revealed).toHaveLength(4)
  expect(opened).toEqual([
    realpathSync(projectDir),
    realpathSync(worktreeDir),
    realpathSync(quickWorkspace),
  ])

  // Explicitly pinning homeDir restores access to ~ and ~/secret.
  pinWorkspacePreference(fakeHome, userDataDir)
  await handleDesktopOwnerRequest(
    fakeRt,
    userDataDir,
    { method: 'revealPath', path: secretDir },
    (p) => revealed.push(p),
    openStub,
  )
  await handleDesktopOwnerRequest(
    fakeRt,
    userDataDir,
    { method: 'openFolderInApp', path: secretDir, target: 'terminal' },
    (p) => revealed.push(p),
    openStub,
  )
  expect(revealed.at(-1)).toBe(realpathSync(secretDir))
  expect(opened.at(-1)).toBe(realpathSync(secretDir))
})

test('handleDesktopOwnerRequest reads and mutates memory, environments, catalog, and revealPath via VelaRuntime', async () => {
  const agentDir = tempDir('vela-owner-agent-')
  const userDataDir = tempDir('vela-owner-userdata-')
  const rt = await createRuntime({
    agentDir,
    defaultModel: createFauxModel(),
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  const filename = (await handleDesktopOwnerRequest(
    rt,
    userDataDir,
    {
      method: 'saveMemory',
      entry: {
        name: 'Build command',
        type: 'project',
        description: 'Run bun test',
        content: 'Always run bun test before opening PRs.',
      },
      options: { projectId: null },
    },
    () => {},
  )) as string
  expect(filename).toBeTruthy()

  const notes = (await handleDesktopOwnerRequest(
    rt,
    userDataDir,
    { method: 'listMemory', projectId: null },
    () => {},
  )) as MemoryNote[]
  expect(notes.map((n) => n.name)).toEqual(['Build command'])
  expect(notes[0]?.filename).toBe(filename)

  const envs = (await handleDesktopOwnerRequest(
    rt,
    userDataDir,
    { method: 'listEnvironments' },
    () => {},
  )) as Array<{ name: string }>
  expect(envs.some((e) => e.name === 'local')).toBe(true)

  const catalog = (await handleDesktopOwnerRequest(
    rt,
    userDataDir,
    { method: 'hostCatalog' },
    () => {},
  )) as { builtinTools: Array<{ name: string }> }
  expect(catalog.builtinTools.length).toBeGreaterThan(0)

  const revealed: string[] = []
  await handleDesktopOwnerRequest(
    rt,
    userDataDir,
    { method: 'revealPath', path: join(agentDir, 'config.json') },
    (resolved) => revealed.push(resolved),
  )
  expect(revealed).toEqual([join(realpathSync(agentDir), 'config.json')])

  await expect(
    handleDesktopOwnerRequest(
      rt,
      userDataDir,
      { method: 'revealPath', path: '/etc/passwd' },
      () => {},
    ),
  ).rejects.toThrow(/outside Vela/i)

  const deleted = await handleDesktopOwnerRequest(
    rt,
    userDataDir,
    { method: 'deleteMemory', filename, projectId: null },
    () => {},
  )
  expect(deleted).toBe(true)
})

test('memory-model filters notes by scope, category, and query and flattens lint issues', () => {
  const notes: MemoryNote[] = [
    {
      filename: 'a.md',
      name: 'Alpha rule',
      description: 'Use strict types',
      type: 'feedback',
      content: 'Prefer strict types.',
      filePath: '/tmp/a.md',
      projectId: null,
      lastWriteAt: 100,
    },
    {
      filename: 'b.md',
      name: 'Beta note',
      description: 'Project setup',
      type: 'project',
      content: 'Runs on port 3000.',
      filePath: '/tmp/b.md',
      projectId: 'proj-1',
      lastWriteAt: 200,
    },
  ]

  expect(
    filterMemoryNotes(notes, { scope: 'all', category: 'all', query: '' }).map(
      memoryNoteKey,
    ),
  ).toEqual(['proj-1:b.md', 'global:a.md'])

  expect(
    filterMemoryNotes(notes, {
      scope: 'global',
      category: 'feedback',
      query: 'strict',
    }).map((n) => n.filename),
  ).toEqual(['a.md'])

  expect(
    flattenMemoryLintIssues([
      {
        entry: notes[0]!,
        issues: [{ kind: 'stale_path', message: 'Missing foo.ts' }],
      },
    ]),
  ).toEqual([
    {
      key: 'global:a.md:stale_path:Missing foo.ts',
      name: 'Alpha rule',
      message: 'Missing foo.ts',
    },
  ])

  const combined = collectSettledMemoryScopes(
    [
      {
        scopeLabel: 'Global',
        result: { status: 'fulfilled', value: [notes[0]!] },
      },
      {
        scopeLabel: 'Broken project',
        result: { status: 'rejected', reason: new Error('Daemon offline') },
      },
    ],
    (cause) => (cause instanceof Error ? cause.message : String(cause)),
  )
  expect(combined.items).toEqual([notes[0]!])
  expect(combined.errors).toEqual(['Broken project: Daemon offline'])

  expect(shouldSyncMemoryDraft(notes[0], 'global:a.md', false, true)).toBe(
    false,
  )
  expect(shouldSyncMemoryDraft(notes[0], 'global:a.md', false, false)).toBe(
    true,
  )
  expect(shouldSyncMemoryDraft(notes[1], 'global:a.md', false, true)).toBe(
    false,
  )
  expect(shouldSyncMemoryDraft(undefined, 'global:a.md', false, true)).toBe(
    false,
  )
  expect(shouldSyncMemoryDraft(notes[0], undefined, true, false)).toBe(false)
  expect(formatMemoryScopeLabel(null, [])).toBe('Global')
  expect(
    formatMemoryScopeLabel(
      null,
      [],
      createTranslator('zh-Hans')('projects.memory.scopeGlobalShort'),
    ),
  ).toBe('全局')
})

test('buildEnvironmentDefinition omits allowlist when network is not restricted and createDesktopSession rejects host path in Docker', async () => {
  const onDef = buildEnvironmentDefinition({
    editingExisting: true,
    name: 'dev',
    image: 'alpine:3.20',
    network: 'on',
    allowText: 'api.github.com',
    envText: 'NODE_ENV=dev',
    skills: [],
    mcp: [],
    prompts: [],
  })
  expect(onDef.allow).toBeUndefined()
  expect(onDef.env).toEqual({ NODE_ENV: 'dev' })

  const restrictedDef = buildEnvironmentDefinition({
    editingExisting: true,
    name: 'dev',
    image: 'alpine:3.20',
    network: 'restricted',
    allowText: 'api.github.com, registry.npmjs.org',
    envText: '',
    skills: [],
    mcp: [],
    prompts: [],
  })
  expect(restrictedDef.allow).toEqual(['api.github.com', 'registry.npmjs.org'])
  expect(() =>
    buildEnvironmentDefinition(
      {
        editingExisting: false,
        name: 'bad',
        image: 'alpine:3.20',
        network: 'off',
        allowText: '',
        envText: 'INVALID_LINE',
        skills: [],
        mcp: [],
        prompts: [],
      },
      createTranslator('zh-Hans'),
    ),
  ).toThrow(/KEY=VALUE/)

  const agentDir = tempDir('vela-docker-ws-')
  const hostWs = tempDir('vela-host-ws-')
  const rt = await createRuntime({
    agentDir,
    defaultModel: createFauxModel(),
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  await expect(
    createDesktopSession(rt, {
      projectId: null,
      cwd: hostWs,
      environment: 'dev',
    }),
  ).rejects.toThrow(/\/workspace/)
})

test('handleDesktopOwnerRequest resolves Lark root externalId bindings for memory and project queries', async () => {
  const agentDir = tempDir('vela-lark-owner-agent-')
  const userDataDir = tempDir('vela-lark-owner-userdata-')
  const wsDir = tempDir('vela-lark-owner-ws-')
  const rt = await createRuntime({
    agentDir,
    defaultModel: createFauxModel(),
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  const proj = await rt.projects.create({ name: 'Lark Group', cwd: wsDir })
  await rt.bindings.upsert({
    channel: 'lark',
    kind: 'group',
    externalId: 'oc_lark_mem_1',
    projectId: proj.id,
    enabled: true,
  })

  const updatedLark = (await handleDesktopOwnerRequest(
    rt,
    userDataDir,
    {
      method: 'updateProject',
      projectId: 'oc_lark_mem_1',
      patch: { workerEngine: { driver: 'pi', model: 'worker-native' } },
    },
    () => {},
  )) as { sessionId?: string }
  expect(updatedLark.sessionId).toBe(proj.hubSessionId)
  expect((await rt.projects.get(proj.id))?.config).toMatchObject({
    threadDriver: 'pi',
    threadModel: 'worker-native',
  })
  const savedFilename = (await handleDesktopOwnerRequest(
    rt,
    userDataDir,
    {
      method: 'saveMemory',
      entry: {
        name: 'Lark note',
        type: 'project',
        description: 'Group preference',
        content: 'Keep replies short.',
      },
      options: { projectId: 'oc_lark_mem_1' },
    },
    () => {},
  )) as string

  const list = (await handleDesktopOwnerRequest(
    rt,
    userDataDir,
    { method: 'listMemory', projectId: 'oc_lark_mem_1' },
    () => {},
  )) as MemoryNote[]
  expect(list).toHaveLength(1)
  expect(list[0]?.filename).toBe(savedFilename)
  expect(list[0]?.projectId).toBe('oc_lark_mem_1')

  const got = (await handleDesktopOwnerRequest(
    rt,
    userDataDir,
    {
      method: 'getMemory',
      filename: savedFilename,
      projectId: 'oc_lark_mem_1',
    },
    () => {},
  )) as MemoryNote | null
  expect(got?.projectId).toBe('oc_lark_mem_1')
  expect(got?.content).toBe('Keep replies short.')

  const runtimeEntries = await rt.memory.list(proj.id)
  expect(runtimeEntries).toHaveLength(1)
  expect(basename(runtimeEntries[0]!.filePath)).toBe(savedFilename)

  const linted = (await handleDesktopOwnerRequest(
    rt,
    userDataDir,
    { method: 'lintMemory', projectId: 'oc_lark_mem_1' },
    () => {},
  )) as Array<{ entry: MemoryNote; issues: unknown[] }>
  for (const report of linted) {
    expect(report.entry.projectId).toBe('oc_lark_mem_1')
  }

  const instructions = (await handleDesktopOwnerRequest(
    rt,
    userDataDir,
    { method: 'getProjectInstructions', projectId: 'oc_lark_mem_1' },
    () => {},
  )) as { environment: string }
  expect(instructions.environment).toBe('local')

  await handleDesktopOwnerRequest(
    rt,
    userDataDir,
    {
      method: 'deleteMemory',
      filename: savedFilename,
      projectId: 'oc_lark_mem_1',
    },
    () => {},
  )
  const afterDelete = (await handleDesktopOwnerRequest(
    rt,
    userDataDir,
    { method: 'listMemory', projectId: 'oc_lark_mem_1' },
    () => {},
  )) as MemoryNote[]
  expect(afterDelete).toEqual([])

  await expect(
    handleDesktopOwnerRequest(
      rt,
      userDataDir,
      { method: 'listMemory', projectId: proj.id },
      () => {},
    ),
  ).rejects.toThrow(/Unknown project/)
})

test('updateProject switches defaultEnvironment cleanly, persists model/thinking defaults, and validates inputs', async () => {
  const agentDir = tempDir('vela-proj-upd-agent-')
  const userDataDir = tempDir('vela-proj-upd-userdata-')
  const hostWs = tempDir('vela-proj-upd-ws-')
  const rt = await createRuntime({
    agentDir,
    defaultModel: createFauxModel(),
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  const proj = await rt.projects.create({ name: 'Alpha', cwd: hostWs })
  await handleDesktopOwnerRequest(
    rt,
    userDataDir,
    {
      method: 'saveEnvironment',
      name: 'dev',
      definition: {
        image: 'alpine:3.20',
        network: 'restricted',
        allow: ['api.github.com'],
      },
    },
    () => {},
  )

  await expect(
    handleDesktopOwnerRequest(
      rt,
      userDataDir,
      { method: 'updateProject', projectId: proj.id, patch: { name: '   ' } },
      () => {},
    ),
  ).rejects.toThrow(/cannot be empty/)

  await expect(
    handleDesktopOwnerRequest(
      rt,
      userDataDir,
      {
        method: 'updateProject',
        projectId: proj.id,
        patch: { defaultEnvironment: 'missing-env' },
      },
      () => {},
    ),
  ).rejects.toThrow(/Unknown environment/)

  const updatedDocker = (await handleDesktopOwnerRequest(
    rt,
    userDataDir,
    {
      method: 'updateProject',
      projectId: proj.id,
      patch: {
        name: 'Alpha Updated',
        defaultModel: 'openai/gpt-5',
        defaultThinkingLevel: 'high',
        defaultEnvironment: 'dev',
      },
    },
    () => {},
  )) as LocalProject

  expect(updatedDocker.name).toBe('Alpha Updated')
  expect(updatedDocker.defaultModel).toBe('openai/gpt-5')
  expect(updatedDocker.defaultThinkingLevel).toBe('high')
  expect(updatedDocker.location).toEqual({
    environment: 'dev',
    cwd: '/workspace',
  })
  expect(updatedDocker.cwd).toBe('/workspace')

  const listed = await listDesktopProjects(rt)
  const listedAlpha = listed.find((p) => p.id === proj.id) as
    | LocalProject
    | undefined
  expect(listedAlpha?.defaultModel).toBe('openai/gpt-5')
  expect(listedAlpha?.defaultThinkingLevel).toBe('high')
  expect(listedAlpha?.location).toEqual({
    environment: 'dev',
    cwd: '/workspace',
  })

  const restoredLocal = (await handleDesktopOwnerRequest(
    rt,
    userDataDir,
    {
      method: 'updateProject',
      projectId: proj.id,
      patch: { defaultEnvironment: 'local' },
    },
    () => {},
  )) as LocalProject
  expect(restoredLocal.location).toEqual({ environment: 'local', cwd: hostWs })
  expect(restoredLocal.cwd).toBe(hostWs)
})

test('listDesktopProjects reflects checks.hasAgentsMd after saveProjectInstructions', async () => {
  const agentDir = tempDir('vela-agents-check-agent-')
  const userDataDir = tempDir('vela-agents-check-user-')
  const hostWs = tempDir('vela-agents-check-ws-')

  const rt = await createRuntime({
    agentDir,
    models: [{ id: 'anthropic/claude-sonnet-4', apiKey: 'test-key' }],
    streamFn: createFauxModel([{ text: 'ok' }]),
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  const proj = await rt.projects.create({ name: 'Fresh Local', cwd: hostWs })
  const before = (await listDesktopProjects(rt)).find(
    (p): p is LocalProject => p.id === proj.id && p.channel === 'local',
  )
  expect(before?.checks?.hasAgentsMd).toBe(false)

  await handleDesktopOwnerRequest(
    rt,
    userDataDir,
    {
      method: 'saveProjectInstructions',
      projectId: proj.id,
      content: 'Always run tests before replying.',
    },
    () => {},
  )

  const after = (await listDesktopProjects(rt)).find(
    (p): p is LocalProject => p.id === proj.id && p.channel === 'local',
  )
  expect(after?.checks?.hasAgentsMd).toBe(true)
})
