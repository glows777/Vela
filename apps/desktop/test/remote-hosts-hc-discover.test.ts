import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type BridgeServerHandle,
  createBridgeServer,
} from '../src/bridge/server.ts'
import {
  BRIDGE_SETUP_HINT,
  discoverRemoteHostViaHc,
  REMOTE_BRIDGE_DISCOVER_NODE_SCRIPT,
  REMOTE_BRIDGE_DISCOVER_PYTHON_SCRIPT,
  RemoteHostDiscoveryError,
  verifyRemoteBridgeHealth,
} from '../src/main/remote-hosts/hc-discover.ts'
import type { HerdrExecOptions, HerdrExecResult } from '../src/shared/herdr.ts'
import { FakeHerdrCore } from './herdr-fake-core.ts'

const activeBridges: BridgeServerHandle[] = []
const activeCores: FakeHerdrCore[] = []
const activeHttpServers: Server[] = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function makeExecResult(
  stdout: string,
  stderr = '',
  code: number | null = 0,
): HerdrExecResult {
  const stdoutBytes = Buffer.from(stdout, 'utf8')
  const stderrBytes = Buffer.from(stderr, 'utf8')
  return {
    stdout,
    stderr,
    stdoutBytes,
    stderrBytes,
    stdoutBase64: stdoutBytes.toString('base64'),
    stderrBase64: stderrBytes.toString('base64'),
    code,
    signal: null,
    truncated: false,
    timed_out: false,
    ms: 12,
  }
}

/** Runs the actual Python 3 or Node discovery script locally against an isolated fake `$HOME`. */
function runLocalProbeScript(
  runtime: 'python3' | 'node',
  homeDir: string,
  extraEnv?: Record<string, string>,
): Record<string, unknown> {
  const args =
    runtime === 'python3'
      ? ['-c', REMOTE_BRIDGE_DISCOVER_PYTHON_SCRIPT]
      : ['-e', REMOTE_BRIDGE_DISCOVER_NODE_SCRIPT]
  const stdout = execFileSync(runtime, args, {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: homeDir,
      ...extraEnv,
    },
    timeout: 5_000,
  })
  return JSON.parse(stdout.trim()) as Record<string, unknown>
}

afterEach(async () => {
  for (const bridge of activeBridges.splice(0)) await bridge.dispose()
  for (const core of activeCores.splice(0)) await core.close()
  for (const srv of activeHttpServers.splice(0)) {
    await new Promise<void>((resolve) => {
      srv.close(() => resolve())
      srv.closeAllConnections?.()
    })
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('hc-discover real Python & Node read-only probe scripts (0600, symlink, hardlink)', () => {
  for (const runtime of ['python3', 'node'] as const) {
    test(`${runtime} probe reads valid 0600 config and rejects missing, symlink, hardlink, and world-readable configs`, () => {
      // 1. Missing ~/.vela/mobile-bridge.json -> not_configured.
      const missingHome = makeTempDir(`vela-rp-probe-missing-${runtime}-`)
      expect(runLocalProbeScript(runtime, missingHome)).toMatchObject({
        ok: false,
        status: 'not_configured',
        reason: 'missing_config',
      })

      // 2. Valid 0600 file -> extracts only serverId, serverName, token (omits webhook secrets).
      const validHome = makeTempDir(`vela-rp-probe-valid-${runtime}-`)
      const velaDir = join(validHome, '.vela')
      mkdirSync(velaDir, { mode: 0o700 })
      const cfgPath = join(velaDir, 'mobile-bridge.json')
      writeFileSync(
        cfgPath,
        JSON.stringify({
          version: 1,
          serverId: 'srv-probe-1',
          serverName: 'Studio Box',
          token: 'probe-token-0123456789abcdef0123456789abcdef',
          notifications: {
            larkWebhookSecret: 'must-not-be-returned',
          },
        }),
        { mode: 0o600 },
      )
      chmodSync(cfgPath, 0o600)
      const validOut = runLocalProbeScript(runtime, validHome, {
        VELA_MOBILE_BRIDGE_PORT: '4848',
      })
      expect(validOut.ok).toBe(true)
      expect(validOut.serverId).toBe('srv-probe-1')
      expect(validOut.serverName).toBe('Studio Box')
      expect(validOut.token).toBe(
        'probe-token-0123456789abcdef0123456789abcdef',
      )
      expect(validOut.configuredPort).toBe(4848)
      expect(JSON.stringify(validOut)).not.toContain('must-not-be-returned')

      // 3. World-readable 0644 -> security_error (unsafe_permissions).
      chmodSync(cfgPath, 0o644)
      expect(runLocalProbeScript(runtime, validHome)).toMatchObject({
        ok: false,
        status: 'security_error',
        reason: 'unsafe_permissions',
        mode: '0644',
      })
      chmodSync(cfgPath, 0o600)

      // 4. Hardlink (nlink === 2) -> security_error (hardlink_rejected).
      const hardlinkTarget = join(validHome, 'hardlink-copy.json')
      linkSync(cfgPath, hardlinkTarget)
      expect(runLocalProbeScript(runtime, validHome)).toMatchObject({
        ok: false,
        status: 'security_error',
        reason: 'hardlink_rejected',
      })
      rmSync(hardlinkTarget)

      // 5. Symlink mobile-bridge.json -> security_error (symlink_rejected).
      const symHome = makeTempDir(`vela-rp-probe-sym-${runtime}-`)
      mkdirSync(join(symHome, '.vela'), { mode: 0o700 })
      symlinkSync(cfgPath, join(symHome, '.vela', 'mobile-bridge.json'))
      expect(runLocalProbeScript(runtime, symHome)).toMatchObject({
        ok: false,
        status: 'security_error',
        reason: 'symlink_rejected',
      })

      // 6. Symlink ~/.vela directory -> security_error (vela_dir_unsafe).
      const symDirHome = makeTempDir(`vela-rp-probe-symdir-${runtime}-`)
      symlinkSync(velaDir, join(symDirHome, '.vela'))
      expect(runLocalProbeScript(runtime, symDirHome)).toMatchObject({
        ok: false,
        status: 'security_error',
        reason: 'vela_dir_unsafe',
      })
    })
  }
})

describe('discoverRemoteHostViaHc endpoint priority, live /v1/health verification, and security guards', () => {
  test('prefers private Tailscale Serve HTTPS (ignoring Funnel), falls back to tailscale ip -4 (4747), then SSH Tailscale IP', async () => {
    const token = 'discover-secret-token-abcdef0123456789abcdef0123456789'
    const serverId = 'srv-tailscale-priority'
    const requestedUrls: string[] = []

    const fakeHealthFetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input)
      requestedUrls.push(url)
      expect((init?.headers as Record<string, string>)?.Authorization).toBe(
        `Bearer ${token}`,
      )
      expect(init?.redirect).toBe('manual')
      return new Response(
        JSON.stringify({
          ok: true,
          bridgeVersion: '0.17.0',
          serverId,
          serverName: 'Mac Mini',
          coreVersion: '0.1.23',
          coreName: 'herdr-core',
          connection: 'connected',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as typeof fetch

    const serveStatusWithFunnelAndPrivate = JSON.stringify({
      AllowFunnel: {
        'public-funnel.tailnet.ts.net:443': true,
      },
      Web: {
        'public-funnel.tailnet.ts.net:443': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:4747' } },
        },
        'private-mini.tailnet.ts.net:8443': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:4747' } },
        },
      },
    })

    const execCalls: HerdrExecOptions[] = []
    const discoveredServe = await discoverRemoteHostViaHc({
      machine: '100.75.47.115',
      machineExec: async (opts) => {
        execCalls.push(opts)
        return makeExecResult(
          JSON.stringify({
            ok: true,
            serverId,
            serverName: 'Mac Mini',
            token,
            hostname: 'mac-mini',
            configuredPort: null,
            tailscaleServeJson: serveStatusWithFunnelAndPrivate,
            tailscaleIpv4s: ['100.75.47.115'],
          }),
        )
      },
      fetchFn: fakeHealthFetch,
    })

    // Verifies shell-free argv execution and private Tailscale Serve priority.
    expect(execCalls[0]?.argv?.[0]).toBe('python3')
    expect(execCalls[0]?.argv?.[1]).toBe('-c')
    expect(execCalls[0]?.line).toBeUndefined()
    expect(discoveredServe.baseUrl).toBe(
      'https://private-mini.tailnet.ts.net:8443',
    )
    expect(discoveredServe.via).toBe('tailscale-serve')
    expect(requestedUrls).toEqual([
      'https://private-mini.tailnet.ts.net:8443/v1/health',
    ])

    // When only Funnel exists in Serve JSON, falls back to tailscale ip -4 + default port 4747.
    requestedUrls.length = 0
    const onlyFunnelServe = JSON.stringify({
      AllowFunnel: { 'public-funnel.tailnet.ts.net:443': true },
      Web: {
        'public-funnel.tailnet.ts.net:443': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:4747' } },
        },
      },
    })
    const discoveredTsIp = await discoverRemoteHostViaHc({
      machine: 'mac-mini',
      machineExec: async () =>
        makeExecResult(
          JSON.stringify({
            ok: true,
            serverId,
            serverName: 'Mac Mini',
            token,
            hostname: 'mac-mini',
            configuredPort: null,
            tailscaleServeJson: onlyFunnelServe,
            tailscaleIpv4s: ['100.88.12.34'],
          }),
        ),
      fetchFn: fakeHealthFetch,
    })
    expect(discoveredTsIp.baseUrl).toBe('http://100.88.12.34:4747')
    expect(discoveredTsIp.via).toBe('tailscale-ip')

    // When tailscale CLI unavailable on remote host, falls back to SSH target IP if Tailscale 100.64.0.0/10.
    requestedUrls.length = 0
    const discoveredSshIp = await discoverRemoteHostViaHc({
      machine: 'mac-mini',
      machineTarget: 'glows777@100.75.47.115',
      machineExec: async () =>
        makeExecResult(
          JSON.stringify({
            ok: true,
            serverId,
            serverName: 'Mac Mini',
            token,
            hostname: 'mac-mini',
            configuredPort: null,
            tailscaleServeJson: null,
            tailscaleIpv4s: [],
          }),
        ),
      fetchFn: fakeHealthFetch,
    })
    expect(discoveredSshIp.baseUrl).toBe('http://100.75.47.115:4747')
    expect(discoveredSshIp.via).toBe('hc-machine-ip')

    // Non-Tailscale LAN SSH IP is NOT used as a plaintext fallback.
    await expect(
      discoverRemoteHostViaHc({
        machine: 'lan-box',
        machineTarget: 'user@192.168.1.50',
        machineExec: async () =>
          makeExecResult(
            JSON.stringify({
              ok: true,
              serverId,
              serverName: 'LAN Box',
              token,
              hostname: 'lan-box',
              configuredPort: null,
              tailscaleServeJson: null,
              tailscaleIpv4s: [],
            }),
          ),
        fetchFn: fakeHealthFetch,
      }),
    ).rejects.toMatchObject({ code: 'no_endpoint' })
  })

  test('falls back from missing python3 to node, rejects unsafe machine names, and returns actionable missing-config error', async () => {
    await expect(
      discoverRemoteHostViaHc({ machine: '--flag-injection' }),
    ).rejects.toMatchObject({ code: 'invalid_machine' })
    await expect(
      discoverRemoteHostViaHc({ machine: 'local' }),
    ).rejects.toMatchObject({ code: 'invalid_machine' })
    await expect(
      discoverRemoteHostViaHc({ machine: 'bad host' }),
    ).rejects.toMatchObject({ code: 'invalid_machine' })

    // Missing python3 falls back cleanly to node -e.
    const seenBins: string[] = []
    const err = await discoverRemoteHostViaHc({
      machine: '100.75.47.115',
      machineExec: async (opts) => {
        seenBins.push(opts.argv?.[0] ?? '')
        if (opts.argv?.[0] === 'python3') {
          return makeExecResult('', 'python3: command not found', 127)
        }
        return makeExecResult(
          JSON.stringify({
            ok: false,
            status: 'not_configured',
            reason: 'missing_config',
          }),
        )
      },
    }).catch((e) => e)
    expect(seenBins).toEqual(['python3', 'node'])
    expect(err).toBeInstanceOf(RemoteHostDiscoveryError)
    expect((err as RemoteHostDiscoveryError).code).toBe('bridge_not_configured')
    expect((err as Error).message).toContain(BRIDGE_SETUP_HINT)

    // Real herdr-core `machine.exec` throws spawn_failed when python3 is absent -> falls back cleanly to node -e.
    const seenThrownBins: string[] = []
    const thrownFallbackErr = await discoverRemoteHostViaHc({
      machine: '100.75.47.115',
      machineExec: async (opts) => {
        seenThrownBins.push(opts.argv?.[0] ?? '')
        if (opts.argv?.[0] === 'python3') {
          throw new Error(
            'cannot start python3: No such file or directory (os error 2)',
          )
        }
        return makeExecResult(
          JSON.stringify({
            ok: false,
            status: 'not_configured',
            reason: 'missing_config',
          }),
        )
      },
    }).catch((e) => e)
    expect(seenThrownBins).toEqual(['python3', 'node'])
    expect(thrownFallbackErr).toBeInstanceOf(RemoteHostDiscoveryError)
    expect((thrownFallbackErr as RemoteHostDiscoveryError).code).toBe(
      'bridge_not_configured',
    )

    // Missing machineExec or disconnected herdr-core fails loudly with exec_failed and NEVER spawns hc CLI.
    const stubBin = makeTempDir('vela-rp-no-hc-spawn-')
    const hcSentinel = join(stubBin, 'hc-called.log')
    const fakeHc = join(stubBin, 'hc')
    writeFileSync(fakeHc, `#!/bin/sh\necho SPAWNED > "${hcSentinel}"\nexit 0\n`)
    chmodSync(fakeHc, 0o755)
    const prevPath = process.env.PATH
    process.env.PATH = `${stubBin}:${prevPath ?? ''}`
    try {
      const noClientErr = await discoverRemoteHostViaHc({
        machine: '100.75.47.115',
      }).catch((e) => e)
      expect(noClientErr).toBeInstanceOf(RemoteHostDiscoveryError)
      expect((noClientErr as RemoteHostDiscoveryError).code).toBe('exec_failed')
      expect((noClientErr as Error).message).toContain('herdr-core')
      expect(
        await Bun.file(hcSentinel)
          .exists()
          .catch(() => false),
      ).toBe(false)

      const disconnectedErr = await discoverRemoteHostViaHc({
        machine: '100.75.47.115',
        machineExec: async () => {
          throw new Error('herdr-core is not connected')
        },
      }).catch((e) => e)
      expect(disconnectedErr).toBeInstanceOf(RemoteHostDiscoveryError)
      expect((disconnectedErr as RemoteHostDiscoveryError).code).toBe(
        'exec_failed',
      )
      expect((disconnectedErr as Error).message).toContain(
        'herdr-core is not connected',
      )
    } finally {
      if (prevPath !== undefined) process.env.PATH = prevPath
      else delete process.env.PATH
    }
  })

  test('verifies live GET /v1/health against real createBridgeServer, enforces serverId match, blocks redirects, and redacts tokens', async () => {
    const dir = makeTempDir('vela-rp-health-live-')
    const core = new FakeHerdrCore()
    activeCores.push(core)
    await core.listen()

    const bridge = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'Verified Bridge',
      configOptions: { configPath: join(dir, 'mobile-bridge.json') },
      herdrOptions: { socketPath: core.socketPath, home: dir },
      enableProjects: false,
    })
    activeBridges.push(bridge)

    // 1. Live /v1/health succeeds when token and serverId match.
    const health = await verifyRemoteBridgeHealth({
      baseUrl: bridge.baseUrl,
      token: bridge.getToken(),
      expectedServerId: bridge.config.serverId,
    })
    expect(health.ok).toBe(true)
    expect(health.serverId).toBe(bridge.config.serverId)
    expect(health.serverName).toBe('Verified Bridge')

    // 2. Rejects serverId mismatch loudly.
    await expect(
      verifyRemoteBridgeHealth({
        baseUrl: bridge.baseUrl,
        token: bridge.getToken(),
        expectedServerId: 'different-server-id',
      }),
    ).rejects.toMatchObject({ code: 'server_id_mismatch' })

    // 3. Rejects 401 without leaking token.
    const wrongTok = 'wrong-health-token-secret-xyz9876543210'
    const authErr = await verifyRemoteBridgeHealth({
      baseUrl: bridge.baseUrl,
      token: wrongTok,
    }).catch((e) => e)
    expect(authErr).toBeInstanceOf(RemoteHostDiscoveryError)
    expect((authErr as RemoteHostDiscoveryError).code).toBe('auth_failed')
    expect((authErr as Error).message).not.toContain(wrongTok)

    // 4. Hard-rejects HTTP 302 redirect and never follows to target.
    const targetCalled = false
    const redirectServer = createServer((_req, res) => {
      res.writeHead(302, { Location: `${bridge.baseUrl}/v1/health` })
      res.end()
    })
    activeHttpServers.push(redirectServer)
    await new Promise<void>((resolve, reject) => {
      redirectServer.once('error', reject)
      redirectServer.listen(0, '127.0.0.1', () => resolve())
    })
    const redirectPort = (redirectServer.address() as AddressInfo).port
    await expect(
      verifyRemoteBridgeHealth({
        baseUrl: `http://127.0.0.1:${redirectPort}`,
        token: bridge.getToken(),
      }),
    ).rejects.toMatchObject({ code: 'redirect_disallowed' })
    expect(targetCalled).toBe(false)

    // 5. Anti-downgrade: if HTTPS Serve endpoint fails with server_id_mismatch, discovery MUST NOT downgrade to HTTP Tailscale IP.
    let fetchCount = 0
    await expect(
      discoverRemoteHostViaHc({
        machine: '100.75.47.115',
        machineExec: async () =>
          makeExecResult(
            JSON.stringify({
              ok: true,
              serverId: 'expected-id',
              serverName: 'Studio',
              token: bridge.getToken(),
              hostname: 'studio',
              configuredPort: null,
              tailscaleServeJson: JSON.stringify({
                Web: {
                  'studio.tailnet.ts.net:8443': {
                    Handlers: { '/': { Proxy: 'http://127.0.0.1:4747' } },
                  },
                },
              }),
              tailscaleIpv4s: ['100.75.47.115'],
            }),
          ),
        fetchFn: (async () => {
          fetchCount += 1
          return new Response(
            JSON.stringify({
              ok: true,
              bridgeVersion: '0.17.0',
              serverId: 'spoofed-different-id',
              serverName: 'Spoof',
              coreVersion: null,
              coreName: null,
              connection: 'connected',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'server_id_mismatch' })
    expect(fetchCount).toBe(1)

    // 6. Redacts secrets from malformed probe JSON & malformed config probe.reason errors.
    const leakedProbeSecret = 'probe-truncated-secret-token-998877665544'
    const malformedProbeErr = await discoverRemoteHostViaHc({
      machine: '100.75.47.115',
      machineExec: async () =>
        makeExecResult(`banner {"ok":true,"token":"${leakedProbeSecret}`),
    }).catch((e) => e)
    expect(malformedProbeErr).toBeInstanceOf(RemoteHostDiscoveryError)
    expect((malformedProbeErr as RemoteHostDiscoveryError).code).toBe(
      'exec_failed',
    )
    expect((malformedProbeErr as Error).message).not.toContain(
      leakedProbeSecret,
    )

    const leakedConfigSecret = 'config-syntax-secret-token-112233445566'
    const malformedCfgErr = await discoverRemoteHostViaHc({
      machine: '100.75.47.115',
      machineExec: async () =>
        makeExecResult(
          JSON.stringify({
            ok: false,
            status: 'invalid_config',
            reason: `Expecting ',' near "token":"${leakedConfigSecret}"`,
          }),
        ),
    }).catch((e) => e)
    expect(malformedCfgErr).toBeInstanceOf(RemoteHostDiscoveryError)
    expect((malformedCfgErr as RemoteHostDiscoveryError).code).toBe(
      'unsafe_config',
    )
    expect((malformedCfgErr as Error).message).not.toContain(leakedConfigSecret)

    // 7. Rejects opaqueredirect responses and cancels unconsumed response bodies on error paths.
    let opaqueCancelled = false
    await expect(
      verifyRemoteBridgeHealth({
        baseUrl: bridge.baseUrl,
        token: bridge.getToken(),
        fetchFn: (async () =>
          ({
            type: 'opaqueredirect',
            status: 0,
            ok: false,
            body: {
              cancel: async () => {
                opaqueCancelled = true
              },
            },
          }) as unknown as Response) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'redirect_disallowed' })
    expect(opaqueCancelled).toBe(true)

    let errorBodyCancelled = false
    await expect(
      verifyRemoteBridgeHealth({
        baseUrl: bridge.baseUrl,
        token: bridge.getToken(),
        fetchFn: (async () =>
          ({
            type: 'basic',
            status: 503,
            ok: false,
            body: {
              cancel: async () => {
                errorBodyCancelled = true
              },
            },
          }) as unknown as Response) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'bridge_unreachable' })
    expect(errorBodyCancelled).toBe(true)
  })
})
