/**
 * Bounded observe-only `terminal.attach({ observe: true, history: 0 })` reader
 * for `pi` alternate-screen live previews, with O(N) incremental sync-frame
 * boundary detection so chunked ANSI streams never re-concatenate on every packet.
 */

import type { HerdrTerminal } from '../../shared/herdr.ts'
import { readAttachSnapshot } from './attach-snapshot.ts'
import type { HerdrClient } from './client.ts'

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
      let seenNewline = false
      let prevTail = ''
      const snapshot = await readAttachSnapshot({
        attach: (request, handlers) => input.attach(request, handlers),
        terminal,
        idleMs,
        timeoutMs,
        activeAborts,
        isStopped: input.isStopped,
        unrefIdle: true,
        shouldSettle: (slice, chunks) => {
          if (slice.byteLength === 0) return false
          const sliceBuf = Buffer.from(
            slice.buffer,
            slice.byteOffset,
            slice.byteLength,
          )
          seenNewline ||= sliceBuf.includes(0x0a)
          const foundSync =
            sliceBuf.includes(SYNC_UPDATE_BYTES) ||
            (prevTail.length > 0 &&
              (
                prevTail +
                sliceBuf.subarray(0, SYNC_UPDATE_TAIL).toString('latin1')
              ).includes(SYNC_UPDATE_START))
          prevTail =
            sliceBuf.byteLength >= SYNC_UPDATE_TAIL
              ? sliceBuf
                  .subarray(sliceBuf.byteLength - SYNC_UPDATE_TAIL)
                  .toString('latin1')
              : (prevTail + sliceBuf.toString('latin1')).slice(
                  -SYNC_UPDATE_TAIL,
                )
          // Don't wait for idle while fast live updates keep arriving after first paint.
          return (
            seenNewline &&
            foundSync &&
            hasPostAltSyncBoundary(Buffer.concat(chunks).toString('utf8'))
          )
        },
      })
      if (
        !snapshot ||
        ((snapshot.reason === 'cap' || snapshot.reason === 'abort') &&
          !hasPostAltSyncBoundary(snapshot.text))
      )
        return { text: '', complete: false }
      return { text: snapshot.text, complete: true }
    },
  }
}
