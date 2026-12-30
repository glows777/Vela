import { afterEach, describe, expect, test } from 'bun:test'
import { execFile, execFileSync } from 'node:child_process'
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import {
  type ProjectHerdrClient,
  ProjectLauncher,
} from '../../src/main/projects/launcher.ts'
import { buildProjectWakeEnv } from '../../src/main/projects/launcher-argv.ts'
import { ProjectLibraryService } from '../../src/main/projects/library-service.ts'
import { materializeRemoteProjectSessionBundle } from '../../src/main/projects/remote-session-bundle.ts'
import { redactProjectRpcSecrets } from '../../src/main/projects/router-domain.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import type {
  HerdrExecOptions,
  HerdrExecResult,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import type { ProjectEngineId } from '../../src/shared/projects.ts'

const tempDirs: string[] = []
const cleanupFns: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanupFns.splice(0).reverse()) {
    await fn()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

describe('Remote SSH Workers Projects v3 Parity (P0 #1)', () => {
  test('remote SSH workers receive full v3 MCP parity across all 5 engines, zero secrets on exec argv, wake refresh, and secret redaction', async () => {
    const agentDir = makeTempDir('vela-rem-agent-')
    const fakeLocalHome = makeTempDir('vela-rem-local-home-')
    const fakeRemoteHome = makeTempDir('vela-rem-ssh-home-')
    const store = new ProjectStore({ agentDir, env: {} })
    const libraryService = new ProjectLibraryService({ store })

    // Run REAL /bin/sh staging script against fakeRemoteHome via mock machineExec
    const execInvocations: HerdrExecOptions[] = []
    const machineExec = async (
      opts: HerdrExecOptions,
    ): Promise<HerdrExecResult> => {
      execInvocations.push(opts)
      expect(opts.argv.join(' ')).not.toContain('vpt_')
      return await new Promise<HerdrExecResult>((resolve, reject) => {
        const child = execFile(
          opts.argv[0]!,
          opts.argv.slice(1),
          {
            cwd: opts.cwd || fakeRemoteHome,
            env: {
              PATH: process.env.PATH ?? '/usr/bin:/bin',
              HOME: fakeRemoteHome,
            },
            encoding: 'utf8',
          },
          (err, stdout, stderr) => {
            if (err && typeof err.code !== 'number') {
              reject(err)
              return
            }
            resolve({
              code:
                typeof (err as { code?: unknown } | null)?.code === 'number'
                  ? (err as { code: number }).code
                  : 0,
              timed_out: false,
              stdout: stdout ?? '',
              stderr: stderr ?? '',
            })
          },
        )
        child.stdin?.end(opts.input ?? '')
      })
    }

    const removedRemoteWorktrees: string[] = []
    const worktreeService = new GitWorktreeService({
      home: fakeLocalHome,
      machineExec,
    })
    worktreeService.createWorktree = async (input) => ({
      machine: input.machine,
      repoPath: input.repoPath,
      worktreePath: '/srv/remote-worktrees/wt-1',
      branch: 'vela/remote-task',
      baseBranch: 'main',
      createdAt: Date.now(),
    })
    worktreeService.removeWorktree = async (input) => {
      removedRemoteWorktrees.push(input.worktreePath)
      return {
        removed: true,
        worktreePath: input.worktreePath,
        branchDeleted: false,
      }
    }
    cleanupFns.push(() => worktreeService.dispose())

    const terminals = new Map<string, HerdrTerminal>()
    const herdrClient: ProjectHerdrClient = {
      getSnapshot: () => ({
        connection: 'connected',
        socketPath: '/tmp/rem-hc.sock',
        version: '0.1.23',
        coreName: 'local',
        features: [],
        terminals: [...terminals.values()],
        machines: [],
        docs: {},
        templates: [],
        herdrAppAvailable: false,
        sessionTitles: {},
      }),
      async machineExec(opts) {
        // Prove `this` stays bound to herdrClient (matching real HerdrClient class method)
        expect(this).toBe(herdrClient)
        return await machineExec(opts)
      },
      async run(input) {
        const addr = `ssh-box:t${terminals.size + 1}`
        const term: HerdrTerminal = {
          address: addr,
          machine: input.on ?? null,
          engine: input.argv?.[0] ?? null,
          name: input.name ?? null,
          title: input.name ?? '',
          labels: { ...(input.labels ?? {}) },
          argv: [...(input.argv ?? [])],
          cwd: input.cwd ?? '',
          state: 'live',
          created_ms: Date.now(),
          finished_ms: null,
          pid: 9000,
          parent: null,
          cols: 120,
          rows: 40,
          keep: true,
          reason: null,
          exit_code: null,
          signal: null,
          turn: 0,
          reported: false,
          status: null,
          status_ms: null,
          records: {},
          foreground: null,
          first_message: null,
          template: null,
          identity: '',
        }
        terminals.set(addr, term)
        return term
      },
      async get(addr) {
        return terminals.get(addr)!
      },
      async label(addr, labels) {
        const next = {
          ...terminals.get(addr)!,
          labels: { ...terminals.get(addr)!.labels, ...labels },
        }
        terminals.set(addr, next)
        return next
      },
    }

    const proj = await store.createProject({
      name: 'Remote Parity',
      repos: [
        {
          id: 'remote-r1',
          path: '/srv/repos/app',
          machine: 'ssh-box',
          defaultBranch: 'main',
        },
      ],
    })
    const bridgeBaseUrl = 'http://host.bridge:48888'
    const launcher = new ProjectLauncher({
      store,
      libraryService,
      worktreeService,
      herdrClient,
      launchOptions: { home: fakeLocalHome, env: {} },
      mcpSessionProvider: ({ threadId, machine }) =>
        machine === null
          ? {
              url: 'http://127.0.0.1:41111/mcp',
              token: `vpt_local_${threadId}`,
            }
          : {
              url: `${bridgeBaseUrl}/v1/projects/mcp`,
              token: `vpt_remote_${threadId}`,
            },
    })

    const engines: ProjectEngineId[] = ['codex', 'claude', 'pi', 'vela', 'agy']
    for (const engine of engines) {
      const spawned = await launcher.launchWorkerThread(proj.slug, {
        title: `Remote ${engine}`,
        repoId: 'remote-r1',
        engineOverride: { engine },
        runSetupScript: false,
      })
      const expectedMcpUrl = `${bridgeBaseUrl}/v1/projects/mcp`
      const expectedToken = `vpt_remote_${spawned.thread.id}`
      expect(spawned.env.VELA_PROJECT_V3, engine).toBe('1')
      expect(spawned.env.VELA_PROJECT_ROLE, engine).toBe('thread')
      expect(spawned.sessionBundle?.remote, engine).toBe(true)
      expect(spawned.sessionBundle?.mcpUrl, engine).toBe(expectedMcpUrl)
      // Security invariant: Bearer token MUST NEVER appear on process argv for ANY remote engine
      expect(spawned.argv.join(' '), engine).not.toContain(expectedToken)
      expect(spawned.argv.join(' '), engine).not.toContain('vpt_')

      if (engine === 'codex') {
        expect(spawned.env.VELA_PROJECT_TOKEN).toBe(expectedToken)
        expect(
          spawned.argv.some((a) => a.startsWith('developer_instructions=')),
        ).toBe(true)
        expect(
          spawned.argv.some(
            (a) =>
              a.includes(`url="${expectedMcpUrl}"`) &&
              a.includes('bearer_token_env_var="VELA_PROJECT_TOKEN"'),
          ),
        ).toBe(true)
      } else {
        expect(spawned.env.VELA_PROJECT_TOKEN, engine).toBeUndefined()
      }

      if (engine === 'claude') {
        const sessionDir = spawned.sessionBundle!.sessionDir
        const rolePromptFile = spawned.sessionBundle!.rolePromptFile
        const claudeMcpFile = spawned.sessionBundle!.claudeMcpConfigFile!
        expect(statSync(sessionDir).mode & 0o777).toBe(0o700)
        expect(statSync(rolePromptFile).mode & 0o777).toBe(0o600)
        expect(statSync(claudeMcpFile).mode & 0o777).toBe(0o600)
        expect(spawned.argv).toContain('--append-system-prompt-file')
        expect(spawned.argv).toContain(rolePromptFile)
        const mcpIdx = spawned.argv.indexOf('--mcp-config')
        expect(mcpIdx).toBeGreaterThan(-1)
        expect(spawned.argv[mcpIdx + 1]).toBe(claudeMcpFile)
        const cfg = JSON.parse(readFileSync(claudeMcpFile, 'utf8')) as {
          mcpServers: {
            vela_project: {
              type: string
              url: string
              headers: { Authorization: string }
            }
          }
        }
        expect(cfg.mcpServers.vela_project).toEqual({
          type: 'http',
          url: expectedMcpUrl,
          headers: { Authorization: `Bearer ${expectedToken}` },
        })
        expect(spawned.argv.at(-1)).toBe('--')
        expect(
          (
            redactProjectRpcSecrets({
              header: `Bearer ${expectedToken}`,
            }) as { header: string }
          ).header,
        ).toBe('Bearer [redacted]')
      }

      if (engine === 'pi' || engine === 'vela') {
        const sessionDir = spawned.sessionBundle!.sessionDir
        expect(statSync(sessionDir).mode & 0o777).toBe(0o700)
        expect(basename(spawned.sessionBundle!.mcpExtensionFile!)).toBe(
          'mcp.ts',
        )
        expect(
          statSync(spawned.sessionBundle!.mcpConfigFile!).mode & 0o777,
        ).toBe(0o600)
        const stagedCfg = JSON.parse(
          readFileSync(spawned.sessionBundle!.mcpConfigFile!, 'utf8'),
        ) as {
          url: string
          token: string
          role: string
          tools: Array<{ name: string }>
        }
        expect(stagedCfg).toMatchObject({
          url: expectedMcpUrl,
          token: expectedToken,
          role: 'thread',
        })
        const toolNames = stagedCfg.tools.map((t) => t.name)
        expect(toolNames).toContain('get_project_info')
        expect(toolNames).toContain('register_artifact')
        expect(toolNames).not.toContain('message_notify')
        expect(spawned.argv).toContain('--append-system-prompt')
        expect(spawned.argv).toContain('-e')
        expect(spawned.argv).toContain(spawned.sessionBundle!.mcpExtensionFile!)
      }

      if (engine === 'agy') {
        const sessionDir = spawned.sessionBundle!.sessionDir
        expect(spawned.argv).toContain('--add-dir')
        expect(spawned.argv).toContain(sessionDir)
        const pluginDir = spawned.sessionBundle!.agyPluginDir!
        const mcpCfg = JSON.parse(
          readFileSync(join(pluginDir, 'mcp_config.json'), 'utf8'),
        ) as {
          mcpServers: {
            vela_project: { url: string; headers: { Authorization: string } }
          }
        }
        expect(mcpCfg.mcpServers.vela_project.url).toBe(expectedMcpUrl)
        expect(mcpCfg.mcpServers.vela_project.headers.Authorization).toBe(
          `Bearer ${expectedToken}`,
        )
        const startHook = join(pluginDir, 'hooks', 'session-start.sh')
        expect(statSync(startHook).mode & 0o777).toBe(0o755)
        const hookOut = JSON.parse(
          execFileSync('/bin/sh', [startHook], {
            env: {
              PATH: process.env.PATH ?? '/usr/bin:/bin',
              VELA_PROJECT_ROLE: 'thread',
            },
            encoding: 'utf8',
          }).trim(),
        ) as { injectSteps?: unknown[] }
        expect(Array.isArray(hookOut.injectSteps)).toBe(true)
        expect(JSON.stringify(hookOut)).toContain('Vela Project Worker Thread')
        expect(
          JSON.parse(
            execFileSync('/bin/sh', [startHook], {
              env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
              encoding: 'utf8',
            }).trim(),
          ),
        ).toEqual({})
      }
    }

    // Wake refresh (`buildProjectWakeEnv`) also refreshes remote v3 MCP bundles & tokens
    let wakeBundle: { remote?: boolean; mcpConfigFile?: string } | undefined
    const refreshedPiEnv = await buildProjectWakeEnv({
      project: proj,
      role: 'thread',
      threadId: 'thr_wake_rem',
      engine: 'pi',
      machine: 'ssh-box',
      agentDir,
      machineExec,
      mcpSessionProvider: () => ({
        url: `${bridgeBaseUrl}/v1/projects/mcp`,
        token: 'vpt_refreshed_remote_pi',
      }),
      onBundleReady: (bundle) => {
        wakeBundle = bundle
      },
    })
    expect(refreshedPiEnv.VELA_PROJECT_V3).toBe('1')
    expect(refreshedPiEnv.VELA_PROJECT_TOKEN).toBeUndefined()
    expect(wakeBundle?.remote).toBe(true)
    const refreshedCfg = JSON.parse(
      readFileSync(wakeBundle!.mcpConfigFile!, 'utf8'),
    ) as { token: string }
    expect(refreshedCfg.token).toBe('vpt_refreshed_remote_pi')

    // Remote claude returns null when machineExec is unavailable (never falls back to argv token)
    const noExecClaude = await materializeRemoteProjectSessionBundle({
      machine: 'ssh-box',
      sessionId: 'no-exec-claude',
      engine: 'claude',
      role: 'thread',
      projectSlug: proj.slug,
      threadId: 'thr_noexec',
      mcpUrl: `${bridgeBaseUrl}/v1/projects/mcp`,
      token: 'vpt_never_on_argv',
      machineExec: null,
    })
    expect(noExecClaude).toBeNull()

    // ProjectRuntime rejects remote SSH worker launch loudly when no reachable Host Bridge URL is configured
    // and rolls back the created remote worktree cleanly
    const { ProjectRuntime } = await import(
      '../../src/main/projects/runtime.ts'
    )
    const rtAgentDir = makeTempDir('vela-rem-nobridge-')
    const rt = new ProjectRuntime({
      herdr: {
        worktreeService,
        client: herdrClient,
        subscribeSnapshot: () => () => {},
      },
      paths: { agentDir: rtAgentDir },
      launchOptions: { home: fakeLocalHome, env: {} },
      sleepPolicyOptions: { sweepIntervalMs: 0 },
      routinePollIntervalMs: 0,
    })
    await rt.start()
    try {
      await rt.createProject({
        name: 'No Bridge Remote',
        slug: 'no-bridge-remote',
        repos: [
          {
            id: 'remote-r1',
            path: '/srv/repos/app',
            machine: 'ssh-box',
            defaultBranch: 'main',
          },
        ],
      })
      await expect(
        rt.spawnThread('no-bridge-remote', {
          title: 'Should reject without bridge',
          repoId: 'remote-r1',
          runSetupScript: false,
        }),
      ).rejects.toThrow(/reachable Host Bridge URL.*\/v1\/projects\/mcp/i)
      expect(removedRemoteWorktrees).toEqual(['/srv/remote-worktrees/wt-1'])
    } finally {
      await rt.dispose()
    }
  })
})
