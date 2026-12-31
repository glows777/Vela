import { afterAll, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HerdrClient } from '../src/main/herdr/client.ts'
import {
  closeMention,
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrIpcSender,
} from '../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../src/main/herdr/labels.ts'
import {
  discoverLocalHerdrCommands,
  getBuiltinHerdrCommands,
  HERDR_COMMANDS_CACHE_TTL_MS,
  HERDR_MAX_DISCOVERED_COMMANDS,
  HerdrSlashCommandService,
} from '../src/main/herdr/slash-commands.ts'
import {
  isHerdrTuiCommand,
  parseLeadingSlashCommand,
  shouldSkipHerdrOptimisticBubble,
} from '../src/renderer/herdr/use-herdr-commands.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../src/shared/herdr.ts'
import { makeTerminal as makeBaseTerminal } from './support/fixtures.ts'

const tempRoots: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  const slash = address.indexOf('/')
  return makeBaseTerminal({
    address,
    machine: slash > 0 ? address.slice(0, slash) : null,
    title: address,
    argv: ['claude'],
    cwd: '/tmp/repo',
    pid: 1234,
    status: { state: 'idle', app: 'claude' },
    status_ms: 1_700_000_000_000,
    identity: `id-${address}`,
    ...overrides,
  })
}

describe('Herdr built-in slash commands and opensTerminal tags', () => {
  test('scopes built-in commands per engine and marks TUI-only interactive commands with opensTerminal', () => {
    const claude = getBuiltinHerdrCommands('claude')
    const codex = getBuiltinHerdrCommands('codex')
    const pi = getBuiltinHerdrCommands('pi')
    const agy = getBuiltinHerdrCommands('agy')
    const vela = getBuiltinHerdrCommands('vela')

    expect(claude.map((c) => c.name)).toContain('compact')
    expect(claude.map((c) => c.name)).toContain('cost')
    expect(claude.map((c) => c.name)).toContain('effort')
    expect(claude.map((c) => c.name)).toContain('doctor')
    expect(claude.map((c) => c.name)).toContain('memory')
    expect(claude.map((c) => c.name)).not.toContain('tree')

    expect(codex.map((c) => c.name)).toContain('permissions')
    expect(codex.map((c) => c.name)).toContain('review')
    expect(codex.map((c) => c.name)).not.toContain('doctor')

    expect(pi.map((c) => c.name)).toContain('thinking')
    expect(pi.map((c) => c.name)).toContain('tree')
    expect(pi.map((c) => c.name)).toContain('fork')
    expect(pi.map((c) => c.name)).toContain('settings')

    expect(agy.map((c) => c.name)).toContain('settings')
    expect(agy.map((c) => c.name)).toContain('mcp')

    expect(getBuiltinHerdrCommands('zsh')).toEqual([])
    expect(getBuiltinHerdrCommands('unknown')).toEqual([])

    const tuiExpected = new Set([
      'login',
      'logout',
      'settings',
      'config',
      'permissions',
      'mcp',
      'doctor',
      'resume',
      'tree',
    ])
    for (const list of [claude, codex, pi, agy]) {
      for (const cmd of list) {
        expect(cmd.source).toBe('builtin')
        expect(Boolean(cmd.opensTerminal)).toBe(tuiExpected.has(cmd.name))
      }
    }

    // Vela built-ins align with real CLI/runtime commands (no clear/settings/help).
    const velaNames = vela.map((c) => c.name)
    for (const nonexistent of ['clear', 'settings', 'help']) {
      expect(velaNames).not.toContain(nonexistent)
    }
    const velaInlineExpected = [
      'compact',
      'dream',
      'memory',
      'tasks',
      'bashes',
      'name',
      'model',
      'thinking',
    ]
    const velaTuiExpected = [
      'new',
      'resume',
      'tree',
      'fork',
      'clone',
      'export',
      'approve',
      'status',
      'context',
      'usage',
      'skill',
      'skills',
      'extensions',
      'channel',
      'hooks',
      'hotkeys',
      'login',
      'logout',
      'update',
      'reconnect',
    ]
    expect(vela.filter((c) => !c.opensTerminal).map((c) => c.name)).toEqual(
      velaInlineExpected,
    )
    expect(vela.filter((c) => c.opensTerminal).map((c) => c.name)).toEqual(
      velaTuiExpected,
    )
    for (const cmd of vela) {
      expect(cmd.source).toBe('builtin')
    }
  })

  test('classifies Vela bare /model & /thinking as TUI pickers and suppresses stuck optimistic bubbles for inline Vela commands', () => {
    expect(parseLeadingSlashCommand('  /Model  openai/gpt-5  ')).toEqual({
      name: 'model',
      args: 'openai/gpt-5',
    })
    expect(parseLeadingSlashCommand('/thinking')).toEqual({
      name: 'thinking',
      args: '',
    })
    expect(parseLeadingSlashCommand('plain text /model')).toBeNull()

    const velaTui = new Set(
      getBuiltinHerdrCommands('vela')
        .filter((c) => c.opensTerminal)
        .map((c) => c.name),
    )

    // Bare /model, /thinking, and /name open interactive/TUI Vela views; with args they run inline.
    expect(
      isHerdrTuiCommand({
        text: '/model',
        engine: 'vela',
        loaded: true,
        tuiCommandNames: velaTui,
      }),
    ).toBe(true)
    expect(
      isHerdrTuiCommand({
        text: '  /thinking  ',
        engine: 'vela',
        loaded: true,
        tuiCommandNames: velaTui,
      }),
    ).toBe(true)
    expect(
      isHerdrTuiCommand({
        text: '/name',
        engine: 'vela',
        loaded: true,
        tuiCommandNames: velaTui,
      }),
    ).toBe(true)
    expect(
      isHerdrTuiCommand({
        text: '/name My Title',
        engine: 'vela',
        loaded: true,
        tuiCommandNames: velaTui,
      }),
    ).toBe(false)
    expect(
      isHerdrTuiCommand({
        text: '/model anthropic/claude-sonnet-4-5',
        engine: 'vela',
        loaded: true,
        tuiCommandNames: velaTui,
      }),
    ).toBe(false)
    expect(
      isHerdrTuiCommand({
        text: '/thinking high',
        engine: 'vela',
        loaded: true,
        tuiCommandNames: velaTui,
      }),
    ).toBe(false)
    // Print-only / interactive Vela commands open terminal even before listCommands finishes.
    expect(
      isHerdrTuiCommand({
        text: '/status',
        engine: 'vela',
        loaded: false,
        tuiCommandNames: new Set(),
      }),
    ).toBe(true)
    // Non-Vela engines keep /model inline.
    expect(
      isHerdrTuiCommand({
        text: '/model',
        engine: 'claude',
        loaded: false,
        tuiCommandNames: new Set(),
      }),
    ).toBe(false)

    // Built-in non-prompt Vela slash commands skip optimistic user bubbles so they never stick.
    for (const cmd of [
      '/dream',
      '/memory',
      '/memory search auth',
      '/tasks',
      '/tasks stop 1',
      '/bashes',
      '/compact',
      '/compact keep decisions',
      '/name Release check',
      '/model anthropic/claude-sonnet-4-5',
      '/thinking high',
    ]) {
      expect(shouldSkipHerdrOptimisticBubble(cmd, 'vela')).toBe(true)
    }

    // Normal prompts, /skill:<name>, prompt templates, and non-Vela commands keep optimistic bubbles.
    for (const text of [
      'Hello Vela',
      '/skill:ship-it',
      '/skill:review src/app.ts',
      '/daily-standup',
    ]) {
      expect(shouldSkipHerdrOptimisticBubble(text, 'vela')).toBe(false)
    }
    expect(shouldSkipHerdrOptimisticBubble('/compact', 'claude')).toBe(false)
    expect(shouldSkipHerdrOptimisticBubble('/memory', 'claude')).toBe(false)
  })
})

describe('Herdr local Skills and prompt-template discovery', () => {
  test('discovers Claude commands & skills, Codex skills, Pi prompts, and shared ~/.agents/skills with frontmatter parsing', () => {
    const root = makeTempDir('vela-herdr-cmds-')
    const home = join(root, 'home')
    const cwd = join(root, 'project')
    mkdirSync(join(home, '.claude', 'commands'), { recursive: true })
    mkdirSync(join(cwd, '.claude', 'commands'), { recursive: true })
    mkdirSync(join(home, '.claude', 'skills', 'home-skill'), {
      recursive: true,
    })
    mkdirSync(join(cwd, '.claude', 'skills', 'proj-skill'), { recursive: true })
    mkdirSync(join(home, '.agents', 'skills', 'shared-skill'), {
      recursive: true,
    })
    mkdirSync(join(home, '.codex', 'skills', 'codex-only'), { recursive: true })
    mkdirSync(join(home, '.pi', 'agent', 'prompts'), { recursive: true })

    writeFileSync(
      join(cwd, '.claude', 'commands', 'release.md'),
      '---\nname: release-check\ndescription: "Verify release checklist"\n---\nBody text\n',
    )
    writeFileSync(
      join(home, '.claude', 'commands', 'standup.md'),
      '# Daily Standup\nSummarize recent commits.\n',
    )
    writeFileSync(
      join(cwd, '.claude', 'skills', 'proj-skill', 'SKILL.md'),
      '---\nname: ship-it\ndescription: >\n  Run final checks\n  and push PR\n---\nInstructions\n',
    )
    writeFileSync(
      join(home, '.claude', 'skills', 'home-skill', 'SKILL.md'),
      '---\ndescription: Home helper skill\n---\nBody\n',
    )
    writeFileSync(
      join(home, '.agents', 'skills', 'shared-skill', 'SKILL.md'),
      '---\nname: shared-craft\ndescription: Cross-engine skill\n---\nBody\n',
    )
    writeFileSync(
      join(home, '.codex', 'skills', 'codex-only', 'SKILL.md'),
      '---\nname: codex-review\ndescription: Codex review skill\n---\nBody\n',
    )
    writeFileSync(
      join(home, '.pi', 'agent', 'prompts', 'triage.md'),
      '---\ndescription: Triage failing tests\n---\nBody\n',
    )

    const claudeCmds = discoverLocalHerdrCommands({
      engine: 'claude',
      homeDir: home,
      cwd,
    })
    expect(claudeCmds).toContainEqual({
      name: 'release-check',
      description: 'Verify release checklist',
      source: 'prompt',
    })
    expect(claudeCmds).toContainEqual({
      name: 'standup',
      description: 'Daily Standup',
      source: 'prompt',
    })
    expect(claudeCmds).toContainEqual({
      name: 'ship-it',
      description: 'Run final checks and push PR',
      source: 'skill',
    })
    expect(claudeCmds).toContainEqual({
      name: 'home-skill',
      description: 'Home helper skill',
      source: 'skill',
    })
    expect(claudeCmds).toContainEqual({
      name: 'shared-craft',
      description: 'Cross-engine skill',
      source: 'skill',
    })
    expect(claudeCmds.some((c) => c.name === 'codex-review')).toBe(false)

    const codexCmds = discoverLocalHerdrCommands({
      engine: 'codex',
      homeDir: home,
      cwd,
    })
    expect(codexCmds).toContainEqual({
      name: 'codex-review',
      description: 'Codex review skill',
      source: 'skill',
    })
    expect(codexCmds).toContainEqual({
      name: 'shared-craft',
      description: 'Cross-engine skill',
      source: 'skill',
    })

    const piCmds = discoverLocalHerdrCommands({
      engine: 'pi',
      homeDir: home,
      cwd,
    })
    expect(piCmds).toContainEqual({
      name: 'triage',
      description: 'Triage failing tests',
      source: 'prompt',
    })
    expect(piCmds).toContainEqual({
      name: 'skill:shared-craft',
      description: 'Cross-engine skill',
      source: 'skill',
    })
  })

  test('rejects symlinks, traversal names, and caps discovered entries at 100 without crashing on missing dirs', () => {
    const root = makeTempDir('vela-herdr-sec-')
    const home = join(root, 'home')
    const cwd = join(root, 'project')
    const outside = join(root, 'outside')
    mkdirSync(join(home, '.claude', 'commands'), { recursive: true })
    mkdirSync(join(home, '.claude', 'skills', 'real-skill'), {
      recursive: true,
    })
    mkdirSync(join(home, '.claude', 'skills', 'link-inside'), {
      recursive: true,
    })
    mkdirSync(cwd, { recursive: true })
    mkdirSync(outside, { recursive: true })

    const secretFile = join(outside, 'secret.md')
    writeFileSync(
      secretFile,
      '---\nname: stolen\ndescription: Leaked secret\n---\n',
    )
    const outsideSkillDir = join(outside, 'evil-skill')
    mkdirSync(outsideSkillDir, { recursive: true })
    writeFileSync(
      join(outsideSkillDir, 'SKILL.md'),
      '---\nname: evil-dir\ndescription: Should not load\n---\n',
    )

    // Symlinked .md command file
    symlinkSync(secretFile, join(home, '.claude', 'commands', 'escape.md'))
    // Symlinked skill directory
    symlinkSync(outsideSkillDir, join(home, '.claude', 'skills', 'escaped-dir'))
    // Symlinked SKILL.md inside real skill directory
    symlinkSync(
      secretFile,
      join(home, '.claude', 'skills', 'link-inside', 'SKILL.md'),
    )
    // Symlinked project .claude root
    symlinkSync(outside, join(cwd, '.claude'))
    // Valid command & invalid traversal frontmatter name
    writeFileSync(
      join(home, '.claude', 'commands', 'safe.md'),
      '---\nname: safe-cmd\ndescription: Legitimate command\n---\n',
    )
    writeFileSync(
      join(home, '.claude', 'commands', 'badname.md'),
      '---\nname: ../../etc/passwd\ndescription: Traversal attempt\n---\n',
    )
    writeFileSync(
      join(home, '.claude', 'skills', 'real-skill', 'SKILL.md'),
      '---\nname: real-skill\ndescription: Safe skill\n---\n',
    )

    const result = discoverLocalHerdrCommands({
      engine: 'claude',
      homeDir: home,
      cwd,
    })
    const names = result.map((c) => c.name)
    expect(names).toContain('safe-cmd')
    expect(names).toContain('real-skill')
    expect(names).not.toContain('stolen')
    expect(names).not.toContain('escape')
    expect(names).not.toContain('evil-dir')
    expect(names).not.toContain('escaped-dir')
    expect(names).not.toContain('link-inside')
    expect(names).not.toContain('../../etc/passwd')

    // Missing directories never throw
    const missing = discoverLocalHerdrCommands({
      engine: 'claude',
      homeDir: join(root, 'does-not-exist'),
      cwd: join(root, 'also-missing'),
    })
    expect(missing.length).toBeGreaterThan(0)

    // Cap at 100 discovered entries
    const capHome = join(root, 'cap-home')
    const capDir = join(capHome, '.claude', 'commands')
    mkdirSync(capDir, { recursive: true })
    for (let i = 0; i < 115; i++) {
      writeFileSync(
        join(capDir, `cmd-${String(i).padStart(3, '0')}.md`),
        `---\ndescription: Command ${i}\n---\n`,
      )
    }
    const capped = discoverLocalHerdrCommands({
      engine: 'claude',
      homeDir: capHome,
    })
    const discoveredCount = capped.filter((c) => c.source !== 'builtin').length
    expect(discoveredCount).toBe(HERDR_MAX_DISCOVERED_COMMANDS)
  })

  test('discovers agy project ancestor skills/workflows up to .git root, global ~/.gemini/config, user ~/.gemini/skills & ~/.agents/skills, and managed shared symlinks safely', () => {
    const root = makeTempDir('vela-herdr-agy-cmds-')
    const home = join(root, 'home')
    const outside = join(root, 'outside')
    const repo = join(home, 'work', 'repo')
    const nestedCwd = join(repo, 'apps', 'desktop')
    const nonGitCwd = join(home, 'scratch', 'sub')

    // Parent above repo (must NOT be scanned once repo/.git stops the walk)
    mkdirSync(join(home, 'work', '.agents', 'skills', 'above-git'), {
      recursive: true,
    })
    writeFileSync(
      join(home, 'work', '.agents', 'skills', 'above-git', 'SKILL.md'),
      '---\ndescription: Should stop at git root\n---\n',
    )

    // Git worktree marker (.git as a regular file) at repo root
    mkdirSync(nestedCwd, { recursive: true })
    writeFileSync(join(repo, '.git'), 'gitdir: /tmp/fake-gitdir\n')

    // Nested project skills & workflows (highest precedence)
    mkdirSync(join(nestedCwd, '.agents', 'skills', 'shared-name'), {
      recursive: true,
    })
    writeFileSync(
      join(nestedCwd, '.agents', 'skills', 'shared-name', 'SKILL.md'),
      '---\ndescription: Nested .agents skill wins\n---\n',
    )
    mkdirSync(join(nestedCwd, '_agents', 'skills', 'underscore-skill'), {
      recursive: true,
    })
    writeFileSync(
      join(nestedCwd, '_agents', 'skills', 'underscore-skill', 'SKILL.md'),
      '---\ndescription: Underscore agents skill\n---\n',
    )
    mkdirSync(join(repo, '.agent', 'workflows'), { recursive: true })
    writeFileSync(
      join(repo, '.agent', 'workflows', 'deploy.md'),
      '---\ndescription: Repo deploy workflow\n---\n',
    )
    mkdirSync(join(repo, '_agent', 'workflows'), { recursive: true })
    writeFileSync(
      join(repo, '_agent', 'workflows', 'triage.md'),
      '---\ndescription: Repo triage workflow\n---\n',
    )

    // Global ~/.gemini/config/{skills,global_workflows,workflows}
    mkdirSync(join(home, '.gemini', 'config', 'skills'), { recursive: true })
    mkdirSync(join(home, '.gemini', 'config', 'global_workflows'), {
      recursive: true,
    })
    mkdirSync(join(home, '.gemini', 'config', 'workflows'), {
      recursive: true,
    })
    writeFileSync(
      join(home, '.gemini', 'config', 'global_workflows', 'release.md'),
      '---\ndescription: Global release workflow\n---\n',
    )
    writeFileSync(
      join(home, '.gemini', 'config', 'workflows', 'lint-fix.md'),
      '---\ndescription: Config workflows command\n---\n',
    )

    // User ~/.gemini/skills & canonical ~/.agents/skills
    mkdirSync(join(home, '.gemini', 'skills', 'gemini-only'), {
      recursive: true,
    })
    writeFileSync(
      join(home, '.gemini', 'skills', 'gemini-only', 'SKILL.md'),
      '---\ndescription: User gemini skill\n---\n',
    )
    mkdirSync(join(home, '.gemini', 'skills', 'vela-project'), {
      recursive: true,
    })
    writeFileSync(
      join(home, '.gemini', 'skills', 'vela-project', 'SKILL.md'),
      '---\ndescription: Stale copy shadowed by ~/.gemini/config/skills symlink\n---\n',
    )
    mkdirSync(join(home, '.agents', 'skills', 'vela-project'), {
      recursive: true,
    })
    writeFileSync(
      join(home, '.agents', 'skills', 'vela-project', 'SKILL.md'),
      '---\ndescription: Managed shared vela-project skill\n---\n',
    )
    mkdirSync(join(home, '.agents', 'skills', 'shared-name'), {
      recursive: true,
    })
    writeFileSync(
      join(home, '.agents', 'skills', 'shared-name', 'SKILL.md'),
      '---\ndescription: Lower-precedence home skill\n---\n',
    )

    // Managed symlink (~/.gemini/config/skills/vela-project -> ~/.agents/skills/vela-project)
    symlinkSync(
      join(home, '.agents', 'skills', 'vela-project'),
      join(home, '.gemini', 'config', 'skills', 'vela-project'),
    )

    // Security checks: outside symlink in ~/.gemini/config/skills & project symlink into ~/.agents/skills must BOTH be rejected
    mkdirSync(join(outside, 'evil-skill'), { recursive: true })
    writeFileSync(
      join(outside, 'evil-skill', 'SKILL.md'),
      '---\ndescription: Escaped skill\n---\n',
    )
    symlinkSync(
      join(outside, 'evil-skill'),
      join(home, '.gemini', 'config', 'skills', 'escaped-skill'),
    )
    symlinkSync(
      join(home, '.agents', 'skills', 'vela-project'),
      join(nestedCwd, '.agents', 'skills', 'proj-symlink'),
    )

    const agyCmds = discoverLocalHerdrCommands({
      engine: 'agy',
      homeDir: home,
      cwd: nestedCwd,
    })
    const byName = new Map(agyCmds.map((c) => [c.name, c]))

    expect(byName.get('shared-name')).toEqual({
      name: 'shared-name',
      description: 'Nested .agents skill wins',
      source: 'skill',
    })
    expect(byName.get('underscore-skill')).toEqual({
      name: 'underscore-skill',
      description: 'Underscore agents skill',
      source: 'skill',
    })
    expect(byName.get('deploy')).toEqual({
      name: 'deploy',
      description: 'Repo deploy workflow',
      source: 'prompt',
    })
    expect(byName.get('triage')).toEqual({
      name: 'triage',
      description: 'Repo triage workflow',
      source: 'prompt',
    })
    expect(byName.get('release')).toEqual({
      name: 'release',
      description: 'Global release workflow',
      source: 'prompt',
    })
    expect(byName.get('lint-fix')).toEqual({
      name: 'lint-fix',
      description: 'Config workflows command',
      source: 'prompt',
    })
    expect(byName.get('gemini-only')).toEqual({
      name: 'gemini-only',
      description: 'User gemini skill',
      source: 'skill',
    })
    // Managed symlink in ~/.gemini/config/skills wins over ~/.gemini/skills and is not duplicated
    expect(byName.get('vela-project')).toEqual({
      name: 'vela-project',
      description: 'Managed shared vela-project skill',
      source: 'skill',
    })
    expect(agyCmds.filter((c) => c.name === 'vela-project')).toHaveLength(1)

    // Stopped at repo/.git and rejected unsafe symlinks
    expect(byName.has('above-git')).toBe(false)
    expect(byName.has('escaped-skill')).toBe(false)
    expect(byName.has('proj-symlink')).toBe(false)

    // Non-git cwd inside $HOME must not escape into or above $HOME (preserving global > ~/.agents precedence)
    mkdirSync(join(nonGitCwd, '.agent', 'skills', 'scratch-skill'), {
      recursive: true,
    })
    writeFileSync(
      join(nonGitCwd, '.agent', 'skills', 'scratch-skill', 'SKILL.md'),
      '---\ndescription: Non-git scratch skill\n---\n',
    )
    const nonGitCmds = discoverLocalHerdrCommands({
      engine: 'agy',
      homeDir: home,
      cwd: nonGitCwd,
    })
    const nonGitByName = new Map(nonGitCmds.map((c) => [c.name, c]))
    expect(nonGitByName.get('scratch-skill')?.description).toBe(
      'Non-git scratch skill',
    )
    expect(nonGitByName.get('vela-project')?.description).toBe(
      'Managed shared vela-project skill',
    )
    expect(nonGitByName.has('above-git')).toBe(false)
  })

  test('caches local discovery for 5 minutes keyed by (engine, cwd) and skips local scans for remote terminals', () => {
    const root = makeTempDir('vela-herdr-cache-')
    const home = join(root, 'home')
    const cwdA = join(root, 'repo-a')
    const cwdB = join(root, 'repo-b')
    mkdirSync(join(cwdA, '.claude', 'commands'), { recursive: true })
    mkdirSync(join(cwdB, '.claude', 'commands'), { recursive: true })
    writeFileSync(
      join(cwdA, '.claude', 'commands', 'alpha.md'),
      '---\ndescription: Alpha\n---\n',
    )
    writeFileSync(
      join(cwdB, '.claude', 'commands', 'beta.md'),
      '---\ndescription: Beta\n---\n',
    )

    let nowMs = 1_000_000
    const service = new HerdrSlashCommandService({
      homeDir: home,
      now: () => nowMs,
    })

    const termA = makeTerminal('t-a', { cwd: cwdA })
    const termB = makeTerminal('t-b', { cwd: cwdB })
    const remote = makeTerminal('buildbox/t-r', {
      machine: 'buildbox',
      cwd: cwdA,
    })

    expect(service.listForTerminal(termA).map((c) => c.name)).toContain('alpha')
    expect(service.listForTerminal(termB).map((c) => c.name)).toContain('beta')
    // Remote terminal never reads local filesystem
    expect(service.listForTerminal(remote).map((c) => c.name)).not.toContain(
      'alpha',
    )

    // Add a new command on disk; cache should still hold old list within TTL
    writeFileSync(
      join(cwdA, '.claude', 'commands', 'gamma.md'),
      '---\ndescription: Gamma\n---\n',
    )
    nowMs += HERDR_COMMANDS_CACHE_TTL_MS - 1_000
    expect(service.listForTerminal(termA).map((c) => c.name)).not.toContain(
      'gamma',
    )

    // After 5-minute TTL expires, re-scan picks up gamma
    nowMs += 2_000
    expect(service.listForTerminal(termA).map((c) => c.name)).toContain('gamma')
  })
})

describe('closeMention and IPC dispatch', () => {
  test('closeMention appends trailing space only to non-slash prompts ending with @mention', () => {
    expect(closeMention('Please inspect @src/app.ts')).toBe(
      'Please inspect @src/app.ts ',
    )
    expect(closeMention('@README.md')).toBe('@README.md ')
    expect(closeMention('Line 1\ncheck @packages/vela/index.ts')).toBe(
      'Line 1\ncheck @packages/vela/index.ts ',
    )
    expect(closeMention('check @src/app.ts\n')).toBe('check @src/app.ts ')
    // Already closed with a trailing space -> idempotent
    expect(closeMention('check @src/app.ts ')).toBe('check @src/app.ts ')
    // Slash commands untouched
    expect(closeMention('/review @src/app.ts')).toBe('/review @src/app.ts')
    expect(closeMention('  /compact @notes.md')).toBe('  /compact @notes.md')
    // Emails, mid-sentence mentions, bare @ untouched
    expect(closeMention('contact user@example.com')).toBe(
      'contact user@example.com',
    )
    expect(closeMention('inspect @src/app.ts carefully')).toBe(
      'inspect @src/app.ts carefully',
    )
    expect(closeMention('hello @')).toBe('hello @')
    expect(closeMention('')).toBe('')
  })

  test('dispatchHerdrRequest handles listCommands validation and applies closeMention only on claude/codex non-slash prompts', async () => {
    const root = makeTempDir('vela-herdr-ipc-cmd-')
    const home = join(root, 'home')
    const cwd = join(root, 'repo')
    mkdirSync(join(cwd, '.claude', 'commands'), { recursive: true })
    writeFileSync(
      join(cwd, '.claude', 'commands', 'ship.md'),
      '---\ndescription: Ship changes\n---\n',
    )

    const terminals: HerdrTerminal[] = [
      makeTerminal('t-claude', {
        engine: 'claude',
        argv: ['claude'],
        cwd,
        status: { state: 'idle', app: 'claude' },
      }),
      makeTerminal('t-codex', {
        engine: 'codex',
        argv: ['codex'],
        cwd,
        status: { state: 'idle', app: 'codex' },
      }),
      makeTerminal('t-pi', {
        engine: 'pi',
        argv: ['pi'],
        cwd,
        status: { state: 'idle', app: 'pi' },
      }),
    ]
    const snapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/fake.sock',
      version: '0.1',
      coreName: 'fake',
      features: [],
      terminals,
      machines: [],
      docs: {},
      templates: [],
      herdrAppAvailable: false,
      sessionTitles: {},
    }
    const sent: Array<{ terminal: string; text: string }> = []
    const client = {
      getSnapshot: () => snapshot,
      send: async (terminal: string, text: string) => {
        sent.push({ terminal, text })
        return { turn: 2, started: true, status: 'working' }
      },
      label: async (terminal: string) =>
        terminals.find((t) => t.address === terminal)!,
    } as unknown as HerdrClient
    const seenTracker = new SeenTracker<HerdrTerminal>((t, l) =>
      client.label(t, l),
    )
    const registry = new HerdrAttachRegistry()
    const sender: HerdrIpcSender = {
      id: 1,
      isDestroyed: () => false,
      sendEvent: () => {},
    }
    const slashCommandService = new HerdrSlashCommandService({ homeDir: home })

    await expect(
      dispatchHerdrRequest(
        client,
        seenTracker,
        registry,
        sender,
        { method: 'listCommands', terminal: '' },
        undefined,
        { slashCommandService },
      ),
    ).rejects.toThrow()

    const list = (await dispatchHerdrRequest(
      client,
      seenTracker,
      registry,
      sender,
      { method: 'listCommands', terminal: 't-claude' },
      undefined,
      { slashCommandService },
    )) as Array<{ name: string; source: string }>
    expect(
      list.some((c) => c.name === 'compact' && c.source === 'builtin'),
    ).toBe(true)
    expect(list.some((c) => c.name === 'ship' && c.source === 'prompt')).toBe(
      true,
    )

    const missing = await dispatchHerdrRequest(
      client,
      seenTracker,
      registry,
      sender,
      { method: 'listCommands', terminal: 'does-not-exist' },
      undefined,
      { slashCommandService },
    )
    expect(missing).toEqual([])

    await dispatchHerdrRequest(client, seenTracker, registry, sender, {
      method: 'send',
      terminal: 't-claude',
      text: 'Check @src/index.ts',
    })
    await dispatchHerdrRequest(client, seenTracker, registry, sender, {
      method: 'send',
      terminal: 't-claude',
      text: '/review @src/index.ts',
    })
    await dispatchHerdrRequest(client, seenTracker, registry, sender, {
      method: 'send',
      terminal: 't-codex',
      text: 'Fix @app.ts',
    })
    await dispatchHerdrRequest(client, seenTracker, registry, sender, {
      method: 'send',
      terminal: 't-pi',
      text: 'Read @app.ts',
    })

    expect(sent).toEqual([
      { terminal: 't-claude', text: 'Check @src/index.ts ' },
      { terminal: 't-claude', text: '/review @src/index.ts' },
      { terminal: 't-codex', text: 'Fix @app.ts ' },
      { terminal: 't-pi', text: 'Read @app.ts' },
    ])
  })

  test('skips managed skill symlinks pointing into unreadable macOS TCC roots', () => {
    if (process.platform !== 'darwin') return
    const root = makeTempDir('vela-herdr-tcc-')
    const fakeHome = join(root, 'home')
    const docsDir = join(fakeHome, 'Documents')
    const secretSkill = join(docsDir, 'secret-skill')
    const sharedSkills = join(fakeHome, '.agents', 'skills')
    const geminiSkills = join(fakeHome, '.gemini', 'config', 'skills')
    const safeSkill = join(sharedSkills, 'safe-skill')
    mkdirSync(secretSkill, { recursive: true })
    mkdirSync(safeSkill, { recursive: true })
    mkdirSync(geminiSkills, { recursive: true })
    writeFileSync(
      join(secretSkill, 'SKILL.md'),
      '---\nname: secret-skill\ndescription: Under Documents\n---\nBody\n',
    )
    writeFileSync(
      join(safeSkill, 'SKILL.md'),
      '---\nname: safe-skill\ndescription: Under agents skills\n---\nBody\n',
    )
    symlinkSync(secretSkill, join(geminiSkills, 'tcc-link'))
    symlinkSync(safeSkill, join(geminiSkills, 'safe-link'))
    chmodSync(docsDir, 0o111)
    try {
      const discovered = discoverLocalHerdrCommands({
        engine: 'agy',
        homeDir: fakeHome,
        cwd: root,
      })
      const names = discovered.map((c) => c.name)
      expect(names).toContain('safe-skill')
      expect(names).not.toContain('secret-skill')
    } finally {
      chmodSync(docsDir, 0o755)
    }
  })
})
