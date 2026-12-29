import { afterEach, describe, expect, it } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendCodexDeveloperInstructionsArgv,
  applyHostContextToLaunchArgv,
  VELA_DESKTOP_HOST_CONTEXT,
  VELA_PROJECT_MAIN_CONTEXT,
} from '../src/main/herdr/host-context.ts'
import {
  type BlockedLocalPromptOverlay,
  encodeTomlBasicString,
  extractCodexTopLevelDeveloperInstructions,
  MAX_CODEX_CONFIG_BYTES,
  MAX_CODEX_ENCODED_ARG_BYTES,
  MAX_LOCAL_PROMPT_MERGE_BYTES,
  mergeLocalUserPromptOverlay,
  mergeStaticPromptContext,
  readLocalUserPromptOverlay,
} from '../src/main/herdr/host-context-merge.ts'
import {
  type HerdrLaunchClient,
  launchHerdrTerminal,
} from '../src/main/herdr/launch.ts'
import { prepareRunParams } from '../src/main/herdr/model.ts'
import { buildProjectEngineArgv } from '../src/main/projects/launcher-argv.ts'
import { materializeProjectSessionBundle } from '../src/main/projects/session-bundle.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../src/shared/herdr.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTerminal(address: string, argv: string[]): HerdrTerminal {
  return {
    address,
    machine: null,
    parent: null,
    cwd: '/tmp/project',
    argv,
    cols: 120,
    rows: 40,
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 4242,
    exit_code: null,
    signal: null,
    reason: null,
    keep: true,
    name: '',
    title: '',
    turn: 0,
    reported: false,
    status_ms: null,
    status: null,
    records: {},
    labels: {},
    foreground: null,
    engine: null,
    template: null,
    identity: 'test-id',
  }
}

function makeSnapshot(): HerdrSnapshot {
  return {
    connection: 'connected',
    socketPath: '/tmp/herdr-merge-test.sock',
    version: '1.0.0',
    coreName: 'herdr-core',
    features: [],
    terminals: [],
    machines: [],
    docs: {},
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  }
}

describe('TOML top-level developer_instructions extraction & encoding', () => {
  it('parses basic, literal, multiline basic, multiline literal, and quoted top-level keys while ignoring table keys', () => {
    // 1. Basic string with escapes + Unicode
    expect(
      extractCodexTopLevelDeveloperInstructions(
        'model = "gpt-5"\ndeveloper_instructions = "Say \\"hi\\"\\n\\t\\u0041\\U0001F680"\n',
      ),
    ).toEqual({ status: 'found', value: 'Say "hi"\n\tA🚀' })

    // 2. Literal string preserves backslashes verbatim
    expect(
      extractCodexTopLevelDeveloperInstructions(
        `developer_instructions = 'Keep \\n and "quotes" literally' # comment\n`,
      ),
    ).toEqual({ status: 'found', value: 'Keep \\n and "quotes" literally' })

    // 3. Multiline basic string with immediate newline trim, line-ending backslash, embedded quotes, and fake [table]
    const multilineBasic = [
      'other = """',
      '[not_a_table]',
      'developer_instructions = "fake inside other string"',
      '"""',
      'nested = { list = [1, "a"], ok = true }',
      'developer_instructions = """',
      'Line 1 with "quotes" and \\',
      '   joined tail',
      'Line 2 ends with ""quote"""""',
      '',
      '[profiles.work]',
      'developer_instructions = "profile should be ignored"',
    ].join('\n')
    expect(extractCodexTopLevelDeveloperInstructions(multilineBasic)).toEqual({
      status: 'found',
      value: 'Line 1 with "quotes" and joined tail\nLine 2 ends with ""quote""',
    })

    // 4. Multiline literal string with trailing embedded single quotes
    const multilineLiteral = [
      "developer_instructions = '''",
      'Raw \\backslash and $VAR',
      "Ends with ''''",
    ].join('\n')
    expect(extractCodexTopLevelDeveloperInstructions(multilineLiteral)).toEqual(
      {
        status: 'found',
        value: "Raw \\backslash and $VAR\nEnds with '",
      },
    )

    // 5. Quoted top-level key
    expect(
      extractCodexTopLevelDeveloperInstructions(
        '"developer_instructions" = "quoted key"\n',
      ),
    ).toEqual({ status: 'found', value: 'quoted key' })

    // 6. Table-only developer_instructions is NOT top-level -> absent
    expect(
      extractCodexTopLevelDeveloperInstructions(
        [
          'model = "gpt-5"',
          '[profiles.custom]',
          'developer_instructions = "inside profile"',
          '[agents.reviewer]',
          'developer_instructions = "inside agent"',
        ].join('\n'),
      ),
    ).toEqual({ status: 'absent' })
  })

  it('fails closed on corrupt top-level TOML, non-string values, duplicates, invalid escapes, and encodes DEL safely', () => {
    const invalidDocs = [
      'developer_instructions = 42\n',
      'developer_instructions = ["a", "b"]\n',
      'developer_instructions = "unterminated\n',
      'developer_instructions = "bad \\q escape"\n',
      'developer_instructions = "lone surrogate \\uD800"\n',
      'developer_instructions = "ok" trailing_junk\n',
      'developer_instructions = "a"\ndeveloper_instructions = "b"\n',
      'broken_line_without_equals\ndeveloper_instructions = "ok"\n',
      'other = "unterminated\ndeveloper_instructions = "ok"\n',
      'developer_instructions = "has\0nul"\n',
      'developer_instructions = """too many""""""\n',
    ]
    for (const doc of invalidDocs) {
      expect(extractCodexTopLevelDeveloperInstructions(doc).status).toBe(
        'invalid',
      )
    }

    expect(encodeTomlBasicString('plain ascii')).toBe('"plain ascii"')
    expect(encodeTomlBasicString('line1\n"q"\x7f')).toBe(
      '"line1\\n\\"q\\"\\u007F"',
    )
    expect(
      mergeStaticPromptContext(
        VELA_DESKTOP_HOST_CONTEXT,
        VELA_DESKTOP_HOST_CONTEXT,
      ),
    ).toBe(VELA_DESKTOP_HOST_CONTEXT)
  })
})

describe('Safe local host-context merging for pi, vela, and codex', () => {
  it('merges existing local APPEND_SYSTEM.md and config.toml developer_instructions without clobbering or modifying files on disk', () => {
    const home = makeTempDir('vela-hc-merge-home-')
    const env = { HOME: home }

    // Seed pi, vela, codex user files + AGENTS.md / CLAUDE.md (must remain untouched).
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true })
    const piUserPrompt =
      'Pi user rule: prefer "concise" answers.\nKeep $VAR and `backticks` intact.'
    writeFileSync(
      join(home, '.pi', 'agent', 'APPEND_SYSTEM.md'),
      `\uFEFF${piUserPrompt}\n`,
    )

    mkdirSync(join(home, '.vela'), { recursive: true })
    const velaUserPrompt = 'Vela user rule: cite file:line on every claim.'
    writeFileSync(
      join(home, '.vela', 'APPEND_SYSTEM.md'),
      `${velaUserPrompt}\n`,
    )

    mkdirSync(join(home, '.codex'), { recursive: true })
    const codexUserPrompt =
      'Codex user rule: run tests first.\nLine 2 with "quotes" & 中文'
    const codexConfig = `model = "gpt-5"\ndeveloper_instructions = """\n${codexUserPrompt}\n"""\n`
    writeFileSync(join(home, '.codex', 'config.toml'), codexConfig)

    writeFileSync(join(home, 'AGENTS.md'), '# User global AGENTS.md\n')

    // 1. pi local launch merges ~/.pi/agent/APPEND_SYSTEM.md + VELA_DESKTOP_HOST_CONTEXT
    const piArgv = prepareRunParams(
      { argv: ['pi', '--', 'hello'], injectHostContext: true },
      { idGenerator: () => 'sid-pi', telemetry: false, home, env },
    ).argv as string[]
    expect(piArgv.filter((a) => a === '--append-system-prompt')).toHaveLength(1)
    const piMerged = piArgv[piArgv.indexOf('--append-system-prompt') + 1]!
    expect(piMerged).toBe(`${piUserPrompt}\n\n${VELA_DESKTOP_HOST_CONTEXT}`)

    // 2. vela local launch merges ~/.vela/APPEND_SYSTEM.md + VELA_DESKTOP_HOST_CONTEXT
    const velaArgv = prepareRunParams(
      { argv: ['vela', 'hello'], injectHostContext: true },
      { idGenerator: () => 'sid-vela', telemetry: false, home, env },
    ).argv as string[]
    expect(velaArgv.filter((a) => a === '--append-system-prompt')).toHaveLength(
      1,
    )
    const velaMerged = velaArgv[velaArgv.indexOf('--append-system-prompt') + 1]!
    expect(velaMerged).toBe(`${velaUserPrompt}\n\n${VELA_DESKTOP_HOST_CONTEXT}`)

    // 3. codex local launch merges ~/.codex/config.toml developer_instructions + VELA_DESKTOP_HOST_CONTEXT
    const codexArgv = prepareRunParams(
      { argv: ['codex', '--', 'hello'], injectHostContext: true },
      { idGenerator: () => 'sid-codex', telemetry: false, home, env },
    ).argv as string[]
    const expectedCodex = `${codexUserPrompt}\n\n${VELA_DESKTOP_HOST_CONTEXT}`
    expect(codexArgv).toContain(
      `developer_instructions=${encodeTomlBasicString(expectedCodex)}`,
    )

    // 4. claude does not read pi/vela/codex files
    const claudeArgv = prepareRunParams(
      { argv: ['claude', '--', 'hello'], injectHostContext: true },
      { idGenerator: () => 'sid-claude', telemetry: false, home, env },
    ).argv as string[]
    expect(claudeArgv).toContain(VELA_DESKTOP_HOST_CONTEXT)
    expect(claudeArgv.join(' ')).not.toContain(piUserPrompt)

    // 5. No user files modified or created on launch
    expect(readFileSync(join(home, 'AGENTS.md'), 'utf8')).toBe(
      '# User global AGENTS.md\n',
    )
    expect(readFileSync(join(home, '.codex', 'config.toml'), 'utf8')).toBe(
      codexConfig,
    )
    expect(existsSync(join(home, 'CLAUDE.md'))).toBe(false)
  })

  it('respects PI_CODING_AGENT_DIR, VELA_DIR, CODEX_HOME, --agent-dir, and dotfiles symlinks', () => {
    const home = makeTempDir('vela-hc-env-home-')
    const customPi = makeTempDir('vela-hc-custom-pi-')
    const customVela = makeTempDir('vela-hc-custom-vela-')
    const customCodex = makeTempDir('vela-hc-custom-codex-')
    const dotfiles = makeTempDir('vela-hc-dotfiles-')

    writeFileSync(join(dotfiles, 'pi-append.md'), 'Symlinked pi prompt')
    symlinkSync(
      join(dotfiles, 'pi-append.md'),
      join(customPi, 'APPEND_SYSTEM.md'),
    )
    writeFileSync(
      join(customVela, 'APPEND_SYSTEM.md'),
      'Custom VELA_DIR prompt',
    )
    writeFileSync(
      join(customCodex, 'config.toml'),
      'developer_instructions = "Custom CODEX_HOME prompt"\n',
    )

    const piByEnv = applyHostContextToLaunchArgv(
      'pi',
      ['pi', '--', 'hi'],
      true,
      null,
      { home, env: { HOME: home, PI_CODING_AGENT_DIR: customPi } },
    )
    expect(piByEnv).toContain(
      `Symlinked pi prompt\n\n${VELA_DESKTOP_HOST_CONTEXT}`,
    )

    const flagPiDir = makeTempDir('vela-hc-flag-pi-')
    writeFileSync(
      join(flagPiDir, 'APPEND_SYSTEM.md'),
      'Flag --agent-dir prompt',
    )
    const piByFlag = applyHostContextToLaunchArgv(
      'pi',
      ['pi', '--agent-dir', flagPiDir, '--', 'hi'],
      true,
      null,
      { home, env: { HOME: home, PI_CODING_AGENT_DIR: customPi } },
    )
    expect(piByFlag).toContain(
      `Flag --agent-dir prompt\n\n${VELA_DESKTOP_HOST_CONTEXT}`,
    )

    const velaByLaunchEnv = prepareRunParams(
      {
        argv: ['vela', 'hi'],
        injectHostContext: true,
        env: { VELA_DIR: customVela },
      },
      {
        idGenerator: () => 'sid-v2',
        telemetry: false,
        home,
        env: { HOME: home },
      },
    ).argv as string[]
    expect(velaByLaunchEnv).toContain(
      `Custom VELA_DIR prompt\n\n${VELA_DESKTOP_HOST_CONTEXT}`,
    )

    const codexByEnv = prepareRunParams(
      {
        argv: ['codex', '--', 'hi'],
        injectHostContext: true,
        env: { CODEX_HOME: customCodex },
      },
      {
        idGenerator: () => 'sid-c2',
        telemetry: false,
        home,
        env: { HOME: home },
      },
    ).argv as string[]
    expect(codexByEnv).toContain(
      `developer_instructions=${encodeTomlBasicString(`Custom CODEX_HOME prompt\n\n${VELA_DESKTOP_HOST_CONTEXT}`)}`,
    )
  })

  it('never reads local user config files for remote --on SSH launches', () => {
    const home = makeTempDir('vela-hc-remote-home-')
    const env = { HOME: home }
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true })
    mkdirSync(join(home, '.vela'), { recursive: true })
    mkdirSync(join(home, '.codex'), { recursive: true })
    writeFileSync(
      join(home, '.pi', 'agent', 'APPEND_SYSTEM.md'),
      'LOCAL_ONLY_PI_SECRET',
    )
    writeFileSync(
      join(home, '.vela', 'APPEND_SYSTEM.md'),
      'LOCAL_ONLY_VELA_SECRET',
    )
    writeFileSync(
      join(home, '.codex', 'config.toml'),
      'developer_instructions = "LOCAL_ONLY_CODEX_SECRET"\n',
    )

    for (const [engine, argv] of [
      ['pi', ['pi', '--', 'hi']],
      ['vela', ['vela', 'hi']],
      ['codex', ['codex', '--', 'hi']],
    ] as const) {
      const out = prepareRunParams(
        { argv: [...argv], on: 'gpu-box', injectHostContext: true },
        { idGenerator: () => `sid-${engine}`, telemetry: false, home, env },
      ).argv as string[]
      const joined = out.join(' ')
      expect(joined).toContain(VELA_DESKTOP_HOST_CONTEXT)
      expect(joined).not.toContain('LOCAL_ONLY_')
    }
  })

  it('fails closed on corrupt, oversized, NUL-bearing, non-regular, or unreadable local configs and preserves fail-closed across launch fallback', async () => {
    const home = makeTempDir('vela-hc-failclosed-home-')
    const env = { HOME: home }

    // 1. Corrupt Codex config.toml -> fail closed (omit -c developer_instructions) and surface diagnostic
    mkdirSync(join(home, '.codex'), { recursive: true })
    const codexConfigPath = join(home, '.codex', 'config.toml')
    writeFileSync(codexConfigPath, 'developer_instructions = "unterminated\n')
    const blockedEvents: BlockedLocalPromptOverlay[] = []
    const corruptCodex = applyHostContextToLaunchArgv(
      'codex',
      ['codex', '--', 'hi'],
      true,
      null,
      { home, env, onBlocked: (info) => blockedEvents.push(info) },
    )
    expect(corruptCodex).toEqual(['codex', '--', 'hi'])
    expect(blockedEvents).toHaveLength(1)
    expect(blockedEvents[0]).toMatchObject({
      engine: 'codex',
      sourcePath: codexConfigPath,
    })
    expect(blockedEvents[0]!.reason).toContain('config.toml')

    // Default diagnostic (when onBlocked is omitted) logs actionable console.warn with engine, sourcePath, and reason.
    const warnCalls: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnCalls.push(args.map(String).join(' '))
    }
    try {
      expect(
        applyHostContextToLaunchArgv(
          'codex',
          ['codex', '--', 'hi'],
          true,
          null,
          {
            home,
            env,
          },
        ),
      ).toEqual(['codex', '--', 'hi'])
    } finally {
      console.warn = origWarn
    }
    expect(
      warnCalls.some(
        (msg) => msg.includes('codex') && msg.includes(codexConfigPath),
      ),
    ).toBe(true)

    // 2. Oversized APPEND_SYSTEM.md (> 32 KiB) -> fail closed with diagnostic
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true })
    writeFileSync(
      join(home, '.pi', 'agent', 'APPEND_SYSTEM.md'),
      'x'.repeat(MAX_LOCAL_PROMPT_MERGE_BYTES + 1),
    )
    const piBlocked: BlockedLocalPromptOverlay[] = []
    expect(
      applyHostContextToLaunchArgv('pi', ['pi', '--', 'hi'], true, null, {
        home,
        env,
        onBlocked: (info) => piBlocked.push(info),
      }),
    ).toEqual(['pi', '--', 'hi'])
    expect(piBlocked).toHaveLength(1)
    expect(piBlocked[0]!.engine).toBe('pi')
    expect(piBlocked[0]!.sourcePath).toBe(
      join(home, '.pi', 'agent', 'APPEND_SYSTEM.md'),
    )

    // 3. Oversized config.toml (> 256 KiB), oversized decoded developer_instructions (> 32 KiB),
    //    AND escape-expanded encoded developer_instructions (> 64 KiB) -> fail closed with diagnostic.
    writeFileSync(
      codexConfigPath,
      `# ${'a'.repeat(MAX_CODEX_CONFIG_BYTES + 1)}\n`,
    )
    expect(readLocalUserPromptOverlay('codex', { home, env }).status).toBe(
      'blocked',
    )
    writeFileSync(
      codexConfigPath,
      `developer_instructions = "${'b'.repeat(MAX_LOCAL_PROMPT_MERGE_BYTES + 1)}"\n`,
    )
    const codexOversize: BlockedLocalPromptOverlay[] = []
    expect(
      applyHostContextToLaunchArgv('codex', ['codex', '--', 'hi'], true, null, {
        home,
        env,
        onBlocked: (info) => codexOversize.push(info),
      }),
    ).toEqual(['codex', '--', 'hi'])
    expect(codexOversize).toHaveLength(1)

    // Escape-expansion E2BIG regression: 22,000 `\u007F` escapes are < 256 KiB on disk and decode
    // to 22,000 bytes (< 32 KiB), but encode to > 132 KiB (> 64 KiB MAX_CODEX_ENCODED_ARG_BYTES).
    writeFileSync(
      codexConfigPath,
      `developer_instructions = "${'\\u007F'.repeat(22_000)}"\n`,
    )
    expect(readLocalUserPromptOverlay('codex', { home, env }).status).toBe(
      'found',
    )
    const expansionBlocked: BlockedLocalPromptOverlay[] = []
    expect(
      applyHostContextToLaunchArgv('codex', ['codex', '--', 'hi'], true, null, {
        home,
        env,
        onBlocked: (info) => expansionBlocked.push(info),
      }),
    ).toEqual(['codex', '--', 'hi'])
    expect(expansionBlocked).toHaveLength(1)
    expect(expansionBlocked[0]).toMatchObject({
      engine: 'codex',
      sourcePath: codexConfigPath,
    })
    expect(expansionBlocked[0]!.reason).toContain(
      `${MAX_CODEX_ENCODED_ARG_BYTES}-byte argv limit`,
    )

    // Direct appendCodexDeveloperInstructionsArgv also enforces MAX_CODEX_ENCODED_ARG_BYTES.
    const directBlocked: BlockedLocalPromptOverlay[] = []
    const directArgv = ['codex', '--', 'hi']
    appendCodexDeveloperInstructionsArgv(
      directArgv,
      '\x7f'.repeat(22_000),
      (info) => directBlocked.push(info),
    )
    expect(directArgv).toEqual(['codex', '--', 'hi'])
    expect(directBlocked).toHaveLength(1)

    // 4. NUL bytes & directory at APPEND_SYSTEM.md -> fail closed
    mkdirSync(join(home, '.vela'), { recursive: true })
    writeFileSync(
      join(home, '.vela', 'APPEND_SYSTEM.md'),
      Buffer.from('bad\0bytes'),
    )
    const noopWarn = () => {}
    expect(
      applyHostContextToLaunchArgv('vela', ['vela', 'hi'], true, null, {
        home,
        env,
        onBlocked: noopWarn,
      }),
    ).toEqual(['vela', 'hi'])
    rmSync(join(home, '.vela', 'APPEND_SYSTEM.md'))
    mkdirSync(join(home, '.vela', 'APPEND_SYSTEM.md'))
    expect(
      applyHostContextToLaunchArgv('vela', ['vela', 'hi'], true, null, {
        home,
        env,
        onBlocked: noopWarn,
      }),
    ).toEqual(['vela', 'hi'])

    // 5. Unreadable file (POSIX non-root) -> fail closed
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const noReadPath = join(home, '.pi', 'agent', 'APPEND_SYSTEM.md')
      writeFileSync(noReadPath, 'secret prompt')
      chmodSync(noReadPath, 0o000)
      try {
        expect(readLocalUserPromptOverlay('pi', { home, env }).status).toBe(
          'blocked',
        )
        expect(
          applyHostContextToLaunchArgv('pi', ['pi', '--', 'hi'], true, null, {
            home,
            env,
            onBlocked: noopWarn,
          }),
        ).toEqual(['pi', '--', 'hi'])
      } finally {
        chmodSync(noReadPath, 0o600)
      }
    }

    // 6. launchHerdrTerminal Pass 2 fallback preserves Pass 1 fail-closed decision when VELA_PROJECT_ROLE is set
    writeFileSync(codexConfigPath, 'developer_instructions = "unterminated\n')
    let finalWireArgv: string[] = []
    const client: HerdrLaunchClient = {
      getSnapshot: () => makeSnapshot(),
      run: async (input, prepareOptions) => {
        const wireParams = prepareRunParams(input, {
          idGenerator: () => 'sid-fb',
          ...prepareOptions,
        })
        finalWireArgv = (wireParams.argv as string[]) ?? []
        return makeTerminal('t1', finalWireArgv)
      },
      get: async (addr) => makeTerminal(addr, []),
      label: async (addr) => makeTerminal(addr, []),
    }
    const prevWarn = console.warn
    console.warn = () => {}
    try {
      await launchHerdrTerminal(
        client,
        {
          argv: ['codex', '--', 'hello'],
          env: { VELA_PROJECT_ROLE: 'main', VELA_PROJECT_SLUG: 'demo' },
          injectHostContext: true,
        },
        { idGenerator: () => 'sid-p1', home, env },
      )
    } finally {
      console.warn = prevWarn
    }
    expect(
      finalWireArgv.some((a) => a.includes('developer_instructions=')),
    ).toBe(false)
    expect(finalWireArgv.join(' ')).not.toContain(VELA_PROJECT_MAIN_CONTEXT)
  })

  it('merges existing local APPEND_SYSTEM.md / config.toml into local Project v3 session bundles for pi, vela, and codex', async () => {
    const home = makeTempDir('vela-sb-merge-home-')
    const agentDir = join(home, '.vela')
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true })
    mkdirSync(agentDir, { recursive: true })
    mkdirSync(join(home, '.codex'), { recursive: true })
    writeFileSync(
      join(home, '.pi', 'agent', 'APPEND_SYSTEM.md'),
      'User Pi Project Rule',
    )
    writeFileSync(join(agentDir, 'APPEND_SYSTEM.md'), 'User Vela Project Rule')
    writeFileSync(
      join(home, '.codex', 'config.toml'),
      'developer_instructions = "User Codex Project Rule"\n',
    )
    const env = { HOME: home }

    for (const [engine, marker] of [
      ['pi', 'User Pi Project Rule'],
      ['vela', 'User Vela Project Rule'],
      ['codex', 'User Codex Project Rule'],
    ] as const) {
      const bundle = await materializeProjectSessionBundle({
        agentDir,
        sessionId: `merge-${engine}`,
        engine,
        role: 'thread',
        projectSlug: 'demo',
        threadId: `thr_${engine}`,
        mcpUrl: 'http://127.0.0.1:43210/mcp',
        token: 'vpt_secret',
        injectHostContext: true,
        home,
        env,
      })
      expect(bundle.rolePromptText).toContain(marker)
      expect(bundle.rolePromptText).toContain(VELA_DESKTOP_HOST_CONTEXT)
      expect(readFileSync(bundle.rolePromptFile, 'utf8')).toContain(marker)
      if (engine === 'codex') {
        const argv = buildProjectEngineArgv({
          target: { engine: 'codex' },
          mountDirs: [],
          sessionBundle: bundle,
        }).argv
        const devArg = argv.find((a) => a.startsWith('developer_instructions='))
        expect(devArg).toBeDefined()
        expect(devArg).toContain(marker)
      }
    }

    // Claude ignores pi/vela/codex local files via mergeLocalUserPromptOverlay
    expect(
      mergeLocalUserPromptOverlay('claude', 'base prompt', { home, env }),
    ).toEqual({ text: 'base prompt', blocked: false })

    // Blocked overlays in local Project v3 session bundles emit diagnostics and fail closed
    // (omitting --append-system-prompt / -c developer_instructions while keeping MCP flags).
    const blockedHome = makeTempDir('vela-sb-blocked-home-')
    const blockedAgentDir = join(blockedHome, '.vela')
    mkdirSync(join(blockedHome, '.pi', 'agent'), { recursive: true })
    mkdirSync(blockedAgentDir, { recursive: true })
    mkdirSync(join(blockedHome, '.codex'), { recursive: true })
    writeFileSync(
      join(blockedHome, '.pi', 'agent', 'APPEND_SYSTEM.md'),
      'x'.repeat(MAX_LOCAL_PROMPT_MERGE_BYTES + 1),
    )
    writeFileSync(
      join(blockedHome, '.codex', 'config.toml'),
      `developer_instructions = "${'\\u007F'.repeat(22_000)}"\n`,
    )
    const blockedEnv = { HOME: blockedHome }
    const bundleWarns: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => {
      bundleWarns.push(args.map(String).join(' '))
    }
    try {
      const blockedPi = await materializeProjectSessionBundle({
        agentDir: blockedAgentDir,
        sessionId: 'blocked-pi',
        engine: 'pi',
        role: 'thread',
        projectSlug: 'demo',
        threadId: 'thr_bpi',
        mcpUrl: 'http://127.0.0.1:43210/mcp',
        token: 'vpt_secret',
        home: blockedHome,
        env: blockedEnv,
      })
      expect(blockedPi.promptOverlayBlocked).toBe(true)
      const piBundleArgv = buildProjectEngineArgv({
        target: { engine: 'pi' },
        mountDirs: [],
        sessionBundle: blockedPi,
      }).argv
      expect(piBundleArgv).not.toContain('--append-system-prompt')
      expect(piBundleArgv).toContain('-e')

      const blockedCodex = await materializeProjectSessionBundle({
        agentDir: blockedAgentDir,
        sessionId: 'blocked-codex',
        engine: 'codex',
        role: 'thread',
        projectSlug: 'demo',
        threadId: 'thr_bcodex',
        mcpUrl: 'http://127.0.0.1:43210/mcp',
        token: 'vpt_secret',
        home: blockedHome,
        env: blockedEnv,
      })
      expect(blockedCodex.promptOverlayBlocked).toBe(true)
      const codexBundleArgv = buildProjectEngineArgv({
        target: { engine: 'codex' },
        mountDirs: [],
        sessionBundle: blockedCodex,
      }).argv
      expect(
        codexBundleArgv.some((a) => a.startsWith('developer_instructions=')),
      ).toBe(false)
      expect(
        codexBundleArgv.some((a) => a.startsWith('mcp_servers.vela_project=')),
      ).toBe(true)

      // Direct oversized rolePromptText in buildProjectEngineArgv is also guarded against E2BIG.
      const syntheticArgv = buildProjectEngineArgv({
        target: { engine: 'codex' },
        mountDirs: [],
        sessionBundle: {
          ...blockedCodex,
          promptOverlayBlocked: false,
          rolePromptText: '\x7f'.repeat(22_000),
        },
      }).argv
      expect(
        syntheticArgv.some((a) => a.startsWith('developer_instructions=')),
      ).toBe(false)
    } finally {
      console.warn = origWarn
    }
    expect(
      bundleWarns.some(
        (w) => w.includes('pi') && w.includes('APPEND_SYSTEM.md'),
      ),
    ).toBe(true)
    expect(
      bundleWarns.some(
        (w) =>
          w.includes('codex') &&
          w.includes(`${MAX_CODEX_ENCODED_ARG_BYTES}-byte argv limit`),
      ),
    ).toBe(true)
  })
})
