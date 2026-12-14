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
import { dirname, join } from 'node:path'
import { stopDaemon } from '../../packages/vela/src/daemon/launcher.ts'
import {
  assertSocketOwnership,
  resolveDaemonPaths,
} from '../../packages/vela/src/daemon/paths.ts'
import {
  isPidAlive,
  probeReachableDaemon,
  readPidRecord,
} from '../../packages/vela/src/daemon/probe.ts'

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

// Pin the first published instance across CLI calls. Never adopt a replacement at teardown.
function observe(dir: string, record: RecordFile) {
  const paths = verifyPaths(dir, record)
  if (stat(paths.pidPath)?.isSymbolicLink())
    throw Error(`Linked PID file at ${paths.pidPath}`)
  const current = readPidRecord(paths.pidPath)
  if (!current && !stat(paths.pidPath)) return
  if (
    !current?.pid ||
    !Number.isSafeInteger(current.pid) ||
    current.pid < 1 ||
    !current.instanceId ||
    current.socketPath !== paths.socketPath ||
    (record.pid !== undefined &&
      (current.pid !== record.pid || current.instanceId !== record.instanceId))
  )
    throw Error(`Unverified daemon record at ${paths.pidPath}`)
  if (record.pid === undefined) {
    record.pid = current.pid
    record.instanceId = current.instanceId
    save(dir, record)
  }
}

async function release(dir: string, record: RecordFile) {
  const paths = verifyPaths(dir, record)
  const { agentDir, socketPath, pid, instanceId } = record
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
  // Direct bun test remains usable without a supervising parent.
  const parent = runId ? join(process.env.VELA_TEST_ROOT!, 'cases') : tmpdir()
  const dir = realpathSync(mkdtempSync(join(parent, 't-')))
  const agentDir = join(dir, agentName)
  mkdirSync(agentDir)
  const env = isolatedEnv(dir, runId ?? crypto.randomUUID(), agentDir, agentDir)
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
      observe: () => observe(dir, record),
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
    observe(dir, record)
    await release(dir, record)
  }
}

/** Any remaining case is a failure, even when the supervisor can reclaim it. */
export async function finishRun(
  { root, runId, inode, casesInode }: ReturnType<typeof createRun>,
  report: (line: string) => void = console.error,
) {
  checkDirectory(root, inode)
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
        await release(dir, record)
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
  if (results.every(Boolean)) {
    checkDirectory(root, inode)
    rmSync(root, { recursive: true })
  }
  return names.length
}
