import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { api, readDaemon, stopDaemon } from '@openartifactsai/harness-kit'
import {
  type BridgeServerHandle,
  createBridgeServer,
} from '../src/bridge/server.ts'
import { shouldAllowFrameNavigation } from '../src/main/artifacts/handler.ts'
import { OpenArtifactsClient } from '../src/main/artifacts/open-artifacts-client.ts'
import {
  BUNDLED_OPEN_ARTIFACTS_RESOURCE_DIR,
  canStartOpenArtifactsDaemon,
  formatOpenArtifactsStartError,
  readBundledOpenArtifactsRuntime,
  resolveBundledOpenArtifactsRuntime,
} from '../src/main/artifacts/open-artifacts-runtime.ts'
import { discoverSessionArtifacts } from '../src/renderer/artifacts/artifact-discovery.ts'
import { matchesOpenArtifactsSessionFilter } from '../src/renderer/artifacts/open-artifacts-store.ts'
import type { OpenArtifactsEvent } from '../src/shared/open-artifacts.ts'

describe('Bundled @openartifactsai/cli runtime resolution and Start service behavior (#1094)', () => {
  const tempDirs: string[] = []
  const clients: OpenArtifactsClient[] = []
  const daemonHomes: string[] = []

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    const errors: unknown[] = []
    const unstoppedHomes = new Set<string>()
    while (clients.length > 0) {
      try {
        await clients.pop()!.dispose()
      } catch (error) {
        errors.push(error)
      }
    }
    while (daemonHomes.length > 0) {
      const home = daemonHomes.pop()!
      try {
        await stopDaemon({ home, env: { OPEN_ARTIFACTS_HOME: home } })
      } catch (error) {
        unstoppedHomes.add(home)
        errors.push(error)
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      if (unstoppedHomes.has(dir)) continue
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) {
      throw new AggregateError(
        errors,
        'Open Artifacts runtime test cleanup failed',
      )
    }
  })

  test('resolves the installed dev @openartifactsai/cli runtime cleanly', () => {
    const desktopPkg = resolve(import.meta.dir, '../package.json')
    const runtime = resolveBundledOpenArtifactsRuntime({
      isPackaged: false,
      devSearchFrom: desktopPkg,
    })
    expect(runtime).not.toBeNull()
    expect(runtime?.version).toBe('0.32.1')
    expect(runtime?.update).toBe('bundled')
    expect(readBundledOpenArtifactsRuntime(runtime?.dir)).toEqual(runtime)
  })

  test('packaged resolution reads <resourcesPath>/open-artifacts and fails closed when missing or incomplete', () => {
    const emptyResources = makeTempDir('vela-oa-res-empty-')
    expect(
      resolveBundledOpenArtifactsRuntime({
        isPackaged: true,
        resourcesPath: emptyResources,
      }),
    ).toBeNull()

    // Incomplete runtime directory (missing vendor/open-artifacts.mjs) must fail closed.
    const partialDir = join(emptyResources, BUNDLED_OPEN_ARTIFACTS_RESOURCE_DIR)
    mkdirSync(join(partialDir, 'scripts'), { recursive: true })
    writeFileSync(
      join(partialDir, 'package.json'),
      JSON.stringify({ name: '@openartifactsai/cli', version: '0.32.1' }),
    )
    writeFileSync(join(partialDir, 'scripts/open-artifacts.mjs'), '')
    expect(
      resolveBundledOpenArtifactsRuntime({
        isPackaged: true,
        resourcesPath: emptyResources,
      }),
    ).toBeNull()

    // Complete runtime directory validates cleanly.
    mkdirSync(join(partialDir, 'vendor'), { recursive: true })
    writeFileSync(join(partialDir, 'vendor/open-artifacts.mjs'), '')
    expect(
      resolveBundledOpenArtifactsRuntime({
        isPackaged: true,
        resourcesPath: emptyResources,
      }),
    ).toEqual({
      dir: partialDir,
      version: '0.32.1',
      update: 'bundled',
    })
  })

  test('reconnect({ start: true }) surfaces actionable error instead of silently swallowing no_daemon into offline', async () => {
    const isolatedHome = makeTempDir('vela-oa-no-runtime-')
    expect(
      canStartOpenArtifactsDaemon({
        home: isolatedHome,
        env: {},
        runtime: null,
      }),
    ).toBe(false)

    const client = new OpenArtifactsClient({
      home: isolatedHome,
      env: {},
      runtime: null,
      autoStart: false,
      reconnect: { minMs: 5_000, maxMs: 5_000 },
    })
    clients.push(client)

    const initial = await client.start()
    expect(initial.state).toBe('offline')
    expect(initial.canStart).toBe(false)

    const afterStart = await client.reconnect({ start: true })
    expect(afterStart.state).toBe('error')
    expect(afterStart.canStart).toBe(false)
    expect(afterStart.error).toBe(
      'No artifact service runtime is available on this computer.',
    )
    expect(
      formatOpenArtifactsStartError(
        Object.assign(new Error('raw'), { code: 'no_daemon' }),
      ),
    ).toContain('No artifact service runtime')
  })

  test('bundled @openartifactsai/cli runtime starts on demand via reconnect({ start: true }) and connects cleanly', async () => {
    const isolatedHome = makeTempDir('vela-oa-live-bundled-')
    daemonHomes.push(isolatedHome)
    const desktopPkg = resolve(import.meta.dir, '../package.json')
    const runtime = resolveBundledOpenArtifactsRuntime({
      isPackaged: false,
      devSearchFrom: desktopPkg,
    })
    expect(runtime).not.toBeNull()
    const isolatedEnv: Record<string, string | undefined> = {
      ...process.env,
      HOME: isolatedHome,
      OPEN_ARTIFACTS_HOME: isolatedHome,
      OPEN_ARTIFACT_HOME: undefined,
      OPEN_ARTIFACTS_DAEMON_BIN: undefined,
      OPEN_ARTIFACT_DAEMON_BIN: undefined,
      OPEN_ARTIFACTS_RUNTIME_UPDATE: 'off',
      VELA_OPEN_ARTIFACTS: undefined,
    }
    expect(
      canStartOpenArtifactsDaemon({
        home: isolatedHome,
        env: isolatedEnv,
        runtime,
      }),
    ).toBe(true)

    const wakes: Array<{ address: string; text: string; artifactId: string }> =
      []
    const blockedAddresses = new Set<string>()
    const client = new OpenArtifactsClient({
      home: isolatedHome,
      env: isolatedEnv,
      runtime,
      autoStart: false,
      reconnect: { minMs: 250, maxMs: 1_000 },
      onWakeHerdrTerminal: (address, text, route) => {
        if (blockedAddresses.has(address)) return 'failed'
        wakes.push({ address, text, artifactId: route.artifactId })
        return 'delivered'
      },
    })
    clients.push(client)

    // Cold boot does NOT auto-start the daemon, yet advertises canStart: true.
    const initial = await client.start()
    expect(initial.state).toBe('offline')
    expect(initial.canStart).toBe(true)

    // Explicit Start service launches the bundled daemon from a copied runtime folder and connects.
    const started = await client.reconnect({ start: true })
    expect(started.state).toBe('connected')
    expect(started.version).toBe('0.32.1')
    expect(started.canStart).toBe(true)
    expect(started.daemonUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)

    const cards = await client.listArtifacts()
    expect(Array.isArray(cards)).toBe(true)

    // External Claude Code CLI publishes a real `slides` artifact into a local workspace:
    // verify live report enrichment (workspace + root), session filter match, subfile suppression,
    // and nested `slides.type.localhost:<port>` subframe navigation authorization (#1103).
    const workspace = realpathSync(makeTempDir('vela-oa-slides-ws-'))
    const liveReports: Extract<
      OpenArtifactsEvent,
      { type: 'artifact' }
    >['report'][] = []
    client.subscribe((event) => {
      if (event.type === 'artifact') liveReports.push(event.report)
    })
    const claudeSessionId = 'external-claude-session-1103'
    await client.attachSession(
      {
        session: 'herdr:t1',
        workspace,
        nativeBinding: { harness: 'claude-code', sessionId: claudeSessionId },
      },
      { title: 'Local Claude Session', status: 'idle' },
    )

    const cliScript = join(runtime!.dir, 'scripts/open-artifacts.mjs')
    const cliEnv: Record<string, string | undefined> = {
      ...isolatedEnv,
      ANTIGRAVITY_AGENT: undefined,
      ANTIGRAVITY_CONVERSATION_ID: undefined,
      CODEX_THREAD_ID: undefined,
      OPEN_ARTIFACTS_HARNESS: 'claude-code',
      OPEN_ARTIFACTS_SESSION: claudeSessionId,
      CLAUDECODE: '1',
      CLAUDE_CODE_SESSION_ID: claudeSessionId,
    }
    const publishRes = spawnSync(
      process.execPath,
      [
        cliScript,
        'artifact',
        JSON.stringify({
          action: 'publish',
          type_url: 'open-artifacts://type/slides',
          title: 'Vela Slides E2E',
          location: 'workspace',
        }),
      ],
      { cwd: workspace, env: cliEnv as NodeJS.ProcessEnv, encoding: 'utf8' },
    )
    expect(publishRes.status).toBe(0)
    const published = JSON.parse(publishRes.stdout) as {
      url: string
      root: string
      view_url: string
    }
    mkdirSync(join(published.root, 'project/slides'), { recursive: true })
    writeFileSync(
      join(published.root, 'project/deck.css'),
      'section { background: #16181D; color: #F7F4EC; }',
    )
    writeFileSync(
      join(published.root, 'project/slides/cover.html'),
      '<section id="cover"><h1>Vela Slides E2E</h1></section>',
    )
    writeFileSync(
      join(published.root, 'project/deck.json'),
      JSON.stringify({
        title: 'Vela Slides E2E',
        slides: [{ id: 'cover', file: 'slides/cover.html', title: 'Cover' }],
      }),
    )

    const deadline = Date.now() + 8_000
    let matched: Awaited<ReturnType<typeof client.listArtifacts>> = []
    while (Date.now() < deadline) {
      matched = await client.listArtifacts({ workspace })
      if (
        matched.some(
          (card) =>
            card.url === published.url &&
            card.workspace === workspace &&
            card.root === published.root,
        ) &&
        liveReports.some(
          (report) =>
            report.artifact.url === published.url &&
            report.workspace === workspace &&
            report.artifact.root === published.root,
        )
      ) {
        break
      }
      await Bun.sleep(60)
    }

    const slideCard = matched.find((card) => card.url === published.url)
    expect(slideCard).toBeDefined()
    expect(slideCard?.ownerHarness).toBe('claude-code')
    expect(slideCard?.session).toBe(claudeSessionId)
    expect(slideCard?.workspace).toBe(workspace)
    expect(slideCard?.root).toBe(published.root)
    expect(
      matchesOpenArtifactsSessionFilter(slideCard!, 'herdr:t1', {
        harness: 'claude-code',
        sessionId: claudeSessionId,
      }),
    ).toBe(true)
    // Unrelated Antigravity or sibling Claude session must NEVER match this slide.
    expect(
      matchesOpenArtifactsSessionFilter(slideCard!, 'herdr:t13d', {
        harness: 'antigravity',
        sessionId: 'agy-home-session',
      }),
    ).toBe(false)
    expect(
      matchesOpenArtifactsSessionFilter(slideCard!, 'herdr:t2', {
        harness: 'claude-code',
        sessionId: 'other-claude-session',
      }),
    ).toBe(false)

    // Real daemon Send-to-Claude wake routes LIVE through the native `claude-code` broker to `herdr:t1`.
    const daemonState = await readDaemon(isolatedHome)
    expect(daemonState).not.toBeNull()
    const wakeResult = await api<{ via?: string; status?: string }>(
      daemonState!,
      'artifacts.ask',
      { id: slideCard!.id, text: 'Make cover headline larger' },
    )
    expect(wakeResult.via).toBe('live')
    expect(wakeResult.status).toBe('delivered')
    expect(wakes).toHaveLength(1)
    expect(wakes[0]!.address).toBe('t1')
    expect(wakes[0]!.text).toContain('Make cover headline larger')

    // Standalone external Claude Code session (NOT attached to Vela) in the SAME workspace
    // MUST NOT be hijacked by Vela's native `claude-code` broker.
    const externalPublish = spawnSync(
      process.execPath,
      [
        cliScript,
        'artifact',
        JSON.stringify({
          action: 'publish',
          type_url: 'open-artifacts://type/slides',
          title: 'External Standalone Slides',
          location: 'workspace',
        }),
      ],
      {
        cwd: workspace,
        env: {
          ...cliEnv,
          OPEN_ARTIFACTS_SESSION: 'standalone-ghostty-claude-99',
          CLAUDE_CODE_SESSION_ID: 'standalone-ghostty-claude-99',
        } as NodeJS.ProcessEnv,
        encoding: 'utf8',
      },
    )
    expect(externalPublish.status).toBe(0)
    const externalPublished = JSON.parse(externalPublish.stdout) as {
      id?: string
      url: string
    }
    const externalId =
      externalPublished.id ?? externalPublished.url.split('/').at(-1)!
    expect(externalId).toBeTruthy()
    const externalWake = await api<{ via?: string }>(
      daemonState!,
      'artifacts.ask',
      { id: externalId, text: 'Should stay in external inbox' },
    )
    expect(externalWake.via).toBe('inbox')
    expect(wakes).toHaveLength(1)
    // Secondary native broker omits `hello.profile` so the daemon never persists an
    // adapter profile file over shipped external engine profiles (`claude-code.json`).
    expect(
      existsSync(join(isolatedHome, 'harnesses', 'claude-code.json')),
    ).toBe(false)

    // Queued inbox hand-over + `inbox.return`: a wake sent while the Claude session is
    // unattached queues on disk (`via: 'inbox'`); attaching while the terminal is blocked
    // MUST return it via `inbox.return`, and re-attaching once unblocked delivers it live.
    const queuedCaller = {
      session: 'herdr:t2',
      workspace,
      nativeBinding: {
        harness: 'claude-code' as const,
        sessionId: 'standalone-ghostty-claude-99',
      },
    }
    blockedAddresses.add('t2')
    await client.attachSession(queuedCaller, {
      title: 'Queued Claude',
      status: 'idle',
    })
    expect(wakes).toHaveLength(1)
    await client.detachSession(queuedCaller)

    blockedAddresses.delete('t2')
    await client.attachSession(queuedCaller, {
      title: 'Queued Claude',
      status: 'idle',
    })
    expect(wakes).toHaveLength(2)
    expect(wakes[1]!.address).toBe('t2')
    expect(wakes[1]!.text).toContain('Should stay in external inbox')
    await client.detachSession(queuedCaller)

    // Discovery must present ONLY the single Open Artifacts card and drop internal `cover.html`.
    const discovered = discoverSessionArtifacts(
      [
        {
          id: 'm1',
          sessionId: 's1',
          role: 'assistant',
          text: `Open ${published.view_url}`,
          createdAt: '2026-12-21T05:30:00Z',
          tools: [
            {
              id: 'w1',
              name: 'Write',
              input: {
                file_path: join(published.root, 'project/slides/cover.html'),
                content:
                  '<section id="cover"><h1>Vela Slides E2E</h1></section>',
              },
              status: 'done',
            },
          ],
        },
      ],
      {
        workspaceTarget: { kind: 'herdr', address: 't1' },
        workspaceCwd: workspace,
        openArtifacts: [slideCard!],
        openArtifactsSessionKey: 'herdr:t1',
        openArtifactsNativeBinding: {
          harness: 'claude-code',
          sessionId: claudeSessionId,
        },
      },
    )
    expect(discovered.map((item) => `${item.kind}:${item.title}`)).toEqual([
      'open-artifacts:Vela Slides E2E',
    ])

    // Subframe policy allows nested slides.type.localhost:<daemonPort> inside Shell, never from vela-artifact://.
    const view = await client.view(slideCard!.url)
    const daemonPort = new URL(started.daemonUrl!).port
    const allowOpt = {
      allowOpenArtifactsFrame: (
        input: Parameters<typeof shouldAllowFrameNavigation>[0],
      ) => client.isAllowedEmbedFrameNavigation(input.url, input),
    }
    expect(
      shouldAllowFrameNavigation(
        {
          url: `http://slides.type.localhost:${daemonPort}/slides/abc/`,
          isMainFrame: false,
          isInitiatedByMainFrame: false,
          frameUrl: '',
          initiatorUrl: view.viewUrl,
          parentFrameUrl: view.viewUrl,
        },
        allowOpt,
      ),
    ).toBe(true)
    expect(
      shouldAllowFrameNavigation(
        {
          url: `http://slides.type.localhost:${daemonPort}/slides/abc/`,
          isMainFrame: false,
          isInitiatedByMainFrame: false,
          frameUrl:
            'vela-artifact://0123456789abcdef0123456789abcdef/index.html',
          initiatorUrl:
            'vela-artifact://0123456789abcdef0123456789abcdef/index.html',
          parentFrameUrl: null,
        },
        allowOpt,
      ),
    ).toBe(false)
  }, 30_000)
})

describe('Standalone Host Bridge lazy OpenArtifactsClient initialization', () => {
  const tempDirs: string[] = []
  const bridges: BridgeServerHandle[] = []

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    while (bridges.length > 0) {
      await bridges.pop()!.dispose()
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  test('skips OpenArtifactsClient startup during cold boot and initializes once on first openArtifacts RPC', async () => {
    const startSpy = spyOn(OpenArtifactsClient.prototype, 'start')
    const disposeSpy = spyOn(OpenArtifactsClient.prototype, 'dispose')

    try {
      // 1. Cold start + non-openArtifacts RPC + dispose performs zero OpenArtifactsClient work.
      const dir1 = makeTempDir('vela-oa-lazy-unused-')
      const bridge1 = await createBridgeServer({
        host: '127.0.0.1',
        port: 0,
        serverName: 'Lazy OA Unused Test',
        configOptions: { configPath: join(dir1, 'mobile-bridge.json') },
        herdrOptions: { socketPath: join(dir1, 'missing.sock') },
        notificationEnv: { OPEN_ARTIFACTS_HOME: join(dir1, 'oa-home') },
        heartbeatIntervalMs: 0,
      })
      bridges.push(bridge1)

      expect(bridge1.router.hasDomain('openArtifacts')).toBe(true)
      expect(startSpy).toHaveBeenCalledTimes(0)

      await bridge1.router.dispatch(
        'bridge',
        { method: 'getBridgeInfo' },
        { caller: 'bridge' },
      )
      expect(startSpy).toHaveBeenCalledTimes(0)

      bridges.pop()
      await bridge1.dispose()
      expect(startSpy).toHaveBeenCalledTimes(0)
      expect(disposeSpy).toHaveBeenCalledTimes(0)

      // 2. Concurrent first openArtifacts RPCs lazily initialize once and dispose cleanly.
      const dir2 = makeTempDir('vela-oa-lazy-used-')
      const bridge2 = await createBridgeServer({
        host: '127.0.0.1',
        port: 0,
        serverName: 'Lazy OA Used Test',
        configOptions: { configPath: join(dir2, 'mobile-bridge.json') },
        herdrOptions: { socketPath: join(dir2, 'missing.sock') },
        notificationEnv: { OPEN_ARTIFACTS_HOME: join(dir2, 'oa-home') },
        heartbeatIntervalMs: 0,
      })
      bridges.push(bridge2)
      expect(startSpy).toHaveBeenCalledTimes(0)

      const [statusA, statusB] = (await Promise.all([
        bridge2.router.dispatch(
          'openArtifacts',
          { method: 'getStatus' },
          { caller: 'bridge' },
        ),
        bridge2.router.dispatch(
          'openArtifacts',
          { method: 'getStatus' },
          { caller: 'bridge' },
        ),
      ])) as Array<{ state: string }>
      expect(statusA.state).toBe('offline')
      expect(statusB.state).toBe('offline')
      expect(startSpy).toHaveBeenCalledTimes(1)

      const statusC = (await bridge2.router.dispatch(
        'openArtifacts',
        { method: 'getStatus' },
        { caller: 'bridge' },
      )) as { state: string }
      expect(statusC.state).toBe('offline')
      expect(startSpy).toHaveBeenCalledTimes(1)

      bridges.pop()
      await bridge2.dispose()
      expect(disposeSpy).toHaveBeenCalledTimes(1)
    } finally {
      startSpy.mockRestore()
      disposeSpy.mockRestore()
    }
  })
})
