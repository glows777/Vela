/**
 * Domain tests for the unified local/remote transcript store (`transcript-store/`),
 * shared Python containment/zstd helpers (`remote-probe/scripts.ts`), and cross-consumer
 * `.jsonl` + `.jsonl.zst` parity (search, subagents, rewind, usage).
 */

import { afterAll, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { requireHerdrEngineAdapter } from '../src/main/herdr/adapters/registry.ts'
import type { TranscriptIO } from '../src/main/herdr/parsers/types.ts'
import {
  PYTHON_OPEN_SAFE_HELPER,
  PYTHON_ZSTD_DECOMPRESS_HELPER,
  REMOTE_PYTHON_SEARCH_PREFILTER_SCRIPT,
} from '../src/main/herdr/remote-probe/scripts.ts'
import { discoverFileRewindPoints } from '../src/main/herdr/rewind-fork.ts'
import { REMOTE_REWIND_PYTHON_SCRIPT } from '../src/main/herdr/rewind-remote-script.ts'
import { readSubagentJsonlTail } from '../src/main/herdr/subagent-transcript-io.ts'
import {
  REMOTE_CLAUDE_SUBAGENTS_PY,
  REMOTE_PI_SUBAGENT_PY,
} from '../src/main/herdr/subagent-transcript-remote.ts'
import { HerdrTranscriptSearchService } from '../src/main/herdr/transcript-search.ts'
import {
  buildTranscriptLineIndex,
  extractLineNumberFromMessageId,
  isTranscriptFilePath,
  isZstdTranscriptPath,
  resolveDefaultTranscriptIdMode,
  sliceBufferLineSpans,
  splitBufferLinesWithOffsets,
  stripTranscriptExtension,
  transcriptFileStem,
} from '../src/main/herdr/transcript-store/addressing.ts'
import {
  readLocalTranscriptFullBuffer,
  readTranscriptHeadAndTail,
  readTranscriptTailLines,
  resolveLocalTranscriptWithZstdFallback,
} from '../src/main/herdr/transcript-store/io.ts'
import { parseEngineDeltaLines } from '../src/main/usage/parsers.ts'
import { REMOTE_USAGE_PYTHON_SCRIPT } from '../src/main/usage/remote-sync-script.ts'

const tempRoots: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function hasPython3(): boolean {
  const res = spawnSync('python3', ['--version'], { encoding: 'utf8' })
  return res.status === 0
}

function hasRemoteZstdDecoder(): boolean {
  if (!hasPython3()) return false
  const probe = spawnSync(
    'python3',
    [
      '-c',
      [
        'import shutil, sys',
        'ok = bool(shutil.which("zstd"))',
        'if not ok:',
        '  try:',
        '    from compression import zstd; ok = True',
        '  except Exception: pass',
        'if not ok:',
        '  try:',
        '    import zstandard; ok = True',
        '  except Exception: pass',
        'sys.exit(0 if ok else 1)',
      ].join('\n'),
    ],
    { encoding: 'utf8' },
  )
  return probe.status === 0
}

function makeLocalIo(homeDir: string): TranscriptIO {
  return {
    homeDir,
    isLocal: (on) => on === null,
    readLines: async () => ({
      text: '',
      first: 1,
      last: 0,
      lines: 0,
      eof: true,
    }),
    readLocalFile: async () => null,
    exec: async () => ({ code: 1, stdout: '', stderr: '' }),
  }
}

describe('transcript-store canonical addressing', () => {
  it('recognizes and strips both .jsonl and .jsonl.zst extensions consistently', () => {
    expect(isZstdTranscriptPath('rollout-123.jsonl.zst')).toBe(true)
    expect(isZstdTranscriptPath('rollout-123.JSONL.ZST')).toBe(true)
    expect(isZstdTranscriptPath('rollout-123.jsonl')).toBe(false)

    expect(isTranscriptFilePath('a/b/session.jsonl')).toBe(true)
    expect(isTranscriptFilePath('a/b/session.jsonl.zst')).toBe(true)
    expect(isTranscriptFilePath('a/b/session.json')).toBe(false)

    expect(stripTranscriptExtension('/tmp/abc.jsonl')).toBe('/tmp/abc')
    expect(stripTranscriptExtension('/tmp/abc.jsonl.zst')).toBe('/tmp/abc')
    expect(
      transcriptFileStem('/home/u/.codex/sessions/rollout-1.jsonl.zst'),
    ).toBe('rollout-1')
    expect(extractLineNumberFromMessageId('codex:abc:L42')).toBe(42)
    expect(extractLineNumberFromMessageId('codex:abc:invalid')).toBe(-1)
  })

  it('maintains 1:1 byte-offset and line-number addressing across line and byte modes', () => {
    const buf = Buffer.from('{"a":1}\n{"b":2}\r\n{"c":3}\n', 'utf8')
    const { rawLines, lineByteOffsets } = splitBufferLinesWithOffsets(buf)
    expect(rawLines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}'])
    expect(lineByteOffsets).toEqual([0, 8, 17])

    const spans = sliceBufferLineSpans(buf)
    expect(spans).toEqual([
      [0, 7],
      [8, 16],
      [17, 24],
    ])

    const lineIdx = buildTranscriptLineIndex(rawLines, lineByteOffsets, 'line')
    expect(lineIdx.resolveLocation('codex:s1:L2')).toEqual({
      lineNumber: 2,
      byteOffset: 8,
    })

    const byteIdx = buildTranscriptLineIndex(rawLines, lineByteOffsets, 'byte')
    expect(byteIdx.parseLines[2]?.lineNumber).toBe(18)
    expect(byteIdx.resolveLocation('codex:s1:L18')).toEqual({
      lineNumber: 3,
      byteOffset: 17,
    })
  })

  it('uses line mode for zstd and remote files and byte mode for local jsonl when threshold is zero', () => {
    expect(
      resolveDefaultTranscriptIdMode({
        isLocal: true,
        path: '/tmp/a.jsonl.zst',
        largeThresholdBytes: 0,
      }),
    ).toBe('line')
    expect(
      resolveDefaultTranscriptIdMode({
        isLocal: false,
        path: '.codex/sessions/a.jsonl',
        largeThresholdBytes: 0,
      }),
    ).toBe('line')
    expect(
      resolveDefaultTranscriptIdMode({
        isLocal: true,
        path: '/tmp/a.jsonl',
        largeThresholdBytes: 0,
      }),
    ).toBe('byte')
  })
})

describe('transcript-store unified local .jsonl and .jsonl.zst I/O', () => {
  it('resolves .jsonl.zst fallback, reads full buffers, head/tail, and tails transparently', async () => {
    const home = makeTempDir('vela-tstore-home-')
    const codexDir = join(home, '.codex', 'sessions', '2026', '12', '31')
    mkdirSync(codexDir, { recursive: true })
    const sid = '11111111-2222-3333-4444-555555555555'
    const baseJsonl = join(codexDir, `rollout-2026-12-31T10-00-00-${sid}.jsonl`)
    const zstPath = `${baseJsonl}.zst`
    const lines = [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: sid, cwd: '/workspace/demo' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'user_message', message: 'First compressed prompt' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'agent_message', message: 'First compressed answer' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Second compressed prompt' },
      }),
    ]
    const rawText = `${lines.join('\n')}\n`
    writeFileSync(zstPath, zstdCompressSync(Buffer.from(rawText, 'utf8')))

    const resolved = resolveLocalTranscriptWithZstdFallback({
      engine: 'codex',
      candidatePath: baseJsonl,
      homeDir: home,
      supportsZstdFallback: true,
    })
    expect(resolved).toBe(zstPath)

    const disabledFallback = resolveLocalTranscriptWithZstdFallback({
      engine: 'codex',
      candidatePath: baseJsonl,
      homeDir: home,
      supportsZstdFallback: false,
    })
    expect(disabledFallback).toBeUndefined()

    const fullBuf = readLocalTranscriptFullBuffer(zstPath)
    expect(fullBuf.toString('utf8')).toBe(rawText)

    const io = makeLocalIo(home)
    const { head } = await readTranscriptHeadAndTail({
      engine: 'codex',
      filePath: zstPath,
      on: null,
      io,
      headBytes: 4096,
      remoteHeadLines: 10,
    })
    expect(head).toContain('First compressed prompt')

    const tail = await readTranscriptTailLines({
      engine: 'codex',
      filePath: zstPath,
      on: null,
      io,
      limit: 2,
      maxLocalBytes: 1024 * 1024,
    })
    expect(tail.totalLines).toBe(4)
    expect(tail.hasEarlier).toBe(true)
    expect(tail.lines.map((l) => l.lineNumber)).toEqual([3, 4])

    // Local rewind discovery & local fork work directly against `.jsonl.zst`.
    const discovered = discoverFileRewindPoints({
      engine: 'codex',
      sessionId: sid,
      filePath: zstPath,
      homeDir: home,
      idMode: 'line',
    })
    expect(discovered.points).toHaveLength(2)
    expect(discovered.points[0]?.text).toBe('First compressed prompt')
    expect(discovered.points[1]?.text).toBe('Second compressed prompt')

    const forked = requireHerdrEngineAdapter('codex').rewind.forkLocalFile!({
      sourcePath: zstPath,
      cutByteOffset: discovered.points[1]!.byteOffset,
      homeDir: home,
    })
    const forkedText = readFileSync(forked.file, 'utf8')
    expect(forkedText).toContain(forked.sessionId)
    expect(forkedText).toContain('First compressed prompt')
    expect(forkedText).not.toContain('Second compressed prompt')
  })

  it('delegates subagent tail reading through transcript-store/io and supports local search over .jsonl.zst', async () => {
    const home = makeTempDir('vela-tstore-search-')
    const claudeSubDir = join(
      home,
      '.claude',
      'projects',
      '-work',
      'sess-1',
      'subagents',
    )
    mkdirSync(claudeSubDir, { recursive: true })
    const subFile = join(claudeSubDir, 'agent-1.jsonl')
    writeFileSync(subFile, '{"a":1}\n{"a":2}\n{"a":3}\n', 'utf8')
    const subTail = await readSubagentJsonlTail({
      engine: 'claude',
      filePath: subFile,
      on: null,
      io: makeLocalIo(home),
      limit: 2,
    })
    expect(subTail.lines.map((l) => l.text)).toEqual(['{"a":2}', '{"a":3}'])
    expect(subTail.hasEarlier).toBe(true)

    const codexDir = join(home, '.codex', 'sessions', '2026', '12', '31')
    mkdirSync(codexDir, { recursive: true })
    const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const zstPath = join(
      codexDir,
      `rollout-2026-12-31T11-00-00-${sid}.jsonl.zst`,
    )
    const zstBody = [
      JSON.stringify({ type: 'session_meta', payload: { id: sid, cwd: '/w' } }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Find the obsidian lantern' },
      }),
    ].join('\n')
    writeFileSync(
      zstPath,
      zstdCompressSync(Buffer.from(`${zstBody}\n`, 'utf8')),
    )

    const searchSvc = new HerdrTranscriptSearchService({
      homeDir: home,
      io: makeLocalIo(home),
      client: {
        getSnapshot: () => ({
          connection: 'connected',
          machines: [],
          docs: {},
          terminals: [
            {
              address: 'local/t1',
              machine: null,
              engine: 'codex',
              name: null,
              title: 'Codex',
              labels: {},
              argv: ['codex'],
              cwd: '/w',
              state: 'live',
              created_ms: 1000,
              finished_ms: null,
              pid: 1,
              parent: null,
              cols: 80,
              rows: 24,
              keep: false,
              reason: null,
              exit_code: null,
              signal: null,
              turn: 1,
              reported: false,
              status: null,
              status_ms: 2000,
              records: {},
              foreground: null,
              first_message: null,
              template: null,
              identity: 'local/t1',
            },
          ],
        }),
        fileRead: async () => ({
          text: '',
          first: 1,
          last: 0,
          lines: 0,
          eof: true,
        }),
        machineExec: async () => ({
          code: 1,
          stdout: '',
          stderr: '',
          timed_out: false,
          truncated: false,
        }),
      },
      resolveActiveBinding: async () => ({
        terminal: {} as never,
        homeDir: home,
        binding: {
          kind: 'file',
          engine: 'codex',
          sessionId: sid,
          path: zstPath,
          source: 'label',
        },
      }),
    })
    const res = await searchSvc.search({ query: 'obsidian lantern' })
    expect(res.hits).toHaveLength(1)
    expect(res.hits[0]?.snippet).toContain('obsidian lantern')
    searchSvc.dispose()

    // Usage parser strips `.jsonl.zst` stems cleanly.
    const usage = parseEngineDeltaLines(
      'codex',
      [
        JSON.stringify({
          type: 'token_usage_record',
          timestamp: '2026-12-31T10:00:00Z',
          payload: {
            model: 'gpt-5',
            usage: { input_tokens: 100, output_tokens: 50 },
          },
        }),
      ],
      {
        host: 'local',
        filePath: zstPath,
        startOffsetBytes: 0,
        fallbackTsMs: 1000,
        carry: { lastModel: null, cwd: null, sessionId: null },
      },
    )
    expect(usage.events[0]?.sessionId).toBe(
      `rollout-2026-12-31T11-00-00-${sid}`,
    )
  })
})

describe('shared Python remote-probe containment and .jsonl.zst parity', () => {
  const itPy = hasPython3() ? it : it.skip
  const itPyZstd = hasRemoteZstdDecoder() ? it : it.skip

  itPy(
    'enforces symlink and hardlink rejection in shared open_safe_transcript_detail and subagent probes',
    () => {
      const home = makeTempDir('vela-py-safe-')
      const projDir = join(home, '.claude', 'projects', '-demo')
      const subDir = join(projDir, 'parent-1', 'subagents')
      mkdirSync(subDir, { recursive: true })
      const parentFile = join(projDir, 'parent-1.jsonl')
      writeFileSync(parentFile, '{"type":"user"}\n', 'utf8')
      const outside = join(home, 'secret.txt')
      writeFileSync(outside, 'secret', 'utf8')

      const hardTarget = join(projDir, 'hard.jsonl')
      linkSync(outside, hardTarget)
      const symTarget = join(projDir, 'sym.jsonl')
      symlinkSync(outside, symTarget)

      const probeCode = `
import json, os, stat, sys
${PYTHON_OPEN_SAFE_HELPER}
res = {}
for name, p in [("ok", sys.argv[1]), ("hard", sys.argv[2]), ("sym", sys.argv[3]), ("dbl", ".claude/projects//-demo/parent-1.jsonl")]:
  fd, _fst, err, reason = open_safe_transcript_detail(".claude/projects", p)
  if fd is not None: os.close(fd)
  res[name] = [err, reason]
print(json.dumps(res))
`
      const run = spawnSync(
        'python3',
        [
          '-c',
          probeCode,
          '.claude/projects/-demo/parent-1.jsonl',
          '.claude/projects/-demo/hard.jsonl',
          '.claude/projects/-demo/sym.jsonl',
        ],
        { env: { ...process.env, HOME: home }, encoding: 'utf8' },
      )
      expect(run.status).toBe(0)
      const parsed = JSON.parse(run.stdout) as Record<string, [number, string]>
      expect(parsed.ok).toEqual([0, 'OK'])
      expect(parsed.hard).toEqual([10, 'HARDLINK_REJECTED'])
      expect(parsed.sym).toEqual([10, 'NOT_REGULAR_FILE'])
      expect(parsed.dbl?.[0]).toBe(10)

      // Claude remote subagent probe discovers regular meta/jsonl and skips symlinked meta.
      writeFileSync(
        join(subDir, 'agent-good.meta.json'),
        JSON.stringify({
          toolUseId: 'toolu_good',
          agentType: 'Explore',
          description: 'Good subagent',
          finished: false,
        }),
        'utf8',
      )
      writeFileSync(join(subDir, 'agent-good.jsonl'), '{}\n', 'utf8')
      symlinkSync(outside, join(subDir, 'agent-evil.meta.json'))

      const subRun = spawnSync(
        'python3',
        [
          '-c',
          REMOTE_CLAUDE_SUBAGENTS_PY,
          '.claude/projects/-demo/parent-1.jsonl',
        ],
        { env: { ...process.env, HOME: home }, encoding: 'utf8' },
      )
      expect(subRun.status).toBe(0)
      const metas = JSON.parse(subRun.stdout) as Array<{
        toolUseId: string
        hasJsonl: boolean
      }>
      expect(metas).toHaveLength(1)
      expect(metas[0]?.toolUseId).toBe('toolu_good')
      expect(metas[0]?.hasJsonl).toBe(true)

      // Pi remote subagent probe discovers valid session and rejects symlinks.
      const piDir = join(home, '.pi', 'agent', 'sessions', '--demo--')
      mkdirSync(piDir, { recursive: true })
      const piParent = join(piDir, '2026-01-01_p1.jsonl')
      const piChild = join(piDir, '2026-01-01_c1.jsonl')
      writeFileSync(
        piParent,
        [
          JSON.stringify({ type: 'session', id: 'p1', cwd: '/demo' }),
          JSON.stringify({
            type: 'custom',
            customType: 'subagents:record',
            data: { id: 'ag1', status: 'running', sessionFile: piChild },
          }),
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        piChild,
        JSON.stringify({ type: 'session', id: 'c1', parentSession: piParent }),
        'utf8',
      )
      const piRun = spawnSync(
        'python3',
        [
          '-c',
          REMOTE_PI_SUBAGENT_PY,
          'list',
          '.pi/agent/sessions/--demo--/2026-01-01_p1.jsonl',
          '',
        ],
        { env: { ...process.env, HOME: home }, encoding: 'utf8' },
      )
      expect(piRun.status).toBe(0)
      const piList = JSON.parse(piRun.stdout) as Array<{
        id: string
        exists: boolean
      }>
      expect(piList).toHaveLength(1)
      expect(piList[0]?.id).toBe('ag1')
      expect(piList[0]?.exists).toBe(true)
    },
  )

  itPyZstd(
    'supports remote .jsonl.zst across search prefilter, rewind discover/fork, and usage sync',
    () => {
      const home = makeTempDir('vela-py-zstd-')
      const codexDir = join(home, '.codex', 'sessions', '2026', '12', '31')
      mkdirSync(codexDir, { recursive: true })
      const sid = '22222222-3333-4444-5555-666666666666'
      const rel = `.codex/sessions/2026/12/31/rollout-2026-12-31T12-00-00-${sid}.jsonl.zst`
      const abs = join(home, rel)
      const content = [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: sid, cwd: '/remote/repo' },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'user_message',
            message: 'Investigate quantum widget drift',
          },
        }),
        JSON.stringify({
          type: 'token_usage_record',
          timestamp: '2026-12-31T12:00:01Z',
          payload: {
            session_id: sid,
            response_id: 'resp-z1',
            model: 'gpt-5',
            usage: { input_tokens: 250, output_tokens: 40 },
          },
        }),
        JSON.stringify({
          type: 'token_usage_record',
          timestamp: '2026-12-31T12:00:02Z',
          payload: {
            session_id: sid,
            response_id: 'resp-z2',
            model: 'gpt-5',
            usage: { input_tokens: 120, output_tokens: 30 },
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'user_message', message: 'Second remote turn' },
        }),
      ].join('\n')
      writeFileSync(abs, zstdCompressSync(Buffer.from(`${content}\n`, 'utf8')))

      // 1. Remote search prefilter finds compressed `.jsonl.zst` match.
      const searchSpec = JSON.stringify({
        targets: [{ address: 'ssh/t1', rootRel: '.codex/sessions', path: rel }],
        terms: ['quantum', 'widget'],
      })
      const searchRes = spawnSync(
        'python3',
        ['-c', REMOTE_PYTHON_SEARCH_PREFILTER_SCRIPT, searchSpec],
        { env: { ...process.env, HOME: home }, encoding: 'utf8' },
      )
      expect(searchRes.status).toBe(0)
      const searchJson = JSON.parse(searchRes.stdout) as {
        candidates: Array<{ address: string; text: string }>
      }
      expect(searchJson.candidates).toHaveLength(1)
      expect(searchJson.candidates[0]?.text).toContain('quantum widget drift')

      // 2. Remote rewind discover & fork work on `.jsonl.zst`.
      const discoverRes = spawnSync(
        'python3',
        ['-c', REMOTE_REWIND_PYTHON_SCRIPT],
        {
          env: { ...process.env, HOME: home },
          input: JSON.stringify({
            action: 'discover',
            engine: 'codex',
            rootRel: '.codex/sessions',
            path: rel,
          }),
          encoding: 'utf8',
        },
      )
      expect(discoverRes.status).toBe(0)
      const discoverJson = JSON.parse(discoverRes.stdout) as {
        ok: boolean
        lines: string[]
        offsets: number[]
      }
      expect(discoverJson.ok).toBe(true)
      expect(discoverJson.lines).toHaveLength(5)

      const forkRes = spawnSync(
        'python3',
        ['-c', REMOTE_REWIND_PYTHON_SCRIPT],
        {
          env: { ...process.env, HOME: home },
          input: JSON.stringify({
            action: 'fork',
            engine: 'codex',
            rootRel: '.codex/sessions',
            sourcePath: rel,
            newSessionId: '99999999-8888-7777-6666-555555555555',
            cutByteOffset: discoverJson.offsets[4],
          }),
          encoding: 'utf8',
        },
      )
      expect(forkRes.status).toBe(0)
      const forkJson = JSON.parse(forkRes.stdout) as {
        ok: boolean
        file: string
      }
      expect(forkJson.ok).toBe(true)
      const forkedText = readFileSync(forkJson.file, 'utf8')
      expect(forkedText).toContain('quantum widget drift')
      expect(forkedText).not.toContain('Second remote turn')

      // 3. Remote usage sync discovers, paginates cleanly with maxEvents, and skips unchanged `.jsonl.zst`.
      // Remove the forked plain file first so only the `.jsonl.zst` archive is scanned.
      rmSync(forkJson.file, { force: true })
      const usageBatch1 = spawnSync(
        'python3',
        ['-c', REMOTE_USAGE_PYTHON_SCRIPT],
        {
          env: { ...process.env, HOME: home },
          input: JSON.stringify({ watermarks: {}, maxEvents: 1 }),
          encoding: 'utf8',
        },
      )
      expect(usageBatch1.status).toBe(0)
      const b1 = JSON.parse(usageBatch1.stdout) as {
        events: Array<{ id: string; inputTokens: number; outputTokens: number }>
        watermarks: Array<{
          engine: string
          filePath: string
          ino: number
          mtime_ms: number
          size: number
          offset: number
          last_model: string | null
          last_total_json: string | null
        }>
        hasMore: boolean
      }
      expect(b1.hasMore).toBe(true)
      expect(b1.events).toHaveLength(1)
      expect(b1.events[0]?.id).toBe('codex:resp-z1')
      expect(b1.events[0]?.inputTokens).toBe(250)
      expect(b1.events[0]?.outputTokens).toBe(40)
      const zstWm1 = b1.watermarks.find((w) =>
        w.filePath.endsWith('.jsonl.zst'),
      )
      expect(zstWm1?.size).toBe(-1)

      const wmMap1: Record<string, unknown> = {}
      for (const w of b1.watermarks) {
        wmMap1[`${w.engine}:${w.filePath}`] = w
      }
      // Batch 2 resumes mid-zst file without resetting, emits resp-z2, and marks final compressed size.
      const usageBatch2 = spawnSync(
        'python3',
        ['-c', REMOTE_USAGE_PYTHON_SCRIPT],
        {
          env: { ...process.env, HOME: home },
          input: JSON.stringify({ watermarks: wmMap1, maxEvents: 10 }),
          encoding: 'utf8',
        },
      )
      expect(usageBatch2.status).toBe(0)
      const b2 = JSON.parse(usageBatch2.stdout) as {
        events: Array<{ id: string; inputTokens: number; outputTokens: number }>
        watermarks: Array<{
          engine: string
          filePath: string
          size: number
          offset: number
        }>
        resetFiles: unknown[]
        hasMore: boolean
      }
      expect(b2.resetFiles).toHaveLength(0)
      expect(b2.hasMore).toBe(false)
      expect(b2.events).toHaveLength(1)
      expect(b2.events[0]?.id).toBe('codex:resp-z2')
      expect(b2.watermarks[0]?.size).toBeGreaterThan(0)

      // Batch 3 hits the (ino, mtime_ms, size) fast-path and skips the unchanged `.jsonl.zst`.
      const wmMap2: Record<string, unknown> = {}
      for (const w of b2.watermarks) {
        wmMap2[`codex:${w.filePath}`] = w
      }
      const usageBatch3 = spawnSync(
        'python3',
        ['-c', REMOTE_USAGE_PYTHON_SCRIPT],
        {
          env: { ...process.env, HOME: home },
          input: JSON.stringify({ watermarks: wmMap2 }),
          encoding: 'utf8',
        },
      )
      expect(usageBatch3.status).toBe(0)
      const b3 = JSON.parse(usageBatch3.stdout) as {
        events: unknown[]
        resetFiles: unknown[]
      }
      expect(b3.events).toHaveLength(0)
      expect(b3.resetFiles).toHaveLength(0)

      // 4. Same-inode, same-mtime in-place rewrite with changed compressed size triggers reset.
      const prevStat = lstatSync(abs)
      const rewrittenContent = [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: sid, cwd: '/workspace/remote' },
        }),
        JSON.stringify({
          type: 'token_usage_record',
          timestamp: '2026-12-31T12:00:05Z',
          payload: {
            session_id: sid,
            response_id: 'resp-z3-rewritten',
            model: 'gpt-5',
            usage: { input_tokens: 500, output_tokens: 90 },
          },
        }),
      ].join('\n')
      writeFileSync(
        abs,
        zstdCompressSync(Buffer.from(`${rewrittenContent}\n`, 'utf8')),
      )
      utimesSync(abs, prevStat.atime, prevStat.mtime)
      const afterRewriteStat = lstatSync(abs)
      expect(afterRewriteStat.ino).toBe(prevStat.ino)
      expect(afterRewriteStat.size).not.toBe(prevStat.size)

      const usageAfterRewrite = spawnSync(
        'python3',
        ['-c', REMOTE_USAGE_PYTHON_SCRIPT],
        {
          env: { ...process.env, HOME: home },
          input: JSON.stringify({ watermarks: wmMap2 }),
          encoding: 'utf8',
        },
      )
      expect(usageAfterRewrite.status).toBe(0)
      const rewriteOut = JSON.parse(usageAfterRewrite.stdout) as {
        events: Array<{ id: string; inputTokens: number }>
        resetFiles: Array<{ engine: string; filePath: string }>
      }
      expect(rewriteOut.resetFiles).toHaveLength(1)
      expect(rewriteOut.events.map((e) => e.id)).toContain(
        'codex:resp-z3-rewritten',
      )
    },
  )

  it.skipIf(!hasPython3())(
    'stdlib compression.zstd branch streams in chunks and aborts decompression bombs at max_out',
    () => {
      const probe = `
import json, os, sys, types

${PYTHON_ZSTD_DECOMPRESS_HELPER}

reads = [0]
class FakeZstdFile:
  def __init__(self, bio, mode="rb"):
    self.payload = bio.read()
    self.pos = 0
  def __enter__(self):
    return self
  def __exit__(self, *args):
    return False
  def read(self, n=-1):
    reads[0] += 1
    if self.payload == b"BOMB":
      return b"A" * (n if n > 0 else 65536)
    if self.pos >= len(self.payload):
      return b""
    end = len(self.payload) if n < 0 else min(len(self.payload), self.pos + n)
    chunk = self.payload[self.pos:end]
    self.pos = end
    return chunk

def forbidden_decompress(_data):
  raise AssertionError("unbounded decompress() must not be called")

comp_pkg = types.ModuleType("compression")
zstd_mod = types.ModuleType("compression.zstd")
zstd_mod.ZstdFile = FakeZstdFile
zstd_mod.decompress = forbidden_decompress
comp_pkg.zstd = zstd_mod
sys.modules["compression"] = comp_pkg
sys.modules["compression.zstd"] = zstd_mod

ok = decompress_zstd_bytes(b"hello-stream", max_out=1024)
reads[0] = 0
bomb = decompress_zstd_bytes(b"BOMB", max_out=200000)
print(json.dumps({"ok": ok.decode("utf-8") if ok is not None else None, "bomb": bomb is None, "bombReads": reads[0]}))
`
      const res = spawnSync('python3', ['-c', probe], { encoding: 'utf8' })
      expect(res.status).toBe(0)
      const parsed = JSON.parse(res.stdout) as {
        ok: string | null
        bomb: boolean
        bombReads: number
      }
      expect(parsed.ok).toBe('hello-stream')
      expect(parsed.bomb).toBe(true)
      expect(parsed.bombReads).toBeLessThanOrEqual(5)
    },
  )

  it.skipIf(!hasPython3())(
    'REMOTE_USAGE_PYTHON_SCRIPT leaves watermark untouched on zstd decode failure and hardlink rejection',
    () => {
      const home = makeTempDir('vela-remote-usage-fail-')
      const sessDir = join(home, '.codex', 'sessions', '2026', '12', '31')
      mkdirSync(sessDir, { recursive: true })
      const zstPath = join(sessDir, 'rollout-corrupt.jsonl.zst')
      writeFileSync(zstPath, Buffer.from('not-a-valid-zstd-frame', 'utf8'))

      const failRes = spawnSync('python3', ['-c', REMOTE_USAGE_PYTHON_SCRIPT], {
        env: { ...process.env, HOME: home },
        input: JSON.stringify({ watermarks: {} }),
        encoding: 'utf8',
      })
      expect(failRes.status).toBe(0)
      const failed = JSON.parse(failRes.stdout) as {
        events: unknown[]
        watermarks: unknown[]
        zstdError: string | null
      }
      expect(failed.events).toHaveLength(0)
      expect(failed.watermarks).toHaveLength(0)
      expect(typeof failed.zstdError).toBe('string')
      expect(failed.zstdError).toContain('rollout-corrupt.jsonl.zst')

      if (hasRemoteZstdDecoder()) {
        // Also verify missing-zstd-CLI retryability: with PATH emptied, no watermark is emitted;
        // once PATH is restored, the same valid `.jsonl.zst` syncs cleanly.
        const validPath = join(sessDir, 'rollout-retry.jsonl.zst')
        const record = JSON.stringify({
          type: 'token_usage_record',
          timestamp: '2026-12-31T12:10:00Z',
          payload: {
            session_id: 'retry-s1',
            response_id: 'resp-retry-1',
            model: 'gpt-5',
            usage: { input_tokens: 90, output_tokens: 15 },
          },
        })
        rmSync(zstPath, { force: true })
        writeFileSync(
          validPath,
          zstdCompressSync(Buffer.from(`${record}\n`, 'utf8')),
        )
        const pyBin =
          spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], {
            encoding: 'utf8',
          }).stdout.trim() || 'python3'
        const hasPyZstd =
          spawnSync(
            pyBin,
            [
              '-c',
              'try:\n from compression import zstd\nexcept Exception:\n import zstandard\n',
            ],
            { encoding: 'utf8' },
          ).status === 0
        if (!hasPyZstd) {
          const noZstdRes = spawnSync(
            pyBin,
            ['-c', REMOTE_USAGE_PYTHON_SCRIPT],
            {
              env: { HOME: home, PATH: '/nonexistent' },
              input: JSON.stringify({ watermarks: {} }),
              encoding: 'utf8',
            },
          )
          expect(noZstdRes.status).toBe(0)
          const noZstd = JSON.parse(noZstdRes.stdout) as {
            events: unknown[]
            watermarks: unknown[]
            zstdError: string | null
          }
          expect(noZstd.events).toHaveLength(0)
          expect(noZstd.watermarks).toHaveLength(0)
          expect(noZstd.zstdError).toBeTruthy()
        }

        const retryRes = spawnSync(
          'python3',
          ['-c', REMOTE_USAGE_PYTHON_SCRIPT],
          {
            env: { ...process.env, HOME: home },
            input: JSON.stringify({ watermarks: {} }),
            encoding: 'utf8',
          },
        )
        expect(retryRes.status).toBe(0)
        const retried = JSON.parse(retryRes.stdout) as {
          events: Array<{ id: string }>
          watermarks: Array<{ size: number }>
          zstdError: string | null
        }
        expect(retried.events.map((e) => e.id)).toEqual(['codex:resp-retry-1'])
        expect(retried.watermarks).toHaveLength(1)
        expect(retried.zstdError).toBeNull()

        // Hardlinked `.jsonl.zst` must be rejected without emitting a watermark.
        const hlAlias = join(home, 'hardlink-alias.jsonl.zst')
        linkSync(validPath, hlAlias)
        const hlRes = spawnSync('python3', ['-c', REMOTE_USAGE_PYTHON_SCRIPT], {
          env: { ...process.env, HOME: home },
          input: JSON.stringify({ watermarks: {} }),
          encoding: 'utf8',
        })
        expect(hlRes.status).toBe(0)
        const hlOut = JSON.parse(hlRes.stdout) as {
          events: unknown[]
          watermarks: unknown[]
          zstdError: string | null
        }
        expect(hlOut.events).toHaveLength(0)
        expect(hlOut.watermarks).toHaveLength(0)
        expect(hlOut.zstdError).toContain('hardlink')
      }
    },
  )

  it.skipIf(!hasPython3())(
    'REMOTE_CLAUDE_SUBAGENTS_PY rejects hardlinked sidechain jsonl via validate_safe_file_stat',
    () => {
      const home = makeTempDir('vela-remote-subagent-hl-')
      const projDir = join(home, '.claude', 'projects', '-proj')
      const subDir = join(projDir, 'parent-hl', 'subagents')
      mkdirSync(subDir, { recursive: true })
      const parentPath = join(projDir, 'parent-hl.jsonl')
      writeFileSync(parentPath, '{"type":"user","uuid":"u1"}\n', 'utf8')
      writeFileSync(
        join(subDir, 'agent-hl.meta.json'),
        JSON.stringify({ toolUseId: 'toolu_hl_1', agentType: 'explore' }),
        'utf8',
      )
      const outside = join(home, 'outside-secret.jsonl')
      writeFileSync(outside, '{"secret":true}\n', 'utf8')
      linkSync(outside, join(subDir, 'agent-hl.jsonl'))

      const res = spawnSync(
        'python3',
        [
          '-c',
          REMOTE_CLAUDE_SUBAGENTS_PY,
          '.claude/projects/-proj/parent-hl.jsonl',
        ],
        { env: { ...process.env, HOME: home }, encoding: 'utf8' },
      )
      expect(res.status).toBe(0)
      const entries = JSON.parse(res.stdout) as Array<{
        toolUseId: string
        hasJsonl: boolean
        mtimeMs: number | null
      }>
      expect(entries).toHaveLength(1)
      expect(entries[0]?.toolUseId).toBe('toolu_hl_1')
      expect(entries[0]?.hasJsonl).toBe(false)
      expect(entries[0]?.mtimeMs).toBeNull()
    },
  )

  it.skipIf(!hasPython3())(
    'REMOTE_REWIND_PYTHON_SCRIPT enforces 16 MiB compressed cap before reading `.jsonl.zst`',
    () => {
      const home = makeTempDir('vela-remote-rewind-cap-')
      const sessDir = join(home, '.codex', 'sessions', '2026', '12', '31')
      mkdirSync(sessDir, { recursive: true })
      const oversized = join(sessDir, 'rollout-oversized.jsonl.zst')
      writeFileSync(oversized, Buffer.alloc(0))
      truncateSync(oversized, 17 * 1024 * 1024)

      const res = spawnSync('python3', ['-c', REMOTE_REWIND_PYTHON_SCRIPT], {
        env: { ...process.env, HOME: home },
        input: JSON.stringify({
          action: 'discover',
          engine: 'codex',
          rootRel: '.codex/sessions',
          path: '.codex/sessions/2026/12/31/rollout-oversized.jsonl.zst',
        }),
        encoding: 'utf8',
      })
      expect(res.status).toBe(0)
      const parsed = JSON.parse(res.stdout) as {
        ok: boolean
        code?: string
        message?: string
      }
      expect(parsed.ok).toBe(false)
      expect(parsed.code).toBe('file_too_large')
      expect(parsed.message).toContain('16 MiB')
    },
  )
})
