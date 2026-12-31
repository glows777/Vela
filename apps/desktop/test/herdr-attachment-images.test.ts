import { afterEach, describe, expect, test } from 'bun:test'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PhotonImage } from '@silvia-odwyer/photon-node'
import { bootstrapBridgeRuntime } from '../src/bridge/server-http.ts'
import {
  createHerdrAttachmentImageReader,
  type HerdrAttachmentImageClient,
  REMOTE_READ_IMAGE_SCRIPT,
  readHerdrAttachmentImage,
} from '../src/main/herdr/attachment-images.ts'
import type { HerdrClient } from '../src/main/herdr/client.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrIpcSender,
} from '../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../src/main/herdr/labels.ts'
import { normalizeSessionTitle } from '../src/main/herdr/parsers/normalize.ts'
import { imageHeader } from '../src/main/image-data.ts'
import { prepareHerdrSendAttachments } from '../src/renderer/herdr/herdr-chat-hooks.ts'
import {
  HERDR_MAX_PUT_BYTES,
  type HerdrExecOptions,
  type HerdrExecResult,
  type HerdrTerminal,
} from '../src/shared/herdr.ts'
import {
  isPreviewableRasterImageName,
  parseHerdrAttachmentPath,
} from '../src/shared/herdr-attachments.ts'
import { makeTerminal as makeBaseTerminal } from './support/fixtures.ts'

const tempDirs: string[] = []

function makeTempDir(prefix = 'vela-herdr-img-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

function makeJpeg(width: number, height: number): Buffer {
  const buf = Buffer.alloc(16)
  buf[0] = 0xff
  buf[1] = 0xd8
  buf[2] = 0xff
  buf[3] = 0xc0
  buf.writeUInt16BE(11, 4)
  buf[6] = 8
  buf.writeUInt16BE(height, 7)
  buf.writeUInt16BE(width, 9)
  return buf
}

function makeWebpVp8x(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(22, 4)
  buf.write('WEBP', 8, 'ascii')
  buf.write('VP8X', 12, 'ascii')
  buf.writeUInt32LE(10, 16)
  buf.writeUIntLE(width - 1, 24, 3)
  buf.writeUIntLE(height - 1, 27, 3)
  return buf
}

function makeTerminal(
  address: string,
  machine: string | null = null,
): HerdrTerminal {
  return makeBaseTerminal({
    address,
    machine,
    title: 'Claude',
    argv: ['claude'],
    cwd: '/repo',
    pid: 1234,
    status: { state: 'idle', app: 'claude' },
    status_ms: 1_700_000_000_000,
    identity: `id-${address}`,
  })
}

function writeFile(filePath: string, data: Buffer | string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, data)
}

function execPosixScript(
  argv: string[],
  env: Record<string, string>,
): HerdrExecResult {
  const res = spawnSync('/bin/sh', argv.slice(1), {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
    maxBuffer: HERDR_MAX_PUT_BYTES + 1024 * 1024,
  })
  const stdoutBytes = Buffer.isBuffer(res.stdout)
    ? res.stdout
    : Buffer.from(res.stdout ?? '')
  const stderrBytes = Buffer.isBuffer(res.stderr)
    ? res.stderr
    : Buffer.from(res.stderr ?? '')
  return {
    stdout: stdoutBytes.toString('utf8'),
    stderr: stderrBytes.toString('utf8'),
    stdoutBytes,
    stderrBytes,
    stdoutBase64: stdoutBytes.toString('base64'),
    stderrBase64: stderrBytes.toString('base64'),
    code: res.status,
    signal: null,
    truncated: false,
    timed_out: false,
    ms: 1,
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('shared herdr attachment path validation & optimistic previews', () => {
  test('validates raster extensions and rejects traversal or control chars in paths', () => {
    expect(isPreviewableRasterImageName('shot.png')).toBe(true)
    expect(isPreviewableRasterImageName('PHOTO.JPG')).toBe(true)
    expect(isPreviewableRasterImageName('photo.jpeg')).toBe(true)
    expect(isPreviewableRasterImageName('anim.gif')).toBe(true)
    expect(isPreviewableRasterImageName('hero.webp')).toBe(true)
    expect(isPreviewableRasterImageName('vector.svg')).toBe(false)
    expect(isPreviewableRasterImageName('live.heic')).toBe(false)
    expect(isPreviewableRasterImageName('doc.pdf')).toBe(false)

    expect(
      parseHerdrAttachmentPath(
        '/Users/dev/.local/state/herdr-core/default/files/t12/shot.png',
      ),
    ).toEqual({
      path: '/Users/dev/.local/state/herdr-core/default/files/t12/shot.png',
      session: 'default',
      terminalId: 't12',
      name: 'shot.png',
      isImage: true,
    })
    expect(
      parseHerdrAttachmentPath(
        '/Users/dev/.local/state/herdr-core/default/files/t12/../../.ssh/id_rsa',
      ),
    ).toBeNull()
    expect(
      parseHerdrAttachmentPath(
        '/Users/dev/../herdr-core/default/files/t12/shot.png',
      ),
    ).toBeNull()
    expect(
      parseHerdrAttachmentPath(
        '/Users/dev/.local/state/herdr-core/default/files/t12/shot.png\0.png',
      ),
    ).toBeNull()
    expect(
      parseHerdrAttachmentPath(
        '/Users/dev/.local/state/herdr-core/default/files/t12/shot.png\nfoo',
      ),
    ).toBeNull()
  })

  test('prepareHerdrSendAttachments attaches raster data URL previews and omits SVG/non-images', () => {
    const b64 = makePng(10, 10).toString('base64')
    const res = prepareHerdrSendAttachments([
      {
        id: '1',
        name: 'shot.png',
        mimeType: 'image/png',
        size: 33,
        isImage: true,
        dataBase64: b64,
      },
      {
        id: '2',
        name: 'icon.svg',
        mimeType: 'image/svg+xml',
        size: 24,
        isImage: true,
        dataBase64: Buffer.from('<svg/>').toString('base64'),
      },
      {
        id: '3',
        name: 'spec.pdf',
        mimeType: 'application/pdf',
        size: 16,
        isImage: false,
        dataBase64: Buffer.from('%PDF').toString('base64'),
      },
    ])
    expect(res).toEqual({
      ok: true,
      items: [
        {
          name: 'shot.png',
          isImage: true,
          preview: `data:image/png;base64,${b64}`,
        },
        { name: 'icon.svg', isImage: true },
        { name: 'spec.pdf', isImage: false },
      ],
    })
  })
})

describe('local Herdr attachment image reader security & caching', () => {
  test('reads valid PNG/JPEG/WebP, resizes >480px thumbnails with LRU caching, and invalidates on mtime change', async () => {
    const home = makeTempDir('vela-herdr-local-home-')
    const filesDir = path.join(
      home,
      '.local',
      'state',
      'herdr-core',
      'default',
      'files',
      't1',
    )
    const pngPath = path.join(filesDir, 'wide.png')
    const jpgPath = path.join(filesDir, 'photo.jpg')
    const webpPath = path.join(filesDir, 'hero.webp')
    const smallPng = makePng(200, 120)
    const largePng = makePng(1200, 800)
    const jpeg = makeJpeg(320, 240)
    const webp = makeWebpVp8x(160, 90)
    writeFile(pngPath, largePng)
    writeFile(jpgPath, jpeg)
    writeFile(webpPath, webp)

    const client: HerdrAttachmentImageClient = {
      getSnapshot: () => ({
        socketPath: path.join(
          home,
          '.local',
          'state',
          'herdr-core',
          'default',
          'default.sock',
        ),
        terminals: [makeTerminal('t1', null)],
      }),
      machineExec: async () => {
        throw new Error('unexpected remote exec for local terminal')
      },
    }

    let resizeCalls = 0
    const reader = createHerdrAttachmentImageReader({
      client,
      home,
      env: { HOME: home },
      resizeImage: (_bytes, maxEdge) => {
        resizeCalls++
        expect(maxEdge).toBe(480)
        return `data:image/png;base64,${smallPng.toString('base64')}`
      },
    })

    // Full read returns original PNG without invoking thumbnail resizer.
    expect(await reader.read('t1', pngPath)).toBe(
      `data:image/png;base64,${largePng.toString('base64')}`,
    )
    expect(resizeCalls).toBe(0)

    // Thumbnail read invokes resizer once, then serves from LRU cache on second call.
    const thumb1 = await reader.read('t1', pngPath, { thumbnail: true })
    const thumb2 = await reader.read('t1', pngPath, { thumbnail: true })
    expect(thumb1).toBe(`data:image/png;base64,${smallPng.toString('base64')}`)
    expect(thumb2).toBe(thumb1)
    expect(resizeCalls).toBe(1)

    // Updating mtime invalidates the cached thumbnail entry.
    const nextTime = new Date(Date.now() + 5000)
    utimesSync(pngPath, nextTime, nextTime)
    await reader.read('t1', pngPath, { thumbnail: true })
    expect(resizeCalls).toBe(2)

    // JPEG and WebP validate by magic bytes cleanly.
    expect(await reader.read('t1', jpgPath)).toBe(
      `data:image/jpeg;base64,${jpeg.toString('base64')}`,
    )
    expect(await reader.read('t1', webpPath)).toBe(
      `data:image/webp;base64,${webp.toString('base64')}`,
    )
  })

  test('supports XDG_RUNTIME_DIR socket layout (<xdgRuntime>/herdr-core/<session>.sock)', async () => {
    const home = makeTempDir('vela-herdr-rt-home-')
    const runtimeDir = makeTempDir('vela-herdr-rt-dir-')
    const png = makePng(64, 64)
    const runtimeImg = path.join(
      runtimeDir,
      'herdr-core',
      'work',
      'files',
      't9',
      'rt.png',
    )
    writeFile(runtimeImg, png)
    const client: HerdrAttachmentImageClient = {
      getSnapshot: () => ({
        socketPath: path.join(runtimeDir, 'herdr-core', 'work.sock'),
        terminals: [makeTerminal('t9', null)],
      }),
      machineExec: async () => {
        throw new Error('unexpected remote exec')
      },
    }
    expect(
      await readHerdrAttachmentImage(client, 't9', runtimeImg, {
        home,
        env: { HOME: home },
      }),
    ).toBe(`data:image/png;base64,${png.toString('base64')}`)
  })

  test('blocks traversal, symlinks, outside files, SVG spoofed as .png, >8 MiB files, unknown terminals, and missing files', async () => {
    const home = makeTempDir('vela-herdr-sec-home-')
    const outsideDir = makeTempDir('vela-herdr-outside-')
    const filesRoot = path.join(
      home,
      '.local',
      'state',
      'herdr-core',
      'default',
      'files',
    )
    const tidDir = path.join(filesRoot, 't1')
    mkdirSync(tidDir, { recursive: true })

    const validPng = makePng(40, 40)
    const secretPng = path.join(outsideDir, 'secret.png')
    writeFile(secretPng, validPng)

    // File symlink escaping filesRoot.
    const symlinkFile = path.join(tidDir, 'escape.png')
    symlinkSync(secretPng, symlinkFile)

    // Directory symlink escaping filesRoot.
    const symlinkTidDir = path.join(filesRoot, 't-link')
    symlinkSync(outsideDir, symlinkTidDir)

    // SVG / non-raster bytes spoofed with `.png` extension.
    const spoofedSvg = path.join(tidDir, 'spoof.png')
    writeFile(
      spoofedSvg,
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    )

    // Oversized (> 8 MiB) valid PNG header.
    const oversizedPng = path.join(tidDir, 'huge.png')
    writeFile(oversizedPng, validPng)
    truncateSync(oversizedPng, HERDR_MAX_PUT_BYTES + 1)

    // Valid file inside real tree, plus multi-hop symlink escapes & FIFO & ~// rejection.
    const okPng = path.join(tidDir, 'ok.png')
    writeFile(okPng, validPng)

    // Local `<session>` symlink escaping `herdr-core/` to `outsideDir/files/t1/secret.png`.
    const outsideWithFiles = makeTempDir('vela-herdr-outside-session-')
    const outsideSessionImg = path.join(
      outsideWithFiles,
      'files',
      't1',
      'secret.png',
    )
    writeFile(outsideSessionImg, validPng)
    const symlinkSession = path.join(
      home,
      '.local',
      'state',
      'herdr-core',
      'evil',
    )
    symlinkSync(outsideWithFiles, symlinkSession)

    // Local `files/` symlink escaping session dir to `outsideDir/t1/secret.png`.
    const outsideFilesTarget = makeTempDir('vela-herdr-outside-files-')
    writeFile(path.join(outsideFilesTarget, 't1', 'secret.png'), validPng)
    const filesLinkSession = path.join(
      home,
      '.local',
      'state',
      'herdr-core',
      'linkfiles',
    )
    mkdirSync(filesLinkSession, { recursive: true })
    symlinkSync(outsideFilesTarget, path.join(filesLinkSession, 'files'))

    // Local `herdr-core` symlink escaping `.local/state/` to `outsideDir/default/files/t1/secret.png`.
    const symlinkCoreHome = makeTempDir('vela-herdr-core-link-home-')
    const outsideCoreTarget = makeTempDir('vela-herdr-outside-core-')
    writeFile(
      path.join(outsideCoreTarget, 'default', 'files', 't1', 'secret.png'),
      validPng,
    )
    mkdirSync(path.join(symlinkCoreHome, '.local', 'state'), {
      recursive: true,
    })
    symlinkSync(
      outsideCoreTarget,
      path.join(symlinkCoreHome, '.local', 'state', 'herdr-core'),
    )

    // Local FIFO inside `files/t1/` must fail immediately without blocking.
    const fifoPath = path.join(tidDir, 'pipe.png')
    expect(
      spawnSync('/bin/sh', ['-c', 'mkfifo -- "$1"', '_', fifoPath]).status,
    ).toBe(0)

    // Fake herdr-core path outside the real home/socket roots.
    const decoyPng = path.join(
      outsideDir,
      'herdr-core',
      'default',
      'files',
      't1',
      'decoy.png',
    )
    writeFile(decoyPng, validPng)

    const client: HerdrAttachmentImageClient = {
      getSnapshot: () => ({
        socketPath: path.join(
          home,
          '.local',
          'state',
          'herdr-core',
          'default',
          'default.sock',
        ),
        terminals: [makeTerminal('t1', null)],
      }),
      machineExec: async () => {
        throw new Error('unexpected remote exec')
      },
    }
    const reader = createHerdrAttachmentImageReader({
      client,
      home,
      env: { HOME: home },
    })

    // Traversal
    expect(
      await reader.read(
        't1',
        path.join(tidDir, '..', '..', '..', '..', 'etc', 'passwd'),
      ),
    ).toBeUndefined()
    // Arbitrary host paths
    expect(await reader.read('t1', '/etc/passwd')).toBeUndefined()
    expect(
      await reader.read('t1', path.join(home, '.ssh', 'id_rsa')),
    ).toBeUndefined()
    expect(await reader.read('t1', secretPng)).toBeUndefined()
    expect(await reader.read('t1', decoyPng)).toBeUndefined()
    // Symlink file escape
    expect(await reader.read('t1', symlinkFile)).toBeUndefined()
    // Symlink tid directory escape
    expect(
      await reader.read('t1', path.join(symlinkTidDir, 'secret.png')),
    ).toBeUndefined()
    // Symlink `<session>` directory escape
    expect(
      await reader.read(
        't1',
        path.join(symlinkSession, 'files', 't1', 'secret.png'),
      ),
    ).toBeUndefined()
    // Symlink `files/` directory escape
    expect(
      await reader.read(
        't1',
        path.join(filesLinkSession, 'files', 't1', 'secret.png'),
      ),
    ).toBeUndefined()
    // Symlink `herdr-core` directory escape
    const symlinkCoreReader = createHerdrAttachmentImageReader({
      client: {
        getSnapshot: () => ({
          socketPath: null,
          terminals: [makeTerminal('t1', null)],
        }),
        machineExec: async () => {
          throw new Error('unexpected remote exec')
        },
      },
      home: symlinkCoreHome,
      env: { HOME: symlinkCoreHome },
    })
    expect(
      await symlinkCoreReader.read(
        't1',
        path.join(
          symlinkCoreHome,
          '.local',
          'state',
          'herdr-core',
          'default',
          'files',
          't1',
          'secret.png',
        ),
      ),
    ).toBeUndefined()
    // FIFO must reject immediately without hanging.
    expect(await reader.read('t1', fifoPath)).toBeUndefined()
    // Malformed `~//` escape must be rejected even if the absolute target exists.
    expect(await reader.read('t1', `~/${okPng}`)).toBeUndefined()
    // Spoofed SVG with .png extension
    expect(await reader.read('t1', spoofedSvg)).toBeUndefined()
    // > 8 MiB file
    expect(await reader.read('t1', oversizedPng)).toBeUndefined()
    // Missing/deleted file
    expect(
      await reader.read('t1', path.join(tidDir, 'deleted.png')),
    ).toBeUndefined()
    // Unknown terminal address
    expect(await reader.read('t-unknown', okPng)).toBeUndefined()
    // Sanity check: valid file for registered terminal succeeds.
    expect(await reader.read('t1', okPng)).toBe(
      `data:image/png;base64,${validPng.toString('base64')}`,
    )
  })
})

describe('remote Herdr attachment image reader & POSIX sh script', () => {
  test('executes real REMOTE_READ_IMAGE_SCRIPT via /bin/sh, enforces remote security boundaries, and caches remote thumbnails', async () => {
    const remoteHome = makeTempDir('vela-herdr-remote-home-')
    const outsideDir = makeTempDir('vela-herdr-remote-outside-')
    const filesRoot = path.join(
      remoteHome,
      '.local',
      'state',
      'herdr-core',
      'default',
      'files',
    )
    const tidDir = path.join(filesRoot, 't10')
    mkdirSync(tidDir, { recursive: true })

    const validPng = makePng(120, 80)
    const validPath = path.join(tidDir, 'remote-shot.png')
    writeFile(validPath, validPng)

    const outsidePng = path.join(outsideDir, 'outside.png')
    writeFile(outsidePng, validPng)
    const symlinkFile = path.join(tidDir, 'link.png')
    symlinkSync(outsidePng, symlinkFile)
    const symlinkDir = path.join(filesRoot, 't-sym')
    symlinkSync(outsideDir, symlinkDir)

    const nestedDir = path.join(tidDir, 'sub')
    const nestedPng = path.join(nestedDir, 'nested.png')
    writeFile(nestedPng, validPng)

    const oversizedPath = path.join(tidDir, 'big.png')
    writeFile(oversizedPath, validPng)
    truncateSync(oversizedPath, HERDR_MAX_PUT_BYTES + 1)

    const execCalls: HerdrExecOptions[] = []
    const client: HerdrAttachmentImageClient = {
      getSnapshot: () => ({
        socketPath: null,
        terminals: [makeTerminal('buildbox/t10', 'buildbox')],
      }),
      machineExec: async (opts) => {
        execCalls.push(opts)
        expect(opts.on).toBe('buildbox')
        expect(opts.argv?.[0]).toBe('sh')
        expect(opts.argv?.[1]).toBe('-c')
        expect(opts.argv?.[2]).toBe(REMOTE_READ_IMAGE_SCRIPT)
        expect(opts.argv?.[3]).toBe('_')
        return execPosixScript(opts.argv!, { HOME: remoteHome })
      },
    }

    const reader = createHerdrAttachmentImageReader({ client })

    // Valid remote PNG reads cleanly via real /bin/sh and caches thumbnail on second call.
    const expected = `data:image/png;base64,${validPng.toString('base64')}`
    expect(
      await reader.read('buildbox/t10', validPath, { thumbnail: true }),
    ).toBe(expected)
    expect(
      await reader.read('buildbox/t10', validPath, { thumbnail: true }),
    ).toBe(expected)
    expect(execCalls).toHaveLength(1)

    // Valid `~/` path also resolves safely against remote $HOME.
    expect(
      await reader.read(
        'buildbox/t10',
        '~/.local/state/herdr-core/default/files/t10/remote-shot.png',
      ),
    ).toBe(expected)

    // Symlink escape, symlink parent dir, oversized file, and outside decoy all rejected by /bin/sh!
    expect(await reader.read('buildbox/t10', symlinkFile)).toBeUndefined()
    expect(
      await reader.read('buildbox/t10', path.join(symlinkDir, 'outside.png')),
    ).toBeUndefined()
    expect(await reader.read('buildbox/t10', oversizedPath)).toBeUndefined()

    const decoyOutside = path.join(
      outsideDir,
      'herdr-core',
      'default',
      'files',
      't10',
      'decoy.png',
    )
    writeFile(decoyOutside, validPng)
    expect(await reader.read('buildbox/t10', decoyOutside)).toBeUndefined()

    // Direct /bin/sh script defense-in-depth check on nested subdir, raw /etc/passwd,
    // remote `herdr-core`/`<session>`/`files/` symlinks, FIFO, and `~//`.
    expect(
      execPosixScript(['sh', '-c', REMOTE_READ_IMAGE_SCRIPT, '_', nestedPng], {
        HOME: remoteHome,
      }).code,
    ).not.toBe(0)
    expect(
      execPosixScript(
        ['sh', '-c', REMOTE_READ_IMAGE_SCRIPT, '_', '/etc/passwd'],
        { HOME: remoteHome },
      ).code,
    ).not.toBe(0)
    expect(
      execPosixScript(
        ['sh', '-c', REMOTE_READ_IMAGE_SCRIPT, '_', `~/${validPath}`],
        { HOME: remoteHome },
      ).code,
    ).not.toBe(0)

    const remoteOutsideCore = makeTempDir('vela-herdr-remote-core-outside-')
    writeFile(
      path.join(remoteOutsideCore, 'default', 'files', 't10', 'secret.png'),
      validPng,
    )
    const remoteCoreSymHome = makeTempDir('vela-herdr-remote-core-sym-')
    mkdirSync(path.join(remoteCoreSymHome, '.local', 'state'), {
      recursive: true,
    })
    symlinkSync(
      remoteOutsideCore,
      path.join(remoteCoreSymHome, '.local', 'state', 'herdr-core'),
    )
    expect(
      execPosixScript(
        [
          'sh',
          '-c',
          REMOTE_READ_IMAGE_SCRIPT,
          '_',
          path.join(
            remoteCoreSymHome,
            '.local',
            'state',
            'herdr-core',
            'default',
            'files',
            't10',
            'secret.png',
          ),
        ],
        { HOME: remoteCoreSymHome },
      ).code,
    ).not.toBe(0)

    // Remote `<session>` symlink and `files/` symlink both rejected by /bin/sh.
    const remoteOutsideSess = makeTempDir('vela-herdr-remote-sess-outside-')
    writeFile(
      path.join(remoteOutsideSess, 'files', 't10', 'secret.png'),
      validPng,
    )
    const remoteSessSym = path.join(
      remoteHome,
      '.local',
      'state',
      'herdr-core',
      'evil-sess',
    )
    symlinkSync(remoteOutsideSess, remoteSessSym)
    expect(
      await reader.read(
        'buildbox/t10',
        path.join(remoteSessSym, 'files', 't10', 'secret.png'),
      ),
    ).toBeUndefined()

    const remoteFilesSymSess = path.join(
      remoteHome,
      '.local',
      'state',
      'herdr-core',
      'evil-files',
    )
    mkdirSync(remoteFilesSymSess, { recursive: true })
    symlinkSync(
      path.join(remoteOutsideSess, 'files'),
      path.join(remoteFilesSymSess, 'files'),
    )
    expect(
      await reader.read(
        'buildbox/t10',
        path.join(remoteFilesSymSess, 'files', 't10', 'secret.png'),
      ),
    ).toBeUndefined()

    // Remote FIFO rejected cleanly without hanging.
    const remoteFifo = path.join(tidDir, 'remote-pipe.png')
    expect(
      spawnSync('/bin/sh', ['-c', 'mkfifo -- "$1"', '_', remoteFifo]).status,
    ).toBe(0)
    expect(await reader.read('buildbox/t10', remoteFifo)).toBeUndefined()
  })
})

describe('IPC validation & session title attachment stripping', () => {
  test('dispatchHerdrRequest validates readAttachmentImage inputs and dispatches safely', async () => {
    const home = makeTempDir('vela-herdr-ipc-img-')
    const png = makePng(32, 32)
    const imgPath = path.join(
      home,
      '.local',
      'state',
      'herdr-core',
      'default',
      'files',
      't1',
      'ipc.png',
    )
    writeFile(imgPath, png)

    const client = {
      getSnapshot: () => ({
        connection: 'connected',
        socketPath: path.join(
          home,
          '.local',
          'state',
          'herdr-core',
          'default',
          'default.sock',
        ),
        version: '0.1',
        coreName: 'default',
        features: [],
        terminals: [makeTerminal('t1', null)],
        machines: [],
        docs: {},
        templates: [],
        herdrAppAvailable: false,
        sessionTitles: {},
      }),
      label: async () => makeTerminal('t1', null),
      machineExec: async () => {
        throw new Error('unused')
      },
    } as unknown as HerdrClient
    const seen = new SeenTracker<HerdrTerminal>((t, l) => client.label(t, l))
    const registry = new HerdrAttachRegistry()
    const sender: HerdrIpcSender = {
      id: 1,
      isDestroyed: () => false,
      sendEvent: () => {},
    }

    await expect(
      dispatchHerdrRequest(client, seen, registry, sender, {
        method: 'readAttachmentImage',
        terminal: '-bad',
        path: imgPath,
      }),
    ).rejects.toThrow(TypeError)
    await expect(
      dispatchHerdrRequest(client, seen, registry, sender, {
        method: 'readAttachmentImage',
        terminal: 't1',
        path: '',
      }),
    ).rejects.toThrow(TypeError)
    await expect(
      dispatchHerdrRequest(client, seen, registry, sender, {
        method: 'readAttachmentImage',
        terminal: 't1',
        path: imgPath,
        thumbnail: 'yes',
      }),
    ).rejects.toThrow(TypeError)

    const result = await dispatchHerdrRequest(
      client,
      seen,
      registry,
      sender,
      {
        method: 'readAttachmentImage',
        terminal: 't1',
        path: imgPath,
        thumbnail: true,
      },
      undefined,
      { launchOptions: { home, env: { HOME: home } } },
    )
    expect(result).toBe(`data:image/png;base64,${png.toString('base64')}`)
  })

  test('normalizeSessionTitle and fetchDesktopSessionTitle strip raw herdr-core attachment paths cleanly', async () => {
    // Multiline user prompt with uploaded image (claude, codex, pi, agy, vela).
    expect(
      normalizeSessionTitle(
        'Why does my vela not support memory?\n/Users/glows777/.local/state/herdr-core/default/files/t1d2/image.png',
      ),
    ).toBe('Why does my vela not support memory?')
    expect(
      normalizeSessionTitle(
        '为啥我的 vela 不支持 memory ？\n/Users/glows777/.local/state/herdr-core/default/files/t1d2/image.png',
      ),
    ).toBe('为啥我的 vela 不支持 memory ？')

    // Image-only messages fall back to attachment filename(s).
    expect(
      normalizeSessionTitle(
        '/Users/glows777/.local/state/herdr-core/default/files/t1d2/image.png',
      ),
    ).toBe('image.png')
    expect(
      normalizeSessionTitle(
        '/Users/me/.local/state/herdr-core/default/files/t1/a.png\n/Users/me/.local/state/herdr-core/default/files/t1/b.png',
      ),
    ).toBe('a.png, b.png')

    // Pre-collapsed single-line titles (vela sessions.activity & codex session_index.jsonl),
    // including filenames with spaces and 120-char truncated tails.
    expect(
      normalizeSessionTitle(
        '为啥我的 vela 不支持 memory ？ /Users/glows777/.local/state/herdr-core/default/files/t1d2/image.png',
      ),
    ).toBe('为啥我的 vela 不支持 memory ？')
    expect(
      normalizeSessionTitle(
        'Check screenshot /Users/glows777/.local/state/herdr-core/default/files/t1d2/Screenshot 2026-12-18 at 10.12.34 AM.png',
      ),
    ).toBe('Check screenshot')
    expect(
      normalizeSessionTitle(
        'Explain this error /Users/glows777/.local/state/herdr-core/default/files/t1d2/Screenshot…',
      ),
    ).toBe('Explain this error')
    expect(
      normalizeSessionTitle(
        '/Users/me/.local/state/herdr-core/default/files/t1/a.png /Users/me/.local/state/herdr-core/default/files/t1/b.png',
      ),
    ).toBe('a.png, b.png')

    // Ordinary prose mentioning herdr-core stays untouched.
    expect(normalizeSessionTitle('Investigate herdr-core socket timeout')).toBe(
      'Investigate herdr-core socket timeout',
    )
  })

  test('imageHeader honors EXIF orientation dimensions and headless Bridge thumbnail: true resizes oversized & rotated images', async () => {
    const fixtureDir = path.resolve(
      import.meta.dir,
      '../../../test/fixtures/images',
    )
    // Raw orientation-6.jpg is 60x40 rotated 90° CW -> upright visual dimensions must be 40x60.
    const orient6Bytes = readFileSync(
      path.join(fixtureDir, 'orientation-6.jpg'),
    )
    const header6 = imageHeader(orient6Bytes)
    expect(header6).toBeDefined()
    expect(header6?.width).toBe(40)
    expect(header6?.height).toBe(60)

    // Orientation 1 keeps 60x40.
    const orient1Bytes = readFileSync(
      path.join(fixtureDir, 'orientation-1.jpg'),
    )
    const header1 = imageHeader(orient1Bytes)
    expect(header1?.width).toBe(60)
    expect(header1?.height).toBe(40)

    // Headless Bridge runtime MUST inject EXIF-aware thumbnail resizing so thumbnail: true
    // resizes oversized images (<= 480px) and rotates EXIF portrait JPEGs upright.
    const home = makeTempDir('vela-bridge-thumb-')
    const filesDir = path.join(home, '.local/state/herdr-core/files/t1')
    mkdirSync(filesDir, { recursive: true })
    const bigPngPath = path.join(filesDir, 'wide-screen.png')
    const bigPhoton = new PhotonImage(
      new Uint8Array(1200 * 800 * 4).fill(200),
      1200,
      800,
    )
    try {
      writeFileSync(bigPngPath, Buffer.from(bigPhoton.get_bytes()))
    } finally {
      bigPhoton.free()
    }
    const portraitPath = path.join(filesDir, 'portrait-exif6.jpg')
    writeFileSync(portraitPath, orient6Bytes)

    const { runtime } = await bootstrapBridgeRuntime({
      userDataDir: path.join(home, 'user-data'),
      velaAgentDir: path.join(home, '.vela'),
      herdrOptions: {
        home,
        env: { HOME: home, XDG_STATE_HOME: path.join(home, '.local/state') },
        socketPath: path.join(home, 'nonexistent.sock'),
        disabled: true,
      },
    })
    try {
      const terminal = makeBaseTerminal({
        address: 't1',
        machine: null,
        cwd: home,
      })
      runtime.client.getSnapshot = () => ({
        connection: 'connected',
        socketPath: null,
        version: '0.1.0',
        coreName: 'fake',
        features: [],
        machines: [],
        terminals: [terminal],
      })
      const sender: HerdrIpcSender = {
        id: 77,
        isDestroyed: () => false,
        sendEvent: () => {},
      }
      const resizedUrl = (await runtime.handleRequest(sender, {
        method: 'readAttachmentImage',
        terminal: 't1',
        path: bigPngPath,
        thumbnail: true,
      })) as string | undefined
      expect(resizedUrl).toMatch(/^data:image\/(?:jpeg|png);base64,/)
      const resizedBytes = Buffer.from(
        resizedUrl!.slice(resizedUrl!.indexOf(',') + 1),
        'base64',
      )
      const resizedMeta = imageHeader(resizedBytes)
      expect(resizedMeta).toBeDefined()
      expect(
        Math.max(resizedMeta!.width, resizedMeta!.height),
      ).toBeLessThanOrEqual(480)
      expect(resizedMeta!.width).toBe(480)
      expect(resizedMeta!.height).toBe(320)

      const uprightUrl = (await runtime.handleRequest(sender, {
        method: 'readAttachmentImage',
        terminal: 't1',
        path: portraitPath,
        thumbnail: true,
      })) as string | undefined
      expect(uprightUrl).toMatch(/^data:image\/jpeg;base64,/)
      const uprightBytes = Buffer.from(
        uprightUrl!.slice(uprightUrl!.indexOf(',') + 1),
        'base64',
      )
      const decodedUpright = PhotonImage.new_from_byteslice(uprightBytes)
      try {
        // Decoded pixel buffer itself must be upright portrait (40x60), not raw 60x40.
        expect(decodedUpright.get_width()).toBe(40)
        expect(decodedUpright.get_height()).toBe(60)
      } finally {
        decodedUpright.free()
      }
    } finally {
      runtime.dispose()
    }
  })
})
