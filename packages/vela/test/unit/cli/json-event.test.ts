import { afterEach, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../../../../../test/support/vela.ts'
import { createCliShutdownController } from '../../../src/cli/shutdown.ts'
import { startDaemonServer } from '../../../src/daemon/index.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../../src/testing/core/faux.ts'

const dirs: { cleanup(): void }[] = []
const servers: Array<Awaited<ReturnType<typeof startDaemonServer>>> = []

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close()
  for (const dir of dirs.splice(0)) dir.cleanup()
})

const MAIN_TS = join(import.meta.dir, '../../../src/cli/main.ts')
const JSON_EVENT_TS = join(import.meta.dir, '../../../src/cli/json-event.ts')

function baseCliEnv(
  rootPath: string,
  agentDir: string,
  socketPath: string,
): Record<string, string | undefined> {
  return {
    PATH: process.env.PATH,
    HOME: rootPath,
    VELA_DIR: agentDir,
    VELA_TEST_ROOT: rootPath,
    VELA_DAEMON_SOCKET: socketPath,
    VELA_OFFLINE: '1',
    VELA_SKIP_VERSION_CHECK: '1',
  }
}

async function deleteSessionViaCli(
  cwd: string,
  env: Record<string, string | undefined>,
  sessionId: string,
): Promise<void> {
  const proc = Bun.spawn(
    [process.execPath, MAIN_TS, 'sessions', 'delete', sessionId, '--json'],
    { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
  )
  const code = await proc.exited
  const stderr = await proc.stderr.text()
  expect(code, stderr).toBe(0)
  expect(JSON.parse(await proc.stdout.text())).toEqual({
    ok: true,
    deleted: true,
    sessionId,
  })
}

/**
 * Spawns the CLI and destroys the parent's read end of stdout once `shouldClose(lines)`
 * returns true, causing the child's next write to fail with `EPIPE`.
 */
function runCliWithEarlyStdoutClose(options: {
  cwd: string
  env: Record<string, string | undefined>
  argv: string[]
  shouldClose: (lines: string[]) => boolean
  timeoutMs?: number
}): Promise<{ code: number | null; lines: string[]; stderr: string }> {
  const { cwd, env, argv, shouldClose, timeoutMs = 15_000 } = options
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN_TS, ...argv], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const lines: string[] = []
    let stdoutBuf = ''
    let stderr = ''
    let closed = false
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(
        new Error(
          `CLI timed out after ${timeoutMs}ms (lines=${lines.length}, stderr=${stderr})`,
        ),
      )
    }, timeoutMs)

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (closed) return
      stdoutBuf += chunk
      let nl = stdoutBuf.indexOf('\n')
      while (nl !== -1) {
        lines.push(stdoutBuf.slice(0, nl))
        stdoutBuf = stdoutBuf.slice(nl + 1)
        if (shouldClose(lines)) {
          closed = true
          child.stdout.destroy()
          return
        }
        nl = stdoutBuf.indexOf('\n')
      }
    })

    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, lines, stderr })
    })
  })
}

test('createCliShutdownController stops active run once, ignores concurrent EPIPE/exit races, and exits 0', async () => {
  const events: string[] = []
  let releaseStop!: () => void
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve
  })
  const controller = createCliShutdownController({
    stopActiveRun: async (reason) => {
      events.push(`stop:${reason}`)
      await stopGate
      events.push('stop:done')
    },
    cleanup: async () => {
      events.push('cleanup')
    },
    exitProcess: (code) => {
      events.push(`exit:${code}`)
    },
    timeoutMs: 2_000,
  })

  const first = controller.onStdoutClosed('EPIPE')
  const second = controller.onStdoutClosed('ERR_STREAM_DESTROYED')
  // Simulates runPrintMode finishing with code 1 after runtime.stop aborts the turn.
  const trailingExit = controller.exit(1)

  expect(second).toBe(first)
  expect(trailingExit).toBe(first)
  expect(events).toEqual(['stop:EPIPE'])

  releaseStop()
  await first
  expect(events).toEqual(['stop:EPIPE', 'stop:done', 'cleanup', 'exit:0'])
})

test('createCliShutdownController coordinates signals and EPIPE without duplicating teardown', async () => {
  // Signal first, then EPIPE: preserves signal exit code.
  const signalFirstEvents: string[] = []
  let releaseSignalStop!: () => void
  const signalStopGate = new Promise<void>((resolve) => {
    releaseSignalStop = resolve
  })
  const signalFirst = createCliShutdownController({
    stopActiveRun: async (reason) => {
      signalFirstEvents.push(`stop:${reason}`)
      await signalStopGate
    },
    cleanup: async () => {
      signalFirstEvents.push('cleanup')
    },
    exitProcess: (code) => {
      signalFirstEvents.push(`exit:${code}`)
    },
    timeoutMs: 2_000,
  })
  const sigPromise = signalFirst.onSignal('SIGINT', 130)
  const epipePromise = signalFirst.onStdoutClosed('EPIPE')
  expect(epipePromise).toBe(sigPromise)
  releaseSignalStop()
  await sigPromise
  expect(signalFirstEvents).toEqual(['stop:SIGINT', 'cleanup', 'exit:130'])

  // EPIPE first, then first SIGTERM upgrades exit code without duplicating stopActiveRun.
  const upgradedEvents: string[] = []
  let releaseUpgradedStop!: () => void
  const upgradedStopGate = new Promise<void>((resolve) => {
    releaseUpgradedStop = resolve
  })
  const upgraded = createCliShutdownController({
    stopActiveRun: async (reason) => {
      upgradedEvents.push(`stop:${reason}`)
      await upgradedStopGate
    },
    cleanup: async () => {
      upgradedEvents.push('cleanup')
    },
    exitProcess: (code) => {
      upgradedEvents.push(`exit:${code}`)
    },
    timeoutMs: 2_000,
  })
  const firstPipe = upgraded.onStdoutClosed('EPIPE')
  const firstTerm = upgraded.onSignal('SIGTERM', 143)
  expect(firstTerm).toBe(firstPipe)
  releaseUpgradedStop()
  await firstPipe
  expect(upgradedEvents).toEqual(['stop:EPIPE', 'cleanup', 'exit:143'])

  // Second SIGTERM while teardown is blocked exits immediately.
  const epipeFirstEvents: string[] = []
  const epipeFirst = createCliShutdownController({
    stopActiveRun: async (reason) => {
      epipeFirstEvents.push(`stop:${reason}`)
      await new Promise(() => {})
    },
    cleanup: async () => {
      epipeFirstEvents.push('cleanup')
    },
    exitProcess: (code) => {
      epipeFirstEvents.push(`exit:${code}`)
    },
    timeoutMs: 5_000,
  })
  void epipeFirst.onStdoutClosed('EPIPE')
  void epipeFirst.onSignal('SIGTERM', 143)
  expect(epipeFirstEvents).toEqual(['stop:EPIPE'])
  await epipeFirst.onSignal('SIGTERM', 143)
  expect(epipeFirstEvents).toEqual(['stop:EPIPE', 'exit:143'])
})

test('createCliShutdownController reports stop failures loudly while still running cleanup', async () => {
  const events: string[] = []
  const errors: string[] = []
  const controller = createCliShutdownController({
    stopActiveRun: async () => {
      events.push('stop')
      throw new Error('daemon IPC disconnected')
    },
    cleanup: async () => {
      events.push('cleanup')
    },
    onError: (message) => {
      errors.push(message)
    },
    exitProcess: (code) => {
      events.push(`exit:${code}`)
    },
    timeoutMs: 2_000,
  })

  await controller.onStdoutClosed('EPIPE')
  expect(events).toEqual(['stop', 'cleanup', 'exit:1'])
  expect(errors).toEqual([
    '[shutdown] Failed to stop active run on EPIPE: daemon IPC disconnected',
  ])

  const signalErrors: string[] = []
  const signalEvents: string[] = []
  const signalController = createCliShutdownController({
    stopActiveRun: async () => {
      throw new Error('socket closed')
    },
    cleanup: async () => {
      signalEvents.push('cleanup')
    },
    onError: (message) => {
      signalErrors.push(message)
    },
    exitProcess: (code) => {
      signalEvents.push(`exit:${code}`)
    },
    timeoutMs: 2_000,
  })

  await signalController.onSignal('SIGTERM', 143)
  expect(signalEvents).toEqual(['cleanup', 'exit:143'])
  expect(signalErrors).toEqual([
    '[shutdown] Failed to stop active run on SIGTERM: socket closed',
  ])
})

test('createCliShutdownController bounds hung IPC teardown, reports timeout, and exits 1', async () => {
  const exitCodes: number[] = []
  const errors: string[] = []
  const controller = createCliShutdownController({
    stopActiveRun: () => new Promise(() => {}),
    cleanup: () => new Promise(() => {}),
    onError: (message) => {
      errors.push(message)
    },
    exitProcess: (code) => {
      exitCodes.push(code)
    },
    timeoutMs: 40,
  })

  const startedAt = Date.now()
  await controller.onStdoutClosed('EPIPE')
  expect(Date.now() - startedAt).toBeLessThan(1_000)
  expect(exitCodes).toEqual([1])
  expect(errors).toEqual([
    '[shutdown] Timed out after 40ms stopping active run on EPIPE',
  ])
})

test('writeStdout handles EPIPE and ERR_STREAM_DESTROYED idempotently and suppresses further writes', async () => {
  for (const code of [
    'EPIPE',
    'ERR_STREAM_DESTROYED',
    'ERR_STREAM_WRITE_AFTER_END',
  ]) {
    const script = `
      import {
        isStdoutClosed,
        setStdoutCloseHandler,
        writeStdout,
      } from ${JSON.stringify(JSON_EVENT_TS)}
      const seen = []
      setStdoutCloseHandler((errCode) => {
        seen.push(errCode)
      })
      let writes = 0
      process.stdout.write = () => {
        writes += 1
        throw Object.assign(new Error('broken pipe'), { code: ${JSON.stringify(code)} })
      }
      await writeStdout('line-1\\n')
      await writeStdout('line-2\\n')
      process.stdout.emit('error', Object.assign(new Error('late error'), { code: 'EPIPE' }))
      process.stderr.write(JSON.stringify({ seen, writes, closed: isStdoutClosed() }))
    `
    const child = Bun.spawn([process.execPath, '-e', script], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [exitCode, stderr] = await Promise.all([
      child.exited,
      child.stderr.text(),
    ])
    expect(exitCode, stderr).toBe(0)
    expect(JSON.parse(stderr)).toEqual({
      seen: [code],
      writes: 1,
      closed: true,
    })
  }
})

test('CLI --mode json stops active daemon run on stdout EPIPE so immediate sessions delete succeeds', async () => {
  const root = tempDir('vela-json-epipe-')
  dirs.push(root)
  const agentDir = join(root.path, 'agent')
  const socketPath = join(root.path, 'ipc.sock')
  const longText = Array.from({ length: 400 }, (_, i) => `chunk-${i} `).join('')
  const server = await startDaemonServer({
    agentDir,
    socketPath,
    hostEnv: {},
    enableWebhooks: false,
    enableLark: false,
    defaultModel: createFauxModel({
      responses: [fauxText(longText)],
      chunkSize: 4,
      chunkDelayMs: 15,
    }),
  })
  servers.push(server)
  const env = baseCliEnv(root.path, agentDir, socketPath)

  const res = await runCliWithEarlyStdoutClose({
    cwd: root.path,
    env,
    argv: ['--session', 's-epipe-stream', '--mode', 'json', 'hello'],
    shouldClose: (lines) => lines.length >= 5,
  })
  expect(res.code, res.stderr).toBe(0)
  expect(res.lines.length).toBeGreaterThanOrEqual(5)
  expect(JSON.parse(res.lines[0]!).type).toBe('session')
  expect(res.stderr).not.toContain('EPIPE')
  expect(res.stderr).not.toContain('[Agent] Turn stopped')

  // Active daemon run must already be stopped before the CLI exited,
  // so deleting the session immediately succeeds without waiting.
  await deleteSessionViaCli(root.path, env, 's-epipe-stream')
  expect(await server.runtime.sessions.get('s-epipe-stream')).toBeUndefined()
}, 20_000)

test('CLI --mode json stops an active bash tool loop on stdout EPIPE without leaking the child process', async () => {
  const root = tempDir('vela-json-epipe-bash-')
  dirs.push(root)
  const agentDir = join(root.path, 'agent')
  const socketPath = join(root.path, 'ipc.sock')
  const pidFile = join(root.path, 'bash.pid')
  const server = await startDaemonServer({
    agentDir,
    socketPath,
    hostEnv: {},
    enableWebhooks: false,
    enableLark: false,
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('bash', {
          command: `echo $$ > '${pidFile}'; for i in 1 2 3 4 5 6 7 8 9 10; do echo tick-$i; sleep 0.1; done; sleep 30`,
        }),
        fauxText('should never finish'),
      ],
    }),
  })
  servers.push(server)
  const env = baseCliEnv(root.path, agentDir, socketPath)

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  let bashPid = 0
  try {
    const res = await runCliWithEarlyStdoutClose({
      cwd: root.path,
      env,
      argv: ['--session', 's-epipe-bash', '--mode', 'json', 'run bash'],
      shouldClose: (lines) =>
        lines.some((line) => {
          try {
            const parsed = JSON.parse(line) as {
              type?: string
              delta?: string
            }
            return (
              parsed.type === 'tool_output_delta' &&
              typeof parsed.delta === 'string' &&
              parsed.delta.includes('tick-1')
            )
          } catch {
            return false
          }
        }),
    })
    expect(res.code, res.stderr).toBe(0)
    expect(res.stderr).not.toContain('EPIPE')
    expect(res.stderr).not.toContain('[Agent] Turn stopped')

    expect(existsSync(pidFile)).toBe(true)
    bashPid = Number(readFileSync(pidFile, 'utf8').trim())
    expect(bashPid).toBeGreaterThan(0)
    for (let i = 0; i < 50 && alive(bashPid); i++) await Bun.sleep(20)
    expect(alive(bashPid)).toBe(false)

    await deleteSessionViaCli(root.path, env, 's-epipe-bash')
  } finally {
    if (bashPid && alive(bashPid)) {
      try {
        process.kill(-bashPid, 'SIGKILL')
      } catch {}
    }
  }
}, 20_000)
