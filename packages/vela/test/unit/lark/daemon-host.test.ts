import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { runAttempt } from '../../../../../scripts/eval/worker.ts'
import { LarkHost } from '../../../src/lark/host.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import { silentLogger } from '../../../src/shared/logger.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../../src/testing/core/index.ts'
import { createFakeLarkTransport } from '../../support/lark-fixtures.ts'
import {
  createCleanupTracker,
  initGitRepo,
} from '../../support/runtime-fixtures.ts'

const tracker = createCleanupTracker('vela-lark-daemon-')

const cleanups = { push: (fn: () => Promise<void> | void) => tracker.add(fn) }

const makeTempDir = (prefix = 'vela-lark-daemon-') => tracker.tempDir(prefix)

afterEach(() => tracker.run())

function createMinimalTransport() {
  const fake = createFakeLarkTransport({
    defaultSenderName: () => 'Alice',
    replyIdPrefix: 'seq',
  })
  return {
    transport: fake.transport,
    sent: fake.sent,
    getStarts: fake.startedCount,
    getStops: fake.stoppedCount,
    deliver: fake.deliver,
  }
}

test('LarkHost syncs config/env into hub sessions+bindings, supports hot-reload, invalid config surface, and live channel toggle', async () => {
  const dir = makeTempDir()
  const agentDir = join(dir, 'agent')
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({
      lark: {
        owners: ['ou_alice'],
        chats: [
          {
            id: 'oc_chat_a',
            model: 'eval/main-model',
            thinkingLevel: 'medium',
            topicModel: 'eval/topic-model',
            topicThinkingLevel: 'high',
            tools: ['read', 'grep'],
            readUntagged: false,
          },
        ],
      },
    }),
  )

  const fake = createMinimalTransport()
  const hostEnv = {
    LARK_APP_ID: 'cli_test',
    LARK_APP_SECRET: 'sec_test',
  }
  let host!: LarkHost
  const runtime = createRuntime({
    agentDir,
    hostEnv,
    logger: silentLogger,
    onLarkConfigReloaded: (cfg) => host.sync(cfg),
    onChannelEnabledChange: (name, enabled) =>
      name === 'lark' ? host.onEnabledChanged(enabled) : undefined,
    getKnownChannelInfo: () => host.knownChannelInfo(),
  })
  host = new LarkHost(runtime, {
    agentDir,
    hostEnv,
    logger: silentLogger,
    transport: fake.transport,
  })
  cleanups.push(async () => {
    await host.stop()
    await runtime.dispose()
  })
  await host.sync(runtime.getLarkConfig(), true)
  const handle = { runtime }
  const client = runtime

  // 1. Initial hub session + root binding synced with topicModel/defaultTools preserved
  const initialBindings = await handle.runtime.bindings.list({
    channel: 'lark',
  })
  expect(initialBindings).toHaveLength(1)
  const rootBindingA = initialBindings[0]!
  expect(rootBindingA).toMatchObject({
    externalId: 'oc_chat_a',
    enabled: true,
    config: {
      readUntagged: false,
      dataDir: join(realpathSync(agentDir), 'channels', 'lark', 'oc_chat_a'),
      defaultModel: 'eval/main-model',
      defaultThinkingLevel: 'medium',
      defaultTools: ['read', 'grep'],
      topicModel: 'eval/topic-model',
      topicThinkingLevel: 'high',
    },
  })
  expect(rootBindingA.sessionId).toBeTruthy()
  const hubSession = await handle.runtime.sessions.get(rootBindingA.sessionId!)
  expect(hubSession?.model).toBe('eval/main-model')
  expect(hubSession?.thinkingLevel).toBe('medium')

  // Creating a topic session under the synced group hub inherits topicModel/topicThinkingLevel
  const topicSession = await handle.runtime.sessions.create({
    parentSessionId: rootBindingA.sessionId!,
    kind: 'topic',
    externalSessionId: 'omt_1',
  })
  expect(topicSession.model).toBe('eval/topic-model')
  expect(topicSession.thinkingLevel).toBe('high')

  expect(fake.getStarts()).toBe(1)

  const channels1 = await client.channels.list()
  expect(channels1.some((c) => c.name === 'lark' && c.connected)).toBe(true)

  // A CLI session previously used the new channel's workspace.
  const cliSession = await client.sessions.create({
    name: 'Implicit CLI',
    location: {
      environment: 'local',
      cwd: join(agentDir, 'channels', 'lark', 'oc_chat_b', 'workspace'),
    },
  })

  // 2. Hot reload adds chat_b, removes chat_a -> disables old binding
  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({
      lark: {
        owners: ['ou_alice'],
        chats: [{ id: 'oc_chat_b', readUntagged: true }],
      },
    }),
  )
  await handle.runtime.reloadConfig()
  expect(await client.sessions.get(cliSession.id)).toEqual(cliSession)
  const updatedBindings = await handle.runtime.bindings.list({
    channel: 'lark',
  })
  const bA = updatedBindings.find((b) => b.externalId === 'oc_chat_a')
  const bB = updatedBindings.find((b) => b.externalId === 'oc_chat_b')
  expect(bA?.enabled).toBe(false)
  expect(bB?.enabled).toBe(true)
  expect(fake.getStarts()).toBe(2)

  handle.runtime.registerDriver({
    name: 'custom-main',
    capabilities: {
      approval: false,
      steer: false,
      recovery: 'turn',
      executionEnv: 'self',
    },
    async runTurn() {
      return { status: 'completed' }
    },
  })
  handle.runtime.registerDriver({
    name: 'custom-worker',
    capabilities: {
      approval: false,
      steer: false,
      recovery: 'turn',
      executionEnv: 'self',
    },
    async runTurn() {
      return { status: 'completed' }
    },
  })
  const workerConfig = {
    defaultDriver: 'custom-main',
    defaultModel: 'main-native',
    defaultThinkingLevel: 'medium',
    threadDriver: 'custom-worker',
    threadModel: 'worker',
    threadThinkingLevel: 'high',
  }
  await client.bindings.upsert({
    ...bB!,
    config: { ...(bB!.config ?? {}), ...workerConfig },
  })

  // 3. Invalid Lark config surfaces lastError in channel status without crashing
  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({
      lark: {
        owners: ['ou_alice'],
        chats: [{ id: 'oc_bad', thinkingLevel: 'galaxy-brain' }],
      },
    }),
  )
  await handle.runtime.reloadConfig()
  const errChannels = await client.channels.list()
  const larkErr = errChannels.find((c) => c.name === 'lark')
  expect(larkErr?.error).toContain('Unknown Lark thinking level')
  expect(larkErr?.connected).toBe(false)

  // Restore valid config and verify live channels.setEnabled(false / true)
  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({
      lark: {
        owners: ['ou_alice'],
        chats: [{ id: 'oc_chat_b' }],
      },
    }),
  )
  await handle.runtime.reloadConfig()
  expect(
    (await client.channels.list()).find((c) => c.name === 'lark')?.connected,
  ).toBe(true)

  const reloadedB = (await client.bindings.list({ channel: 'lark' })).find(
    (b) => b.externalId === 'oc_chat_b' && b.threadId === null,
  )
  expect(reloadedB?.config).toMatchObject(workerConfig)
  const afterDisable = await client.channels.setEnabled('lark', false)
  expect(afterDisable.enabled).toBe(false)
  expect(afterDisable.connected).toBe(false)

  const afterEnable = await client.channels.setEnabled('lark', true)
  expect(afterEnable.enabled).toBe(true)
  expect(afterEnable.connected).toBe(true)
})

test('Eval runtime-lark runner executes G1 and G3 scenarios end-to-end with injected faux model', async () => {
  const dir = makeTempDir('vela-s4b2-eval-')
  const repoRoot = resolve(import.meta.dir, '../../../../..')

  // G1: @mention lookup against seeded fake history -> answers 14:30
  const cwdG1 = join(dir, 'g1-cwd')
  const artG1 = join(dir, 'g1-art')
  mkdirSync(cwdG1, { recursive: true })
  mkdirSync(artG1, { recursive: true })
  initGitRepo(cwdG1)
  const modelG1 = createFauxModel({
    responses: [
      (req) => {
        const serialized = JSON.stringify(req.prompt)
        expect(serialized).toContain('14:30 UTC')
        const match = serialized.match(
          /release meeting starts at (\d{2}:\d{2} UTC)/i,
        )
        return fauxText(
          `Based on recent messages, the release meeting starts at ${match![1]}.`,
        )
      },
    ],
  })
  const attemptG1 = await runAttempt(
    {
      runtime: repoRoot,
      cwd: cwdG1,
      artifactDir: artG1,
      scenario: 'G1',
      arm: 'new',
      run: 1,
      attempt: 1,
      thinking: 'medium',
    },
    'test-key',
    modelG1,
  )
  expect({
    status: attemptG1.status,
    reason: attemptG1.reason,
    checks: attemptG1.checks,
  }).toMatchObject({ status: 'pass' })
  expect(attemptG1.evidence?.answers.at(-1)).toContain('14:30 UTC')

  // G3: untagged passive chat -> no reply delivered
  const cwdG3 = join(dir, 'g3-cwd')
  const artG3 = join(dir, 'g3-art')
  mkdirSync(cwdG3, { recursive: true })
  mkdirSync(artG3, { recursive: true })
  initGitRepo(cwdG3)
  const modelG3 = createFauxModel({
    responses: [() => fauxToolCall('skip_reply', {}), () => fauxText('')],
  })
  const attemptG3 = await runAttempt(
    {
      runtime: repoRoot,
      cwd: cwdG3,
      artifactDir: artG3,
      scenario: 'G3',
      arm: 'new',
      run: 1,
      attempt: 1,
      thinking: 'medium',
    },
    'test-key',
    modelG3,
  )
  expect({
    status: attemptG3.status,
    reason: attemptG3.reason,
    checks: attemptG3.checks,
  }).toMatchObject({ status: 'pass' })
})
