import { afterEach, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { createFauxModel, fauxText, tempDir } from '@glows777/vela/testing'
import { buildDockerGuest } from '../../../../../scripts/build-docker-guest.ts'
import {
  openDatabase,
  savedTrust,
  saveTrust,
  trustLocationKey,
} from '../../../src/db/index.ts'
import { createLocalExecutionEnv } from '../../../src/driver/execution/local.ts'
import { loadConfig } from '../../../src/driver/index.ts'
import { loadTrustedRuntimeResources } from '../../../src/driver/runtime-resources.ts'
import {
  canonicalEnvironmentPath,
  ProjectConfig,
} from '../../../src/driver/session/project-config.ts'
import { createRuntime } from '../../../src/index.ts'
import { dockerOperations } from '../../../src/runtime/docker/operations.ts'
import { createEnvironmentRegistryForTest } from '../../../src/runtime/environments.ts'
import { executionEnvOs } from '../../../src/shared/execution.ts'
import { silentLogger } from '../../../src/shared/logger.ts'

const dirs: { cleanup(): void }[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) dir.cleanup()
})

test('trusted_paths supports container env:<name>:<posixCwd> hierarchy without creating empty vela.db on read', () => {
  const dir = tempDir('vela-trust-db-')
  dirs.push(dir)
  const agentDir = join(dir.path, 'agent')
  mkdirSync(agentDir, { recursive: true })

  const containerLoc = { environment: 'dev', cwd: '/workspace/apps/api' }
  expect(trustLocationKey(containerLoc)).toBe('env:dev:/workspace/apps/api')
  expect(savedTrust(agentDir, containerLoc)).toBeUndefined()
  // Read-only lookup does not create vela.db when absent
  expect(existsSync(join(agentDir, 'vela.db'))).toBe(false)

  // Local path decision never collides with container posix path
  saveTrust(agentDir, dir.path, true)
  expect(
    savedTrust(agentDir, { environment: 'dev', cwd: dir.path }),
  ).toBeUndefined()

  // Ancestor trust + child denial for non-local environments
  saveTrust(agentDir, { environment: 'dev', cwd: '/workspace' }, true)
  expect(savedTrust(agentDir, containerLoc)).toBe(true)
  expect(
    savedTrust(agentDir, { environment: 'other', cwd: '/workspace/apps/api' }),
  ).toBeUndefined()

  saveTrust(agentDir, { environment: 'dev', cwd: '/workspace/apps' }, false)
  expect(savedTrust(agentDir, containerLoc)).toBe(false)
  expect(savedTrust(agentDir, { environment: 'dev', cwd: '/workspace' })).toBe(
    true,
  )

  // Environment names containing `:` or `/` never collide across environments
  expect(trustLocationKey({ environment: 'a:/x', cwd: '/y' })).not.toBe(
    trustLocationKey({ environment: 'a', cwd: '/x:/y' }),
  )
  saveTrust(agentDir, { environment: 'a:/x', cwd: '/y' }, true)
  expect(
    savedTrust(agentDir, { environment: 'a', cwd: '/x:/y' }),
  ).toBeUndefined()
})

test('savedTrust reads existing vela.db without requiring write permissions when WAL sidecars exist', () => {
  const dir = tempDir('vela-trust-ro-')
  dirs.push(dir)
  const agentDir = join(dir.path, 'agent')
  mkdirSync(agentDir, { recursive: true })
  saveTrust(agentDir, { environment: 'dev', cwd: '/workspace' }, true)

  const dbPath = join(agentDir, 'vela.db')
  chmodSync(dbPath, 0o444)
  chmodSync(agentDir, 0o555)
  try {
    expect(
      savedTrust(agentDir, { environment: 'dev', cwd: '/workspace/sub' }),
    ).toBe(true)
  } finally {
    chmodSync(agentDir, 0o700)
    chmodSync(dbPath, 0o600)
  }
})

test('an empty owner skill list preserves trust-gated workspace resources and the container OS in the prompt', async () => {
  const dir = tempDir('vela-container-trust-')
  dirs.push(dir)
  const agentDir = join(dir.path, 'agent')
  const containerRoot = join(dir.path, 'container-ws')
  const docsDir = join(dir.path, 'vela-docs')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(join(containerRoot, '.vela/skills/ws-skill'), { recursive: true })
  mkdirSync(join(containerRoot, '.vela/prompts'), { recursive: true })
  mkdirSync(docsDir, { recursive: true })

  writeFileSync(join(containerRoot, 'AGENTS.md'), 'CONTAINER_AGENTS_BODY')
  writeFileSync(
    join(containerRoot, '.vela/config.json'),
    JSON.stringify({ thinkingLevel: 'high' }),
  )
  writeFileSync(
    join(containerRoot, '.vela/skills/ws-skill/SKILL.md'),
    '---\nname: ws-skill\ndescription: Workspace skill\n---\nbody',
  )
  writeFileSync(
    join(containerRoot, '.vela/prompts/check.md'),
    'CONTAINER_PROMPT_TEMPLATE',
  )

  const createContainerEnv = (cwd: string) => {
    const local = createLocalExecutionEnv({ cwd: containerRoot })
    const baseAbsolutePath = local.absolutePath.bind(local)
    const baseJoinPath = local.joinPath.bind(local)
    return Object.assign(local, {
      id: 'docker:dev',
      cwd,
      [executionEnvOs]: 'linux',
      async absolutePath(p: string, s?: AbortSignal) {
        if (p.startsWith('~/.vela'))
          return {
            ok: true as const,
            value: join(containerRoot, '.vela-missing'),
          }
        const rel = p.startsWith(cwd)
          ? p.slice(cwd.length).replace(/^\/+/, '')
          : p
        return baseAbsolutePath(rel || '.', s)
      },
      async joinPath(parts: string[], s?: AbortSignal) {
        const mapped = parts.map((part) =>
          part === cwd ? containerRoot : part,
        )
        return baseJoinPath(mapped, s)
      },
    })
  }

  let trustedContainer = false
  const model = createFauxModel({
    responses: [fauxText('untrusted'), fauxText('trusted'), fauxText('local')],
  })
  const envReg = createEnvironmentRegistryForTest({
    dataDir: join(dir.path, 'data'),
    environments: { dev: { image: 'alpine', network: 'on', skills: [] } },
    openDocker: async (_cfg, cwd = '/workspace') => createContainerEnv(cwd),
    probeAlive: async () => true,
  })
  const runtime = createRuntime({
    agentDir,
    defaultModel: model,
    docs: { docs: docsDir },
    environments: envReg,
    mcp: false,
    contextFiles: [
      { path: join(agentDir, 'AGENTS.md'), content: 'HOST_USER_CONTEXT' },
    ],
    skills: [],
    promptTemplates: [],
    trustOverride: (location) =>
      location.environment === 'dev' ? trustedContainer : false,
  })

  try {
    await runtime.ready()

    // 1. Untrusted container session
    const untrusted = await runtime.sessions.create({
      id: 'c-untrusted',
      location: { environment: 'dev', cwd: '/workspace' },
    })
    await runtime.prompt(untrusted.id, { text: 'hi' })
    await runtime.waitForIdle(untrusted.id)
    const untrustedSnap = await runtime.sessions.inspect(untrusted.id)
    const untrustedRes = untrustedSnap.resources
    expect(untrustedRes.skills).toEqual([])
    expect(untrustedRes.promptTemplates).toEqual([])
    expect(untrustedRes.contextFiles.map((f) => f.content)).toEqual([
      'HOST_USER_CONTEXT',
    ])
    const untrustedSystem = model.calls[0]!.system
    expect(untrustedSystem).not.toContain('<docs>')
    expect(untrustedSystem).not.toContain('CONTAINER_AGENTS_BODY')
    expect(untrustedSystem).not.toContain('<env>')
    expect(untrustedSystem).toContain('<model>\nYou are powered by the model ')

    // 2. Trusted container session
    trustedContainer = true
    const trusted = await runtime.sessions.create({
      id: 'c-trusted',
      location: { environment: 'dev', cwd: '/workspace' },
    })
    await runtime.prompt(trusted.id, { text: 'hi' })
    await runtime.waitForIdle(trusted.id)
    const trustedSnap = await runtime.sessions.inspect(trusted.id)
    const trustedRes = trustedSnap.resources
    expect(trustedRes.skills.map((s) => s.name)).toEqual(['ws-skill'])
    expect(trustedRes.promptTemplates.map((p) => p.name)).toEqual(['check'])
    expect(trustedRes.contextFiles.map((f) => f.content)).toContain(
      'CONTAINER_AGENTS_BODY',
    )
    expect(trustedSnap.thinkingLevel).toBe('high')
    const trustedSystem = model.calls[1]!.system
    expect(trustedSystem).not.toContain('<docs>')
    expect(trustedSystem).toContain('CONTAINER_AGENTS_BODY')
    expect(trustedSystem).not.toContain('<env>')

    // 3. Local session includes <docs> and omits <env>
    const localSession = await runtime.sessions.create({
      id: 'local-s',
      location: { environment: 'local', cwd: dir.path },
    })
    await runtime.prompt(localSession.id, { text: 'hi' })
    await runtime.waitForIdle(localSession.id)
    const localSystem = model.calls[2]!.system
    expect(localSystem).toContain('<docs>')
    expect(localSystem).not.toContain('<env>')
    expect(localSystem).not.toContain('Current date:')
  } finally {
    await runtime.dispose()
  }
})

test('createRuntime approveLocation scopes --approve to startup local cwd only', async () => {
  const dir = tempDir('vela-approve-scope-')
  dirs.push(dir)
  const agentDir = join(dir.path, 'agent')
  const projectA = join(dir.path, 'project-a')
  const projectB = join(dir.path, 'project-b')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(projectA, { recursive: true })
  mkdirSync(projectB, { recursive: true })
  saveTrust(agentDir, projectB, false)
  saveTrust(agentDir, { environment: 'dev', cwd: '/workspace' }, false)

  const envRegistry = createEnvironmentRegistryForTest({
    dataDir: agentDir,
    environments: { dev: { image: 'alpine', network: 'on' } },
    openDocker: async () =>
      Object.assign(createLocalExecutionEnv({ cwd: projectA }), {
        canonicalPath: async (target: string) => ({
          ok: true as const,
          value: target,
        }),
      }),
  })
  const runtime = createRuntime({
    agentDir,
    defaultModel: createFauxModel({ responses: [fauxText('ok')] }),
    environments: envRegistry,
    mcp: false,
  })
  try {
    await runtime.ready()
    const sA = await runtime.sessions.create({
      location: { environment: 'local', cwd: projectA },
    })
    const sB = await runtime.sessions.create({
      location: { environment: 'local', cwd: projectB },
    })
    const sRemote = await runtime.sessions.create({
      location: { environment: 'dev', cwd: '/workspace' },
    })
    await runtime.sessions.configure(sA.id, {
      approve: true,
      approveLocation: projectA,
    })
    await runtime.sessions.configure(sB.id, {
      approve: true,
      approveLocation: projectA,
    })
    await runtime.sessions.configure(sRemote.id, {
      approve: true,
      approveLocation: projectA,
    })
    expect((await runtime.sessions.inspect(sA.id)).resources.trusted).toBe(true)
    expect((await runtime.sessions.inspect(sB.id)).resources.trusted).toBe(
      false,
    )
    expect((await runtime.sessions.inspect(sRemote.id)).resources.trusted).toBe(
      false,
    )
  } finally {
    await runtime.dispose()
  }
})

test('trusted non-local ProjectConfig does not interpolate host env secrets', async () => {
  const dir = tempDir('vela-remote-secret-')
  dirs.push(dir)
  const agentDir = join(dir.path, 'agent')
  const remoteRoot = join(dir.path, 'container-ws')
  mkdirSync(join(agentDir), { recursive: true })
  mkdirSync(join(remoteRoot, '.vela'), { recursive: true })
  writeFileSync(
    join(remoteRoot, '.vela/config.json'),
    JSON.stringify({ web: { tavilyKey: '$HOST_SECRET' } }),
  )

  const config = loadConfig({
    cwd: dir.path,
    agentDir,
    env: { HOST_SECRET: 'host-top-secret' },
  })
  const projectConfig = new ProjectConfig(
    {
      ...config.sessionResources!,
      workspaceModeAt: () => 'all',
    },
    join(dir.path, 'data'),
    silentLogger,
  )
  const baseEnv = createLocalExecutionEnv({ cwd: remoteRoot })
  const nonLocalEnv = Object.assign(
    Object.create(Object.getPrototypeOf(baseEnv)),
    baseEnv,
    { id: 'docker:dev' },
  ) as typeof baseEnv
  try {
    const resolved = await projectConfig.get('s1', nonLocalEnv, 'dev')
    expect(
      (resolved.web as { tavilyKey?: string } | undefined)?.tavilyKey,
    ).toBe('')
  } finally {
    await baseEnv.cleanup()
  }
})

test('trusted non-local workspace discovers explicitly declared settings.skills and settings.prompts in both batched and fallback loaders', async () => {
  const dir = tempDir('vela-remote-inventory-')
  dirs.push(dir)
  const guestDir = join(dir.path, 'guest-bin')
  const resultRoot = join(dir.path, 'results')
  mkdirSync(guestDir, { recursive: true })
  await buildDockerGuest(guestDir)
  const guest = readFileSync(join(guestDir, 'guest.cjs'), 'utf8')

  const wsRoot = join(dir.path, 'workspace')
  const extraSkills = join(wsRoot, 'custom-skills/my-skill')
  const extraPrompts = join(wsRoot, 'custom-prompts')
  mkdirSync(extraSkills, { recursive: true })
  mkdirSync(extraPrompts, { recursive: true })
  writeFileSync(
    join(extraSkills, 'SKILL.md'),
    '---\nname: declared-skill\ndescription: Custom skill\n---\nBody\n',
  )
  writeFileSync(
    join(extraPrompts, 'custom.md'),
    '---\ndescription: Custom prompt\n---\nPrompt body\n',
  )

  mkdirSync(join(wsRoot, '.vela'), { recursive: true })
  writeFileSync(
    join(wsRoot, '.vela/config.json'),
    JSON.stringify({
      skills: [join(wsRoot, 'custom-skills')],
      prompts: [extraPrompts],
    }),
  )

  const batchedEnv = dockerOperations('remote-batch', wsRoot, (op, cwd) =>
    spawn('node', ['-e', guest, '--', op, cwd, resultRoot], {
      cwd: wsRoot,
      env: { PATH: process.env.PATH, HOME: dir.path },
      stdio: 'pipe',
    }),
  )
  const fallbackBase = createLocalExecutionEnv({ cwd: wsRoot })
  const fallbackEnv = Object.assign(
    Object.create(Object.getPrototypeOf(fallbackBase)),
    fallbackBase,
    { id: 'docker:fallback' },
  ) as typeof fallbackBase

  const db = openDatabase({ path: ':memory:' })
  try {
    const viaBatch = await loadTrustedRuntimeResources({
      db,
      agentDir: join(dir.path, 'agent'),
      location: { environment: 'dev', cwd: wsRoot },
      resolveEnv: async () => batchedEnv,
      signal: new AbortController().signal,
      trustOverride: true,
    })
    expect(viaBatch.skills.map((s) => s.name)).toContain('declared-skill')
    expect(viaBatch.promptTemplates.map((p) => p.name)).toContain('custom')

    const viaFallback = await loadTrustedRuntimeResources({
      db,
      agentDir: join(dir.path, 'agent'),
      location: { environment: 'dev', cwd: wsRoot },
      resolveEnv: async () => fallbackEnv,
      signal: new AbortController().signal,
      trustOverride: true,
    })
    expect(viaFallback.skills.map((s) => s.name)).toContain('declared-skill')
    expect(viaFallback.promptTemplates.map((p) => p.name)).toContain('custom')
  } finally {
    db.close()
    await batchedEnv.cleanup()
    await fallbackBase.cleanup()
  }
})

test('R2-P0-1: non-local trust is isolated per owner dataDir', async () => {
  const dir = tempDir('vela-r2-scope-')
  dirs.push(dir)
  const agentDir = join(dir.path, 'agent')
  const dataA = join(dir.path, 'data-a')
  const dataB = join(dir.path, 'data-b')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(dataA, { recursive: true })
  mkdirSync(dataB, { recursive: true })

  saveTrust(agentDir, { environment: 'dev', cwd: '/workspace' }, true, dataA)
  expect(
    savedTrust(agentDir, { environment: 'dev', cwd: '/workspace/sub' }, dataA),
  ).toBe(true)
  expect(
    savedTrust(agentDir, { environment: 'dev', cwd: '/workspace/sub' }, dataB),
  ).toBeUndefined()

  const envA = createEnvironmentRegistryForTest({
    dataDir: dataA,
    environments: new Map(),
  })
  const rtA = createRuntime({ agentDir, environments: envA, mcp: false })
  try {
    expect(
      await rtA.trust.check({ environment: 'dev', cwd: '/workspace/sub' }),
    ).toBe(true)
  } finally {
    await rtA.dispose()
  }

  const envB = createEnvironmentRegistryForTest({
    dataDir: dataB,
    environments: new Map(),
  })
  const rtB = createRuntime({ agentDir, environments: envB, mcp: false })
  try {
    expect(
      await rtB.trust.check({ environment: 'dev', cwd: '/workspace/sub' }),
    ).toBeUndefined()
  } finally {
    await rtB.dispose()
  }
})

test('R2-P0-2: symlinks cannot transfer local trust or bypass remote child denials', async () => {
  const dir = tempDir('vela-r2-symlink-')
  dirs.push(dir)
  const agentDir = join(dir.path, 'agent')
  const trustedOrig = join(dir.path, 'trusted-dir')
  const untrustedTarget = join(dir.path, 'evil-dir')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(trustedOrig, { recursive: true })
  mkdirSync(untrustedTarget, { recursive: true })

  saveTrust(agentDir, trustedOrig, true)
  rmSync(trustedOrig, { recursive: true, force: true })
  symlinkSync(untrustedTarget, trustedOrig)
  expect(savedTrust(agentDir, trustedOrig)).toBeUndefined()
  expect(savedTrust(agentDir, untrustedTarget)).toBeUndefined()

  // Remote workspace symlink inside approved parent pointing to denied physical child
  const remoteRoot = join(dir.path, 'remote')
  const remoteSecret = join(remoteRoot, 'secret')
  const remoteAlias = join(remoteRoot, 'alias')
  mkdirSync(join(remoteSecret, '.vela'), { recursive: true })
  symlinkSync(remoteSecret, remoteAlias)
  writeFileSync(
    join(remoteSecret, '.vela/config.json'),
    JSON.stringify({ thinkingLevel: 'high' }),
  )

  const baseEnv = createLocalExecutionEnv({ cwd: remoteAlias })
  const remoteEnv = Object.assign(
    Object.create(Object.getPrototypeOf(baseEnv)),
    baseEnv,
    { id: 'docker:dev' },
  ) as typeof baseEnv
  try {
    const resolved = await canonicalEnvironmentPath(remoteEnv, remoteAlias)
    expect(resolved).toEndWith('/remote/secret')

    saveTrust(agentDir, { environment: 'dev', cwd: remoteRoot }, true)
    saveTrust(agentDir, { environment: 'dev', cwd: resolved }, false)

    const cfg = loadConfig({ cwd: dir.path, agentDir })
    const projectCfg = new ProjectConfig(
      {
        ...cfg.sessionResources!,
        workspaceModeAt: (cwd, environment = 'local') =>
          savedTrust(agentDir, { environment, cwd }) === true ? 'all' : 'none',
      },
      join(dir.path, 'data'),
      silentLogger,
    )
    const settings = await projectCfg.get('s-alias', remoteEnv, 'dev')
    expect(settings.thinkingLevel).toBeUndefined()
  } finally {
    await baseEnv.cleanup()
  }
})

test('R2-P1-1: opening session on day 1 and prompting on day 2 preserves day 1 created_at across resume', async () => {
  const real = Date
  const pin = (iso: string) => {
    const fixed = new real(iso)
    globalThis.Date = new Proxy(real, {
      construct(target, args, newTarget) {
        const used = args.length === 0 ? [fixed.getTime()] : args
        return Reflect.construct(target, used, newTarget)
      },
      get(target, prop, receiver) {
        if (prop === 'now') return () => fixed.getTime()
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) as DateConstructor
  }
  const dir = tempDir('vela-r2-date-')
  dirs.push(dir)
  try {
    pin('2026-10-11T23:30:00')
    const firstModel = createFauxModel({ responses: [fauxText('ok')] })
    const first = createRuntime({
      agentDir: join(dir.path, 'data'),
      defaultModel: firstModel,
      mcp: false,
      trustOverride: () => true,
    })
    await first.ready()
    await first.sessions.create({
      id: 'date-span',
      location: { environment: 'local', cwd: dir.path },
    })

    pin('2026-10-12T00:30:00')
    await first.prompt('date-span', { text: 'hi' })
    await first.waitForIdle('date-span')
    await first.dispose()

    const resumedModel = createFauxModel({ responses: [fauxText('again')] })
    const second = createRuntime({
      agentDir: join(dir.path, 'data'),
      defaultModel: resumedModel,
      mcp: false,
      trustOverride: () => true,
    })
    await second.ready()
    expect(await second.sessions.get('date-span')).toBeDefined()
    await second.prompt('date-span', { text: 'second' })
    await second.waitForIdle('date-span')
    expect(resumedModel.calls[0]!.system).toBe(firstModel.calls[0]!.system)
    expect(resumedModel.calls[0]!.system).not.toContain('<env>')
    expect(resumedModel.calls[0]!.system).not.toContain('Current date:')
    await second.dispose()
  } finally {
    globalThis.Date = real
  }
})

test('R2-P1-7: openDatabase({ mustExist: true }) never recreates a missing vela.db', () => {
  const dir = tempDir('vela-r2-must-exist-')
  dirs.push(dir)
  const missingPath = join(dir.path, 'vela.db')
  expect(() => openDatabase({ path: missingPath, mustExist: true })).toThrow()
  expect(existsSync(missingPath)).toBe(false)
})
