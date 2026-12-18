import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  classifySocketError,
  parseConfigSocket,
  parseLoginShellHerdrEnv,
  resolveHerdrSocket,
  resolveHerdrSocketAsync,
} from '../src/main/herdr/socket.ts'

const temps: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync('/tmp/vh-sock-')
  temps.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('herdr 5-level socket discovery', () => {
  test('honors VELA_HERDR_SOCKET disable sentinels', () => {
    for (const value of ['off', 'OFF', 'disabled', '0', ' off ']) {
      expect(
        resolveHerdrSocket({
          env: { VELA_HERDR_SOCKET: value, HC_SOCKET: '/tmp/ignored.sock' },
          userRuntimeDir: null,
        }),
      ).toEqual({ kind: 'disabled' })
    }
  })

  test('level 1: VELA_HERDR_SOCKET and HC_SOCKET override config.toml', () => {
    const root = makeTempDir()
    const cfgDir = join(root, 'cfg', 'herdr-core')
    mkdirSync(cfgDir, { recursive: true })
    writeFileSync(join(cfgDir, 'config.toml'), 'socket = "/from/config.sock"\n')

    expect(
      resolveHerdrSocket({
        env: {
          VELA_HERDR_SOCKET: '/from/vela.sock',
          HC_SOCKET: '/from/hc.sock',
          XDG_CONFIG_HOME: join(root, 'cfg'),
        },
        home: root,
        platform: 'linux',
        userRuntimeDir: null,
      }),
    ).toEqual({
      kind: 'socket',
      path: '/from/vela.sock',
      session: 'default',
      source: 'vela-env',
    })

    expect(
      resolveHerdrSocket({
        env: {
          HC_SOCKET: '/from/hc.sock',
          HC_SESSION: 'work',
          XDG_CONFIG_HOME: join(root, 'cfg'),
        },
        home: root,
        platform: 'linux',
        userRuntimeDir: null,
      }),
    ).toEqual({
      kind: 'socket',
      path: '/from/hc.sock',
      session: 'work',
      source: 'hc-env',
    })
  })

  test('level 2: reads top-level socket from config.toml and ignores sections', () => {
    const root = makeTempDir()
    const cfgDir = join(root, 'cfg', 'herdr-core')
    mkdirSync(cfgDir, { recursive: true })
    writeFileSync(
      join(cfgDir, 'config.toml'),
      '\uFEFF# comment\nsocket = "/custom/hc.sock" # inline\n[other]\nsocket = "/nope.sock"\n',
    )
    expect(
      resolveHerdrSocket({
        env: { XDG_CONFIG_HOME: join(root, 'cfg'), XDG_RUNTIME_DIR: '/run/x' },
        home: root,
        platform: 'linux',
        userRuntimeDir: null,
      }),
    ).toEqual({
      kind: 'socket',
      path: '/custom/hc.sock',
      session: 'default',
      source: 'config',
    })

    expect(parseConfigSocket("socket = '/literal/path.sock'\n")).toBe(
      '/literal/path.sock',
    )
    expect(
      parseConfigSocket('[section]\nsocket = "/ignored.sock"\n'),
    ).toBeNull()
    expect(
      parseConfigSocket(
        'note = """\nsocket = "/inside-multiline.sock"\n"""\nsocket = "/real.sock"\n',
      ),
    ).toBe('/real.sock')
    expect(parseConfigSocket('socket = ""\n')).toBeNull()
    expect(parseConfigSocket('socket = "/bad" trailing\n')).toBeNull()
    expect(parseConfigSocket('socket = "/a\\"b/c.sock"\n')).toBe('/a"b/c.sock')
  })

  test('levels 3, 4, and 5: XDG_RUNTIME_DIR -> /run/user/<uid> -> XDG_STATE_HOME', () => {
    const root = makeTempDir()
    expect(
      resolveHerdrSocket({
        env: { XDG_RUNTIME_DIR: '/run/custom', HC_SESSION: 'dev' },
        home: root,
        platform: 'linux',
        userRuntimeDir: '/run/user/501',
      }),
    ).toEqual({
      kind: 'socket',
      path: '/run/custom/herdr-core/dev.sock',
      session: 'dev',
      source: 'runtime',
    })

    expect(
      resolveHerdrSocket({
        env: { HC_SESSION: 'dev' },
        home: root,
        platform: 'linux',
        userRuntimeDir: '/run/user/501',
      }),
    ).toEqual({
      kind: 'socket',
      path: '/run/user/501/herdr-core/dev.sock',
      session: 'dev',
      source: 'run-user',
    })

    expect(
      resolveHerdrSocket({
        env: { XDG_STATE_HOME: '/state/root', HC_SESSION: 'dev' },
        home: root,
        platform: 'darwin',
        userRuntimeDir: null,
      }),
    ).toEqual({
      kind: 'socket',
      path: '/state/root/herdr-core/dev/dev.sock',
      session: 'dev',
      source: 'state',
    })

    expect(
      resolveHerdrSocket({
        env: { HOME: '/Users/example' },
        platform: 'darwin',
        userRuntimeDir: null,
      }),
    ).toEqual({
      kind: 'socket',
      path: '/Users/example/.local/state/herdr-core/default/default.sock',
      session: 'default',
      source: 'state',
    })
  })

  test('classifies ENOENT vs ECONNREFUSED vs generic errors', () => {
    expect(
      classifySocketError(
        Object.assign(new Error('nope'), { code: 'ENOENT' }),
        '/tmp/x.sock',
      ).kind,
    ).toBe('missing')
    expect(
      classifySocketError(
        Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
        '/tmp/x.sock',
      ).kind,
    ).toBe('stale')
    expect(
      classifySocketError(
        Object.assign(new Error('denied'), { code: 'EACCES' }),
        '/tmp/x.sock',
      ).kind,
    ).toBe('error')
  })

  test('login-shell fallback parses allowlisted env vars and triggers only when default socket is missing', () => {
    expect(
      parseLoginShellHerdrEnv(
        'noise before\n__VELA_HC_ENV_START__\nHC_SOCKET=/custom/shell.sock\nHC_SESSION=work\nUNRELATED=ignored\nPATH=/usr/bin\n__VELA_HC_ENV_END__\nafter\n',
      ),
    ).toEqual({
      HC_SOCKET: '/custom/shell.sock',
      HC_SESSION: 'work',
    })
    expect(parseLoginShellHerdrEnv('no sentinel here\nHC_SOCKET=/x\n')).toEqual(
      {},
    )

    // When default socket already exists, login-shell fallback is NOT used.
    expect(
      resolveHerdrSocket({
        env: { HOME: '/Users/example' },
        platform: 'darwin',
        userRuntimeDir: null,
        socketExists: () => true,
        loginShellEnv: { HC_SOCKET: '/from/login.sock' },
      }),
    ).toEqual({
      kind: 'socket',
      path: '/Users/example/.local/state/herdr-core/default/default.sock',
      session: 'default',
      source: 'state',
    })

    // When default socket is missing, login-shell HC_SOCKET/HC_SESSION resolves cleanly.
    expect(
      resolveHerdrSocket({
        env: { HOME: '/Users/example' },
        platform: 'darwin',
        userRuntimeDir: null,
        socketExists: () => false,
        loginShellEnv: { HC_SOCKET: '/from/login.sock', HC_SESSION: 'work' },
      }),
    ).toEqual({
      kind: 'socket',
      path: '/from/login.sock',
      session: 'work',
      source: 'hc-env',
    })

    // Login-shell XDG_STATE_HOME + HC_SESSION resolves cleanly when default socket is missing.
    expect(
      resolveHerdrSocket({
        env: { HOME: '/Users/example' },
        platform: 'darwin',
        userRuntimeDir: null,
        socketExists: () => false,
        loginShellEnv: { XDG_STATE_HOME: '/custom/state', HC_SESSION: 'work' },
      }),
    ).toEqual({
      kind: 'socket',
      path: '/custom/state/herdr-core/work/work.sock',
      session: 'work',
      source: 'state',
    })

    // Explicit process HC_SOCKET still wins over login-shell env even when socket does not exist yet.
    expect(
      resolveHerdrSocket({
        env: { HOME: '/Users/example', HC_SOCKET: '/explicit/hc.sock' },
        platform: 'darwin',
        userRuntimeDir: null,
        socketExists: () => false,
        loginShellEnv: { HC_SOCKET: '/from/login.sock' },
      }),
    ).toEqual({
      kind: 'socket',
      path: '/explicit/hc.sock',
      session: 'default',
      source: 'hc-env',
    })
  })

  test('resolveHerdrSocketAsync resolves login-shell fallback asynchronously without blocking', async () => {
    expect(
      await resolveHerdrSocketAsync({
        env: { HOME: '/Users/example' },
        platform: 'darwin',
        userRuntimeDir: null,
        socketExists: () => false,
        loginShellEnv: { HC_SOCKET: '/async/shell.sock', HC_SESSION: 'dev' },
      }),
    ).toEqual({
      kind: 'socket',
      path: '/async/shell.sock',
      session: 'dev',
      source: 'hc-env',
    })

    expect(
      await resolveHerdrSocketAsync({
        env: { HOME: '/Users/example' },
        platform: 'darwin',
        userRuntimeDir: null,
        socketExists: () => true,
        loginShellEnv: { HC_SOCKET: '/ignored.sock' },
      }),
    ).toEqual({
      kind: 'socket',
      path: '/Users/example/.local/state/herdr-core/default/default.sock',
      session: 'default',
      source: 'state',
    })
  })
})
