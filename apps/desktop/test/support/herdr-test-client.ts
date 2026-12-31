/**
 * Shared fake Herdr transcript/exec clients for Herdr service unit tests
 * (`herdr-transcript-*`, `herdr-past-sessions`, `herdr-session-titles`, etc.).
 */

import { spawn } from 'node:child_process'
import type {
  HerdrExecOptions,
  HerdrExecResult,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../src/shared/herdr.ts'
import { makeHerdrExecResult, makeSnapshot } from './fixtures.ts'

export interface FakeTranscriptClientOptions {
  socketPath?: string
  onMachineExec?: (
    opts: HerdrExecOptions,
  ) => HerdrExecResult | Promise<HerdrExecResult>
}

/**
 * Builds an in-memory Herdr client supporting `getSnapshot`, `subscribe`,
 * `fileRead`, and `machineExec` for transcript service and parser tests.
 */
export function makeFakeTranscriptClient(
  initial: HerdrTerminal[],
  files: Record<string, string> = {},
  opts: FakeTranscriptClientOptions = {},
) {
  let snapshot: HerdrSnapshot = makeSnapshot(initial, {
    socketPath: opts.socketPath ?? '/tmp/fake.sock',
    version: '0.1.23',
    features: [],
  })
  const listeners = new Set<(snap: HerdrSnapshot) => void>()
  const readCalls: string[] = []
  const execCalls: HerdrExecOptions[] = []

  const client = {
    getSnapshot: () => snapshot,
    subscribe(listener: (snap: HerdrSnapshot) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    async fileRead({
      path: filePath,
      offset = 1,
      limit = 200,
    }: {
      path: string
      offset?: number
      limit?: number
    }) {
      readCalls.push(filePath)
      const content = files[filePath] ?? ''
      if (!content) return { text: '', first: 1, last: 0, lines: 0 }
      const rows = (
        content.endsWith('\n') ? content.slice(0, -1) : content
      ).split('\n')
      if (offset > rows.length) {
        throw new Error(`offset ${offset}: the file has ${rows.length} lines`)
      }
      const end = Math.min(rows.length, offset + limit - 1)
      return {
        text: `${rows.slice(offset - 1, end).join('\n')}\n`,
        first: offset,
        last: end,
        lines: rows.length,
      }
    },
    async machineExec(execOpts: HerdrExecOptions): Promise<HerdrExecResult> {
      execCalls.push(execOpts)
      if (opts.onMachineExec) return opts.onMachineExec(execOpts)
      return makeHerdrExecResult({ code: 1 })
    },
  }

  const pushTerminals = (terminals: HerdrTerminal[]) => {
    snapshot = { ...snapshot, terminals }
    for (const listener of listeners) listener(snapshot)
  }

  const setSnapshot = (next: HerdrSnapshot) => {
    snapshot = next
    for (const listener of listeners) listener(snapshot)
  }

  return { client, readCalls, execCalls, pushTerminals, setSnapshot }
}

/**
 * Executes a real local command with `HOME = homeDir` and returns a
 * `HerdrExecResult`, mirroring remote SSH `machineExec` behavior in tests.
 */
export function runRealCommand(
  homeDir: string,
  command: string,
  argv?: string[],
): Promise<HerdrExecResult> {
  return new Promise((resolvePromise) => {
    const started = Date.now()
    const child =
      argv && argv.length > 0
        ? spawn(argv[0]!, argv.slice(1), {
            env: { ...process.env, HOME: homeDir },
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        : spawn('/bin/sh', ['-c', command], {
            env: { ...process.env, HOME: homeDir },
            stdio: ['ignore', 'pipe', 'pipe'],
          })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
    child.on('close', (code) => {
      const stdoutBytes = Buffer.concat(stdoutChunks)
      const stderrBytes = Buffer.concat(stderrChunks)
      resolvePromise(
        makeHerdrExecResult({
          stdout: stdoutBytes.toString('utf8'),
          stderr: stderrBytes.toString('utf8'),
          stdoutBytes,
          stderrBytes,
          stdoutBase64: stdoutBytes.toString('base64'),
          stderrBase64: stderrBytes.toString('base64'),
          code: code ?? 1,
          ms: Date.now() - started,
        }),
      )
    })
  })
}
