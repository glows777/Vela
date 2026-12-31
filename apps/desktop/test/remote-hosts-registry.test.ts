import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BridgeInfo } from '../src/bridge/protocol.ts'
import {
  type BridgeServerHandle,
  createBridgeServer,
} from '../src/bridge/server.ts'
import {
  createPrivateFileTokenCipher,
  createRemoteHostRegistry,
  createSafeStorageTokenCipher,
  createTokenCipher,
  REMOTE_HOSTS_FILENAME,
  type RemoteHostRegistry,
  type SafeStorageLike,
  type TokenCipher,
} from '../src/main/remote-hosts/registry.ts'
import { FakeHerdrCore, waitFor } from './herdr-fake-core.ts'

const activeRegistries: RemoteHostRegistry[] = []
const activeBridges: BridgeServerHandle[] = []
const activeCores: FakeHerdrCore[] = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function trackRegistry(reg: RemoteHostRegistry): RemoteHostRegistry {
  activeRegistries.push(reg)
  return reg
}

/** Deterministic reversible fake Electron async `safeStorage` (XOR + prefix) for tests. */
function createFakeSafeStorage(
  available = true,
  backend = 'gnome_libsecret',
  hooks?: {
    onProbe?: () => void
    onEncrypt?: () => void
    onDecrypt?: () => Promise<void> | void
  },
): SafeStorageLike {
  return {
    async isAsyncEncryptionAvailable(): Promise<boolean> {
      hooks?.onProbe?.()
      return available
    },
    getSelectedStorageBackend: () => backend,
    async encryptStringAsync(plainText: string): Promise<Buffer> {
      hooks?.onEncrypt?.()
      const raw = Buffer.from(plainText, 'utf8')
      const out = Buffer.alloc(raw.length)
      for (let i = 0; i < raw.length; i++) out[i] = raw[i]! ^ 0x5a
      return Buffer.concat([Buffer.from('ENCv1:'), out])
    },
    async decryptStringAsync(
      encrypted: Buffer,
    ): Promise<{ result: string; shouldReEncrypt: boolean }> {
      await hooks?.onDecrypt?.()
      const prefix = encrypted.subarray(0, 6).toString('utf8')
      if (prefix !== 'ENCv1:') {
        throw new Error('Corrupt ciphertext')
      }
      const body = encrypted.subarray(6)
      const out = Buffer.alloc(body.length)
      for (let i = 0; i < body.length; i++) out[i] = body[i]! ^ 0x5a
      return { result: out.toString('utf8'), shouldReEncrypt: false }
    },
  }
}

afterEach(async () => {
  for (const reg of activeRegistries.splice(0)) reg.dispose()
  for (const bridge of activeBridges.splice(0)) await bridge.dispose()
  for (const core of activeCores.splice(0)) await core.close()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('RemoteHostRegistry encrypted persistence, filesystem hardening, and host lifecycle', () => {
  test('encrypts tokens with safeStorage (0600 file), hides secrets from summaries, deduplicates serverId, and reloads cleanly', async () => {
    const dir = makeTempDir('vela-rp-reg-enc-')
    const safeStorage = createFakeSafeStorage(true)
    const secretToken = 'secret-bridge-token-abcdef0123456789abcdef0123456789'

    let clock = 1_700_000_000_000
    const registry = trackRegistry(
      createRemoteHostRegistry({
        userDataDir: dir,
        safeStorage,
        now: () => (clock += 1000),
      }),
    )
    expect(await registry.load()).toEqual([])
    expect(await registry.resolveStorageMode()).toBe('safeStorage')

    const created = await registry.upsertHost({
      name: 'Mac Studio',
      baseUrl: 'https://studio.tailnet.ts.net:8443/',
      serverId: '99887766-5544-3322-1100-aabbccddeeff',
      token: secretToken,
      source: 'hc_import',
      hcMachine: '100.75.47.115',
    })
    expect(created.id).toBe('998877665544')
    expect(created.baseUrl).toBe('https://studio.tailnet.ts.net:8443')
    expect(created.hasToken).toBe(true)
    expect(created.tokenStorage).toBe('safeStorage')
    // Renderer summary MUST NEVER include token or ciphertext.
    const serializedSummary = JSON.stringify(created)
    expect(serializedSummary).not.toContain(secretToken)
    expect(serializedSummary).not.toContain('credential')
    expect(serializedSummary).not.toContain('payload')

    // Verify 0600 file permissions and zero plaintext token on disk.
    const filePath = join(dir, REMOTE_HOSTS_FILENAME)
    expect(statSync(filePath).mode & 0o777).toBe(0o600)
    const rawDisk = readFileSync(filePath, 'utf8')
    expect(rawDisk).not.toContain(secretToken)
    expect(rawDisk).toContain('"storage": "safeStorage"')

    // Main-process credentials decrypt accurately.
    const creds = await registry.getCredentials(created.id)
    expect(creds).toEqual({
      hostId: created.id,
      name: 'Mac Studio',
      baseUrl: 'https://studio.tailnet.ts.net:8443',
      serverId: '99887766-5544-3322-1100-aabbccddeeff',
      token: secretToken,
    })

    // Re-upserting same serverId updates existing entry in place without duplicating.
    const rotatedSecret =
      'rotated-bridge-token-fedcba9876543210fedcba9876543210'
    const updated = await registry.upsertHost({
      name: 'Mac Studio M4',
      baseUrl: 'http://100.75.47.115:4747',
      serverId: '99887766-5544-3322-1100-aabbccddeeff',
      token: rotatedSecret,
      source: 'pair_uri',
    })
    expect(updated.id).toBe(created.id)
    expect(updated.addedAt).toBe(created.addedAt)
    expect(updated.hcMachine).toBe('100.75.47.115')
    expect(registry.listSummaries().length).toBe(1)

    // Fresh registry instance reloads and decrypts rotated token cleanly.
    const reloaded = trackRegistry(
      createRemoteHostRegistry({ userDataDir: dir, safeStorage }),
    )
    const summaries = await reloaded.load()
    expect(summaries.length).toBe(1)
    expect(summaries[0]!.name).toBe('Mac Studio M4')
    expect(JSON.stringify(summaries)).not.toContain(rotatedSecret)
    expect(await reloaded.getCredentials(created.id)).toMatchObject({
      token: rotatedSecret,
    })

    // Fail-closed: if safeStorage is unavailable, opening a safeStorage-encrypted record refuses to treat ciphertext as plaintext.
    const noKeychainReg = trackRegistry(
      createRemoteHostRegistry({
        userDataDir: dir,
        safeStorage: createFakeSafeStorage(false),
        allowPrivateFileFallback: true,
      }),
    )
    await noKeychainReg.load()
    await expect(noKeychainReg.getCredentials(created.id)).rejects.toThrow(
      /OS keychain encryption is unavailable/,
    )

    // Explicit updateToken + removeHost CRUD.
    const token3 = 'third-token-value-11223344556677889900aabbccddeeff'
    await reloaded.updateToken(created.id, token3, {
      baseUrl: 'https://studio.tailnet.ts.net:8443',
    })
    expect((await reloaded.getCredentials(created.id))?.token).toBe(token3)
    expect(await reloaded.removeHost(created.id)).toBe(true)
    expect(await reloaded.removeHost(created.id)).toBe(false)
    expect(reloaded.listSummaries()).toEqual([])
  })

  test('supports explicit 0600 private_file fallback only when allowed and rejects unavailable keychain when fallback disabled', async () => {
    const dir = makeTempDir('vela-rp-reg-fallback-')
    expect(
      await createSafeStorageTokenCipher(createFakeSafeStorage(false)),
    ).toBeNull()
    await expect(
      createTokenCipher({
        safeStorage: createFakeSafeStorage(false),
        allowPrivateFileFallback: false,
      }),
    ).rejects.toThrow(/private-file fallback is disabled/)

    const fallbackCipher: TokenCipher = createPrivateFileTokenCipher()
    expect(fallbackCipher.mode).toBe('private_file')
    const reg = trackRegistry(
      createRemoteHostRegistry({
        userDataDir: dir,
        cipher: fallbackCipher,
      }),
    )
    expect(await reg.resolveStorageMode()).toBe('private_file')
    const tok = 'headless-private-token-1234567890abcdef1234567890abcdef'
    const summary = await reg.upsertHost({
      name: 'Headless Linux',
      baseUrl: 'http://100.64.10.20:4747',
      serverId: 'linux-server-01',
      token: tok,
      source: 'manual',
    })
    expect(summary.tokenStorage).toBe('private_file')
    expect(JSON.stringify(summary)).not.toContain(tok)
    expect(statSync(reg.filePath).mode & 0o777).toBe(0o600)
    expect((await reg.getCredentials(summary.id))?.token).toBe(tok)
  })

  test('defers safeStorage probing until first encrypt or safeStorage decrypt and deduplicates concurrent client creation', async () => {
    const dir = makeTempDir('vela-rp-reg-lazy-')
    let probeCalls = 0
    let encryptCalls = 0
    let releaseDecrypt: (() => void) | undefined
    const decryptGate = new Promise<void>((resolve) => {
      releaseDecrypt = resolve
    })
    let gateArmed = false

    const safeStorage = createFakeSafeStorage(true, 'gnome_libsecret', {
      onProbe: () => {
        probeCalls += 1
      },
      onEncrypt: () => {
        encryptCalls += 1
      },
      onDecrypt: async () => {
        if (gateArmed) await decryptGate
      },
    })

    // 1. Constructing, loading an empty registry, and connectAll() touch safeStorage 0 times.
    const emptyReg = trackRegistry(
      createRemoteHostRegistry({ userDataDir: dir, safeStorage }),
    )
    expect(probeCalls).toBe(0)
    expect(await emptyReg.load()).toEqual([])
    expect(await emptyReg.connectAll()).toEqual([])
    expect(probeCalls).toBe(0)

    // 2. Loading and reading a private_file-stored host still touches safeStorage 0 times.
    const privSeed = trackRegistry(
      createRemoteHostRegistry({
        userDataDir: dir,
        cipher: createPrivateFileTokenCipher(),
      }),
    )
    const privHost = await privSeed.upsertHost({
      id: 'priv-host',
      name: 'Private Host',
      baseUrl: 'http://127.0.0.1:4747',
      serverId: 'srv-priv',
      token: 'priv-token-0123456789abcdef0123456789abcdef',
      source: 'manual',
    })
    await emptyReg.load()
    expect((await emptyReg.getCredentials(privHost.id))?.token).toBe(
      'priv-token-0123456789abcdef0123456789abcdef',
    )
    expect(probeCalls).toBe(0)

    // 3. First upsertHost lazily probes safeStorage once and caches the cipher.
    const encHost = await emptyReg.upsertHost({
      id: 'enc-host',
      name: 'Encrypted Host',
      baseUrl: 'http://127.0.0.1:4747',
      serverId: 'srv-enc',
      token: 'enc-token-0123456789abcdef0123456789abcdef',
      source: 'manual',
    })
    expect(probeCalls).toBe(1)
    expect(encryptCalls).toBe(1)

    await emptyReg.updateToken(
      encHost.id,
      'enc-token-2-0123456789abcdef0123456789abcdef',
    )
    expect(probeCalls).toBe(1)
    expect(encryptCalls).toBe(2)

    // 4. Concurrent getOrCreateClient() shares a single in-flight creation (no duplicate client leak).
    gateArmed = true
    const p1 = emptyReg.getOrCreateClient(encHost.id)
    const p2 = emptyReg.getOrCreateClient(encHost.id)
    releaseDecrypt?.()
    const [c1, c2] = await Promise.all([p1, p2])
    expect(c1).toBe(c2)

    // 5. Removing a host while async decrypt is pending fails cleanly without creating or leaking a client.
    let releasePending: (() => void) | undefined
    const pendingGate = new Promise<void>((resolve) => {
      releasePending = resolve
    })
    let enteredDecrypt: (() => void) | undefined
    const decryptStarted = new Promise<void>((resolve) => {
      enteredDecrypt = resolve
    })
    const raceReg = trackRegistry(
      createRemoteHostRegistry({
        userDataDir: dir,
        safeStorage: createFakeSafeStorage(true, 'gnome_libsecret', {
          onDecrypt: async () => {
            enteredDecrypt?.()
            await pendingGate
          },
        }),
      }),
    )
    await raceReg.load()
    const pendingClient = raceReg.getOrCreateClient(encHost.id)
    await decryptStarted
    expect(await raceReg.removeHost(encHost.id)).toBe(true)
    releasePending?.()
    await expect(pendingClient).rejects.toThrow(/Unknown remote host/)
    expect(raceReg.getClient(encHost.id)).toBeNull()
  })

  test('hard-rejects symlinks, hardlinks, group/world-readable files, and disallowed URLs', async () => {
    const dir = makeTempDir('vela-rp-reg-hardening-')
    const filePath = join(dir, REMOTE_HOSTS_FILENAME)

    // 1. Rejects symlink on load and upsert.
    const decoy = join(dir, 'decoy.json')
    writeFileSync(decoy, '{"schemaVersion":1,"updatedAt":1,"hosts":[]}\n', {
      mode: 0o600,
    })
    symlinkSync(decoy, filePath)
    const regSym = trackRegistry(createRemoteHostRegistry({ userDataDir: dir }))
    await expect(regSym.load()).rejects.toThrow(/symbolic link/i)
    await expect(
      regSym.upsertHost({
        name: 'Host',
        baseUrl: 'http://127.0.0.1:4747',
        serverId: 'srv-1',
        token: 'tok-1234567890abcdef1234567890abcdef',
        source: 'manual',
      }),
    ).rejects.toThrow(/symbolic link/i)
    rmSync(filePath)

    // 2. Rejects hardlink (nlink > 1) on load and upsert.
    const realFile = join(dir, 'real.json')
    writeFileSync(realFile, '{"schemaVersion":1,"updatedAt":1,"hosts":[]}\n', {
      mode: 0o600,
    })
    chmodSync(realFile, 0o600)
    linkSync(realFile, filePath)
    await expect(regSym.load()).rejects.toThrow(/hard-linked/i)
    await expect(
      regSym.upsertHost({
        name: 'Host',
        baseUrl: 'http://127.0.0.1:4747',
        serverId: 'srv-1',
        token: 'tok-1234567890abcdef1234567890abcdef',
        source: 'manual',
      }),
    ).rejects.toThrow(/hard-linked/i)
    rmSync(filePath)
    rmSync(realFile)

    // 3. Rejects overly permissive 0644 file on load.
    writeFileSync(filePath, '{"schemaVersion":1,"updatedAt":1,"hosts":[]}\n', {
      mode: 0o644,
    })
    chmodSync(filePath, 0o644)
    await expect(regSym.load()).rejects.toThrow(/unsafe permissions 0644/i)
    rmSync(filePath)

    // 4. Rejects plaintext public URL and reserved 'local' ID.
    await expect(
      regSym.upsertHost({
        name: 'Bad',
        baseUrl: 'http://192.168.1.10:4747',
        serverId: 'srv-bad',
        token: 'tok-1234567890abcdef1234567890abcdef',
        source: 'manual',
      }),
    ).rejects.toThrow(TypeError)
    await expect(
      regSym.upsertHost({
        id: 'local',
        name: 'Bad',
        baseUrl: 'http://127.0.0.1:4747',
        serverId: 'srv-local',
        token: 'tok-1234567890abcdef1234567890abcdef',
        source: 'manual',
      }),
    ).rejects.toThrow(TypeError)
  })

  test('manages live RemoteHostBridgeClient lifecycle against real createBridgeServer with zero leaks on remove/dispose', async () => {
    const dir = makeTempDir('vela-rp-reg-live-')
    const core = new FakeHerdrCore()
    activeCores.push(core)
    await core.listen()

    const bridge = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'Live Remote',
      configOptions: { configPath: join(dir, 'mobile-bridge.json') },
      herdrOptions: { socketPath: core.socketPath, home: dir },
      enableProjects: false,
    })
    activeBridges.push(bridge)

    const reg = trackRegistry(
      createRemoteHostRegistry({
        userDataDir: dir,
        safeStorage: createFakeSafeStorage(true),
      }),
    )

    const events: string[] = []
    reg.subscribe((summaries) => {
      events.push(summaries.map((s) => `${s.id}:${s.status.state}`).join(','))
    })

    const added = await reg.upsertHost({
      name: 'Live Remote',
      baseUrl: bridge.baseUrl,
      serverId: bridge.config.serverId,
      token: bridge.getToken(),
      source: 'pair_uri',
    })

    const client = await reg.connectHost(added.id)
    expect(client.isConnected()).toBe(true)
    expect(reg.getSummary(added.id)?.status.state).toBe('connected')
    expect(bridge.getClientCount()).toBe(1)
    expect(events.some((line) => line.includes(`${added.id}:connected`))).toBe(
      true,
    )

    // Removing host immediately disposes its live WS client.
    expect(await reg.removeHost(added.id)).toBe(true)
    expect(reg.getClient(added.id)).toBeNull()
    await waitFor(
      () => bridge.getClientCount() === 0,
      2_000,
      'removed host closes live bridge socket',
    )
  })

  test('reconnects live client to new endpoint on updateToken/upsertHost baseUrl change and serializes concurrent mutations', async () => {
    const dir = makeTempDir('vela-rp-reg-rebind-')
    const core = new FakeHerdrCore()
    activeCores.push(core)
    await core.listen()

    const bridgeA = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'Bridge A',
      configOptions: { configPath: join(dir, 'bridge-a.json') },
      herdrOptions: { socketPath: core.socketPath, home: dir },
      enableProjects: false,
    })
    const bridgeB = await createBridgeServer({
      host: '127.0.0.1',
      port: 0,
      serverName: 'Bridge B',
      configOptions: { configPath: join(dir, 'bridge-b.json') },
      herdrOptions: { socketPath: core.socketPath, home: dir },
      enableProjects: false,
    })
    activeBridges.push(bridgeA, bridgeB)

    const safeStorage = createFakeSafeStorage(true)
    const reg = trackRegistry(
      createRemoteHostRegistry({ userDataDir: dir, safeStorage }),
    )
    const host = await reg.upsertHost({
      id: 'switchable',
      name: 'Bridge A',
      baseUrl: bridgeA.baseUrl,
      serverId: bridgeA.config.serverId,
      token: bridgeA.getToken(),
      source: 'manual',
    })

    const client = await reg.connectHost(host.id)
    const infoA = await client.request<BridgeInfo>('bridge', {
      method: 'getBridgeInfo',
    })
    expect(infoA.serverId).toBe(bridgeA.config.serverId)
    expect(bridgeA.getClientCount()).toBe(1)

    // Updating baseUrl + token on a connected host must tear down the old socket and reconnect to Bridge B.
    await reg.updateToken(host.id, bridgeB.getToken(), {
      baseUrl: bridgeB.baseUrl,
      name: 'Bridge B',
    })
    await waitFor(
      () =>
        bridgeA.getClientCount() === 0 &&
        bridgeB.getClientCount() === 1 &&
        client.isConnected(),
      2_000,
      'live client rebound from Bridge A to Bridge B',
    )
    const connectedAfterRebind = await reg.connectHost(host.id)
    expect(connectedAfterRebind).toBe(client)
    const infoB = await client.request<BridgeInfo>('bridge', {
      method: 'getBridgeInfo',
    })
    expect(infoB.serverId).toBe(bridgeB.config.serverId)

    // Overlapping load/upsert/updateToken/remove calls serialize cleanly with disk === memory.
    const [h1, , h2] = await Promise.all([
      reg.upsertHost({
        id: 'conc-1',
        name: 'Host 1',
        baseUrl: 'http://100.64.0.11:4747',
        serverId: 'srv-conc-1',
        token: 'tok-conc-1-0123456789abcdef0123456789abcdef',
        source: 'manual',
      }),
      reg.load(),
      reg.upsertHost({
        id: 'conc-2',
        name: 'Host 2',
        baseUrl: 'http://100.64.0.12:4747',
        serverId: 'srv-conc-2',
        token: 'tok-conc-2-0123456789abcdef0123456789abcdef',
        source: 'manual',
      }),
    ])
    expect(h1.id).toBe('conc-1')
    expect(h2.id).toBe('conc-2')
    const memIds = reg
      .listSummaries()
      .map((s) => s.id)
      .sort()
    expect(memIds).toEqual(['conc-1', 'conc-2', 'switchable'])

    const verifyDisk = trackRegistry(
      createRemoteHostRegistry({ userDataDir: dir, safeStorage }),
    )
    const diskIds = (await verifyDisk.load()).map((s) => s.id).sort()
    expect(diskIds).toEqual(memIds)
  })
})
