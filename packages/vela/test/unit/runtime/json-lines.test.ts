import { expect, test } from 'bun:test'
import { Readable } from 'node:stream'
import { jsonLines } from '../../../src/driver/external/json-lines.ts'
import { piFrames } from '../../../src/driver/external/pi-wire.ts'

test('JSON lines decode split Unicode, CRLF, combined frames and an unterminated final frame', async () => {
  const bytes = Buffer.from('  "🌱" \r\n \t\n{}\n[1]\n"尾"')
  const chunks = [
    bytes.subarray(0, 5),
    bytes.subarray(5, 10),
    bytes.subarray(10),
  ]
  expect(
    await Array.fromAsync(jsonLines(Readable.from(chunks), 'Codex')),
  ).toEqual(['  "🌱" ', '{}', '[1]', '"尾"'])
  expect(await Array.fromAsync(piFrames(Readable.from(chunks)))).toEqual([
    '🌱',
    {},
    [1],
  ])
})

test('Pi limits individual UTF-8 frames to 8 MiB while native events have room for images', async () => {
  const frame = `"${'🌱'.repeat(2 * 1024 * 1024)}"`
  for (const chunks of [[`${frame}\n`], [frame.slice(0, 1), frame.slice(1)]])
    await expect(
      Array.fromAsync(piFrames(Readable.from(chunks))),
    ).rejects.toThrow('Pi response exceeds 8 MiB')
  const native = await Array.fromAsync(
    jsonLines(Readable.from([`${frame}\n`]), 'Codex'),
  )
  expect(native.map((s) => s.length)).toEqual([frame.length])
  const line = 'x'.repeat(1024 * 1024)
  const combined = jsonLines(Readable.from([`${line}\n${line}\n`]), 'Claude', {
    maxMiB: 1,
  })
  expect((await Array.fromAsync(combined)).map((s) => s.length)).toEqual([
    line.length,
    line.length,
  ])
})
