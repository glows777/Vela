import { describe, expect, test } from 'bun:test'
import {
  appendFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  FileSessionBinding,
  TranscriptExecResult,
  TranscriptIO,
} from '../src/main/herdr/parsers/types.ts'
import { extractSessionTitleForBinding } from '../src/main/herdr/session-title-extract.ts'
import { createSideChatFileReader } from '../src/main/herdr/side-chat-io.ts'
import {
  LARGE_TRANSCRIPT_UNREADABLE_MESSAGE,
  sanitizeTranscriptError,
} from '../src/main/herdr/transcript-byte-io.ts'
import { LARGE_OUTPUT_PLACEHOLDER } from '../src/main/herdr/transcript-byte-salvage.ts'
import { createTranscriptTailReader } from '../src/main/herdr/transcript-tail.ts'

function withTempHome(fn: (homeDir: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), 'vela-large-tx-'))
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

function makeCodexUser(text: string, ts: string): string {
  return JSON.stringify({
    type: 'event_msg',
    timestamp: ts,
    payload: { type: 'user_message', message: text },
  })
}

function makeCodexAssistant(text: string, ts: string): string {
  return JSON.stringify({
    type: 'response_item',
    timestamp: ts,
    payload: {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text }],
    },
  })
}

function makeCodexToolCall(callId: string, name: string, ts: string): string {
  return JSON.stringify({
    type: 'response_item',
    timestamp: ts,
    payload: {
      type: 'custom_tool_call',
      call_id: callId,
      name,
      input: '{"cmd":"cat huge"}',
    },
  })
}

function makeCodexToolOutput(
  callId: string,
  output: string | unknown[],
  ts: string,
): string {
  return JSON.stringify({
    type: 'response_item',
    timestamp: ts,
    payload: {
      type: 'custom_tool_call_output',
      call_id: callId,
      output,
      internal_chat_message_metadata_passthrough: { huge: true },
    },
  })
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

describe('large transcript byte-window paging (#1179)', () => {
  test('opens > 65 MiB local Codex file bypassing file.read, salvages 5 MiB and > 8 MiB tool outputs, pages backward with prefetch, tails, and resets on truncation/rewrite', async () => {
    await withTempHome(async (homeDir) => {
      const sessDir = join(homeDir, '.codex', 'sessions', '2026', '12', '24')
      mkdirSync(sessDir, { recursive: true })
      const filePath = join(sessDir, 'rollout-large.jsonl')

      const filler = 'x'.repeat(2048)
      const chunks: string[] = []
      // Pad past 64 MiB prefix with normal turns.
      let approxBytes = 0
      let idx = 0
      while (approxBytes < 54 * 1024 * 1024) {
        const line = `${makeCodexUser(`early-${idx} ${filler}`, '2026-12-24T00:00:00Z')}\n`
        chunks.push(line)
        approxBytes += line.length
        idx += 1
      }
      // Add a > 8 MiB failed custom_tool_call_output (tests head+tail salvage + failure prefix).
      chunks.push(
        `${makeCodexUser('trigger-8mb', '2026-12-24T00:10:00Z')}\n`,
        `${makeCodexToolCall('call_8m', 'shell', '2026-12-24T00:10:01Z')}\n`,
        `${makeCodexToolOutput(
          'call_8m',
          [
            {
              type: 'input_text',
              text: `Script failed\n${'E'.repeat(8.5 * 1024 * 1024)}`,
            },
          ],
          '2026-12-24T00:10:02Z',
        )}\n`,
      )
      // Add a 5 MiB custom_tool_call_output (tests compaction without dropping turn).
      chunks.push(
        `${makeCodexUser('trigger-5mb', '2026-12-24T00:20:00Z')}\n`,
        `${makeCodexToolCall('call_5m', 'shell', '2026-12-24T00:20:01Z')}\n`,
        `${makeCodexToolOutput(
          'call_5m',
          `Script completed\n${'O'.repeat(5 * 1024 * 1024)}`,
          '2026-12-24T00:20:02Z',
        )}\n`,
      )
      // Trailing recent turns plus an incomplete line lacking '\n'.
      chunks.push(
        `${makeCodexUser('latest-user-1', '2026-12-24T00:30:00Z')}\n`,
        `${makeCodexAssistant('latest-assistant-1', '2026-12-24T00:30:01Z')}\n`,
      )
      const incompleteTail = `${makeCodexUser('in-flight-line', '2026-12-24T00:31:00Z')}`
      writeFileSync(filePath, chunks.join('') + incompleteTail, 'utf8')

      let readLinesCalls = 0
      const binding: FileSessionBinding = {
        kind: 'file',
        engine: 'codex',
        sessionId: '01a278d3-29d8-7cc3-8ded-21eb236cda4e',
        path: filePath,
        source: 'manual',
      }
      const reader = createTranscriptTailReader({
        binding,
        on: null,
        io: makeIO(homeDir, {
          async readLines() {
            readLinesCalls += 1
            throw new Error('file.read must not be called for local > 64 MiB')
          },
        }),
        pageSize: 10,
      })

      const opened = await reader.open()
      expect(readLinesCalls).toBe(0)
      expect(opened.hasEarlier).toBe(true)
      expect(opened.messages.some((m) => m.text === 'latest-user-1')).toBe(true)
      expect(opened.messages.some((m) => m.text === 'latest-assistant-1')).toBe(
        true,
      )
      // Incomplete trailing line must be ignored until '\n' arrives.
      expect(opened.messages.some((m) => m.text === 'in-flight-line')).toBe(
        false,
      )
      const initialTotal = opened.totalLines
      const firstId = opened.messages[0]?.id

      // Finish the in-flight line and verify incremental tail appends cleanly.
      appendFileSync(filePath, '\n', 'utf8')
      const tailed = await reader.tail()
      expect(tailed.totalLines).toBeGreaterThan(initialTotal)
      expect(tailed.messages.some((m) => m.text === 'in-flight-line')).toBe(
        true,
      )
      expect(tailed.messages[0]?.id).toBe(firstId)

      // No-op tail returns cached snapshot without shifting cursors.
      const unchanged = await reader.tail()
      expect(unchanged).toBe(tailed)

      // Prefetch and loadEarlier walk backwards cleanly through 5 MiB and > 8 MiB lines.
      expect(reader.shouldPrefetchEarlier()).toBe(true)
      await reader.prefetchEarlier()
      const page1 = await reader.loadEarlier()
      expect(page1.firstLine).toBeLessThan(opened.firstLine)
      // Walk backward until we collect both giant tool outputs (calls + outputs).
      let cur = page1
      for (
        let i = 0;
        i < 10 &&
        !(
          cur.messages.some((m) =>
            m.tools?.some((t) => t.id === 'call_8m' && t.output),
          ) &&
          cur.messages.some((m) =>
            m.tools?.some((t) => t.id === 'call_5m' && t.output),
          )
        );
        i++
      ) {
        cur = await reader.loadEarlier()
      }
      const tool5m = cur.messages
        .flatMap((m) => m.tools ?? [])
        .find((t) => t.id === 'call_5m')
      expect(tool5m?.status).toBe('done')
      expect(tool5m?.output).toContain(LARGE_OUTPUT_PLACEHOLDER)

      const tool8m = cur.messages
        .flatMap((m) => m.tools ?? [])
        .find((t) => t.id === 'call_8m')
      expect(tool8m?.status).toBe('error')
      expect(tool8m?.output).toContain(LARGE_OUTPUT_PLACEHOLDER)

      // Truncating the file resets cleanly to the new small content.
      const replacement = `${makeCodexUser('after-truncate', '2026-12-24T01:00:00Z')}\n`
      truncateSync(filePath, 0)
      writeFileSync(filePath, replacement, 'utf8')
      const smallReader = createTranscriptTailReader({
        binding,
        on: null,
        io: makeIO(homeDir, {
          async readLines() {
            return { text: replacement, first: 1, last: 1, lines: 1 }
          },
        }),
        largeThresholdBytes: 10,
      })
      const afterReset = await smallReader.open()
      expect(afterReset.messages.map((m) => m.text)).toEqual(['after-truncate'])
      expect(afterReset.hasEarlier).toBe(false)

      // In-place rewrite (same size, changed bytes) triggers reset in tail().
      const rewritten = `${makeCodexUser('after-rewrites', '2026-12-24T01:00:00Z')}\n`
      expect(rewritten.length).toBe(replacement.length)
      writeFileSync(filePath, rewritten, 'utf8')
      const afterRewrite = await smallReader.tail()
      expect(afterRewrite.messages.map((m) => m.text)).toEqual([
        'after-rewrites',
      ])
    })
  }, 15_000)

  test('rejects symlinks, hardlinks, and paths outside allowed root', async () => {
    await withTempHome(async (homeDir) => {
      const sessDir = join(homeDir, '.codex', 'sessions', '2026')
      mkdirSync(sessDir, { recursive: true })
      const outside = join(homeDir, 'outside.jsonl')
      writeFileSync(
        outside,
        `${makeCodexUser('secret', '2026-12-24T00:00:00Z')}\n`,
        'utf8',
      )
      const symPath = join(sessDir, 'sym.jsonl')
      symlinkSync(outside, symPath)
      const hardPath = join(sessDir, 'hard.jsonl')
      linkSync(outside, hardPath)

      for (const badPath of [outside, symPath, hardPath]) {
        const reader = createTranscriptTailReader({
          binding: {
            kind: 'file',
            engine: 'codex',
            sessionId: 'bad',
            path: badPath,
            source: 'manual',
          },
          on: null,
          io: makeIO(homeDir),
          largeThresholdBytes: 1,
        })
        await expect(reader.open()).rejects.toThrow()
      }
    })
  })

  test('switches from line mode to byte mode when a local file grows past threshold', async () => {
    await withTempHome(async (homeDir) => {
      const sessDir = join(homeDir, '.codex', 'sessions', '2026')
      mkdirSync(sessDir, { recursive: true })
      const filePath = join(sessDir, 'growing.jsonl')
      const line1 = `${makeCodexUser('small-1', '2026-12-24T00:00:00Z')}\n`
      writeFileSync(filePath, line1, 'utf8')
      let readLinesCalls = 0
      const reader = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'grow',
          path: filePath,
          source: 'manual',
        },
        on: null,
        io: makeIO(homeDir, {
          async readLines() {
            readLinesCalls += 1
            return { text: line1, first: 1, last: 1, lines: 1 }
          },
        }),
        largeThresholdBytes: 512,
      })
      const first = await reader.open()
      expect(readLinesCalls).toBe(1)
      expect(reader.getIdMode()).toBe('line')
      expect(first.messages.map((m) => m.text)).toEqual(['small-1'])

      const bigLine = `${makeCodexUser(`big-${'z'.repeat(800)}`, '2026-12-24T00:01:00Z')}\n`
      appendFileSync(filePath, bigLine, 'utf8')
      const second = await reader.tail()
      expect(readLinesCalls).toBe(1)
      expect(reader.getIdMode()).toBe('byte')
      expect(second.messages.some((m) => m.text.startsWith('big-'))).toBe(true)
    })
  })

  test('preserves Claude/Pi branch links on > hard-cap lines and skips Agy transcript_full hydration in byte mode', async () => {
    await withTempHome(async (homeDir) => {
      // Claude: parentUuid chain stays intact across an oversized line.
      const claudeDir = join(homeDir, '.claude', 'projects', 'proj')
      mkdirSync(claudeDir, { recursive: true })
      const claudeFile = join(claudeDir, 'sess.jsonl')
      const u1 = JSON.stringify({
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        timestamp: '2026-12-24T00:00:00Z',
        message: { role: 'user', content: 'first-turn' },
      })
      const a1 = JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        timestamp: '2026-12-24T00:00:01Z',
        message: {
          id: 'msg_1',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu_1', name: 'Read', input: { p: 'x' } },
          ],
        },
      })
      const hugeResult = JSON.stringify({
        type: 'user',
        uuid: 'u2',
        parentUuid: 'a1',
        timestamp: '2026-12-24T00:00:02Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_1',
              is_error: true,
              content: 'B'.repeat(400_000),
            },
          ],
        },
      })
      const a2 = JSON.stringify({
        type: 'assistant',
        uuid: 'a2',
        parentUuid: 'u2',
        timestamp: '2026-12-24T00:00:03Z',
        message: {
          id: 'msg_2',
          role: 'assistant',
          content: [{ type: 'text', text: 'after-huge' }],
        },
      })
      writeFileSync(claudeFile, `${u1}\n${a1}\n${hugeResult}\n${a2}\n`, 'utf8')
      const claudeReader = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess',
          path: claudeFile,
          source: 'manual',
        },
        on: null,
        io: makeIO(homeDir),
        pageSize: 10,
        largeThresholdBytes: 1,
        byteWindowTargetBytes: 64 * 1024,
        maxSingleLineReadBytes: 128 * 1024,
      })
      let cState = await claudeReader.open()
      while (cState.hasEarlier) cState = await claudeReader.loadEarlier()
      expect(cState.messages.some((m) => m.text === 'first-turn')).toBe(true)
      expect(cState.messages.some((m) => m.text === 'after-huge')).toBe(true)
      const tu = cState.messages
        .flatMap((m) => m.tools ?? [])
        .find((t) => t.id === 'tu_1')
      expect(tu?.status).toBe('error')
      expect(tu?.output).toContain(LARGE_OUTPUT_PLACEHOLDER)

      // Pi: parentId chain & toolCallId stay intact across oversized line.
      const piDir = join(homeDir, '.pi', 'agent', 'sessions', '--proj--')
      mkdirSync(piDir, { recursive: true })
      const piFile = join(piDir, 'pi.jsonl')
      writeFileSync(
        piFile,
        `${[
          JSON.stringify({
            type: 'message',
            id: 'p1',
            timestamp: '2026-12-24T00:00:00Z',
            message: { role: 'user', content: 'pi-first' },
          }),
          JSON.stringify({
            type: 'message',
            id: 'p2',
            parentId: 'p1',
            timestamp: '2026-12-24T00:00:01Z',
            message: {
              role: 'assistant',
              content: [
                { type: 'toolCall', id: 'pt1', name: 'bash', arguments: {} },
              ],
            },
          }),
          JSON.stringify({
            type: 'message',
            id: 'p3',
            parentId: 'p2',
            timestamp: '2026-12-24T00:00:02Z',
            message: {
              role: 'toolResult',
              toolCallId: 'pt1',
              content: [{ type: 'text', text: 'P'.repeat(400_000) }],
            },
          }),
          JSON.stringify({
            type: 'message',
            id: 'p4',
            parentId: 'p3',
            timestamp: '2026-12-24T00:00:03Z',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'pi-last' }],
            },
          }),
        ].join('\n')}\n`,
        'utf8',
      )
      const piReader = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'pi',
          sessionId: 'pi',
          path: piFile,
          source: 'manual',
        },
        on: null,
        io: makeIO(homeDir),
        pageSize: 10,
        largeThresholdBytes: 1,
        byteWindowTargetBytes: 64 * 1024,
        maxSingleLineReadBytes: 128 * 1024,
      })
      let pState = await piReader.open()
      while (pState.hasEarlier) pState = await piReader.loadEarlier()
      expect(pState.messages.some((m) => m.text === 'pi-first')).toBe(true)
      expect(pState.messages.some((m) => m.text === 'pi-last')).toBe(true)
      const pt = pState.messages
        .flatMap((m) => m.tools ?? [])
        .find((t) => t.id === 'pt1')
      expect(pt?.status).toBe('done')
      expect(pt?.output).toContain(LARGE_OUTPUT_PLACEHOLDER)

      // Agy: byte mode never invokes io.readLines to hydrate transcript_full.jsonl.
      const agyDir = join(
        homeDir,
        '.gemini',
        'antigravity-cli',
        'brain',
        'agy-1',
        '.system_generated',
        'logs',
      )
      mkdirSync(agyDir, { recursive: true })
      const agyFile = join(agyDir, 'transcript.jsonl')
      const agyFull = join(agyDir, 'transcript_full.jsonl')
      writeFileSync(
        agyFile,
        `${JSON.stringify({ type: 'USER_INPUT', step_index: 1, status: 'DONE', content: 'hello agy', truncated_fields: ['content'] })}\n`,
        'utf8',
      )
      writeFileSync(agyFull, '{}\n', 'utf8')
      let readLinesCalls = 0
      const agyReader = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'agy',
          sessionId: 'agy-1',
          path: agyFile,
          fullPath: agyFull,
          source: 'manual',
        },
        on: null,
        io: makeIO(homeDir, {
          async readLines() {
            readLinesCalls += 1
            throw new Error('must not hydrate with byte offsets')
          },
        }),
        largeThresholdBytes: 1,
      })
      const aState = await agyReader.open()
      expect(readLinesCalls).toBe(0)
      expect(aState.messages[0]?.text).toBe('hello agy')
    })
  })

  test('remote over-64MB fallback executes real python3 script and supports open/earlier/tail/reset/oversized/symlink rejection', async () => {
    await withTempHome(async (homeDir) => {
      const rel = '.codex/sessions/2026/remote.jsonl'
      const abs = join(homeDir, rel)
      mkdirSync(join(homeDir, '.codex', 'sessions', '2026'), {
        recursive: true,
      })
      const lines = [
        makeCodexUser('r-0', '2026-12-24T00:00:00Z'),
        makeCodexToolCall('rc_1', 'shell', '2026-12-24T00:00:01Z'),
        makeCodexToolOutput(
          'rc_1',
          `Script completed\n${'R'.repeat(2.2 * 1024 * 1024)}`,
          '2026-12-24T00:00:02Z',
        ),
        makeCodexUser('r-1', '2026-12-24T00:01:00Z'),
        makeCodexAssistant('r-2-你好世界', '2026-12-24T00:01:01Z'),
      ]
      writeFileSync(abs, `${lines.join('\n')}\n`, 'utf8')

      const execArgvs: string[][] = []
      const reader = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'remote-py',
          path: rel,
          source: 'label',
        },
        on: 'box',
        io: makeIO(homeDir, {
          async readLines() {
            throw new Error(
              'file.read failed: /home/u/.codex/sessions/2026/remote.jsonl is over 64 MB',
            )
          },
          async exec({ argv }) {
            execArgvs.push(argv)
            return await runRealCommand(homeDir, argv)
          },
        }),
        pageSize: 2,
      })

      expect(reader.getIdMode()).toBe('line')
      const opened = await reader.open()
      expect(reader.getIdMode()).toBe('byte')
      expect(execArgvs[0]?.[0]).toBe('python3')
      expect(opened.hasEarlier).toBe(true)
      expect(opened.messages.map((m) => m.text)).toEqual([
        'r-1',
        'r-2-你好世界',
      ])

      let cur = opened
      while (cur.hasEarlier) {
        await reader.prefetchEarlier()
        cur = await reader.loadEarlier()
      }
      expect(cur.messages.some((m) => m.text === 'r-0')).toBe(true)
      const rc1 = cur.messages
        .flatMap((m) => m.tools ?? [])
        .find((t) => t.id === 'rc_1')
      expect(rc1?.status).toBe('done')
      expect(rc1?.output).toContain(LARGE_OUTPUT_PLACEHOLDER)

      appendFileSync(
        abs,
        `${makeCodexAssistant('r-3', '2026-12-24T00:02:00Z')}\n`,
        'utf8',
      )
      const tailed = await reader.tail()
      expect(tailed.messages.some((m) => m.text.includes('r-3'))).toBe(true)

      // Symlink must be rejected cleanly without leaking python traceback.
      const symRel = '.codex/sessions/2026/sym.jsonl'
      const outside = join(homeDir, 'outside.jsonl')
      writeFileSync(outside, 'x\n', 'utf8')
      symlinkSync(outside, join(homeDir, symRel))
      const symReader = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'sym',
          path: symRel,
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
      })
      await expect(symReader.open()).rejects.toThrow(
        LARGE_TRANSCRIPT_UNREADABLE_MESSAGE,
      )
    })
  }, 15_000)

  test('remote POSIX sh fallback works when python3 exits 127 including multi-byte UTF-8', async () => {
    await withTempHome(async (homeDir) => {
      const rel = '.codex/sessions/2026/posix..file.jsonl'
      const abs = join(homeDir, rel)
      mkdirSync(join(homeDir, '.codex', 'sessions', '2026'), {
        recursive: true,
      })
      const entries = Array.from({ length: 12 }, (_, i) =>
        makeCodexUser(
          `消息-${i}-内容-${'中'.repeat(120)}`,
          '2026-12-24T00:00:00Z',
        ),
      )
      writeFileSync(abs, `${entries.join('\n')}\n`, 'utf8')

      let sawSh = false
      const reader = createTranscriptTailReader({
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: 'remote-sh',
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
            sawSh = true
            return await runRealCommand(homeDir, argv)
          },
        }),
        byteWindowTargetBytes: 1200,
      })

      const opened = await reader.open()
      expect(sawSh).toBe(true)
      expect(opened.hasEarlier).toBe(true)
      expect(opened.messages.at(-1)?.text.startsWith('消息-11-内容-')).toBe(
        true,
      )

      let cur = opened
      for (let i = 0; i < 10 && cur.hasEarlier; i++) {
        cur = await reader.loadEarlier()
      }
      expect(cur.messages.some((m) => m.text.startsWith('消息-0-内容-'))).toBe(
        true,
      )

      appendFileSync(
        abs,
        `${makeCodexAssistant('新增-回复', '2026-12-24T00:05:00Z')}\n`,
        'utf8',
      )
      const tailed = await reader.tail()
      expect(tailed.messages.some((m) => m.text === '新增-回复')).toBe(true)
    })
  }, 15_000)

  test('error sanitizer masks 64 MB/python details while keeping actionable errors, and secondary readers degrade safely', async () => {
    expect(sanitizeTranscriptError(new Error('foo.jsonl is over 64 MB'))).toBe(
      LARGE_TRANSCRIPT_UNREADABLE_MESSAGE,
    )
    expect(
      sanitizeTranscriptError(
        new Error('Traceback (most recent call last): python3 failed'),
      ),
    ).toBe(LARGE_TRANSCRIPT_UNREADABLE_MESSAGE)
    expect(
      sanitizeTranscriptError(new Error('EACCES: permission denied')),
    ).toBe('EACCES: permission denied')
    expect(sanitizeTranscriptError(new Error('SSH read failed'))).toBe(
      'SSH read failed',
    )

    await withTempHome(async (homeDir) => {
      const remoteIo = makeIO(homeDir, {
        async readLines() {
          throw new Error('remote rollout is over 64 MB')
        },
      })
      const title = await extractSessionTitleForBinding({
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'abc',
          path: '.claude/projects/p/abc.jsonl',
          source: 'label',
        },
        on: 'box',
        io: remoteIo,
      })
      expect(title).toBeUndefined()

      const sideReader = createSideChatFileReader({
        getSnapshot: () => ({ terminals: [], machines: [], connected: true }),
        send: async () => {
          throw new Error('unused')
        },
        fileRead: async () => {
          throw new Error('remote file is over 64 MB')
        },
        machineExec: async () => {
          throw new Error('unused')
        },
      } as unknown as Parameters<typeof createSideChatFileReader>[0])
      expect(
        await sideReader('box', '.claude/projects/p/abc.jsonl', 'head'),
      ).toBeNull()
      expect(
        await sideReader(
          'box',
          '.gemini/antigravity-cli/brain/x/transcript.jsonl',
          'tail',
        ),
      ).toBeNull()
    })
  })
})
