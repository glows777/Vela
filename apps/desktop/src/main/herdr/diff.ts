/**
 * Narrow remote `ExecutionEnv` adapter over `HerdrClient.machineExec` used by
 * the Workspace Inspector to run Git and metadata commands for remote Herdr
 * terminals without invoking a shell.
 */

import { posix } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type {
  ExecutionEnv,
  ExecutionError,
  ExecutionErrorCode,
  FileError,
  FileErrorCode,
  FileInfo,
  Result,
  ShellExecOptions,
  ShellExecResult,
} from '@glows777/vela'
import type {
  HerdrExecOptions,
  HerdrExecResult,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../shared/herdr.ts'

const DEFAULT_REMOTE_TIMEOUT_SEC = 30
const METADATA_TIMEOUT_SEC = 15
const REMOTE_OUTPUT_CHUNK_BYTES = 64 * 1024

function emitBytesChunked(
  raw: Uint8Array,
  stream: 'stdout' | 'stderr',
  onOutput: NonNullable<ShellExecOptions['onOutput']>,
  signal?: AbortSignal,
): void {
  if (raw.byteLength === 0 || signal?.aborted) return
  const view = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
  const decoder = new StringDecoder('utf8')
  for (
    let offset = 0;
    offset < view.byteLength;
    offset += REMOTE_OUTPUT_CHUNK_BYTES
  ) {
    if (signal?.aborted) return
    const end = Math.min(offset + REMOTE_OUTPUT_CHUNK_BYTES, view.byteLength)
    const text = decoder.write(view.subarray(offset, end))
    if (text.length > 0) {
      onOutput(text, signal, { stream })
    }
    if (signal?.aborted) return
  }
  const tail = decoder.end()
  if (tail.length > 0 && !signal?.aborted) {
    onOutput(tail, signal, { stream })
  }
}

export type HerdrDiffClient = {
  getSnapshot(): HerdrSnapshot
  get(terminal: string): Promise<HerdrTerminal>
  machineExec(opts: HerdrExecOptions): Promise<HerdrExecResult>
}

function makeFileError(
  code: FileErrorCode,
  message: string,
  targetPath?: string,
): FileError {
  const err = new Error(message) as FileError
  err.code = code
  if (targetPath !== undefined) err.path = targetPath
  return err
}

function makeExecError(
  code: ExecutionErrorCode,
  message: string,
): ExecutionError {
  const err = new Error(message) as ExecutionError
  err.code = code
  return err
}

function unsupportedFile<T>(method: string): Promise<Result<T, FileError>> {
  return Promise.resolve({
    ok: false,
    error: makeFileError(
      'not_supported',
      `Remote Herdr diff env does not support ${method}`,
    ),
  })
}

async function execRemoteMetadata(
  client: Pick<HerdrDiffClient, 'machineExec'>,
  machine: string,
  cwd: string,
  argv: string[],
  commandLabel: string,
  targetPath: string,
  signal?: AbortSignal,
): Promise<Result<string, FileError>> {
  if (signal?.aborted) {
    return {
      ok: false,
      error: makeFileError('aborted', 'Aborted', targetPath),
    }
  }
  try {
    const result = await client.machineExec({
      argv,
      on: machine,
      cwd,
      timeout: METADATA_TIMEOUT_SEC,
    })
    if (result.timed_out) {
      return {
        ok: false,
        error: makeFileError(
          'unavailable',
          `${commandLabel} timed out for ${targetPath}`,
          targetPath,
        ),
      }
    }
    if (result.code !== 0) {
      const detail =
        Buffer.from(result.stderrBytes).toString('utf8').trim() ||
        `exit ${result.code ?? 1}`
      return {
        ok: false,
        error: makeFileError('not_found', detail, targetPath),
      }
    }
    return {
      ok: true,
      value: Buffer.from(result.stdoutBytes).toString('utf8'),
    }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    return {
      ok: false,
      error: makeFileError('unavailable', message, targetPath),
    }
  }
}

/**
 * Narrow `ExecutionEnv` adapter backed by `HerdrClient.machineExec`.
 * Uses `stdoutBytes`/`stderrBytes` so NUL bytes from `git -z` remain intact,
 * strictly accepts `argv` arrays (never invokes a shell), and guards paths with `--`.
 */
export function createRemoteHerdrExecutionEnv(
  client: Pick<HerdrDiffClient, 'machineExec'>,
  machine: string,
  cwd: string,
): ExecutionEnv {
  const env: ExecutionEnv = {
    id: `herdr:${machine}`,
    cwd,
    async exec(
      command: string | readonly string[],
      options?: ShellExecOptions,
      signal?: AbortSignal,
    ): Promise<Result<ShellExecResult, ExecutionError>> {
      if (!Array.isArray(command) || command.length === 0) {
        return {
          ok: false,
          error: makeExecError(
            'spawn_error',
            'Remote Herdr diff exec requires a non-empty argv array',
          ),
        }
      }
      if (signal?.aborted) {
        return { ok: false, error: makeExecError('aborted', 'Aborted') }
      }
      try {
        const result = await client.machineExec({
          argv: [...command],
          on: machine,
          cwd: options?.cwd ?? cwd,
          env: options?.env,
          timeout: options?.timeout ?? DEFAULT_REMOTE_TIMEOUT_SEC,
        })
        if (signal?.aborted) {
          return { ok: false, error: makeExecError('aborted', 'Aborted') }
        }
        if (result.timed_out) {
          return {
            ok: false,
            error: makeExecError('timeout', 'Remote git command timed out'),
          }
        }
        if (options?.onOutput) {
          emitBytesChunked(
            result.stdoutBytes,
            'stdout',
            options.onOutput,
            signal,
          )
          emitBytesChunked(
            result.stderrBytes,
            'stderr',
            options.onOutput,
            signal,
          )
        }
        if (signal?.aborted) {
          return { ok: false, error: makeExecError('aborted', 'Aborted') }
        }
        const exitCode =
          result.code ?? (result.signal !== null ? 128 + result.signal : 1)
        return { ok: true, value: { exitCode } }
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        return { ok: false, error: makeExecError('unavailable', message) }
      }
    },

    async canonicalPath(
      targetPath: string,
      signal?: AbortSignal,
    ): Promise<Result<string, FileError>> {
      const res = await execRemoteMetadata(
        client,
        machine,
        cwd,
        ['realpath', '--', targetPath],
        'realpath',
        targetPath,
        signal,
      )
      if (!res.ok) return res
      return { ok: true, value: res.value.replace(/\r?\n$/, '') }
    },

    async fileInfo(
      targetPath: string,
      signal?: AbortSignal,
    ): Promise<Result<FileInfo, FileError>> {
      const res = await execRemoteMetadata(
        client,
        machine,
        cwd,
        ['ls', '-ld', '--', targetPath],
        'ls',
        targetPath,
        signal,
      )
      if (!res.ok) return res
      const line = res.value
      const kind: FileInfo['kind'] =
        line[0] === 'l' ? 'symlink' : line[0] === 'd' ? 'directory' : 'file'
      return {
        ok: true,
        value: {
          name: posix.basename(targetPath),
          path: targetPath,
          kind,
          size: 0,
          mtimeMs: 0,
        },
      }
    },

    absolutePath: (p) =>
      Promise.resolve({ ok: true, value: posix.resolve(cwd, p) }),
    joinPath: (parts) =>
      Promise.resolve({ ok: true, value: posix.join(...parts) }),
    exists: () => unsupportedFile('exists'),
    readTextFile: () => unsupportedFile('readTextFile'),
    readBinaryFile: () => unsupportedFile('readBinaryFile'),
    openBinaryReader: () => unsupportedFile('openBinaryReader'),
    writeFile: () => unsupportedFile('writeFile'),
    renameFile: () => unsupportedFile('renameFile'),
    remove: () => unsupportedFile('remove'),
    listDir: () => unsupportedFile('listDir'),
    createDir: () => unsupportedFile('createDir'),
    createTempFile: () => unsupportedFile('createTempFile'),
    cleanup: async () => {},
  }
  return env
}
