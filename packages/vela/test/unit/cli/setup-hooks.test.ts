import { afterEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../../../../../test/support/vela.ts'
import { parseArgs } from '../../../src/cli/setup.ts'
import {
  applyHerdrHookTarget,
  hooksSetup,
  inspectHerdrHooks,
  planHerdrHooksRemoval,
  planHerdrHooksSetup,
} from '../../../src/cli/setup-hooks.ts'

const dirs: { cleanup(): void }[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) dir.cleanup()
})

test('hooksSetup prints exact JSON/file diff and never writes without confirmation', async () => {
  const dir = tempDir()
  dirs.push(dir)
  const claudePath = join(dir.path, '.claude', 'settings.json')
  const codexPath = join(dir.path, '.codex', 'hooks.json')
  mkdirSync(join(dir.path, '.claude'), { recursive: true })
  const originalClaude = JSON.stringify(
    {
      model: 'claude-opus-5-5',
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              { type: 'command', command: '/bin/echo guard', timeout: 5 },
            ],
          },
        ],
      },
    },
    null,
    2,
  )
  writeFileSync(claudePath, `${originalClaude}\n`)

  // 1. Non-interactive without --yes fails loudly (exit 2) and leaves files untouched.
  const nonInteractiveOut: string[] = []
  const nonInteractiveCode = await hooksSetup({
    homeDir: dir.path,
    interactive: false,
    write: (text) => nonInteractiveOut.push(text),
  })
  expect(nonInteractiveCode).toBe(2)
  const nonInteractiveText = nonInteractiveOut.join('')
  expect(nonInteractiveText).toContain(`--- a/${claudePath}`)
  expect(nonInteractiveText).toContain(`+++ b/${claudePath}`)
  expect(nonInteractiveText).toContain(`--- a/${codexPath}`)
  expect(nonInteractiveText).toContain(`+++ b/${codexPath}`)
  expect(nonInteractiveText).toContain('vela.session=claude:id:')
  expect(nonInteractiveText).toContain('vela.session=codex:id:')
  expect(nonInteractiveText).toContain('Confirmation required')
  expect(readFileSync(claudePath, 'utf8')).toBe(`${originalClaude}\n`)
  expect(existsSync(codexPath)).toBe(false)

  // 2. --dry-run prints exact diff and exits 0 without mutating files.
  const dryOut: string[] = []
  const dryCode = await hooksSetup({
    homeDir: dir.path,
    interactive: true,
    dryRun: true,
    write: (text) => dryOut.push(text),
  })
  expect(dryCode).toBe(0)
  expect(dryOut.join('')).toContain('Dry run: no files modified.')
  expect(readFileSync(claudePath, 'utf8')).toBe(`${originalClaude}\n`)
  expect(existsSync(codexPath)).toBe(false)

  // 3. Interactive decline (confirm -> false) prints diff before prompting and leaves files untouched.
  const declinedOut: string[] = []
  let sawDiffBeforePrompt = false
  const declinedCode = await hooksSetup({
    homeDir: dir.path,
    interactive: true,
    write: (text) => declinedOut.push(text),
    confirm: async () => {
      sawDiffBeforePrompt = declinedOut.join('').includes('SessionStart')
      return false
    },
  })
  expect(declinedCode).toBe(0)
  expect(sawDiffBeforePrompt).toBe(true)
  expect(declinedOut.join('')).toContain('Cancelled: no files modified.')
  expect(readFileSync(claudePath, 'utf8')).toBe(`${originalClaude}\n`)
  expect(existsSync(codexPath)).toBe(false)
})

test('hooksSetup preserves existing hooks, installs idempotently on confirmation, and installed hooks fail open outside hc', async () => {
  const dir = tempDir()
  dirs.push(dir)
  const claudePath = join(dir.path, '.claude', 'settings.json')
  const codexPath = join(dir.path, '.codex', 'hooks.json')
  mkdirSync(join(dir.path, '.claude'), { recursive: true })
  mkdirSync(join(dir.path, '.codex'), { recursive: true })

  writeFileSync(
    claudePath,
    `${JSON.stringify(
      {
        env: { FOO: '1' },
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [{ type: 'command', command: '/bin/true', timeout: 5 }],
            },
          ],
        },
      },
      null,
      2,
    )}\n`,
  )
  writeFileSync(
    codexPath,
    `${JSON.stringify(
      {
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [{ type: 'command', command: '/bin/true', timeout: 5 }],
            },
          ],
        },
      },
      null,
      2,
    )}\n`,
  )

  const plans = planHerdrHooksSetup({ homeDir: dir.path })
  expect(plans.every((p) => p.changed)).toBe(true)

  const firstOut: string[] = []
  const firstCode = await hooksSetup({
    homeDir: dir.path,
    interactive: true,
    write: (text) => firstOut.push(text),
    confirm: async () => true,
  })
  expect(firstCode).toBe(0)
  expect(firstOut.join('')).toContain(`Updated ${claudePath}`)
  expect(firstOut.join('')).toContain(`Updated ${codexPath}`)

  const savedClaude = JSON.parse(readFileSync(claudePath, 'utf8')) as {
    env: Record<string, string>
    hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>
  }
  expect(savedClaude.env).toEqual({ FOO: '1' })
  expect(savedClaude.hooks.PreToolUse).toHaveLength(1)
  expect(savedClaude.hooks.SessionStart).toHaveLength(1)
  expect(savedClaude.hooks.UserPromptSubmit).toHaveLength(1)
  expect(savedClaude.hooks.PermissionRequest).toHaveLength(1)
  expect(savedClaude.hooks.Stop).toHaveLength(1)

  const savedCodex = JSON.parse(readFileSync(codexPath, 'utf8')) as {
    hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>
  }
  expect(savedCodex.hooks.PreToolUse).toHaveLength(1)
  expect(savedCodex.hooks.SessionStart).toHaveLength(1)
  expect(savedCodex.hooks.Stop).toHaveLength(1)

  // Re-running is idempotent with zero diff.
  const secondOut: string[] = []
  const secondCode = await hooksSetup({
    homeDir: dir.path,
    interactive: false,
    write: (text) => secondOut.push(text),
  })
  expect(secondCode).toBe(0)
  expect(secondOut.join('')).toContain(
    'Herdr telemetry hooks are already up to date.',
  )

  // Installed hook commands exit 0 cleanly (fail-open) when HC_TERMINAL_ID is absent.
  for (const entries of [
    ...Object.values(savedClaude.hooks),
    ...Object.values(savedCodex.hooks),
  ]) {
    for (const group of entries) {
      for (const hook of group.hooks) {
        if (!hook.command.includes('vela-herdr-hook')) continue
        const res = spawnSync(
          '/bin/sh',
          ['-c', hook.command.replace(/^\/bin\/sh -c '/, '').slice(0, -1)],
          {
            env: { PATH: process.env.PATH },
            input: JSON.stringify({
              session_id: '11111111-2222-3333-4444-555555555555',
            }),
            encoding: 'utf8',
          },
        )
        expect(res.status).toBe(0)
      }
    }
  }
})

test('hooksSetup fails loudly on malformed JSON without overwriting user files', async () => {
  const dir = tempDir()
  dirs.push(dir)
  const claudePath = join(dir.path, '.claude', 'settings.json')
  mkdirSync(join(dir.path, '.claude'), { recursive: true })
  writeFileSync(claudePath, '{broken json')

  const out: string[] = []
  const code = await hooksSetup({
    homeDir: dir.path,
    interactive: false,
    yes: true,
    write: (text) => out.push(text),
  })
  expect(code).toBe(1)
  expect(out.join('')).toContain('is not valid JSON')
  expect(readFileSync(claudePath, 'utf8')).toBe('{broken json')
})

test('hooksSetup does not partially write Claude settings when Codex hooks.json is malformed or has invalid shape', async () => {
  const dir = tempDir()
  dirs.push(dir)
  const claudePath = join(dir.path, '.claude', 'settings.json')
  const codexPath = join(dir.path, '.codex', 'hooks.json')
  mkdirSync(join(dir.path, '.claude'), { recursive: true })
  mkdirSync(join(dir.path, '.codex'), { recursive: true })
  writeFileSync(claudePath, '{"env":{"A":"1"}}\n')

  for (const invalidCodex of [
    '{broken',
    '[]',
    '{"hooks":[]}',
    '{"hooks":{"SessionStart":"not-an-array"}}',
  ]) {
    writeFileSync(codexPath, invalidCodex)
    const out: string[] = []
    const code = await hooksSetup({
      homeDir: dir.path,
      interactive: false,
      yes: true,
      write: (text) => out.push(text),
    })
    expect(code).toBe(1)
    expect(readFileSync(claudePath, 'utf8')).toBe('{"env":{"A":"1"}}\n')
    expect(readFileSync(codexPath, 'utf8')).toBe(invalidCodex)
  }
})

test.skipIf(process.platform === 'win32')(
  'installed SessionStart hooks invoke hc label with session/thread id when HC_TERMINAL_ID is set',
  () => {
    const dir = tempDir()
    dirs.push(dir)
    const binDir = join(dir.path, 'bin')
    const logFile = join(dir.path, 'hc-calls.log')
    mkdirSync(binDir, { recursive: true })
    const fakeHc = join(binDir, 'hc')
    writeFileSync(fakeHc, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logFile}"\n`)
    chmodSync(fakeHc, 0o755)

    const plans = planHerdrHooksSetup({ homeDir: dir.path })
    const claudeDoc = JSON.parse(plans[0]!.afterText) as {
      hooks: { SessionStart: Array<{ hooks: Array<{ command: string }> }> }
    }
    const codexDoc = JSON.parse(plans[1]!.afterText) as {
      hooks: { SessionStart: Array<{ hooks: Array<{ command: string }> }> }
    }

    const extractShell = (cmd: string) =>
      cmd.replace(/^\/bin\/sh -c '/, '').slice(0, -1)

    const claudeRes = spawnSync(
      '/bin/sh',
      ['-c', extractShell(claudeDoc.hooks.SessionStart[0]!.hooks[0]!.command)],
      {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          HC_TERMINAL_ID: 'term-claude-1',
        },
        input: JSON.stringify({ session_id: 'uuid-c-123' }),
        encoding: 'utf8',
      },
    )
    const codexRes = spawnSync(
      '/bin/sh',
      ['-c', extractShell(codexDoc.hooks.SessionStart[0]!.hooks[0]!.command)],
      {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          HC_TERMINAL_ID: 'term-codex-1',
        },
        input: JSON.stringify({ thread_id: 'uuid-x-456' }),
        encoding: 'utf8',
      },
    )
    expect(claudeRes.status).toBe(0)
    expect(codexRes.status).toBe(0)
    expect(readFileSync(logFile, 'utf8').trim().split('\n')).toEqual([
      'label term-claude-1 vela.session=claude:id:uuid-c-123 vela.phase=idle',
      'label term-codex-1 vela.session=codex:id:uuid-x-456 vela.phase=idle',
    ])
  },
)

test('inspectHerdrHooks, applyHerdrHookTarget, and vela setup hooks --remove support non-destructive lifecycle and preserve user hooks and file modes', async () => {
  const dir = tempDir()
  dirs.push(dir)
  const claudePath = join(dir.path, '.claude', 'settings.json')
  const codexPath = join(dir.path, '.codex', 'hooks.json')
  mkdirSync(join(dir.path, '.claude'), { recursive: true })
  mkdirSync(join(dir.path, '.codex'), { recursive: true })

  writeFileSync(
    claudePath,
    `${JSON.stringify(
      {
        enabledPlugins: { 'open-artifacts@open-artifacts': true },
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [
                {
                  type: 'command',
                  command: '/bin/sh ~/.agents/guards/run-guard.sh',
                  timeout: 5,
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  )
  chmodSync(claudePath, 0o600)

  // Parse CLI --remove flag.
  expect(parseArgs(['setup', 'hooks', '--remove', '--yes'])).toMatchObject({
    setup: true,
    setupTarget: 'hooks',
    setupHooksRemove: true,
    setupHooksYes: true,
  })

  // Initial state: both absent.
  const initial = inspectHerdrHooks({ homeDir: dir.path })
  expect(initial.map((s) => [s.id, s.state])).toEqual([
    ['claude', 'absent'],
    ['codex', 'absent'],
  ])

  // Install Claude target only; Codex stays absent.
  const claudeInstalled = applyHerdrHookTarget('claude', 'install', {
    homeDir: dir.path,
  })
  expect(claudeInstalled.ok).toBe(true)
  expect(claudeInstalled.status.state).toBe('installed')
  if (process.platform !== 'win32') {
    expect(lstatSync(claudePath).mode & 0o777).toBe(0o600)
  }

  // Reordering keys in settings.json does NOT produce false-positive outdated state.
  const currentClaude = JSON.parse(readFileSync(claudePath, 'utf8')) as Record<
    string,
    unknown
  >
  writeFileSync(
    claudePath,
    `${JSON.stringify({ hooks: currentClaude.hooks, enabledPlugins: currentClaude.enabledPlugins }, null, 4)}\n`,
  )
  expect(inspectHerdrHooks({ homeDir: dir.path })[0]?.state).toBe('installed')

  // Simulate outdated Vela hook command and stale Vela event -> detected as outdated and upgraded.
  const staleClaude = JSON.parse(readFileSync(claudePath, 'utf8')) as {
    hooks: Record<string, unknown[]>
  }
  staleClaude.hooks.Stop = [
    {
      hooks: [
        {
          type: 'command',
          command: '/bin/sh -c "old-cmd # vela-herdr-hook"',
          timeout: 5,
        },
      ],
    },
  ]
  staleClaude.hooks.LegacyEvent = [
    {
      hooks: [
        {
          type: 'command',
          command: '/bin/sh -c "legacy # vela-herdr-hook"',
          timeout: 5,
        },
      ],
    },
  ]
  writeFileSync(claudePath, `${JSON.stringify(staleClaude, null, 2)}\n`)
  expect(inspectHerdrHooks({ homeDir: dir.path })[0]?.state).toBe('outdated')

  const upgraded = applyHerdrHookTarget('claude', 'update', {
    homeDir: dir.path,
  })
  expect(upgraded.ok).toBe(true)
  expect(upgraded.status.state).toBe('installed')
  const afterUpgrade = JSON.parse(readFileSync(claudePath, 'utf8')) as {
    hooks: Record<string, unknown[]>
  }
  expect(afterUpgrade.hooks.LegacyEvent).toBeUndefined()
  expect(afterUpgrade.hooks.PreToolUse).toHaveLength(1)

  // Install Codex as well, then run CLI `hooksSetup({ remove: true })`.
  expect(
    applyHerdrHookTarget('codex', 'install', { homeDir: dir.path }).ok,
  ).toBe(true)
  expect(
    planHerdrHooksRemoval({ homeDir: dir.path }).every((p) => p.changed),
  ).toBe(true)

  const out: string[] = []
  const removeCode = await hooksSetup({
    homeDir: dir.path,
    interactive: false,
    yes: true,
    remove: true,
    write: (text) => out.push(text),
  })
  expect(removeCode).toBe(0)
  expect(out.join('')).toContain('Proposed Herdr telemetry hook removals')

  // All non-Vela hooks and settings survive; all Vela hooks are gone.
  const cleanedClaude = JSON.parse(readFileSync(claudePath, 'utf8')) as {
    enabledPlugins: Record<string, boolean>
    hooks: Record<string, unknown[]>
  }
  expect(cleanedClaude.enabledPlugins).toEqual({
    'open-artifacts@open-artifacts': true,
  })
  expect(Object.keys(cleanedClaude.hooks)).toEqual(['PreToolUse'])
  const cleanedCodex = JSON.parse(readFileSync(codexPath, 'utf8')) as Record<
    string,
    unknown
  >
  expect(cleanedCodex.hooks).toBeUndefined()
  expect(
    inspectHerdrHooks({ homeDir: dir.path }).every((s) => s.state === 'absent'),
  ).toBe(true)

  // Symlinked target file is refused cleanly without touching symlink target.
  const outsideFile = join(dir.path, 'outside.json')
  writeFileSync(outsideFile, '{"keep":true}\n')
  const symCodex = join(dir.path, 'codex-link.json')
  symlinkSync(outsideFile, symCodex)
  const symRes = applyHerdrHookTarget('codex', 'install', {
    homeDir: dir.path,
    codexHooksPath: symCodex,
  })
  expect(symRes.ok).toBe(false)
  expect(symRes.status.state).toBe('invalid_json')
  expect(readFileSync(outsideFile, 'utf8')).toBe('{"keep":true}\n')
})
