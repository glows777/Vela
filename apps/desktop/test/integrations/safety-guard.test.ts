import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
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
import { pathToFileURL } from 'node:url'
import { importExtension } from '../../../../packages/vela/src/driver/config/extensions.ts'
import {
  inspectSafetyGuards,
  manageSafetyGuard,
  type SafetyGuardOptions,
} from '../../src/main/integrations/safety-guard.ts'
import { evaluateSafetyGuardCommand } from '../../src/main/integrations/safety-guard-rules.ts'
import {
  SAFETY_GUARD_MJS_HEADER,
  SAFETY_GUARD_SENTINEL,
  SAFETY_GUARD_TS_HEADER,
} from '../../src/main/integrations/safety-guard-script.ts'
import { IntegrationsService } from '../../src/main/integrations/service.ts'

const tempHomes: string[] = []

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vela-safety-guard-'))
  tempHomes.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempHomes.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function posixOptions(
  home: string,
  extra?: Partial<SafetyGuardOptions>,
): SafetyGuardOptions {
  return {
    home,
    env: { HOME: home },
    platform: 'darwin',
    ...extra,
  }
}

function createEngineDirs(home: string) {
  for (const rel of [
    ['.claude'],
    ['.codex'],
    ['.gemini', 'config'],
    ['.vela', 'extensions'],
    ['.pi', 'agent', 'extensions'],
  ]) {
    mkdirSync(join(home, ...rel), { recursive: true })
  }
  return {
    claudePath: join(home, '.claude', 'settings.json'),
    codexPath: join(home, '.codex', 'hooks.json'),
    agyPath: join(home, '.gemini', 'config', 'hooks.json'),
    velaExtPath: join(home, '.vela', 'extensions', 'vela-safety-guard.ts'),
    piExtPath: join(home, '.pi', 'agent', 'extensions', 'vela-safety-guard.ts'),
  }
}

function installWithLaunchdRuntime(home: string) {
  const installed = manageSafetyGuard('all', 'install', posixOptions(home))
  expect(installed.ok).toBe(true)
  const bunBinDir = join(home, '.bun', 'bin')
  mkdirSync(bunBinDir, { recursive: true })
  symlinkSync(process.execPath, join(bunBinDir, 'bun'))
  return {
    installed,
    launchdEnv: { HOME: home, PATH: '/usr/bin:/bin' },
    wrapper: installed.snapshot.wrapperPath,
  }
}

describe('safety-guard-rules: evaluateSafetyGuardCommand', () => {
  const blockedHostCommands = [
    'kill $PPID',
    'kill -9 $PPID',
    `kill -TERM \${PPID}`,
    'kill -9 -$PPID',
    'kill -9 "$PPID"',
    '/bin/kill -9 $PPID',
    'sudo kill -9 $PPID',
    'env FOO=1 builtin kill $PPID',
    'pkill herdr-core',
    'pkill -9 -f herdr-core',
    'pkill -f "herdr-core"',
    'killall herdr-core',
    'killall -9 herdr-core',
    'pkill herdr',
    'ps -o ppid= -p $$ | xargs kill',
    "ps -o ppid= -p $$ | awk '{print $1}' | xargs kill -9",
    'kill -9 $(ps -o ppid= -p $$)',
    'pgrep -f herdr-core | xargs kill -9',
    "ps aux | grep herdr-core | awk '{print $2}' | xargs kill",
    'kill $(pgrep -f herdr-core)',
    'echo ok && kill -9 $PPID',
    "sh -c 'kill -9 $PPID'",
    'bash -lc "pkill -f herdr-core"',
  ]

  test('blocks all host-process-protection violations', () => {
    for (const cmd of blockedHostCommands) {
      const decision = evaluateSafetyGuardCommand(cmd)
      expect(decision.action, cmd).toBe('block')
      if (decision.action === 'block') {
        expect(decision.ruleId, cmd).toBe('host-process-protection')
        expect(decision.reason.length, cmd).toBeGreaterThan(10)
      }
    }
  })

  const blockedGitCommands = [
    'git add -A',
    'git add --all',
    'git add -Av',
    'git add .',
    'git add ./',
    'git add -- .',
    'git add :/',
    'git -C /tmp/repo add -A',
    'git -C /tmp/repo add .',
    'git -c user.name=test add --all',
    'GIT_DIR=.git git add .',
    'git commit -a -m "msg"',
    'git commit -am "msg"',
    'git commit --all -m "msg"',
    'git commit -sa -m "msg"',
    'git commit -S -a -m "msg"',
    'git -C /tmp/repo commit -am "msg"',
    'git add .env',
    'git add .env.local',
    'git add .env.production',
    'git add apps/desktop/.env',
    'git add ./.env.secret',
    'git add .env*',
    'git add -f .env',
    'git add -- .env',
    'git stage -A',
    'git stage .env.local',
    'git status && git add -A',
    'sh -c "git add .env"',
  ]

  test('blocks all blanket-git-and-secrets violations', () => {
    for (const cmd of blockedGitCommands) {
      const decision = evaluateSafetyGuardCommand(cmd)
      expect(decision.action, cmd).toBe('block')
      if (decision.action === 'block') {
        expect(decision.ruleId, cmd).toBe('blanket-git-and-secrets')
        expect(decision.reason.length, cmd).toBeGreaterThan(10)
      }
    }
  })

  const allowedCommands = [
    'echo "herdr-core"',
    'echo "$PPID"',
    `printf '%s\\n' "kill -9 $PPID"`,
    'gh issue create --title "Protect herdr-core" --body "Never run kill -9 \\$PPID or pkill herdr-core or git add -A"',
    'grep -rn "herdr-core" apps/desktop/',
    'rg "herdr-core" src/',
    'ps -o ppid= -p $$',
    'pgrep -fl herdr-core',
    'kill -9 12345',
    'pkill -f vite',
    'command -v herdr-core',
    "kill '$PPID'",
    'git add src/foo.ts',
    'git add ./src/foo.ts apps/desktop/README.md',
    'git -C /tmp/repo add src/bar.ts',
    'git add .env.example',
    'git add .env.sample',
    'git add .env.template',
    'git add .env.schema',
    'git add config/.env.example',
    'git add src/env.ts',
    'git commit -m "avoid git add -A and .env"',
    'git commit -m"add feature"',
    'git commit --amend -m "fix"',
    'git commit -C HEAD',
    'git status .env',
    'git diff .env',
    'cat .env.local',
    'echo "git add ."',
    'git add -u',
    "cat <<'EOF'\ngit add -A\nkill -9 $PPID\nEOF",
    "cat <<'EOF'\n$(git add -A)\nEOF",
    'cat <<EOF\ngit add -A\nEOF',
    "cat <<-'EOF'\n\tgit add -A\n\tEOF",
    'gh pr create --body "$(cat <<\'EOF\'\nNever run git add -A or kill -9 $PPID\nEOF\n)"',
  ]

  test('never false-positives on safe, quoted, or heredoc-body commands', () => {
    for (const cmd of allowedCommands) {
      expect(evaluateSafetyGuardCommand(cmd), cmd).toEqual({ action: 'allow' })
    }
  })

  test('still blocks unquoted heredoc command substitutions and real commands after a heredoc closes', () => {
    const subInUnquoted = evaluateSafetyGuardCommand(
      'cat <<EOF\n$(git add -A)\nEOF',
    )
    expect(subInUnquoted.action).toBe('block')
    if (subInUnquoted.action === 'block') {
      expect(subInUnquoted.ruleId).toBe('blanket-git-and-secrets')
    }

    const afterHeredoc = evaluateSafetyGuardCommand(
      "cat <<-'EOF'\n\tsafe docs\n\tEOF\ngit add .env.local",
    )
    expect(afterHeredoc.action).toBe('block')
    if (afterHeredoc.action === 'block') {
      expect(afterHeredoc.ruleId).toBe('blanket-git-and-secrets')
    }
  })
})

describe('safety-guard: coexisting 5-engine manager', () => {
  test('installs, updates, and removes across all 5 engines while preserving 100% of existing user config and never touching ~/.agents/', () => {
    const home = makeTempHome()
    const opts = posixOptions(home)

    // Pre-populate realistic existing user configs across all 5 engines.
    const { claudePath, codexPath, agyPath } = createEngineDirs(home)
    const velaSibling = join(home, '.vela', 'extensions', 'my-vela-ext.ts')
    const piSibling = join(home, '.pi', 'agent', 'extensions', 'my-pi-ext.ts')

    const existingUserClaudeHook = {
      matcher: 'Bash',
      hooks: [
        {
          type: 'command',
          command: 'node /opt/user/bash-guard.mjs',
          timeout: 5,
        },
      ],
    }
    const existingHerdrSessionStart = {
      hooks: [
        {
          type: 'command',
          command: '/bin/sh -c "hc label ... # vela-herdr-hook"',
          timeout: 5,
        },
      ],
    }
    writeFileSync(
      claudePath,
      `${JSON.stringify(
        {
          model: 'claude-opus-4-6',
          env: { USER_FLAG: '1' },
          hooks: {
            SessionStart: [existingHerdrSessionStart],
            PreToolUse: [existingUserClaudeHook],
          },
        },
        null,
        2,
      )}\n`,
    )

    const existingUserCodexHook = {
      matcher: 'Bash',
      hooks: [
        {
          type: 'command',
          command: '/usr/local/bin/custom-codex-guard.sh',
          timeout: 5,
        },
      ],
    }
    writeFileSync(
      codexPath,
      `${JSON.stringify(
        {
          extraSetting: true,
          hooks: {
            PreToolUse: [existingUserCodexHook],
            Stop: [existingHerdrSessionStart],
          },
        },
        null,
        2,
      )}\n`,
    )

    const existingUserAgyHook = {
      PostToolUse: [
        {
          matcher: 'run_command',
          hooks: [{ type: 'command', command: './lint.sh', timeout: 10 }],
        },
      ],
    }
    writeFileSync(
      agyPath,
      `${JSON.stringify({ 'user-lint-guard': existingUserAgyHook }, null, 2)}\n`,
    )
    writeFileSync(velaSibling, 'export default function customVela() {}\n')
    writeFileSync(piSibling, 'export default function customPi() {}\n')

    // 1. Initial read-only inspect: all 5 engines absent, zero ~/.agents/ created.
    const initial = inspectSafetyGuards(opts)
    expect(initial.engines.map((e) => [e.id, e.state])).toEqual([
      ['claude', 'absent'],
      ['codex', 'absent'],
      ['agy', 'absent'],
      ['vela', 'absent'],
      ['pi', 'absent'],
    ])
    expect(initial.hasOutdatedManaged).toBe(false)
    expect(initial.customGuardCount).toBe(0)
    expect(existsSync(join(home, '.agents'))).toBe(false)

    // 2. Install across all 5 engines.
    const installed = manageSafetyGuard('all', 'install', opts)
    expect(installed.ok).toBe(true)
    expect(installed.snapshot.engines.map((e) => [e.id, e.state])).toEqual([
      ['claude', 'installed'],
      ['codex', 'installed'],
      ['agy', 'installed'],
      ['vela', 'installed'],
      ['pi', 'installed'],
    ])
    expect(existsSync(installed.snapshot.scriptPath)).toBe(true)
    expect(existsSync(installed.snapshot.wrapperPath)).toBe(true)
    expect(existsSync(join(home, '.agents'))).toBe(false)

    // Verify coexistence in Claude, Codex, AGY, Vela, and Pi.
    const savedClaude = JSON.parse(readFileSync(claudePath, 'utf8'))
    expect(savedClaude.model).toBe('claude-opus-4-6')
    expect(savedClaude.env).toEqual({ USER_FLAG: '1' })
    expect(savedClaude.hooks.SessionStart).toEqual([existingHerdrSessionStart])
    expect(savedClaude.hooks.PreToolUse).toHaveLength(2)
    expect(savedClaude.hooks.PreToolUse[0]).toEqual(existingUserClaudeHook)
    expect(savedClaude.hooks.PreToolUse[1].hooks[0].command).toContain(
      SAFETY_GUARD_SENTINEL,
    )

    const savedCodex = JSON.parse(readFileSync(codexPath, 'utf8'))
    expect(savedCodex.extraSetting).toBe(true)
    expect(savedCodex.hooks.Stop).toEqual([existingHerdrSessionStart])
    expect(savedCodex.hooks.PreToolUse).toHaveLength(2)
    expect(savedCodex.hooks.PreToolUse[0]).toEqual(existingUserCodexHook)
    expect(savedCodex.hooks.PreToolUse[1].hooks[0].command).toContain(
      SAFETY_GUARD_SENTINEL,
    )

    const savedAgy = JSON.parse(readFileSync(agyPath, 'utf8'))
    expect(savedAgy['user-lint-guard']).toEqual(existingUserAgyHook)
    expect(savedAgy[SAFETY_GUARD_SENTINEL].PreToolUse[0].matcher).toBe(
      'run_command',
    )
    expect(
      savedAgy[SAFETY_GUARD_SENTINEL].PreToolUse[0].hooks[0].command,
    ).toContain('--engine agy')

    expect(readFileSync(velaSibling, 'utf8')).toContain('customVela')
    expect(readFileSync(piSibling, 'utf8')).toContain('customPi')

    // 3. Re-installing is strictly idempotent (zero duplicate hook groups).
    const repeat = manageSafetyGuard('all', 'install', opts)
    expect(repeat.ok).toBe(true)
    expect(
      JSON.parse(readFileSync(claudePath, 'utf8')).hooks.PreToolUse,
    ).toHaveLength(2)
    expect(
      JSON.parse(readFileSync(codexPath, 'utf8')).hooks.PreToolUse,
    ).toHaveLength(2)

    // 4. Outdated detection & surgical update.
    writeFileSync(
      installed.snapshot.scriptPath,
      `#!/usr/bin/env node\n${SAFETY_GUARD_MJS_HEADER}\n// version: 0.0.1\n`,
    )
    const outdated = inspectSafetyGuards(opts)
    expect(outdated.hasOutdatedManaged).toBe(true)
    expect(outdated.engines.every((e) => e.state === 'outdated')).toBe(true)

    const updated = manageSafetyGuard('all', 'update', opts)
    expect(updated.ok).toBe(true)
    expect(updated.snapshot.hasOutdatedManaged).toBe(false)
    expect(updated.snapshot.engines.every((e) => e.state === 'installed')).toBe(
      true,
    )

    // 5. Partial removal removes only Claude's managed hook while keeping runner scripts & user hooks.
    const removeClaude = manageSafetyGuard('claude', 'remove', opts)
    expect(removeClaude.ok).toBe(true)
    expect(
      removeClaude.snapshot.engines.find((e) => e.id === 'claude')?.state,
    ).toBe('absent')
    expect(existsSync(installed.snapshot.scriptPath)).toBe(true)
    const claudeAfterRemove = JSON.parse(readFileSync(claudePath, 'utf8'))
    expect(claudeAfterRemove.hooks.PreToolUse).toEqual([existingUserClaudeHook])
    expect(claudeAfterRemove.hooks.SessionStart).toEqual([
      existingHerdrSessionStart,
    ])

    // 6. Full removal cleans up all 5 engines & managed runner scripts, preserving all user files & custom guards.
    const userCustomGuard = join(home, '.vela', 'guards', 'user-policy.sh')
    writeFileSync(userCustomGuard, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const removedAll = manageSafetyGuard('all', 'remove', opts)
    expect(removedAll.ok).toBe(true)
    expect(removedAll.snapshot.engines.every((e) => e.state === 'absent')).toBe(
      true,
    )
    expect(existsSync(installed.snapshot.scriptPath)).toBe(false)
    expect(existsSync(installed.snapshot.wrapperPath)).toBe(false)
    expect(existsSync(userCustomGuard)).toBe(true)
    expect(
      JSON.parse(readFileSync(codexPath, 'utf8')).hooks.PreToolUse,
    ).toEqual([existingUserCodexHook])
    expect(JSON.parse(readFileSync(agyPath, 'utf8'))).toEqual({
      'user-lint-guard': existingUserAgyHook,
    })
    expect(existsSync(velaSibling)).toBe(true)
    expect(existsSync(piSibling)).toBe(true)
    expect(existsSync(join(home, '.agents'))).toBe(false)
  })

  test('fails closed on invalid JSON, unmanaged extension/AGY files, and symlink attacks', () => {
    const home = makeTempHome()
    const opts = posixOptions(home)
    const { claudePath, codexPath, agyPath, velaExtPath, piExtPath } =
      createEngineDirs(home)

    writeFileSync(claudePath, '{ invalid json')
    writeFileSync(codexPath, '{"hooks": "not-an-object"}\n')
    writeFileSync(
      agyPath,
      `${JSON.stringify({ [SAFETY_GUARD_SENTINEL]: { PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: './my-own.sh' }] }] } })}\n`,
    )
    writeFileSync(
      velaExtPath,
      '// user custom extension without sentinel\nexport default () => {}\n',
    )
    const outsideTarget = join(home, 'outside-target.ts')
    writeFileSync(outsideTarget, `${SAFETY_GUARD_TS_HEADER}\n`)
    symlinkSync(outsideTarget, piExtPath)

    const inspected = inspectSafetyGuards(opts)
    expect(inspected.engines.map((e) => [e.id, e.state])).toEqual([
      ['claude', 'invalid_json'],
      ['codex', 'invalid_json'],
      ['agy', 'unmanaged'],
      ['vela', 'unmanaged'],
      ['pi', 'unmanaged'],
    ])

    for (const id of ['claude', 'codex', 'agy', 'vela', 'pi'] as const) {
      const installRes = manageSafetyGuard(id, 'install', opts)
      expect(installRes.ok, `install ${id}`).toBe(false)
      const removeRes = manageSafetyGuard(id, 'remove', opts)
      expect(removeRes.ok, `remove ${id}`).toBe(false)
    }

    // Verify zero mutation of refused files.
    expect(readFileSync(claudePath, 'utf8')).toBe('{ invalid json')
    expect(readFileSync(velaExtPath, 'utf8')).toContain('user custom extension')
    expect(existsSync(outsideTarget)).toBe(true)
  })

  test('IntegrationsService exposes safetyGuards snapshot, manages guards, and updates outdated entries in updateAll()', async () => {
    const home = makeTempHome()
    const service = new IntegrationsService({
      home,
      env: { HOME: home },
      platform: 'darwin',
    })

    const snapBefore = await service.getSnapshot()
    expect(snapBefore.safetyGuards?.engines).toHaveLength(5)
    expect(
      snapBefore.safetyGuards?.engines.every((e) => e.state === 'absent'),
    ).toBe(true)

    const installed = await service.manageSafetyGuard('pi', 'install')
    expect(installed.ok).toBe(true)
    expect(
      installed.snapshot.safetyGuards?.engines.find((e) => e.id === 'pi')
        ?.state,
    ).toBe('installed')

    // Make Pi extension outdated and verify updateAll() refreshes it.
    const piPath = installed.snapshot.safetyGuards!.engines.find(
      (e) => e.id === 'pi',
    )!.path
    writeFileSync(piPath, `${SAFETY_GUARD_TS_HEADER}\n// version: 0.0.1\n`)
    const updateRes = await service.updateAll()
    expect(updateRes.ok).toBe(true)
    expect(
      updateRes.results.some((r) => r.id === 'safety-guard:pi' && r.ok),
    ).toBe(true)
    expect(
      updateRes.snapshot.safetyGuards?.engines.find((e) => e.id === 'pi')
        ?.state,
    ).toBe('installed')
  })
})

describe('safety-guard L3: real script execution under minimal launchd PATH, custom hooks, and real Vela/Pi extension loading', () => {
  test('executes installed launchd-safe .sh wrapper under PATH=/usr/bin:/bin for Claude, Codex, and AGY stdin payloads', async () => {
    const home = makeTempHome()
    const { installed, launchdEnv, wrapper } = installWithLaunchdRuntime(home)

    // 1. Claude Code blocked command -> exit 2 + actionable stderr.
    const claudeBlocked = spawnSync(wrapper, ['--engine', 'claude'], {
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'git add -A' },
        cwd: home,
        hook_event_name: 'PreToolUse',
      }),
      env: launchdEnv,
      encoding: 'utf8',
    })
    expect(claudeBlocked.status).toBe(2)
    expect(claudeBlocked.stderr).toContain(
      '[vela-safety-guard:blanket-git-and-secrets]',
    )

    // 2. Claude Code allowed command & non-shell tool -> exit 0.
    const claudeAllowed = spawnSync(wrapper, ['--engine', 'claude'], {
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'git add .env.example' },
        cwd: home,
      }),
      env: launchdEnv,
      encoding: 'utf8',
    })
    expect(claudeAllowed.status).toBe(0)
    expect(claudeAllowed.stderr).toBe('')

    const claudeNonShell = spawnSync(wrapper, ['--engine', 'claude'], {
      input: JSON.stringify({
        tool_name: 'Read',
        tool_input: { file_path: '.env' },
        cwd: home,
      }),
      env: launchdEnv,
      encoding: 'utf8',
    })
    expect(claudeNonShell.status).toBe(0)

    // 3. Codex CLI blocked & allowed payloads.
    const codexBlocked = spawnSync(wrapper, ['--engine', 'codex'], {
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'pkill -9 -f herdr-core' },
        cwd: home,
      }),
      env: launchdEnv,
      encoding: 'utf8',
    })
    expect(codexBlocked.status).toBe(2)
    expect(codexBlocked.stderr).toContain(
      '[vela-safety-guard:host-process-protection]',
    )

    const codexAllowed = spawnSync(wrapper, ['--engine', 'codex'], {
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'echo "herdr-core"' },
        cwd: home,
      }),
      env: launchdEnv,
      encoding: 'utf8',
    })
    expect(codexAllowed.status).toBe(0)

    // 4. Antigravity (AGY) PreToolUse JSON protocol -> exit 0 + strict JSON decision.
    const agyBlocked = spawnSync(wrapper, ['--engine', 'agy'], {
      input: JSON.stringify({
        toolCall: {
          id: 'call_1',
          name: 'run_command',
          args: { CommandLine: 'git -C /tmp/repo commit -am "bulk"' },
        },
        hookEventName: 'PreToolUse',
        cwd: home,
      }),
      env: launchdEnv,
      encoding: 'utf8',
    })
    expect(agyBlocked.status).toBe(0)
    const agyBlockedDoc = JSON.parse(agyBlocked.stdout.trim())
    expect(agyBlockedDoc.decision).toBe('deny')
    expect(agyBlockedDoc.reason).toContain(
      '[vela-safety-guard:blanket-git-and-secrets]',
    )

    const agyAllowed = spawnSync(wrapper, ['--engine', 'agy'], {
      input: JSON.stringify({
        toolCall: {
          id: 'call_2',
          name: 'run_command',
          args: { CommandLine: 'git add src/index.ts' },
        },
        hookEventName: 'PreToolUse',
        cwd: home,
      }),
      env: launchdEnv,
      encoding: 'utf8',
    })
    expect(agyAllowed.status).toBe(0)
    expect(JSON.parse(agyAllowed.stdout.trim())).toEqual({ decision: 'allow' })

    // 5. Generated .mjs rule evaluator stays in 100% parity with TypeScript evaluator.
    const mod = (await import(
      pathToFileURL(installed.snapshot.scriptPath).href
    )) as {
      evaluateSafetyGuardCommand: (cmd: string) => {
        action: string
        ruleId?: string
      }
    }
    const paritySamples = [
      'kill -9 $PPID',
      'pkill herdr-core',
      'ps -o ppid= -p $$ | xargs kill',
      'git add -A',
      'git -C /tmp/repo add .env.production',
      'git add .env.template',
      'git commit -m"add feature"',
      'gh issue create --body "herdr-core git add -A"',
      "cat <<'EOF'\ngit add -A\nEOF",
      'cat <<EOF\n$(git add -A)\nEOF',
      "cat <<'EOF'\ndocs\nEOF\nkill -9 $PPID",
    ]
    for (const cmd of paritySamples) {
      const tsRes = evaluateSafetyGuardCommand(cmd)
      const mjsRes = mod.evaluateSafetyGuardCommand(cmd)
      expect(mjsRes.action, cmd).toBe(tsRes.action)
      if (tsRes.action === 'block') {
        expect(mjsRes.ruleId, cmd).toBe(tsRes.ruleId)
      }
    }

    // 6. Fail-closed verification when neither bun nor node can be located.
    const emptyHome = makeTempHome()
    const hasGlobalRuntime = [
      '/opt/homebrew/bin/bun',
      '/usr/local/bin/bun',
      '/opt/homebrew/bin/node',
      '/usr/local/bin/node',
      '/usr/bin/node',
    ].some((candidate) => existsSync(candidate))
    const missingRuntimeWrapper = hasGlobalRuntime
      ? join(emptyHome, 'vela-safety-guard-no-runtime.sh')
      : wrapper
    if (hasGlobalRuntime) {
      const isolatedSh = readFileSync(wrapper, 'utf8')
        .replaceAll('/opt/homebrew/bin/', `${emptyHome}/missing/`)
        .replaceAll('/usr/local/bin/', `${emptyHome}/missing/`)
        .replaceAll('/usr/bin/node', `${emptyHome}/missing/node`)
      writeFileSync(missingRuntimeWrapper, isolatedSh, { mode: 0o755 })
    }
    const noRuntimeEnv = { HOME: emptyHome, PATH: '/usr/bin:/bin' }
    const claudeNoRuntime = spawnSync(
      missingRuntimeWrapper,
      ['--engine', 'claude'],
      {
        input: JSON.stringify({
          tool_name: 'Bash',
          tool_input: { command: 'git add -A' },
        }),
        env: noRuntimeEnv,
        encoding: 'utf8',
      },
    )
    expect(claudeNoRuntime.status).toBe(2)
    expect(claudeNoRuntime.stderr).toContain(
      '[vela-safety-guard:runtime-missing]',
    )

    const agyNoRuntime = spawnSync(missingRuntimeWrapper, ['--engine', 'agy'], {
      input: JSON.stringify({
        toolCall: {
          id: 'c_no_rt',
          name: 'run_command',
          args: { CommandLine: 'git add -A' },
        },
      }),
      env: noRuntimeEnv,
      encoding: 'utf8',
    })
    expect(agyNoRuntime.status).toBe(0)
    const agyNoRuntimeDoc = JSON.parse(agyNoRuntime.stdout.trim())
    expect(agyNoRuntimeDoc.decision).toBe('deny')
    expect(agyNoRuntimeDoc.reason).toContain(
      '[vela-safety-guard:runtime-missing]',
    )
  })

  test('discovers and executes custom ~/.vela/guards/ and repo .vela/guards/ up to .git boundary, skips symlinks, and enforces bounded timeout', async () => {
    const home = makeTempHome()
    const { installed, launchdEnv, wrapper } = installWithLaunchdRuntime(home)

    // Directory layout:
    // <home>/workspace/.vela/guards/above-git.sh        (MUST NOT RUN: outside .git)
    // <home>/workspace/repo/.git                        (repo boundary)
    // <home>/workspace/repo/.vela/guards/repo-guard.mjs (MUST RUN)
    // <home>/workspace/repo/.vela/guards/link.sh        (symlink -> MUST BE SKIPPED)
    // <home>/workspace/repo/packages/app                (cwd)
    const workspaceDir = join(home, 'workspace')
    const repoDir = join(workspaceDir, 'repo')
    const nestedCwd = join(repoDir, 'packages', 'app')
    mkdirSync(join(workspaceDir, '.vela', 'guards'), { recursive: true })
    mkdirSync(join(repoDir, '.git'), { recursive: true })
    mkdirSync(join(repoDir, '.vela', 'guards'), { recursive: true })
    mkdirSync(nestedCwd, { recursive: true })

    // Global custom guard (~/.vela/guards/global-prod.sh)
    const globalGuard = join(home, '.vela', 'guards', 'global-prod.sh')
    writeFileSync(
      globalGuard,
      '#!/bin/sh\ninput=$(cat)\ncase "$input" in *"deploy --prod"*) printf "Production deploys require CI.\\n" >&2; exit 2 ;; esac\nexit 0\n',
      { mode: 0o755 },
    )

    // Repo custom guard (<repo>/.vela/guards/repo-drop.mjs)
    const repoGuard = join(repoDir, '.vela', 'guards', 'repo-drop.mjs')
    writeFileSync(
      repoGuard,
      `import { readFileSync } from 'node:fs'\nconst { command } = JSON.parse(readFileSync(0, 'utf8'))\nif (command.includes('DROP TABLE')) {\n  process.stdout.write(JSON.stringify({ action: 'block', ruleId: 'no-drop-table', reason: 'DROP TABLE is blocked by repo guard.' }))\n}\n`,
    )

    // Guard above .git boundary (must be ignored).
    const aboveGitGuard = join(workspaceDir, '.vela', 'guards', 'above-git.sh')
    writeFileSync(
      aboveGitGuard,
      '#!/bin/sh\necho "should not execute" >&2\nexit 2\n',
      {
        mode: 0o755,
      },
    )

    // Symlinked guard inside repo .vela/guards/ (must be ignored).
    const symlinkTarget = join(home, 'evil-guard.sh')
    writeFileSync(
      symlinkTarget,
      '#!/bin/sh\necho "symlink should not execute" >&2\nexit 2\n',
      {
        mode: 0o755,
      },
    )
    symlinkSync(symlinkTarget, join(repoDir, '.vela', 'guards', 'link.sh'))

    // Read-only inspect reports exact custom guard count (global + repo, excluding managed, above-.git, and symlinks).
    const snap = inspectSafetyGuards(posixOptions(home, { cwd: nestedCwd }))
    expect(snap.customGuardCount).toBe(2)
    expect(snap.customGuardPaths).toEqual([globalGuard, repoGuard])

    // Global custom guard blocks `deploy --prod`.
    const globalHit = spawnSync(wrapper, ['--engine', 'claude'], {
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'npm run deploy --prod' },
        cwd: nestedCwd,
      }),
      env: launchdEnv,
      encoding: 'utf8',
    })
    expect(globalHit.status).toBe(2)
    expect(globalHit.stderr).toContain('Production deploys require CI.')

    // Repo custom guard blocks `DROP TABLE` from nested subdirectory via AGY JSON.
    const repoHit = spawnSync(wrapper, ['--engine', 'agy'], {
      input: JSON.stringify({
        toolCall: {
          id: 'c3',
          name: 'run_command',
          args: { CommandLine: 'psql -c "DROP TABLE users"' },
        },
        cwd: nestedCwd,
      }),
      env: launchdEnv,
      encoding: 'utf8',
    })
    expect(repoHit.status).toBe(0)
    const repoHitDoc = JSON.parse(repoHit.stdout.trim())
    expect(repoHitDoc.decision).toBe('deny')
    expect(repoHitDoc.reason).toContain('no-drop-table')

    // Safe command passes both guards (proving above-git.sh and link.sh did NOT run).
    const safeRun = spawnSync(wrapper, ['--engine', 'claude'], {
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'echo safe' },
        cwd: nestedCwd,
      }),
      env: launchdEnv,
      encoding: 'utf8',
    })
    expect(safeRun.status).toBe(0)

    // Bounded timeout fail-loudly test using a deliberately slow custom guard.
    const slowGuard = join(repoDir, '.vela', 'guards', 'zz-slow.sh')
    writeFileSync(slowGuard, '#!/bin/sh\nexec sleep 10\n', { mode: 0o755 })
    chmodSync(slowGuard, 0o755)
    const mod = (await import(
      pathToFileURL(installed.snapshot.scriptPath).href
    )) as {
      evaluateSafetyGuard: (input: {
        command: string
        cwd: string
        homeDir: string
        velaDir: string
        timeoutMs: number
      }) => { action: string; ruleId?: string; reason?: string }
    }
    const timeoutDecision = mod.evaluateSafetyGuard({
      command: 'echo slow-check',
      cwd: nestedCwd,
      homeDir: home,
      velaDir: join(home, '.vela'),
      timeoutMs: 250,
    })
    expect(timeoutDecision.action).toBe('block')
    expect(timeoutDecision.ruleId).toBe('custom-guard-timeout')
    expect(timeoutDecision.reason).toContain('timed out after 250ms')
  })

  test('loads generated Vela and Pi TypeScript extensions via real loaders and intercepts tool_call events', async () => {
    const home = makeTempHome()
    const opts = posixOptions(home)
    const installed = manageSafetyGuard('all', 'install', opts)
    expect(installed.ok).toBe(true)

    const velaExtPath = installed.snapshot.engines.find(
      (e) => e.id === 'vela',
    )!.path
    const piExtPath = installed.snapshot.engines.find(
      (e) => e.id === 'pi',
    )!.path

    // 1. Load Vela extension using Vela's real jiti-backed `importExtension()`.
    const velaExtension = await importExtension(
      velaExtPath,
      'vela-safety-guard',
    )
    let velaToolCallHandler:
      | ((
          event: { toolName: string; input: Record<string, unknown> },
          ctx?: { cwd?: string },
        ) => Promise<{ block?: boolean; reason?: string } | undefined>)
      | undefined
    velaExtension({
      cwd: home,
      on(event: string, handler: unknown) {
        if (event === 'tool_call') {
          velaToolCallHandler = handler as typeof velaToolCallHandler
        }
      },
    } as never)
    expect(velaToolCallHandler).toBeDefined()

    const velaBlock = await velaToolCallHandler!(
      { toolName: 'bash', input: { command: 'kill -9 $PPID' } },
      { cwd: home },
    )
    expect(velaBlock?.block).toBe(true)
    expect(velaBlock?.reason).toContain('host-process-protection')

    const velaAllow = await velaToolCallHandler!(
      { toolName: 'bash', input: { command: 'git add .env.sample' } },
      { cwd: home },
    )
    expect(velaAllow).toBeUndefined()

    const velaNonShell = await velaToolCallHandler!(
      { toolName: 'read', input: { path: '.env' } },
      { cwd: home },
    )
    expect(velaNonShell).toBeUndefined()

    // 2. Load Pi extension directly as a TS ESM module and verify tool_call interception.
    const piMod = (await import(pathToFileURL(piExtPath).href)) as {
      default: (api: {
        cwd?: string
        on: (
          event: string,
          handler: (
            event: { toolName: string; input: Record<string, unknown> },
            ctx?: { cwd?: string },
          ) => Promise<{ block?: boolean; reason?: string } | undefined>,
        ) => void
      }) => void
    }
    let piHandler:
      | ((
          event: { toolName: string; input: Record<string, unknown> },
          ctx?: { cwd?: string },
        ) => Promise<{ block?: boolean; reason?: string } | undefined>)
      | undefined
    piMod.default({
      cwd: home,
      on(event, handler) {
        if (event === 'tool_call') piHandler = handler
      },
    })
    expect(piHandler).toBeDefined()

    const piBlock = await piHandler!(
      { toolName: 'bash', input: { command: 'git add .env.local' } },
      { cwd: home },
    )
    expect(piBlock?.block).toBe(true)
    expect(piBlock?.reason).toContain('blanket-git-and-secrets')

    const piAllow = await piHandler!(
      { toolName: 'bash', input: { command: 'git add src/app.ts' } },
      { cwd: home },
    )
    expect(piAllow).toBeUndefined()
  })
})
