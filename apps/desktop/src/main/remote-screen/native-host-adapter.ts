/**
 * Electron-free `NativeScreenHostAdapter` bridging `ScreenHostSupervisor` with
 * the native macOS `vela-screen-host` binary over a token-authenticated local
 * Unix Domain Socket (<= 103B) or loopback TCP stream.
 *
 * Wire framing (bidirectional, arbitrary chunk split/coalesce safe):
 *   [kind u8][length u32 BE][payload (length bytes)]
 *   - kind 0x01: UTF-8 JSON envelope (`<= 256 KiB`)
 *   - kind 0x02: Raw 9-byte BE binary JPEG wire frame (`<= 9 + 8 MiB`)
 */

import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { timingSafeEqual } from 'node:crypto'
import { accessSync, chmodSync, constants, statSync } from 'node:fs'
import {
  type AddressInfo,
  createServer,
  type Server,
  type Socket,
} from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  redactScreenSecrets,
  SCREEN_FRAME_HEADER_BYTES,
  SCREEN_FRAME_MAX_JPEG_BYTES,
  type ScreenPermissionsStatus,
  type ScreenViewerMessage,
} from '../../shared/screen-protocol.ts'
import {
  createUnavailableScreenHostAdapter,
  type ScreenHostAdapter,
  type ScreenHostAdapterCallbacks,
  type ScreenHostCommandMeta,
  type ScreenHostIpcConfig,
} from './host-ipc.ts'

const IPC_KIND_JSON = 0x01
const IPC_KIND_BINARY = 0x02
const IPC_ENVELOPE_HEADER_BYTES = 5
const IPC_MAX_JSON_BYTES = 256 * 1024
const IPC_MAX_BINARY_BYTES =
  SCREEN_FRAME_HEADER_BYTES + SCREEN_FRAME_MAX_JPEG_BYTES

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000
const DEFAULT_PROBE_TIMEOUT_MS = 5_000
const DEFAULT_GRACEFUL_SHUTDOWN_MS = 350
const DEFAULT_SIGKILL_TIMEOUT_MS = 1_500
const MAX_STDERR_CHARS = 4_096

const VALID_PERM_STATES = new Set(['granted', 'denied', 'unknown'])

export type NativeScreenHostAdapterOptions = {
  binaryPath?: string
  extraArgs?: string[]
  handshakeTimeoutMs?: number
  probeTimeoutMs?: number
  gracefulShutdownMs?: number
  sigkillTimeoutMs?: number
  waitForInitialStatus?: boolean
}

function isExecutableFile(candidate: string): boolean {
  try {
    const st = statSync(candidate)
    if (!st.isFile()) return false
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Resolves the native `vela-screen-host` binary in strict priority order:
 * 1. `VELA_SCREEN_HOST_BIN` environment override
 * 2. Packaged Electron resources path (`<resourcesPath>/bin/vela-screen-host`)
 * 3. Local development build (`apps/desktop/native/screen-host/bin/vela-screen-host`)
 */
export function resolveScreenHostBinaryPath(options?: {
  env?: NodeJS.ProcessEnv
  resourcesPath?: string
  devBinaryPath?: string
  moduleDir?: string
}): string | null {
  const env = options?.env ?? process.env
  const envOverride = env.VELA_SCREEN_HOST_BIN?.trim()
  if (envOverride) {
    return isExecutableFile(envOverride) ? envOverride : null
  }

  const resourcesPath =
    options?.resourcesPath ??
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (resourcesPath) {
    const packagedBin = join(resourcesPath, 'bin', 'vela-screen-host')
    if (isExecutableFile(packagedBin)) return packagedBin
  }

  if (options?.devBinaryPath) {
    return isExecutableFile(options.devBinaryPath)
      ? options.devBinaryPath
      : null
  }

  const moduleDir =
    options?.moduleDir ?? dirname(fileURLToPath(import.meta.url))
  // Probe both Vite-bundled `.vite/build/main.mjs` (2 levels below apps/desktop)
  // and unbundled `src/main/remote-screen/` (3 levels below apps/desktop).
  for (const rel of [
    '../../native/screen-host/bin/vela-screen-host',
    '../../../native/screen-host/bin/vela-screen-host',
  ]) {
    const candidate = resolve(moduleDir, rel)
    if (isExecutableFile(candidate)) return candidate
  }
  return null
}

function constantTimeTokenMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(actual, 'utf8')
  if (a.length === 0 || a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function encodeIpcFrame(kind: number, payload: Buffer): Buffer {
  const header = Buffer.allocUnsafe(IPC_ENVELOPE_HEADER_BYTES)
  header.writeUInt8(kind, 0)
  header.writeUInt32BE(payload.byteLength, 1)
  return Buffer.concat([header, payload])
}

function encodeIpcJson(value: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(value), 'utf8')
  if (payload.byteLength > IPC_MAX_JSON_BYTES) {
    throw new RangeError(
      `IPC JSON frame (${payload.byteLength} bytes) exceeds ${IPC_MAX_JSON_BYTES}-byte limit`,
    )
  }
  return encodeIpcFrame(IPC_KIND_JSON, payload)
}

type FrameDecoder = {
  push(chunk: Buffer): void
  reset(): void
}

function createFrameDecoder(
  onFrame: (kind: number, payload: Buffer) => void,
  onError: (err: Error) => void,
): FrameDecoder {
  let chunks: Buffer[] = []
  let bufferedBytes = 0
  let broken = false

  const consumeBytes = (count: number): Buffer => {
    if (chunks.length === 1 && chunks[0]!.length === count) {
      const only = chunks[0]!
      chunks = []
      bufferedBytes = 0
      return only
    }
    const merged = Buffer.concat(chunks, bufferedBytes)
    const out = merged.subarray(0, count)
    const rest = merged.subarray(count)
    chunks = rest.length > 0 ? [rest] : []
    bufferedBytes = rest.length
    return out
  }

  const peekHeader = (): Buffer => {
    if (chunks[0]!.length >= IPC_ENVELOPE_HEADER_BYTES) {
      return chunks[0]!.subarray(0, IPC_ENVELOPE_HEADER_BYTES)
    }
    const merged = Buffer.concat(chunks, bufferedBytes)
    chunks = [merged]
    return merged.subarray(0, IPC_ENVELOPE_HEADER_BYTES)
  }

  return {
    push(chunk: Buffer): void {
      if (broken || chunk.length === 0) return
      chunks.push(chunk)
      bufferedBytes += chunk.length

      while (!broken && bufferedBytes >= IPC_ENVELOPE_HEADER_BYTES) {
        const hdr = peekHeader()
        const kind = hdr.readUInt8(0)
        const length = hdr.readUInt32BE(1)

        let maxLen: number
        if (kind === IPC_KIND_JSON) {
          maxLen = IPC_MAX_JSON_BYTES
        } else if (kind === IPC_KIND_BINARY) {
          maxLen = IPC_MAX_BINARY_BYTES
        } else {
          broken = true
          onError(
            new RangeError(
              `Unknown IPC frame kind 0x${kind.toString(16).padStart(2, '0')}`,
            ),
          )
          return
        }

        if (length === 0 || length > maxLen) {
          broken = true
          onError(
            new RangeError(
              `IPC frame kind 0x${kind.toString(16).padStart(2, '0')} length ${length} exceeds bounds (1..${maxLen})`,
            ),
          )
          return
        }

        const totalNeeded = IPC_ENVELOPE_HEADER_BYTES + length
        if (bufferedBytes < totalNeeded) return
        const full = consumeBytes(totalNeeded)
        const payload = Buffer.from(full.subarray(IPC_ENVELOPE_HEADER_BYTES))
        onFrame(kind, payload)
      }
    },
    reset(): void {
      chunks = []
      bufferedBytes = 0
      broken = true
    },
  }
}

function parsePermissionProbeOutput(raw: string): ScreenPermissionsStatus {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.trim())
  } catch (cause) {
    throw new Error(
      'vela-screen-host --probe-permissions returned invalid JSON',
      {
        cause,
      },
    )
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      'vela-screen-host --probe-permissions must return a JSON object',
    )
  }
  const rec = parsed as Record<string, unknown>
  const screenRecording = rec.screenRecording
  const accessibility = rec.accessibility
  if (
    typeof screenRecording !== 'string' ||
    !VALID_PERM_STATES.has(screenRecording) ||
    typeof accessibility !== 'string' ||
    !VALID_PERM_STATES.has(accessibility)
  ) {
    throw new Error(
      'vela-screen-host --probe-permissions returned unexpected permission states',
    )
  }
  return {
    screenRecording:
      screenRecording as ScreenPermissionsStatus['screenRecording'],
    accessibility: accessibility as ScreenPermissionsStatus['accessibility'],
  }
}

export function createNativeScreenHostAdapter(
  options: NativeScreenHostAdapterOptions = {},
): ScreenHostAdapter {
  const handshakeTimeoutMs =
    options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const gracefulShutdownMs =
    options.gracefulShutdownMs ?? DEFAULT_GRACEFUL_SHUTDOWN_MS
  const sigkillTimeoutMs =
    options.sigkillTimeoutMs ?? DEFAULT_SIGKILL_TIMEOUT_MS
  const waitForInitialStatus = options.waitForInitialStatus ?? true

  let server: Server | null = null
  let clientSocket: Socket | null = null
  let child: ChildProcess | null = null
  let activeCallbacks: ScreenHostAdapterCallbacks | null = null
  let activeToken = ''
  let authenticated = false
  let stopping = false
  let stopInFlight: Promise<void> | null = null
  let stderrTail = ''
  let childExited = false
  let childExitPromise: Promise<void> = Promise.resolve()

  const resolveBin = (): string => {
    const bin = options.binaryPath ?? resolveScreenHostBinaryPath()
    if (!bin || !isExecutableFile(bin)) {
      throw new Error(
        'Native vela-screen-host binary not found or not executable. Run `bun run --cwd apps/desktop screen-host:build` on macOS.',
      )
    }
    return bin
  }

  const scrub = (text: string): string =>
    activeToken ? redactScreenSecrets(text, [activeToken]) : text

  const appendStderr = (chunk: Buffer): void => {
    const next = scrub(stderrTail + chunk.toString('utf8'))
    stderrTail =
      next.length > MAX_STDERR_CHARS ? next.slice(-MAX_STDERR_CHARS) : next
  }

  const cleanupResources = async (): Promise<void> => {
    const sock = clientSocket
    clientSocket = null
    if (sock) {
      sock.removeAllListeners()
      if (!sock.destroyed) sock.destroy()
    }

    const srv = server
    server = null
    if (srv) {
      await new Promise<void>((res) => {
        try {
          srv.close(() => res())
        } catch {
          res()
        }
      })
    }
  }

  const terminateChildBounded = async (): Promise<void> => {
    const proc = child
    if (!proc) return
    if (childExited || proc.exitCode !== null || proc.signalCode !== null) {
      child = null
      return
    }

    const waitWithTimer = async (ms: number): Promise<boolean> => {
      let timer: ReturnType<typeof setTimeout> | null = null
      try {
        return await Promise.race([
          childExitPromise.then(() => true),
          new Promise<boolean>((res) => {
            timer = setTimeout(() => res(false), ms)
            timer.unref?.()
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    }

    if (await waitWithTimer(gracefulShutdownMs)) {
      child = null
      return
    }

    try {
      proc.kill('SIGTERM')
    } catch {
      // Process already exited.
    }
    if (await waitWithTimer(sigkillTimeoutMs)) {
      child = null
      return
    }

    try {
      proc.kill('SIGKILL')
    } catch {
      // Process already exited.
    }
    await waitWithTimer(500)
    child = null
  }

  const stop = async (): Promise<void> => {
    if (stopInFlight) return stopInFlight
    stopping = true
    stopInFlight = (async () => {
      const sock = clientSocket
      if (sock && !sock.destroyed && sock.writable && authenticated) {
        try {
          sock.on('error', () => {})
          sock.write(encodeIpcJson({ type: 'shutdown' }), () => {})
          sock.end()
        } catch {
          // Ignore write failures during teardown.
        }
      }
      await terminateChildBounded()
      await cleanupResources()
      authenticated = false
      activeCallbacks = null
      activeToken = ''
      stderrTail = ''
      stopping = false
      stopInFlight = null
    })()
    return stopInFlight
  }

  return {
    async start(
      ipc: ScreenHostIpcConfig,
      callbacks: ScreenHostAdapterCallbacks,
    ): Promise<void> {
      if (server || child) {
        throw new Error('NativeScreenHostAdapter is already running')
      }
      const binaryPath = resolveBin()
      stopping = false
      authenticated = false
      activeCallbacks = callbacks
      activeToken = ipc.ephemeralToken
      stderrTail = ''
      childExited = false

      let handshakeTimer: ReturnType<typeof setTimeout> | null = null
      try {
        const srv = createServer()
        server = srv

        let spawnArgs: string[]
        if (ipc.transport === 'unix') {
          if (!ipc.socketPath) {
            throw new Error('Unix IPC transport requires socketPath')
          }
          await new Promise<void>((res, rej) => {
            const onErr = (err: Error) => {
              srv.off('listening', onListen)
              rej(err)
            }
            const onListen = () => {
              srv.off('error', onErr)
              try {
                chmodSync(ipc.socketPath!, 0o600)
              } catch {
                // Ignore chmod error if platform disallows socket chmod.
              }
              res()
            }
            srv.once('error', onErr)
            srv.once('listening', onListen)
            srv.listen(ipc.socketPath!)
          })
          spawnArgs = [...(options.extraArgs ?? []), '--socket', ipc.socketPath]
        } else {
          const host = ipc.host ?? '127.0.0.1'
          await new Promise<void>((res, rej) => {
            const onErr = (err: Error) => {
              srv.off('listening', onListen)
              rej(err)
            }
            const onListen = () => {
              srv.off('error', onErr)
              res()
            }
            srv.once('error', onErr)
            srv.once('listening', onListen)
            srv.listen(0, host)
          })
          const addr = srv.address() as AddressInfo | null
          if (!addr) {
            throw new Error('Failed to bind loopback IPC server')
          }
          spawnArgs = [
            ...(options.extraArgs ?? []),
            '--addr',
            `${host}:${addr.port}`,
          ]
        }

        let resolveStart!: () => void
        let rejectStart!: (err: Error) => void
        let startSettled = false
        const startReady = new Promise<void>((res, rej) => {
          resolveStart = () => {
            if (startSettled) return
            startSettled = true
            res()
          }
          rejectStart = (err: Error) => {
            if (startSettled) return
            startSettled = true
            rej(err)
          }
        })

        handshakeTimer = setTimeout(() => {
          const detail = stderrTail.trim()
          rejectStart(
            new Error(
              `Timed out waiting for vela-screen-host IPC handshake (${handshakeTimeoutMs}ms)${detail ? `: ${detail}` : ''}`,
            ),
          )
        }, handshakeTimeoutMs)
        handshakeTimer.unref?.()

        srv.on('connection', (sock: Socket) => {
          if (stopping || clientSocket !== null) {
            sock.destroy()
            return
          }
          clientSocket = sock

          const decoder = createFrameDecoder(
            (kind, payload) => {
              if (stopping) return
              if (!authenticated) {
                if (kind !== IPC_KIND_JSON) {
                  decoder.reset()
                  sock.destroy()
                  rejectStart(
                    new Error(
                      'vela-screen-host sent non-JSON frame before IPC authentication handshake',
                    ),
                  )
                  return
                }
                let hello: unknown
                try {
                  hello = JSON.parse(payload.toString('utf8'))
                } catch {
                  decoder.reset()
                  sock.destroy()
                  rejectStart(
                    new Error('vela-screen-host sent malformed handshake JSON'),
                  )
                  return
                }
                const rec =
                  hello && typeof hello === 'object' && !Array.isArray(hello)
                    ? (hello as Record<string, unknown>)
                    : null
                if (
                  rec?.type !== 'hello' ||
                  typeof rec.token !== 'string' ||
                  !constantTimeTokenMatch(ipc.ephemeralToken, rec.token)
                ) {
                  decoder.reset()
                  sock.destroy()
                  rejectStart(
                    new Error(
                      'vela-screen-host IPC token verification failed (connection rejected)',
                    ),
                  )
                  return
                }
                authenticated = true
                if (!waitForInitialStatus) {
                  if (handshakeTimer) clearTimeout(handshakeTimer)
                  resolveStart()
                }
                return
              }

              if (kind === IPC_KIND_BINARY) {
                activeCallbacks?.onBinaryFrame(new Uint8Array(payload))
                return
              }

              let parsed: unknown
              try {
                parsed = JSON.parse(payload.toString('utf8'))
              } catch (err) {
                activeCallbacks?.onError(
                  new Error(
                    scrub(
                      `Invalid JSON from vela-screen-host: ${err instanceof Error ? err.message : String(err)}`,
                    ),
                  ),
                )
                return
              }

              if (
                parsed &&
                typeof parsed === 'object' &&
                !Array.isArray(parsed)
              ) {
                const env = parsed as Record<string, unknown>
                if (env.type === 'msg' && 'message' in env) {
                  const targetViewerId =
                    typeof env.targetViewerId === 'string' &&
                    env.targetViewerId.length > 0
                      ? env.targetViewerId
                      : undefined
                  activeCallbacks?.onMessage(env.message, targetViewerId)
                  if (
                    !startSettled &&
                    env.message &&
                    typeof env.message === 'object' &&
                    (env.message as Record<string, unknown>).type === 'status'
                  ) {
                    if (handshakeTimer) clearTimeout(handshakeTimer)
                    resolveStart()
                  }
                  return
                }
                activeCallbacks?.onMessage(parsed)
                if (!startSettled && env.type === 'status') {
                  if (handshakeTimer) clearTimeout(handshakeTimer)
                  resolveStart()
                }
              }
            },
            (err) => {
              decoder.reset()
              sock.destroy()
              const safeErr = new Error(scrub(err.message))
              if (!startSettled) rejectStart(safeErr)
              else activeCallbacks?.onError(safeErr)
            },
          )

          sock.on('data', (chunk: Buffer) => decoder.push(chunk))
          sock.on('error', (err) => {
            if (stopping) return
            const safeErr = new Error(scrub(`IPC socket error: ${err.message}`))
            if (!startSettled) rejectStart(safeErr)
            else activeCallbacks?.onError(safeErr)
          })
          sock.on('close', () => {
            decoder.reset()
            if (clientSocket === sock) clientSocket = null
            if (!stopping && !startSettled) {
              const detail = stderrTail.trim()
              rejectStart(
                new Error(
                  `vela-screen-host closed IPC connection before handshake completed${detail ? `: ${detail}` : ''}`,
                ),
              )
            }
          })
        })

        srv.on('error', (err) => {
          if (stopping) return
          const safeErr = new Error(scrub(`IPC server error: ${err.message}`))
          if (!startSettled) rejectStart(safeErr)
          else activeCallbacks?.onError(safeErr)
        })

        // Pass ephemeral 256-bit token strictly via environment variable — NEVER CLI argv.
        const proc = spawn(binaryPath, spawnArgs, {
          env: {
            ...process.env,
            VELA_SCREEN_IPC_TOKEN: ipc.ephemeralToken,
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        })
        child = proc

        let resolveExit!: () => void
        childExitPromise = new Promise<void>((res) => {
          resolveExit = res
        })

        proc.stderr?.on('data', (chunk: Buffer) => appendStderr(chunk))
        proc.on('error', (err) => {
          childExited = true
          resolveExit()
          if (child === proc) child = null
          const safeErr = new Error(
            scrub(`Failed to spawn vela-screen-host: ${err.message}`),
          )
          if (!startSettled) rejectStart(safeErr)
          else if (!stopping) activeCallbacks?.onError(safeErr)
        })
        proc.on('exit', (code, signal) => {
          childExited = true
          resolveExit()
          if (child === proc) child = null
          if (!startSettled) {
            const detail = stderrTail.trim()
            rejectStart(
              new Error(
                `vela-screen-host exited before ready (code=${String(code)}, signal=${String(signal)})${detail ? `: ${detail}` : ''}`,
              ),
            )
            return
          }
          if (!stopping) {
            const cbs = activeCallbacks
            authenticated = false
            activeCallbacks = null
            activeToken = ''
            void cleanupResources().finally(() => {
              cbs?.onExit(code, signal)
            })
          }
        })

        await startReady
      } catch (err) {
        if (handshakeTimer) clearTimeout(handshakeTimer)
        await stop()
        throw err
      } finally {
        if (handshakeTimer) clearTimeout(handshakeTimer)
      }
    },

    sendCommand(
      viewerId: string,
      message: ScreenViewerMessage,
      meta?: ScreenHostCommandMeta,
    ): Promise<void> {
      const sock = clientSocket
      if (!sock || sock.destroyed || !sock.writable || !authenticated) {
        return Promise.reject(
          new Error('vela-screen-host IPC channel is not connected'),
        )
      }
      const frame = encodeIpcJson({
        type: 'cmd',
        viewerId,
        message,
        ...(meta ? { meta } : {}),
      })
      return new Promise<void>((res, rej) => {
        sock.write(frame, (err) => {
          if (err) rej(new Error(scrub(err.message)))
          else res()
        })
      })
    },

    async probePermissions(): Promise<ScreenPermissionsStatus> {
      const binaryPath = resolveBin()
      return await new Promise<ScreenPermissionsStatus>((res, rej) => {
        execFile(
          binaryPath,
          [...(options.extraArgs ?? []), '--probe-permissions'],
          { timeout: probeTimeoutMs, maxBuffer: 64 * 1024 },
          (err, stdout, stderr) => {
            if (err) {
              const detail = stderr.trim() || err.message
              rej(
                new Error(
                  `vela-screen-host --probe-permissions failed: ${detail}`,
                ),
              )
              return
            }
            try {
              res(parsePermissionProbeOutput(stdout))
            } catch (parseErr) {
              rej(parseErr)
            }
          },
        )
      })
    },

    stop,
  }
}

/**
 * Selects `NativeScreenHostAdapter` on macOS when an executable `vela-screen-host`
 * binary is present, otherwise falls back gracefully to `createUnavailableScreenHostAdapter`.
 */
export function createDefaultScreenHostAdapter(options?: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  resourcesPath?: string
  moduleDir?: string
}): ScreenHostAdapter {
  const platform = options?.platform ?? process.platform
  if (platform === 'darwin') {
    const bin = resolveScreenHostBinaryPath({
      env: options?.env,
      resourcesPath: options?.resourcesPath,
      moduleDir: options?.moduleDir,
    })
    if (bin) return createNativeScreenHostAdapter({ binaryPath: bin })
  }
  return createUnavailableScreenHostAdapter()
}
