import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { stopDaemon } from '@openartifactsai/harness-kit'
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

    const client = new OpenArtifactsClient({
      home: isolatedHome,
      env: isolatedEnv,
      runtime,
      autoStart: false,
      reconnect: { minMs: 250, maxMs: 1_000 },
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
    await client.attachSession(
      { session: 'herdr:t1', workspace },
      { title: 'Local Claude Session', status: 'idle' },
    )

    const cliScript = join(runtime!.dir, 'scripts/open-artifacts.mjs')
    const cliEnv: Record<string, string | undefined> = {
      ...isolatedEnv,
      ANTIGRAVITY_AGENT: undefined,
      ANTIGRAVITY_CONVERSATION_ID: undefined,
      CODEX_THREAD_ID: undefined,
      CLAUDECODE: '1',
      CLAUDE_CODE_SESSION_ID: 'external-claude-session-1103',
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
    expect(slideCard?.workspace).toBe(workspace)
    expect(slideCard?.root).toBe(published.root)
    expect(
      matchesOpenArtifactsSessionFilter(slideCard!, 'herdr:t1', workspace),
    ).toBe(true)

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
