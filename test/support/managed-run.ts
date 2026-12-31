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
import { basename, dirname, join } from 'node:path'
import { isPidAlive } from '../../packages/vela/src/shared/process.ts'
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
  tempDirs: string[]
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
}

function release(dir: string, record: RecordFile) {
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
    tempDirs: [dir, agentDir, env.TMPDIR],
  }
  save(dir, record)
  try {
    return await body({
      agentDir,
      env,
      observe: () => verifyPaths(dir, record),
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
    release(dir, record)
  }
}

const CODEX_DAEMON_PID_FILES = [
  'daemon-updater.pid',
  'daemon.pid',
  'app-server.pid',
] as const
const CODEX_DAEMON_LOCK_FILES = ['daemon-updater.lock', 'daemon.lock'] as const

// Codex CLI stores its own managed app-server records under `<CODEX_HOME>/app-server-daemon/`
// using `daemon.pid` and an empty flock `daemon.lock`.
// Preserve the run when any recorded Codex PID is still alive; retire dead records cleanly.
function verifyCodexAppServerDir(dir: string): boolean {
  if (basename(dir) !== 'app-server-daemon') return false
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

function checkCodexAppServerDirs(root: string): void {
  const dirs = new Set<string>()
  for (const path of new Bun.Glob(
    '**/app-server-daemon/daemon.{pid,lock}',
  ).scanSync({
    cwd: root,
    absolute: true,
    dot: true,
    onlyFiles: false,
    followSymlinks: false,
  })) {
    if (!path.startsWith(`${join(root, 'cases')}/`)) dirs.add(dirname(path))
  }
  for (const dir of dirs) {
    if (realpathSync(dir) !== dir) throw Error(`Linked agent ${dir}`)
    verifyCodexAppServerDir(dir)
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
  const results = names.map((name) => {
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
      release(dir, record)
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
  })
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
    checkCodexAppServerDirs(root)
    legacy += await releaseHerdr(root, runId, report)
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
