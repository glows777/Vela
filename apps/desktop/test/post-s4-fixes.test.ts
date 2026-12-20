import { afterEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPackageWithOptions, extractFile, uncache } from '@electron/asar'
import {
  connectRuntime,
  createRuntime,
  type RuntimeEvent,
  startDaemonServer,
  type VelaRuntime,
} from '@glows777/vela'
import {
  createFauxModel,
  fauxError,
  fauxToolCall,
} from '@glows777/vela/testing'
import { $ } from 'bun'
import { createReconnectableEventCatchUp } from '../src/main/event-catchup.ts'
import {
  fetchDesktopMessages,
  openLocalDesktopProject,
  resolveSessionOwnership,
  stopDesktopTarget,
  toDesktopSession,
} from '../src/main/runtime-bridge.ts'
import { handleDesktopRoutineRequest } from '../src/main/runtime-routines.ts'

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

test('vite.daemon.config.mjs emits guest.cjs without data: URLs and registers @glows777/vela/testing', async () => {
  const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  // Run the bundler in its own process, as in Desktop packaging. Vite and Jiti both install stack handlers.
  const out = tempDir('vela-desktop-daemon-build-')
  await $`bunx --no-install vite build --config vite.daemon.config.mjs --outDir ${out} --logLevel silent`.cwd(
    desktopRoot,
  )
  expect(existsSync(join(out, 'guest.cjs'))).toBe(true)
  expect(existsSync(join(out, 'daemon.mjs'))).toBe(true)
  const daemon = readFileSync(join(out, 'daemon.mjs'), 'utf8')
  expect(daemon).toContain('resolveDockerGuestPath')
  expect(daemon).not.toMatch(/new URL\([^)]*guest\.cjs/)
  expect(daemon).toContain('@glows777/vela/testing')
  expect(daemon).not.toMatch(/new URL\([^)]*runtime-control\.mjs/)
  expect(existsSync(join(out, 'agents', 'codex-acp.mjs'))).toBe(false)
  expect(existsSync(join(out, 'agents', 'claude-agent-acp.mjs'))).toBe(false)
  for (const asset of [
    'claude-history.mjs',
    'NOTICE.txt',
    'runtime-control.mjs',
  ]) {
    const source = asset === 'runtime-control.mjs' ? 'pi' : 'dist/agents'
    const expected = readFileSync(
      join(desktopRoot, '../../packages/vela', source, asset),
    )
    expect(readFileSync(join(out, 'agents', asset)).equals(expected)).toBe(true)
  }
}, 15_000)

test.each(['plain', '.hidden/tmp'])(
  'Forge unpacks only the runtime assets with TMPDIR under %s',
  async (parent) => {
    const tmp = join(tempDir('vela-forge-'), parent)
    const app = join(tmp, 'stage/app')
    const archive = `${app}.asar`
    const unpacked = [
      'cli.mjs',
      'desktop-update.mjs',
      'desktop.json',
      'daemon.mjs',
      'photon_rs_bg.wasm',
      'guest.cjs',
      'agents/runtime-control.mjs',
      'native/darwin/prebuilds/darwin-arm64/darwin-platform.node',
    ].map((name) => `.vite/build/${name}`)
    const packed = [
      '.vite/build/main.mjs',
      '.vite/build/other/cli.mjs',
      'cli.mjs',
    ]
    for (const file of [...unpacked, ...packed]) {
      const path = join(app, file)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, file)
    }
    const options = execFileSync(
      'node',
      [
        '-p',
        `JSON.stringify(require('./forge.config.cjs').packagerConfig.asar)`,
      ],
      {
        cwd: resolve(import.meta.dir, '..'),
        env: { ...process.env, TMPDIR: tmp },
      },
    )
    await createPackageWithOptions(app, archive, JSON.parse(options.toString()))
    cleanups.push(() => {
      uncache(archive)
    })
    for (const file of unpacked) {
      expect(readFileSync(join(`${archive}.unpacked`, file))).toEqual(
        Buffer.from(file),
      )
    }
    for (const file of packed) {
      expect(existsSync(join(`${archive}.unpacked`, file))).toBe(false)
      expect(extractFile(archive, file)).toEqual(Buffer.from(file))
    }
  },
)

test('the unpacked Forge CLI decodes JPEG in its own worker with only adjacent Photon WASM', async () => {
  const out = tempDir('vela cli images-')
  // Resolve the real Forge plugins. A tsc build alone cannot catch worker URL
  // transforms or missing modules outside app.asar.unpacked.
  const script = `
    import { once } from 'node:events'
    import { copyFileSync, readFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { Worker } from 'node:worker_threads'
    import { build } from 'vite'
    import Generator from './node_modules/@electron-forge/plugin-vite/dist/ViteConfig.js'
    import forge from './forge.config.cjs'
    const out = process.argv[1]
    const config = forge.plugins[0].config
    const entry = config.build.find(item => item.config === 'vite.cli.config.mjs')
    const cfg = await new Generator(config, process.cwd(), true).resolveConfig(entry, 'main')
    const outDir = join(out, 'build')
    await build({...cfg, configFile:false, logLevel:'error', build:{...cfg.build,outDir}})
    const cli = join(out, 'cli.mjs')
    copyFileSync(join(outDir,'cli.mjs'),cli)
    const wasm = new URL('./photon_rs_bg.wasm', import.meta.resolve('@silvia-odwyer/photon-node'))
    copyFileSync(wasm, join(out,'photon_rs_bg.wasm'))
    const worker = new Worker(cli,{workerData:'vela-image-preview',execArgv:[]})
    try {
      const reply = once(worker,'message',{signal:AbortSignal.timeout(5000)})
      worker.postMessage({data:readFileSync('../../test/fixtures/images/quadrants.jpg','base64')})
      const [data] = await reply
      const png = Buffer.from(data,'base64')
      console.log(\`\${png.subarray(0,8).toString('hex')} \${png.readUInt32BE(16)} \${png.readUInt32BE(20)}\`)
    } finally {
      await worker.terminate()
    }
  `
  const result = await $`node --input-type=module -e ${script} ${out}`
    .cwd(resolve(import.meta.dir, '..'))
    .text()
  expect(result).toContain('89504e470d0a1a0a 60 40')
}, 20_000)

test('stopDesktopTarget stops waiting_human sessions and toDesktopSession carries waitingRunId', async () => {
  const cwd = tempDir('vela-desktop-stop-wait-')
  const rt = createRuntime({
    agentDir: tempDir('vela-desktop-stop-agent-'),
    defaultModel: createFauxModel({
      responses: [fauxToolCall('bash', { command: 'echo pause' })],
    }),
    toolApprovalCheck: async () => ({
      requireApproval: true,
      summary: 'Need confirmation',
    }),
    mcp: false,
    trustOverride: () => true,
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  const proj = await rt.projects.create({
    name: 'WaitProj',
    cwd,
    hubSessionId: false,
  })
  const sess = await rt.sessions.create({
    projectId: proj.id,
    kind: 'work',
    location: { environment: 'local', cwd },
  })
  await rt.prompt(sess.id, { text: 'pause' })
  await rt.waitForIdle(sess.id)

  const record = (await rt.sessions.get(sess.id))!
  expect(record.state).toBe('waiting_human')
  const status = await rt.sessions.status(sess.id)
  const approvals = await rt.approvals.list(sess.id)
  expect(approvals.length).toBe(1)

  const desktopSess = toDesktopSession(
    record,
    {
      channel: 'local',
      chatId: proj.id,
      chatKind: 'direct',
      projectId: proj.id,
    },
    status,
    undefined,
    undefined,
    approvals[0]!.runId,
  )
  expect(desktopSess.state).toBe('waiting')
  expect(desktopSess.runId).toBeUndefined()
  expect(desktopSess.waitingRunId).toBe(approvals[0]!.runId)

  const stopped = await stopDesktopTarget(rt, {
    method: 'stop',
    channel: 'local',
    target: { sessionId: sess.id, chatId: proj.id },
    runId: approvals[0]!.runId,
  })
  expect(stopped).toBe(true)
  expect((await rt.sessions.get(sess.id))?.state).toBe('idle')
})

test('IPC connectRuntime promotes cliImplicit atomically, preserves projects.update replacement, and interpolates $LARK_TZ without mutating ProjectRecord.config', async () => {
  const agentDir = tempDir('vela-desktop-lark-tz-')
  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({
      lark: {
        appId: 'cli_a1',
        appSecret: 'sec_1',
        owners: ['ou_1'],
        timezone: '$LARK_TZ',
      },
    }),
  )

  const cwd = realpathSync(tempDir('vela-cli-implicit-cwd-'))
  const server = await startDaemonServer({
    agentDir,
    hostEnv: { LARK_TZ: 'Asia/Tokyo' },
    enableLark: false,
    enableWebhooks: false,
    defaultModel: createFauxModel({ responses: [] }),
  })
  cleanups.push(() => server.close())

  const client = await connectRuntime({
    agentDir,
    socketPath: server.socketPath,
    autoStart: false,
  })
  cleanups.push(() => client.dispose())

  const cliCreated = await client.projects.create({
    name: 'cli-folder',
    cwd,
    config: { cliImplicit: true, sdkCustomFlag: 'preserved' },
  })
  const cliSess = await client.sessions.create({
    projectId: cliCreated.id,
    kind: 'work',
    location: { environment: 'local', cwd },
  })

  expect(
    resolveSessionOwnership(
      cliSess,
      [],
      new Set(),
      new Map([[cliCreated.id, cliCreated]]),
    ),
  ).toBeUndefined()

  // Promote over REAL daemon IPC transport
  const opened = await openLocalDesktopProject(client, { cwd })
  expect(opened.id).toBe(cliCreated.id)
  const promoted = (await client.projects.get(cliCreated.id))!
  expect(promoted.config?.cliImplicit).toBeUndefined()
  expect(promoted.config?.sdkCustomFlag).toBe('preserved')

  // projects.update({ config: {} }) retains pure replacement semantics
  const replaced = await client.projects.update(cliCreated.id, { config: {} })
  expect(replaced.config).toEqual({})

  // SDK projects.create promotion applies defaultModel, defaultTools, defaultLocation, and config while preserving existing keys
  const sdkRepoDir = realpathSync(tempDir('vela-sdk-repo-'))
  const cliSdkImplicit = await client.projects.create({
    name: 'sdk-implicit',
    cwd: sdkRepoDir,
    hubSessionId: false,
    defaultThinkingLevel: 'low',
    config: { cliImplicit: true, preservedKey: 'yes' },
  })
  const sdkPromoted = await client.projects.create({
    name: 'SDK Explicit',
    cwd: sdkRepoDir,
    hubSessionId: false,
    defaultModel: 'deepseek/deepseek-chat',
    defaultTools: ['read', 'grep'],
    defaultLocation: { environment: 'local', cwd: sdkRepoDir },
    config: { timezone: 'UTC' },
  })
  expect(sdkPromoted.id).toBe(cliSdkImplicit.id)
  expect(sdkPromoted.defaultModel).toBe('deepseek/deepseek-chat')
  expect(sdkPromoted.defaultThinkingLevel).toBe('low')
  expect(sdkPromoted.defaultTools).toEqual(['read', 'grep'])
  expect(sdkPromoted.defaultLocation).toEqual({
    environment: 'local',
    cwd: sdkRepoDir,
  })
  expect(sdkPromoted.config).toEqual({
    preservedKey: 'yes',
    timezone: 'UTC',
  })

  // Lark routine timezone comes interpolated from daemon without mutating ProjectRecord.config
  const larkProj = await client.projects.create({
    name: 'LarkGroup',
    hubSessionId: true,
  })
  await client.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_tz_group',
    kind: 'group',
    projectId: larkProj.id,
    sessionId: larkProj.hubSessionId,
    enabled: true,
  })
  expect((await client.projects.get(larkProj.id))?.config).toBeNull()

  const listed = (await handleDesktopRoutineRequest(client, undefined, {
    method: 'listRoutines',
    channel: 'lark',
    chatId: 'oc_tz_group',
  })) as { timezone: string }
  expect(listed.timezone).toBe('Asia/Tokyo')

  const scheduled = (await handleDesktopRoutineRequest(client, undefined, {
    method: 'createRoutine',
    channel: 'lark',
    target: { chatId: 'oc_tz_group' },
    input: { message: 'Morning check', schedule: { time: '09:00' } },
  })) as { timezone: string }
  expect(scheduled.timezone).toBe('Asia/Tokyo')

  // Invalid IANA timezone in config.json is rejected on both listRoutines and createRoutine
  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({
      lark: {
        appId: 'cli_a1',
        appSecret: 'sec_1',
        owners: ['ou_1'],
        timezone: 'Mars/Olympus_Mons',
      },
    }),
  )
  await expect(
    handleDesktopRoutineRequest(client, undefined, {
      method: 'createRoutine',
      channel: 'lark',
      target: { chatId: 'oc_tz_group' },
      input: { message: 'Bad tz', schedule: { time: '10:00' } },
    }),
  ).rejects.toThrow()
})

test('fetchDesktopMessages evicts cached failure messages when a session ID is deleted and recreated', async () => {
  const dir = tempDir('vela-desktop-fail-cache-')
  const rt = createRuntime({
    agentDir: dir,
    defaultModel: createFauxModel({
      responses: [fauxError('401 Invalid API key')],
    }),
    mcp: false,
    trustOverride: () => true,
  })
  cleanups.push(() => rt.dispose())
  await rt.ready()

  const first = await rt.sessions.create({
    id: 'reused-session',
    location: { environment: 'local', cwd: dir },
  })
  await rt.prompt(first.id, { text: 'fail once' })
  await rt.waitForIdle(first.id)

  const page1 = await fetchDesktopMessages(
    rt,
    { sessionId: 'reused-session' },
    new Map(),
  )
  expect(page1.messages.some((m) => m.text.includes('Task failed:'))).toBe(true)

  await rt.sessions.delete('reused-session')
  await rt.sessions.create({
    id: 'reused-session',
    location: { environment: 'local', cwd: dir },
  })

  const page2 = await fetchDesktopMessages(
    rt,
    { sessionId: 'reused-session' },
    new Map(),
  )
  expect(page2.messages).toEqual([])
})

test('createReconnectableEventCatchUp handles initial live overlap, handler failures, unbind during retry sleep, >1024 overlap, and unacked backlog', async () => {
  const makeEvent = (seq: number): RuntimeEvent => ({
    seq,
    sessionId: 's1',
    projectId: null,
    timestamp: new Date().toISOString(),
    type: 'notify',
    level: 'info',
    message: `evt-${seq}`,
  })

  // A) Live event arriving while initial baseline probe is in flight is delivered (not dropped)
  {
    const catchUpInit = createReconnectableEventCatchUp({ retryDelayMs: 5 })
    const got: number[] = []
    let live!: (e: RuntimeEvent) => void
    let releaseProbe!: (rows: RuntimeEvent[]) => void
    const rtInit = {
      events: {
        subscribe: (fn: (e: RuntimeEvent) => void) => {
          live = fn
          return () => {}
        },
        list: () =>
          new Promise<RuntimeEvent[]>((r) => {
            releaseProbe = r
          }),
      },
    } as unknown as VelaRuntime
    catchUpInit.bind(
      rtInit,
      (e) => {
        got.push(e.seq)
      },
      () => true,
    )
    live(makeEvent(1))
    releaseProbe([makeEvent(1)])
    await catchUpInit.drain()
    expect(got).toEqual([1])
  }

  // B) Handler rejection during replay or live delivery retries without stalling or skipping failed seq, and unsub during retry sleep settles drain() promptly
  {
    const catchUpRetry = createReconnectableEventCatchUp({
      retryDelayMs: 5_000,
    })
    let live!: (e: RuntimeEvent) => void
    let active = true
    const got: number[] = []
    const dbRows: RuntimeEvent[] = []
    const rtA = {
      events: {
        subscribe: (fn: (e: RuntimeEvent) => void) => {
          live = fn
          return () => {}
        },
        list: async ({
          afterSeq = 0,
          limit = 200,
        }: {
          afterSeq?: number
          limit?: number
        } = {}) => dbRows.filter((e) => e.seq > afterSeq).slice(0, limit),
      },
    } as unknown as VelaRuntime
    const unsubA = catchUpRetry.bind(
      rtA,
      (e) => {
        if (e.seq === 1) throw new Error('transient handler error')
        got.push(e.seq)
      },
      () => active,
    )
    await catchUpRetry.drain()
    dbRows.push(makeEvent(1), makeEvent(2))
    live(makeEvent(1))
    live(makeEvent(2))
    await new Promise((r) => setTimeout(r, 5))
    // Event 2 must NOT have been delivered ahead of failed event 1
    expect(got).toEqual([])
    // Unbinding during the 5_000ms retry sleep must settle drain() immediately
    const startMs = Date.now()
    active = false
    unsubA()
    await catchUpRetry.drain()
    expect(Date.now() - startMs).toBeLessThan(500)

    // Reconnecting delivers [1, 2] in order once handler succeeds
    active = true
    catchUpRetry.bind(
      rtA,
      (e) => {
        got.push(e.seq)
      },
      () => active,
    )
    await catchUpRetry.drain()
    expect(got).toEqual([1, 2])
  }

  // C) >1024 overlapping events + unacknowledged async backlog on disconnect
  const catchUp = createReconnectableEventCatchUp({ retryDelayMs: 5 })
  const delivered: number[] = []
  let activeRt: VelaRuntime | undefined
  let liveListener: ((evt: RuntimeEvent) => void) | undefined

  const rt1 = {
    events: {
      subscribe: (fn: (e: RuntimeEvent) => void) => {
        liveListener = fn
        return () => {}
      },
      list: async () => [],
    },
  } as unknown as VelaRuntime
  activeRt = rt1
  const unsub1 = catchUp.bind(
    rt1,
    (evt) => {
      delivered.push(evt.seq)
    },
    () => activeRt === rt1,
  )
  await catchUp.drain()
  unsub1()

  const allDbEvents = Array.from({ length: 1100 }, (_, i) => makeEvent(i + 1))
  let triggerPage1!: () => void
  const page1Gate = new Promise<void>((r) => {
    triggerPage1 = r
  })
  let firstListCall = true
  const rt2 = {
    events: {
      subscribe: (fn: (e: RuntimeEvent) => void) => {
        liveListener = fn
        return () => {}
      },
      list: async ({
        afterSeq = 0,
        limit = 200,
      }: {
        afterSeq?: number
        limit?: number
      } = {}) => {
        if (firstListCall) {
          firstListCall = false
          await page1Gate
        }
        return allDbEvents.filter((e) => e.seq > afterSeq).slice(0, limit)
      },
    },
  } as unknown as VelaRuntime
  activeRt = rt2

  let holdAt1151!: () => void
  const gate1151 = new Promise<void>((r) => {
    holdAt1151 = r
  })
  const unsub2 = catchUp.bind(
    rt2,
    async (evt) => {
      if (evt.seq === 1151) {
        await gate1151
        if (activeRt !== rt2) return
      }
      delivered.push(evt.seq)
    },
    () => activeRt === rt2,
  )
  for (let seq = 50; seq <= 1150; seq++) {
    liveListener!(makeEvent(seq))
  }
  triggerPage1()
  await catchUp.drain()

  expect(delivered.length).toBe(1150)
  expect(delivered[0]).toBe(1)
  expect(delivered[1149]).toBe(1150)
  for (let i = 0; i < 1150; i++) {
    if (delivered[i] !== i + 1) {
      throw new Error(
        `Expected seq ${i + 1} at index ${i}, got ${delivered[i]}`,
      )
    }
  }

  liveListener!(makeEvent(1151))
  await new Promise((r) => setTimeout(r, 5))
  activeRt = undefined
  unsub2()
  holdAt1151()
  await catchUp.drain()
  expect(delivered.includes(1151)).toBe(false)

  const rt3 = {
    events: {
      subscribe: () => () => {},
      list: async ({ afterSeq = 0 }: { afterSeq?: number } = {}) =>
        [makeEvent(1151), makeEvent(1152)].filter((e) => e.seq > afterSeq),
    },
  } as unknown as VelaRuntime
  activeRt = rt3
  catchUp.bind(
    rt3,
    (evt) => {
      delivered.push(evt.seq)
    },
    () => activeRt === rt3,
  )
  await catchUp.drain()
  expect(delivered.slice(-2)).toEqual([1151, 1152])
})
