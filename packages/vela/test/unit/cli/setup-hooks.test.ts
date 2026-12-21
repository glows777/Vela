import { afterEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../../../../../test/support/vela.ts'
import {
  hooksSetup,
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
