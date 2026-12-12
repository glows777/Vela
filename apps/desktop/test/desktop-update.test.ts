import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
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
import {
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
    view: { name: 'quick' },
    panel: { sessionId: 'test', open: true },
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
})
