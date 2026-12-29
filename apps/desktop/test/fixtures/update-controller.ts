import { mock } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'vela-upd-ctrl-'))
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const pin = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
;(globalThis as Record<string, unknown>).__VELA_DESKTOP_UPDATE_PUBLIC_KEY__ =
  pin
;(globalThis as Record<string, unknown>).__VELA_APP_VERSION__ = '1.0.0'
;(globalThis as Record<string, unknown>).__VELA_SDK_VERSION__ = '0.12.0'

const { desktopAssets } = await import('../../src/main/updates/feed.ts')

const archiveBytes = Buffer.from('fake-signed-archive-payload')
const archiveSha = createHash('sha256').update(archiveBytes).digest('hex')
const metadata = {
  schema: 1,
  version: '1.1.0',
  channel: 'stable',
  coreVersion: '0.12.0',
  protocolVersion: 10,
  assets: desktopAssets('1.1.0').map(({ name: _name, ...asset }) => ({
    ...asset,
    size: archiveBytes.length,
    sha256: archiveSha,
  })),
}
const payload = JSON.stringify(metadata)
const envelope = {
  payload,
  signature: sign(null, Buffer.from(payload), privateKey).toString('base64'),
}
const expectedAssetUrl = desktopAssets('1.1.0').find(
  (a) =>
    a.platform === process.platform &&
    a.arch === process.arch &&
    a.format === 'tar.gz',
)?.url
assert.ok(
  expectedAssetUrl,
  `unsupported test platform ${process.platform}-${process.arch}`,
)

const capturedPath = join(dir, 'captured.json')
writeFileSync(
  join(dir, 'desktop-update.mjs'),
  `
import { readFileSync, writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({
  argv: process.argv.slice(2),
  runAsNode: process.env.ELECTRON_RUN_AS_NODE,
  envelopePath: process.env.VELA_UPDATE_STAGED_ENVELOPE,
  archivePath: process.env.VELA_UPDATE_STAGED_ARCHIVE,
  envelope: JSON.parse(readFileSync(process.env.VELA_UPDATE_STAGED_ENVELOPE, 'utf8')),
  archiveBase64: readFileSync(process.env.VELA_UPDATE_STAGED_ARCHIVE).toString('base64'),
}))
process.on('message', (msg) => {
  if (msg === 'cancel') process.exit(0)
})
process.send?.({ phase: 'preparing', message: 'worker-ready' })
`,
)

const netFetchUrls: string[] = []
const netFetchInits: Array<Record<string, unknown> | undefined> = []
let hangDownload = false
let downgradeDownload = false
let downgradedBodyCancelled = false
let downloadStarted!: () => void
const handlers = new Map<string, (event: unknown, arg?: unknown) => unknown>()
const sentUpdates: Array<{ phase: string; message: string }> = []

globalThis.fetch = (async () => {
  throw new Error('global fetch must not be called by updates/controller.ts')
}) as unknown as typeof fetch

const fakeWin = {
  isDestroyed: () => false,
  webContents: {
    mainFrame: {},
    isLoading: () => false,
    send: (channel: string, state: { phase: string; message: string }) => {
      if (channel === 'vela:desktop-update') sentUpdates.push(state)
    },
  },
}

mock.module('@glows777/vela/internal/shared/environment', () => ({
  entryEnvironment: { name: 'Vela' },
}))
mock.module('@glows777/vela/internal/shared/desktop-installation', () => ({
  currentDesktopInstallation: () => ({
    root: dir,
    executable: process.execPath,
    resources: dir,
    cli: join(dir, 'cli.mjs'),
    daemon: join(dir, 'daemon.mjs'),
    version: '1.0.0',
    coreVersion: '0.12.0',
  }),
  requireWritableDesktop: () => {},
}))
mock.module('@glows777/vela/internal/updates/coordinator', () => ({
  readUpdate: () => undefined,
}))
mock.module('electron', () => ({
  app: {
    getPath: () => dir,
    isPackaged: true,
    getVersion: () => '1.0.0',
    setName: () => {},
    setAboutPanelOptions: () => {},
  },
  BrowserWindow: {
    getAllWindows: () => [fakeWin],
    fromWebContents: () => fakeWin,
  },
  ipcMain: {
    handle: (ch: string, fn: (event: unknown, arg?: unknown) => unknown) =>
      handlers.set(ch, fn),
    on: () => {},
    removeListener: () => {},
  },
  net: {
    isOnline: () => false,
    fetch: async (url: string, init?: RequestInit) => {
      netFetchUrls.push(url)
      netFetchInits.push(init as Record<string, unknown> | undefined)
      if (url.includes('api.github.com')) {
        return Response.json([
          { tag_name: 'desktop-v1.1.0', prerelease: false, draft: false },
        ])
      }
      if (url.endsWith('desktop-update.json')) {
        return Response.json(envelope)
      }
      if (url === expectedAssetUrl) {
        if (hangDownload) {
          downloadStarted()
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(
                Object.assign(new Error('Aborted'), { name: 'AbortError' }),
              ),
            )
          })
        }
        if (downgradeDownload) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(archiveBytes)
              controller.close()
            },
            cancel() {
              downgradedBodyCancelled = true
            },
          })
          const res = new Response(stream)
          Object.defineProperty(res, 'url', {
            value: 'http://insecure.example/update.tar.gz',
          })
          return res
        }
        return new Response(archiveBytes)
      }
      return new Response(null, { status: 404 })
    },
  },
  safeStorage: {},
  shell: { openExternal: async () => {} },
  dialog: {},
  Menu: { setApplicationMenu: () => {}, buildFromTemplate: () => ({}) },
}))

const { setupUpdates } = await import('../../src/main/updates/controller.ts')
const ipcEvent = {
  sender: fakeWin.webContents,
  senderFrame: fakeWin.webContents.mainFrame,
}
const invoke = (action: unknown) =>
  handlers.get('vela:desktop-update')!(ipcEvent, action)
const waitFor = async (pred: () => boolean) => {
  for (let i = 0; i < 200; i++) {
    if (pred()) return
    await Bun.sleep(10)
  }
  throw new Error(
    `Timed out waiting for update controller state: ${JSON.stringify(sentUpdates)}`,
  )
}

try {
  const updates = setupUpdates({
    show: () => fakeWin as never,
    quit: async () => {},
    hostReady: true,
  })

  // 1) Status and check do not probe the legacy daemon service, use net.fetch, and mark update available.
  const statusState = (await invoke('status')) as Record<string, unknown>
  assert.equal('service' in statusState, false)
  await invoke('check')
  await waitFor(() => sentUpdates.at(-1)?.phase === 'available')
  assert.equal(
    'service' in (sentUpdates.at(-1) as Record<string, unknown>),
    false,
  )
  assert.ok(netFetchUrls.some((u) => u.includes('api.github.com')))
  assert.ok(netFetchUrls.some((u) => u.endsWith('desktop-update.json')))

  // 2) Install downloads archive via net.fetch, writes staged envelope+archive, and spawns worker.
  const initialState = (await invoke({ install: archiveSha })) as {
    phase: string
  }
  assert.equal(initialState.phase, 'preparing')
  assert.equal(updates.active, true)
  await waitFor(() => sentUpdates.at(-1)?.message === 'worker-ready')
  assert.ok(netFetchUrls.includes(expectedAssetUrl))

  const captured = JSON.parse(readFileSync(capturedPath, 'utf8')) as {
    argv: string[]
    runAsNode: string
    envelopePath: string
    archivePath: string
    envelope: unknown
    archiveBase64: string
  }
  assert.deepEqual(captured.argv, ['--apply', archiveSha])
  assert.equal(captured.runAsNode, '1')
  assert.deepEqual(captured.envelope, envelope)
  assert.equal(captured.archiveBase64, archiveBytes.toString('base64'))
  const stagedDir = dirname(captured.archivePath)

  // Cancelling stops the stub worker and controller cleans up stagedDir on close.
  await invoke('cancel')
  await waitFor(() => !updates.active)
  assert.equal(existsSync(stagedDir), false)

  // 3) Cancelling during download aborts cleanly and never spawns the worker.
  rmSync(capturedPath)
  await invoke('check')
  await waitFor(() => sentUpdates.at(-1)?.phase === 'available')
  hangDownload = true
  const started = new Promise<void>((r) => {
    downloadStarted = r
  })
  await invoke({ install: archiveSha })
  await started
  assert.equal(updates.active, true)
  await invoke('cancel')
  await waitFor(() => sentUpdates.at(-1)?.phase === 'cancelled')
  assert.equal(updates.active, false)
  assert.equal(existsSync(capturedPath), false)

  // Every net.fetch call omits credentials and bypasses custom protocol handlers.
  for (const init of netFetchInits) {
    assert.equal(init?.credentials, 'omit')
    assert.equal(init?.bypassCustomProtocolHandlers, true)
  }

  // 4) An https -> http downgrade redirect cancels the response body and fails loudly.
  hangDownload = false
  downgradeDownload = true
  await invoke('check')
  await waitFor(() => sentUpdates.at(-1)?.phase === 'available')
  await invoke({ install: archiveSha })
  await waitFor(() => sentUpdates.at(-1)?.phase === 'failed')
  assert.match(sentUpdates.at(-1)!.message, /insecure HTTP redirect/i)
  assert.equal(downgradedBodyCancelled, true)
  assert.equal(updates.active, false)
  assert.equal(existsSync(capturedPath), false)

  console.log(JSON.stringify({ ok: true, fetchedCount: netFetchUrls.length }))
} finally {
  rmSync(dir, { recursive: true, force: true })
}
