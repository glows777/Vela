import { describe, expect, test } from 'bun:test'
import {
  appendFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseAgyTranscript } from '../src/main/herdr/parsers/agy.ts'
import { parseClaudeTranscript } from '../src/main/herdr/parsers/claude.ts'
import { parseCodexTranscript } from '../src/main/herdr/parsers/codex.ts'
import { parsePiTranscript } from '../src/main/herdr/parsers/pi.ts'
import type {
  TranscriptExecResult,
  TranscriptIO,
} from '../src/main/herdr/parsers/types.ts'
import {
  LARGE_TRANSCRIPT_UNREADABLE_MESSAGE,
  REMOTE_MAX_WINDOW_BYTES,
  sanitizeTranscriptError,
} from '../src/main/herdr/transcript-byte-io.ts'
import {
  compactOversizedLine,
  LARGE_OUTPUT_PLACEHOLDER,
  salvageTruncatedOversizedLine,
} from '../src/main/herdr/transcript-byte-salvage.ts'
import { createTranscriptTailReader } from '../src/main/herdr/transcript-tail.ts'

function withTempHome(fn: (homeDir: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), 'vela-large-tx-rev-'))
  try {
    const out = fn(dir)
    if (out && typeof (out as Promise<void>).then === 'function') {
      return (out as Promise<void>).finally(() => {
        rmSync(dir, { recursive: true, force: true })
      })
    }
    rmSync(dir, { recursive: true, force: true })
    return out
  } catch (err) {
    rmSync(dir, { recursive: true, force: true })
    throw err
  }
}

async function runRealCommand(
  homeDir: string,
  argv: string[],
): Promise<TranscriptExecResult> {
  try {
    const proc = Bun.spawn(argv, {
      env: { ...process.env, HOME: homeDir },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { code, stdout, stderr }
  } catch (err) {
    return {
      code: 127,
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
    }
  }
}

function makeIO(
  homeDir: string,
  overrides?: Partial<TranscriptIO>,
): TranscriptIO {
  return {
    homeDir,
    isLocal: (on) => on === null,
    async readLines() {
      throw new Error('Unexpected readLines call')
    },
    async readLocalFile() {
      return null
    },
    async exec() {
      throw new Error('Unexpected exec call')
    },
    ...overrides,
  }
}

function codexUser(text: string, ts = '2026-12-24T00:00:00Z'): string {
  return JSON.stringify({
    type: 'event_msg',
    timestamp: ts,
    payload: { type: 'user_message', message: text },
  })
}

describe('PR #1181 review regression suite', () => {
  test('#1: POSIX sh fallback advances past lines > targetBytes and > 4 MiB without stalling or looping', async () => {
    await withTempHome(async (homeDir) => {
      const rel = '.codex/sessions/2026/posix-huge.jsonl'
      const abs = join(homeDir, rel)
      mkdirSync(join(homeDir, '.codex', 'sessions', '2026'), {
        recursive: true,
      })
      const giantLine = JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-24T00:00:02Z',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call_huge_posix',
          output: `Script failed\n${'Q'.repeat(4.5 * 1024 * 1024)}`,
        },
      })
      writeFileSync(
        abs,
        `${[
          codexUser('before-giant-line', '2026-12-24T00:00:00Z'),
          JSON.stringify({
            type: 'response_item',
            timestamp: '2026-12-24T00:00:01Z',
            payload: {
              type: 'custom_tool_call',
              call_id: 'call_huge_posix',
              name: 'shell',
              input: 'cat huge',
            },
          }),
          giantLine,
          codexUser('after-giant-line', '2026-12-24T00:00:03Z'),
        ].join('\n')}\n`,
        'utf8',
      )

      const reader = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'posix-huge',
          path: rel,
          source: 'label',
        },
        on: 'minimal',
        io: makeIO(homeDir, {
          async readLines() {
            throw new Error('file is over 64 MB')
          },
          async exec({ argv }) {
            if (argv[0] === 'python3') {
              return { code: 127, stdout: '', stderr: 'python3: not found' }
            }
            return await runRealCommand(homeDir, argv)
          },
        }),
        byteWindowTargetBytes: 1200,
      })

      let cur = await reader.open()
      expect(cur.messages.some((m) => m.text === 'after-giant-line')).toBe(true)
      let prevFirst = cur.firstLine
      for (let i = 0; i < 6 && cur.hasEarlier; i++) {
        cur = await reader.loadEarlier()
        expect(cur.firstLine).toBeLessThan(prevFirst)
        prevFirst = cur.firstLine
      }
      expect(cur.hasEarlier).toBe(false)
      expect(cur.messages.some((m) => m.text === 'before-giant-line')).toBe(
        true,
      )
      const tool = cur.messages
        .flatMap((m) => m.tools ?? [])
        .find((t) => t.id === 'call_huge_posix')
      expect(tool?.status).toBe('error')
      expect(tool?.output).toContain(LARGE_OUTPUT_PLACEHOLDER)
    })
  }, 15_000)

  test('#1b: POSIX sh fallback handles boundary newline landing at firstNl === usable.length - 1', async () => {
    await withTempHome(async (homeDir) => {
      const rel = '.codex/sessions/2026/posix-boundary.jsonl'
      const abs = join(homeDir, rel)
      mkdirSync(join(homeDir, '.codex', 'sessions', '2026'), {
        recursive: true,
      })
      const line1 = `${codexUser('first-msg')}\n`
      const line2 = `${codexUser(`mid-${'a'.repeat(1150)}`)}\n`
      const line3 = `${codexUser('last-msg')}\n`
      writeFileSync(abs, line1 + line2 + line3, 'utf8')
      const reader = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'posix-bnd',
          path: rel,
          source: 'label',
        },
        on: 'minimal',
        io: makeIO(homeDir, {
          async readLines() {
            throw new Error('file is over 64 MB')
          },
          async exec({ argv }) {
            if (argv[0] === 'python3') {
              return { code: 127, stdout: '', stderr: 'python3: not found' }
            }
            return await runRealCommand(homeDir, argv)
          },
        }),
        byteWindowTargetBytes: line2.length,
      })

      let cur = await reader.open()
      let steps = 0
      while (cur.hasEarlier && steps < 5) {
        const before = cur.firstLine
        cur = await reader.loadEarlier()
        expect(cur.firstLine).toBeLessThan(before)
        steps += 1
      }
      expect(cur.hasEarlier).toBe(false)
      expect(cur.messages.some((m) => m.text === 'first-msg')).toBe(true)
    })
  }, 15_000)

  test('#2: POSIX sh fallback rejects backslashes, hardlinks, and does not glob ? / [...] segments', async () => {
    await withTempHome(async (homeDir) => {
      const dir = join(homeDir, '.codex', 'sessions', '2026')
      mkdirSync(dir, { recursive: true })
      const outside = join(homeDir, 'secret.jsonl')
      writeFileSync(outside, `${codexUser('secret')}\n`, 'utf8')
      const hardPath = join(dir, 'hard.jsonl')
      linkSync(outside, hardPath)
      const globPath = join(dir, 'a[1]?.jsonl')
      writeFileSync(globPath, `${codexUser('literal-glob')}\n`, 'utf8')
      const decoy = join(dir, 'a1x.jsonl')
      writeFileSync(decoy, `${codexUser('decoy')}\n`, 'utf8')

      const makePosixReader = (path: string) =>
        createTranscriptTailReader({
          binding: {
            kind: 'file',
            engine: 'codex',
            sessionId: 'sec',
            path,
            source: 'label',
          },
          on: 'minimal',
          io: makeIO(homeDir, {
            async readLines() {
              throw new Error('file is over 64 MB')
            },
            async exec({ argv }) {
              if (argv[0] === 'python3') {
                return { code: 127, stdout: '', stderr: 'python3: not found' }
              }
              return await runRealCommand(homeDir, argv)
            },
          }),
        })

      // Hardlink rejected with clean non-raw message.
      await expect(
        makePosixReader('.codex/sessions/2026/hard.jsonl').open(),
      ).rejects.toThrow(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
      // Backslash rejected.
      await expect(
        makePosixReader('.codex/sessions/2026/foo\\bar.jsonl').open(),
      ).rejects.toThrow()
      // Literal glob chars resolve exact file, not decoy.
      const globRes = await makePosixReader(
        '.codex/sessions/2026/a[1]?.jsonl',
      ).open()
      expect(globRes.messages.map((m) => m.text)).toEqual(['literal-glob'])
    })
  }, 15_000)

  test('#3: Python remote reader measures JSON-escaped byte length and salvages expanding \\x00 payloads safely under 4 MiB', async () => {
    await withTempHome(async (homeDir) => {
      const rel = '.codex/sessions/2026/nul-expand.jsonl'
      const abs = join(homeDir, rel)
      mkdirSync(join(homeDir, '.codex', 'sessions', '2026'), {
        recursive: true,
      })
      // ~1.0 MiB raw NULs expands ~6x in JSON (\u0000), exceeding 4 MiB max_json_bytes!
      const expanding = JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-24T00:00:01Z',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call_nul',
          output: `Script failed\n${'\x00'.repeat(1024 * 1024)}`,
        },
      })
      expect(Buffer.byteLength(expanding, 'utf8')).toBeGreaterThan(
        REMOTE_MAX_WINDOW_BYTES,
      )
      writeFileSync(
        abs,
        `${JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-24T00:00:00Z',
          payload: {
            type: 'custom_tool_call',
            call_id: 'call_nul',
            name: 'shell',
            input: 'bin',
          },
        })}\n${expanding}\n`,
        'utf8',
      )

      const stdouts: number[] = []
      const reader = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'nul-exp',
          path: rel,
          source: 'label',
        },
        on: 'box',
        io: makeIO(homeDir, {
          async readLines() {
            throw new Error('file is over 64 MB')
          },
          async exec({ argv }) {
            const res = await runRealCommand(homeDir, argv)
            stdouts.push(Buffer.byteLength(res.stdout, 'utf8'))
            return res
          },
        }),
      })
      let opened = await reader.open()
      expect(stdouts.every((n) => n < REMOTE_MAX_WINDOW_BYTES)).toBe(true)
      while (opened.hasEarlier) {
        opened = await reader.loadEarlier()
      }
      expect(stdouts.every((n) => n < REMOTE_MAX_WINDOW_BYTES)).toBe(true)
      const tool = opened.messages
        .flatMap((m) => m.tools ?? [])
        .find((t) => t.id === 'call_nul')
      expect(tool?.status).toBe('error')
      expect(tool?.output).toContain(LARGE_OUTPUT_PLACEHOLDER)
    })
  }, 15_000)

  test('#4: depth-1 salvage avoids nested key shadowing across Claude, Pi, Codex, and Agy', () => {
    // Claude: nested message.content[0].type="text" must NOT shadow top-level type="user".
    const claudeHead = Buffer.from(
      '{"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu_s","is_error":true,"content":"' +
        'X'.repeat(500),
      'utf8',
    )
    const claudeTail = Buffer.from(
      '"}]},"type":"user","uuid":"u_s","parentUuid":"a_prev","timestamp":"2026-12-24T00:00:02Z"}',
      'utf8',
    )
    const claudeLine = salvageTruncatedOversizedLine(
      claudeHead,
      claudeTail,
      'claude',
    )
    const claudeRec = JSON.parse(claudeLine) as Record<string, unknown>
    expect(claudeRec.type).toBe('user')
    expect(claudeRec.uuid).toBe('u_s')
    expect(claudeRec.parentUuid).toBe('a_prev')
    const claudeParsed = parseClaudeTranscript(
      [
        {
          lineNumber: 1,
          text: JSON.stringify({
            type: 'assistant',
            uuid: 'a_prev',
            parentUuid: null,
            message: {
              id: 'm1',
              role: 'assistant',
              content: [
                { type: 'tool_use', id: 'tu_s', name: 'Read', input: {} },
              ],
            },
          }),
        },
        { lineNumber: 2, text: claudeLine },
      ],
      's',
    )
    expect(claudeParsed.messages[0]?.tools?.[0]?.status).toBe('error')

    // Pi: nested message.content[0].id="nested-id" must NOT shadow top-level id.
    const piHead = Buffer.from(
      `{"message":{"role":"toolResult","toolCallId":"pt_s","isError":true,"content":[{"id":"nested-id","type":"text","text":"${'Y'.repeat(500)}`,
      'utf8',
    )
    const piNoTopId = JSON.parse(
      salvageTruncatedOversizedLine(
        piHead,
        Buffer.from('"}]},"type":"message"}', 'utf8'),
        'pi',
      ),
    ) as Record<string, unknown>
    expect(piNoTopId.id).toBeUndefined()
    const piTail = Buffer.from(
      '"}]},"type":"message","id":"p_res","parentId":"p_prev"}',
      'utf8',
    )
    const piLine = salvageTruncatedOversizedLine(piHead, piTail, 'pi')
    const piRec = JSON.parse(piLine) as Record<string, unknown>
    expect(piRec.id).toBe('p_res')
    expect(piRec.parentId).toBe('p_prev')
    const piParsed = parsePiTranscript(
      [
        {
          lineNumber: 1,
          text: JSON.stringify({
            type: 'message',
            id: 'p_prev',
            message: {
              role: 'assistant',
              content: [
                { type: 'toolCall', id: 'pt_s', name: 'bash', arguments: {} },
              ],
            },
          }),
        },
        { lineNumber: 2, text: piLine },
      ],
      's',
    )
    expect(piParsed.messages[0]?.tools?.[0]?.status).toBe('error')

    // Codex: escaped JSON exit_code & nested "type":"text" must NOT shadow payload.type, and event_msg stays event_msg.
    const codexOutHead = Buffer.from(
      '{"type":"response_item","timestamp":"2026-12-24T00:00:02Z","payload":{"type":"custom_tool_call_output","call_id":"c_esc","output":"{\\"exit_code\\": 2, \\"type\\": \\"text\\", \\"body\\": \\"' +
        'Z'.repeat(500),
      'utf8',
    )
    const codexOutLine = salvageTruncatedOversizedLine(
      codexOutHead,
      Buffer.from('"}', 'utf8'),
      'codex',
    )
    const codexParsed = parseCodexTranscript(
      [
        {
          lineNumber: 1,
          text: JSON.stringify({
            type: 'response_item',
            payload: {
              type: 'custom_tool_call',
              call_id: 'c_esc',
              name: 'sh',
              input: '',
            },
          }),
        },
        { lineNumber: 2, text: codexOutLine },
      ],
      's',
    )
    expect(codexParsed.messages[0]?.tools?.[0]?.status).toBe('error')

    const codexEventLine = salvageTruncatedOversizedLine(
      Buffer.from(
        `{"type":"event_msg","timestamp":"2026-12-24T00:00:03Z","payload":{"type":"user_message","message":"${'M'.repeat(400)}`,
        'utf8',
      ),
      Buffer.from('"}', 'utf8'),
      'codex',
    )
    expect(JSON.parse(codexEventLine).type).toBe('event_msg')
    expect(JSON.parse(codexEventLine).payload.type).toBe('user_message')

    // Agy: preserves non-DONE status and preserves </USER_REQUEST> envelope on compaction.
    const agySalvaged = salvageTruncatedOversizedLine(
      Buffer.from(
        '{"type":"GENERIC","status":"ERROR","step_index":5,"tool_call_id":"ag1","content":"' +
          'A'.repeat(400),
        'utf8',
      ),
      Buffer.from('"}', 'utf8'),
      'agy',
    )
    expect(JSON.parse(agySalvaged).status).toBe('ERROR')
    const agyUserRaw = JSON.stringify({
      type: 'USER_INPUT',
      status: 'DONE',
      step_index: 1,
      content: `<USER_REQUEST>\n${'U'.repeat(90_000)}\n</USER_REQUEST>`,
    })
    const agyCompacted = compactOversizedLine(agyUserRaw, 'agy')
    expect(JSON.parse(agyCompacted).content).toContain('</USER_REQUEST>')
    const agyParsed = parseAgyTranscript(
      [{ lineNumber: 1, text: agyCompacted }],
      'a',
    )
    expect(agyParsed.messages[0]?.text).not.toContain('<USER_REQUEST>')
  })

  test('#5: loadEarlier detects inode replacement and shrinkage on local and remote Python readers', async () => {
    await withTempHome(async (homeDir) => {
      const rel = '.codex/sessions/2026/replace.jsonl'
      const abs = join(homeDir, rel)
      mkdirSync(join(homeDir, '.codex', 'sessions', '2026'), {
        recursive: true,
      })
      const original = `${[
        codexUser(`old-0-${'a'.repeat(400)}`),
        codexUser(`old-1-${'b'.repeat(400)}`),
        codexUser(`old-2-${'c'.repeat(400)}`),
      ].join('\n')}\n`
      const replaced = `${[
        codexUser(`new-0-${'x'.repeat(400)}`),
        codexUser(`new-1-${'y'.repeat(400)}`),
        codexUser(`new-2-${'z'.repeat(400)}`),
      ].join('\n')}\n`
      writeFileSync(abs, original, 'utf8')

      // Local inode replacement test.
      const localReader = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'rep-loc',
          path: abs,
          source: 'manual',
        },
        on: null,
        io: makeIO(homeDir),
        pageSize: 1,
        largeThresholdBytes: 1,
        byteWindowTargetBytes: 200,
      })
      const lOpen = await localReader.open()
      expect(lOpen.messages[0]?.text.startsWith('old-2-')).toBe(true)
      const tmp = join(homeDir, '.codex', 'sessions', '2026', 'tmp.jsonl')
      writeFileSync(tmp, replaced, 'utf8')
      renameSync(tmp, abs)
      const lAfter = await localReader.loadEarlier()
      expect(lAfter.messages.some((m) => m.text.startsWith('old-'))).toBe(false)
      expect(lAfter.messages.some((m) => m.text.startsWith('new-2-'))).toBe(
        true,
      )

      // Remote Python inode replacement test.
      const remoteReader = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'rep-rem',
          path: rel,
          source: 'label',
        },
        on: 'box',
        io: makeIO(homeDir, {
          async readLines() {
            throw new Error('file is over 64 MB')
          },
          async exec({ argv }) {
            return await runRealCommand(homeDir, argv)
          },
        }),
        pageSize: 1,
        byteWindowTargetBytes: 200,
      })
      const rOpen = await remoteReader.open()
      expect(rOpen.messages[0]?.text.startsWith('new-2-')).toBe(true)
      const tmp2 = join(homeDir, '.codex', 'sessions', '2026', 'tmp2.jsonl')
      writeFileSync(tmp2, original, 'utf8')
      renameSync(tmp2, abs)
      const rAfter = await remoteReader.loadEarlier()
      expect(rAfter.messages.some((m) => m.text.startsWith('new-'))).toBe(false)
      expect(rAfter.messages.some((m) => m.text.startsWith('old-2-'))).toBe(
        true,
      )
    })
  }, 15_000)

  test('hardening: local is-over-64MB switches to byte mode, error sanitizer masks vela-byte-win, and missing file does not trigger POSIX fallback', async () => {
    expect(sanitizeTranscriptError(new Error('vela-byte-win failed'))).toBe(
      LARGE_TRANSCRIPT_UNREADABLE_MESSAGE,
    )
    expect(sanitizeTranscriptError(new Error('vela_byte_win failed'))).toBe(
      LARGE_TRANSCRIPT_UNREADABLE_MESSAGE,
    )

    await withTempHome(async (homeDir) => {
      const dir = join(homeDir, '.codex', 'sessions', '2026')
      mkdirSync(dir, { recursive: true })
      const file = join(dir, 'local-64m.jsonl')
      writeFileSync(file, `${codexUser('local-fallback-ok')}\n`, 'utf8')
      const localReader = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'loc64',
          path: file,
          source: 'manual',
        },
        on: null,
        io: makeIO(homeDir, {
          async readLines() {
            throw new Error('local file is over 64 MB')
          },
        }),
      })
      const res = await localReader.open()
      expect(res.messages.map((m) => m.text)).toEqual(['local-fallback-ok'])

      const calls: string[] = []
      const missingRemote = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'miss',
          path: '.codex/sessions/2026/missing.jsonl',
          source: 'label',
        },
        on: 'box',
        io: makeIO(homeDir, {
          async readLines() {
            throw new Error('file is over 64 MB')
          },
          async exec({ argv }) {
            calls.push(argv[0]!)
            return {
              code: 11,
              stdout: '',
              stderr: 'No such file or directory',
            }
          },
        }),
      })
      const missRes = await missingRemote.open()
      expect(missRes.messages).toEqual([])
      expect(calls).toEqual(['python3'])
    })
  })

  test('round-2 #1 & #2: POSIX oversize forward tail stays stable across 4096-byte boundary and backward keeps full head', async () => {
    await withTempHome(async (homeDir) => {
      const rel = '.codex/sessions/2026/posix-r2.jsonl'
      const abs = join(homeDir, rel)
      mkdirSync(join(homeDir, '.codex', 'sessions', '2026'), {
        recursive: true,
      })
      const seed = `${codexUser('seed-msg')}\n${JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-24T00:00:01Z',
        payload: {
          type: 'custom_tool_call',
          call_id: 'c_r2_back',
          name: 'sh',
          input: '',
        },
      })}\n`
      writeFileSync(abs, seed, 'utf8')
      const makeReader = () =>
        createTranscriptTailReader({
          binding: {
            kind: 'file',
            engine: 'codex',
            sessionId: 'r2',
            path: rel,
            source: 'label',
          },
          on: 'minimal',
          io: makeIO(homeDir, {
            async readLines() {
              throw new Error('file is over 64 MB')
            },
            async exec({ argv }) {
              return argv[0] === 'python3'
                ? { code: 127, stdout: '', stderr: 'python3: not found' }
                : await runRealCommand(homeDir, argv)
            },
          }),
        })
      const fwdReader = makeReader()
      await fwdReader.open()
      // Exact 4 MiB + 100 bytes puts '\n' inside first 4095 bytes of chunk i >= 1.
      const pad4m = 'F'.repeat(4 * 1024 * 1024 + 100)
      appendFileSync(
        abs,
        `${JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-24T00:00:02Z',
          payload: {
            type: 'custom_tool_call_output',
            call_id: 'c_r2_back',
            output: `Script failed\n${pad4m}`,
          },
        })}\n`,
        'utf8',
      )
      const tail1 = await fwdReader.tail()
      const t1 = tail1.messages
        .flatMap((m) => m.tools ?? [])
        .find((t) => t.id === 'c_r2_back')
      expect(t1?.status).toBe('error')
      const tail2 = await fwdReader.tail()
      // Must NOT reset (same snapshot reference & bounds, no false fingerprint mismatch).
      expect(tail2).toBe(tail1)

      // Backward chunk boundary: preceding '\n' falls inside final 64 KiB of chunk i >= 1.
      const backRel = '.codex/sessions/2026/posix-r2-back.jsonl'
      const backAbs = join(homeDir, backRel)
      const hugeBack = JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-24T00:00:02Z',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'c_back_bnd',
          output: `Script failed\n${'B'.repeat(2 * 1024 * 1024 + 1024)}`,
        },
      })
      const suffix = `${codexUser('tail-marker')}\n`
      const padMid = `${codexUser(`m-${'M'.repeat(2 * 1024 * 1024 - suffix.length - 200)}`)}\n`
      writeFileSync(
        backAbs,
        `${JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-24T00:00:01Z',
          payload: {
            type: 'custom_tool_call',
            call_id: 'c_back_bnd',
            name: 'sh',
            input: '',
          },
        })}\n${hugeBack}\n${padMid}${suffix}`,
        'utf8',
      )
      const backReader = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'r2b',
          path: backRel,
          source: 'label',
        },
        on: 'minimal',
        io: makeIO(homeDir, {
          async readLines() {
            throw new Error('file is over 64 MB')
          },
          async exec({ argv }) {
            return argv[0] === 'python3'
              ? { code: 127, stdout: '', stderr: 'python3: not found' }
              : await runRealCommand(homeDir, argv)
          },
        }),
      })
      let cur = await backReader.open()
      for (let i = 0; i < 6 && cur.hasEarlier; i++)
        cur = await backReader.loadEarlier()
      const backTool = cur.messages
        .flatMap((m) => m.tools ?? [])
        .find((t) => t.id === 'c_back_bnd')
      expect(backTool?.status).toBe('error')
      expect(backTool?.output).toContain(LARGE_OUTPUT_PLACEHOLDER)
    })
  }, 15_000)

  test('round-2 #3 & #4: trailing is_error/isError and oversized assistant tool_use/toolCall survive salvage', () => {
    // #3 Claude trailing "is_error": true after oversized content.
    const cResHead = Buffer.from(
      `{"type":"user","uuid":"u_e","parentUuid":"a_e","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu_e","content":"${'C'.repeat(200)}`,
      'utf8',
    )
    const cResTail = Buffer.from('","is_error":true}]}}', 'utf8')
    const cResLine = salvageTruncatedOversizedLine(cResHead, cResTail, 'claude')
    // #4 Claude 9 MiB assistant Write tool_use followed by its tool_result.
    const cCallHead = Buffer.from(
      `{"type":"assistant","uuid":"a_e","parentUuid":null,"message":{"id":"msg_e","role":"assistant","content":[{"type":"tool_use","id":"tu_e","name":"Write","input":{"content":"${'W'.repeat(200)}`,
      'utf8',
    )
    const cCallLine = salvageTruncatedOversizedLine(
      cCallHead,
      Buffer.from('"}}]}}', 'utf8'),
      'claude',
    )
    const claudeParsed = parseClaudeTranscript(
      [
        { lineNumber: 1, text: cCallLine },
        { lineNumber: 2, text: cResLine },
      ],
      's',
    )
    const cTool = claudeParsed.messages[0]?.tools?.[0]
    expect(cTool?.id).toBe('tu_e')
    expect(cTool?.name).toBe('Write')
    expect(cTool?.status).toBe('error')
    expect(cTool?.output).toContain(LARGE_OUTPUT_PLACEHOLDER)

    // #3 Pi trailing "isError": true + #4 Pi oversized assistant toolCall.
    const pCallHead = Buffer.from(
      `{"type":"message","id":"p_a","message":{"role":"assistant","content":[{"type":"toolCall","id":"pt_e","name":"write","arguments":{"content":"${'P'.repeat(200)}`,
      'utf8',
    )
    const pCallLine = salvageTruncatedOversizedLine(
      pCallHead,
      Buffer.from('"}}]}}', 'utf8'),
      'pi',
    )
    const pResHead = Buffer.from(
      `{"type":"message","id":"p_r","parentId":"p_a","message":{"role":"toolResult","toolCallId":"pt_e","content":[{"type":"text","text":"${'R'.repeat(200)}`,
      'utf8',
    )
    const pResTail = Buffer.from('"}],"isError": true}}', 'utf8')
    const pResLine = salvageTruncatedOversizedLine(pResHead, pResTail, 'pi')
    const piParsed = parsePiTranscript(
      [
        { lineNumber: 1, text: pCallLine },
        { lineNumber: 2, text: pResLine },
      ],
      's',
    )
    const pTool = piParsed.messages[0]?.tools?.[0]
    expect(pTool?.id).toBe('pt_e')
    expect(pTool?.name).toBe('write')
    expect(pTool?.status).toBe('error')
    expect(pTool?.output).toContain(LARGE_OUTPUT_PLACEHOLDER)

    // Claude missing top-level type consults message.role === 'assistant'.
    const cRoleOnly = JSON.parse(
      salvageTruncatedOversizedLine(
        Buffer.from(
          '{"uuid":"u_role","message":{"role":"assistant","content":"hi',
          'utf8',
        ),
        Buffer.from('"}}', 'utf8'),
        'claude',
      ),
    ) as Record<string, unknown>
    expect(cRoleOnly.type).toBe('assistant')
  })

  test('round-3 Codex P2: Agy PLANNER_RESPONSE compacts/salvages oversized tool_calls while retaining id/name pairing with GENERIC', () => {
    const rawPlanner = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      step_index: 10,
      model: 'gemini-2.5-pro',
      created_at: '2026-12-24T00:00:01Z',
      content: 'Writing the file.',
      tool_calls: [
        {
          id: 'agy_call_1',
          name: 'write_file',
          args: { path: '/tmp/big.txt', content: 'A'.repeat(3 * 1024 * 1024) },
        },
      ],
    })
    const generic = JSON.stringify({
      type: 'GENERIC',
      status: 'DONE',
      step_index: 11,
      tool_call_id: 'agy_call_1',
      created_at: '2026-12-24T00:00:02Z',
      content: 'Wrote 3 MiB.',
    })
    const compacted = compactOversizedLine(rawPlanner, 'agy')
    const parsedCompact = parseAgyTranscript(
      [
        { lineNumber: 1, text: compacted },
        { lineNumber: 2, text: generic },
      ],
      'agy-s',
    )
    expect(parsedCompact.messages).toHaveLength(1)
    expect(parsedCompact.messages[0]?.tools?.[0]?.id).toBe('agy_call_1')
    expect(parsedCompact.messages[0]?.tools?.[0]?.name).toBe('write_file')
    expect(parsedCompact.messages[0]?.tools?.[0]?.status).toBe('done')
    expect(parsedCompact.messages[0]?.tools?.[0]?.output).toBe('Wrote 3 MiB.')

    // Hard-cap salvage (> 4 MiB) also preserves PLANNER_RESPONSE.tool_calls id/name.
    const salvaged = salvageTruncatedOversizedLine(
      Buffer.from(rawPlanner.slice(0, 65_536), 'utf8'),
      Buffer.from(rawPlanner.slice(-4_096), 'utf8'),
      'agy',
    )
    const parsedSalvage = parseAgyTranscript(
      [
        { lineNumber: 1, text: salvaged },
        { lineNumber: 2, text: generic },
      ],
      'agy-s',
    )
    expect(parsedSalvage.messages).toHaveLength(1)
    expect(parsedSalvage.messages[0]?.tools?.[0]?.id).toBe('agy_call_1')
    expect(parsedSalvage.messages[0]?.tools?.[0]?.name).toBe('write_file')
    expect(parsedSalvage.messages[0]?.tools?.[0]?.status).toBe('done')
    expect(parsedSalvage.messages[0]?.tools?.[0]?.output).toBe('Wrote 3 MiB.')
  })

  test('round-4 Codex P2: batched Claude user record preserves all tool_result statuses and short sibling output', () => {
    const assistant = JSON.stringify({
      type: 'assistant',
      uuid: 'a_batch',
      parentUuid: null,
      message: {
        id: 'msg_batch',
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu_1', name: 'Read', input: { p: 'ok' } },
          { type: 'tool_use', id: 'tu_2', name: 'Bash', input: { c: 'boom' } },
        ],
      },
    })
    const batchHead = Buffer.from(
      `{"type":"user","uuid":"u_batch","parentUuid":"a_batch","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu_1","content":"short ok"},{"type":"tool_result","tool_use_id":"tu_2","content":"${'E'.repeat(200)}`,
      'utf8',
    )
    const batchTail = Buffer.from('","is_error": true}]}}', 'utf8')
    const salvaged = salvageTruncatedOversizedLine(
      batchHead,
      batchTail,
      'claude',
    )
    const parsed = parseClaudeTranscript(
      [
        { lineNumber: 1, text: assistant },
        { lineNumber: 2, text: salvaged },
      ],
      'claude-batch',
    )
    const tools = parsed.messages[0]?.tools ?? []
    expect(tools).toHaveLength(2)
    expect(tools[0]?.id).toBe('tu_1')
    expect(tools[0]?.status).toBe('done')
    expect(tools[0]?.output).toBe('short ok')
    expect(tools[1]?.id).toBe('tu_2')
    expect(tools[1]?.status).toBe('error')
    expect(tools[1]?.output).toContain(LARGE_OUTPUT_PLACEHOLDER)
  })

  test('round-5 Codex P2: preserves Pi compaction, branch_summary, custom, and Claude system chain links on oversize salvage/compaction', () => {
    const piMsg1 = JSON.stringify({
      type: 'message',
      id: 'p_m1',
      timestamp: '2026-12-24T00:00:01Z',
      message: { role: 'user', content: 'pi-before-compaction' },
    })
    const piMsg2 = JSON.stringify({
      type: 'message',
      id: 'p_m2',
      parentId: 'p_cmp',
      timestamp: '2026-12-24T00:00:03Z',
      message: { role: 'user', content: 'pi-after-compaction' },
    })
    const piCompactRaw = JSON.stringify({
      type: 'compaction',
      details: { huge: 'D'.repeat(200_000) },
      summary: 'S'.repeat(3 * 1024 * 1024),
      id: 'p_cmp',
      parentId: 'p_m1',
      firstKeptEntryId: 'p_m1',
      timestamp: '2026-12-24T00:00:02Z',
    })
    const piSalvagedCmp = salvageTruncatedOversizedLine(
      Buffer.from(piCompactRaw.slice(0, 65_536), 'utf8'),
      Buffer.from(piCompactRaw.slice(-4_096), 'utf8'),
      'pi',
    )
    const piCompactHeadFirstRaw = JSON.stringify({
      type: 'compaction',
      id: 'p_cmp',
      parentId: 'p_m1',
      firstKeptEntryId: 'p_m1',
      timestamp: '2026-12-24T00:00:02Z',
      summary: 'S'.repeat(3 * 1024 * 1024),
      details: { huge: 'D'.repeat(200_000) },
    })
    const piSalvagedCmpHead = salvageTruncatedOversizedLine(
      Buffer.from(piCompactHeadFirstRaw.slice(0, 65_536), 'utf8'),
      Buffer.from(piCompactHeadFirstRaw.slice(-4_096), 'utf8'),
      'pi',
    )
    const piCompactOut = compactOversizedLine(piCompactRaw, 'pi')
    for (const cmpLine of [piSalvagedCmp, piSalvagedCmpHead, piCompactOut]) {
      const parsed = parsePiTranscript(
        [
          { lineNumber: 1, text: piMsg1 },
          { lineNumber: 2, text: cmpLine },
          { lineNumber: 3, text: piMsg2 },
        ],
        'pi-cmp-s',
      )
      expect(parsed.messages.map((m) => m.role)).toEqual([
        'user',
        'system',
        'user',
      ])
      expect(parsed.messages[0]?.text).toBe('pi-before-compaction')
      expect(parsed.messages[1]?.text).toContain(LARGE_OUTPUT_PLACEHOLDER)
      expect(parsed.messages[2]?.text).toBe('pi-after-compaction')
      expect(JSON.parse(cmpLine).firstKeptEntryId).toBe('p_m1')
    }

    // Pi branch_summary and custom entries keep id/parentId without emitting bogus messages.
    const branchSumLine = salvageTruncatedOversizedLine(
      Buffer.from(
        `{"type":"branch_summary","summary":"${'B'.repeat(400)}`,
        'utf8',
      ),
      Buffer.from(
        '","id":"p_bs","parentId":"p_m1","timestamp":"2026-12-24T00:00:02Z"}',
        'utf8',
      ),
      'pi',
    )
    const customLine = salvageTruncatedOversizedLine(
      Buffer.from(`{"type":"custom","data":"${'C'.repeat(400)}`, 'utf8'),
      Buffer.from('","id":"p_cu","parentId":"p_bs"}', 'utf8'),
      'pi',
    )
    const piAfterChain = JSON.stringify({
      type: 'message',
      id: 'p_end',
      parentId: 'p_cu',
      message: { role: 'user', content: 'pi-chain-tail' },
    })
    const piChainParsed = parsePiTranscript(
      [
        { lineNumber: 1, text: piMsg1 },
        { lineNumber: 2, text: branchSumLine },
        { lineNumber: 3, text: customLine },
        { lineNumber: 4, text: piAfterChain },
      ],
      'pi-chain-s',
    )
    expect(piChainParsed.messages.map((m) => m.text)).toEqual([
      'pi-before-compaction',
      'pi-chain-tail',
    ])

    // Claude oversized system entry preserves uuid/parentUuid without fabricating a message.
    const claudeSys = salvageTruncatedOversizedLine(
      Buffer.from(
        `{"type":"system","uuid":"c_sys","parentUuid":"c_u1","data":"${'Z'.repeat(400)}`,
        'utf8',
      ),
      Buffer.from('"}', 'utf8'),
      'claude',
    )
    expect(JSON.parse(claudeSys).message).toBeUndefined()
    const claudeParsed = parseClaudeTranscript(
      [
        {
          lineNumber: 1,
          text: JSON.stringify({
            type: 'user',
            uuid: 'c_u1',
            parentUuid: null,
            message: { role: 'user', content: 'claude-before-sys' },
          }),
        },
        { lineNumber: 2, text: claudeSys },
        {
          lineNumber: 3,
          text: JSON.stringify({
            type: 'assistant',
            uuid: 'c_a2',
            parentUuid: 'c_sys',
            message: {
              id: 'm_c2',
              role: 'assistant',
              content: [{ type: 'text', text: 'claude-after-sys' }],
            },
          }),
        },
      ],
      'claude-sys-s',
    )
    expect(claudeParsed.messages.map((m) => m.text)).toEqual([
      'claude-before-sys',
      'claude-after-sys',
    ])
  })

  test('round-6 Codex P2: copySmallFields preserves Agy top-level usage tokens and sheds huge Codex sibling blobs', () => {
    const rawAgy = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      step_index: 20,
      model: 'gemini-3-pro',
      created_at: '2026-12-24T00:00:01Z',
      input_tokens: 100_000,
      cache_read_tokens: 234_461,
      output_tokens: 1_200,
      content: 'Applying edit.',
      tool_calls: [
        {
          id: 'agy_u1',
          name: 'write_file',
          args: { path: '/tmp/u.txt', content: 'A'.repeat(3 * 1024 * 1024) },
        },
      ],
    })
    const expectedAgy = parseAgyTranscript(
      [{ lineNumber: 1, text: rawAgy }],
      'agy-u',
    )
    const compactedAgy = compactOversizedLine(rawAgy, 'agy')
    const actualAgy = parseAgyTranscript(
      [{ lineNumber: 1, text: compactedAgy }],
      'agy-u',
    )
    expect(expectedAgy.contextUsage?.usedTokens).toBe(334_461)
    expect(actualAgy.contextUsage?.usedTokens).toBe(334_461)
    expect(actualAgy.messages[0]?.tools?.[0]?.id).toBe('agy_u1')
    expect(actualAgy.messages[0]?.tools?.[0]?.name).toBe('write_file')

    // Codex response_item with 3 MiB encrypted_content and images sibling blobs sheds them < 100 KiB.
    const rawCodex = JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-24T00:00:05Z',
      payload: {
        type: 'message',
        role: 'assistant',
        phase: 'final_answer',
        encrypted_content: 'X'.repeat(3 * 1024 * 1024),
        images: [{ url: `data:image/png;base64,${'I'.repeat(500_000)}` }],
        content: [{ type: 'output_text', text: 'codex-kept' }],
      },
    })
    const compactedCodex = compactOversizedLine(rawCodex, 'codex')
    expect(compactedCodex.length).toBeLessThan(100 * 1024)
    const codexRec = JSON.parse(compactedCodex) as {
      type: string
      timestamp: string
      payload: {
        role: string
        phase: string
        encrypted_content?: string
        images?: unknown
      }
    }
    expect(codexRec.type).toBe('response_item')
    expect(codexRec.timestamp).toBe('2026-12-24T00:00:05Z')
    expect(codexRec.payload.role).toBe('assistant')
    expect(codexRec.payload.phase).toBe('final_answer')
    expect(codexRec.payload.encrypted_content).toBeUndefined()
    expect(codexRec.payload.images).toBeUndefined()
  })

  test('round-7 Codex P2: rejects truncated POSIX/Python exec responses and short base64 bodies, and matches codexCallFailed success precedence', async () => {
    // 1a. POSIX exec returning exitCode 0 + truncated: true retries smaller untruncated window without losing skipped records.
    await withTempHome(async (homeDir) => {
      const rel = '.codex/sessions/2026/trunc.jsonl'
      const abs = join(homeDir, rel)
      mkdirSync(join(homeDir, '.codex', 'sessions', '2026'), {
        recursive: true,
      })
      const body = `${Array.from({ length: 40 }, (_, i) => codexUser(`msg-${i}-${'x'.repeat(20_000)}`)).join('\n')}\n`
      writeFileSync(abs, body, 'utf8')
      const requestedMaxBytes: number[] = []
      const reader = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'trunc-retry',
          path: rel,
          source: 'label',
        },
        on: 'minimal',
        io: makeIO(homeDir, {
          async readLines() {
            throw new Error('file is over 64 MB')
          },
          async exec({ argv }) {
            if (argv[0] === 'python3') {
              return { code: 127, stdout: '', stderr: 'python3: not found' }
            }
            const maxBytes = Number.parseInt(argv[8]!, 10)
            requestedMaxBytes.push(maxBytes)
            const real = await runRealCommand(homeDir, argv)
            if (maxBytes > 512 * 1024) {
              // Simulate truncated stdout on larger window with exitCode 0.
              return {
                code: 0,
                stdout: real.stdout.slice(0, 128),
                stderr: '',
                truncated: true,
              }
            }
            return real
          },
        }),
        byteWindowTargetBytes: 2 * 1024 * 1024,
      })
      const opened = await reader.open()
      expect(requestedMaxBytes).toEqual([
        2 * 1024 * 1024,
        1024 * 1024,
        512 * 1024,
      ])
      expect(opened.messages.some((m) => m.text.startsWith('msg-39-'))).toBe(
        true,
      )
      expect(opened.hasEarlier).toBe(true)

      // 1b. Unmarked short base64 body (buf.length !== sliceEnd - sliceStart) fails cleanly instead of committing partial data.
      const shortReader = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'short-body',
          path: rel,
          source: 'label',
        },
        on: 'minimal',
        io: makeIO(homeDir, {
          async readLines() {
            throw new Error('file is over 64 MB')
          },
          async exec({ argv }) {
            if (argv[0] === 'python3') {
              return { code: 127, stdout: '', stderr: 'python3: not found' }
            }
            const real = await runRealCommand(homeDir, argv)
            const nl = real.stdout.indexOf('\n')
            return {
              code: 0,
              stdout: `${real.stdout.slice(0, nl + 1)}${Buffer.from('{"a":1}\n').toString('base64')}`,
              stderr: '',
            }
          },
        }),
      })
      await expect(shortReader.open()).rejects.toThrow(
        LARGE_TRANSCRIPT_UNREADABLE_MESSAGE,
      )

      // 1c. Python exec returning truncated: true fails cleanly.
      const pyTruncReader = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'py-trunc',
          path: rel,
          source: 'label',
        },
        on: 'box',
        io: makeIO(homeDir, {
          async readLines() {
            throw new Error('file is over 64 MB')
          },
          async exec() {
            return { code: 0, stdout: '{}', stderr: '', truncated: true }
          },
        }),
      })
      await expect(pyTruncReader.open()).rejects.toThrow(
        LARGE_TRANSCRIPT_UNREADABLE_MESSAGE,
      )
    })

    // 2. Codex Script completed takes precedence over later Script failed inside logs.
    const okCall = JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'custom_tool_call',
        call_id: 'c_ok',
        name: 'sh',
        input: '',
      },
    })
    const okOutput = JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'custom_tool_call_output',
        call_id: 'c_ok',
        output: `Script completed\nlog: Script failed previously\n${'O'.repeat(3 * 1024 * 1024)}`,
      },
    })
    for (const outLine of [
      compactOversizedLine(okOutput, 'codex'),
      salvageTruncatedOversizedLine(
        Buffer.from(okOutput.slice(0, 4000), 'utf8'),
        Buffer.from(okOutput.slice(-256), 'utf8'),
        'codex',
      ),
    ]) {
      const parsed = parseCodexTranscript(
        [
          { lineNumber: 1, text: okCall },
          { lineNumber: 2, text: outLine },
        ],
        'cx-ok',
      )
      expect(parsed.messages[0]?.tools?.[0]?.status).toBe('done')
    }

    const failOutput = JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'custom_tool_call_output',
        call_id: 'c_ok',
        output: `Script failed\nExit code: 1\n${'F'.repeat(3 * 1024 * 1024)}`,
      },
    })
    for (const outLine of [
      compactOversizedLine(failOutput, 'codex'),
      salvageTruncatedOversizedLine(
        Buffer.from(failOutput.slice(0, 4000), 'utf8'),
        Buffer.from(failOutput.slice(-256), 'utf8'),
        'codex',
      ),
    ]) {
      const parsed = parseCodexTranscript(
        [
          { lineNumber: 1, text: okCall },
          { lineNumber: 2, text: outLine },
        ],
        'cx-fail',
      )
      expect(parsed.messages[0]?.tools?.[0]?.status).toBe('error')
    }
  }, 15_000)

  test('round-8 Codex P2: POSIX tail_open fetches full 4096-byte fingerprint when incomplete trailing line pushes windowEndByte near sliceStart', async () => {
    await withTempHome(async (homeDir) => {
      const rel = '.codex/sessions/2026/posix-short-fp.jsonl'
      const abs = join(homeDir, rel)
      mkdirSync(join(homeDir, '.codex', 'sessions', '2026'), {
        recursive: true,
      })
      const earlier = Array.from({ length: 12 }, (_, i) =>
        codexUser(`earlier-${i}-${'e'.repeat(600)}`),
      ).join('\n')
      const recent1 = codexUser('recent-one')
      const recent2 = codexUser('recent-two')
      // ~2 MiB incomplete trailing line (no '\n') leaves usable.length < 4096 inside the 2 MiB tail window.
      const incomplete = `{"type":"event_msg","payload":{"type":"user_message","message":"${'I'.repeat(2 * 1024 * 1024 - 300)}`
      writeFileSync(
        abs,
        `${earlier}\n${recent1}\n${recent2}\n${incomplete}`,
        'utf8',
      )

      const reader = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'posix-short-fp',
          path: rel,
          source: 'label',
        },
        on: 'minimal',
        io: makeIO(homeDir, {
          async readLines() {
            throw new Error('file is over 64 MB')
          },
          async exec({ argv }) {
            return argv[0] === 'python3'
              ? { code: 127, stdout: '', stderr: 'python3: not found' }
              : await runRealCommand(homeDir, argv)
          },
        }),
        byteWindowTargetBytes: 2 * 1024 * 1024,
      })

      const opened = await reader.open()
      expect(opened.messages.map((m) => m.text)).toEqual([
        'recent-one',
        'recent-two',
      ])
      expect(opened.hasEarlier).toBe(true)

      const loaded = await reader.loadEarlier()
      expect(
        loaded.messages.some((m) => m.text.startsWith('earlier-11-')),
      ).toBe(true)
      // Unchanged tail() must NOT detect a false fingerprint mismatch or drop earlier history.
      const tailed = await reader.tail()
      expect(tailed).toBe(loaded)
    })
  }, 15_000)

  test('round-9 Codex P2: hard-cap salvage preserves model, provider, and usage across Pi, Claude, and Agy (head & tail)', () => {
    // 1. Pi assistant 9 MiB write toolCall — head & tail metadata placements.
    const piHeadMeta = salvageTruncatedOversizedLine(
      Buffer.from(
        `{"type":"message","id":"p_h","message":{"role":"assistant","provider":"anthropic","model":"claude-sonnet-4","usage":{"input":10000,"cacheRead":2445,"contextWindow":200000},"content":[{"type":"toolCall","id":"pt_h","name":"write","arguments":{"content":"${'W'.repeat(200)}`,
        'utf8',
      ),
      Buffer.from('"}}]}}', 'utf8'),
      'pi',
    )
    const piTailMeta = salvageTruncatedOversizedLine(
      Buffer.from(
        `{"type":"message","id":"p_t","message":{"role":"assistant","content":[{"type":"toolCall","id":"pt_t","name":"write","arguments":{"content":"${'W'.repeat(200)}`,
        'utf8',
      ),
      Buffer.from(
        '"}}],"provider":"anthropic","model":"claude-sonnet-4","usage":{"input":10000,"cacheRead":2445,"contextWindow":200000}}}',
        'utf8',
      ),
      'pi',
    )
    for (const [line, callId] of [
      [piHeadMeta, 'pt_h'],
      [piTailMeta, 'pt_t'],
    ] as const) {
      const parsed = parsePiTranscript([{ lineNumber: 1, text: line }], 'pi-m')
      expect(parsed.model).toBe('anthropic/claude-sonnet-4')
      expect(parsed.contextUsage?.usedTokens).toBe(12_445)
      expect(parsed.messages[0]?.tools?.[0]?.id).toBe(callId)
      expect(parsed.messages[0]?.tools?.[0]?.name).toBe('write')
    }

    // 2. Claude assistant 9 MiB Write tool_use — head & tail metadata placements.
    const claudeHeadMeta = salvageTruncatedOversizedLine(
      Buffer.from(
        `{"type":"assistant","uuid":"c_h","parentUuid":null,"effort":"high","permissionMode":"default","message":{"id":"m_ch","role":"assistant","model":"claude-opus-4","usage":{"input_tokens":8000,"cache_read_input_tokens":4445},"content":[{"type":"tool_use","id":"ct_h","name":"Write","input":{"content":"${'C'.repeat(200)}`,
        'utf8',
      ),
      Buffer.from('"}}]}}', 'utf8'),
      'claude',
    )
    const claudeTailMeta = salvageTruncatedOversizedLine(
      Buffer.from(
        `{"type":"assistant","uuid":"c_t","parentUuid":null,"message":{"id":"m_ct","role":"assistant","content":[{"type":"tool_use","id":"ct_t","name":"Write","input":{"content":"${'C'.repeat(200)}`,
        'utf8',
      ),
      Buffer.from(
        '"}}],"model":"claude-opus-4","usage":{"input_tokens":8000,"cache_read_input_tokens":4445}},"effort":"high","permissionMode":"default"}',
        'utf8',
      ),
      'claude',
    )
    for (const [line, callId] of [
      [claudeHeadMeta, 'ct_h'],
      [claudeTailMeta, 'ct_t'],
    ] as const) {
      const parsed = parseClaudeTranscript(
        [{ lineNumber: 1, text: line }],
        'cl-m',
      )
      expect(parsed.model).toBe('claude-opus-4')
      expect(parsed.effort).toBe('high')
      expect(parsed.permissionMode).toBe('default')
      expect(parsed.contextUsage?.usedTokens).toBe(12_445)
      expect(parsed.messages[0]?.tools?.[0]?.id).toBe(callId)
      expect(parsed.messages[0]?.tools?.[0]?.name).toBe('Write')
    }

    // 3. Agy 9 MiB PLANNER_RESPONSE — head & tail token counters + model.
    const agyHeadMeta = salvageTruncatedOversizedLine(
      Buffer.from(
        `{"type":"PLANNER_RESPONSE","status":"DONE","step_index":3,"model":"gemini-3-pro","input_tokens":10000,"cache_read_tokens":2445,"tool_calls":[{"id":"at_h","name":"write_file","args":{"content":"${'A'.repeat(200)}`,
        'utf8',
      ),
      Buffer.from('"}}]}', 'utf8'),
      'agy',
    )
    const agyTailMeta = salvageTruncatedOversizedLine(
      Buffer.from(
        `{"type":"PLANNER_RESPONSE","status":"DONE","step_index":4,"tool_calls":[{"id":"at_t","name":"write_file","args":{"content":"${'A'.repeat(200)}`,
        'utf8',
      ),
      Buffer.from(
        '"}}],"model":"gemini-3-pro","input_tokens":10000,"cache_read_tokens":2445}',
        'utf8',
      ),
      'agy',
    )
    for (const [line, callId] of [
      [agyHeadMeta, 'at_h'],
      [agyTailMeta, 'at_t'],
    ] as const) {
      const parsed = parseAgyTranscript([{ lineNumber: 1, text: line }], 'ag-m')
      expect(parsed.model).toBe('gemini-3-pro')
      expect(parsed.contextUsage?.usedTokens).toBe(12_445)
      expect(parsed.messages[0]?.tools?.[0]?.id).toBe(callId)
      expect(parsed.messages[0]?.tools?.[0]?.name).toBe('write_file')
    }
  })

  test('round-10 Codex P2: POSIX fallback salvages oversized lines across 512 KiB chunks after truncated window reduction', async () => {
    await withTempHome(async (homeDir) => {
      const rel = '.codex/sessions/2026/posix-trunc-oversize.jsonl'
      const abs = join(homeDir, rel)
      mkdirSync(join(homeDir, '.codex', 'sessions', '2026'), {
        recursive: true,
      })
      const callBack = JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-24T00:00:01Z',
        payload: {
          type: 'custom_tool_call',
          call_id: 'c_r10_back',
          name: 'sh',
          input: 'run-back',
        },
      })
      const giantBack = JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-24T00:00:02Z',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'c_r10_back',
          output: `Script failed\n${'X'.repeat(1.5 * 1024 * 1024)}`,
        },
      })
      writeFileSync(
        abs,
        `${[codexUser('earlier-before-15mb'), callBack, giantBack].join('\n')}\n`,
        'utf8',
      )

      const maxStdoutBytes = 1024 * 1024
      const requestedMaxBytes: number[] = []
      const makeCappedReader = (sessionId: string) =>
        createTranscriptTailReader({
          binding: {
            kind: 'file',
            engine: 'codex',
            sessionId,
            path: rel,
            source: 'label',
          },
          on: 'minimal',
          io: makeIO(homeDir, {
            async readLines() {
              throw new Error('file is over 64 MB')
            },
            async exec({ argv }) {
              if (argv[0] === 'python3') {
                return { code: 127, stdout: '', stderr: 'python3: not found' }
              }
              const maxBytes = Number.parseInt(argv[8]!, 10)
              requestedMaxBytes.push(maxBytes)
              const real = await runRealCommand(homeDir, argv)
              if (Buffer.byteLength(real.stdout, 'utf8') > maxStdoutBytes) {
                return {
                  code: 0,
                  stdout: Buffer.from(real.stdout, 'utf8')
                    .subarray(0, maxStdoutBytes)
                    .toString('utf8'),
                  stderr: '',
                  truncated: true,
                }
              }
              return real
            },
          }),
          byteWindowTargetBytes: 2 * 1024 * 1024,
        })

      // 1. open() reduces 2 MiB -> 1 MiB -> 512 KiB, then salvages the 1.5 MiB record via 512 KiB chunks.
      const reader = makeCappedReader('posix-trunc-r10')
      const opened = await reader.open()
      expect(requestedMaxBytes.slice(0, 3)).toEqual([
        2 * 1024 * 1024,
        1024 * 1024,
        512 * 1024,
      ])
      expect(opened.hasEarlier).toBe(true)

      // 2. loadEarlier() crosses cleanly back to the earlier normal record and pairs the salvaged tool output.
      let cur = opened
      for (let i = 0; i < 4 && cur.hasEarlier; i++) {
        cur = await reader.loadEarlier()
      }
      expect(cur.hasEarlier).toBe(false)
      expect(cur.messages.some((m) => m.text === 'earlier-before-15mb')).toBe(
        true,
      )
      const backTool = cur.messages
        .flatMap((m) => m.tools ?? [])
        .find((t) => t.id === 'c_r10_back')
      expect(backTool?.status).toBe('error')
      expect(backTool?.output).toContain(LARGE_OUTPUT_PLACEHOLDER)

      // 3. tail() appends and salvages a new 1.5 MiB line across 512 KiB chunks under the same 1 MiB cap.
      const callFwd = JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-24T00:00:03Z',
        payload: {
          type: 'custom_tool_call',
          call_id: 'c_r10_fwd',
          name: 'sh',
          input: 'run-fwd',
        },
      })
      appendFileSync(abs, `${callFwd}\n`, 'utf8')
      await reader.tail()
      const giantFwd = JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-24T00:00:04Z',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'c_r10_fwd',
          output: `Script completed\n${'Y'.repeat(1.5 * 1024 * 1024)}`,
        },
      })
      appendFileSync(abs, `${giantFwd}\n`, 'utf8')
      const tailed = await reader.tail()
      const fwdTool = tailed.messages
        .flatMap((m) => m.tools ?? [])
        .find((t) => t.id === 'c_r10_fwd')
      expect(fwdTool?.status).toBe('done')
      expect(fwdTool?.output).toContain(LARGE_OUTPUT_PLACEHOLDER)

      // 4. Fresh reader opening after a trailing short record loads backward across both 1.5 MiB lines.
      appendFileSync(abs, `${codexUser('after-both-15mb')}\n`, 'utf8')
      const reader2 = makeCappedReader('posix-trunc-r10-back')
      let cur2 = await reader2.open()
      expect(cur2.messages.some((m) => m.text === 'after-both-15mb')).toBe(true)
      for (let i = 0; i < 8 && cur2.hasEarlier; i++) {
        cur2 = await reader2.loadEarlier()
      }
      expect(cur2.hasEarlier).toBe(false)
      expect(cur2.messages.some((m) => m.text === 'earlier-before-15mb')).toBe(
        true,
      )
      expect(
        cur2.messages
          .flatMap((m) => m.tools ?? [])
          .find((t) => t.id === 'c_r10_fwd')?.status,
      ).toBe('done')
      expect(
        cur2.messages
          .flatMap((m) => m.tools ?? [])
          .find((t) => t.id === 'c_r10_back')?.status,
      ).toBe('error')
    })
  }, 15_000)

  test('round-11 Codex P2: POSIX fallback honors pageSize on open, loadEarlier, and incremental tail', async () => {
    await withTempHome(async (homeDir) => {
      const rel = '.codex/sessions/2026/posix-pagesize.jsonl'
      const abs = join(homeDir, rel)
      mkdirSync(join(homeDir, '.codex', 'sessions', '2026'), {
        recursive: true,
      })
      const initial = Array.from({ length: 20 }, (_, i) =>
        codexUser(
          `msg-${i}`,
          `2026-12-24T00:00:${String(i).padStart(2, '0')}Z`,
        ),
      )
      writeFileSync(abs, `${initial.join('\n')}\n`, 'utf8')

      const reader = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'posix-ps',
          path: rel,
          source: 'label',
        },
        on: 'minimal',
        pageSize: 2,
        io: makeIO(homeDir, {
          async readLines() {
            throw new Error('file is over 64 MB')
          },
          async exec({ argv }) {
            return argv[0] === 'python3'
              ? { code: 127, stdout: '', stderr: 'python3: not found' }
              : await runRealCommand(homeDir, argv)
          },
        }),
      })

      // 1. open() returns only the trailing 2 records with hasEarlier: true.
      const opened = await reader.open()
      expect(opened.messages.map((m) => m.text)).toEqual(['msg-18', 'msg-19'])
      expect(opened.hasEarlier).toBe(true)

      // 2. loadEarlier() prepends only the previous 2 records.
      const earlier = await reader.loadEarlier()
      expect(earlier.messages.map((m) => m.text)).toEqual([
        'msg-16',
        'msg-17',
        'msg-18',
        'msg-19',
      ])
      expect(earlier.hasEarlier).toBe(true)

      // 3. Appending 5 records advances tail() by 2 records per poll with stable fingerprint until caught up.
      const appended = Array.from({ length: 5 }, (_, i) =>
        codexUser(
          `msg-${20 + i}`,
          `2026-12-24T00:01:${String(i).padStart(2, '0')}Z`,
        ),
      )
      appendFileSync(abs, `${appended.join('\n')}\n`, 'utf8')

      const tail1 = await reader.tail()
      expect(tail1.messages.map((m) => m.text)).toEqual([
        'msg-16',
        'msg-17',
        'msg-18',
        'msg-19',
        'msg-20',
        'msg-21',
      ])
      const tail2 = await reader.tail()
      expect(tail2.messages.map((m) => m.text)).toEqual([
        'msg-16',
        'msg-17',
        'msg-18',
        'msg-19',
        'msg-20',
        'msg-21',
        'msg-22',
        'msg-23',
      ])
      const tail3 = await reader.tail()
      expect(tail3.messages.map((m) => m.text)).toEqual([
        'msg-16',
        'msg-17',
        'msg-18',
        'msg-19',
        'msg-20',
        'msg-21',
        'msg-22',
        'msg-23',
        'msg-24',
      ])
      const tail4 = await reader.tail()
      expect(tail4).toBe(tail3)
    })
  }, 15_000)

  test('round-12 Codex P2: POSIX tail_open throws instead of returning empty history when 64 MiB scan exhausts before BOF', async () => {
    const fileSize65m = 65 * 1024 * 1024
    const fill4m = Buffer.alloc(4 * 1024 * 1024, 0x41)
    const makeMockReader = (fakeSize: number, sessionId: string) =>
      createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId,
          path: '.codex/sessions/2026/no-nl.jsonl',
          source: 'label',
        },
        on: 'minimal',
        io: makeIO('/tmp/unused-home', {
          async readLines() {
            throw new Error('file is over 64 MB')
          },
          async exec({ argv }) {
            if (argv[0] === 'python3') {
              return { code: 127, stdout: '', stderr: 'python3: not found' }
            }
            const mode = argv[6]
            const cursor = Number.parseInt(argv[7]!, 10)
            const maxBytes = Number.parseInt(argv[8]!, 10)
            const end =
              mode === 'tail_open'
                ? fakeSize
                : Math.min(fakeSize, cursor + maxBytes)
            const start =
              mode === 'tail_open' ? Math.max(0, end - maxBytes) : cursor
            const len = Math.max(0, end - start)
            const body =
              len > 0 ? fill4m.subarray(0, len).toString('base64') : ''
            return {
              code: 0,
              stdout: `VELA_BYTE_WIN:${fakeSize}:${start}:${end}:\n${body}`,
              stderr: '',
            }
          },
        }),
      })

    await expect(
      makeMockReader(fileSize65m, 'exhaust-65m').open(),
    ).rejects.toThrow(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
    // A genuinely newline-less file that reaches BOF (scanEnd === 0) still returns empty.
    const emptyRes = await makeMockReader(1024, 'no-nl-small').open()
    expect(emptyRes.messages).toEqual([])
  })

  test('round-13 Codex P2: POSIX skipOversizePosixBackward decodes short completed records verbatim instead of salvaging', async () => {
    await withTempHome(async (homeDir) => {
      const rel = '.codex/sessions/2026/posix-short-before-suffix.jsonl'
      const abs = join(homeDir, rel)
      mkdirSync(join(homeDir, '.codex', 'sessions', '2026'), {
        recursive: true,
      })
      const unfinishedSuffix = `{"type":"event_msg","payload":{"type":"user_message","message":"${'S'.repeat(5 * 1024 * 1024)}`
      writeFileSync(
        abs,
        `${codexUser('Keep my short prompt verbatim')}\n${unfinishedSuffix}`,
        'utf8',
      )

      const makePosixReader = (sessionId: string) =>
        createTranscriptTailReader({
          binding: {
            kind: 'file',
            engine: 'codex',
            sessionId,
            path: rel,
            source: 'label',
          },
          on: 'minimal',
          io: makeIO(homeDir, {
            async readLines() {
              throw new Error('file is over 64 MB')
            },
            async exec({ argv }) {
              return argv[0] === 'python3'
                ? { code: 127, stdout: '', stderr: 'python3: not found' }
                : await runRealCommand(homeDir, argv)
            },
          }),
        })

      const shortRes = await makePosixReader('r13-short').open()
      expect(shortRes.messages.map((m) => m.text)).toEqual([
        'Keep my short prompt verbatim',
      ])
      expect(
        shortRes.messages.some((m) =>
          m.text.includes(LARGE_OUTPUT_PLACEHOLDER),
        ),
      ).toBe(false)

      // A genuinely > 2 MiB completed record followed by a 5 MiB unfinished suffix still salvages.
      const giantCall = JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-24T00:00:01Z',
        payload: {
          type: 'custom_tool_call',
          call_id: 'c_r13_big',
          name: 'sh',
          input: 'run',
        },
      })
      const giantOut = JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-24T00:00:02Z',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'c_r13_big',
          output: `Script failed\n${'B'.repeat(2.2 * 1024 * 1024)}`,
        },
      })
      writeFileSync(
        abs,
        `${giantCall}\n${giantOut}\n${unfinishedSuffix}`,
        'utf8',
      )
      const bigReader = makePosixReader('r13-big')
      let bigRes = await bigReader.open()
      if (bigRes.hasEarlier) bigRes = await bigReader.loadEarlier()
      const bigTool = bigRes.messages
        .flatMap((m) => m.tools ?? [])
        .find((t) => t.id === 'c_r13_big')
      expect(bigTool?.status).toBe('error')
      expect(bigTool?.output).toContain(LARGE_OUTPUT_PLACEHOLDER)
    })
  }, 15_000)
})
