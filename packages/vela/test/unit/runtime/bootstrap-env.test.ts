import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildBootstrapEnv,
  collectDeterministicPathDirs,
} from '../../../src/driver/external/bootstrap-env.ts'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

test('collectDeterministicPathDirs orders agentDir/bin, caller PATH, user bins, NVM semver, and POSIX dirs without shell probing', () => {
  const root = mkdtempSync(join(tmpdir(), 'vela-bootstrap-env-'))
  tempDirs.push(root)
  const agentDir = join(root, 'agent')
  const homeDir = join(root, 'home')
  const nvmDir = join(homeDir, '.nvm')
  mkdirSync(join(nvmDir, 'versions/node/v18.2.0/bin'), { recursive: true })
  mkdirSync(join(nvmDir, 'versions/node/v22.18.0/bin'), { recursive: true })

  const dirs = collectDeterministicPathDirs({
    platform: 'darwin',
    agentDir,
    homeDir,
    nvmDir,
    env: {
      PATH: '/custom/bin:./relative-ignored:/usr/bin',
      SHELL: '/bin/false-must-never-run',
    },
  })

  expect(dirs[0]).toBe(join(agentDir, 'bin'))
  expect(dirs[1]).toBe('/custom/bin')
  expect(dirs).not.toContain('./relative-ignored')
  expect(dirs).toContain(join(homeDir, '.bun/bin'))
  expect(dirs).toContain(join(homeDir, 'Library/pnpm'))
  expect(dirs.indexOf(join(nvmDir, 'versions/node/v22.18.0/bin'))).toBeLessThan(
    dirs.indexOf(join(nvmDir, 'versions/node/v18.2.0/bin')),
  )
  expect(dirs).toContain('/opt/homebrew/bin')
})

test('buildBootstrapEnv merges hostEnv and overrides deterministically and preserves explicit undefined deletions', () => {
  const env = buildBootstrapEnv({
    platform: 'linux',
    agentDir: '/var/lib/vela',
    hostEnv: {
      HOME: '/home/tester',
      PATH: '/usr/bin:/bin',
      SECRET_TOKEN: 'should-be-removed',
    },
    overrides: {
      SECRET_TOKEN: undefined,
      VELA_FLAG: '1',
    },
  })

  expect('SECRET_TOKEN' in env).toBe(false)
  expect(env.VELA_FLAG).toBe('1')
  const parts = env.PATH!.split(':')
  expect(parts[0]).toBe('/var/lib/vela/bin')
  expect(parts).toContain('/home/tester/.local/bin')
  expect(parts).toContain('/home/linuxbrew/.linuxbrew/bin')
  expect(parts).toContain('/usr/bin')
})

test('collectDeterministicPathDirs includes nonexistent agentDir/bin deterministically and ignores process.env.PATH', () => {
  const originalPath = process.env.PATH
  process.env.PATH = '/toxic/process-env-dir'
  try {
    const dirs = collectDeterministicPathDirs({
      platform: 'darwin',
      agentDir: '/definitely/nonexistent/agent-dir',
      env: { SHELL: '/bin/false-must-never-spawn' },
    })
    expect(dirs[0]).toBe('/definitely/nonexistent/agent-dir/bin')
    expect(dirs).not.toContain('/toxic/process-env-dir')
    expect(dirs).toContain('/opt/homebrew/bin')
    expect(dirs).toContain('/usr/bin')
  } finally {
    process.env.PATH = originalPath
  }
})
