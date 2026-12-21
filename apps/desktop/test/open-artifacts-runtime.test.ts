import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { stopDaemon } from '@openartifactsai/harness-kit'
import { OpenArtifactsClient } from '../src/main/artifacts/open-artifacts-client.ts'
import {
  BUNDLED_OPEN_ARTIFACTS_RESOURCE_DIR,
  canStartOpenArtifactsDaemon,
  formatOpenArtifactsStartError,
  readBundledOpenArtifactsRuntime,
  resolveBundledOpenArtifactsRuntime,
} from '../src/main/artifacts/open-artifacts-runtime.ts'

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
  }, 30_000)
})
