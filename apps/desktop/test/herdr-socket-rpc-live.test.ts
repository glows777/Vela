import { describe, expect, test } from 'bun:test'
import { execFile, execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { startIsolatedHerdrCore } from '../../../test/support/isolated-herdr.ts'
import { createBridgeServer } from '../src/bridge/server.ts'
import {
  manageAgyHostContextHook,
  resolveAgyHostContextPluginDir,
} from '../src/main/herdr/adapters/agy/host-context-hook.ts'
import { ensurePiTelemetryExtensionFile } from '../src/main/herdr/adapters/pi/telemetry-extension.ts'
import { HerdrClient } from '../src/main/herdr/client.ts'
import { GitWorktreeService } from '../src/main/herdr/worktree-service.ts'
import { discoverRemoteHostViaHc } from '../src/main/remote-hosts/hc-discover.ts'
import { waitFor } from './herdr-fake-core.ts'

const HC_BIN = Bun.which('hc')

type PiExtHandler = (event?: unknown, ctx?: unknown) => void
type PiTelemetryModule = {
  default(api: {
    on(event: string, handler: PiExtHandler): void
    getThinkingLevel?: () => string
  }): void
}

function runAsync(
  file: string,
  args: readonly string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; input?: string },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      [...args],
      { cwd: opts.cwd, env: opts.env, encoding: 'utf8', timeout: 5_000 },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    )
    child.stdin?.end(opts.input ?? '')
  })
}

describe('Real isolated herdr-core persistent socket RPC verification (zero hc spawns)', () => {
  test.skipIf(!HC_BIN)(
    'executes worktree git ops, host-bridge discovery, pi telemetry, and agy .mjs hooks over real herdr-core sockets with zero hc CLI spawns (leaks=0)',
    async () => {
      const isoHc = await startIsolatedHerdrCore({
        prefix: 'sock-rpc-',
        explicitSocket: true,
        createdAt: import.meta.path,
      })
      if (!isoHc) return

      const { root, home, socketPath, env: hcEnv } = isoHc
      const poisonBinDir = join(root, 'poison-bin')
      mkdirSync(poisonBinDir, { recursive: true })
      const hcSpawnLog = join(root, 'hc-spawn.log')
      const poisonHc = join(poisonBinDir, 'hc')
      writeFileSync(
        poisonHc,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> "${hcSpawnLog}"\nexit 99\n`,
      )
      chmodSync(poisonHc, 0o755)

      const poisonedEnv: NodeJS.ProcessEnv = {
        ...hcEnv,
        PATH: `${poisonBinDir}:${hcEnv.PATH ?? process.env.PATH ?? '/usr/bin:/bin'}`,
      }

      const client = new HerdrClient({
        socketPath,
        env: { ...hcEnv, VELA_HERDR_SOCKET: socketPath },
        home,
      })
      let worktreeService: GitWorktreeService | null = null
      let bridge: Awaited<ReturnType<typeof createBridgeServer>> | null = null
      const spawnedTerminals: string[] = []
      const prevHcId = process.env.HC_TERMINAL_ID
      const prevHcSock = process.env.HC_TERMINAL_SOCKET
      const prevPath = process.env.PATH

      try {
        client.start()
        await waitFor(
          () => client.getSnapshot().connection === 'connected',
          5_000,
        )

        // Route synthetic remote machine name through the real persistent framed `HerdrClient.machineExec`
        // executing on this isolated `herdr-core` (local core execution when `on` is omitted).
        const persistentMachineExec = (
          opts: Parameters<HerdrClient['machineExec']>[0],
        ) =>
          client.machineExec({
            ...opts,
            on: undefined,
            env: { ...(opts.env ?? {}), HOME: home },
          })

        // 1. GitWorktreeService over persistent framed `HerdrClient.machineExec` (real git repo).
        const repoDir = join(root, 'repo')
        mkdirSync(repoDir, { recursive: true })
        const gitEnv = {
          ...poisonedEnv,
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        }
        execFileSync('git', ['init', '-b', 'main'], {
          cwd: repoDir,
          env: gitEnv,
        })
        writeFileSync(join(repoDir, 'README.md'), 'hello\n', 'utf8')
        execFileSync('git', ['add', 'README.md'], { cwd: repoDir, env: gitEnv })
        execFileSync('git', ['commit', '-m', 'init'], {
          cwd: repoDir,
          env: gitEnv,
        })

        worktreeService = new GitWorktreeService({
          machineExec: persistentMachineExec,
          home,
          env: poisonedEnv,
        })
        const listed = await worktreeService.listWorktrees('iso-box', repoDir)
        expect(listed.repoRoot).toBe(repoDir)
        expect(listed.worktrees).toHaveLength(1)
        expect(listed.worktrees[0]?.branch).toBe('main')

        const inspected = await worktreeService.inspectWorktree({
          machine: 'iso-box',
          worktreePath: repoDir,
        })
        expect(inspected.isGitRepo).toBe(true)
        expect(inspected.branchName).toBe('main')
        expect(inspected.dirty).toBe(false)

        // 2. discoverRemoteHostViaHc over persistent framed `HerdrClient.machineExec` + real Bridge /v1/health.
        const bridgeCfgDir = join(home, '.vela')
        mkdirSync(bridgeCfgDir, { recursive: true, mode: 0o700 })
        const bridgeCfgPath = join(bridgeCfgDir, 'mobile-bridge.json')
        bridge = await createBridgeServer({
          host: '127.0.0.1',
          port: 0,
          serverName: 'Iso Box',
          configOptions: { configPath: bridgeCfgPath },
          herdrOptions: { socketPath, home },
          enableProjects: false,
        })
        chmodSync(bridgeCfgPath, 0o600)
        const bridgePort = Number(new URL(bridge.baseUrl).port)
        const discovered = await discoverRemoteHostViaHc({
          machine: '100.75.47.115',
          machineTarget: 'user@100.75.47.115',
          port: bridgePort,
          machineExec: persistentMachineExec,
          fetchFn: (input, init) => {
            const raw = typeof input === 'string' ? input : input.toString()
            return fetch(raw.replace('100.75.47.115', '127.0.0.1'), init)
          },
        })
        expect(discovered.serverId).toBe(bridge.config.serverId)
        expect(discovered.via).toBe('hc-machine-ip')

        // 3. Real `agy` Windows .mjs hooks talking directly to isolated `herdr-core` socket (0 hc spawns).
        const tAgy = await client.run({
          argv: ['/bin/sleep', '30'],
          cwd: root,
        })
        spawnedTerminals.push(tAgy.address)
        const hookOpts = {
          home,
          env: { HOME: home },
          platform: 'win32' as const,
        }
        expect(manageAgyHostContextHook('install', hookOpts).ok).toBe(true)
        const pluginDir = resolveAgyHostContextPluginDir(hookOpts)
        const agyHookEnv: NodeJS.ProcessEnv = {
          ...poisonedEnv,
          HC_TERMINAL_ID: tAgy.address,
          HC_TERMINAL_SOCKET: socketPath,
        }
        await runAsync(
          process.execPath,
          [join(pluginDir, 'hooks', 'session-start.mjs')],
          {
            cwd: pluginDir,
            env: agyHookEnv,
            input: JSON.stringify({ conversationId: 'conv-live-1' }),
          },
        )
        await waitFor(async () => {
          const t = await client.get(tAgy.address)
          return (
            t.labels['vela.session'] === 'agy:id:conv-live-1' &&
            t.labels['vela.phase'] === 'idle'
          )
        }, 3_000)

        await runAsync(
          process.execPath,
          [join(pluginDir, 'hooks', 'session-bind.mjs')],
          {
            cwd: pluginDir,
            env: agyHookEnv,
            input: JSON.stringify({
              conversationId: 'conv-live-resumed-2',
              invocationNum: 0,
            }),
          },
        )
        await waitFor(async () => {
          const t = await client.get(tAgy.address)
          return t.labels['vela.session'] === 'agy:id:conv-live-resumed-2'
        }, 3_000)

        // 4. Real `vela-pi-telemetry.mjs` persistent node:net socket talking directly to isolated `herdr-core` (0 hc spawns).
        const tPi = await client.run({
          argv: ['/bin/sleep', '30'],
          cwd: root,
        })
        spawnedTerminals.push(tPi.address)
        const extPath = ensurePiTelemetryExtensionFile({
          dir: join(root, 'pi-ext'),
        })
        expect(extPath).not.toBeNull()

        process.env.PATH = poisonedEnv.PATH
        process.env.HC_TERMINAL_ID = tPi.address
        process.env.HC_TERMINAL_SOCKET = socketPath
        const piMod = (await import(
          `${pathToFileURL(extPath!).href}?live=${Date.now()}`
        )) as PiTelemetryModule
        const handlers = new Map<string, PiExtHandler>()
        piMod.default({
          on: (ev, fn) => handlers.set(ev, fn),
          getThinkingLevel: () => 'high',
        })
        handlers.get('session_start')!(
          {},
          {
            mode: 'print',
            sessionManager: { getSessionId: () => 'pi-live-sess-1' },
            model: { provider: 'anthropic', id: 'claude-sonnet-4' },
          },
        )
        handlers.get('agent_start')!({}, { mode: 'print' })
        handlers.get('agent_end')!({}, { mode: 'print' })
        await waitFor(async () => {
          const t = await client.get(tPi.address)
          return (
            t.labels['vela.session'] === 'pi:id:pi-live-sess-1' &&
            t.labels['vela.model'] === 'anthropic/claude-sonnet-4' &&
            t.labels['vela.effort'] === 'high' &&
            t.labels['vela.phase'] === 'done'
          )
        }, 3_000)
        handlers.get('session_shutdown')!({}, { mode: 'print' })

        // Assert ZERO `hc` CLI subprocesses were spawned across ALL 4 paths!
        expect(existsSync(hcSpawnLog)).toBe(false)
      } finally {
        if (prevHcId !== undefined) process.env.HC_TERMINAL_ID = prevHcId
        else delete process.env.HC_TERMINAL_ID
        if (prevHcSock !== undefined)
          process.env.HC_TERMINAL_SOCKET = prevHcSock
        else delete process.env.HC_TERMINAL_SOCKET
        if (prevPath !== undefined) process.env.PATH = prevPath
        else delete process.env.PATH
        worktreeService?.dispose()
        if (bridge) await bridge.dispose()
        for (const addr of spawnedTerminals) {
          await client.kill(addr).catch(() => {})
        }
        client.stop()
        await isoHc.stop()
      }
    },
    30_000,
  )
})
