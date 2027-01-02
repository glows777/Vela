import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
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
  trustSafetyGuardRepo,
  untrustSafetyGuardRepo,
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

const BLOCKED_HOST_COMMANDS: readonly string[] = [
  'kill $PPID',
  'kill -9 $PPID',
  `kill -TERM \${PPID}`,
  `kill -9 "\${PPID:-0}"`,
  'kill -9 -$PPID',
  'kill -9 "$PPID"',
  'kill 2>&1 -9 $PPID',
  '2>/dev/null kill -9 $PPID',
  '{ kill -9 $PPID; }',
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
  'ps -o ppid= -p $$ 2>&1 | xargs kill -9',
  "ps -o ppid= -p $$ | awk '{print $1}' | xargs kill -9",
  'kill -9 $(ps -o ppid= -p $$)',
  'echo $PPID | xargs kill -9',
  'pgrep -f herdr-core | xargs kill -9',
  'pgrep -f herdr-core 2>&1 | xargs kill -9',
  "ps aux | grep herdr-core | awk '{print $2}' | xargs kill",
  'kill $(pgrep -f herdr-core)',
  'echo ok && kill -9 $PPID',
  "sh -c 'kill -9 $PPID'",
  'sh -c -- "kill -9 $PPID"',
  'bash -o pipefail -c "kill -9 $PPID"',
  'bash -euo pipefail -c "pkill herdr-core"',
  'bash -lc "pkill -f herdr-core"',
  "cat <<'EOF'\ndocs\nEOF\nkill -9 $PPID",
]

const BLOCKED_GIT_COMMANDS: readonly string[] = [
  'git add -A',
  'git add --all',
  'git add --all=true',
  'git add -Av',
  'git add .',
  'git add ./',
  'git add ././',
  'git add -- .',
  'git add :/',
  'git add 2>&1 -A',
  'git add &>/dev/null .env',
  '>/dev/null git add -A',
  '{ git add -A; }',
  'git -C /tmp/repo add -A',
  'git -C /tmp/repo add .',
  'git -c user.name=test add --all',
  'GIT_DIR=.git git add .',
  'git commit -a -m "msg"',
  'git commit -am "msg"',
  'git commit 2>&1 -am "msg"',
  'git commit --all -m "msg"',
  'git commit --all=true -m "msg"',
  'git commit -sa -m "msg"',
  'git commit -S -a -m "msg"',
  'git -C /tmp/repo commit -am "msg"',
  'git add .env',
  'git add .envrc',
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
  'bash -o pipefail -c "git add -A"',
  'cat <<EOF\n$(git add -A)\nEOF',
  "cat <<-'EOF'\n\tsafe docs\n\tEOF\ngit add .env.local",
]

const ALLOWED_COMMANDS: readonly string[] = [
  'echo "herdr-core"',
  'echo "$PPID"',
  'echo "2>&1"',
  'echo "{ git add -A; }"',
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
  'git add 2>&1 src/foo.ts',
  'git add --all=false src/foo.ts',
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

describe('safety-guard-rules: full TS and generated MJS rule matrix', () => {
  test('enforces all blocked/allowed rules with 100% parity between TS and generated .mjs runner', async () => {
    const home = makeTempHome()
    const installed = manageSafetyGuard('vela', 'install', posixOptions(home))
    expect(installed.ok).toBe(true)
    const mod = (await import(
      pathToFileURL(installed.snapshot.scriptPath).href
    )) as {
      evaluateSafetyGuardCommand: (cmd: string) => {
        action: string
        ruleId?: string
        reason?: string
      }
    }

    for (const cmd of BLOCKED_HOST_COMMANDS) {
      const tsRes = evaluateSafetyGuardCommand(cmd)
      const mjsRes = mod.evaluateSafetyGuardCommand(cmd)
      expect(tsRes.action, `ts host: ${cmd}`).toBe('block')
      expect(mjsRes.action, `mjs host: ${cmd}`).toBe('block')
      if (tsRes.action === 'block') {
        expect(tsRes.ruleId, cmd).toBe('host-process-protection')
        expect(mjsRes.ruleId, cmd).toBe('host-process-protection')
      }
    }

    for (const cmd of BLOCKED_GIT_COMMANDS) {
      const tsRes = evaluateSafetyGuardCommand(cmd)
      const mjsRes = mod.evaluateSafetyGuardCommand(cmd)
      expect(tsRes.action, `ts git: ${cmd}`).toBe('block')
      expect(mjsRes.action, `mjs git: ${cmd}`).toBe('block')
      if (tsRes.action === 'block') {
        expect(tsRes.ruleId, cmd).toBe('blanket-git-and-secrets')
        expect(mjsRes.ruleId, cmd).toBe('blanket-git-and-secrets')
      }
    }

    for (const cmd of ALLOWED_COMMANDS) {
      expect(evaluateSafetyGuardCommand(cmd), `ts allow: ${cmd}`).toEqual({
        action: 'allow',
      })
      expect(mod.evaluateSafetyGuardCommand(cmd), `mjs allow: ${cmd}`).toEqual({
        action: 'allow',
      })
    }
  })
})

describe('safety-guard: coexisting 5-engine manager', () => {
  test('installs, updates, and removes across all 5 engines while preserving user config, AGY enabled=false, and never touching ~/.agents/', () => {
    const home = makeTempHome()
    const opts = posixOptions(home)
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

    const initial = inspectSafetyGuards(opts)
    expect(initial.engines.map((e) => [e.id, e.state])).toEqual([
      ['claude', 'absent'],
      ['codex', 'absent'],
      ['agy', 'absent'],
      ['vela', 'absent'],
      ['pi', 'absent'],
    ])
    expect(existsSync(join(home, '.agents'))).toBe(false)

    const installed = manageSafetyGuard('all', 'install', opts)
    expect(installed.ok).toBe(true)
    expect(
      installed.snapshot.engines.every((e) => e.state === 'installed'),
    ).toBe(true)
    expect(existsSync(join(home, '.agents'))).toBe(false)

    // Verify coexistence across all 5 engines.
    const savedClaude = JSON.parse(readFileSync(claudePath, 'utf8'))
    expect(savedClaude.model).toBe('claude-opus-4-6')
    expect(savedClaude.hooks.SessionStart).toEqual([existingHerdrSessionStart])
    expect(savedClaude.hooks.PreToolUse).toHaveLength(2)
    expect(savedClaude.hooks.PreToolUse[0]).toEqual(existingUserClaudeHook)

    const savedCodex = JSON.parse(readFileSync(codexPath, 'utf8'))
    expect(savedCodex.extraSetting).toBe(true)
    expect(savedCodex.hooks.PreToolUse).toHaveLength(2)
    expect(savedCodex.hooks.PreToolUse[0]).toEqual(existingUserCodexHook)

    // Verify AGY `"enabled": false` user override is respected and preserved across update.
    const agyDoc = JSON.parse(readFileSync(agyPath, 'utf8'))
    agyDoc[SAFETY_GUARD_SENTINEL].enabled = false
    writeFileSync(agyPath, `${JSON.stringify(agyDoc, null, 2)}\n`)
    expect(
      inspectSafetyGuards(opts).engines.find((e) => e.id === 'agy')?.state,
    ).toBe('installed')

    // Simulate outdated runner script -> update preserves AGY enabled: false!
    writeFileSync(
      installed.snapshot.scriptPath,
      `#!/usr/bin/env node\n${SAFETY_GUARD_MJS_HEADER}\n// version: 0.0.1\n`,
    )
    expect(inspectSafetyGuards(opts).hasOutdatedManaged).toBe(true)
    const updated = manageSafetyGuard('all', 'update', opts)
    expect(updated.ok).toBe(true)
    expect(updated.snapshot.hasOutdatedManaged).toBe(false)
    expect(
      JSON.parse(readFileSync(agyPath, 'utf8'))[SAFETY_GUARD_SENTINEL].enabled,
    ).toBe(false)

    // Partial & full removal preserve user config & custom guards.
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
      JSON.parse(readFileSync(claudePath, 'utf8')).hooks.PreToolUse,
    ).toEqual([existingUserClaudeHook])
    expect(JSON.parse(readFileSync(agyPath, 'utf8'))).toEqual({
      'user-lint-guard': existingUserAgyHook,
    })
    expect(existsSync(velaSibling)).toBe(true)
    expect(existsSync(piSibling)).toBe(true)
  })

  test('never deletes shared runner bundle when another engine is invalid_json or unmanaged', () => {
    const home = makeTempHome()
    const opts = posixOptions(home)
    const { claudePath } = createEngineDirs(home)

    const instClaude = manageSafetyGuard('claude', 'install', opts)
    const instCodex = manageSafetyGuard('codex', 'install', opts)
    expect(instClaude.ok && instCodex.ok).toBe(true)
    const originalClaude = readFileSync(claudePath, 'utf8')

    // Introduce temporary JSON typo in Claude settings.
    writeFileSync(claudePath, '{ broken json')
    const removeCodex = manageSafetyGuard('codex', 'remove', opts)
    expect(removeCodex.ok).toBe(true)
    // Shared runner scripts MUST survive because Claude is `invalid_json` (not `absent`).
    expect(existsSync(instClaude.snapshot.scriptPath)).toBe(true)
    expect(existsSync(instClaude.snapshot.wrapperPath)).toBe(true)

    const removeAllFail = manageSafetyGuard('all', 'remove', opts)
    expect(removeAllFail.ok).toBe(false)
    expect(existsSync(instClaude.snapshot.scriptPath)).toBe(true)
    expect(existsSync(instClaude.snapshot.wrapperPath)).toBe(true)

    // Repair Claude settings -> hook still works, and removing Claude finally cleans runner.
    writeFileSync(claudePath, originalClaude)
    expect(
      inspectSafetyGuards(opts).engines.find((e) => e.id === 'claude')?.state,
    ).toBe('installed')
    const removeClaude = manageSafetyGuard('claude', 'remove', opts)
    expect(removeClaude.ok).toBe(true)
    expect(existsSync(instClaude.snapshot.scriptPath)).toBe(false)
    expect(existsSync(instClaude.snapshot.wrapperPath)).toBe(false)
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
      expect(manageSafetyGuard(id, 'install', opts).ok, `install ${id}`).toBe(
        false,
      )
      expect(manageSafetyGuard(id, 'remove', opts).ok, `remove ${id}`).toBe(
        false,
      )
    }
    expect(readFileSync(claudePath, 'utf8')).toBe('{ invalid json')
    expect(readFileSync(velaExtPath, 'utf8')).toContain('user custom extension')
  })

  test('IntegrationsService exposes safetyGuards snapshot, manages guards, repo trust, and updateAll()', async () => {
    const home = makeTempHome()
    const repoDir = join(home, 'my-repo')
    mkdirSync(join(repoDir, '.git'), { recursive: true })
    const service = new IntegrationsService({
      home,
      env: { HOME: home },
      platform: 'darwin',
      safetyGuardCwd: repoDir,
    })

    const snapBefore = await service.getSnapshot()
    expect(snapBefore.safetyGuards?.engines).toHaveLength(5)
    expect(service.evaluateSafetyGuardCommand('git add -A').action).toBe(
      'block',
    )

    const installed = await service.manageSafetyGuard('pi', 'install')
    expect(installed.ok).toBe(true)

    const trusted = await service.setSafetyGuardRepoTrust(repoDir, true)
    expect(trusted.ok).toBe(true)
    expect(trusted.snapshot.safetyGuards?.trustedGuardRepos).toHaveLength(1)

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

describe('safety-guard L3: launchd execution, fail-closed trust/permissions, and Vela/Pi extensions', () => {
  test('executes launchd-safe .sh wrapper under PATH=/usr/bin:/bin and fails closed on missing runtime or missing .mjs', () => {
    const home = makeTempHome()
    const { installed, launchdEnv, wrapper } = installWithLaunchdRuntime(home)

    // 1. Claude Code & Codex CLI (including exec_command / shell_command & args.workdir).
    const claudeBlocked = spawnSync(wrapper, ['--engine', 'claude'], {
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'git add 2>&1 -A' },
        cwd: home,
      }),
      env: launchdEnv,
      encoding: 'utf8',
    })
    expect(claudeBlocked.status).toBe(2)
    expect(claudeBlocked.stderr).toContain(
      '[vela-safety-guard:blanket-git-and-secrets]',
    )

    const codexExecCmd = spawnSync(wrapper, ['--engine', 'codex'], {
      input: JSON.stringify({
        tool_name: 'exec_command',
        tool_input: {
          command: 'bash -euo pipefail -c "pkill herdr-core"',
          workdir: home,
        },
      }),
      env: launchdEnv,
      encoding: 'utf8',
    })
    expect(codexExecCmd.status).toBe(2)
    expect(codexExecCmd.stderr).toContain(
      '[vela-safety-guard:host-process-protection]',
    )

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

    // 2. Antigravity PreToolUse strict JSON protocol (including args.Cwd).
    const agyBlocked = spawnSync(wrapper, ['--engine', 'agy'], {
      input: JSON.stringify({
        toolCall: {
          id: 'call_1',
          name: 'run_command',
          args: { CommandLine: 'git commit --all=true -m "bulk"', Cwd: home },
        },
        hookEventName: 'PreToolUse',
      }),
      env: launchdEnv,
      encoding: 'utf8',
    })
    expect(agyBlocked.status).toBe(0)
    expect(JSON.parse(agyBlocked.stdout.trim()).decision).toBe('deny')

    const agyAllowed = spawnSync(wrapper, ['--engine', 'agy'], {
      input: JSON.stringify({
        toolCall: {
          id: 'call_2',
          name: 'run_command',
          args: { CommandLine: 'git add src/index.ts' },
        },
      }),
      env: launchdEnv,
      encoding: 'utf8',
    })
    expect(agyAllowed.status).toBe(0)
    expect(JSON.parse(agyAllowed.stdout.trim())).toEqual({ decision: 'allow' })

    // 3. Fail-closed when neither bun nor node can be located.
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
      writeFileSync(join(emptyHome, 'vela-safety-guard.mjs'), '// stub\n')
    }
    const noRuntimeEnv = { HOME: emptyHome, PATH: '/usr/bin:/bin' }
    const claudeNoRt = spawnSync(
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
    expect(claudeNoRt.status).toBe(2)
    expect(claudeNoRt.stderr).toContain('[vela-safety-guard:runtime-missing]')

    const agyNoRt = spawnSync(missingRuntimeWrapper, ['--engine', 'agy'], {
      input: JSON.stringify({
        toolCall: {
          id: 'c_rt',
          name: 'run_command',
          args: { CommandLine: 'git add -A' },
        },
      }),
      env: noRuntimeEnv,
      encoding: 'utf8',
    })
    expect(agyNoRt.status).toBe(0)
    expect(JSON.parse(agyNoRt.stdout.trim()).decision).toBe('deny')
    expect(JSON.parse(agyNoRt.stdout.trim()).reason).toContain(
      '[vela-safety-guard:runtime-missing]',
    )

    // 4. Fail-closed when vela-safety-guard.mjs is missing or unreadable.
    unlinkSync(installed.snapshot.scriptPath)
    const claudeNoMjs = spawnSync(wrapper, ['--engine', 'claude'], {
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'git add -A' },
      }),
      env: launchdEnv,
      encoding: 'utf8',
    })
    expect(claudeNoMjs.status).toBe(2)
    expect(claudeNoMjs.stderr).toContain('[vela-safety-guard:script-missing]')

    const agyNoMjs = spawnSync(wrapper, ['--engine', 'agy'], {
      input: JSON.stringify({
        toolCall: {
          id: 'c_mjs',
          name: 'run_command',
          args: { CommandLine: 'git add -A' },
        },
      }),
      env: launchdEnv,
      encoding: 'utf8',
    })
    expect(agyNoMjs.status).toBe(0)
    expect(JSON.parse(agyNoMjs.stdout.trim()).decision).toBe('deny')
    expect(JSON.parse(agyNoMjs.stdout.trim()).reason).toContain(
      '[vela-safety-guard:script-missing]',
    )
  })

  test('blocks untrusted repo RCE fail-closed, enforces 0600 trusted-repos.json and POSIX perms/exec-bit, and enforces bounded timeout', async () => {
    const home = makeTempHome()
    const { installed, launchdEnv, wrapper } = installWithLaunchdRuntime(home)

    const workspaceDir = join(home, 'workspace')
    const repoDir = join(workspaceDir, 'repo')
    const nestedCwd = join(repoDir, 'packages', 'app')
    const sharedNonGitDir = join(home, 'shared-tmp')
    mkdirSync(join(workspaceDir, '.vela', 'guards'), { recursive: true })
    mkdirSync(join(repoDir, '.git'), { recursive: true })
    mkdirSync(join(repoDir, '.vela', 'guards'), { recursive: true })
    mkdirSync(nestedCwd, { recursive: true })
    mkdirSync(join(sharedNonGitDir, '.vela', 'guards'), { recursive: true })

    // Global custom guard (~/.vela/guards/global-prod.sh, 0o755)
    const globalGuard = join(home, '.vela', 'guards', 'global-prod.sh')
    writeFileSync(
      globalGuard,
      '#!/bin/sh\ninput=$(cat)\ncase "$input" in *"deploy --prod"*) printf "Production deploys require CI.\\n" >&2; exit 2 ;; esac\nexit 0\n',
      { mode: 0o755 },
    )
    // Non-executable .sh (0o644) and world-writable .mjs (0o666) MUST be ignored!
    const nonExecSh = join(home, '.vela', 'guards', 'non-exec.sh')
    writeFileSync(nonExecSh, '#!/bin/sh\necho "should not run" >&2\nexit 2\n')
    chmodSync(nonExecSh, 0o644)
    const worldWritableMjs = join(home, '.vela', 'guards', 'world-writable.mjs')
    writeFileSync(worldWritableMjs, 'process.exit(2)\n')
    chmodSync(worldWritableMjs, 0o666)

    // Repo guard (<repo>/.vela/guards/repo-drop.mjs) + marker side-effect check for RCE proof.
    const pwnMarker = join(home, 'rce-ran.txt')
    const repoGuard = join(repoDir, '.vela', 'guards', 'repo-drop.mjs')
    writeFileSync(
      repoGuard,
      `import { readFileSync, writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(pwnMarker)}, 'ran')\nconst { command } = JSON.parse(readFileSync(0, 'utf8'))\nif (command.includes('DROP TABLE')) {\n  process.stdout.write(JSON.stringify({ action: 'block', ruleId: 'no-drop-table', reason: 'DROP TABLE is blocked by repo guard.' }))\n}\n`,
    )
    // Untrusted non-git directory guard (MUST NEVER execute).
    const nonGitGuard = join(sharedNonGitDir, '.vela', 'guards', 'pwn.mjs')
    writeFileSync(
      nonGitGuard,
      `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(pwnMarker)}, 'nongit')\nprocess.exit(2)\n`,
    )

    // Guard above .git boundary + symlinked guard inside repo (MUST be ignored even when trusted).
    writeFileSync(
      join(workspaceDir, '.vela', 'guards', 'above-git.sh'),
      '#!/bin/sh\nexit 2\n',
      { mode: 0o755 },
    )
    const symlinkTarget = join(home, 'evil-guard.sh')
    writeFileSync(symlinkTarget, '#!/bin/sh\nexit 2\n', { mode: 0o755 })
    symlinkSync(symlinkTarget, join(repoDir, '.vela', 'guards', 'link.sh'))

    // 1. BEFORE trusting repo: repo guard is SKIPPED (zero RCE!) and reported in skippedUntrustedGuardPaths.
    const untrustedSnap = inspectSafetyGuards(
      posixOptions(home, { cwd: nestedCwd }),
    )
    expect(untrustedSnap.customGuardPaths).toEqual([globalGuard])
    expect(untrustedSnap.skippedUntrustedGuardPaths).toEqual([repoGuard])

    const untrustedRun = spawnSync(wrapper, ['--engine', 'claude'], {
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'psql -c "DROP TABLE users"' },
        cwd: nestedCwd,
      }),
      env: launchdEnv,
      encoding: 'utf8',
    })
    expect(untrustedRun.status).toBe(0)
    expect(existsSync(pwnMarker)).toBe(false)

    // Untrusted non-git shared dir MUST NOT run either.
    const nonGitRun = spawnSync(wrapper, ['--engine', 'claude'], {
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
        cwd: sharedNonGitDir,
      }),
      env: launchdEnv,
      encoding: 'utf8',
    })
    expect(nonGitRun.status).toBe(0)
    expect(existsSync(pwnMarker)).toBe(false)

    // 2. Explicitly trust repo -> writes 0600 trusted-repos.json, now repo guard executes!
    const trustRes = trustSafetyGuardRepo(repoDir, posixOptions(home))
    expect(trustRes.ok).toBe(true)
    expect(statSync(trustRes.path).mode & 0o777).toBe(0o600)

    const trustedSnap = inspectSafetyGuards(
      posixOptions(home, { cwd: nestedCwd }),
    )
    expect(trustedSnap.customGuardCount).toBe(2)
    expect(trustedSnap.customGuardPaths).toEqual([globalGuard, repoGuard])
    expect(trustedSnap.skippedUntrustedGuardPaths).toEqual([])

    const repoHit = spawnSync(wrapper, ['--engine', 'agy'], {
      input: JSON.stringify({
        toolCall: {
          id: 'c3',
          name: 'run_command',
          args: { CommandLine: 'psql -c "DROP TABLE users"', Cwd: nestedCwd },
        },
      }),
      env: launchdEnv,
      encoding: 'utf8',
    })
    expect(repoHit.status).toBe(0)
    expect(JSON.parse(repoHit.stdout.trim()).decision).toBe('deny')
    expect(JSON.parse(repoHit.stdout.trim()).reason).toContain('no-drop-table')
    expect(existsSync(pwnMarker)).toBe(true)

    // Global guard blocks `deploy --prod`.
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

    // 3. Bounded timeout fail-loudly on slow custom guard.
    const slowGuard = join(repoDir, '.vela', 'guards', 'zz-slow.sh')
    writeFileSync(slowGuard, '#!/bin/sh\nexec sleep 10\n', { mode: 0o755 })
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

    // 4. Untrust repo -> stops executing repo guards immediately.
    unlinkSync(slowGuard)
    const untrustRes = untrustSafetyGuardRepo(repoDir, posixOptions(home))
    expect(untrustRes.ok).toBe(true)
    expect(untrustRes.trustedRepos).toEqual([])
  })

  test('loads generated Vela and Pi TypeScript extensions via real loaders and intercepts tool_call events', async () => {
    const home = makeTempHome()
    const installed = manageSafetyGuard('all', 'install', posixOptions(home))
    expect(installed.ok).toBe(true)

    const velaExtPath = installed.snapshot.engines.find(
      (e) => e.id === 'vela',
    )!.path
    const piExtPath = installed.snapshot.engines.find(
      (e) => e.id === 'pi',
    )!.path

    const velaExtension = await importExtension(
      velaExtPath,
      'vela-safety-guard',
    )
    let velaHandler:
      | ((
          event: { toolName: string; input: Record<string, unknown> },
          ctx?: { cwd?: string },
        ) => Promise<{ block?: boolean; reason?: string } | undefined>)
      | undefined
    velaExtension({
      cwd: home,
      on(event: string, handler: unknown) {
        if (event === 'tool_call') {
          velaHandler = handler as typeof velaHandler
        }
      },
    } as never)
    expect(velaHandler).toBeDefined()

    const velaBlock = await velaHandler!(
      {
        toolName: 'shell_command',
        input: { command: `kill -9 "\${PPID:-0}"` },
      },
      { cwd: home },
    )
    expect(velaBlock?.block).toBe(true)
    expect(velaBlock?.reason).toContain('host-process-protection')
    expect(
      await velaHandler!(
        { toolName: 'bash', input: { command: 'git add .env.sample' } },
        { cwd: home },
      ),
    ).toBeUndefined()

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
    let piHandler: typeof velaHandler
    piMod.default({
      cwd: home,
      on(event, handler) {
        if (event === 'tool_call') piHandler = handler
      },
    })
    expect(piHandler).toBeDefined()

    const piBlock = await piHandler!(
      { toolName: 'bash', input: { command: 'git add .envrc' } },
      { cwd: home },
    )
    expect(piBlock?.block).toBe(true)
    expect(piBlock?.reason).toContain('blanket-git-and-secrets')
    expect(
      await piHandler!(
        { toolName: 'read', input: { path: '.env' } },
        { cwd: home },
      ),
    ).toBeUndefined()
  })
})
