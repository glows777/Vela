import { afterEach, describe, expect, test } from 'bun:test'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import type { VelaRuntime } from '@glows777/vela'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  createHerdrAssistantImageReader,
  deriveBindingArtifactRoots,
  REMOTE_READ_ASSISTANT_IMAGE_SCRIPT,
  readHerdrAssistantImage,
} from '../src/main/herdr/assistant-images.ts'
import type { HerdrAttachmentImageClient } from '../src/main/herdr/attachment-images.ts'
import type { HerdrClient } from '../src/main/herdr/client.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrIpcSender,
} from '../src/main/herdr/ipc-dispatch.ts'
import { SeenTracker } from '../src/main/herdr/labels.ts'
import type { ResolvedActiveBinding } from '../src/main/herdr/transcript-watch.ts'
import { readWorkspaceImage } from '../src/main/workspace-images.ts'
import { AssistantImageContext } from '../src/renderer/components/assistant-image-context.ts'
import { ReplyText } from '../src/renderer/components/streaming-markdown.tsx'
import { HerdrTranscriptBody } from '../src/renderer/herdr/herdr-transcript.tsx'
import {
  decodeAssistantImageSentinel,
  encodeAssistantImageSentinel,
  parseAssistantImageMarkdownTarget,
  parseAssistantImagePath,
} from '../src/shared/assistant-images.ts'
import type { Message } from '../src/shared/bridge.ts'
import {
  HERDR_MAX_PUT_BYTES,
  type HerdrExecOptions,
  type HerdrExecResult,
  type HerdrTerminal,
  type HerdrTranscriptState,
} from '../src/shared/herdr.ts'

const tempDirs: string[] = []

/**
 * Creates a temporary fixture directory outside `/tmp` / `os.tmpdir()` so containment
 * tests prove non-temp outside paths are genuinely rejected without mocking system temp roots.
 */
function makeTempDir(prefix = '.tmp-asst-img-'): string {
  const dir = mkdtempSync(path.join(import.meta.dir, prefix))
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
  buf.writeUIntLE(width - 1, 24, 3)
  buf.writeUIntLE(height - 1, 27, 3)
  return buf
}

function writeFile(filePath: string, data: Buffer | string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, data)
}

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address,
    machine: null,
    engine: 'agy',
    name: null,
    title: 'Antigravity',
    labels: {},
    argv: ['agy'],
    cwd: '/repo',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 1234,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'idle', app: 'agy' },
    status_ms: 1_700_000_000_000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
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

describe('shared assistant image path parsing & sentinel encoding', () => {
  test('parses valid local, tilde, and file:// raster targets including percent-encoded spaces and CJK', () => {
    expect(parseAssistantImagePath('/tmp/verify.png')).toEqual({
      path: '/tmp/verify.png',
      name: 'verify.png',
    })
    expect(parseAssistantImagePath('~/scratch/shot.JPG')).toEqual({
      path: '~/scratch/shot.JPG',
      name: 'shot.JPG',
    })
    expect(
      parseAssistantImagePath(
        'file:///Users/dev/.gemini/antigravity-cli/brain/conv-1/scratch/verify-overlay-loading.png',
      ),
    ).toEqual({
      path: '/Users/dev/.gemini/antigravity-cli/brain/conv-1/scratch/verify-overlay-loading.png',
      name: 'verify-overlay-loading.png',
    })
    expect(
      parseAssistantImagePath(
        'file://localhost/tmp/my%20shot%20%E4%B8%AD%E6%96%87.webp',
      ),
    ).toEqual({
      path: '/tmp/my shot 中文.webp',
      name: 'my shot 中文.webp',
    })
    // Raw IPC path keeps literal `%` without double-decoding or throwing.
    expect(parseAssistantImagePath('/tmp/50%.png')).toEqual({
      path: '/tmp/50%.png',
      name: '50%.png',
    })
    // Markdown target decodes CommonMark percent-encoding for spaces, CJK, and `%25`.
    expect(
      parseAssistantImageMarkdownTarget('/tmp/%E4%B8%AD%E6%96%87.gif'),
    ).toEqual({
      path: '/tmp/中文.gif',
      name: '中文.gif',
    })
    expect(parseAssistantImageMarkdownTarget('/tmp/50%25.png')).toEqual({
      path: '/tmp/50%.png',
      name: '50%.png',
    })
    expect(
      parseAssistantImageMarkdownTarget('~/my%20dir/preview.jpeg'),
    ).toEqual({
      path: '~/my dir/preview.jpeg',
      name: 'preview.jpeg',
    })

    const sentinel = encodeAssistantImageSentinel('/tmp/my shot 中文.png')
    expect(sentinel.startsWith('vela-local-img:')).toBe(true)
    expect(decodeAssistantImageSentinel(sentinel)).toBe('/tmp/my shot 中文.png')
    expect(decodeAssistantImageSentinel('file:///tmp/a.png')).toBeNull()
    expect(decodeAssistantImageSentinel('vela-local-img:%E0%A4%A')).toBeNull()
    expect(
      decodeAssistantImageSentinel(
        `vela-local-img:${encodeURIComponent('/tmp/../etc/passwd.png')}`,
      ),
    ).toBeNull()
  })

  test('rejects traversal, control chars, remote file hosts, SVG/HTML, relative paths, and query/hash suffixes', () => {
    const invalid = [
      '',
      'relative/shot.png',
      './shot.png',
      '../shot.png',
      '/tmp/../etc/passwd.png',
      '/tmp/./shot.png',
      '/tmp/shot.png\0.png',
      '/tmp/shot.png\nfoo',
      '/tmp/shot.png\rfoo',
      '//server/share/shot.png',
      '~//shot.png',
      '/tmp/back\\slash.png',
      'file://evil.com/tmp/shot.png',
      'file://127.0.0.1/tmp/shot.png',
      'file://user@localhost/tmp/shot.png',
      'file://localhost:8080/tmp/shot.png',
      'file:////server/share/shot.png',
      'file:///tmp/%2e%2e/etc/passwd.png',
      'file:///tmp/../etc/passwd.png',
      'file:///tmp/./shot.png',
      'file:///tmp/..%2fetc/passwd.png',
      'file:///tmp/sub/..\\ok.png',
      'file:///tmp/sub\\%2e%2e\\ok.png',
      'file:\\\\\\tmp\\a.png',
      'file:///tmp/a.png?',
      'file:///tmp/a.png#',
      'file:///tmp/a%00b.png',
      'file:///tmp/shot.png?foo=1',
      'file:///tmp/shot.png#L1',
      '/tmp/icon.svg',
      '/tmp/page.html',
      '/tmp/spec.pdf',
      '/tmp/notes.txt',
      '/tmp/photo.heic',
      'https://example.com/shot.png',
      'javascript:alert(1)//.png',
      'data:image/png;base64,AAAA',
    ]
    for (const candidate of invalid) {
      expect(parseAssistantImagePath(candidate)).toBeNull()
      expect(parseAssistantImageMarkdownTarget(candidate)).toBeNull()
    }
    expect(parseAssistantImageMarkdownTarget('/tmp/shot.png?v=1')).toBeNull()
    expect(parseAssistantImageMarkdownTarget('/tmp/shot.png#frag')).toBeNull()
  })
})

describe('local Herdr assistant image reader security, allowed roots & caching', () => {
  test('allows workspace cwd, foreground cwd, active agy brain scratch, herdr-core files, and temp dirs with LRU caching', async () => {
    const root = makeTempDir('vela-herdr-asst-local-')
    const home = path.join(root, 'home')
    const cwd = path.join(root, 'repo')
    const fgCwd = path.join(root, 'sub-repo')
    const tmpDir = path.join(root, 'tmp')
    const convId = '49ca0f54-825c-43f9-a807-9779d4819169'
    const agyTranscript = path.join(
      home,
      '.gemini',
      'antigravity-cli',
      'brain',
      convId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    )
    const agyShot = path.join(
      home,
      '.gemini',
      'antigravity-cli',
      'brain',
      convId,
      'scratch',
      'verify-overlay-loading.png',
    )
    const cwdShot = path.join(cwd, 'screenshots', 'wide.png')
    const fgShot = path.join(fgCwd, 'photo.jpg')
    const tmpShot = path.join(tmpDir, 'rendered.webp')
    const uploadShot = path.join(
      home,
      '.local',
      'state',
      'herdr-core',
      'default',
      'files',
      't1',
      'upload.png',
    )
    const smallPng = makePng(200, 120)
    const largePng = makePng(1200, 800)
    const jpeg = makeJpeg(320, 240)
    const webp = makeWebpVp8x(160, 90)
    writeFile(agyTranscript, '{}\n')
    writeFile(agyShot, largePng)
    writeFile(cwdShot, largePng)
    writeFile(fgShot, jpeg)
    writeFile(tmpShot, webp)
    writeFile(uploadShot, smallPng)

    const terminal = makeTerminal('t1', {
      cwd,
      foreground: { pid: 999, name: 'agy', argv: ['agy'], cwd: fgCwd },
    })
    const binding: ResolvedActiveBinding = {
      terminal,
      binding: {
        kind: 'file',
        engine: 'agy',
        sessionId: convId,
        path: agyTranscript,
        source: 'lock',
      },
      homeDir: home,
    }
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
        terminals: [terminal],
      }),
      machineExec: async () => {
        throw new Error('unexpected remote exec for local terminal')
      },
    }

    let resizeCalls = 0
    const reader = createHerdrAssistantImageReader({
      client,
      home,
      env: { HOME: home, TMPDIR: tmpDir },
      resolveActiveBinding: async () => binding,
      resizeImage: (_bytes, maxEdge) => {
        resizeCalls++
        expect(maxEdge).toBe(480)
        return `data:image/png;base64,${smallPng.toString('base64')}`
      },
    })

    // Full-res read from agy brain scratch via file:// URL.
    expect(await reader.read('t1', `file://${agyShot}`)).toBe(
      `data:image/png;base64,${largePng.toString('base64')}`,
    )
    expect(resizeCalls).toBe(0)

    // Thumbnail read caches hit and invalidates when mtime changes.
    expect(await reader.read('t1', cwdShot, { thumbnail: true })).toBe(
      `data:image/png;base64,${smallPng.toString('base64')}`,
    )
    expect(await reader.read('t1', cwdShot, { thumbnail: true })).toBe(
      `data:image/png;base64,${smallPng.toString('base64')}`,
    )
    expect(resizeCalls).toBe(1)

    const bumped = new Date(Date.now() + 5000)
    utimesSync(cwdShot, bumped, bumped)
    expect(await reader.read('t1', cwdShot, { thumbnail: true })).toBe(
      `data:image/png;base64,${smallPng.toString('base64')}`,
    )
    expect(resizeCalls).toBe(2)

    // Tilde path inside agy brain, foreground cwd, TMPDIR, and herdr-core/files/<tid>.
    expect(
      await reader.read(
        't1',
        `~/.gemini/antigravity-cli/brain/${convId}/scratch/verify-overlay-loading.png`,
      ),
    ).toBe(`data:image/png;base64,${largePng.toString('base64')}`)
    expect(await reader.read('t1', fgShot)).toBe(
      `data:image/jpeg;base64,${jpeg.toString('base64')}`,
    )
    expect(await reader.read('t1', tmpShot)).toBe(
      `data:image/webp;base64,${webp.toString('base64')}`,
    )
    expect(await reader.read('t1', uploadShot)).toBe(
      `data:image/png;base64,${smallPng.toString('base64')}`,
    )

    // Non-agy binding derives dirname(binding.path) cleanly.
    const claudeRoots = deriveBindingArtifactRoots(
      {
        terminal,
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-1',
          path: path.join(home, '.claude', 'projects', 'repo', 'sess-1.jsonl'),
          source: 'pid',
        },
        homeDir: home,
      },
      false,
    )
    expect(claudeRoots).toEqual([
      path.join(home, '.claude', 'projects', 'repo'),
    ])

    // Single-dot `.` conversation segments in agy brain paths and `.` segments in cwds are rejected.
    expect(
      deriveBindingArtifactRoots(
        {
          terminal,
          binding: {
            kind: 'file',
            engine: 'agy',
            sessionId: '.',
            path: path.join(
              home,
              '.gemini',
              'antigravity-cli',
              'brain',
              '.',
              '.system_generated',
              'logs',
              'transcript.jsonl',
            ),
            source: 'manual',
          },
          homeDir: home,
        },
        false,
      ),
    ).toEqual([])
    expect(
      deriveBindingArtifactRoots(
        {
          terminal,
          binding: {
            kind: 'file',
            engine: 'agy',
            sessionId: '.',
            path: '.gemini/antigravity-cli/brain/./.system_generated/logs/transcript.jsonl',
            source: 'manual',
          },
          homeDir: home,
        },
        true,
      ),
    ).toEqual([])

    const dotCwdTerminal = makeTerminal('t-dot', { cwd: `${cwd}/.` })
    const dotClient: HerdrAttachmentImageClient = {
      getSnapshot: () => ({ socketPath: null, terminals: [dotCwdTerminal] }),
      machineExec: async () => {
        throw new Error('unused')
      },
    }
    expect(
      await readHerdrAssistantImage(dotClient, 't-dot', cwdShot, {
        home,
        env: { HOME: home, TMPDIR: tmpDir },
      }),
    ).toBeUndefined()
  })

  test('fails closed on outside roots, bare $HOME or / cwd, symlinks, spoofed non-PNGs, >8 MiB, >32 MP, and FIFOs', async () => {
    const root = makeTempDir('vela-herdr-asst-sec-')
    const home = path.join(root, 'home')
    const cwd = path.join(root, 'repo')
    const otherRepo = path.join(root, 'other-repo')
    const tmpDir = path.join(root, 'tmp')
    const convA = 'conv-allowed'
    const convB = 'conv-other'

    const png = makePng(64, 64)
    const outsidePng = path.join(otherRepo, 'secret.png')
    const homeSecretPng = path.join(home, '.ssh', 'secret.png')
    const otherBrainPng = path.join(
      home,
      '.gemini',
      'antigravity-cli',
      'brain',
      convB,
      'scratch',
      'leak.png',
    )
    const allowedPng = path.join(cwd, 'ok.png')
    const tmpSubPng = path.join(tmpDir, 'sub', 'ok.png')
    const spoofedSvg = path.join(cwd, 'spoof.png')
    const oversizedPng = path.join(cwd, 'huge.png')
    const giantPixelPng = path.join(cwd, 'bomb.png')
    const fileSymlinkOutside = path.join(cwd, 'link-out.png')
    const fileSymlinkInside = path.join(cwd, 'link-in.png')
    const dirSymlinkOutside = path.join(cwd, 'dir-out')
    const dirSymlinkTmp = path.join(cwd, 'dir-tmp')
    const fifoPath = path.join(cwd, 'pipe.png')

    writeFile(outsidePng, png)
    writeFile(homeSecretPng, png)
    writeFile(otherBrainPng, png)
    writeFile(allowedPng, png)
    writeFile(tmpSubPng, png)
    writeFile(spoofedSvg, '<svg xmlns="http://www.w3.org/2000/svg"/>')
    writeFile(oversizedPng, png)
    truncateSync(oversizedPng, HERDR_MAX_PUT_BYTES + 1)
    writeFile(giantPixelPng, makePng(6000, 6000))
    symlinkSync(outsidePng, fileSymlinkOutside)
    symlinkSync(allowedPng, fileSymlinkInside)
    symlinkSync(otherRepo, dirSymlinkOutside)
    symlinkSync(path.join(tmpDir, 'sub'), dirSymlinkTmp)
    expect(
      spawnSync('/bin/sh', ['-c', 'mkfifo -- "$1"', '_', fifoPath]).status,
    ).toBe(0)

    const terminals = [
      makeTerminal('t-repo', { cwd }),
      makeTerminal('t-home', { cwd: home }),
      makeTerminal('t-root', { cwd: '/' }),
    ]
    const client: HerdrAttachmentImageClient = {
      getSnapshot: () => ({ socketPath: null, terminals }),
      machineExec: async () => {
        throw new Error('unused')
      },
    }
    const reader = createHerdrAssistantImageReader({
      client,
      home,
      env: { HOME: home, TMPDIR: tmpDir },
      resolveActiveBinding: async (addr) =>
        addr === 't-repo'
          ? {
              terminal: terminals[0]!,
              binding: {
                kind: 'file',
                engine: 'agy',
                sessionId: convA,
                path: path.join(
                  home,
                  '.gemini',
                  'antigravity-cli',
                  'brain',
                  convA,
                  '.system_generated',
                  'logs',
                  'transcript.jsonl',
                ),
                source: 'lock',
              },
              homeDir: home,
            }
          : null,
    })

    // Sanity: allowed regular PNG succeeds.
    expect(await reader.read('t-repo', allowedPng)).toBe(
      `data:image/png;base64,${png.toString('base64')}`,
    )

    // Outside repo, other agy conversation, and bare $HOME / `/` cwds are rejected.
    expect(await reader.read('t-repo', outsidePng)).toBeUndefined()
    expect(await reader.read('t-repo', otherBrainPng)).toBeUndefined()
    expect(await reader.read('t-home', homeSecretPng)).toBeUndefined()
    expect(await reader.read('t-root', outsidePng)).toBeUndefined()

    // Symlink leaves and symlink directory hops (even pointing into another allowed root) are rejected.
    expect(await reader.read('t-repo', fileSymlinkOutside)).toBeUndefined()
    expect(await reader.read('t-repo', fileSymlinkInside)).toBeUndefined()
    expect(
      await reader.read('t-repo', path.join(dirSymlinkOutside, 'secret.png')),
    ).toBeUndefined()
    expect(
      await reader.read('t-repo', path.join(dirSymlinkTmp, 'ok.png')),
    ).toBeUndefined()

    // Spoofed SVG, >8 MiB, >32 MP pixel bomb, FIFO, traversal, and unknown terminal are rejected.
    expect(await reader.read('t-repo', spoofedSvg)).toBeUndefined()
    expect(await reader.read('t-repo', oversizedPng)).toBeUndefined()
    expect(await reader.read('t-repo', giantPixelPng)).toBeUndefined()
    expect(await reader.read('t-repo', fifoPath)).toBeUndefined()
    expect(
      await reader.read('t-repo', `${cwd}/../other-repo/secret.png`),
    ).toBeUndefined()
    expect(await reader.read('t-missing', allowedPng)).toBeUndefined()
  })
})

describe('remote SSH assistant image reader & POSIX sh script', () => {
  test('passes positional args with zero interpolation, executes real POSIX script via /bin/sh, enforces boundaries, and busts cache per turn', async () => {
    const root = makeTempDir('vela-herdr-asst-remote-')
    const remoteHome = path.join(root, 'home')
    const remoteCwd = path.join(root, 'repo')
    const remoteOutside = path.join(root, 'outside')
    const remoteTmp = path.join(root, 'rtmp')
    const convId = 'remote-conv-42'
    const png = makePng(800, 600)
    const smallPng = makePng(240, 180)

    const brainPng = path.join(
      remoteHome,
      '.gemini',
      'antigravity-cli',
      'brain',
      convId,
      'scratch',
      'verify-overlay-loading.png',
    )
    // Filename containing shell metacharacters proves zero shell interpolation.
    const trickyPng = path.join(remoteCwd, 'shot $(id) `uname`;1.png')
    const tmpPng = path.join(remoteTmp, 'temp-shot.png')
    const herdrUploadPng = path.join(
      remoteHome,
      '.local',
      'state',
      'herdr-core',
      'default',
      'files',
      't10',
      'upload.png',
    )
    const outsidePng = path.join(remoteOutside, 'secret.png')
    const homeSecretPng = path.join(remoteHome, '.ssh', 'key.png')
    const symlinkEscape = path.join(remoteCwd, 'escape.png')
    const dirSymlinkEscape = path.join(remoteCwd, 'link-dir')
    const spoofedPng = path.join(remoteCwd, 'fake.png')
    const oversizedPng = path.join(remoteCwd, 'huge.png')
    const fifoPath = path.join(remoteCwd, 'fifo.png')

    writeFile(brainPng, png)
    writeFile(trickyPng, png)
    writeFile(tmpPng, smallPng)
    writeFile(herdrUploadPng, smallPng)
    writeFile(outsidePng, png)
    writeFile(homeSecretPng, png)
    symlinkSync(outsidePng, symlinkEscape)
    symlinkSync(remoteOutside, dirSymlinkEscape)
    writeFile(spoofedPng, '<html>not an image</html>')
    writeFile(oversizedPng, png)
    truncateSync(oversizedPng, HERDR_MAX_PUT_BYTES + 1)
    expect(
      spawnSync('/bin/sh', ['-c', 'mkfifo -- "$1"', '_', fifoPath]).status,
    ).toBe(0)

    let turn = 1
    let currentCwd = remoteCwd
    const execCalls: HerdrExecOptions[] = []
    const makeRemoteTerminal = () =>
      makeTerminal('buildbox/t10', {
        machine: 'buildbox',
        cwd: currentCwd,
        turn,
      })

    const client: HerdrAttachmentImageClient = {
      getSnapshot: () => ({
        socketPath: null,
        terminals: [makeRemoteTerminal()],
      }),
      machineExec: async (opts) => {
        execCalls.push(opts)
        expect(opts.on).toBe('buildbox')
        expect(opts.argv?.[0]).toBe('sh')
        expect(opts.argv?.[1]).toBe('-c')
        expect(opts.argv?.[2]).toBe(REMOTE_READ_ASSISTANT_IMAGE_SCRIPT)
        expect(opts.argv?.[3]).toBe('_')
        return execPosixScript(opts.argv!, {
          HOME: remoteHome,
          TMPDIR: `${remoteTmp}/`,
        })
      },
    }

    const reader = createHerdrAssistantImageReader({
      client,
      resolveActiveBinding: async () => ({
        terminal: makeRemoteTerminal(),
        binding: {
          kind: 'file',
          engine: 'agy',
          sessionId: convId,
          path: `.gemini/antigravity-cli/brain/${convId}/.system_generated/logs/transcript.jsonl`,
          source: 'lock',
        },
        homeDir: '/local/unused',
      }),
      resizeImage: () => `data:image/png;base64,${smallPng.toString('base64')}`,
    })

    // Remote agy brain scratch image read via file:// URL & cached within turn 1.
    expect(
      await reader.read('buildbox/t10', `file://${brainPng}`, {
        thumbnail: true,
      }),
    ).toBe(`data:image/png;base64,${smallPng.toString('base64')}`)
    expect(execCalls).toHaveLength(1)
    expect(execCalls[0]?.argv?.slice(4)).toEqual([
      brainPng,
      remoteCwd,
      `~/.gemini/antigravity-cli/brain/${convId}`,
    ])
    // Second thumbnail call in same turn hits cache (no extra SSH exec).
    expect(
      await reader.read('buildbox/t10', `file://${brainPng}`, {
        thumbnail: true,
      }),
    ).toBe(`data:image/png;base64,${smallPng.toString('base64')}`)
    expect(execCalls).toHaveLength(1)
    // Advancing terminal turn invalidates remote thumbnail cache cleanly.
    turn = 2
    expect(
      await reader.read('buildbox/t10', `file://${brainPng}`, {
        thumbnail: true,
      }),
    ).toBe(`data:image/png;base64,${smallPng.toString('base64')}`)
    expect(execCalls).toHaveLength(2)

    // Tricky shell metacharacters, remote $TMPDIR (with trailing slash), and herdr-core files succeed safely.
    expect(await reader.read('buildbox/t10', trickyPng)).toBe(
      `data:image/png;base64,${png.toString('base64')}`,
    )
    expect(await reader.read('buildbox/t10', tmpPng)).toBe(
      `data:image/png;base64,${smallPng.toString('base64')}`,
    )
    expect(await reader.read('buildbox/t10', herdrUploadPng)).toBe(
      `data:image/png;base64,${smallPng.toString('base64')}`,
    )

    // Remote security denials: outside root, symlink leaf, symlink dir, spoofed HTML .png, oversized, FIFO.
    expect(await reader.read('buildbox/t10', outsidePng)).toBeUndefined()
    expect(await reader.read('buildbox/t10', symlinkEscape)).toBeUndefined()
    expect(
      await reader.read(
        'buildbox/t10',
        path.join(dirSymlinkEscape, 'secret.png'),
      ),
    ).toBeUndefined()
    expect(await reader.read('buildbox/t10', spoofedPng)).toBeUndefined()
    expect(await reader.read('buildbox/t10', oversizedPng)).toBeUndefined()
    expect(await reader.read('buildbox/t10', fifoPath)).toBeUndefined()

    // Remote bare $HOME and `/` as terminal cwd must never grant access to ~/.ssh or outside dirs.
    currentCwd = remoteHome
    expect(await reader.read('buildbox/t10', homeSecretPng)).toBeUndefined()
    currentCwd = '/'
    expect(await reader.read('buildbox/t10', outsidePng)).toBeUndefined()
  })

  test('isolates remote thumbnail cache across terminals on the same host and across same-turn rebind or cwd changes', async () => {
    const root = makeTempDir('vela-herdr-asst-remote-cache-')
    const remoteHome = path.join(root, 'home')
    const repoA = path.join(root, 'repo-a')
    const repoB = path.join(root, 'repo-b')
    const remoteTmp = path.join(root, 'rtmp')
    const convA = 'conv-alpha'
    const convB = 'conv-beta'
    const largePng = makePng(900, 600)
    const thumbPng = makePng(240, 160)

    const repoAPng = path.join(repoA, 'secret-a.png')
    const brainAPng = path.join(
      remoteHome,
      '.gemini',
      'antigravity-cli',
      'brain',
      convA,
      'scratch',
      'brain-a.png',
    )
    writeFile(repoAPng, largePng)
    writeFile(brainAPng, largePng)
    mkdirSync(repoB, { recursive: true })
    mkdirSync(remoteTmp, { recursive: true })

    let t10Cwd = repoA
    let t10Conv = convA
    let t10StatusMs = 1_700_000_000_000
    const buildTerminals = () => [
      makeTerminal('buildbox/t10', {
        machine: 'buildbox',
        cwd: t10Cwd,
        turn: 1,
        status_ms: t10StatusMs,
      }),
      makeTerminal('buildbox/t11', {
        machine: 'buildbox',
        cwd: repoB,
        turn: 1,
        status_ms: 1_700_000_000_000,
      }),
    ]

    let execCount = 0
    const client: HerdrAttachmentImageClient = {
      getSnapshot: () => ({ socketPath: null, terminals: buildTerminals() }),
      machineExec: async (opts) => {
        execCount++
        return execPosixScript(opts.argv!, {
          HOME: remoteHome,
          TMPDIR: remoteTmp,
        })
      },
    }

    const reader = createHerdrAssistantImageReader({
      client,
      resolveActiveBinding: async (addr) => {
        const terminals = buildTerminals()
        const term = terminals.find((t) => t.address === addr)
        if (!term) return null
        const cid = addr === 'buildbox/t10' ? t10Conv : convB
        return {
          terminal: term,
          binding: {
            kind: 'file',
            engine: 'agy',
            sessionId: cid,
            path: `.gemini/antigravity-cli/brain/${cid}/.system_generated/logs/transcript.jsonl`,
            source: 'lock',
          },
          homeDir: '/local/unused',
        }
      },
      resizeImage: () => `data:image/png;base64,${thumbPng.toString('base64')}`,
    })

    const expectedThumb = `data:image/png;base64,${thumbPng.toString('base64')}`

    // Terminal t10 warms remote thumbnail cache for its own repoA and convA images (turn 1).
    expect(
      await reader.read('buildbox/t10', repoAPng, { thumbnail: true }),
    ).toBe(expectedThumb)
    expect(
      await reader.read('buildbox/t10', brainAPng, { thumbnail: true }),
    ).toBe(expectedThumb)
    expect(execCount).toBe(2)

    // Same-turn sibling terminal t11 on the SAME remote host MUST NOT get cached hits for t10's files.
    expect(
      await reader.read('buildbox/t11', repoAPng, { thumbnail: true }),
    ).toBeUndefined()
    expect(
      await reader.read('buildbox/t11', brainAPng, { thumbnail: true }),
    ).toBeUndefined()
    expect(execCount).toBe(4)

    // Rebinding t10 to convB within the SAME turn 1 must invalidate brainA authorization (no stale hit).
    t10Conv = convB
    expect(
      await reader.read('buildbox/t10', brainAPng, { thumbnail: true }),
    ).toBeUndefined()
    expect(execCount).toBe(5)

    // Moving t10 cwd from repoA to repoB within the SAME turn 1 must invalidate repoA authorization.
    t10Cwd = repoB
    expect(
      await reader.read('buildbox/t10', repoAPng, { thumbnail: true }),
    ).toBeUndefined()
    expect(execCount).toBe(6)

    // Updating status_ms on t10 also busts the remote thumbnail cache cleanly even within turn 1.
    t10Cwd = repoA
    expect(
      await reader.read('buildbox/t10', repoAPng, { thumbnail: true }),
    ).toBe(expectedThumb)
    const countBeforeStatusBump = execCount
    t10StatusMs += 1000
    expect(
      await reader.read('buildbox/t10', repoAPng, { thumbnail: true }),
    ).toBe(expectedThumb)
    expect(execCount).toBe(countBeforeStatusBump + 1)
  })
})

describe('Herdr IPC dispatch & Projects readWorkspaceImage', () => {
  test('dispatchHerdrRequest validates readAssistantImage inputs and dispatches safely', async () => {
    const root = makeTempDir('vela-herdr-asst-ipc-')
    const cwd = path.join(root, 'repo')
    const png = makePng(32, 32)
    const imgPath = path.join(cwd, 'ipc.png')
    writeFile(imgPath, png)

    const client = {
      getSnapshot: () => ({
        connection: 'connected',
        socketPath: null,
        version: '0.1',
        coreName: 'default',
        features: [],
        terminals: [makeTerminal('t1', { cwd })],
        machines: [],
        docs: {},
        templates: [],
        herdrAppAvailable: false,
        sessionTitles: {},
      }),
      label: async () => makeTerminal('t1', { cwd }),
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
        method: 'readAssistantImage',
        terminal: '-bad',
        path: imgPath,
      }),
    ).rejects.toThrow(TypeError)
    await expect(
      dispatchHerdrRequest(client, seen, registry, sender, {
        method: 'readAssistantImage',
        terminal: 't1',
        path: '',
      }),
    ).rejects.toThrow(TypeError)
    await expect(
      dispatchHerdrRequest(client, seen, registry, sender, {
        method: 'readAssistantImage',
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
        method: 'readAssistantImage',
        terminal: 't1',
        path: `file://${imgPath}`,
        thumbnail: true,
      },
      undefined,
      { launchOptions: { home: root, env: { HOME: root } } },
    )
    expect(result).toBe(`data:image/png;base64,${png.toString('base64')}`)
  })

  test('readWorkspaceImage enforces local project/worktree/temp containment and rejects Lark, docker, symlinks, and $HOME', async () => {
    const root = makeTempDir('vela-proj-ws-img-')
    const home = path.join(root, 'home')
    const projectDir = path.join(root, 'project')
    const worktreeDir = path.join(root, 'worktree')
    const outsideDir = path.join(root, 'outside')
    const tmpDir = path.join(root, 'tmp')

    const png = makePng(48, 48)
    const projImg = path.join(projectDir, 'shot.png')
    const wtImg = path.join(worktreeDir, 'wt-shot.png')
    const tmpImg = path.join(tmpDir, 'tmp-shot.png')
    const outsideImg = path.join(outsideDir, 'secret.png')
    const homeSecretImg = path.join(home, 'private.png')
    const symlinkEscape = path.join(projectDir, 'link.png')
    const spoofedPng = path.join(projectDir, 'spoof.png')

    writeFile(projImg, png)
    writeFile(wtImg, png)
    writeFile(tmpImg, png)
    writeFile(outsideImg, png)
    writeFile(homeSecretImg, png)
    symlinkSync(outsideImg, symlinkEscape)
    writeFile(spoofedPng, '<svg/>')

    const projects = new Map([
      [
        'proj-local',
        {
          id: 'proj-local',
          cwd: projectDir,
          archived: false,
          defaultLocation: { environment: 'local', cwd: projectDir },
        },
      ],
      [
        'proj-lark',
        {
          id: 'proj-lark',
          cwd: projectDir,
          archived: false,
          defaultLocation: { environment: 'local', cwd: projectDir },
        },
      ],
    ])
    const worktrees = new Map([
      [
        'wt-1',
        {
          id: 'wt-1',
          status: 'active',
          environment: 'local',
          path: worktreeDir,
          workspaceCwd: projectDir,
          repoRoot: projectDir,
        },
      ],
      [
        'wt-docker-inactive',
        {
          id: 'wt-docker-inactive',
          status: 'archived',
          environment: 'docker-dev',
          path: worktreeDir,
          workspaceCwd: projectDir,
          repoRoot: projectDir,
        },
      ],
    ])
    const sessions = new Map([
      [
        'sess-local',
        {
          id: 'sess-local',
          projectId: 'proj-local',
          worktreeId: 'wt-1',
          kind: 'work',
          archived: false,
          location: { environment: 'local', cwd: worktreeDir },
        },
      ],
      [
        'sess-docker',
        {
          id: 'sess-docker',
          projectId: 'proj-local',
          worktreeId: null,
          kind: 'work',
          archived: false,
          location: { environment: 'docker-dev', cwd: projectDir },
        },
      ],
      [
        'sess-docker-inactive-wt',
        {
          id: 'sess-docker-inactive-wt',
          projectId: null,
          worktreeId: 'wt-docker-inactive',
          kind: 'work',
          archived: false,
          location: null,
        },
      ],
      [
        'sess-lark',
        {
          id: 'sess-lark',
          projectId: 'proj-lark',
          worktreeId: null,
          kind: 'chat',
          archived: false,
          location: { environment: 'local', cwd: projectDir },
        },
      ],
      [
        'sess-home',
        {
          id: 'sess-home',
          projectId: null,
          worktreeId: null,
          kind: 'work',
          archived: false,
          location: { environment: 'local', cwd: home },
        },
      ],
    ])

    const fakeRt = {
      sessions: {
        get: async (id: string) => sessions.get(id) ?? null,
      },
      projects: {
        list: async () => [...projects.values()],
        get: async (id: string) => projects.get(id) ?? null,
      },
      worktrees: {
        get: async (id: string) => worktrees.get(id) ?? null,
      },
      bindings: {
        list: async () => [
          {
            channel: 'lark',
            externalId: 'oc_123',
            kind: 'group',
            projectId: 'proj-lark',
            sessionId: 'sess-lark',
            enabled: true,
          },
        ],
      },
      settings: {
        get: async () => ({ lark: { enabled: true } }),
      },
    } as unknown as VelaRuntime

    const opts = { home, env: { HOME: home, TMPDIR: tmpDir } }
    const expected = `data:image/png;base64,${png.toString('base64')}`

    expect(
      await readWorkspaceImage(
        fakeRt,
        { sessionId: 'sess-local', path: projImg },
        [],
        undefined,
        opts,
      ),
    ).toBe(expected)
    expect(
      await readWorkspaceImage(
        fakeRt,
        { sessionId: 'sess-local', path: `file://${wtImg}` },
        [],
        undefined,
        opts,
      ),
    ).toBe(expected)
    expect(
      await readWorkspaceImage(
        fakeRt,
        { sessionId: 'sess-local', path: tmpImg },
        [],
        undefined,
        opts,
      ),
    ).toBe(expected)

    // Thumbnail resolver hook is invoked with stable identity and can short-circuit disk reads.
    let resolverCalls = 0
    const cachedThumb = await readWorkspaceImage(
      fakeRt,
      { sessionId: 'sess-local', path: projImg, thumbnail: true },
      [],
      async (identity, load) => {
        resolverCalls++
        expect(identity).toContain('workspace-img')
        return load()
      },
      opts,
    )
    expect(cachedThumb).toBe(expected)
    expect(resolverCalls).toBe(1)

    // Denials: outside root, symlink escape, spoofed SVG, docker env, Lark session, bare $HOME quick session.
    expect(
      await readWorkspaceImage(
        fakeRt,
        { sessionId: 'sess-local', path: outsideImg },
        [],
        undefined,
        opts,
      ),
    ).toBeUndefined()
    expect(
      await readWorkspaceImage(
        fakeRt,
        { sessionId: 'sess-local', path: symlinkEscape },
        [],
        undefined,
        opts,
      ),
    ).toBeUndefined()
    expect(
      await readWorkspaceImage(
        fakeRt,
        { sessionId: 'sess-local', path: spoofedPng },
        [],
        undefined,
        opts,
      ),
    ).toBeUndefined()
    expect(
      await readWorkspaceImage(
        fakeRt,
        { sessionId: 'sess-docker', path: projImg },
        [],
        undefined,
        opts,
      ),
    ).toBeUndefined()
    // Inactive non-local worktree must still fail closed rather than falling through to standaloneWorkspace.
    expect(
      await readWorkspaceImage(
        fakeRt,
        { sessionId: 'sess-docker-inactive-wt', path: projImg },
        [projectDir],
        undefined,
        opts,
      ),
    ).toBeUndefined()
    expect(
      await readWorkspaceImage(
        fakeRt,
        { sessionId: 'sess-lark', path: projImg },
        [],
        undefined,
        opts,
      ),
    ).toBeUndefined()
    expect(
      await readWorkspaceImage(
        fakeRt,
        { sessionId: 'sess-home', path: homeSecretImg },
        [home],
        undefined,
        opts,
      ),
    ).toBeUndefined()

    // One-shot helper sanity check.
    expect(
      await readHerdrAssistantImage(
        {
          getSnapshot: () => ({
            socketPath: null,
            terminals: [makeTerminal('t1', { cwd: projectDir })],
          }),
          machineExec: async () => {
            throw new Error('unused')
          },
        },
        't1',
        projImg,
        { home, env: { HOME: home } },
      ),
    ).toBe(expected)
  })
})

describe('ReplyText & HerdrTranscriptBody assistant image Markdown rendering', () => {
  const sampleMarkdown = [
    '![Local screenshot](/tmp/a.png)',
    '',
    '![File screenshot](file:///tmp/b.png)',
    '',
    '- [verify-overlay-loading.png](file:///Users/dev/.gemini/antigravity-cli/brain/conv-1/scratch/verify-overlay-loading.png)',
    '- [![Wrapped](/tmp/c.png)](/tmp/c.png)',
    '- [**![Nested wrapped](/tmp/d.png)**](/tmp/d.png)',
    '- [spec.pdf](file:///tmp/spec.pdf)',
    '- ![Vector](/tmp/icon.svg)',
    '- [Docs](https://docs.example.test/guide)',
    '- ![Remote](https://img.example.test/chart.png)',
  ].join('\n')

  test('renders local/file raster images and links inside AssistantImageContext without leaking file:// or sentinel URLs into DOM', () => {
    const html = renderToStaticMarkup(
      createElement(
        AssistantImageContext.Provider,
        { value: { scopeKey: 'test', readImage: async () => undefined } },
        createElement(ReplyText, { text: sampleMarkdown, live: false }),
      ),
    )

    // 5 raster targets (`a.png`, `b.png`, `verify-overlay-loading.png`, wrapped `c.png`, nested wrapped `d.png`) render ImagePreview slots.
    expect(html.match(/data-assistant-image="true"/g) ?? []).toHaveLength(5)
    // Only the plain text link (not `[![alt](c.png)](c.png)` or `[**![alt](d.png)**](d.png)`) renders an image-link card.
    expect(html.match(/data-assistant-image-link="true"/g) ?? []).toHaveLength(
      1,
    )
    expect(html).toContain('verify-overlay-loading.png')

    // Never emit `file://` or internal sentinel strings into rendered HTML attributes.
    expect(html).not.toContain('file://')
    expect(html).not.toContain('vela-local-img:')

    // Non-image file:// link & SVG stay plain text; http(s) link and external image stay untouched.
    expect(html).toContain('spec.pdf')
    expect(html).toContain('<span>Vector</span>')
    expect(html).toContain('href="https://docs.example.test/guide"')
    expect(html).toContain('Load image from img.example.test')
  })

  test('strips local/file image rendering cleanly when AssistantImageContext is absent', () => {
    const html = renderToStaticMarkup(
      createElement(ReplyText, { text: sampleMarkdown, live: false }),
    )
    expect(html).not.toContain('data-assistant-image')
    expect(html).not.toContain('file://')
    expect(html).not.toContain('vela-local-img:')
    expect(html).toContain('<span>Local screenshot</span>')
    expect(html).toContain('<span>File screenshot</span>')
    expect(html).toContain('verify-overlay-loading.png')
    expect(html).toContain('href="https://docs.example.test/guide"')
    expect(html).toContain('Load image from img.example.test')
  })

  test('HerdrTranscriptBody provides AssistantImageContext for assistant Markdown replies', () => {
    const messages: Message[] = [
      {
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        text: 'Screenshots:\n- [verify-overlay-loading.png](file:///Users/dev/.gemini/antigravity-cli/brain/conv-1/scratch/verify-overlay-loading.png)',
        createdAt: '2026-12-21T10:00:00.000Z',
      },
    ]
    const state: HerdrTranscriptState<Message> = {
      terminal: 't1',
      binding: {
        kind: 'file',
        engine: 'agy',
        sessionId: 'conv-1',
        source: 'lock',
      },
      messages,
      hasEarlier: false,
      totalLines: 1,
    }
    const html = renderToStaticMarkup(
      createElement(HerdrTranscriptBody, {
        terminal: makeTerminal('t1'),
        title: 'Antigravity',
        state,
        loadingEarlier: false,
        onLoadEarlier: async () => {},
      }),
    )
    expect(html).toContain('data-assistant-image="true"')
    expect(html).toContain('data-assistant-image-link="true"')
    expect(html).not.toContain('file://')
    expect(html).not.toContain('vela-local-img:')
  })

  test('keeps mid-sentence image links unbroken inline with a deduplicated below-block thumbnail strip and block-breaks mid-sentence ![alt] (#1136)', () => {
    const markdown = [
      '放大裁切原图 [`photo-1.png`](file:///tmp/photo-1.png) 与 [photo-1.png](file:///tmp/photo-1.png) 后可以看到详情：',
      '',
      '放大裁切内联 ![inline-shot.png](/tmp/inline-shot.png) 后继续说明。',
      '',
      '### 现场拆解 [heading.png](file:///tmp/heading.png)',
      '',
      '| 列 | 说明 |',
      '| --- | --- |',
      '| 1 | 详见 [cell.png](file:///tmp/cell.png) |',
      '',
      '- 列表内引用 [`list.png`](file:///tmp/list.png) 后跟子列表：',
      '  - [nested-standalone.png](file:///tmp/nested-standalone.png)',
    ].join('\n')

    const html = renderToStaticMarkup(
      createElement(
        AssistantImageContext.Provider,
        { value: { scopeKey: 'test', readImage: async () => undefined } },
        createElement(ReplyText, { text: markdown, live: false }),
      ),
    )

    // Mid-sentence paragraph keeps both inline buttons inside `<p>` and places ONE deduplicated strip AFTER `</p>` (valid HTML5, no `<div>` in `<p>`).
    const paraMatch = html.match(/<p[^>]*>放大裁切原图[\s\S]*?<\/p>/)
    expect(paraMatch).not.toBeNull()
    expect(paraMatch![0]).not.toContain('<div')
    expect(paraMatch![0]).not.toContain('data-assistant-image-link="true"')
    expect(
      paraMatch![0].match(/data-assistant-image-inline-link="true"/g) ?? [],
    ).toHaveLength(2)
    expect(html).toMatch(
      /<\/p><div[^>]*data-assistant-image-strip="true"[^>]*>[\s\S]*?photo-1\.png/,
    )

    // Mid-sentence `![alt]` uses block-level `grid my-2` instead of `inline-grid`.
    const inlineImgPara = html.match(/<p[^>]*>放大裁切内联[\s\S]*?<\/p>/)
    expect(inlineImgPara).not.toBeNull()
    expect(inlineImgPara![0]).toContain('relative grid place-items-center my-2')
    expect(inlineImgPara![0]).not.toContain('inline-grid')

    // Heading renders strip after `</h3>`; table cell renders inline button + strip inside `<td>`.
    expect(html).toMatch(
      /<h3[^>]*>[\s\S]*?data-assistant-image-inline-link="true"[\s\S]*?<\/h3><div[^>]*data-assistant-image-strip="true"/,
    )
    expect(html).toMatch(
      /<td[^>]*>[\s\S]*?data-assistant-image-inline-link="true"[\s\S]*?<div[^>]*data-assistant-image-strip="true"[\s\S]*?<\/td>/,
    )

    // Tight `<li>` puts strip before nested `<ul>`, and nested standalone bullet stays standalone (not inline-prose).
    expect(html).toMatch(
      /列表内引用[\s\S]*?data-assistant-image-inline-link="true"[\s\S]*?<div[^>]*data-assistant-image-strip="true"[\s\S]*?<ul>[\s\S]*?<li><span[^>]*data-assistant-image-link="true"/,
    )

    // Exactly 5 thumbnail link cards total: deduplicated `photo-1.png`, `heading.png`, `cell.png`, `list.png`, `nested-standalone.png`.
    expect(html.match(/data-assistant-image-link="true"/g) ?? []).toHaveLength(
      5,
    )
    expect(html).not.toContain('file://')
    expect(html).not.toContain('vela-local-img:')

    // Without AssistantImageContext, zero inline buttons or strips are rendered.
    const stripped = renderToStaticMarkup(
      createElement(ReplyText, { text: markdown, live: false }),
    )
    expect(stripped).not.toContain('data-assistant-image')
    expect(stripped).not.toContain('file://')
    expect(stripped).not.toContain('vela-local-img:')
  })

  test('segments tight <li> around nested code blocks without hoisting or duplicating trailing media and keeps single standalone cards out of flex-row (#1136)', () => {
    const markdown = [
      '- Intro [a.png](/tmp/a.png)',
      '  ```js',
      '  x()',
      '  ```',
      '  After code [b.png](/tmp/b.png)',
      '- ```js',
      '  y()',
      '  ```',
      '  After block ![shot.png](/tmp/shot.png) trailing text',
      '',
      '[`single.png`](file:///tmp/single.png)',
      '',
      '[one.png](file:///tmp/one.png) [two.png](file:///tmp/two.png)',
    ].join('\n')

    const html = renderToStaticMarkup(
      createElement(
        AssistantImageContext.Provider,
        { value: { scopeKey: 'test', readImage: async () => undefined } },
        createElement(ReplyText, { text: markdown, live: false }),
      ),
    )

    // First tight <li>: a.png inline link + strip appear BEFORE <pre>, b.png inline link + strip appear AFTER </pre>, with exactly 1 card each (zero duplication).
    const preIdx = html.indexOf('<pre')
    const preEndIdx = html.indexOf('</pre>')
    const aCaptionIdx = html.indexOf('>a.png</span>')
    const bCaptionIdx = html.indexOf('>b.png</span>')
    expect(preIdx).toBeGreaterThan(-1)
    expect(aCaptionIdx).toBeGreaterThan(-1)
    expect(aCaptionIdx).toBeLessThan(preIdx)
    expect(bCaptionIdx).toBeGreaterThan(preEndIdx)
    expect(html.slice(0, preIdx)).toContain('data-assistant-image-strip="true"')
    expect(html.slice(preEndIdx, bCaptionIdx)).toContain(
      'data-assistant-image-strip="true"',
    )
    expect(html.match(/aria-label="Open image a\.png"/g) ?? []).toHaveLength(1)
    expect(html.match(/aria-label="Open image b\.png"/g) ?? []).toHaveLength(1)
    expect(html.match(/>a\.png<\/span>/g) ?? []).toHaveLength(1)
    expect(html.match(/>b\.png<\/span>/g) ?? []).toHaveLength(1)

    // Second tight <li>: trailing ![shot.png] after fenced code renders as block grid (`my-2`), not `inline-grid`.
    const afterBlockIdx = html.indexOf('After block')
    const afterBlockSlice = html.slice(afterBlockIdx, afterBlockIdx + 700)
    expect(afterBlockSlice).toContain('relative grid place-items-center my-2')
    expect(afterBlockSlice).not.toContain('inline-grid')

    // Single standalone image link <p> does NOT add `flex flex-wrap`, while 2+ standalone links DO use `flex flex-wrap`.
    expect(html).not.toMatch(/<p[^>]*flex flex-wrap[^>]*>[\s\S]*?single\.png/)
    expect(html).toMatch(
      /<p[^>]*flex flex-wrap[^>]*>[\s\S]*?one\.png[\s\S]*?two\.png/,
    )
  })
})
