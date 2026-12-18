/**
 * Bounded observe-only `terminal.attach({ observe: true, history: 0 })` reader
 * for `pi` alternate-screen live previews, with O(N) incremental sync-frame
 * boundary detection so chunked ANSI streams never re-concatenate on every packet.
 */

import type { HerdrTerminal } from '../../shared/herdr.ts'
import type { HerdrClient } from './client.ts'

const STYLED_SCREEN_MAX_BYTES = 256 * 1024
const DEFAULT_LOCAL_IDLE_MS = 30
const DEFAULT_LOCAL_TIMEOUT_MS = 600
const DEFAULT_REMOTE_TIMEOUT_MS = 1500
const SYNC_UPDATE_START = '\x1b[?2026h'
const SYNC_UPDATE_TAIL = SYNC_UPDATE_START.length - 1
const SYNC_UPDATE_BYTES = Buffer.from(SYNC_UPDATE_START, 'ascii')
const ALT_SCREEN_ENTER_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: locate alternate-screen enter escape in attach first paint
  /\x1b\[\?(?:1049|1047|47)h/g

function sliceAfterAltScreen(rawAttach: string): string {
  let screen = rawAttach
  ALT_SCREEN_ENTER_RE.lastIndex = 0
  let lastAltEnd = -1
  for (
    let m = ALT_SCREEN_ENTER_RE.exec(screen);
    m;
    m = ALT_SCREEN_ENTER_RE.exec(screen)
  ) {
    lastAltEnd = m.index + m[0].length
  }
  if (lastAltEnd >= 0) {
    screen = screen.slice(lastAltEnd)
    // Strip mode/tab-stop setup sequences up to the initial cursor-home before row 0.
    const homeIdx = screen.indexOf('\x1b[H')
    if (homeIdx >= 0 && homeIdx < 1024) {
      screen = screen.slice(homeIdx + 3)
    }
  }
  return screen
}

function hasPostAltSyncBoundary(rawAttach: string): boolean {
  const screen = sliceAfterAltScreen(rawAttach)
  const firstNewline = screen.indexOf('\n')
  return (
    firstNewline >= 0 && screen.indexOf(SYNC_UPDATE_START, firstNewline) >= 0
  )
}

export function isolatePiAttachScreen(rawAttach: string): string {
  const screen = sliceAfterAltScreen(rawAttach)
  const firstNewline = screen.indexOf('\n')
  if (firstNewline >= 0) {
    const syncIdx = screen.indexOf(SYNC_UPDATE_START, firstNewline)
    if (syncIdx >= 0) return screen.slice(0, syncIdx)
  }
  return screen
}

export type StyledScreenReader = {
  read: (address: string) => Promise<{ text: string; complete: boolean }>
  abortAll: () => void
}

/**
 * Creates a bounded observe-only `terminal.attach({ observe: true, history: 0 })` reader
 * for `HerdrLivePreviewPoller` (`pi`), racing `attach()` against timeout/abort, closing
 * late-resolving handles, and failing closed on 256 KiB cap truncation before sync boundary.
 */
export function createStyledScreenReader(input: {
  attach: HerdrClient['attach']
  findTerminal: (address: string) => HerdrTerminal | undefined
  isLocal: (machine: string | null) => boolean
  isStopped: () => boolean
  idleMs?: number
  localTimeoutMs?: number
  remoteTimeoutMs?: number
}): StyledScreenReader {
  const activeAborts = new Set<() => void>()
  const idleMs = Math.max(5, input.idleMs ?? DEFAULT_LOCAL_IDLE_MS)
  const localTimeoutMs = Math.max(
    20,
    input.localTimeoutMs ?? DEFAULT_LOCAL_TIMEOUT_MS,
  )
  const remoteTimeoutMs = Math.max(
    20,
    input.remoteTimeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS,
  )

  return {
    abortAll() {
      for (const abort of [...activeAborts]) abort()
      activeAborts.clear()
    },
    async read(address: string): Promise<{ text: string; complete: boolean }> {
      if (input.isStopped()) return { text: '', complete: false }
      const terminal = input.findTerminal(address)
      if (terminal?.state !== 'live') {
        return { text: '', complete: false }
      }
      const timeoutMs = input.isLocal(terminal.machine)
        ? localTimeoutMs
        : remoteTimeoutMs
      const chunks: Uint8Array[] = []
      let totalBytes = 0
      let unackedBytes = 0
      let seenNewline = false
      let prevTail = ''
      let hitByteCap = false
      let settled = false
      let aborted = false
      let settleReason: 'idle' | 'close' | 'sync' | 'cap' | 'abort' | null =
        null
      let settleResolve: (() => void) | null = null
      let abortResolve: (() => void) | null = null
      let idleTimer: ReturnType<typeof setTimeout> | undefined
      let hardTimer: ReturnType<typeof setTimeout> | undefined

      const finish = (reason: 'idle' | 'close' | 'sync' | 'cap' | 'abort') => {
        if (settled) return
        settled = true
        settleReason = reason
        activeAborts.delete(abort)
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer)
          idleTimer = undefined
        }
        if (hardTimer !== undefined) {
          clearTimeout(hardTimer)
          hardTimer = undefined
        }
        settleResolve?.()
      }
      const abort = () => {
        aborted = true
        abortResolve?.()
        finish('abort')
      }
      activeAborts.add(abort)

      let handle: Awaited<ReturnType<HerdrClient['attach']>> | null = null
      try {
        const done = new Promise<void>((resolve) => {
          settleResolve = resolve
        })
        const abortedSignal = new Promise<void>((resolve) => {
          abortResolve = resolve
        })
        hardTimer = setTimeout(abort, timeoutMs)
        hardTimer.unref?.()
        const attachPromise = input.attach(
          {
            terminal: terminal.address,
            cols: terminal.cols > 0 ? terminal.cols : 120,
            rows: terminal.rows > 0 ? terminal.rows : 40,
            observe: true,
            history: 0,
          },
          {
            onData: (data) => {
              if (settled || input.isStopped()) return
              let foundSync = false
              const remaining = STYLED_SCREEN_MAX_BYTES - totalBytes
              if (remaining > 0) {
                const truncated = data.byteLength > remaining
                const slice = truncated ? data.subarray(0, remaining) : data
                chunks.push(slice)
                totalBytes += slice.byteLength
                if (truncated) hitByteCap = true
                if (handle) {
                  handle.ack(data.byteLength)
                } else {
                  unackedBytes += data.byteLength
                }
                if (slice.byteLength > 0) {
                  const sliceBuf = Buffer.from(
                    slice.buffer,
                    slice.byteOffset,
                    slice.byteLength,
                  )
                  if (!seenNewline && sliceBuf.includes(0x0a)) {
                    seenNewline = true
                  }
                  foundSync =
                    sliceBuf.includes(SYNC_UPDATE_BYTES) ||
                    (prevTail.length > 0 &&
                      (
                        prevTail +
                        sliceBuf
                          .subarray(0, SYNC_UPDATE_TAIL)
                          .toString('latin1')
                      ).includes(SYNC_UPDATE_START))
                  prevTail =
                    sliceBuf.byteLength >= SYNC_UPDATE_TAIL
                      ? sliceBuf
                          .subarray(sliceBuf.byteLength - SYNC_UPDATE_TAIL)
                          .toString('latin1')
                      : (prevTail + sliceBuf.toString('latin1')).slice(
                          -SYNC_UPDATE_TAIL,
                        )
                }
              }
              if (totalBytes >= STYLED_SCREEN_MAX_BYTES) {
                hitByteCap = true
                finish('cap')
                return
              }
              // Finish immediately once a live sync-update frame begins after the alt-screen first paint
              // so fast token streams (>35 tok/s) never starve the idle timer until `hardTimer`.
              if (
                seenNewline &&
                foundSync &&
                hasPostAltSyncBoundary(Buffer.concat(chunks).toString('utf8'))
              ) {
                finish('sync')
                return
              }
              if (idleTimer !== undefined) clearTimeout(idleTimer)
              idleTimer = setTimeout(() => finish('idle'), idleMs)
              idleTimer.unref?.()
            },
            onClose: () => finish('close'),
          },
        )
        const raced = await Promise.race([
          attachPromise.then(
            (attached) => ({ kind: 'attached' as const, handle: attached }),
            (error) => ({ kind: 'error' as const, error }),
          ),
          abortedSignal.then(() => ({ kind: 'aborted' as const })),
        ])
        if (raced.kind === 'error') {
          if (!input.isStopped() && !aborted) throw raced.error
          return { text: '', complete: false }
        }
        if (raced.kind !== 'attached') {
          void attachPromise.then(
            (late) => late.close().catch(() => {}),
            () => {},
          )
          return { text: '', complete: false }
        }
        handle = raced.handle
        if (input.isStopped() || aborted) {
          finish('abort')
          return { text: '', complete: false }
        }
        if (unackedBytes > 0) {
          handle.ack(unackedBytes)
          unackedBytes = 0
        }
        await done
        if (input.isStopped() || totalBytes === 0) {
          return { text: '', complete: false }
        }
        const raw = Buffer.concat(chunks).toString('utf8')
        const hasSync = hasPostAltSyncBoundary(raw)
        if ((settleReason === 'abort' || hitByteCap) && !hasSync) {
          return { text: '', complete: false }
        }
        return { text: raw, complete: true }
      } finally {
        finish('abort')
        await handle?.close().catch(() => {})
      }
    },
  }
}
