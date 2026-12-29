import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  mergeClaudeSettingsWithTelemetry,
  prepareClaudeLaunch,
} from '../../src/main/herdr/adapters/claude/launch.ts'
import { GitWorktreeService } from '../../src/main/herdr/worktree-service.ts'
import { ProjectChannelStore } from '../../src/main/projects/channel-store.ts'
import {
  buildProjectEngineArgv,
  type ProjectHerdrClient,
  ProjectLauncher,
} from '../../src/main/projects/launcher.ts'
import { ProjectLibraryService } from '../../src/main/projects/library-service.ts'
import {
  readProjectTurnState,
  startProjectMcpServer,
  writeProjectTurnState,
} from '../../src/main/projects/mcp-server.ts'
import { ProjectMemoryService } from '../../src/main/projects/memory-service.ts'
import { physicalPath } from '../../src/main/projects/paths.ts'
import { UNCLOSED_TURN_REMINDER_TEXT } from '../../src/main/projects/prompts.ts'
import { redactProjectRpcSecrets } from '../../src/main/projects/router-domain.ts'
import { ProjectRpcAuthService } from '../../src/main/projects/rpc-auth.ts'
import {
  disposeProjectSessionBundle,
  materializeProjectSessionBundle,
  pruneProjectSessionBundles,
} from '../../src/main/projects/session-bundle.ts'
import { ProjectStore } from '../../src/main/projects/store.ts'
import type {
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'

const cleanupDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of closeables.splice(0).reverse()) await fn()
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

function runShellHook(
  scriptPath: string,
  env: Record<string, string>,
  stdinText = '',
): Record<string, unknown> {
  const stdout = execFileSync('/bin/sh', [scriptPath], {
    input: stdinText,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
    encoding: 'utf8',
  }).trim()
  return JSON.parse(stdout) as Record<string, unknown>
}

describe('5-engine zero-pollution per-session bundles, merged Claude settings, hooks, and OS/FS isolation', () => {
  test('claude bundle writes 0700/0600 files, merges telemetry+project hooks into ONE --settings, adds -- after --mcp-config, and hooks consume terminated state cleanly', async () => {
    const agentDir = makeTempDir('vela-sb-claude-')
    const bundle = await materializeProjectSessionBundle({
      agentDir,
      sessionId: 'alpha-main_1',
      engine: 'claude',
      role: 'main',
      projectSlug: 'alpha',
      threadId: 'main_1',
      mcpUrl: 'http://127.0.0.1:43210/mcp',
      token: 'vpt_secret_claude_token',
      injectHostContext: true,
    })

    expect(statSync(bundle.sessionDir).mode & 0o777).toBe(0o700)
    expect(statSync(bundle.claudeMcpConfigFile!).mode & 0o777).toBe(0o600)
    expect(statSync(bundle.claudeSettingsFile!).mode & 0o777).toBe(0o600)
    expect(bundle.mcpConfigFile).toBeUndefined()
    expect(existsSync(join(bundle.sessionDir, 'mcp-config.json'))).toBe(false)

    const mcpJson = JSON.parse(
      readFileSync(bundle.claudeMcpConfigFile!, 'utf8'),
    ) as {
      mcpServers: {
        vela_project: {
          type: string
          url: string
          headers: { Authorization: string }
        }
      }
    }
    expect(mcpJson.mcpServers.vela_project).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:43210/mcp',
      headers: { Authorization: 'Bearer vpt_secret_claude_token' },
    })

    const settings = JSON.parse(
      readFileSync(bundle.claudeSettingsFile!, 'utf8'),
    ) as { hooks: Record<string, unknown[]> }
    expect(settings.hooks.SessionStart).toHaveLength(1)
    expect(settings.hooks.UserPromptSubmit).toHaveLength(1)
    expect(settings.hooks.PermissionRequest).toHaveLength(1)
    expect(settings.hooks.PostToolUse).toHaveLength(1)
    expect(settings.hooks.Stop).toHaveLength(1)

    // buildProjectEngineArgv emits --append-system-prompt-file, --settings, --mcp-config, and trailing --
    const builtNoPrompt = buildProjectEngineArgv({
      target: { engine: 'claude' },
      mountDirs: ['/repo-a'],
      sessionBundle: bundle,
    })
    expect(builtNoPrompt.argv.at(-1)).toBe('--')
    expect(builtNoPrompt.argv).toContain('--append-system-prompt-file')
    expect(builtNoPrompt.argv).toContain('--mcp-config')

    const builtWithPrompt = buildProjectEngineArgv({
      target: { engine: 'claude' },
      mountDirs: [],
      initialPrompt: 'Hello coordinator',
      sessionBundle: bundle,
    })
    const ddIdx = builtWithPrompt.argv.indexOf('--')
    expect(ddIdx).toBeGreaterThan(builtWithPrompt.argv.indexOf('--mcp-config'))
    expect(builtWithPrompt.argv[ddIdx + 1]).toBe('Hello coordinator')

    // prepareClaudeLaunch keeps strictly ONE --settings flag
    const prepared = prepareClaudeLaunch({
      argv: builtWithPrompt.argv,
      labels: {},
      telemetry: true,
      idGenerator: () => 'sid-123',
    })
    expect(prepared.argv.filter((a) => a === '--settings')).toHaveLength(1)

    // Inline JSON --settings is merged in-place with telemetry into ONE --settings flag
    const inlinePrepared = prepareClaudeLaunch({
      argv: [
        'claude',
        '--settings',
        JSON.stringify({
          hooks: { PostToolUse: [{ matcher: 'foo', hooks: [] }] },
        }),
      ],
      labels: {},
      telemetry: true,
      idGenerator: () => 'sid-456',
    })
    expect(inlinePrepared.argv.filter((a) => a === '--settings')).toHaveLength(
      1,
    )
    const inlineMerged = JSON.parse(
      inlinePrepared.argv[inlinePrepared.argv.indexOf('--settings') + 1]!,
    ) as { hooks: Record<string, unknown[]> }
    expect(inlineMerged.hooks.SessionStart).toHaveLength(1)
    expect(inlineMerged.hooks.PostToolUse).toHaveLength(1)
    expect(mergeClaudeSettingsWithTelemetry({ hooks: {} })).toContain(
      'SessionStart',
    )

    // Live hook execution: PostToolUse consumes terminated=true (prevents Turn 2 premature kill)
    const postHook = join(bundle.sessionDir, 'hooks', 'claude-post-tool-use.sh')
    const stopHook = join(bundle.sessionDir, 'hooks', 'claude-stop.sh')

    await writeProjectTurnState(bundle.turnStateFile, bundle.sessionDir, {
      wakeId: 'w1',
      closed: true,
      terminated: true,
      reason: 'post_message',
      updatedAt: 1000,
    })
    expect(runShellHook(postHook, { VELA_PROJECT_ROLE: 'main' })).toEqual({
      continue: false,
      stopReason: 'Turn concluded via vela-project-mcp.',
    })
    // Second run sees terminated cleared to false (safe for Turn 2 interactive/interim calls)
    const consumedState = await readProjectTurnState(
      bundle.turnStateFile,
      bundle.sessionDir,
    )
    expect(consumedState?.terminated).toBe(false)
    expect(consumedState?.closed).toBe(true)
    expect(runShellHook(postHook, { VELA_PROJECT_ROLE: 'main' })).toEqual({})

    // Stop hook blocks ONCE when wakeId set & closed=false; skips when stop_hook_active=true
    await writeProjectTurnState(bundle.turnStateFile, bundle.sessionDir, {
      wakeId: 'w2',
      closed: false,
      terminated: false,
      reason: null,
      updatedAt: 2000,
    })
    expect(runShellHook(stopHook, { VELA_PROJECT_ROLE: 'main' }, '{}')).toEqual(
      {
        decision: 'block',
        reason: UNCLOSED_TURN_REMINDER_TEXT,
      },
    )
    expect(
      runShellHook(
        stopHook,
        { VELA_PROJECT_ROLE: 'main' },
        JSON.stringify({ stop_hook_active: true }),
      ),
    ).toEqual({})
  })

  test('agy bundle builds --add-dir plugin with SessionStart, PostInvocation:terminate, and Stop:continue gated on VELA_PROJECT_ROLE', async () => {
    const agentDir = makeTempDir('vela-sb-agy-')
    const bundle = await materializeProjectSessionBundle({
      agentDir,
      sessionId: 'alpha-thr_agy',
      engine: 'agy',
      role: 'thread',
      projectSlug: 'alpha',
      threadId: 'thr_agy',
      mcpUrl: 'http://127.0.0.1:43211/mcp',
      token: 'vpt_secret_agy_token',
    })

    const built = buildProjectEngineArgv({
      target: { engine: 'agy' },
      mountDirs: ['/lib'],
      sessionBundle: bundle,
    })
    expect(built.argv).toContain('--add-dir')
    expect(built.argv).toContain(bundle.sessionDir)
    expect(built.argv).not.toContain('--settings')
    expect(bundle.mcpConfigFile).toBeUndefined()
    expect(existsSync(join(bundle.sessionDir, 'mcp-config.json'))).toBe(false)

    const pluginDir = bundle.agyPluginDir!
    const mcpCfg = JSON.parse(
      readFileSync(join(pluginDir, 'mcp_config.json'), 'utf8'),
    ) as {
      mcpServers: {
        vela_project: { url: string; headers: { Authorization: string } }
      }
    }
    expect(mcpCfg.mcpServers.vela_project.headers.Authorization).toBe(
      'Bearer vpt_secret_agy_token',
    )

    const startScript = join(pluginDir, 'hooks', 'session-start.sh')
    const postScript = join(pluginDir, 'hooks', 'post-invocation.sh')
    const stopScript = join(pluginDir, 'hooks', 'stop.sh')

    // Fail-open when VELA_PROJECT_ROLE unset
    expect(runShellHook(startScript, {})).toEqual({})
    expect(runShellHook(postScript, {})).toEqual({})

    // SessionStart injects static role prompt when VELA_PROJECT_ROLE set
    const started = runShellHook(startScript, { VELA_PROJECT_ROLE: 'thread' })
    expect(Array.isArray(started.injectSteps)).toBe(true)

    // PostInvocation terminates when terminated=true and consumes the flag
    await writeProjectTurnState(bundle.turnStateFile, bundle.sessionDir, {
      wakeId: 'w1',
      closed: true,
      terminated: true,
      reason: 'post_message',
      updatedAt: 1000,
    })
    expect(runShellHook(postScript, { VELA_PROJECT_ROLE: 'thread' })).toEqual({
      terminationBehavior: 'terminate',
    })
    expect(runShellHook(postScript, { VELA_PROJECT_ROLE: 'thread' })).toEqual(
      {},
    )

    // Stop continues on NO_TOOL_CALL && !continuationActive && !closed
    await writeProjectTurnState(bundle.turnStateFile, bundle.sessionDir, {
      wakeId: 'w2',
      closed: false,
      terminated: false,
      reason: null,
      updatedAt: 2000,
    })
    expect(
      runShellHook(
        stopScript,
        { VELA_PROJECT_ROLE: 'thread' },
        JSON.stringify({
          terminationReason: 'NO_TOOL_CALL',
          continuationActive: false,
        }),
      ),
    ).toEqual({ decision: 'continue', reason: UNCLOSED_TURN_REMINDER_TEXT })
    expect(
      runShellHook(
        stopScript,
        { VELA_PROJECT_ROLE: 'thread' },
        JSON.stringify({
          terminationReason: 'NO_TOOL_CALL',
          continuationActive: true,
        }),
      ),
    ).toEqual({})
  })

  test('codex, pi, and vela bundles build exact flags and live mcp.ts extensions call ProjectMcpServer with 0600 token & terminate signals', async () => {
    const agentDir = makeTempDir('vela-sb-multi-')
    const store = new ProjectStore({ agentDir, env: {} })
    const channelStore = new ProjectChannelStore({ store })
    const memoryService = new ProjectMemoryService({ store })
    const rpcAuth = new ProjectRpcAuthService()
    const proj = await store.createProject({ name: 'Multi Engine' })
    const tok = rpcAuth.mintToken({
      projectId: proj.id,
      projectSlug: proj.slug,
      threadId: 'thr_ext',
      role: 'thread',
    })
    const server = await startProjectMcpServer({
      rpcAuth,
      ports: { store, channelStore, memoryService },
    })
    closeables.push(() => server.close())

    // Codex argv uses -c developer_instructions + -c mcp_servers.vela_project={url=...,bearer_token_env_var="VELA_PROJECT_TOKEN"}
    const codexBundle = await materializeProjectSessionBundle({
      agentDir,
      sessionId: 'codex-1',
      engine: 'codex',
      role: 'thread',
      projectSlug: proj.slug,
      threadId: 'thr_ext',
      mcpUrl: server.url,
      token: tok.token,
    })
    expect(codexBundle.mcpConfigFile).toBeUndefined()
    expect(existsSync(join(codexBundle.sessionDir, 'mcp-config.json'))).toBe(
      false,
    )
    const codexArgv = buildProjectEngineArgv({
      target: { engine: 'codex' },
      mountDirs: [],
      sessionBundle: codexBundle,
    }).argv
    expect(codexArgv.some((a) => a.startsWith('developer_instructions='))).toBe(
      true,
    )
    expect(
      codexArgv.some(
        (a) =>
          a.startsWith('mcp_servers.vela_project={url=') &&
          a.includes('bearer_token_env_var="VELA_PROJECT_TOKEN"'),
      ),
    ).toBe(true)

    // Pi & Vela: exact basename `mcp.ts`, reads 0600 mcp-config.json (NOT env), returns terminate + Symbol.for('vela.internal.terminateTurn')
    for (const engine of ['pi', 'vela'] as const) {
      const b = await materializeProjectSessionBundle({
        agentDir,
        sessionId: `${engine}-1`,
        engine,
        role: 'thread',
        projectSlug: proj.slug,
        threadId: 'thr_ext',
        mcpUrl: server.url,
        token: tok.token,
      })
      expect(basename(b.mcpExtensionFile!)).toBe('mcp.ts')
      expect(b.mcpConfigFile).toBeDefined()
      expect(statSync(b.mcpConfigFile!).mode & 0o777).toBe(0o600)
      const extArgv = buildProjectEngineArgv({
        target: { engine },
        mountDirs: [],
        sessionBundle: b,
      }).argv
      expect(extArgv).toContain('--append-system-prompt')
      expect(extArgv).toContain(b.rolePromptFile)
      expect(extArgv).toContain('-e')
      expect(extArgv).toContain(b.mcpExtensionFile)

      const mod = (await import(pathToFileURL(b.mcpExtensionFile!).href)) as {
        default: (api: {
          registerTool: (t: Record<string, unknown>) => void
        }) => void
      }
      const registered = new Map<string, Record<string, unknown>>()
      mod.default({
        registerTool: (t) => {
          registered.set(String(t.name), t)
        },
      })
      expect(registered.has('mcp__vela_project__post_message')).toBe(true)
      expect(registered.has('mcp__vela_project__no_reply_needed')).toBe(true)
      expect(registered.has('mcp__vela_project__create_thread')).toBe(false)

      const postTool = registered.get('mcp__vela_project__post_message')!
      const execFn = postTool.execute as (
        ...args: unknown[]
      ) => Promise<Record<string | symbol, unknown>>
      const interim =
        engine === 'pi'
          ? await execFn('call1', { content: 'interim', last_message: false })
          : await execFn({ content: 'interim', last_message: false })
      expect(interim.terminate).toBeUndefined()
      expect(interim[Symbol.for('vela.internal.terminateTurn')]).toBeUndefined()

      const done =
        engine === 'pi'
          ? await execFn('call2', { content: 'done', last_message: true })
          : await execFn({ content: 'done', last_message: true })
      expect(done.terminate).toBe(true)
      expect(done[Symbol.for('vela.internal.terminateTurn')]).toBe(true)
    }

    // Pruning & disposal
    expect(
      await pruneProjectSessionBundles(agentDir, new Set(['codex-1'])),
    ).toBe(2)
    expect(existsSync(codexBundle.sessionDir)).toBe(true)
    expect(await disposeProjectSessionBundle(agentDir, 'codex-1')).toBe(true)
    expect(existsSync(codexBundle.sessionDir)).toBe(false)
  })

  test('ProjectLauncher isolates workspaceDir/libraryDir, keeps tokens out of non-Codex env, cleans up bundles on rollback, and redacts secrets', async () => {
    const agentDir = makeTempDir('vela-iso-agent-')
    const fakeHome = makeTempDir('vela-iso-home-')
    const store = new ProjectStore({ agentDir, env: {} })
    const libraryService = new ProjectLibraryService({ store })
    const worktreeService = new GitWorktreeService({ home: fakeHome })
    closeables.push(() => worktreeService.dispose())

    let failNextRun = false
    const terminals = new Map<string, HerdrTerminal>()
    const herdrClient: ProjectHerdrClient = {
      getSnapshot: (): HerdrSnapshot => ({
        connection: 'connected',
        socketPath: '/tmp/isolated-iso-hc.sock',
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
      async run(input: HerdrRunInput): Promise<HerdrTerminal> {
        if (failNextRun) {
          failNextRun = false
          throw new Error('simulated hc failure')
        }
        const addr = `t${terminals.size + 1}`
        const t: HerdrTerminal = {
          address: addr,
          machine: null,
          engine: input.argv?.[0] ?? null,
          name: null,
          title: '',
          labels: { ...(input.labels ?? {}) },
          argv: [...(input.argv ?? [])],
          cwd: input.cwd ?? '',
          state: 'live',
          created_ms: Date.now(),
          finished_ms: null,
          pid: 5000,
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
        terminals.set(addr, t)
        return t
      },
      async get(addr) {
        return terminals.get(addr)!
      },
      async label(addr, labels) {
        const cur = terminals.get(addr)!
        const next = { ...cur, labels: { ...cur.labels, ...labels } }
        terminals.set(addr, next)
        return next
      },
    }

    const proj = await store.createProject({ name: 'Iso Project' })
    let remoteApiProviderCalls = 0
    const launcher = new ProjectLauncher({
      store,
      libraryService,
      worktreeService,
      herdrClient,
      launchOptions: { home: fakeHome, env: {} },
      remoteApiProvider: () => {
        remoteApiProviderCalls += 1
        return {
          apiUrl: 'http://127.0.0.1:49999/v1/projects/rpc',
          token: 'vpt_orphaned_rpc_token',
        }
      },
      mcpSessionProvider: ({ threadId }) => ({
        url: 'http://127.0.0.1:45555/mcp',
        token: `vpt_tok_${threadId}`,
      }),
    })

    // Non-Codex engines: cwd=workspaceDir, NO VELA_PROJECT_TOKEN in shell env, remoteApiProvider NEVER called
    for (const engine of ['claude', 'agy', 'pi', 'vela'] as const) {
      const launched = await launcher.launchMain(proj.slug, {
        engineOverride: { engine },
      })
      const layout = store.layoutFor(proj.slug)
      expect(launched.terminal.cwd, engine).toBe(layout.workspaceDir)
      expect(launched.env.VELA_PROJECT_TOKEN, engine).toBeUndefined()
      expect(launched.env.VELA_PROJECT_API, engine).toBeUndefined()
      if (engine === 'pi' || engine === 'vela') {
        expect(basename(launched.sessionBundle!.mcpExtensionFile!)).toBe(
          'mcp.ts',
        )
      }
    }
    expect(remoteApiProviderCalls).toBe(0)

    // Explicit remoteApi keeps apiUrl while stripping token for non-Codex when sessionBundle is active
    const explicitClaude = await launcher.launchMain(proj.slug, {
      engineOverride: { engine: 'claude' },
      remoteApi: {
        apiUrl: 'http://remote.example:49999/v1/projects/rpc',
        token: 'vpt_explicit_should_strip',
      },
    })
    expect(explicitClaude.env.VELA_PROJECT_TOKEN).toBeUndefined()
    expect(explicitClaude.env.VELA_PROJECT_API).toBe(
      'http://remote.example:49999/v1/projects/rpc',
    )
    expect(remoteApiProviderCalls).toBe(0)

    // Codex Main: gets ONLY mcpSessionProvider token in env, still zero remoteApiProvider calls
    const layout = store.layoutFor(proj.slug)
    const codexMain = await launcher.launchMain(proj.slug, {
      engineOverride: { engine: 'codex' },
    })
    expect(codexMain.env.VELA_PROJECT_TOKEN).toBe(
      `vpt_tok_${codexMain.threadId}`,
    )
    expect(remoteApiProviderCalls).toBe(0)
    expect(codexMain.bootstrapContext.nativeMountedDirs).toContain(
      physicalPath(layout.libraryDir),
    )

    // Legacy fallback without mcpSessionProvider still invokes remoteApiProvider
    const legacyLauncher = new ProjectLauncher({
      store,
      libraryService,
      worktreeService,
      herdrClient,
      launchOptions: { home: fakeHome, env: {} },
      remoteApiProvider: () => {
        remoteApiProviderCalls += 1
        return {
          apiUrl: 'http://127.0.0.1:49999/v1/projects/rpc',
          token: 'vpt_legacy_rpc_token',
        }
      },
    })
    const legacyMain = await legacyLauncher.launchMain(proj.slug, {
      engineOverride: { engine: 'claude' },
    })
    expect(remoteApiProviderCalls).toBe(1)
    expect(legacyMain.env.VELA_PROJECT_TOKEN).toBe('vpt_legacy_rpc_token')

    // Redaction strips sessionBundle & VELA_PROJECT_TOKEN (including null-prototype objects)
    const redacted = redactProjectRpcSecrets(codexMain) as Record<
      string,
      unknown
    >
    expect(redacted.sessionBundle).toBeUndefined()
    expect(
      (redacted.env as Record<string, unknown>).VELA_PROJECT_TOKEN,
    ).toBeUndefined()

    const nullProtoNested = Object.assign(Object.create(null), {
      mcpToken: 'vpt_nested_secret',
      keepNested: 'ok',
    })
    const nullProtoInput = Object.assign(Object.create(null), {
      VELA_PROJECT_TOKEN: 'vpt_top_secret',
      sessionBundle: { token: 'vpt_bundle_secret' },
      nested: nullProtoNested,
      keep: 42,
    }) as Record<string, unknown>
    const redactedNullProto = redactProjectRpcSecrets(nullProtoInput) as Record<
      string,
      unknown
    >
    expect(redactedNullProto.VELA_PROJECT_TOKEN).toBeUndefined()
    expect(redactedNullProto.sessionBundle).toBeUndefined()
    expect(redactedNullProto.keep).toBe(42)
    expect(
      (redactedNullProto.nested as Record<string, unknown>).mcpToken,
    ).toBeUndefined()
    expect(
      (redactedNullProto.nested as Record<string, unknown>).keepNested,
    ).toBe('ok')

    // Rollback cleans up materialized session bundle directory
    failNextRun = true
    await expect(
      launcher.launchMain(proj.slug, {
        threadId: 'main_rollback_check',
        engineOverride: { engine: 'claude' },
      }),
    ).rejects.toThrow(/simulated hc failure/)
    expect(
      existsSync(
        join(agentDir, 'projects-sessions', `${proj.slug}-main_rollback_check`),
      ),
    ).toBe(false)

    // Symlinked agentDir itself must fail closed
    const outsideDir = makeTempDir('vela-iso-outside-')
    const symlinkedAgentDir = join(makeTempDir('vela-iso-link-'), 'agent-link')
    symlinkSync(outsideDir, symlinkedAgentDir)
    await expect(
      materializeProjectSessionBundle({
        agentDir: symlinkedAgentDir,
        sessionId: 'evil-1',
        engine: 'claude',
        role: 'main',
        projectSlug: 'alpha',
        threadId: 'main_1',
        mcpUrl: 'http://127.0.0.1:43210/mcp',
        token: 'vpt_secret',
      }),
    ).rejects.toThrow(/symbolic link/i)
  })
})
