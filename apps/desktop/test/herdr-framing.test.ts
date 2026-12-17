import { describe, expect, test } from 'bun:test'
import { ChunkCoalescer } from '../src/main/herdr/coalesce.ts'
import {
  decodeCloseReason,
  decodeResize,
  decodeSizeControl,
  encodeAutomaticInput,
  encodeClose,
  encodeCredit,
  encodeData,
  encodeFocus,
  encodeFrame,
  encodeResize,
  FRAME_AUTOMATIC_INPUT,
  FRAME_CLOSE,
  FRAME_CREDIT,
  FRAME_DATA,
  FRAME_FACTS,
  FRAME_FOCUS,
  FRAME_HEADER_BYTES,
  FRAME_RESIZE,
  FRAME_SIZE_CONTROL,
  FrameReader,
  type HerdrFrame,
  LineReader,
  MAX_FRAME_PAYLOAD_BYTES,
} from '../src/main/herdr/framing.ts'
import { normalizeHerdrEngine, terminalMachineOf } from '../src/shared/herdr.ts'

describe('herdr framing codec', () => {
  test('encodes 9-byte little-endian header and control helpers', () => {
    const data = encodeData(0x01020304, 'hi')
    expect(data.byteLength).toBe(FRAME_HEADER_BYTES + 2)
    expect([...data.subarray(0, 9)]).toEqual([
      0x04,
      0x03,
      0x02,
      0x01,
      FRAME_DATA,
      0x02,
      0x00,
      0x00,
      0x00,
    ])
    expect(new TextDecoder().decode(data.subarray(9))).toBe('hi')

    const credit = encodeCredit(3, 65_536)
    expect(credit[4]).toBe(FRAME_CREDIT)
    expect(new DataView(credit.buffer).getUint32(9, true)).toBe(65_536)

    const resize = encodeResize(2, 132, 43)
    expect(resize[4]).toBe(FRAME_RESIZE)
    expect(decodeResize(resize.subarray(9))).toEqual({ cols: 132, rows: 43 })
    expect(decodeResize(new Uint8Array(3))).toBeNull()

    const focusOn = encodeFocus(2, true)
    const focusOff = encodeFocus(2, false)
    expect(focusOn[4]).toBe(FRAME_FOCUS)
    expect(focusOn[9]).toBe(1)
    expect(focusOff[9]).toBe(0)

    const auto = encodeAutomaticInput(7, '\x1b[I')
    expect(auto[4]).toBe(FRAME_AUTOMATIC_INPUT)
    expect(new TextDecoder().decode(auto.subarray(9))).toBe('\x1b[I')

    const close = encodeClose(5)
    expect(close[4]).toBe(FRAME_CLOSE)
    expect(close.byteLength).toBe(9)
    expect(decodeCloseReason(close.subarray(9))).toBeNull()
    expect(
      decodeCloseReason(new TextEncoder().encode('{"reason":"exited"}')),
    ).toEqual({ reason: 'exited' })
    expect(decodeCloseReason(new TextEncoder().encode('not-json'))).toBeNull()

    const ctrl = encodeFrame(
      9,
      FRAME_SIZE_CONTROL,
      new Uint8Array([80, 0, 24, 0, 1]),
    )
    expect(ctrl[4]).toBe(FRAME_SIZE_CONTROL)
    expect(decodeSizeControl(ctrl.subarray(9))).toEqual({
      cols: 80,
      rows: 24,
      leads: true,
    })
    expect(decodeSizeControl(new Uint8Array([80, 0, 24, 0, 0]))).toEqual({
      cols: 80,
      rows: 24,
      leads: false,
    })
    expect(decodeSizeControl(new Uint8Array(4))).toBeNull()
    expect(FRAME_FACTS).toBe(5)
  })

  test('rejects oversized encode payloads and out-of-range fields', () => {
    expect(() =>
      encodeFrame(0, FRAME_DATA, new Uint8Array(MAX_FRAME_PAYLOAD_BYTES + 1)),
    ).toThrow(RangeError)
    expect(() => encodeCredit(0, -1)).toThrow(RangeError)
    expect(() => encodeResize(0, 70_000, 24)).toThrow(RangeError)
    expect(() => encodeFrame(-1, FRAME_DATA)).toThrow(RangeError)
  })

  test('FrameReader handles byte-by-byte partial chunks and coalesced frames', () => {
    const f1 = encodeData(0, '{"ok":true}')
    const f2 = encodeClose(4)
    const f3 = encodeResize(4, 100, 30)
    const combined = new Uint8Array(
      f1.byteLength + f2.byteLength + f3.byteLength,
    )
    combined.set(f1, 0)
    combined.set(f2, f1.byteLength)
    combined.set(f3, f1.byteLength + f2.byteLength)

    const oneByOne: HerdrFrame[] = []
    const r1 = new FrameReader(
      (f) => oneByOne.push(f),
      (e) => {
        throw e
      },
    )
    for (let i = 0; i < combined.byteLength; i++) {
      r1.push(combined.subarray(i, i + 1))
    }
    expect(
      oneByOne.map((f) => [f.channel, f.kind, f.payload.byteLength]),
    ).toEqual([
      [0, FRAME_DATA, 11],
      [4, FRAME_CLOSE, 0],
      [4, FRAME_RESIZE, 4],
    ])

    const coalesced: HerdrFrame[] = []
    const r2 = new FrameReader(
      (f) => coalesced.push(f),
      (e) => {
        throw e
      },
    )
    r2.push(combined)
    expect(coalesced.length).toBe(3)
    expect(new TextDecoder().decode(coalesced[0]!.payload)).toBe('{"ok":true}')
  })

  test('FrameReader isolates emitted payloads from mutated input buffers', () => {
    const input = encodeData(1, 'secret')
    const out: HerdrFrame[] = []
    const reader = new FrameReader(
      (f) => out.push(f),
      (e) => {
        throw e
      },
    )
    reader.push(input)
    input.fill(0)
    expect(new TextDecoder().decode(out[0]!.payload)).toBe('secret')
  })

  test('FrameReader handles re-entrant push and shrinks large tail buffers', () => {
    const out: HerdrFrame[] = []
    const reader = new FrameReader(
      (f) => {
        out.push(f)
        if (out.length === 1) reader.push(encodeData(2, 'second'))
      },
      (e) => {
        throw e
      },
    )
    const big = new Uint8Array(80_000).fill(65)
    const bigFrame = encodeData(1, big)
    reader.push(bigFrame.subarray(0, 70_000))
    reader.push(bigFrame.subarray(70_000))
    expect(out.length).toBe(2)
    expect(out[0]!.payload.byteLength).toBe(80_000)
    expect(new TextDecoder().decode(out[1]!.payload)).toBe('second')
  })

  test('FrameReader strictly rejects frames past maxPayloadBytes', () => {
    const ok = encodeData(0, 'ok')
    const badHeader = new Uint8Array(9)
    const view = new DataView(badHeader.buffer)
    view.setUint32(0, 1, true)
    badHeader[4] = FRAME_DATA
    view.setUint32(5, 1025, true)

    const out: HerdrFrame[] = []
    const errors: Error[] = []
    const reader = new FrameReader(
      (f) => out.push(f),
      (e) => errors.push(e),
      1024,
    )
    const merged = new Uint8Array(ok.byteLength + badHeader.byteLength)
    merged.set(ok, 0)
    merged.set(badHeader, ok.byteLength)
    reader.push(merged)
    reader.push(encodeData(0, 'ignored'))
    expect(out.length).toBe(1)
    expect(errors.length).toBe(1)
    expect(errors[0]!.message).toContain('1025')
  })

  test('LineReader splits multi-byte UTF-8 safely and enforces max bytes', () => {
    const lines: string[] = []
    const tooLong: number[] = []
    const reader = new LineReader(
      (line) => lines.push(line),
      (n) => tooLong.push(n),
      32,
    )
    const bytes = new TextEncoder().encode('你好\r\nworld\n')
    for (let i = 0; i < bytes.byteLength; i++) {
      reader.push(bytes.subarray(i, i + 1))
    }
    expect(lines).toEqual(['你好', 'world'])
    reader.push(new TextEncoder().encode('x'.repeat(40)))
    reader.push(new TextEncoder().encode('after\n'))
    expect(tooLong).toEqual([40])
    expect(lines).toEqual(['你好', 'world'])
  })

  test('ChunkCoalescer emits first chunk immediately and coalesces rapid bursts', async () => {
    const emitted: string[] = []
    const dec = new TextDecoder()
    const enc = new TextEncoder()
    const coalescer = new ChunkCoalescer(
      (data) => emitted.push(dec.decode(data)),
      25,
      16,
    )
    coalescer.push(enc.encode('a'))
    expect(emitted).toEqual(['a'])

    coalescer.push(enc.encode('b'))
    coalescer.push(enc.encode('c'))
    expect(emitted).toEqual(['a'])

    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(emitted).toEqual(['a', 'bc'])

    await new Promise((resolve) => setTimeout(resolve, 35))
    coalescer.push(enc.encode('d'))
    expect(emitted).toEqual(['a', 'bc', 'd'])

    // Exceeding maxBytes flushes synchronously.
    coalescer.push(enc.encode('12345678'))
    coalescer.push(enc.encode('90123456'))
    expect(emitted).toEqual(['a', 'bc', 'd', '1234567890123456'])
    coalescer.clear()
  })

  test('normalizes engine aliases and terminal machine prefixes', () => {
    expect(normalizeHerdrEngine('claude-code')).toBe('claude')
    expect(normalizeHerdrEngine('antigravity')).toBe('agy')
    expect(normalizeHerdrEngine('/opt/homebrew/bin/codex')).toBe('codex')
    expect(normalizeHerdrEngine('-zsh')).toBe('zsh')
    expect(normalizeHerdrEngine('C:\\tools\\Claude.exe')).toBe('claude')
    expect(normalizeHerdrEngine('')).toBeNull()
    expect(normalizeHerdrEngine(null)).toBeNull()

    expect(terminalMachineOf('rohan/t9x')).toBe('rohan')
    expect(terminalMachineOf('t9x')).toBeNull()
  })
})
