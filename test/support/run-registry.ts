import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { isPidAlive } from '../../packages/vela/src/daemon/probe.ts'
import { type createRun, finishRun } from './managed-run.ts'

type Run = ReturnType<typeof createRun>
type Manifest = Run & { owner: number; worker?: number }
const registry = join(
  realpathSync(tmpdir()),
  `vela-runs-${process.getuid?.() ?? 'user'}`,
)
const validPid = (pid: number) => Number.isSafeInteger(pid) && pid > 0

function privatePath(path: string, directory = false) {
  const info = lstatSync(path)
  if (
    !(directory ? info.isDirectory() : info.isFile()) ||
    realpathSync(path) !== path ||
    (process.getuid &&
      (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
  )
    throw Error(`Untrusted test path ${path}`)
  return info
}

// Each owner publishes by rename. A recovery claim changes the filename atomically,
// so a second runner cannot also reclaim it, even if the first reaper crashes.
export function registerRun(run: Run) {
  const manifest: Manifest = { ...run, owner: process.pid }
  const path = join(registry, `${run.runId}.${process.pid}`)
  const save = () => {
    writeFileSync(`${path}.tmp`, JSON.stringify(manifest), {
      mode: 0o600,
      flag: 'wx',
    })
    renameSync(`${path}.tmp`, path)
  }
  writeFileSync(join(run.root, 'run.id'), run.runId, {
    mode: 0o600,
    flag: 'wx',
  })
  save()
  return {
    started(pid: number) {
      manifest.worker = pid
      save()
    },
    complete() {
      renameSync(path, `${path}.complete`)
      rmSync(`${path}.complete`)
    },
  }
}

export async function recoverRuns() {
  mkdirSync(registry, { recursive: true, mode: 0o700 })
  privatePath(registry, true)
  let failures = 0
  for (const name of readdirSync(registry)) {
    const match = /^([\da-f-]{36})\.(\d+)(\.complete)?$/.exec(name)
    if (!match) {
      if (name.endsWith('.tmp')) continue
      failures++
      console.error(`[vela-test] unknown manifest ${join(registry, name)}`)
      continue
    }
    const owner = Number(match[2])
    if (!validPid(owner) || isPidAlive(owner)) continue
    const path = join(registry, name)
    const claim = join(registry, `${match[1]}.${process.pid}`)
    try {
      if (match[3]) {
        privatePath(path)
        rmSync(path, { force: true })
        continue
      }
      if (lstatSync(claim, { throwIfNoEntry: false }))
        throw Error(`Duplicate claim: ${claim}`)
      try {
        renameSync(path, claim)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      privatePath(claim)
      const run: Manifest = JSON.parse(readFileSync(claim, 'utf8'))
      const { root, runId, worker } = run
      if (
        runId !== match[1] ||
        !validPid(run.owner) ||
        isPidAlive(run.owner) ||
        dirname(root) !==
          realpathSync(process.platform === 'win32' ? tmpdir() : '/tmp') ||
        !/[/\\]vt-[a-zA-Z0-9]{6}$/.test(root) ||
        !Number.isSafeInteger(run.inode) ||
        !Number.isSafeInteger(run.casesInode)
      )
        throw Error(`Cannot verify run ${runId} at ${root}`)
      if (worker !== undefined) {
        if (!validPid(worker)) throw Error(`Invalid worker ${worker}`)
        const deadline = Date.now() + 3000
        while (isPidAlive(worker) && Date.now() < deadline) await Bun.sleep(25)
        if (isPidAlive(worker))
          throw Error(`Active worker ${worker} at ${root}`)
      }
      console.error(`[vela-test] incomplete run ${runId} at ${root}`)
      // Either the supervisor or a previous recovery can die after removing
      // the root. Retire only this claim, without following any other path.
      if (!lstatSync(root, { throwIfNoEntry: false })) {
        rmSync(claim)
        continue
      }
      if (privatePath(root, true).ino !== run.inode)
        throw Error(`Changed run root ${root}`)
      privatePath(join(root, 'run.id'))
      if (readFileSync(join(root, 'run.id'), 'utf8') !== runId)
        throw Error(`Wrong run ID at ${root}`)
      await finishRun(run, console.error, worker)
      if (lstatSync(root, { throwIfNoEntry: false }))
        throw Error(`Preserved unresolved run ${root}`)
      rmSync(claim)
    } catch (error) {
      failures++
      console.error(`[vela-test] preserved ${claim}: ${error}`)
    }
  }
  if (failures) throw Error(`Cannot safely recover ${failures} test run(s)`)
}
