import { afterEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createFauxModel, fauxText, tempDir } from '@glows777/vela/testing'
import {
  openDatabase,
  savedTrust,
  saveTrust,
  trustLocationKey,
} from '../../../src/db/index.ts'
import { createRuntime } from '../../../src/index.ts'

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

test('local session includes <docs> and omits <env> and current date', async () => {
  const dir = tempDir('vela-local-docs-')
  dirs.push(dir)
  const agentDir = join(dir.path, 'agent')
  const docsDir = join(dir.path, 'vela-docs')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(docsDir, { recursive: true })

  const model = createFauxModel({
    responses: [fauxText('local')],
  })
  const runtime = createRuntime({
    agentDir,
    defaultModel: model,
    docs: { docs: docsDir },
    mcp: false,
    skills: [],
    promptTemplates: [],
    trustOverride: () => false,
  })
  try {
    await runtime.ready()
    const localSession = await runtime.sessions.create({
      id: 'local-s',
      location: { environment: 'local', cwd: dir.path },
    })
    await runtime.prompt(localSession.id, { text: 'hi' })
    await runtime.waitForIdle(localSession.id)
    const localSystem = model.calls[0]!.system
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

  const runtime = createRuntime({
    agentDir,
    defaultModel: createFauxModel({ responses: [fauxText('ok')] }),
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
    await runtime.sessions.configure(sA.id, {
      approve: true,
      approveLocation: projectA,
    })
    await runtime.sessions.configure(sB.id, {
      approve: true,
      approveLocation: projectA,
    })
    expect((await runtime.sessions.inspect(sA.id)).resources.trusted).toBe(true)
    expect((await runtime.sessions.inspect(sB.id)).resources.trusted).toBe(
      false,
    )
  } finally {
    await runtime.dispose()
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
})

test('R2-P0-2: symlinks cannot transfer local trust', async () => {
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
