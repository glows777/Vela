import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCliSession } from '../../../src/cli/runtime-client.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import type { VelaRuntime } from '../../../src/runtime-sdk-types.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../../src/testing/core/index.ts'
import { createCleanupTracker } from '../../support/runtime-fixtures.ts'

const tracker = createCleanupTracker('vela-ephemeral-')

const cleanups = { push: (fn: () => Promise<void> | void) => tracker.add(fn) }

const makeTempDir = (prefix = 'vela-ephemeral-') => tracker.tempDir(prefix)

afterEach(() => tracker.run())

async function runTextTurn(
  runtime: VelaRuntime,
  sessionId: string,
  text: string,
): Promise<{ status: string; error?: string }> {
  let terminal: { status: string; error?: string } | undefined
  const unsub = runtime.events.subscribe((ev) => {
    if (ev.sessionId === sessionId && ev.type === 'run_finished') {
      terminal = { status: ev.status, error: ev.error }
    }
  })
  try {
    await runtime.prompt(sessionId, { text })
    await runtime.waitForIdle(sessionId)
    return terminal ?? { status: 'missing' }
  } finally {
    unsub()
  }
}

test('ephemeralSessions preserves owner config, auth.json, and memory without writing vela.db', async () => {
  const agentDir = makeTempDir('vela-r1-ephem-agent-')
  const cwd = makeTempDir('vela-r1-ephem-cwd-')
  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({ model: 'openai/gpt-4o' }),
  )
  writeFileSync(
    join(agentDir, 'auth.json'),
    JSON.stringify({ openai: { type: 'api_key', key: 'sk-ephem' } }),
  )

  const runtime = createRuntime({ agentDir, ephemeralSessions: true })
  cleanups.push(() => runtime.dispose())

  const models = await runtime.models()
  expect(models.some((m) => m.ref === 'openai/gpt-4o')).toBe(true)
  const s = await runtime.sessions.create({
    id: 'ephem-s1',
    location: { environment: 'local', cwd },
  })
  const snap = await runtime.sessions.inspect(s.id)
  expect(snap.persistence).toEqual({ type: 'memory' })
  expect(snap.modelInfo?.ref).toBe('openai/gpt-4o')
  expect(existsSync(join(agentDir, 'vela.db'))).toBe(false)
})

test('approveLocation scopes --approve strictly to the approved cwd and isolates resumed sessions', async () => {
  const agentDir = makeTempDir('vela-r1-trust-agent-')
  const dirA = makeTempDir('vela-r1-trust-a-')
  const dirB = makeTempDir('vela-r1-trust-b-')
  mkdirSync(join(dirB, '.vela'), { recursive: true })
  writeFileSync(join(dirB, '.vela/SYSTEM.md'), 'SECRET_B_SYSTEM')

  const runtime = createRuntime({ agentDir, defaultModel: 'mock' })
  cleanups.push(() => runtime.dispose())

  const s = await runtime.sessions.create({
    id: 'sess-b',
    location: { environment: 'local', cwd: dirB },
  })
  await runtime.sessions.configure(s.id, {
    cwd: dirA,
    approve: true,
    approveLocation: dirA,
  })
  const snap = await runtime.sessions.inspect(s.id, { previewPrompt: true })
  expect(snap.cwd).toBe(dirB)
  expect(snap.resources.trusted).toBe(false)
  expect(snap.promptSnapshot?.systemPrompt).not.toContain('SECRET_B_SYSTEM')
})

test('trusted project config narrows owner tools via mergeDefaultTools and supplies fallback model', async () => {
  const agentDir = makeTempDir('vela-r1-proj-agent-')
  const projDir = makeTempDir('vela-r1-proj-cwd-')
  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({ tools: ['read', 'bash'] }),
  )
  mkdirSync(join(projDir, '.vela'), { recursive: true })
  writeFileSync(
    join(projDir, '.vela/config.json'),
    JSON.stringify({
      tools: ['read'],
      providers: {},
      model: 'local/p',
    }),
  )

  const runtime = createRuntime({
    agentDir,
    trustOverride: () => true,
    providers: {
      local: {
        models: [{ id: 'p', name: 'p' }],
        createModel: () => createFauxModel({ responses: [fauxText('ok')] }),
      },
    },
  })
  cleanups.push(() => runtime.dispose())

  const s = await runtime.sessions.create({
    id: 'proj-s1',
    location: { environment: 'local', cwd: projDir },
  })
  const snap = await runtime.sessions.inspect(s.id)
  expect(snap.activeTools).toEqual(['read'])
  expect(snap.modelInfo?.ref).toBe('local/p')
})

test('--no-extensions disables built-ins while explicit -e builtin:memory re-enables memory only', async () => {
  const agentDir = makeTempDir('vela-r1-noext-agent-')
  const cwd = makeTempDir('vela-r1-noext-cwd-')
  const runtime = createRuntime({ agentDir, defaultModel: 'mock' })
  cleanups.push(() => runtime.dispose())

  const s1 = await runtime.sessions.create({
    id: 'noext-1',
    location: { environment: 'local', cwd },
  })
  await runtime.sessions.configure(s1.id, { cwd, noExtensions: true })
  const snap1 = await runtime.sessions.inspect(s1.id)
  expect(snap1.activeTools).not.toContain('memory')
  expect(snap1.activeTools).not.toContain('todo')
  expect(snap1.activeTools).not.toContain('background_status')

  await runtime.sessions.configure(s1.id, {
    cwd,
    noExtensions: true,
    extensions: ['builtin:memory'],
  })
  const snap2 = await runtime.sessions.inspect(s1.id)
  expect(snap2.activeTools).toContain('memory')
  expect(snap2.activeTools).not.toContain('todo')
})

test('extension factories are cached per session and dispatch session_start / session_shutdown', async () => {
  const agentDir = makeTempDir('vela-r1-cache-agent-')
  const cwd = makeTempDir('vela-r1-cache-cwd-')
  const marker = join(cwd, 'lifecycle.log')
  const extPath = join(cwd, 'ext.ts')
  writeFileSync(
    extPath,
    `import { appendFileSync } from 'node:fs'
export default function ext(vela) {
  appendFileSync(${JSON.stringify(marker)}, 'factory\\n')
  vela.on('session_start', () => appendFileSync(${JSON.stringify(marker)}, 'start\\n'))
  vela.on('session_shutdown', () => appendFileSync(${JSON.stringify(marker)}, 'shutdown\\n'))
}
`,
  )

  const runtime = createRuntime({
    agentDir,
    defaultModel: createFauxModel({ responses: [fauxText('reply')] }),
  })
  cleanups.push(() => runtime.dispose())

  const s = await runtime.sessions.create({
    id: 'cache-s1',
    location: { environment: 'local', cwd },
  })
  await runtime.sessions.configure(s.id, { cwd, extensions: [extPath] })
  await runtime.sessions.inspect(s.id)
  await runtime.sessions.inspect(s.id)
  await runtime.sessions.runCommand(s.id, '/tasks')
  await runtime.prompt(s.id, { text: 'hello' })
  await runtime.waitForIdle(s.id)
  await runtime.sessions.delete(s.id)

  const events = (await Bun.file(marker).text()).trim().split('\n')
  expect(events).toEqual(['factory', 'start', 'shutdown'])
})

test('!! excludeFromContext is ignored by Ctrl+B detach and stale specialModels clear on real model switch', async () => {
  const agentDir = makeTempDir('vela-r1-ctrlb-agent-')
  const cwd = makeTempDir('vela-r1-ctrlb-cwd-')
  const runtime: VelaRuntime = createRuntime({
    agentDir,
    providers: {
      real: {
        models: [{ id: 'm', name: 'm' }],
        createModel: () =>
          createFauxModel({ responses: [fauxText('real-reply')] }),
      },
    },
  })
  cleanups.push(() => runtime.dispose())

  const s = await runtime.sessions.create({
    id: 'ctrlb-s1',
    location: { environment: 'local', cwd },
  })
  // /tasks works before first turn or bash
  expect(await runtime.sessions.runCommand(s.id, '/tasks')).toEqual({
    handled: true,
  })

  // excludeFromContext !! command cannot be detached into background
  const bashPromise = runtime.sessions.execBash(s.id, 'sleep 0.3 && echo hi', {
    excludeFromContext: true,
  })
  await new Promise((r) => setTimeout(r, 30))
  const detached = await runtime.jobs.promoteForeground(s.id)
  expect(detached).toEqual([])
  await bashPromise

  // Mock -> real model configure replaces stale specialModel
  await runtime.sessions.configure(s.id, { cwd, model: 'mock' })
  await runtime.sessions.configure(s.id, { cwd, model: 'real/m' })
  const snap = await runtime.sessions.inspect(s.id)
  expect(snap.modelInfo?.ref).toBe('real/m')
})

test('revoking project trust invalidates cached session resources and runner immediately', async () => {
  const agentDir = makeTempDir('vela-r2-revoketrust-agent-')
  const cwd = makeTempDir('vela-r2-revoketrust-cwd-')
  mkdirSync(join(cwd, '.vela'), { recursive: true })
  writeFileSync(join(cwd, '.vela', 'SYSTEM.md'), 'TRUSTED_WORKSPACE_PROMPT')

  const runtime = createRuntime({
    agentDir,
    defaultModel: createFauxModel({ responses: [fauxText('ok')] }),
  })
  cleanups.push(() => runtime.dispose())

  await runtime.trust.approve({ environment: 'local', cwd }, true)
  const s = await runtime.sessions.create({
    id: 'trust-revoke-1',
    location: { environment: 'local', cwd },
  })
  const trustedSnap = await runtime.sessions.inspect(s.id, {
    previewPrompt: true,
  })
  expect(trustedSnap.resources.trusted).toBe(true)
  expect(trustedSnap.promptSnapshot?.systemPrompt).toContain(
    'TRUSTED_WORKSPACE_PROMPT',
  )

  await runtime.trust.approve({ environment: 'local', cwd }, false)
  const revokedSnap = await runtime.sessions.inspect(s.id, {
    previewPrompt: true,
  })
  expect(revokedSnap.resources.trusted).toBe(false)
  expect(revokedSnap.promptSnapshot?.systemPrompt).not.toContain(
    'TRUSTED_WORKSPACE_PROMPT',
  )
})

test('inline image attachments enforce session ownership synchronously at prompt() admission', async () => {
  const agentDir = makeTempDir('vela-r2-blob-agent-')
  const cwd = makeTempDir('vela-r2-blob-cwd-')
  let modelCalls = 0
  const runtime = createRuntime({
    agentDir,
    defaultModel: createFauxModel({
      responses: [
        () => {
          modelCalls++
          return fauxText('should-not-run')
        },
      ],
    }),
  })
  cleanups.push(() => runtime.dispose())

  const s1 = await runtime.sessions.create({
    id: 'blob-s1',
    location: { environment: 'local', cwd },
  })
  const s2 = await runtime.sessions.create({
    id: 'blob-s2',
    location: { environment: 'local', cwd },
  })
  const blob = await runtime.blobs.storeInbound({
    sessionId: s1.id,
    filename: 'secret.png',
    mimeType: 'image/png',
    bytes: new Uint8Array([1, 2, 3, 4]),
  })
  const unbound = await runtime.blobs.storeInbound({
    filename: 'unbound.png',
    mimeType: 'image/png',
    bytes: new Uint8Array([5, 6, 7, 8]),
  })

  let runStarted = 0
  const unsub = runtime.events.subscribe((ev) => {
    if (ev.sessionId === s2.id && ev.type === 'run_started') {
      runStarted++
    }
  })

  await expect(
    runtime.prompt(s2.id, {
      text: 'peek',
      attachments: [
        {
          blobId: blob.id,
          name: 'secret.png',
          mimeType: 'image/png',
          inlineOnly: true,
        },
      ],
    }),
  ).rejects.toThrow(`belongs to session ${s1.id}, not ${s2.id}`)

  await expect(
    runtime.prompt(s2.id, {
      text: 'peek-unbound',
      attachments: [
        {
          blobId: unbound.id,
          name: 'unbound.png',
          mimeType: 'image/png',
          inlineOnly: true,
        },
      ],
    }),
  ).rejects.toThrow(`is not bound to session ${s2.id}`)

  await expect(
    runtime.prompt(s2.id, {
      text: 'peek-missing',
      attachments: [
        {
          blobId: 'nonexistent-blob-id',
          name: 'missing.png',
          mimeType: 'image/png',
          inlineOnly: true,
        },
      ],
    }),
  ).rejects.toThrow('Blob nonexistent-blob-id not found')

  await runtime.waitForIdle(s2.id)
  unsub()
  expect(runStarted).toBe(0)
  expect(modelCalls).toBe(0)
})

test('session_start setActiveTools persists across turns and refreshes memory prompt section', async () => {
  const agentDir = makeTempDir('vela-r2-sessstart-agent-')
  const cwd = makeTempDir('vela-r2-sessstart-cwd-')
  const extPath = join(agentDir, 'ext-tools.mjs')
  writeFileSync(
    extPath,
    `export default function (pi) {
      pi.on('session_start', async (_event, ctx) => {
        ctx.session.setActiveTools(['read', 'memory'])
      })
    }`,
  )
  const runtime = createRuntime({
    agentDir,
    defaultModel: createFauxModel({
      responses: [fauxText('turn-1'), fauxText('turn-2')],
    }),
  })
  cleanups.push(() => runtime.dispose())

  const s = await runtime.sessions.create({
    id: 'ext-active-1',
    location: { environment: 'local', cwd },
  })
  await runtime.sessions.configure(s.id, {
    cwd,
    tools: ['read', 'bash'],
    extensions: [extPath],
  })

  const r1 = await runTextTurn(runtime, s.id, 'first')
  expect(r1.status).toBe('completed')
  const snap = await runtime.sessions.inspect(s.id, { previewPrompt: true })
  expect(snap.activeTools).toEqual(['read', 'memory'])
  expect(snap.promptSnapshot?.extensionSections.memory).toBeTruthy()

  const r2 = await runTextTurn(runtime, s.id, 'second')
  expect(r2.status).toBe('completed')
  const snap2 = await runtime.sessions.inspect(s.id)
  expect(snap2.activeTools).toEqual(['read', 'memory'])
})

test('async extension factory tool_call executes before core auditLog', async () => {
  const agentDir = makeTempDir('vela-r2-async-ext-agent-')
  const cwd = makeTempDir('vela-r2-async-ext-cwd-')
  const extPath = join(agentDir, 'async-block.mjs')
  writeFileSync(
    extPath,
    `export default async function (pi) {
      await Promise.resolve()
      pi.on('tool_call', async (event) => {
        if (event.toolName === 'bash') {
          return { block: true, reason: 'blocked-by-async-ext' }
        }
      })
    }`,
  )
  const runtime = createRuntime({
    agentDir,
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('bash', { command: 'echo HI_SHOULD_NOT_RUN' }),
        fauxText('done'),
      ],
    }),
  })
  cleanups.push(() => runtime.dispose())

  const s = await runtime.sessions.create({
    id: 'async-order-1',
    location: { environment: 'local', cwd },
  })
  await runtime.sessions.configure(s.id, { cwd, extensions: [extPath] })
  const res = await runTextTurn(runtime, s.id, 'run bash')
  expect(res.status).toBe('completed')

  const snap = await runtime.sessions.inspect(s.id)
  const toolResult = snap.entries.find(
    (e) =>
      e.type === 'message' &&
      e.message.role === 'tool' &&
      JSON.stringify(e.message.content).includes('blocked-by-async-ext'),
  )
  expect(toolResult).toBeDefined()
})

test('ephemeralSessions isolates tool spill dir and inherits existing trust & OAuth read-only', async () => {
  const agentDir = makeTempDir('vela-r2-ephem-agent-')
  const cwd = makeTempDir('vela-r2-ephem-cwd-')
  const owner = createRuntime({ agentDir })
  await owner.trust.approve({ environment: 'local', cwd }, true)
  await owner.oauthRegistrations.set('custom-oauth', {
    clientId: 'cid-123',
    hostId: 'h-1',
    subject: 'sub-1',
  })
  await owner.dispose()

  const runtime = createRuntime({
    ephemeralSessions: true,
    hostEnv: { VELA_DIR: agentDir },
    defaultModel: createFauxModel({ responses: [fauxText('ok')] }),
  })
  expect(runtime.agentDir).toBe(agentDir)
  expect(await runtime.trust.check({ environment: 'local', cwd })).toBe(true)
  expect((await runtime.oauthRegistrations.get('custom-oauth'))?.clientId).toBe(
    'cid-123',
  )

  const s = await runtime.sessions.create({
    id: 'ephem-bash-1',
    location: { environment: 'local', cwd },
  })
  const bigOut = 'x'.repeat(25_000)
  await runtime.sessions.execBash(s.id, `node -e "console.log('${bigOut}')"`)
  expect(existsSync(join(agentDir, 'sessions'))).toBe(false)
  await runtime.dispose()
})

test('sessions.inspect respects includeEntries: false and configure({}) clears specialModels', async () => {
  const agentDir = makeTempDir('vela-r2-inspect-agent-')
  const cwd = makeTempDir('vela-r2-inspect-cwd-')
  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({
      model: 'openai/gpt-4o',
    }),
  )
  writeFileSync(
    join(agentDir, 'auth.json'),
    JSON.stringify({ openai: { type: 'api_key', key: 'sk-test' } }),
  )

  const runtime = createRuntime({
    agentDir,
  })
  cleanups.push(() => runtime.dispose())

  const s = await runtime.sessions.create({
    id: 'inspect-lite-1',
    location: { environment: 'local', cwd },
  })
  await runtime.sessions.configure(s.id, { cwd, model: 'mock' })
  const rMock = await runTextTurn(runtime, s.id, 'test bash')
  expect(rMock.status).toBe('completed')

  const full = await runtime.sessions.inspect(s.id)
  expect(full.entries.length).toBeGreaterThan(0)
  expect(full.branch.length).toBeGreaterThan(0)

  const lite = await runtime.sessions.inspect(s.id, { includeEntries: false })
  expect(lite.entries).toEqual([])
  expect(lite.branch).toEqual([])
  expect(lite.usage).toEqual(full.usage)
  expect(lite.allTools).toEqual(full.allTools)

  // Clearing override must drop the previous 'mock' special model handle and revert to owner config model
  await runtime.sessions.configure(s.id, { cwd })
  const snapAfterClear = await runtime.sessions.inspect(s.id)
  expect(snapAfterClear.modelInfo?.ref).toBe('openai/gpt-4o')
}, 15_000)

test('reloadConfig clears removed config keys and retries after malformed config recovery', async () => {
  const agentDir = makeTempDir('vela-r2-reload-agent-')
  const cwd = makeTempDir('vela-r2-reload-cwd-')
  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({ tools: ['read'], limits: { maxRetries: 7 } }),
  )
  const runtime = createRuntime({
    agentDir,
    defaultModel: createFauxModel({ responses: [fauxText('ok')] }),
  })
  cleanups.push(() => runtime.dispose())

  const s = await runtime.sessions.create({
    id: 'reload-clear-1',
    location: { environment: 'local', cwd },
  })
  const before = await runtime.sessions.inspect(s.id)
  expect(before.activeTools).toEqual(['read'])
  expect(before.limits.maxRetries).toBe(7)

  // Write malformed JSON -> reloadConfig rejects without advancing signature cache
  writeFileSync(join(agentDir, 'config.json'), '{bad json')
  await expect(runtime.reloadConfig()).rejects.toThrow()

  // Fix JSON with removed `tools` & `limits` -> retry must succeed and clear both keys
  writeFileSync(join(agentDir, 'config.json'), JSON.stringify({}))
  await runtime.reloadConfig()
  const after = await runtime.sessions.inspect(s.id)
  expect(after.activeTools.length).toBeGreaterThan(1)
  expect(after.limits.maxRetries).not.toBe(7)
})

test('a workspace conversation cannot see channel group memory in the same folder', async () => {
  const agentDir = makeTempDir('vela-r2-projmem-agent-')
  const cwdA = makeTempDir('vela-r2-proj-a-')
  const runtime = createRuntime({
    agentDir,
    defaultModel: createFauxModel({ responses: [fauxText('ok')] }),
  })
  cleanups.push(() => runtime.dispose())

  const hub = await runtime.sessions.create({
    kind: 'hub',
    name: 'oc_explicit',
    location: { environment: 'local', cwd: cwdA },
  })
  await runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_explicit',
    threadId: null,
    kind: 'group',
    sessionId: hub.id,
    enabled: true,
    config: { cwd: cwdA },
  })
  const memDirA = join(agentDir, 'channels', 'lark', 'oc_explicit', 'memory')
  mkdirSync(memDirA, { recursive: true })
  writeFileSync(join(memDirA, 'only-a.md'), '# Only A\nAlpha secret\n')

  const sB = await createCliSession(runtime, 'workspace-chat', cwdA)
  const snapB = await runtime.sessions.inspect(sB.id, { previewPrompt: true })
  expect(snapB.promptSnapshot?.systemPrompt).not.toContain('Alpha secret')
})

test('promoted background job stops cleanly after detaching foreground command', async () => {
  const agentDir = makeTempDir('vela-r2-bg-agent-')
  const cwd = makeTempDir('vela-r2-bg-cwd-')
  const runtime = createRuntime({
    agentDir,
    defaultModel: createFauxModel({ responses: [fauxText('ok')] }),
  })
  cleanups.push(() => runtime.dispose())

  const s = await runtime.sessions.create({
    id: 'bg-deadline-1',
    location: { environment: 'local', cwd },
  })
  const execPromise = runtime.sessions.execBash(s.id, 'sleep 10')
  let promoted: string[] = []
  for (let i = 0; i < 40 && promoted.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 20))
    promoted = await runtime.jobs.promoteForeground(s.id)
  }
  expect(promoted.length).toBe(1)
  const res = await execPromise
  expect(res.backgroundTaskId).toBe(promoted[0])
  const tasks = await runtime.jobs.list(s.id)
  expect(
    tasks.some(
      (t) => t.snapshot.id === promoted[0] && t.snapshot.state === 'running',
    ),
  ).toBe(true)
  await runtime.jobs.stop(s.id, promoted[0]!)
})

test('tree fork and navigateTree release cached runner leases cleanly on session delete', async () => {
  const agentDir = makeTempDir('vela-r2-treelease-agent-')
  const cwd = makeTempDir('vela-r2-treelease-cwd-')
  const marker = join(agentDir, 'shutdown-fired')
  const extPath = join(agentDir, 'tree-lease-ext.mjs')
  writeFileSync(
    extPath,
    `import { writeFileSync } from 'node:fs'
export default function (pi) {
  pi.on('session_shutdown', () => {
    writeFileSync(${JSON.stringify(marker)}, 'yes')
  })
}`,
  )
  const runtime = createRuntime({
    agentDir,
    defaultModel: createFauxModel({ responses: [fauxText('hi-tree')] }),
  })
  cleanups.push(() => runtime.dispose())

  const s = await runtime.sessions.create({
    id: 'tree-lease-1',
    location: { environment: 'local', cwd },
  })
  await runtime.sessions.configure(s.id, { cwd, extensions: [extPath] })
  await runTextTurn(runtime, s.id, 'turn-1')
  const tree = await runtime.sessions.tree(s.id)
  const userEntry = tree.entries.find(
    (e) => e.type === 'message' && e.message.role === 'user',
  )
  expect(userEntry).toBeDefined()

  const forked = await runtime.sessions.fork(s.id, userEntry!.id)
  expect(forked.cancelled).toBe(false)
  const nav = await runtime.sessions.navigateTree(s.id, userEntry!.id)
  expect(nav.cancelled).toBe(false)

  await runtime.sessions.delete(s.id)
  expect(existsSync(marker)).toBe(true)
})
