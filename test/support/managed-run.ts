import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { stopDaemon } from '../../packages/vela/src/daemon/launcher.ts'
import { readOwnerRecord } from '../../packages/vela/src/daemon/owner-lock.ts'
import {
  assertSocketOwnership,
  resolveDaemonPaths,
} from '../../packages/vela/src/daemon/paths.ts'
import {
  isPidAlive,
  probeReachableDaemon,
  readPidRecord,
} from '../../packages/vela/src/daemon/probe.ts'
import { recoverDocker } from './docker-owner.ts'
import { recoverDaemon } from './recover-daemon.ts'
import { releaseDetachedRootProcesses, releaseHerdr } from './recover-herdr.ts'

export function createRun() {
  const root = realpathSync(
    mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'vt-')),
  )
  const runId = crypto.randomUUID()
  const inode = lstatSync(root).ino
  const cases = join(root, 'cases')
  mkdirSync(cases)
  return { root, runId, inode, casesInode: lstatSync(cases).ino }
}

export function isolatedEnv(
  root: string,
  runId: string,
  home: string,
  agentDir: string,
) {
  const dir = (name: string) => {
    const path = join(root, name)
    mkdirSync(path, { recursive: true, mode: 0o700 })
    return path
  }
  const tmp = dir('tmp')
  return {
    PATH: process.env.PATH,
    VELA_TEST_ROOT: root,
    VELA_TEST_RUN_ID: runId,
    VELA_DIR: agentDir,
    HC_SOCKET:
      process.platform === 'win32'
        ? join(root, 'hc-disabled.sock')
        : '/dev/null/hc-disabled.sock',
    VELA_HERDR_SOCKET: 'off',
    VELA_OPEN_ARTIFACTS: 'off',
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    XDG_CONFIG_HOME: dir('config'),
    XDG_DATA_HOME: dir('data'),
    XDG_STATE_HOME: dir('state'),
    XDG_CACHE_HOME: dir('cache'),
    XDG_RUNTIME_DIR: dir('runtime'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
  }
}

type RecordFile = {
  runId: string
  test: string
  createdAt: string
  inode: number
  agentDir: string
  agentInode: number
  socketPath: string
  tempDirs: string[]
  pid?: number
  instanceId?: string
}

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })

function checkDirectory(path: string, inode: number) {
  const info = lstatSync(path)
  if (!info.isDirectory() || info.ino !== inode || realpathSync(path) !== path)
    throw Error(`Test directory changed: ${path}`)
}

function save(dir: string, record: RecordFile) {
  const path = join(dir, 'record.json')
  writeFileSync(`${path}.tmp`, JSON.stringify(record), { flag: 'wx' })
  renameSync(`${path}.tmp`, path)
}

function verifyPaths(dir: string, record: RecordFile) {
  checkDirectory(dir, record.inode)
  checkDirectory(record.agentDir, record.agentInode)
  const paths = resolveDaemonPaths(record.agentDir)
  if (
    paths.agentDir !== record.agentDir ||
    paths.socketPath !== record.socketPath
  )
    throw Error(`Unexpected daemon endpoint: ${record.socketPath}`)
  return paths
}

// A completed command may hand off to another writer after the old one exits.
// Teardown alone is never evidence of a handoff.
function observe(dir: string, record: RecordFile, handoff = false) {
  const paths = verifyPaths(dir, record)
  const ownerPath = join(record.agentDir, 'daemon.owner')
  for (const path of [ownerPath, paths.pidPath, paths.lockPath]) {
    const file = stat(path)
    if (file && !file.isFile())
      throw Error(`Invalid daemon metadata at ${path}`)
  }
  const current = readPidRecord(paths.pidPath)
  if (!current && !stat(paths.pidPath)) return
  const owner = readOwnerRecord(ownerPath)
  if (
    !current?.pid ||
    !Number.isSafeInteger(current.pid) ||
    current.pid < 1 ||
    !current.instanceId ||
    current.socketPath !== paths.socketPath ||
    owner?.pid !== current.pid ||
    owner.instanceId !== current.instanceId ||
    (record.pid !== undefined &&
      (current.pid !== record.pid ||
        current.instanceId !== record.instanceId) &&
      (!handoff || isPidAlive(record.pid)))
  )
    throw Error(`Unverified daemon record at ${paths.pidPath}`)
  if (record.pid !== current.pid) {
    record.pid = current.pid
    record.instanceId = current.instanceId
    save(dir, record)
  }
}

async function release(dir: string, record: RecordFile, recovery = false) {
  const paths = verifyPaths(dir, record)
  const { agentDir, socketPath } = record
  await settleLaunch(paths)
  observe(dir, record)
  const { pid, instanceId } = record
  if (
    (pid !== undefined || instanceId !== undefined) &&
    (!Number.isSafeInteger(pid) || !pid || pid <= 0 || !instanceId)
  )
    throw Error(`Invalid test daemon identity at ${socketPath}`)
  const stopped = () =>
    !stat(socketPath) &&
    !stat(paths.pidPath) &&
    !stat(join(agentDir, 'daemon.owner')) &&
    !stat(paths.lockPath) &&
    (pid === undefined || !isPidAlive(pid))
  if (!stopped()) {
    assertSocketOwnership(socketPath)
    const hello = await probeReachableDaemon(paths, true, 1500)
    if (
      !pid ||
      !instanceId ||
      hello?.environment !== 'Vela Test' ||
      hello.pid !== pid ||
      hello.instanceId !== instanceId ||
      !stat(paths.pidPath)
    )
      throw Error(`Cannot verify test daemon at ${socketPath}`)
    observe(dir, record)
    if (recovery) await recoverDaemon(hello)
    else
      await stopDaemon({ agentDir, socketPath, timeoutMs: 3000, hostEnv: {} })
    if (!stopped()) throw Error(`Daemon still present at ${socketPath}`)
  }
  verifyPaths(dir, record)
  rmSync(dir, { recursive: true })
}

export type TestResources = {
  agentDir: string
  env: ReturnType<typeof isolatedEnv>
  tempDir: (prefix: string) => { path: string }
  observe: () => void
}

export async function withTestResources<T>(
  test: string,
  createdAt: string,
  body: (resources: TestResources) => Promise<T>,
  agentName = 'home',
) {
  if (!/^[a-zA-Z0-9_-]+$/.test(agentName))
    throw Error('Invalid test agent name')
  const runId = process.env.VELA_TEST_RUN_ID
  if (!runId || !process.env.VELA_TEST_ROOT)
    throw Error('Run tests with bun run test <path>')
  const parent = join(process.env.VELA_TEST_ROOT, 'cases')
  const dir = realpathSync(mkdtempSync(join(parent, 't-')))
  const agentDir = join(dir, agentName)
  mkdirSync(agentDir)
  const env = isolatedEnv(dir, runId, agentDir, agentDir)
  const record: RecordFile = {
    runId: env.VELA_TEST_RUN_ID,
    test,
    createdAt,
    inode: lstatSync(dir).ino,
    agentDir,
    agentInode: lstatSync(agentDir).ino,
    socketPath: resolveDaemonPaths(agentDir).socketPath,
    tempDirs: [dir, agentDir, env.TMPDIR],
  }
  save(dir, record)
  try {
    return await body({
      agentDir,
      env,
      observe: () => observe(dir, record, true),
      tempDir(prefix) {
        if (!/^[a-zA-Z0-9_-]+$/.test(prefix))
          throw Error('Invalid temp directory prefix')
        const path = mkdtempSync(join(dir, prefix))
        record.tempDirs.push(path)
        save(dir, record)
        return { path }
      },
    })
  } finally {
    await release(dir, record)
  }
}

// The launcher can die after spawning a detached server but before publishing
// its first hello. Wait for publication or positive evidence of a dead owner.
async function settleLaunch(paths: ReturnType<typeof resolveDaemonPaths>) {
  const ownerPath = join(paths.agentDir, 'daemon.owner')
  const until = Date.now() + 3000
  while (stat(paths.lockPath) || (stat(ownerPath) && !stat(paths.pidPath))) {
    for (const file of [paths.lockPath, ownerPath]) {
      const info = stat(file)
      if (info && !info.isFile())
        throw Error(`Invalid daemon metadata at ${file}`)
    }
    const lock = readOwnerRecord(paths.lockPath)
    const owner = readOwnerRecord(ownerPath)
    if (
      lock?.pid &&
      lock.pid > 0 &&
      lock.instanceId &&
      !isPidAlive(lock.pid) &&
      (stat(paths.pidPath) || Date.now() >= until)
    ) {
      rmSync(paths.lockPath, { force: true })
      continue
    }
    if (Date.now() >= until) {
      if (
        !stat(paths.lockPath) &&
        owner?.pid &&
        owner.pid > 0 &&
        owner.instanceId &&
        !isPidAlive(owner.pid) &&
        !stat(paths.socketPath)
      ) {
        rmSync(ownerPath, { force: true })
        return
      }
      throw Error(`Unresolved daemon launch at ${paths.agentDir}`)
    }
    await Bun.sleep(25)
  }
}

const CODEX_DAEMON_PID_FILES = [
  'daemon-updater.pid',
  'daemon.pid',
  'app-server.pid',
] as const
const CODEX_DAEMON_LOCK_FILES = ['daemon-updater.lock', 'daemon.lock'] as const

// Codex CLI stores its own managed app-server records under `<CODEX_HOME>/app-server-daemon/`
// using `daemon.pid` and an empty flock `daemon.lock` (with no Vela `daemon.owner`).
// Preserve the run when any recorded Codex PID is still alive; retire dead records cleanly.
function verifyCodexAppServerDir(dir: string): boolean {
  if (
    basename(dir) !== 'app-server-daemon' ||
    stat(join(dir, 'daemon.owner'))
  ) {
    return false
  }
  for (const name of CODEX_DAEMON_LOCK_FILES) {
    const file = stat(join(dir, name))
    if (file && (!file.isFile() || file.nlink !== 1)) {
      throw Error(`Invalid Codex daemon lock ${join(dir, name)}`)
    }
  }
  for (const name of CODEX_DAEMON_PID_FILES) {
    const path = join(dir, name)
    const file = stat(path)
    if (!file) continue
    if (!file.isFile() || file.nlink !== 1 || realpathSync(path) !== path) {
      throw Error(`Invalid Codex daemon record ${path}`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      throw Error(`Unreadable Codex daemon record ${path}`)
    }
    const rawPid =
      typeof parsed === 'number'
        ? parsed
        : parsed && typeof parsed === 'object'
          ? (parsed as { pid?: unknown }).pid
          : undefined
    if (
      typeof rawPid !== 'number' ||
      !Number.isSafeInteger(rawPid) ||
      rawPid <= 1
    ) {
      throw Error(`Invalid Codex daemon PID in ${path}`)
    }
    if (isPidAlive(rawPid)) {
      throw Error(`Active Codex daemon ${rawPid} at ${dir}`)
    }
  }
  return true
}

// Legacy suites create agents inside TMPDIR, including packaged installations
// which deliberately run without VELA_TEST_ROOT. Require a matching on-disk
// owner, PID record and live handshake inside the same private tree.
async function releaseLegacy(root: string, worker?: number) {
  const agents = new Set<string>()
  for (const path of new Bun.Glob('**/daemon.{pid,owner,lock}').scanSync({
    cwd: root,
    absolute: true,
    dot: true,
    onlyFiles: false,
    followSymlinks: false,
  })) {
    if (!path.startsWith(`${join(root, 'cases')}/`)) agents.add(dirname(path))
  }
  let velaAgents = 0
  const results = await Promise.allSettled(
    [...agents].map(async (agentDir) => {
      if (realpathSync(agentDir) !== agentDir)
        throw Error(`Linked agent ${agentDir}`)
      if (verifyCodexAppServerDir(agentDir)) return
      velaAgents++
      const paths = resolveDaemonPaths(agentDir)
      await settleLaunch(paths)
      const ownerPath = join(agentDir, 'daemon.owner')
      for (const path of [ownerPath, paths.pidPath]) {
        const file = stat(path)
        if (file && !file.isFile()) throw Error(`Invalid daemon record ${path}`)
      }
      const owner = readOwnerRecord(ownerPath)
      const pid = readPidRecord(paths.pidPath)
      if (!stat(paths.pidPath) && !stat(ownerPath) && !stat(paths.socketPath))
        return
      const socketPath = pid?.socketPath
      if (
        !socketPath ||
        !pid?.pid ||
        !Number.isSafeInteger(pid.pid) ||
        pid.pid <= 0 ||
        !pid.instanceId ||
        owner?.pid !== pid.pid ||
        owner.instanceId !== pid.instanceId ||
        (socketPath !== paths.socketPath &&
          socketPath !== join(agentDir, 'vela.sock') &&
          socketPath !== join(agentDir, 'custom.sock') &&
          !(
            agentDir.startsWith(`${join(root, 'tmp')}/`) &&
            socketPath === join(dirname(agentDir), 'custom.sock')
          ))
      )
        throw Error(`Conflicting daemon identity at ${agentDir}`)
      assertSocketOwnership(socketPath)
      const hello = await probeReachableDaemon(
        { ...paths, socketPath },
        true,
        1500,
      )
      // An in-process test server dies with the supervised worker. The
      // handshake probe distinguishes ECONNREFUSED from an unknown listener.
      if (
        !hello &&
        pid.pid === worker &&
        !isPidAlive(worker) &&
        dirname(socketPath) === agentDir
      ) {
        const published = JSON.parse(readFileSync(paths.pidPath, 'utf8'))
        if (
          published.agentDir === agentDir &&
          published.instanceId === pid.instanceId &&
          published.pid === worker &&
          published.socketPath === socketPath
        )
          return
      }
      if (
        !hello ||
        hello.pid !== pid.pid ||
        hello.instanceId !== pid.instanceId ||
        hello.agentDir !== agentDir
      )
        throw Error(`Cannot verify daemon ${pid.instanceId} at ${agentDir}`)
      console.error(
        `[vela-test] leaked daemon ${pid.instanceId} pid=${pid.pid} at ${agentDir}`,
      )
      await recoverDaemon(hello)
      if (
        isPidAlive(pid.pid) ||
        stat(socketPath) ||
        stat(paths.pidPath) ||
        stat(ownerPath)
      )
        throw Error(`Daemon still present at ${agentDir}`)
    }),
  )
  const errors = results.filter((result) => result.status === 'rejected')
  if (errors.length)
    throw Error(errors.map((error) => String(error.reason)).join('\n'))
  return velaAgents
}

function releaseDesktop(tmp: string, runId: string) {
  const fixtures = resolve(
    import.meta.dir,
    '../../packages/vela/test/unit/daemon',
  )
  for (const entry of readdirSync(tmp, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^v-owner-[a-zA-Z0-9]{6}$/.test(entry.name))
      continue
    const path = join(tmp, entry.name, 'desktop-fixture.json')
    const file = stat(path)
    if (!file) continue
    if (!file.isFile()) throw Error(`Invalid desktop record at ${path}`)
    const record = JSON.parse(readFileSync(path, 'utf8'))
    const { parent } = record
    if (
      record.runId !== runId ||
      dirname(parent) !== fixtures ||
      !/^\.desktop-test-[a-zA-Z0-9]{6}$/.test(basename(parent))
    )
      throw Error(`Unexpected desktop directory at ${path}`)
    if (!stat(parent)) continue
    checkDirectory(parent, record.inode)
    const marker = join(parent, 'run.id')
    if (!lstatSync(marker).isFile() || readFileSync(marker, 'utf8') !== runId)
      throw Error(`Unverified desktop fixture ${parent}`)
    rmSync(parent, { recursive: true })
  }
}

/** Any remaining case is a failure, even when the supervisor can reclaim it. */
export async function finishRun(
  { root, runId, inode, casesInode }: ReturnType<typeof createRun>,
  report: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
  worker?: number,
) {
  checkDirectory(root, inode)
  if (worker && process.platform !== 'win32') {
    try {
      process.kill(-worker, 0)
      throw Error(`Unverified active worker group ${worker} at ${root}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  const cases = join(root, 'cases')
  checkDirectory(cases, casesInode)
  const names = readdirSync(cases)
  const results = await Promise.all(
    names.map(async (name) => {
      const dir = join(cases, name)
      let record: RecordFile | undefined
      try {
        if (realpathSync(dir) !== dir)
          throw Error(`Unexpected case directory ${dir}`)
        const file = join(dir, 'record.json')
        if (!lstatSync(file).isFile())
          throw Error(`Invalid case record at ${file}`)
        record = JSON.parse(readFileSync(file, 'utf8')) as RecordFile
        if (
          record.runId !== runId ||
          dirname(record.agentDir) !== dir ||
          !Array.isArray(record.tempDirs) ||
          record.tempDirs[0] !== dir ||
          record.tempDirs[1] !== record.agentDir
        )
          throw Error('Unverified test ownership')
        await release(dir, record, true)
        report(JSON.stringify({ leak: true, record, reclaimed: true }))
        return true
      } catch (error) {
        report(
          JSON.stringify({
            leak: true,
            dir,
            record,
            reclaimed: false,
            error: String(error),
          }),
        )
        return false
      }
    }),
  )
  const tmp = join(root, 'tmp')
  if (stat(tmp) && (!lstatSync(tmp).isDirectory() || realpathSync(tmp) !== tmp))
    throw Error(`Changed test temp path ${tmp}`)
  const leftovers = stat(tmp)
    ? readdirSync(tmp).filter(
        (name) =>
          name !== 'node-compile-cache' &&
          name !== `vela-runs-${process.getuid?.() ?? 'user'}`,
      )
    : []
  if (leftovers.length) report(JSON.stringify({ root, leftovers }))
  let legacy = 0
  try {
    legacy = await releaseLegacy(root, worker)
    legacy += await releaseHerdr(root, runId, report)
    legacy += await recoverDocker(root)
    if (stat(tmp)) releaseDesktop(tmp, runId)
    if (results.every(Boolean)) {
      legacy += await releaseDetachedRootProcesses(root, report)
    }
  } catch (error) {
    report(JSON.stringify({ root, reclaimed: false, error: String(error) }))
    return names.length + leftovers.length + 1
  }
  if (results.every(Boolean)) {
    checkDirectory(root, inode)
    checkDirectory(cases, casesInode)
    if (readdirSync(cases).length)
      throw Error(`New test case during cleanup: ${root}`)
    rmSync(root, { recursive: true })
  }
  return names.length + leftovers.length + legacy
}
