import { afterEach, describe, expect, it } from 'bun:test'
import { execFile, execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import {
  AGY_HOST_CONTEXT_PLUGIN_JSON,
  AGY_HOST_CONTEXT_PLUGIN_NAME,
  AGY_HOST_CONTEXT_PLUGIN_VERSION,
  dispatchHerdrHostContextHookRequest,
  getAgyHostContextHookStatus,
  manageAgyHostContextHook,
  resolveAgyHostContextPluginDir,
} from '../src/main/herdr/adapters/agy/host-context-hook.ts'
import type { HerdrClient } from '../src/main/herdr/client.ts'
import {
  appendCodexDeveloperInstructionsArgv,
  appendSystemPromptArgv,
  buildLaunchContextString,
  projectSessionContextForRole,
  VELA_DESKTOP_HOST_CONTEXT,
  VELA_PROJECT_MAIN_CONTEXT,
  VELA_PROJECT_THREAD_CONTEXT,
} from '../src/main/herdr/host-context.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrIpcSender,
} from '../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../src/main/herdr/labels.ts'
import {
  type HerdrLaunchClient,
  launchHerdrTerminal,
} from '../src/main/herdr/launch.ts'
import { prepareRunParams } from '../src/main/herdr/model.ts'
import {
  loadHerdrSettings,
  saveHerdrSettings,
} from '../src/main/herdr/preferences.ts'
import { createHerdrSettingsStore } from '../src/renderer/herdr/herdr-settings-store.ts'
import {
  DEFAULT_HERDR_SETTINGS,
  type HerdrRunInput,
  type HerdrSettings,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../src/shared/herdr.ts'
import {
  makeSnapshot as makeBaseSnapshot,
  makeTerminal as makeBaseTerminal,
} from './support/fixtures.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTerminal(address: string, argv: string[]): HerdrTerminal {
  return makeBaseTerminal({
    address,
    machine: null,
    cwd: '/tmp/project',
    argv,
    pid: 4242,
    name: '',
    title: '',
    turn: 0,
    reported: false,
    status_ms: null,
    status: null,
    engine: null,
    identity: 'test-id',
  })
}

function makeSnapshot(
  templates: HerdrSnapshot['templates'] = [],
): HerdrSnapshot {
  return makeBaseSnapshot({
    socketPath: '/tmp/herdr-test.sock',
    version: '1.0.0',
    coreName: 'herdr-core',
    features: [],
    templates,
  })
}

describe('VELA_DESKTOP_HOST_CONTEXT safety & launch injection', () => {
  it('keeps the shared host-context string pure ASCII without shell/TOML-hazardous characters and teaches streaming MDX', () => {
    expect(VELA_DESKTOP_HOST_CONTEXT.length).toBeGreaterThan(200)
    expect(VELA_DESKTOP_HOST_CONTEXT.length).toBeLessThan(1200)
    expect(VELA_DESKTOP_HOST_CONTEXT).not.toMatch(/[`$'"\\\n\r]/)
    expect(VELA_DESKTOP_HOST_CONTEXT).toContain(
      'full-message Intelligent UI MDX',
    )
    expect(VELA_DESKTOP_HOST_CONTEXT).toContain('<vela-js>')
    expect(VELA_DESKTOP_HOST_CONTEXT).toContain('no outer vela-ui fence')
    expect(VELA_DESKTOP_HOST_CONTEXT).toContain(
      'before any Markdown prose using {expr}',
    )
    expect(VELA_DESKTOP_HOST_CONTEXT).toContain(
      'never put backticks inside JSX props',
    )
  })

  it('keeps role-specific project pointers pure ASCII, static, and injects/combines cleanly across engines', () => {
    for (const pointer of [
      VELA_PROJECT_MAIN_CONTEXT,
      VELA_PROJECT_THREAD_CONTEXT,
    ]) {
      expect(pointer.length).toBeGreaterThan(150)
      expect(pointer.length).toBeLessThan(850)
      expect(pointer).not.toMatch(/[`$'"\\\n\r]/)
      expect(pointer).toContain('vela-project MCP tools')
      expect(pointer).toContain('get_project_info')
      expect(pointer).toContain('memory_list')
      expect(pointer).toContain('post_message')
      expect(pointer).toContain('no_reply_needed')
      expect(pointer).toContain('VELA_PROJECT_SLUG')
      expect(pointer).not.toContain('vela-project skill')
      expect(pointer).not.toContain('vela project info')
    }
    expect(VELA_PROJECT_MAIN_CONTEXT).not.toBe(VELA_PROJECT_THREAD_CONTEXT)
    expect(VELA_PROJECT_MAIN_CONTEXT).toContain('role is main')
    expect(VELA_PROJECT_MAIN_CONTEXT).toContain('create_thread')
    expect(VELA_PROJECT_MAIN_CONTEXT).toContain('message_notify')
    expect(VELA_PROJECT_THREAD_CONTEXT).toContain('role is thread')
    expect(VELA_PROJECT_THREAD_CONTEXT).toContain('Coordinator-only tools')

    const combinedMain = buildLaunchContextString({
      injectHostContext: true,
      projectContextRole: 'main',
    })
    expect(combinedMain).toBe(
      `${VELA_DESKTOP_HOST_CONTEXT} ${VELA_PROJECT_MAIN_CONTEXT}`,
    )
    const combinedThread = buildLaunchContextString({
      injectHostContext: true,
      projectContextRole: 'thread',
    })
    expect(combinedThread).toBe(
      `${VELA_DESKTOP_HOST_CONTEXT} ${VELA_PROJECT_THREAD_CONTEXT}`,
    )

    // Project role alone (even when injectHostContext is false) injects the role-specific static pointer.
    for (const role of ['main', 'thread'] as const) {
      const expectedPointer = projectSessionContextForRole(role)!
      const otherPointer =
        role === 'main'
          ? VELA_PROJECT_THREAD_CONTEXT
          : VELA_PROJECT_MAIN_CONTEXT

      const claude = prepareRunParams(
        {
          argv: ['claude', '--', 'hello'],
          env: { VELA_PROJECT_ROLE: role, VELA_PROJECT_SLUG: 'demo' },
        },
        { idGenerator: () => 'sid-pc', telemetry: false },
      ).argv as string[]
      expect(claude).toEqual([
        'claude',
        '--session-id',
        'sid-pc',
        '--append-system-prompt',
        expectedPointer,
        '--',
        'hello',
      ])
      expect(claude).not.toContain(otherPointer)

      const pi = prepareRunParams(
        {
          argv: ['pi', '--', 'hello'],
          env: { VELA_PROJECT_ROLE: role, VELA_PROJECT_SLUG: 'demo' },
        },
        { idGenerator: () => 'sid-pp', telemetry: false },
      ).argv as string[]
      expect(pi).toContain(expectedPointer)
      expect(pi).not.toContain(otherPointer)

      const vela = prepareRunParams(
        {
          argv: ['vela', 'hello'],
          env: { VELA_PROJECT_ROLE: role, VELA_PROJECT_SLUG: 'demo' },
        },
        { idGenerator: () => 'sid-pv', telemetry: false },
      ).argv as string[]
      expect(vela).toContain(expectedPointer)
      expect(vela).not.toContain(otherPointer)

      const codex = prepareRunParams(
        {
          argv: ['codex', '--', 'hello'],
          env: { VELA_PROJECT_ROLE: role, VELA_PROJECT_SLUG: 'demo' },
        },
        { idGenerator: () => 'sid-px', telemetry: false },
      ).argv as string[]
      expect(codex).toEqual([
        'codex',
        '--no-daemon',
        '-c',
        `developer_instructions=${JSON.stringify(expectedPointer)}`,
        '--',
        'hello',
      ])
    }

    // Both host context + project session combine into ONE single flag (no duplicate flag or silent drop).
    const claudeBoth = prepareRunParams(
      {
        argv: ['claude', '--', 'hello'],
        injectHostContext: true,
        env: { VELA_PROJECT_ROLE: 'main', VELA_PROJECT_SLUG: 'demo' },
      },
      { idGenerator: () => 'sid-cb', telemetry: false },
    ).argv as string[]
    expect(
      claudeBoth.filter((arg) => arg === '--append-system-prompt'),
    ).toHaveLength(1)
    expect(claudeBoth).toContain(combinedMain!)

    const codexBoth = prepareRunParams(
      {
        argv: ['codex', '--', 'hello'],
        injectHostContext: true,
        env: { VELA_PROJECT_ROLE: 'thread', VELA_PROJECT_SLUG: 'demo' },
      },
      { idGenerator: () => 'sid-xb', telemetry: false },
    ).argv as string[]
    expect(
      codexBoth.filter((arg) => arg.startsWith('developer_instructions=')),
    ).toEqual([`developer_instructions=${JSON.stringify(combinedThread!)}`])

    // Invalid/archived roles or allowProjectContext=false must NOT inject project context.
    for (const badEnv of [
      { VELA_PROJECT_ROLE: 'main_archive' },
      { VELA_PROJECT_ROLE: 'admin' },
      {},
    ]) {
      const out = prepareRunParams(
        { argv: ['claude', '--', 'hello'], env: badEnv },
        { idGenerator: () => 'sid-no', telemetry: false },
      ).argv as string[]
      expect(out).not.toContain('--append-system-prompt')
    }
    const suppressed = prepareRunParams(
      { argv: ['claude', '--', 'hello'], env: { VELA_PROJECT_ROLE: 'main' } },
      {
        idGenerator: () => 'sid-tpl',
        telemetry: false,
        allowProjectContext: false,
      },
    ).argv as string[]
    expect(suppressed).not.toContain('--append-system-prompt')
  })

  it('defaults injectHostContext to false and leaves all 5 engines untouched when off', () => {
    expect(DEFAULT_HERDR_SETTINGS.injectHostContext).toBe(false)
    for (const argv of [
      ['claude', '--', 'hi'],
      ['codex', '--', 'hi'],
      ['pi', '--', 'hi'],
      ['vela', 'hi'],
      ['agy', '--prompt-interactive=hi'],
    ]) {
      const prepared = prepareRunParams(
        { argv },
        { idGenerator: () => 'sid-1', telemetry: false },
      )
      const out = prepared.argv as string[]
      expect(out).not.toContain('--append-system-prompt')
      expect(out.some((a) => a.includes('developer_instructions='))).toBe(false)
    }
  })

  it('injects --append-system-prompt for claude, pi, and vela when injectHostContext is true', () => {
    const claude = prepareRunParams(
      { argv: ['claude', '--', 'hello'], injectHostContext: true },
      { idGenerator: () => 'sid-c', telemetry: false },
    ).argv as string[]
    expect(claude).toEqual([
      'claude',
      '--session-id',
      'sid-c',
      '--append-system-prompt',
      VELA_DESKTOP_HOST_CONTEXT,
      '--',
      'hello',
    ])

    const pi = prepareRunParams(
      { argv: ['pi', '--', 'hello'], injectHostContext: true },
      { idGenerator: () => 'sid-p', telemetry: false },
    ).argv as string[]
    expect(pi).toEqual([
      'pi',
      '--session-id',
      'sid-p',
      '--append-system-prompt',
      VELA_DESKTOP_HOST_CONTEXT,
      '--',
      'hello',
    ])

    const vela = prepareRunParams(
      { argv: ['vela', 'hello'], injectHostContext: true },
      { idGenerator: () => 'sid-v', telemetry: false },
    ).argv as string[]
    expect(vela).toEqual([
      'vela',
      '--session',
      'sid-v',
      '--append-system-prompt',
      VELA_DESKTOP_HOST_CONTEXT,
      'hello',
    ])
  })

  it('injects -c developer_instructions=... for codex and leaves agy untouched at argv level', () => {
    const codex = prepareRunParams(
      { argv: ['codex', '--', 'hello'], injectHostContext: true },
      { idGenerator: () => 'sid-x', telemetry: false },
    ).argv as string[]
    expect(codex).toEqual([
      'codex',
      '--no-daemon',
      '-c',
      `developer_instructions=${JSON.stringify(VELA_DESKTOP_HOST_CONTEXT)}`,
      '--',
      'hello',
    ])

    const agy = prepareRunParams(
      { argv: ['agy', '--prompt-interactive=hello'], injectHostContext: true },
      { idGenerator: () => 'sid-a', telemetry: false },
    ).argv as string[]
    expect(agy).toEqual(['agy', '--prompt-interactive=hello'])
  })

  it('never duplicates or overrides explicit caller system-prompt or developer_instructions flags', () => {
    const claudeExplicit = ['claude', '--system-prompt', 'custom', '--', 'hi']
    appendSystemPromptArgv(claudeExplicit)
    expect(claudeExplicit).toEqual([
      'claude',
      '--system-prompt',
      'custom',
      '--',
      'hi',
    ])

    const claudeAppend = ['claude', '--append-system-prompt=mine', '--', 'hi']
    appendSystemPromptArgv(claudeAppend)
    expect(claudeAppend).toEqual([
      'claude',
      '--append-system-prompt=mine',
      '--',
      'hi',
    ])

    for (const explicit of [
      ['codex', '-c', 'developer_instructions="mine"', '--', 'hi'],
      ['codex', '--config', 'developer_instructions = "mine"', '--', 'hi'],
      ['codex', '--config=developer_instructions="mine"', '--', 'hi'],
      ['codex', '-c=developer_instructions="mine"', '--', 'hi'],
    ]) {
      const copy = [...explicit]
      appendCodexDeveloperInstructionsArgv(copy)
      expect(copy).toEqual(explicit)
    }

    const otherConfig = ['codex', '-c', 'model="o3"', '--', 'hi']
    appendCodexDeveloperInstructionsArgv(otherConfig)
    expect(otherConfig).toContain(
      `developer_instructions=${JSON.stringify(VELA_DESKTOP_HOST_CONTEXT)}`,
    )
  })

  it('never leaks injectHostContext or project context into herdr-core templates named after an engine on fallback (Pass 1 & Pass 2)', async () => {
    for (const tplName of ['claude', 'codex', 'pi', 'vela']) {
      let fallbackInput: HerdrRunInput | null = null
      let finalWireArgv: string[] = []
      const client: HerdrLaunchClient = {
        getSnapshot: () =>
          makeSnapshot([
            {
              name: tplName,
              description: '',
              command: `${tplName} --custom`,
              error: null,
            },
          ]),
        run: async (input, prepareOptions) => {
          fallbackInput = input
          // Simulate real HerdrClient.run -> runTerminal -> prepareRunParams(input, prepareOptions).
          const wireParams = prepareRunParams(input, {
            idGenerator: () => 'sid-fallback',
            ...prepareOptions,
          })
          finalWireArgv = (wireParams.argv as string[]) ?? []
          return makeTerminal('t1', finalWireArgv)
        },
        get: async (addr) => makeTerminal(addr, []),
        label: async (addr) => makeTerminal(addr, []),
      }
      await launchHerdrTerminal(
        client,
        {
          argv: [tplName, 'Review PR'],
          env: { VELA_PROJECT_ROLE: 'main', VELA_PROJECT_SLUG: 'demo' },
          bypassPermissions: true,
          injectHostContext: true,
        },
        { idGenerator: () => 'sid-t' },
      )
      expect(fallbackInput?.injectHostContext).toBeUndefined()
      expect(fallbackInput?.bypassPermissions).toBeUndefined()
      expect(finalWireArgv).not.toContain('--append-system-prompt')
      expect(
        finalWireArgv.some((a) => a.includes('developer_instructions=')),
      ).toBe(false)
      expect(finalWireArgv).not.toContain(VELA_PROJECT_MAIN_CONTEXT)
      expect(finalWireArgv).not.toContain(VELA_PROJECT_THREAD_CONTEXT)
      expect(finalWireArgv).not.toContain(VELA_DESKTOP_HOST_CONTEXT)
    }
  })
})

describe('Antigravity conditional SessionStart hook plugin manager', () => {
  it('installs POSIX /bin/sh hook that runs under bare PATH without node, updates, and removes cleanly', () => {
    const fakeHome = makeTempDir('vela-agy-hook-home-')
    const opts = {
      home: fakeHome,
      env: { HOME: fakeHome },
      platform: 'darwin' as const,
    }
    const expectedDir = resolveAgyHostContextPluginDir(opts)

    expect(getAgyHostContextHookStatus(opts)).toEqual({
      state: 'absent',
      path: expectedDir,
      pluginVersion: AGY_HOST_CONTEXT_PLUGIN_VERSION,
      installedVersion: null,
    })

    const installed = manageAgyHostContextHook('install', opts)
    expect(installed.ok).toBe(true)
    expect(installed.status.state).toBe('installed')
    expect(installed.status.installedVersion).toBe(
      AGY_HOST_CONTEXT_PLUGIN_VERSION,
    )
    expect(readFileSync(join(expectedDir, 'plugin.json'), 'utf8')).toBe(
      AGY_HOST_CONTEXT_PLUGIN_JSON,
    )
    const hooksJson = JSON.parse(
      readFileSync(join(expectedDir, 'hooks.json'), 'utf8'),
    ) as Record<
      string,
      {
        SessionStart: Array<{ command: string }>
        PreInvocation: Array<{ command: string }>
      }
    >
    expect(
      hooksJson[AGY_HOST_CONTEXT_PLUGIN_NAME]?.SessionStart[0]?.command,
    ).toBe('/bin/sh ./hooks/session-start.sh')
    expect(
      hooksJson[AGY_HOST_CONTEXT_PLUGIN_NAME]?.PreInvocation[0]?.command,
    ).toBe('/bin/sh ./hooks/session-bind.sh')

    // Execute real hook under bare PATH=/usr/bin:/bin (no nvm/Homebrew node on PATH).
    const bareEnv = { PATH: '/usr/bin:/bin' }
    const outsideOut = execFileSync('/bin/sh', ['./hooks/session-start.sh'], {
      cwd: expectedDir,
      env: bareEnv,
      input: '',
      encoding: 'utf8',
    })
    expect(JSON.parse(outsideOut)).toEqual({})

    const herdrOut = execFileSync('/bin/sh', ['./hooks/session-start.sh'], {
      cwd: expectedDir,
      env: { ...bareEnv, HC_TERMINAL_ID: 't42' },
      input: '',
      encoding: 'utf8',
    })
    expect(JSON.parse(herdrOut)).toEqual({
      injectSteps: [
        { systemMessage: { systemMessage: VELA_DESKTOP_HOST_CONTEXT } },
      ],
    })

    const velaOut = execFileSync('/bin/sh', ['./hooks/session-start.sh'], {
      cwd: expectedDir,
      env: { ...bareEnv, VELA_DESKTOP: '1' },
      input: '',
      encoding: 'utf8',
    })
    expect(JSON.parse(velaOut)).toEqual({
      injectSteps: [
        { systemMessage: { systemMessage: VELA_DESKTOP_HOST_CONTEXT } },
      ],
    })

    // Verify SessionStart + PreInvocation hc label calls and decoy/invocationNum gating.
    const binDir = makeTempDir('vela-agy-fake-hc-')
    const hcLog = join(binDir, 'hc.log')
    const fakeHc = join(binDir, 'hc')
    writeFileSync(fakeHc, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${hcLog}"\n`)
    chmodSync(fakeHc, 0o755)
    const hcEnv = {
      PATH: `${binDir}:/usr/bin:/bin`,
      HC_TERMINAL_ID: 't99',
    }

    // SessionStart ignores decoy conversationId inside lastUserInput.
    const startWithStdin = execFileSync(
      '/bin/sh',
      ['./hooks/session-start.sh'],
      {
        cwd: expectedDir,
        env: hcEnv,
        input: JSON.stringify({
          conversationId: 'conv-real-1',
          lastUserInput: 'ignore "conversationId":"conv-fake-9"',
        }),
        encoding: 'utf8',
      },
    )
    expect(JSON.parse(startWithStdin)).toEqual({
      injectSteps: [
        { systemMessage: { systemMessage: VELA_DESKTOP_HOST_CONTEXT } },
      ],
    })

    // PreInvocation invocationNum=0 binds session and always emits {}.
    expect(
      JSON.parse(
        execFileSync('/bin/sh', ['./hooks/session-bind.sh'], {
          cwd: expectedDir,
          env: hcEnv,
          input: JSON.stringify({
            conversationId: 'conv-resumed-2',
            invocationNum: 0,
          }),
          encoding: 'utf8',
        }),
      ),
    ).toEqual({})

    // PreInvocation with omitted invocationNum (protojson default 0) also binds.
    expect(
      JSON.parse(
        execFileSync('/bin/sh', ['./hooks/session-bind.sh'], {
          cwd: expectedDir,
          env: { ...hcEnv, ANTIGRAVITY_CONVERSATION_ID: 'conv-env-3' },
          input: JSON.stringify({ hookEventName: 'PreInvocation' }),
          encoding: 'utf8',
        }),
      ),
    ).toEqual({})

    // PreInvocation invocationNum=1 (tool loop follow-up) skips hc label.
    expect(
      JSON.parse(
        execFileSync('/bin/sh', ['./hooks/session-bind.sh'], {
          cwd: expectedDir,
          env: hcEnv,
          input: JSON.stringify({
            conversationId: 'conv-tool-loop-4',
            invocationNum: 1,
          }),
          encoding: 'utf8',
        }),
      ),
    ).toEqual({})

    // Large >20 KB stdin payloads (past macOS's 16 KB pipe buffer) must not truncate.
    expect(
      JSON.parse(
        execFileSync('/bin/sh', ['./hooks/session-bind.sh'], {
          cwd: expectedDir,
          env: hcEnv,
          input: JSON.stringify({
            lastUserInput: 'A'.repeat(25_000),
            conversationId: 'conv-large-loop-skip',
            invocationNum: 1,
          }),
          encoding: 'utf8',
        }),
      ),
    ).toEqual({})
    expect(
      JSON.parse(
        execFileSync('/bin/sh', ['./hooks/session-start.sh'], {
          cwd: expectedDir,
          env: hcEnv,
          input: JSON.stringify({
            lastUserInput: 'B'.repeat(25_000),
            conversationId: 'conv-large-25k',
          }),
          encoding: 'utf8',
        }),
      ),
    ).toEqual({
      injectSteps: [
        { systemMessage: { systemMessage: VELA_DESKTOP_HOST_CONTEXT } },
      ],
    })

    // PreInvocation outside hc skips hc label cleanly.
    expect(
      JSON.parse(
        execFileSync('/bin/sh', ['./hooks/session-bind.sh'], {
          cwd: expectedDir,
          env: { PATH: `${binDir}:/usr/bin:/bin` },
          input: JSON.stringify({
            conversationId: 'conv-outside-5',
            invocationNum: 0,
          }),
          encoding: 'utf8',
        }),
      ),
    ).toEqual({})

    expect(readFileSync(hcLog, 'utf8').trim().split('\n')).toEqual([
      'label t99 vela.session=agy:id:conv-real-1 vela.phase=idle',
      'label t99 vela.session=agy:id:conv-resumed-2',
      'label t99 vela.session=agy:id:conv-env-3',
      'label t99 vela.session=agy:id:conv-large-25k vela.phase=idle',
    ])

    // Project SessionStart inside Vela/Herdr combines host + role-specific project pointer; project-only emits role pointer; invalid role falls back to host/empty.
    for (const role of ['main', 'thread'] as const) {
      const expectedCombined = buildLaunchContextString({
        injectHostContext: true,
        projectContextRole: role,
      })!
      const expectedOnly = projectSessionContextForRole(role)!
      expect(
        JSON.parse(
          execFileSync('/bin/sh', ['./hooks/session-start.sh'], {
            cwd: expectedDir,
            env: {
              PATH: `${binDir}:/usr/bin:/bin`,
              VELA_DESKTOP: '1',
              VELA_PROJECT_ROLE: role,
              VELA_PROJECT_SLUG: 'demo',
            },
            input: '',
            encoding: 'utf8',
          }),
        ),
      ).toEqual({
        injectSteps: [{ systemMessage: { systemMessage: expectedCombined } }],
      })
      expect(
        JSON.parse(
          execFileSync('/bin/sh', ['./hooks/session-start.sh'], {
            cwd: expectedDir,
            env: {
              PATH: '/usr/bin:/bin',
              VELA_PROJECT_ROLE: role,
            },
            input: '',
            encoding: 'utf8',
          }),
        ),
      ).toEqual({
        injectSteps: [{ systemMessage: { systemMessage: expectedOnly } }],
      })
    }
    expect(
      JSON.parse(
        execFileSync('/bin/sh', ['./hooks/session-start.sh'], {
          cwd: expectedDir,
          env: { PATH: '/usr/bin:/bin', VELA_PROJECT_ROLE: 'main_archive' },
          input: '',
          encoding: 'utf8',
        }),
      ),
    ).toEqual({})

    // Projects v3 sessions (`VELA_PROJECT_V3=1`) inject their own static role prompt via per-session bundle,
    // so the global host-context SessionStart hook must emit `{}` (zero double-injection).
    expect(
      JSON.parse(
        execFileSync('/bin/sh', ['./hooks/session-start.sh'], {
          cwd: expectedDir,
          env: {
            PATH: '/usr/bin:/bin',
            VELA_DESKTOP: '1',
            VELA_PROJECT_ROLE: 'main',
            VELA_PROJECT_V3: '1',
          },
          input: '',
          encoding: 'utf8',
        }),
      ),
    ).toEqual({})

    // Previously installed v1.0.0 single-script managed bundle -> detected as outdated and cleanly updated to 1.6.0.
    expect(AGY_HOST_CONTEXT_PLUGIN_VERSION).toBe('1.6.0')
    rmSync(join(expectedDir, 'hooks', 'session-bind.sh'))
    writeFileSync(
      join(expectedDir, 'plugin.json'),
      JSON.stringify({ name: AGY_HOST_CONTEXT_PLUGIN_NAME, version: '1.0.0' }),
      'utf8',
    )
    const outdated = getAgyHostContextHookStatus(opts)
    expect(outdated.state).toBe('outdated')
    expect(outdated.installedVersion).toBe('1.0.0')

    const updated = manageAgyHostContextHook('update', opts)
    expect(updated.ok).toBe(true)
    expect(updated.status.state).toBe('installed')
    expect(updated.status.installedVersion).toBe(
      AGY_HOST_CONTEXT_PLUGIN_VERSION,
    )

    // Previously installed v1.2.0..v1.5.1 dual-script managed bundles -> detected as outdated and cleanly updated to 1.6.0.
    for (const oldVer of [
      '1.2.0',
      '1.3.0',
      '1.4.0',
      '1.5.0',
      '1.5.1',
    ] as const) {
      writeFileSync(
        join(expectedDir, 'plugin.json'),
        JSON.stringify({ name: AGY_HOST_CONTEXT_PLUGIN_NAME, version: oldVer }),
        'utf8',
      )
      const outdatedPrior = getAgyHostContextHookStatus(opts)
      expect(outdatedPrior.state).toBe('outdated')
      expect(outdatedPrior.installedVersion).toBe(oldVer)
      const updatedPrior = manageAgyHostContextHook('update', opts)
      expect(updatedPrior.ok).toBe(true)
      expect(updatedPrior.status.state).toBe('installed')
      expect(updatedPrior.status.installedVersion).toBe('1.6.0')
    }

    // Clean removal restores absent state.
    const removed = manageAgyHostContextHook('remove', opts)
    expect(removed.ok).toBe(true)
    expect(removed.status.state).toBe('absent')
  })

  it('installs Windows node ESM hook bundle and writes labels directly to HC_TERMINAL_SOCKET with zero hc spawns (graceful CLI fallback)', async () => {
    const fakeHome = makeTempDir('vela-agy-hook-win32-')
    const opts = {
      home: fakeHome,
      env: { HOME: fakeHome },
      platform: 'win32' as const,
    }
    const expectedDir = resolveAgyHostContextPluginDir(opts)
    const installed = manageAgyHostContextHook('install', opts)
    expect(installed.ok).toBe(true)
    expect(installed.status.state).toBe('installed')

    const scriptPath = join(expectedDir, 'hooks', 'session-start.mjs')
    const bindScriptPath = join(expectedDir, 'hooks', 'session-bind.mjs')
    const outsideOut = execFileSync(process.execPath, [scriptPath], {
      cwd: expectedDir,
      env: { PATH: process.env.PATH ?? '' },
      input: '',
      encoding: 'utf8',
    })
    expect(JSON.parse(outsideOut)).toEqual({})

    const insideOut = execFileSync(process.execPath, [scriptPath], {
      cwd: expectedDir,
      env: { PATH: process.env.PATH ?? '', VELA_DESKTOP: '1' },
      input: '',
      encoding: 'utf8',
    })
    expect(JSON.parse(insideOut)).toEqual({
      injectSteps: [
        { systemMessage: { systemMessage: VELA_DESKTOP_HOST_CONTEXT } },
      ],
    })

    for (const role of ['main', 'thread'] as const) {
      const expectedCombined = buildLaunchContextString({
        injectHostContext: true,
        projectContextRole: role,
      })!
      const expectedOnly = projectSessionContextForRole(role)!
      expect(
        JSON.parse(
          execFileSync(process.execPath, [scriptPath], {
            cwd: expectedDir,
            env: {
              PATH: process.env.PATH ?? '',
              VELA_DESKTOP: '1',
              VELA_PROJECT_ROLE: role,
            },
            input: '',
            encoding: 'utf8',
          }),
        ),
      ).toEqual({
        injectSteps: [{ systemMessage: { systemMessage: expectedCombined } }],
      })
      expect(
        JSON.parse(
          execFileSync(process.execPath, [scriptPath], {
            cwd: expectedDir,
            env: { PATH: process.env.PATH ?? '', VELA_PROJECT_ROLE: role },
            input: '',
            encoding: 'utf8',
          }),
        ),
      ).toEqual({
        injectSteps: [{ systemMessage: { systemMessage: expectedOnly } }],
      })
    }
    expect(
      JSON.parse(
        execFileSync(process.execPath, [scriptPath], {
          cwd: expectedDir,
          env: {
            PATH: process.env.PATH ?? '',
            VELA_PROJECT_ROLE: 'main_archive',
          },
          input: '',
          encoding: 'utf8',
        }),
      ),
    ).toEqual({})
    expect(
      JSON.parse(
        execFileSync(process.execPath, [scriptPath], {
          cwd: expectedDir,
          env: {
            PATH: process.env.PATH ?? '',
            VELA_DESKTOP: '1',
            VELA_PROJECT_ROLE: 'thread',
            VELA_PROJECT_V3: '1',
          },
          input: '',
          encoding: 'utf8',
        }),
      ),
    ).toEqual({})

    const winBinDir = makeTempDir('vela-agy-win-fake-hc-')
    const winHcLog = join(winBinDir, 'hc.log')
    const winFakeHc = join(winBinDir, 'hc')
    writeFileSync(
      winFakeHc,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "${winHcLog}"\n`,
    )
    chmodSync(winFakeHc, 0o755)
    const winHcEnv = {
      PATH: `${winBinDir}:${process.env.PATH ?? ''}`,
      HC_TERMINAL_ID: 't88',
    }

    // Large >64 KB JSON must parse completely without mid-JSON slicing.
    const largeStartOut = execFileSync(process.execPath, [scriptPath], {
      cwd: expectedDir,
      env: winHcEnv,
      input: JSON.stringify({
        lastUserInput: 'X'.repeat(70_000),
        conversationId: 'conv-win-70k',
      }),
      encoding: 'utf8',
    })
    expect(JSON.parse(largeStartOut)).toEqual({
      injectSteps: [
        { systemMessage: { systemMessage: VELA_DESKTOP_HOST_CONTEXT } },
      ],
    })

    // Large >64 KB tool-loop follow-up (invocationNum=1) and malformed JSON must skip hc label.
    expect(
      JSON.parse(
        execFileSync(process.execPath, [bindScriptPath], {
          cwd: expectedDir,
          env: winHcEnv,
          input: JSON.stringify({
            lastUserInput: 'Y'.repeat(70_000),
            conversationId: 'conv-win-skip',
            invocationNum: 1,
          }),
          encoding: 'utf8',
        }),
      ),
    ).toEqual({})
    expect(
      JSON.parse(
        execFileSync(process.execPath, [bindScriptPath], {
          cwd: expectedDir,
          env: { ...winHcEnv, ANTIGRAVITY_CONVERSATION_ID: 'conv-env-skip' },
          input: '{malformed-json',
          encoding: 'utf8',
        }),
      ),
    ).toEqual({})

    const bindOut = execFileSync(process.execPath, [bindScriptPath], {
      cwd: expectedDir,
      env: winHcEnv,
      input: JSON.stringify({ conversationId: 'conv-win-1', invocationNum: 0 }),
      encoding: 'utf8',
    })
    expect(JSON.parse(bindOut)).toEqual({})
    expect(readFileSync(winHcLog, 'utf8').trim().split('\n')).toEqual([
      'label t88 vela.session=agy:id:conv-win-70k vela.phase=idle',
      'label t88 vela.session=agy:id:conv-win-1',
    ])

    // When HC_TERMINAL_SOCKET is set, BOTH win32 hooks write terminal.label directly via node:net with ZERO hc spawns!
    const runHookAsync = (
      script: string,
      env: NodeJS.ProcessEnv,
      input: string,
    ) =>
      new Promise<string>((resolve, reject) => {
        const child = execFile(
          process.execPath,
          [script],
          { cwd: expectedDir, env, encoding: 'utf8' },
          (err, stdout) => (err ? reject(err) : resolve(stdout)),
        )
        child.stdin?.end(input)
      })
    const sockDir = makeTempDir('vela-agy-win-sock-')
    const sockPath = join(sockDir, 'hc.sock')
    const sockCalls: Array<{
      method: string
      params: { terminal: string; labels: Record<string, string> }
    }> = []
    const activeSockets = new Set<Socket>()
    const server = createServer((socket) => {
      activeSockets.add(socket)
      socket.on('error', () => {})
      socket.once('close', () => activeSockets.delete(socket))
      const rl = createInterface({ input: socket, crlfDelay: Infinity })
      rl.on('line', (line) => {
        if (!line.trim()) return
        const req = JSON.parse(line) as {
          id: string
          method: string
          params: { terminal: string; labels: Record<string, string> }
        }
        sockCalls.push({ method: req.method, params: req.params })
        socket.write(
          `${JSON.stringify({ id: req.id, jsonrpc: '2.0', result: {} })}\n`,
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(sockPath, resolve))
    try {
      rmSync(winHcLog, { force: true })
      const sockEnv = { ...winHcEnv, HC_TERMINAL_SOCKET: sockPath }
      const startOut = await runHookAsync(
        scriptPath,
        sockEnv,
        JSON.stringify({ conversationId: 'conv-sock-1' }),
      )
      expect(JSON.parse(startOut)).toEqual({
        injectSteps: [
          { systemMessage: { systemMessage: VELA_DESKTOP_HOST_CONTEXT } },
        ],
      })
      const bindOut2 = await runHookAsync(
        bindScriptPath,
        sockEnv,
        JSON.stringify({ conversationId: 'conv-sock-2', invocationNum: 0 }),
      )
      expect(JSON.parse(bindOut2)).toEqual({})
      expect(existsSync(winHcLog)).toBe(false)
      expect(sockCalls).toEqual([
        {
          method: 'terminal.label',
          params: {
            terminal: 't88',
            labels: {
              'vela.session': 'agy:id:conv-sock-1',
              'vela.phase': 'idle',
            },
          },
        },
        {
          method: 'terminal.label',
          params: {
            terminal: 't88',
            labels: { 'vela.session': 'agy:id:conv-sock-2' },
          },
        },
      ])
    } finally {
      for (const s of activeSockets) s.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }, 15_000)

  it('refuses unmanaged dirs, regular-file hooks (no raw ENOTDIR), and symlinked plugin/parent paths', () => {
    // 1. Unmanaged directory
    const fakeHome = makeTempDir('vela-agy-hook-unmanaged-')
    const opts = { home: fakeHome, env: { HOME: fakeHome } }
    const pluginDir = resolveAgyHostContextPluginDir(opts)
    mkdirSync(pluginDir, { recursive: true })
    writeFileSync(join(pluginDir, 'plugin.json'), '{"name":"custom"}', 'utf8')
    expect(getAgyHostContextHookStatus(opts).state).toBe('unmanaged')
    expect(manageAgyHostContextHook('install', opts).ok).toBe(false)
    expect(manageAgyHostContextHook('update', opts).ok).toBe(false)
    expect(manageAgyHostContextHook('remove', opts).ok).toBe(false)
    expect(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')).toBe(
      '{"name":"custom"}',
    )

    // 2. Regular file at `hooks` -> clean unmanaged message without raw ENOTDIR syscall error
    writeFileSync(join(pluginDir, 'hooks'), 'not-a-dir', 'utf8')
    const fileHooksStatus = getAgyHostContextHookStatus(opts)
    expect(fileHooksStatus.state).toBe('unmanaged')
    expect(fileHooksStatus.detail).not.toContain('ENOTDIR')
    expect(fileHooksStatus.detail).not.toContain(pluginDir)

    // 3. Symlink at target plugin path
    const symlinkHome = makeTempDir('vela-agy-hook-symlink-')
    const symOpts = { home: symlinkHome, env: { HOME: symlinkHome } }
    const symPluginDir = resolveAgyHostContextPluginDir(symOpts)
    const outsideTarget = makeTempDir('vela-agy-hook-outside-')
    mkdirSync(join(symlinkHome, '.gemini', 'config', 'plugins'), {
      recursive: true,
    })
    symlinkSync(outsideTarget, symPluginDir)
    expect(getAgyHostContextHookStatus(symOpts).state).toBe('unmanaged')
    expect(manageAgyHostContextHook('install', symOpts).ok).toBe(false)
    expect(manageAgyHostContextHook('remove', symOpts).ok).toBe(false)

    // 4. Symlink at `~/.gemini/config/plugins` parent dir
    const parentSymHome = makeTempDir('vela-agy-hook-parent-symlink-')
    const parentSymOpts = { home: parentSymHome, env: { HOME: parentSymHome } }
    mkdirSync(join(parentSymHome, '.gemini', 'config'), { recursive: true })
    symlinkSync(
      outsideTarget,
      join(parentSymHome, '.gemini', 'config', 'plugins'),
    )
    expect(getAgyHostContextHookStatus(parentSymOpts).state).toBe('unmanaged')
    expect(manageAgyHostContextHook('install', parentSymOpts).ok).toBe(false)

    // 5. Symlink at `~/.gemini/config` grandparent dir
    const grandSymHome = makeTempDir('vela-agy-hook-grand-symlink-')
    const grandSymOpts = { home: grandSymHome, env: { HOME: grandSymHome } }
    mkdirSync(join(grandSymHome, '.gemini'), { recursive: true })
    symlinkSync(outsideTarget, join(grandSymHome, '.gemini', 'config'))
    expect(getAgyHostContextHookStatus(grandSymOpts).state).toBe('unmanaged')
    expect(manageAgyHostContextHook('install', grandSymOpts).ok).toBe(false)

    // 6. Symlink or directory at `hooks/session-bind.sh` inside managed bundle must be `unmanaged`, never `outdated`
    const tamperHome = makeTempDir('vela-agy-hook-bind-tamper-')
    const tamperOpts = {
      home: tamperHome,
      env: { HOME: tamperHome },
      platform: 'darwin' as const,
    }
    expect(manageAgyHostContextHook('install', tamperOpts).ok).toBe(true)
    const tamperDir = resolveAgyHostContextPluginDir(tamperOpts)
    const bindScript = join(tamperDir, 'hooks', 'session-bind.sh')
    rmSync(bindScript)
    symlinkSync(outsideTarget, bindScript)
    expect(getAgyHostContextHookStatus(tamperOpts).state).toBe('unmanaged')
    expect(manageAgyHostContextHook('update', tamperOpts).ok).toBe(false)
    expect(manageAgyHostContextHook('remove', tamperOpts).ok).toBe(false)
    expect(lstatSync(bindScript).isSymbolicLink()).toBe(true)

    rmSync(bindScript)
    mkdirSync(bindScript)
    expect(getAgyHostContextHookStatus(tamperOpts).state).toBe('unmanaged')
    expect(manageAgyHostContextHook('update', tamperOpts).ok).toBe(false)
  })
})

describe('HerdrSettings persistence, store, IPC launch, and Electron-only hook dispatcher', () => {
  it('persists injectHostContext, threads it through IPC launchAgent, and validates hook IPC requests', async () => {
    const dir = makeTempDir('vela-herdr-prefs-')
    const fakeHome = makeTempDir('vela-herdr-ipc-home-')

    expect(loadHerdrSettings(dir).injectHostContext).toBe(false)
    const saved = saveHerdrSettings({ injectHostContext: true }, dir)
    expect(saved.injectHostContext).toBe(true)
    expect(loadHerdrSettings(dir).injectHostContext).toBe(true)

    let currentSettings: HerdrSettings = loadHerdrSettings(dir)
    const store = createHerdrSettingsStore(() => ({
      getSettings: async () => currentSettings,
      saveSettings: async (patch) => {
        currentSettings = saveHerdrSettings(patch, dir)
        return currentSettings
      },
    }))
    await store.refresh()
    expect(store.getSnapshot().injectHostContext).toBe(true)
    await store.update({ injectHostContext: false })
    expect(store.getSnapshot().injectHostContext).toBe(false)

    // Verify IPC dispatch forwards settings.injectHostContext to launchAgent.
    let runInput: HerdrRunInput | null = null
    const mockClient = {
      getSnapshot: () => makeSnapshot(),
      run: async (input: HerdrRunInput) => {
        runInput = input
        return makeTerminal('t9', input.argv ?? [])
      },
      get: async (addr: string) => makeTerminal(addr, []),
      label: async (addr: string) => makeTerminal(addr, []),
    } as unknown as HerdrClient
    const sender: HerdrIpcSender = {
      id: 1,
      isDestroyed: () => false,
      sendEvent: () => {},
    }
    const registry = new HerdrAttachRegistry()
    const seen = new SeenTracker<HerdrTerminal>(() => {})

    currentSettings = saveHerdrSettings({ injectHostContext: true }, dir)
    await dispatchHerdrRequest(
      mockClient,
      seen,
      registry,
      sender,
      {
        method: 'launchAgent',
        intent: { agent: 'codex', firstMessage: 'hello' },
      },
      undefined,
      {
        getSettings: () => currentSettings,
        saveSettings: (patch) => {
          currentSettings = saveHerdrSettings(patch, dir)
          return currentSettings
        },
        launchOptions: {
          home: fakeHome,
          env: { HOME: fakeHome },
          idGenerator: () => 'sid-ipc',
        },
      },
    )
    expect(runInput?.argv).toContain('--no-daemon')
    expect(runInput?.argv).toContain(
      `developer_instructions=${JSON.stringify(VELA_DESKTOP_HOST_CONTEXT)}`,
    )

    // Electron-only host-context hook dispatcher validates payloads strictly.
    const hookOpts = { home: fakeHome, env: { HOME: fakeHome } }
    expect(
      (
        dispatchHerdrHostContextHookRequest(
          { method: 'getStatus' },
          hookOpts,
        ) as { state: string }
      ).state,
    ).toBe('absent')

    const installed = dispatchHerdrHostContextHookRequest(
      { method: 'manage', action: 'install' },
      hookOpts,
    ) as { ok: boolean; status: { state: string } }
    expect(installed.ok).toBe(true)
    expect(installed.status.state).toBe('installed')

    expect(() =>
      dispatchHerdrHostContextHookRequest(
        { method: 'manage', action: 'evil' },
        hookOpts,
      ),
    ).toThrow(TypeError)
    expect(() => dispatchHerdrHostContextHookRequest(null, hookOpts)).toThrow(
      TypeError,
    )
  })
})
