import { afterEach, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createPackage } from '@electron/asar'
import { create } from 'tar'
import {
  activationResult,
  desktopPlan,
  relaunch,
} from '../src/main/updates/activation.ts'
import { desktopAssets } from '../src/main/updates/feed.ts'
import {
  copyStagedArtifact,
  download,
  stageDesktop,
  unpack,
} from '../src/main/updates/installer.ts'
import {
  prepareRestart,
  readDrafts,
  writeRestart,
} from '../src/main/updates/restart.ts'
import {
  attachmentDrafts,
  drafts,
} from '../src/renderer/components/composer-drafts.ts'
import { restoreDrafts, saveDrafts } from '../src/renderer/update-drafts.ts'

const dirs: string[] = []
function scratch() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'Vela update ')))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

const target = {
  version: '1.1.0',
  coreVersion: '1.0.0',
  channel: 'stable',
  protocolVersion: 10,
  platform: 'linux',
  arch: 'x64',
  sha256: '',
  url: '',
  size: 0,
  notesUrl: '',
} as const
function resolve(executable: string) {
  const root = dirname(executable)
  const resources = join(root, 'resources')
  const version = readFileSync(executable).subarray(20).toString()
  return {
    executable,
    root,
    resources,
    cli: join(resources, 'cli.mjs'),
    daemon: join(resources, 'daemon.mjs'),
    version,
    coreVersion: target.coreVersion,
  }
}

async function fixture(machine = 62, asar = false) {
  const base = scratch()
  const name = 'Vela-linux-x64'
  const exe = join(base, name, 'Vela')
  const source = scratch()
  for (const [dir, version] of [
    [base, '1.0.0'],
    [source, target.version],
  ]) {
    mkdirSync(join(dir, name))
    const header = Buffer.alloc(20)
    header.writeUInt32BE(0x7f454c46)
    header[4] = 2
    header[5] = 1
    header.writeUInt16LE(machine, 18)
    writeFileSync(
      join(dir, name, 'Vela'),
      Buffer.concat([header, Buffer.from(version)]),
      { mode: 0o755 },
    )
  }
  if (asar) {
    const app = scratch()
    writeFileSync(join(app, 'main.js'), 'export default 42')
    const resources = join(source, name, 'resources')
    mkdirSync(resources)
    await createPackage(app, join(resources, 'app.asar'))
  }
  const file = join(source, 'update.tgz')
  await create({ cwd: source, file, gzip: true }, [name])
  const bytes = readFileSync(file)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const build = {
    ...target,
    url: `data:application/gzip;base64,${bytes.toString('base64')}`,
    size: bytes.length,
    sha256,
  }
  const deps = {
    resolve,
    download,
    async verify(asset: { sha256: string }, file: string) {
      if (
        asset.sha256 !==
        createHash('sha256').update(readFileSync(file)).digest('hex')
      )
        throw Error('Digest mismatch')
    },
  }
  const signal = new AbortController().signal
  return { base, exe, build, deps, signal }
}

test('Electron updater extracts app.asar as one file and fingerprints its physical bytes', async () => {
  const { base, exe, build } = await fixture(62, true)
  const input = join(base, 'input.json')
  writeFileSync(input, JSON.stringify({ exe, build }))
  const messages: unknown[] = []
  const helper = Bun.spawn(
    [
      createRequire(import.meta.url)('electron'),
      join(import.meta.dir, 'fixtures/update-worker.mjs'),
      '--apply',
      build.sha256,
      input,
    ],
    {
      env: {
        HOME: base,
        VELA_DIR: join(base, 'data'),
        ELECTRON_RUN_AS_NODE: '1',
      },
      serialization: 'json',
      ipc: (message) => messages.push(message),
      stderr: 'pipe',
      timeout: 10000,
    },
  )
  const [code, errors] = await Promise.all([
    helper.exited,
    new Response(helper.stderr).text(),
  ])
  expect(code, errors).toBe(0)
  expect(messages).toContainEqual({
    phase: 'cancelled',
    message: 'Verified staged archive',
  })
}, 15000)

test('staged Electron updater verifies Ed25519 envelope and SHA-256 with zero direct network calls (#941)', async () => {
  const { base, exe, build } = await fixture(62, true)
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pin = publicKey
    .export({ format: 'der', type: 'spki' })
    .toString('base64')
  const archiveBytes = Buffer.from(build.url.split(',')[1]!, 'base64')
  const metadata = {
    schema: 1,
    version: build.version,
    channel: 'stable',
    coreVersion: build.coreVersion,
    protocolVersion: build.protocolVersion,
    assets: desktopAssets(build.version).map(({ name: _name, ...asset }) => ({
      ...asset,
      size: archiveBytes.length,
      sha256: build.sha256,
    })),
  }
  const payload = JSON.stringify(metadata)
  const envelope = {
    payload,
    signature: sign(null, Buffer.from(payload), privateKey).toString('base64'),
  }
  const stagedDir = join(base, '.vela-update-stage-test')
  mkdirSync(stagedDir)
  const envelopePath = join(stagedDir, 'envelope.json')
  const archivePath = join(stagedDir, 'update.tar.gz')
  writeFileSync(envelopePath, JSON.stringify(envelope))
  writeFileSync(archivePath, archiveBytes)

  const input = join(base, 'input-staged.json')
  writeFileSync(
    input,
    JSON.stringify({
      exe,
      build,
      pin,
      disallowNetwork: true,
      verifyPlatform: 'linux',
      verifyArch: 'x64',
    }),
  )
  const messages: unknown[] = []
  const helper = Bun.spawn(
    [
      createRequire(import.meta.url)('electron'),
      join(import.meta.dir, 'fixtures/update-worker.mjs'),
      '--apply',
      build.sha256,
      input,
    ],
    {
      env: {
        HOME: base,
        VELA_DIR: join(base, 'data'),
        ELECTRON_RUN_AS_NODE: '1',
        VELA_UPDATE_STAGED_ENVELOPE: envelopePath,
        VELA_UPDATE_STAGED_ARCHIVE: archivePath,
      },
      serialization: 'json',
      ipc: (message) => messages.push(message),
      stderr: 'pipe',
      timeout: 10000,
    },
  )
  const [code, errors] = await Promise.all([
    helper.exited,
    new Response(helper.stderr).text(),
  ])
  expect(code, errors).toBe(0)
  expect(messages).toContainEqual({
    phase: 'cancelled',
    message: 'Verified staged archive',
  })
  expect(existsSync(stagedDir)).toBe(false)

  // Tampered staged archive fails SHA-256 inside the worker and still cleans up staged inputs.
  const badDir = join(base, '.vela-update-stage-bad')
  mkdirSync(badDir)
  const badEnv = join(badDir, 'envelope.json')
  const badArc = join(badDir, 'update.tar.gz')
  const tampered = Buffer.from(archiveBytes)
  tampered[0] = (tampered[0]! ^ 0xff) & 0xff
  writeFileSync(badEnv, JSON.stringify(envelope))
  writeFileSync(badArc, tampered)
  const badHelper = Bun.spawn(
    [
      createRequire(import.meta.url)('electron'),
      join(import.meta.dir, 'fixtures/update-worker.mjs'),
      '--apply',
      build.sha256,
      input,
    ],
    {
      env: {
        HOME: base,
        VELA_DIR: join(base, 'data'),
        ELECTRON_RUN_AS_NODE: '1',
        VELA_UPDATE_STAGED_ENVELOPE: badEnv,
        VELA_UPDATE_STAGED_ARCHIVE: badArc,
      },
      serialization: 'json',
      ipc: () => {},
      stderr: 'pipe',
      timeout: 10000,
    },
  )
  const [badCode, badErr] = await Promise.all([
    badHelper.exited,
    new Response(badHelper.stderr).text(),
  ])
  expect(badCode).not.toBe(0)
  expect(badErr).toContain('SHA-256')
  expect(existsSync(badDir)).toBe(false)

  // Staged paths outside .vela-update-stage-*, with wrong basenames, or via a symlinked stage dir
  // are rejected without deleting any of the target files on disk.
  const outsideDir = join(base, 'keep-outside')
  mkdirSync(outsideDir)
  const keepEnv = join(outsideDir, 'envelope.json')
  const keepArc = join(outsideDir, 'update.tar.gz')
  writeFileSync(keepEnv, 'keep-env')
  writeFileSync(keepArc, 'keep-arc')

  const wrongNameDir = join(base, '.vela-update-stage-wrong')
  mkdirSync(wrongNameDir)
  const wrongEnv = join(wrongNameDir, 'other.json')
  const wrongArc = join(wrongNameDir, 'other.tar.gz')
  writeFileSync(wrongEnv, 'wrong-env')
  writeFileSync(wrongArc, 'wrong-arc')

  const linkStageDir = join(base, '.vela-update-stage-link')
  symlinkSync(outsideDir, linkStageDir)

  for (const [envPath, arcPath, preserved] of [
    [keepEnv, keepArc, [keepEnv, keepArc]],
    [wrongEnv, wrongArc, [wrongEnv, wrongArc]],
    [
      join(linkStageDir, 'envelope.json'),
      join(linkStageDir, 'update.tar.gz'),
      [keepEnv, keepArc],
    ],
  ] as const) {
    const rejected = Bun.spawn(
      [
        createRequire(import.meta.url)('electron'),
        join(import.meta.dir, 'fixtures/update-worker.mjs'),
        '--apply',
        build.sha256,
        input,
      ],
      {
        env: {
          HOME: base,
          VELA_DIR: join(base, 'data'),
          ELECTRON_RUN_AS_NODE: '1',
          VELA_UPDATE_STAGED_ENVELOPE: envPath,
          VELA_UPDATE_STAGED_ARCHIVE: arcPath,
        },
        serialization: 'json',
        ipc: () => {},
        stderr: 'pipe',
        timeout: 10000,
      },
    )
    const [rejCode, rejErr] = await Promise.all([
      rejected.exited,
      new Response(rejected.stderr).text(),
    ])
    expect(rejCode).not.toBe(0)
    expect(rejErr).toContain('Invalid staged Desktop update paths')
    for (const file of preserved) expect(existsSync(file)).toBe(true)
  }

  // copyStagedArtifact rejects symlinks and size mismatches; download routes through custom fetcher.
  const scratchDir = scratch()
  const linkPath = join(scratchDir, 'link.tgz')
  const realFile = join(scratchDir, 'real.tgz')
  writeFileSync(realFile, 'abc')
  symlinkSync(realFile, linkPath)
  const signal = new AbortController().signal
  await expect(
    copyStagedArtifact(
      { ...target, size: 3 },
      linkPath,
      join(scratchDir, 'out-link.tgz'),
      signal,
    ),
  ).rejects.toThrow()
  await expect(
    copyStagedArtifact(
      { ...target, size: 2 },
      realFile,
      join(scratchDir, 'out-big.tgz'),
      signal,
    ),
  ).rejects.toThrow('signed size')
  await expect(
    copyStagedArtifact(
      { ...target, size: 4 },
      realFile,
      join(scratchDir, 'out-small.tgz'),
      signal,
    ),
  ).rejects.toThrow('Incomplete download')
  const fetched: string[] = []
  await download(
    { ...target, url: 'https://example.invalid/update.tgz', size: 3 },
    join(scratchDir, 'fetched.tgz'),
    signal,
    async (url) => {
      fetched.push(url)
      return new Response('abc')
    },
  )
  expect(fetched).toEqual(['https://example.invalid/update.tgz'])
  expect(readFileSync(join(scratchDir, 'fetched.tgz'), 'utf8')).toBe('abc')
}, 15000)

test('update controller routes feed checks and archive downloads through net.fetch and cleans up staged files (#941)', async () => {
  const fixturePath = join(import.meta.dir, 'fixtures/update-controller.ts')
  const result = await Bun.$`${process.execPath} ${fixturePath}`
    .env({ PATH: process.env.PATH })
    .json()
  expect(result.ok).toBe(true)
})

test('same-Core update waits for idle and GUI exit, supports rollback and preserves a separate CLI', async () => {
  const { base, exe, build, deps, signal } = await fixture()
  const cli = join(base, 'vela')
  writeFileSync(cli, 'npm')
  const stage = await stageDesktop(resolve(exe), build, signal, deps)
  const idle = Promise.withResolvers<void>()
  const exited = Promise.withResolvers<void>()
  let quits = 0
  const plan = desktopPlan(resolve(exe), build, stage, async () => {
    quits++
    await exited.promise
  })
  await plan.verify()
  expect(plan.fromVersion).toBe(plan.targetVersion)
  expect(plan.targetProtocolVersion).toBe(build.protocolVersion)
  expect(plan.candidateId).toBe(build.sha256)
  const switching = idle.promise.then(() => plan.install())
  expect(await plan.isTargetInstalled()).toBe(false)
  expect(quits).toBe(0)
  idle.resolve()
  await idle.promise
  expect(quits).toBe(1)
  expect(resolve(exe).version).toBe('1.0.0')
  exited.resolve()
  await switching
  expect(await stage.installedVersion()).toBe(build.coreVersion)
  expect(await stage.isTargetInstalled()).toBe(true)
  expect(resolve(exe).version).toBe(build.version)
  await stage.rollback()
  await stage.cleanup(false)
  expect(resolve(exe).version).toBe('1.0.0')
  expect(readFileSync(cli, 'utf8')).toBe('npm')
})

test('failed downloads, invalid assets and changed destinations leave the running build alone', async () => {
  const { exe, build, signal, deps } = await fixture()
  const current = resolve(exe)
  await expect(
    stageDesktop(current, { ...build, size: build.size + 1 }, signal, deps),
  ).rejects.toThrow('Incomplete download')
  await expect(
    stageDesktop(current, { ...build, sha256: 'bad' }, signal, deps),
  ).rejects.toThrow('Digest mismatch')
  await expect(
    stageDesktop(current, { ...build, version: '1.2.0' }, signal, deps),
  ).rejects.toThrow('signed release')
  expect(resolve(exe).version).toBe(current.version)
  const stage = await stageDesktop(current, build, signal, deps)
  writeFileSync(exe, Buffer.concat([Buffer.alloc(20), Buffer.from('1.2.0')]))
  await expect(stage.install()).rejects.toThrow('changed')
  expect(resolve(exe).version).toBe('1.2.0')
  await stage.cleanup(false)
})

test('rejects an ARM executable inside a Linux x64 archive', async () => {
  const { exe, build, deps, signal } = await fixture(183)
  await expect(stageDesktop(resolve(exe), build, signal, deps)).rejects.toThrow(
    'Linux x64',
  )
})

test('accepts Electron framework symlinks but rejects escaping links and unrelated archive roots', async () => {
  const source = scratch()
  const framework = join(
    source,
    'Vela.app/Contents/Frameworks/Electron Framework.framework',
  )
  mkdirSync(join(framework, 'Versions/A/Resources'), { recursive: true })
  symlinkSync('A', join(framework, 'Versions/Current'))
  symlinkSync('Versions/Current/Resources', join(framework, 'Resources'))
  const file = join(source, 'mac.tgz')
  const mac = { ...target, platform: 'darwin', arch: 'arm64' } as const
  await create({ cwd: source, file, gzip: true }, ['Vela.app'])
  const root = await unpack(file, scratch(), mac)
  expect(
    realpathSync(
      join(root, 'Contents/Frameworks/Electron Framework.framework/Resources'),
    ),
  ).toEndWith('Versions/A/Resources')
  await expect(unpack(file, scratch(), target)).rejects.toThrow('Unsafe')
  symlinkSync('../../../../../outside', join(framework, 'escape'))
  await create({ cwd: source, file, gzip: true }, ['Vela.app'])
  await expect(unpack(file, scratch(), mac)).rejects.toThrow('Unsafe')
})

test('relaunch failures, old Desktop with identical Core, and partial service failures never report completion', async () => {
  const { exe, build } = await fixture()
  const old = resolve(exe)
  const next = { ...old, version: build.version }
  const receipt = {
    phase: 'completed',
    id: 'id',
    installationId: old.resources,
    targetVersion: build.coreVersion,
    message: 'done',
    candidateId: build.sha256,
    installed: build.coreVersion,
    running: ['dir'],
  } as const
  const status = { ...receipt, running: ['dir'] }
  await expect(
    relaunch(join(scratch(), 'missing'), build.sha256),
  ).rejects.toThrow()
  expect(() => activationResult(build, old, status, true, true)).toThrow(
    'not confirmed',
  )
  expect(() => activationResult(build, next, status, false, true)).toThrow(
    'not confirmed',
  )
  expect(() =>
    activationResult(
      build,
      next,
      { ...status, phase: 'failed', intervention: 'service offline' },
      true,
      true,
    ),
  ).toThrow('service offline')
  expect(activationResult(build, next, status, true, true)).toContain(
    'is active',
  )
})

test('restart snapshot restores the selected session, text and pasted attachments', async () => {
  const key = 'session:test'
  const attachment = {
    id: 'file',
    size: 1,
    isImage: true,
    name: 'file',
    dataBase64: 'YQ==',
  }
  drafts.set(key, 'unsent')
  attachmentDrafts.set(key, [attachment])
  const resume = {
    view: { name: 'agent', address: 'test' },
  } as const
  const saved = saveDrafts(resume)
  drafts.delete(key)
  attachmentDrafts.delete(key)
  // Keep the real OS keyring out of tests.
  const storage = {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret' as const,
    encryptStringAsync: async (text: string) => {
      if (text !== saved) throw Error('Wrong snapshot')
      return Buffer.from('opaque')
    },
    decryptStringAsync: async (data: Buffer) => {
      if (data.toString() !== 'opaque') throw Error('Locked')
      return { result: saved, shouldReEncrypt: false }
    },
  }
  const locked = { ...storage, isAsyncEncryptionAvailable: async () => false }
  await expect(prepareRestart(target, saved, locked)).rejects.toThrow(
    'secure storage',
  )
  const path = join(scratch(), 'restart.json')
  writeRestart(path, await prepareRestart(target, saved, storage))
  expect(statSync(path).mode & 0o777).toBe(0o600)
  const file = readFileSync(path, 'utf8')
  expect(file.includes('unsent') || file.includes(attachment.dataBase64)).toBe(
    false,
  )
  const record = JSON.parse(file)
  await expect(
    readDrafts({ ...record, encrypted: 'broken' }, storage),
  ).rejects.toThrow('Locked')
  expect(restoreDrafts(await readDrafts(record, storage))).toEqual(resume)
  expect(drafts.get(key)).toBe('unsent')
  expect(attachmentDrafts.get(key)).toEqual([attachment])
  drafts.delete(key)
  attachmentDrafts.delete(key)
  const empty = await prepareRestart(target, saveDrafts(resume), locked)
  expect(restoreDrafts(await readDrafts(empty, locked))).toEqual(resume)
  expect(
    restoreDrafts(
      JSON.stringify({
        view: { name: 'project', projectId: 'legacy-proj' },
        drafts: [],
        attachments: [],
      }),
    ),
  ).toEqual({ view: { name: 'home' } })
  expect(
    restoreDrafts(
      JSON.stringify({
        view: { name: 'quick-chat' },
        drafts: [],
        attachments: [],
      }),
    ),
  ).toEqual({ view: { name: 'home' } })
})
