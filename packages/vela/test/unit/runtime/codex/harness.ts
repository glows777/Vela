import { afterEach } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { NativeOpen } from '../../../../src/driver/external/transport.ts'
import { startExternalProcess } from '../../../../src/driver/external/transport.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
})
export function harness(installed?: string) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'vela-codex-')))
  const target = join(cwd, 'worker')
  const home = join(cwd, 'codex')
  mkdirSync(target)
  mkdirSync(home)
  const children: ReturnType<typeof startExternalProcess>[] = []
  let lifetime = new AbortController()
  const launch = {
    identity: 'test',
    command: installed ?? process.execPath,
    args: installed ? [] : [fileURLToPath(import.meta.resolve('./server.ts'))],
    env: {
      HOME: cwd,
      CODEX_HOME: home,
      VELA_DIR: join(cwd, 'vela'),
      VELA_TEST_ROOT: cwd,
      PATH: '/usr/bin:/bin',
      NO_PROXY: '127.0.0.1',
      no_proxy: '127.0.0.1',
    },
  }
  const options: NativeOpen = {
    launch,
    agentDir: cwd,
    sessionId: 'fixture',
    channel: false,
    cwd,
    previous: null,
    signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(10000)]),
    history: 'new',
    model: null,
    mode: null,
    thinkingLevel: null,
    branching: false,
    ask: async () => {
      throw Error('Unexpected question')
    },
    revoke: (error) => lifetime.abort(error),
    spawn(args, command = launch, root = cwd) {
      const process = startExternalProcess(command, root, args)
      children.push(process)
      return process
    },
  }
  const close = async () => {
    lifetime.abort()
    await Promise.all(children.splice(0).map((p) => p.close()))
    lifetime = new AbortController()
    options.signal = AbortSignal.any([
      lifetime.signal,
      AbortSignal.timeout(10000),
    ])
  }
  cleanup.push(async () => {
    lifetime.abort()
    await close()
    rmSync(cwd, { recursive: true, force: true })
  })
  return {
    options,
    target,
    home,
    close,
    launch,
    closeLast: () => children.pop()!.close(),
  }
}
export function input(text: string) {
  return { text, id: crypto.randomUUID(), inputIds: [text], images: [] }
}
