import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  collectHydratedPathDirs,
  hydrateDesktopProcessPath,
  isBareSystemPath,
  parseLoginShellPath,
  probeLoginShellPathAsync,
  readLoginShellPathSync,
  resetLoginShellPathCache,
} from '../src/main/login-shell-path.ts'

const tempDirs: string[] = []

afterEach(() => {
  resetLoginShellPathCache()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('login-shell-path', () => {
  test('isBareSystemPath detects macOS/Linux GUI PATH and ignores terminal/Windows PATH', () => {
    expect(
      isBareSystemPath(
        '/System/Cryptexes/App/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin',
        'darwin',
      ),
    ).toBe(true)
    expect(isBareSystemPath('/usr/bin:/bin:/usr/sbin:/sbin', 'darwin')).toBe(
      true,
    )
    expect(isBareSystemPath('/usr/bin/:/bin/', 'darwin')).toBe(true)
    expect(isBareSystemPath('', 'darwin')).toBe(true)
    expect(isBareSystemPath(undefined, 'darwin')).toBe(true)
    expect(
      isBareSystemPath(
        '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        'linux',
      ),
    ).toBe(true)

    expect(isBareSystemPath('/opt/homebrew/bin:/usr/bin:/bin', 'darwin')).toBe(
      false,
    )
    expect(isBareSystemPath('/tmp/mock-bin:/usr/bin', 'linux')).toBe(false)
    expect(isBareSystemPath('C:\\Windows\\System32', 'win32')).toBe(false)
    expect(isBareSystemPath('', 'win32')).toBe(false)
  })

  test('parseLoginShellPath extracts PATH between sentinel markers despite noisy startup output', () => {
    const out =
      'Last login: Sun Dec 20\n__VELA_PATH_START__/opt/homebrew/bin:/Users/test/.bun/bin:/usr/bin__VELA_PATH_END__\nbye\n'
    expect(parseLoginShellPath(out)).toBe(
      '/opt/homebrew/bin:/Users/test/.bun/bin:/usr/bin',
    )
    expect(parseLoginShellPath('no markers here')).toBe('')
    expect(parseLoginShellPath('__VELA_PATH_START__unclosed')).toBe('')
  })

  test('collectHydratedPathDirs prioritizes login shell & user dirs over bare GUI system PATH and preserves non-bare caller PATH', () => {
    const fakeHome = mkdtempSync(path.join(tmpdir(), 'vela-login-path-'))
    tempDirs.push(fakeHome)
    mkdirSync(path.join(fakeHome, '.bun', 'bin'), { recursive: true })
    mkdirSync(
      path.join(fakeHome, '.nvm', 'versions', 'node', 'v9.0.0', 'bin'),
      {
        recursive: true,
      },
    )
    mkdirSync(
      path.join(fakeHome, '.nvm', 'versions', 'node', 'v24.20.0', 'bin'),
      { recursive: true },
    )

    const bareDirs = collectHydratedPathDirs({
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
      homeDir: fakeHome,
      platform: 'darwin',
      loginPath: '/opt/homebrew/bin:./relative-ignored:/usr/bin',
      filterExistingFallbacks: true,
      dirExists: (dir) =>
        dir === path.join(fakeHome, '.bun', 'bin') ||
        dir === '/usr/local/bin' ||
        dir.includes('/.nvm/versions/node/'),
    })
    expect(bareDirs.indexOf('/opt/homebrew/bin')).toBe(0)
    expect(bareDirs).not.toContain('./relative-ignored')
    expect(bareDirs.indexOf(path.join(fakeHome, '.bun', 'bin'))).toBeLessThan(
      bareDirs.indexOf('/usr/bin'),
    )
    expect(
      bareDirs.indexOf(
        path.join(fakeHome, '.nvm', 'versions/node/v24.20.0/bin'),
      ),
    ).toBeLessThan(bareDirs.indexOf('/usr/local/bin'))
    expect(
      bareDirs.indexOf(
        path.join(fakeHome, '.nvm', 'versions', 'node', 'v24.20.0', 'bin'),
      ),
    ).toBeLessThan(
      bareDirs.indexOf(
        path.join(fakeHome, '.nvm', 'versions', 'node', 'v9.0.0', 'bin'),
      ),
    )

    const terminalDirs = collectHydratedPathDirs({
      env: { PATH: '/custom/test-bin:/usr/bin:/bin' },
      homeDir: fakeHome,
      platform: 'darwin',
      loginPath: '/opt/homebrew/bin:/usr/bin',
      filterExistingFallbacks: true,
      dirExists: () => false,
    })
    expect(terminalDirs[0]).toBe('/custom/test-bin')
    expect(terminalDirs).toContain('/opt/homebrew/bin')
  })

  test('hydrateDesktopProcessPath hydrates bare GUI PATH and skips probe for non-bare caller PATH', async () => {
    const guiEnv: Record<string, string | undefined> = {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    }
    let probeCalls = 0
    const hydrated = await hydrateDesktopProcessPath({
      env: guiEnv,
      homeDir: '/fixture/home',
      platform: 'darwin',
      probeLoginPath: async () => {
        probeCalls += 1
        return '/fixture/home/.local/bin:/opt/homebrew/bin:/usr/bin'
      },
      dirExists: (dir) => dir === '/fixture/home/.bun/bin',
      nvmDirs: [],
    })
    expect(probeCalls).toBe(1)
    expect(guiEnv.PATH).toBe(hydrated)
    const parts = hydrated.split(':')
    expect(parts.indexOf('/opt/homebrew/bin')).toBeLessThan(
      parts.indexOf('/usr/bin'),
    )
    expect(parts.indexOf('/fixture/home/.bun/bin')).toBeLessThan(
      parts.indexOf('/usr/bin'),
    )

    // Subsequent call on already-hydrated PATH is a 0ms no-op
    const second = await hydrateDesktopProcessPath({
      env: guiEnv,
      homeDir: '/fixture/home',
      platform: 'darwin',
      probeLoginPath: async () => {
        probeCalls += 1
        return '/should/not/run'
      },
      dirExists: () => false,
      nvmDirs: [],
    })
    expect(probeCalls).toBe(1)
    expect(second).toBe(hydrated)

    // When login-shell probe returns empty (failure/timeout), existing fallback dirs still beat /usr/bin
    const fallbackEnv: Record<string, string | undefined> = {
      PATH: '/usr/bin:/bin',
    }
    const fallbackHydrated = await hydrateDesktopProcessPath({
      env: fallbackEnv,
      homeDir: '/fixture/home',
      platform: 'darwin',
      probeLoginPath: async () => '',
      dirExists: (dir) =>
        dir === '/opt/homebrew/bin' || dir === '/fixture/home/.bun/bin',
      nvmDirs: [],
    })
    const fbParts = fallbackHydrated.split(':')
    expect(fbParts[0]).toBe('/fixture/home/.bun/bin')
    expect(fbParts[1]).toBe('/opt/homebrew/bin')
    expect(fbParts.indexOf('/opt/homebrew/bin')).toBeLessThan(
      fbParts.indexOf('/usr/bin'),
    )

    // Non-bare terminal/test PATH is untouched without probing
    const termEnv: Record<string, string | undefined> = {
      PATH: '/tmp/custom-bin:/usr/bin:/bin',
    }
    let termProbeCalls = 0
    const untouched = await hydrateDesktopProcessPath({
      env: termEnv,
      platform: 'darwin',
      probeLoginPath: async () => {
        termProbeCalls += 1
        return '/opt/homebrew/bin'
      },
    })
    expect(termProbeCalls).toBe(0)
    expect(untouched).toBe('/tmp/custom-bin:/usr/bin:/bin')
    expect(termEnv.PATH).toBe('/tmp/custom-bin:/usr/bin:/bin')
  })

  test('probeLoginShellPathAsync ignores stdin/stderr, avoids cache poisoning on custom env, and shares process.env cache with sync lookup', async () => {
    expect(await probeLoginShellPathAsync({ SHELL: 'relative-sh' })).toBe('')
    expect(readLoginShellPathSync({ SHELL: 'relative-sh' })).toBe('')

    if (process.platform !== 'win32') {
      // Custom shell that reads stdin (`cat`) and writes stderr must complete immediately (not stall for timeout).
      const dir = mkdtempSync(path.join(tmpdir(), 'vela-stdin-shell-'))
      tempDirs.push(dir)
      const mockShell = path.join(dir, 'stdin-reading-shell.sh')
      writeFileSync(
        mockShell,
        '#!/bin/sh\ncat >/dev/null\necho "noisy stderr" >&2\nprintf "__VELA_PATH_START__/custom/stdin-safe/bin:/usr/bin__VELA_PATH_END__"\n',
      )
      chmodSync(mockShell, 0o755)

      const startedAt = Date.now()
      const probedCustom = await probeLoginShellPathAsync(
        { SHELL: mockShell },
        { timeoutMs: 4_000 },
      )
      expect(probedCustom).toBe('/custom/stdin-safe/bin:/usr/bin')
      expect(Date.now() - startedAt).toBeLessThan(3_500)

      // Custom env probe did not poison process.env cache; process.env async/sync probes share cache.
      const prevShell = process.env.SHELL
      try {
        process.env.SHELL = mockShell
        resetLoginShellPathCache()
        const fromProcessAsync = await probeLoginShellPathAsync()
        expect(fromProcessAsync).toBe('/custom/stdin-safe/bin:/usr/bin')
        process.env.SHELL = '/nonexistent/should-not-run'
        expect(readLoginShellPathSync()).toBe('/custom/stdin-safe/bin:/usr/bin')
      } finally {
        if (prevShell === undefined) delete process.env.SHELL
        else process.env.SHELL = prevShell
      }
    }
  })
})
