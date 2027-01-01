import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { z } from 'zod'
import { resolveSwiftType } from '../../../scripts/host-protocol-swift-models.ts'
import { generateTsProtocolFiles } from '../../../scripts/host-protocol-ts-codegen.ts'
import { buildBridgeLaunchdPlist } from '../scripts/bridge-launchd.ts'
import { checkVelaInternalResolution } from '../scripts/check.ts'
import {
  isTailscaleIpv4,
  loadOrCreateBridgeConfig,
  resolveBindHost,
  rotateBridgeToken,
  verifyBearerHeader,
} from '../src/bridge/auth.ts'
import {
  decodePtyFrame,
  encodePtyFrame,
  PTY_FRAME_KIND_AUTO_IN,
  PTY_FRAME_KIND_IN,
  PTY_FRAME_KIND_OUT,
} from '../src/bridge/binary-pty.ts'
import {
  buildBarkRequestUrl,
  buildLarkWebhookSignature,
  buildTerminalDeepLink,
} from '../src/bridge/notify-webhook.ts'
import {
  buildPairingUri,
  detectPairingEndpoint,
  formatPairingInstructions,
  normalizeBridgeBaseUrl,
  parseTailscaleServeUrl,
} from '../src/bridge/pair.ts'
import {
  BridgeRpcError,
  parseBridgeClientFrame,
  toBridgeErrorPayload,
  validateNotificationSettingsPatch,
} from '../src/bridge/protocol.ts'
import { encodeQrMatrix, renderTerminalQr } from '../src/bridge/qr.ts'
import { HcReplyError } from '../src/main/herdr/client.ts'
import {
  BRIDGE_MAX_JSON_BYTES,
  parseBridgeClientFrameFromRaw,
} from '../src/shared/protocol/bridge-contract.ts'
import { timestampMs } from '../src/shared/protocol/common.ts'
import { parseContractRequest } from '../src/shared/protocol/contract.ts'
import { validateAttachControlPayload } from '../src/shared/protocol/herdr-contract.ts'
import { MAX_PUT_BASE64_LENGTH } from '../src/shared/protocol/herdr-input-schemas.ts'
import {
  CANONICAL_PROTOCOL_MODELS,
  HOST_PROTOCOL_CONTRACTS,
} from '../src/shared/protocol/index.ts'
import {
  HERDR_METHODS,
  PROJECTS_METHODS,
  USAGE_METHODS,
  WORKSPACE_INSPECTOR_METHODS,
} from '../src/shared/protocol/methods.ts'
import {
  cleanupTrackedTempDirs,
  makeTrackedTempDir,
} from './support/fixtures.ts'
import { collectTransitiveElectronImports } from './support/test-utils.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  return makeTrackedTempDir(tempDirs, prefix, { realpath: true })
}

afterEach(() => {
  cleanupTrackedTempDirs(tempDirs)
})

describe('Host Bridge isolation, auth, binary PTY, pairing QR, and LaunchAgent', () => {
  test('all bridge modules have zero direct or transitive electron imports', () => {
    const bridgeDir = resolve(import.meta.dir, '../src/bridge')
    const entries = [
      'protocol.ts',
      'binary-pty.ts',
      'qr.ts',
      'auth.ts',
      'intelligent-ui.ts',
      'notify-webhook.ts',
      'server-ws.ts',
      'server-events.ts',
      'server-router.ts',
      'server-http.ts',
      'server.ts',
      'pair-model.ts',
      'pair.ts',
      'cli.ts',
    ].map((file) => join(bridgeDir, file))
    expect(collectTransitiveElectronImports(entries)).toEqual([])
  })

  test('binary PTY codec round-trips exact 3-byte big-endian layout matching Swift PTYFrameCodec', () => {
    const cases = [
      {
        kind: PTY_FRAME_KIND_OUT,
        streamId: 'stream-1',
        payload: new Uint8Array([0x1b, 0x5b, 0x33, 0x32, 0x6d, 0x00, 0xff]),
      },
      {
        kind: PTY_FRAME_KIND_IN,
        streamId: 'remote-mac/t9x:attach',
        payload: new TextEncoder().encode('ls -la\r'),
      },
      {
        kind: PTY_FRAME_KIND_AUTO_IN,
        streamId: 's-unicode-π',
        payload: new Uint8Array(),
      },
    ] as const

    for (const sample of cases) {
      const wire = encodePtyFrame(sample)
      const streamBytes = new TextEncoder().encode(sample.streamId)
      expect(wire.byteLength).toBe(
        3 + streamBytes.byteLength + sample.payload.byteLength,
      )
      expect(wire[0]).toBe(sample.kind)
      expect(wire[1]).toBe((streamBytes.byteLength >>> 8) & 0xff)
      expect(wire[2]).toBe(streamBytes.byteLength & 0xff)

      const decoded = decodePtyFrame(wire)
      expect(decoded.kind).toBe(sample.kind)
      expect(decoded.streamId).toBe(sample.streamId)
      expect(Array.from(decoded.payload)).toEqual(Array.from(sample.payload))
    }

    expect(() =>
      encodePtyFrame({
        kind: PTY_FRAME_KIND_IN,
        streamId: '',
        payload: new Uint8Array(),
      }),
    ).toThrow('streamId must not be empty')
    expect(() =>
      encodePtyFrame({
        kind: PTY_FRAME_KIND_IN,
        streamId: 'a'.repeat(65_536),
        payload: new Uint8Array(),
      }),
    ).toThrow('wire limit')

    expect(() => decodePtyFrame(new Uint8Array())).toThrow('truncated')
    expect(() => decodePtyFrame(new Uint8Array([0x01, 0x00]))).toThrow(
      'truncated',
    )
    expect(() =>
      decodePtyFrame(new Uint8Array([0x04, 0x00, 0x01, 0x61])),
    ).toThrow('Unknown PTY frame kind')
    expect(() =>
      decodePtyFrame(new Uint8Array([0x01, 0x00, 0x00, 0x41])),
    ).toThrow('must not be empty')
    expect(() =>
      decodePtyFrame(new Uint8Array([0x02, 0x00, 0x05, 0x61, 0x62])),
    ).toThrow('streamId is truncated')
    expect(() =>
      decodePtyFrame(new Uint8Array([0x01, 0x00, 0x02, 0xff, 0xfe, 0x20])),
    ).toThrow('valid UTF-8')
  })

  test('auth persists 256-bit Bearer token with 0600 perms, fails loudly on corrupt config, and enforces bind host safety', () => {
    const dir = makeTempDir('vela-bridge-auth-')
    const configPath = join(dir, 'mobile-bridge.json')

    const first = loadOrCreateBridgeConfig({
      configPath,
      serverName: 'Studio Host',
    })
    expect(first.created).toBe(true)
    expect(first.config.token).toMatch(/^[0-9a-f]{64}$/)
    expect(first.config.serverName).toBe('Studio Host')
    if (process.platform !== 'win32') {
      expect(statSync(configPath).mode & 0o777).toBe(0o600)
    }

    const reloaded = loadOrCreateBridgeConfig({ configPath })
    expect(reloaded.created).toBe(false)
    expect(reloaded.config.token).toBe(first.config.token)
    expect(reloaded.config.serverId).toBe(first.config.serverId)

    expect(
      verifyBearerHeader(`Bearer ${first.config.token}`, first.config.token),
    ).toBe(true)
    expect(
      verifyBearerHeader(`bearer ${first.config.token}`, first.config.token),
    ).toBe(true)
    expect(verifyBearerHeader('Bearer wrong', first.config.token)).toBe(false)
    expect(verifyBearerHeader(null, first.config.token)).toBe(false)

    const rotated = rotateBridgeToken({ configPath })
    expect(rotated.config.token).not.toBe(first.config.token)
    expect(rotated.config.serverId).toBe(first.config.serverId)
    expect(
      verifyBearerHeader(
        `Bearer ${rotated.config.token}`,
        rotated.config.token,
      ),
    ).toBe(true)

    writeFileSync(configPath, '{broken json', 'utf8')
    expect(() => loadOrCreateBridgeConfig({ configPath })).toThrow(
      'Malformed Host Bridge config JSON',
    )

    expect(resolveBindHost()).toBe('127.0.0.1')
    expect(resolveBindHost('127.0.0.1')).toBe('127.0.0.1')
    expect(resolveBindHost('localhost')).toBe('localhost')
    expect(resolveBindHost('::1')).toBe('::1')
    expect(resolveBindHost('[::1]')).toBe('::1')
    expect(resolveBindHost('100.64.0.42')).toBe('100.64.0.42')
    for (const disallowed of [
      '0.0.0.0',
      '0',
      '::',
      '::0',
      '[::]',
      '0:0:0:0:0:0:0:0',
      '::ffff:0.0.0.0',
      '*',
      '198.51.100.10',
      '192.0.2.5',
      'example.test',
    ]) {
      expect(() => resolveBindHost(disallowed)).toThrow(
        'Refusing to bind Host Bridge',
      )
    }

    expect(isTailscaleIpv4('100.64.0.1')).toBe(true)
    expect(isTailscaleIpv4('100.127.255.254')).toBe(true)
    expect(isTailscaleIpv4('100.63.0.1')).toBe(false)
    expect(isTailscaleIpv4('198.51.100.10')).toBe(false)
    expect(
      resolveBindHost('tailscale', {
        runExec: () => '100.64.0.42\n',
      }),
    ).toBe('100.64.0.42')
    expect(() =>
      resolveBindHost('tailscale', {
        runExec: () => '198.51.100.10\n',
      }),
    ).toThrow('No Tailscale 100.64.0.0/10')
  })

  test('protocol parsers and error classification follow locked §3.1 shapes', () => {
    expect(parseBridgeClientFrame('{"type":"ping"}')).toEqual({ type: 'ping' })
    expect(parseBridgeClientFrame('{"type":"pong"}')).toEqual({ type: 'pong' })
    expect(
      parseBridgeClientFrame(
        '{"type":"req","id":"r1","scope":"bridge","payload":{"method":"getBridgeInfo"}}',
      ),
    ).toEqual({
      type: 'req',
      id: 'r1',
      scope: 'bridge',
      payload: { method: 'getBridgeInfo' },
    })
    expect(
      parseBridgeClientFrame(
        '{"type":"req","id":"r2","scope":"ui","payload":{"method":"compile","source":"<Text>hi</Text>","streaming":false}}',
      ),
    ).toEqual({
      type: 'req',
      id: 'r2',
      scope: 'ui',
      payload: {
        method: 'compile',
        source: '<Text>hi</Text>',
        streaming: false,
      },
    })

    expect(() => parseBridgeClientFrame('not-json')).toThrow('Malformed JSON')
    expect(() =>
      parseBridgeClientFrame(
        '{"type":"req","id":"r1","scope":"other","payload":{}}',
      ),
    ).toThrow('Unsupported request scope')

    expect(
      validateNotificationSettingsPatch({
        barkEnabled: true,
        barkUrl: 'https://bark.example.test/key-1',
        barkGroup: 'Vela',
        larkWebhookUrl: '',
        larkWebhookSecret: '  signing-secret-1  ',
      }),
    ).toEqual({
      barkEnabled: true,
      barkUrl: 'https://bark.example.test/key-1',
      barkGroup: 'Vela',
      larkWebhookUrl: null,
      larkWebhookSecret: 'signing-secret-1',
    })
    expect(
      validateNotificationSettingsPatch({ larkWebhookSecret: '' }),
    ).toEqual({ larkWebhookSecret: null })
    expect(buildLarkWebhookSignature('demo-secret', '1700000000')).toMatch(
      /^[A-Za-z0-9+/=]{44}$/,
    )
    expect(() =>
      validateNotificationSettingsPatch({
        barkUrl: 'https://user:pass@bark.example.test/key',
      }),
    ).toThrow('embedded credentials')
    expect(() =>
      validateNotificationSettingsPatch({ barkUrl: 'ftp://bark.example.test' }),
    ).toThrow('https:// or http://')

    expect(
      toBridgeErrorPayload(new BridgeRpcError('not_configured', 'no channel')),
    ).toEqual({ code: 'not_configured', message: 'no channel' })
    expect(
      toBridgeErrorPayload(new HcReplyError(-32000, 'terminal_not_found')),
    ).toEqual({ code: 'herdr_error', message: 'terminal_not_found' })
    expect(toBridgeErrorPayload(new TypeError('bad field'))).toEqual({
      code: 'invalid_request',
      message: 'bad field',
    })
    expect(toBridgeErrorPayload(new Error('boom'))).toEqual({
      code: 'internal_error',
      message: 'boom',
    })

    expect(buildTerminalDeepLink('remote-mac/t9x')).toBe(
      'vela://terminal/remote-mac%2Ft9x',
    )
    expect(
      buildBarkRequestUrl('https://bark.example.test/key-1/', {
        deepLink: 'vela://terminal/remote-mac%2Ft9x',
        group: 'Vela',
      }),
    ).toBe(
      'https://bark.example.test/key-1?url=vela%3A%2F%2Fterminal%2Fremote-mac%252Ft9x&group=Vela',
    )
  })

  test('pairing URI, Tailscale Serve detection (ignoring Funnel), QR renderer, and LaunchAgent plist', () => {
    expect(
      normalizeBridgeBaseUrl('https://bridge.example.test:8443/v1/ws/'),
    ).toBe('https://bridge.example.test:8443')
    const uri = buildPairingUri({
      baseUrl: 'https://bridge.example.test:8443/',
      token: 'a'.repeat(64),
      name: 'Studio Host',
    })
    expect(uri).toBe(
      `vela://pair?url=https%3A%2F%2Fbridge.example.test%3A8443&token=${'a'.repeat(64)}&name=Studio%20Host`,
    )

    const serveStatus = JSON.stringify({
      AllowFunnel: { 'public.example.test:443': true },
      Web: {
        'public.example.test:443': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:4747' } },
        },
        'private.example.test:8443': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:4747' } },
        },
      },
    })
    expect(parseTailscaleServeUrl(serveStatus, 4747)).toBe(
      'https://private.example.test:8443',
    )

    const detected = detectPairingEndpoint({
      port: 4747,
      bindHost: '127.0.0.1',
      runExec: (_file, args) =>
        args[0] === 'serve' ? serveStatus : '100.64.0.9\n',
    })
    expect(detected).toEqual({
      baseUrl: 'https://private.example.test:8443',
      via: 'tailscale-serve',
    })

    // Loopback bind without Tailscale Serve must fail loudly instead of advertising an unbound Tailscale IP.
    expect(() =>
      detectPairingEndpoint({
        port: 4747,
        bindHost: '127.0.0.1',
        runExec: (_file, args) => (args[0] === 'serve' ? '{}' : '100.64.0.9\n'),
      }),
    ).toThrow('tailscale serve --bg --https=8443 http://127.0.0.1:4747')

    // Direct Tailscale IP is advertised only when bound to tailscale / that Tailscale IP.
    expect(
      detectPairingEndpoint({
        port: 4747,
        bindHost: 'tailscale',
        runExec: (_file, args) => (args[0] === 'serve' ? '{}' : '100.64.0.9\n'),
      }),
    ).toEqual({
      baseUrl: 'http://100.64.0.9:4747',
      via: 'tailscale-ip',
    })
    expect(
      detectPairingEndpoint({
        port: 4747,
        bindHost: '100.64.0.9',
        runExec: () => '{}',
      }),
    ).toEqual({
      baseUrl: 'http://100.64.0.9:4747',
      via: 'tailscale-ip',
    })

    const matrix = encodeQrMatrix(uri)
    expect(matrix.length).toBeGreaterThanOrEqual(21)
    expect(matrix.length).toBe(matrix[0]!.length)
    // Top-left 7x7 finder outer ring and center 3x3 are dark.
    expect(matrix[0]![0]).toBe(true)
    expect(matrix[3]![3]).toBe(true)
    expect(matrix[1]![1]).toBe(false)
    // Fixed dark module at (size - 8, 8).
    expect(matrix[matrix.length - 8]![8]).toBe(true)

    const rendered = renderTerminalQr(uri)
    expect(rendered.split('\n').length).toBeGreaterThan(10)
    const instructions = formatPairingInstructions({
      uri,
      endpoint: { baseUrl: 'http://100.64.0.9:4747', via: 'tailscale-ip' },
      serverName: 'Studio Host',
      port: 4747,
    })
    expect(instructions).toContain('tailscale serve --bg --https=8443')
    expect(instructions).toContain(uri)

    const plist = buildBridgeLaunchdPlist({
      bunPath: '/usr/local/bin/bun',
      desktopDir: '/opt/vela/apps/desktop',
      home: '/var/empty/home',
      host: '127.0.0.1',
      port: 4747,
      velaDir: '/var/empty/home/.vela&test',
    })
    expect(plist).toContain('<string>si.velab.vela-bridge</string>')
    expect(plist).toContain('<string>/usr/local/bin/bun</string>')
    expect(plist).toContain('<string>127.0.0.1</string>')
    expect(plist).toContain('<string>/var/empty/home/.vela&amp;test</string>')
    expect(() =>
      buildBridgeLaunchdPlist({ host: '0.0.0.0', port: 4747 }),
    ).toThrow('Refusing to bind Host Bridge')
    expect(() => buildBridgeLaunchdPlist({ host: '::0', port: 4747 })).toThrow(
      'Refusing to bind Host Bridge',
    )
    expect(() =>
      buildBridgeLaunchdPlist({ host: '198.51.100.10', port: 4747 }),
    ).toThrow('Refusing to bind Host Bridge')
    const tailscalePlist = buildBridgeLaunchdPlist({
      host: 'tailscale',
      port: 4747,
    })
    expect(tailscalePlist).toContain('<string>tailscale</string>')
  })

  test('host protocol contracts stay aligned with static method lists, JSON-Schema export, and zod-free preload', () => {
    expect(Object.keys(HOST_PROTOCOL_CONTRACTS.workspace.methods)).toEqual([
      ...WORKSPACE_INSPECTOR_METHODS,
    ])
    expect(Object.keys(HOST_PROTOCOL_CONTRACTS.herdr.methods)).toEqual([
      ...HERDR_METHODS,
    ])
    expect(Object.keys(HOST_PROTOCOL_CONTRACTS.projects.methods)).toEqual([
      ...PROJECTS_METHODS,
    ])
    expect(Object.keys(HOST_PROTOCOL_CONTRACTS.usage.methods)).toEqual([
      ...USAGE_METHODS,
    ])
    for (const contract of Object.values(HOST_PROTOCOL_CONTRACTS)) {
      for (const schema of Object.values(contract.models)) {
        const jsonSchema = z.toJSONSchema(schema, { io: 'input' })
        expect(jsonSchema).toBeDefined()
      }
    }
    for (const schema of Object.values(CANONICAL_PROTOCOL_MODELS)) {
      const jsonSchema = z.toJSONSchema(schema, { io: 'input' })
      expect(jsonSchema).toBeDefined()
    }
    const workspacePreload = resolve(
      import.meta.dir,
      '../src/preload/workspace-inspector.ts',
    )
    const herdrPreload = resolve(import.meta.dir, '../src/preload/herdr.ts')
    const usagePreload = resolve(import.meta.dir, '../src/preload/usage.ts')
    const methodsFile = resolve(
      import.meta.dir,
      '../src/shared/protocol/methods.ts',
    )
    for (const file of [
      workspacePreload,
      herdrPreload,
      usagePreload,
      methodsFile,
    ]) {
      const source = readFileSync(file, 'utf8')
      const { importedFiles } = ts.preProcessFile(source, true, true)
      expect(importedFiles.some((imp) => imp.fileName === 'zod')).toBe(false)
    }
  })

  test('shared/protocol Zod boundaries reject oversized UTF-8 payloads, control chars, invalid schemes, and missing fields', () => {
    // 1. Bridge client frame byte-length & header bounds (including multi-byte UTF-8 < 16M chars but > 16 MiB bytes).
    const multiByteOverLimit = `{"type":"req","id":"r1","scope":"bridge","payload":{"method":"getBridgeInfo","pad":"${'中'.repeat(6_000_000)}"}}`
    expect(multiByteOverLimit.length).toBeLessThan(BRIDGE_MAX_JSON_BYTES)
    expect(() => parseBridgeClientFrameFromRaw(multiByteOverLimit)).toThrow(
      'byte limit',
    )

    for (const badId of ['', 'a'.repeat(129), 'bad\x00id', 'bad\x7fid']) {
      expect(() =>
        parseBridgeClientFrameFromRaw(
          JSON.stringify({
            type: 'req',
            id: badId,
            scope: 'bridge',
            payload: { method: 'getBridgeInfo' },
          }),
        ),
      ).toThrow('Request id')
    }
    expect(() =>
      parseBridgeClientFrameFromRaw(
        JSON.stringify({ type: 'req', id: 'r1', scope: 'bridge', payload: [] }),
      ),
    ).toThrow('JSON object')
    expect(() =>
      parseBridgeClientFrameFromRaw(
        JSON.stringify({ type: 'attachControl', payload: 'bad' }),
      ),
    ).toThrow('attachControl payload must be an object')

    // 2. Notification webhook URLs reject ws://, wss://, file://, javascript:, control chars, and > 2048 chars.
    for (const badUrl of [
      'ws://bridge.example.test/hook',
      'wss://bridge.example.test/hook',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://bridge.example.test/\nline',
      `https://bridge.example.test/${'a'.repeat(2040)}`,
    ]) {
      expect(() =>
        validateNotificationSettingsPatch({ barkUrl: badUrl }),
      ).toThrow()
    }
    expect(() =>
      validateNotificationSettingsPatch({ barkGroup: 'bad\x1fgroup' }),
    ).toThrow('printable characters')
    expect(() =>
      validateNotificationSettingsPatch({ barkGroup: 'g'.repeat(129) }),
    ).toThrow('printable characters')

    // 3. Workspace Inspector Zod contract rejects traversal, NUL, bad SHAs, out-of-range limits, and missing fields.
    const workspace = HOST_PROTOCOL_CONTRACTS.workspace
    for (const badPath of [
      '../secret',
      'src/../../secret',
      '/etc/passwd',
      'src\\file.ts',
      'bad\0.ts',
    ]) {
      expect(() =>
        parseContractRequest(workspace, {
          method: 'readFile',
          target: { kind: 'herdr', address: 't1' },
          path: badPath,
        }),
      ).toThrow()
    }
    expect(() =>
      parseContractRequest(workspace, {
        method: 'readFile',
        target: { kind: 'session', sessionId: 's1' },
        path: 'README.md',
      }),
    ).toThrow()
    expect(() =>
      parseContractRequest(workspace, {
        method: 'commit',
        target: { kind: 'herdr', address: 't1' },
        message: '   ',
      }),
    ).toThrow('Commit message cannot be empty')
    expect(() =>
      parseContractRequest(workspace, {
        method: 'commit',
        target: { kind: 'herdr', address: 't1' },
        message: 'a'.repeat(64 * 1024 + 1),
      }),
    ).toThrow('exceeds')
    expect(() =>
      parseContractRequest(workspace, {
        method: 'gitCommitDetail',
        target: { kind: 'herdr', address: 't1' },
        sha: 'xyz',
      }),
    ).toThrow('Invalid Git commit SHA')
    expect(() =>
      parseContractRequest(workspace, {
        method: 'gitLog',
        target: { kind: 'herdr', address: 't1' },
        limit: 0,
      }),
    ).toThrow('limit must be an integer')
    expect(() =>
      parseContractRequest(workspace, {
        method: 'stage',
        target: { kind: 'herdr', address: 't1' },
        paths: [],
      }),
    ).toThrow('paths must be')

    // 4. Herdr Zod contract rejects control chars, oversized payloads, bad attachControl bounds, and missing fields.
    const herdr = HOST_PROTOCOL_CONTRACTS.herdr
    expect(() => parseContractRequest(herdr, { method: 'get' })).toThrow(
      'terminal',
    )
    expect(() =>
      parseContractRequest(herdr, { method: 'launchAgent', intent: {} }),
    ).toThrow('agent')
    expect(() =>
      parseContractRequest(herdr, {
        method: 'getModelControl',
        terminal: 't\x85bad',
      }),
    ).toThrow('valid identifier')
    expect(() =>
      parseContractRequest(herdr, {
        method: 'applyModelChange',
        input: {
          terminal: 't1',
          binding: 'b1',
          change: { kind: 'model', model: 'bad model' },
        },
      }),
    ).toThrow('without spaces or control characters')
    expect(() =>
      parseContractRequest(herdr, {
        method: 'put',
        terminal: 't1',
        name: '../evil.png',
        dataBase64: 'AAAA',
      }),
    ).toThrow('plain filename')
    expect(() =>
      parseContractRequest(herdr, {
        method: 'put',
        terminal: 't1',
        name: 'ok.png',
        dataBase64: 'A'.repeat(MAX_PUT_BASE64_LENGTH + 1),
      }),
    ).toThrow('exceeds')
    expect(() =>
      parseContractRequest(herdr, {
        method: 'keys',
        terminal: 't1',
        keys: [],
      }),
    ).toThrow('non-empty array')
    expect(
      parseContractRequest(herdr, {
        method: 'attach',
        streamId: 's1',
        opts: { terminal: 't1', cols: 0, rows: 0, resumed: true },
      }),
    ).toEqual({
      method: 'attach',
      streamId: 's1',
      opts: { terminal: 't1', cols: 0, rows: 0, resumed: true },
    })
    expect(() =>
      parseContractRequest(herdr, {
        method: 'attach',
        streamId: 's1',
        opts: { terminal: 't1', cols: 0, rows: 24 },
      }),
    ).toThrow('cols and rows must both be 0')
    expect(() =>
      validateAttachControlPayload({
        type: 'write',
        streamId: 's1',
        data: new Uint8Array(16 * 1024 * 1024 + 1),
      }),
    ).toThrow('frame limit')
    expect(
      validateAttachControlPayload({
        type: 'resize',
        streamId: 's1',
        cols: 0,
        rows: 0,
      }),
    ).toEqual({
      type: 'resize',
      streamId: 's1',
      cols: 0,
      rows: 0,
    })
    expect(() =>
      validateAttachControlPayload({
        type: 'resize',
        streamId: 's1',
        cols: 0,
        rows: 24,
      }),
    ).toThrow('cols and rows must both be 0')
    expect(() =>
      validateAttachControlPayload({
        type: 'resize',
        streamId: 's1',
        cols: 80,
        rows: 65_536,
      }),
    ).toThrow('rows must be an integer')
  })

  test('bridge CLI entrypoints load without bunfig preload plugins and checkVelaInternalResolution enforces standard tsconfig paths', async () => {
    const desktopRoot = resolve(import.meta.dir, '..')
    const repoRoot = resolve(desktopRoot, '../..')
    const emptyBunfigDir = makeTempDir('vela-bridge-nobunfig-')
    const emptyBunfig = join(emptyBunfigDir, 'bunfig.toml')
    writeFileSync(emptyBunfig, '', 'utf8')

    const runHelp = async (cwd: string, script: string) => {
      const proc = Bun.spawn(
        [
          process.execPath,
          '--no-install',
          '--no-env-file',
          `--config=${emptyBunfig}`,
          script,
          '--help',
        ],
        {
          cwd,
          env: process.env,
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL')
        } catch {
          // Already exited.
        }
      }, 15_000)
      timer.unref?.()
      try {
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ])
        return { exitCode, stdout, stderr }
      } finally {
        clearTimeout(timer)
      }
    }

    const [cli, pair, launchd, fromRepoRoot] = await Promise.all([
      runHelp(desktopRoot, 'src/bridge/cli.ts'),
      runHelp(desktopRoot, 'src/bridge/pair.ts'),
      runHelp(desktopRoot, 'scripts/bridge-launchd.ts'),
      runHelp(repoRoot, 'apps/desktop/src/bridge/cli.ts'),
    ])

    expect(cli.exitCode, cli.stderr).toBe(0)
    expect(cli.stdout).toContain(
      'Usage: bun run --cwd apps/desktop bridge [options]',
    )
    expect(pair.exitCode, pair.stderr).toBe(0)
    expect(pair.stdout).toContain(
      'Usage: bun run --cwd apps/desktop bridge:pair [options]',
    )
    expect(launchd.exitCode, launchd.stderr).toBe(0)
    expect(launchd.stdout).toContain(
      'Usage: bun run --cwd apps/desktop bridge:launchd [options]',
    )
    expect(fromRepoRoot.exitCode, fromRepoRoot.stderr).toBe(0)
    expect(fromRepoRoot.stdout).toContain(
      'Usage: bun run --cwd apps/desktop bridge [options]',
    )

    expect(await checkVelaInternalResolution(desktopRoot)).toEqual([])

    const badRepo = makeTempDir('vela-bridge-bad-paths-')
    const badDesktop = join(badRepo, 'apps', 'desktop')
    mkdirSync(join(badDesktop, 'src', 'bridge'), { recursive: true })
    writeFileSync(
      join(badDesktop, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@/*': ['./src/renderer/*'],
            '@glows777/vela/internal/desktop-installation': [
              '../../packages/vela/dist/shared/desktop-installation.d.ts',
            ],
          },
        },
      }),
      'utf8',
    )
    writeFileSync(
      join(badDesktop, 'bunfig.toml'),
      'preload = ["../../scripts/preload-vela-internal.ts"]\n',
      'utf8',
    )
    writeFileSync(
      join(badRepo, 'bunfig.toml'),
      'preload = ["./scripts/preload-vela-internal.ts"]\n',
      'utf8',
    )
    writeFileSync(
      join(badDesktop, 'src', 'bridge', 'cli.ts'),
      "import '@glows777/vela/internal/shared/oauth-rotation'\n",
      'utf8',
    )
    const badErrors = (await checkVelaInternalResolution(badDesktop)).join('\n')
    expect(badErrors).toContain('@glows777/vela/internal/*')
    expect(badErrors).toContain('@glows777/vela/internal/desktop-installation')
    expect(badErrors).toContain('apps/desktop/bunfig.toml')
    expect(badErrors).toContain('bunfig.toml')
    expect(badErrors).toContain('src/bridge/cli.ts --help failed')
  }, 20_000)

  test('self-describing timestampMs() emits int64 JSON Schema for Swift Int64 and TS codegen stays zero-Zod', () => {
    const sample = z.object({
      createdAt: timestampMs(),
      clearedAt: timestampMs().nullable(),
      expiresAt: timestampMs({
        error: 'expiresAt must be an int',
        min: 0,
        minError: 'expiresAt must be >= 0',
      }).optional(),
      regularCount: z.number().int(),
    })

    expect(() =>
      sample.parse({ createdAt: 1.5, clearedAt: null, regularCount: 1 }),
    ).toThrow()
    expect(() =>
      sample.parse({
        createdAt: 1,
        clearedAt: null,
        expiresAt: -1,
        regularCount: 1,
      }),
    ).toThrow('expiresAt must be >= 0')

    const jsonSchema = z.toJSONSchema(sample, {
      io: 'input',
      unrepresentable: 'any',
    }) as {
      properties: Record<string, Record<string, unknown>>
    }
    expect(resolveSwiftType(jsonSchema.properties.createdAt!)).toEqual({
      swiftType: 'Int64',
      isNullable: false,
    })
    expect(resolveSwiftType(jsonSchema.properties.clearedAt!)).toEqual({
      swiftType: 'Int64?',
      isNullable: true,
    })
    expect(resolveSwiftType(jsonSchema.properties.expiresAt!)).toEqual({
      swiftType: 'Int64',
      isNullable: false,
    })
    expect(resolveSwiftType(jsonSchema.properties.regularCount!)).toEqual({
      swiftType: 'Int',
      isNullable: false,
    })

    const generated = generateTsProtocolFiles()
    expect(generated.map((f) => f.path.split('/').pop())).toEqual([
      'methods.generated.ts',
      'preload-specs.generated.ts',
    ])
    for (const file of generated) {
      const { importedFiles } = ts.preProcessFile(file.content, true, true)
      expect(importedFiles).toEqual([])
    }
  })
})
