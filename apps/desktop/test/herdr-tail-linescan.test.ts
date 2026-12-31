import { afterAll, describe, expect, test } from 'bun:test'
import {
  appendFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import type { TranscriptIO } from '../src/main/herdr/parsers/types.ts'
import {
  adaptiveFirstChunkBytes,
  readLocalBackwardPage,
  UNIFIED_BYTE_WINDOW_THRESHOLD_BYTES,
} from '../src/main/herdr/transcript-byte-io.ts'
import {
  LineScanner,
  LineScanSlotPool,
} from '../src/main/herdr/transcript-linescan.ts'
import { createTranscriptTailReader } from '../src/main/herdr/transcript-tail.ts'

const tempDirs: string[] = []

function makeHome(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vela-c4-tail-')))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeLocalIO(homeDir: string): TranscriptIO {
  return {
    homeDir,
    isLocal: (on) => on === null,
    async readLines() {
      throw new Error('Unified byte-0 local tail MUST NOT call readLines!')
    },
    async listDir() {
      return []
    },
  }
}

function claudeLine(index: number, payload: string): string {
  return JSON.stringify({
    type: index % 2 === 0 ? 'user' : 'assistant',
    uuid: `u-${index}`,
    timestamp: new Date(1_700_000_000_000 + index * 1000).toISOString(),
    message: {
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: [{ type: 'text', text: `msg-${index} ${payload}` }],
    },
  })
}

function writeSyntheticJsonl(
  filePath: string,
  targetBytes: number,
  linePayloadBytes = 4096,
): { lineCount: number; fileBytes: number } {
  const pad = 'x'.repeat(linePayloadBytes)
  const chunks: string[] = []
  let bytes = 0
  let lineCount = 0
  while (bytes < targetBytes) {
    const line = `${claudeLine(lineCount, pad)}\n`
    chunks.push(line)
    bytes += Buffer.byteLength(line, 'utf8')
    lineCount += 1
  }
  writeFileSync(filePath, chunks.join(''), 'utf8')
  return { lineCount, fileBytes: bytes }
}

describe('Slice C4 Group 2: Unified 0-byte adaptive byte-window tail + 4-slot linescan', () => {
  test('adaptiveFirstChunkBytes follows min(2 MiB, max(64 KiB, want * 8 KiB)) and unified threshold is 0', () => {
    expect(UNIFIED_BYTE_WINDOW_THRESHOLD_BYTES).toBe(0)
    expect(adaptiveFirstChunkBytes(1)).toBe(64 * 1024)
    expect(adaptiveFirstChunkBytes(4)).toBe(64 * 1024)
    expect(adaptiveFirstChunkBytes(8)).toBe(64 * 1024)
    expect(adaptiveFirstChunkBytes(16)).toBe(128 * 1024)
    expect(adaptiveFirstChunkBytes(100)).toBe(800 * 1024)
    expect(adaptiveFirstChunkBytes(200)).toBe(1600 * 1024)
    expect(adaptiveFirstChunkBytes(256)).toBe(2 * 1024 * 1024)
    expect(adaptiveFirstChunkBytes(1000)).toBe(2 * 1024 * 1024)
  })

  test('reads 12 MiB and 80 MiB local transcripts from byte 0 with bounded adaptive bytesRead << fileSize', async () => {
    const home = makeHome()
    const projDir = join(home, '.claude', 'projects', 'demo')
    mkdirSync(projDir, { recursive: true })

    // 1. 12 MiB transcript (previously triggered a full 12 MiB read below the old 64 MiB cliff!)
    const file12 = join(projDir, 'session-12mb.jsonl')
    const meta12 = writeSyntheticJsonl(file12, 12 * 1024 * 1024, 2048)
    expect(meta12.fileBytes).toBeGreaterThanOrEqual(12 * 1024 * 1024)

    const probe1 = readLocalBackwardPage(file12, 'claude', undefined, 1)
    expect(probe1 && probe1 !== 'shrunk').toBe(true)
    if (!probe1 || probe1 === 'shrunk') throw new Error('expected page')
    expect(probe1.lines).toHaveLength(1)
    expect(probe1.bytesRead).toBeLessThanOrEqual(128 * 1024)
    expect(probe1.bytesRead).toBeLessThan(meta12.fileBytes / 50)
    expect(probe1.windowStartByte).toBeGreaterThan(0)

    const page200 = readLocalBackwardPage(file12, 'claude', undefined, 200)
    expect(page200 && page200 !== 'shrunk').toBe(true)
    if (!page200 || page200 === 'shrunk') throw new Error('expected page')
    expect(page200.lines.length).toBeGreaterThan(0)
    expect(page200.lines.length).toBeLessThanOrEqual(200)
    expect(page200.bytesRead).toBeLessThanOrEqual(2 * 1024 * 1024 + 64 * 1024)
    expect(page200.bytesRead).toBeLessThan(meta12.fileBytes / 5)

    // createTranscriptTailReader uses unified byte-0 mode by default without any largeThresholdBytes override
    // AND NEVER calls io.readLines()!
    const io = makeLocalIO(home)
    const reader12 = createTranscriptTailReader({
      binding: {
        kind: 'file',
        engine: 'claude',
        path: file12,
        sessionId: '11111111-2222-4333-8444-555555555555',
      },
      on: null,
      io,
      pageSize: 20,
    })
    const opened12 = await reader12.open()
    expect(opened12.hasEarlier).toBe(true)
    expect(opened12.messages.length).toBeGreaterThan(0)
    expect(opened12.messages.at(-1)?.text).toContain(
      `msg-${meta12.lineCount - 1}`,
    )

    // Append a new message and confirm incremental tail() picks it up cleanly.
    const nextLine = `${claudeLine(meta12.lineCount, 'appended-live')}\n`
    appendFileSync(file12, nextLine, 'utf8')
    const delta = await reader12.tail()
    expect(delta.messages.at(-1)?.text).toContain('appended-live')

    // Load earlier page cleanly.
    const countBefore = delta.messages.length
    const earlier = await reader12.loadEarlier()
    expect(earlier.messages.length).toBeGreaterThan(countBefore)

    // 2. 80 MiB transcript (real multi-tens-of-MiB disk I/O): verify bounded reads stay tiny!
    const file80 = join(projDir, 'session-80mb.jsonl')
    const meta80 = writeSyntheticJsonl(file80, 80 * 1024 * 1024, 16 * 1024)
    expect(meta80.fileBytes).toBeGreaterThanOrEqual(80 * 1024 * 1024)

    const probe80 = readLocalBackwardPage(file80, 'claude', undefined, 1)
    expect(probe80 && probe80 !== 'shrunk').toBe(true)
    if (!probe80 || probe80 === 'shrunk') throw new Error('expected page')
    expect(probe80.lines).toHaveLength(1)
    expect(probe80.bytesRead).toBeLessThanOrEqual(128 * 1024)
    expect(probe80.bytesRead).toBeLessThan(meta80.fileBytes / 500)

    const page80 = readLocalBackwardPage(file80, 'claude', undefined, 50)
    expect(page80 && page80 !== 'shrunk').toBe(true)
    if (!page80 || page80 === 'shrunk') throw new Error('expected page')
    expect(page80.lines.length).toBeGreaterThan(0)
    expect(page80.bytesRead).toBeLessThanOrEqual(1024 * 1024)
    expect(page80.bytesRead).toBeLessThan(meta80.fileBytes / 70)
    expect(page80.windowStartByte).toBeGreaterThan(0)
  }, 30_000)

  test('preserves local FS security hardening (symlink, hardlink, allowed root), truncation fingerprint reset, 8 MiB salvage, and local Agy step_index hydration', async () => {
    const home = makeHome()
    const projDir = join(home, '.claude', 'projects', 'sec')
    mkdirSync(projDir, { recursive: true })

    // 1. Symlink & hardlink rejection (fail-loud via O_NOFOLLOW / nlink === 1)
    const realTarget = join(projDir, 'real.jsonl')
    writeFileSync(realTarget, `${claudeLine(0, 'safe')}\n`, 'utf8')
    const symPath = join(projDir, 'sym.jsonl')
    symlinkSync(realTarget, symPath)
    expect(() =>
      readLocalBackwardPage(symPath, 'claude', undefined, 10),
    ).toThrow()

    const hardTarget = join(projDir, 'hard-a.jsonl')
    writeFileSync(hardTarget, `${claudeLine(0, 'hard')}\n`, 'utf8')
    const hardLink = join(projDir, 'hard-b.jsonl')
    linkSync(hardTarget, hardLink)
    expect(() =>
      readLocalBackwardPage(hardLink, 'claude', undefined, 10),
    ).toThrow()

    // 2. Truncation / rotation fingerprint detection resets from byte 0
    const rotPath = join(projDir, 'rotate.jsonl')
    writeFileSync(
      rotPath,
      `${claudeLine(0, 'alpha')}\n${claudeLine(1, 'beta')}\n`,
      'utf8',
    )
    const io = makeLocalIO(home)
    const rotReader = createTranscriptTailReader({
      binding: {
        kind: 'file',
        engine: 'claude',
        path: rotPath,
        sessionId: '22222222-2222-4333-8444-555555555555',
      },
      on: null,
      io,
      pageSize: 10,
    })
    const openedRot = await rotReader.open()
    expect(openedRot.messages.at(-1)?.text).toContain('beta')
    // Overwrite same-or-smaller size with completely different content at offset 0.
    truncateSync(rotPath, 0)
    writeFileSync(rotPath, `${claudeLine(0, 'fresh-rotated')}\n`, 'utf8')
    const afterRot = await rotReader.tail()
    expect(afterRot.messages).toHaveLength(1)
    expect(afterRot.messages[0]?.text).toContain('fresh-rotated')

    // 3. > 8 MiB single line salvage (64 KiB head + 4 KiB tail)
    const hugePath = join(projDir, 'huge-line.jsonl')
    const hugeText = `HEAD_MARKER_${'A'.repeat(9 * 1024 * 1024)}_TAIL_MARKER`
    writeFileSync(
      hugePath,
      `${claudeLine(0, 'before')}\n${claudeLine(1, hugeText)}\n`,
      'utf8',
    )
    const hugePage = readLocalBackwardPage(hugePath, 'claude', undefined, 10)
    expect(hugePage && hugePage !== 'shrunk').toBe(true)
    if (!hugePage || hugePage === 'shrunk') throw new Error('expected page')
    expect(hugePage.lines).toHaveLength(1)
    expect(hugePage.lines[0]?.text.length).toBeLessThan(128 * 1024)
    expect(hugePage.lines[0]?.text).toContain('"uuid":"u-1"')
    expect(hugePage.lines[0]?.text).toContain('Large tool output omitted')
    expect(hugePage.windowStartByte).toBeGreaterThan(0)
    // Subsequent earlier page reads line 0 cleanly.
    const beforeHuge = readLocalBackwardPage(
      hugePath,
      'claude',
      hugePage.windowStartByte,
      10,
    )
    expect(beforeHuge && beforeHuge !== 'shrunk').toBe(true)
    if (!beforeHuge || beforeHuge === 'shrunk') throw new Error('expected page')
    expect(beforeHuge.lines).toHaveLength(1)
    expect(beforeHuge.lines[0]?.text).toContain('before')

    // 4. Local Agy transcript_full.jsonl hydration by step_index in unified byte-0 mode
    const agyDir = join(
      home,
      '.gemini',
      'antigravity-cli',
      'brain',
      '11111111-2222-4333-8444-555555555555',
      '.system_generated',
      'logs',
    )
    mkdirSync(agyDir, { recursive: true })
    const compactPath = join(agyDir, 'transcript.jsonl')
    const fullPath = join(agyDir, 'transcript_full.jsonl')
    writeFileSync(
      compactPath,
      `${[
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          status: 'DONE',
          timestamp: '2026-12-25T00:00:00Z',
          content: '<USER_REQUEST>Explain caching</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          timestamp: '2026-12-25T00:00:01Z',
          truncated_fields: ['content'],
          content: 'short truncated...',
        }),
      ].join('\n')}\n`,
      'utf8',
    )
    writeFileSync(
      fullPath,
      `${JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        timestamp: '2026-12-25T00:00:01Z',
        content: 'FULL_HYDRATED_RESPONSE_FROM_TRANSCRIPT_FULL',
      })}\n`,
      'utf8',
    )
    const agyReader = createTranscriptTailReader({
      binding: {
        kind: 'file',
        engine: 'agy',
        path: compactPath,
        fullPath,
        sessionId: '11111111-2222-4333-8444-555555555555',
      },
      on: null,
      io,
      pageSize: 20,
    })
    const agyOpened = await agyReader.open()
    expect(
      agyOpened.messages.some((m) =>
        m.text.includes('FULL_HYDRATED_RESPONSE_FROM_TRANSCRIPT_FULL'),
      ),
    ).toBe(true)
  }, 20_000)

  test('LineScanner uses sync fast path <= 8 MiB and throttles 12 concurrent 10 MiB scans to <= 4 slots with coalescing & cancellation', async () => {
    const home = makeHome()
    const projDir = join(home, '.claude', 'projects', 'scan')
    mkdirSync(projDir, { recursive: true })

    // 1. Sync fast path (<= 8 MiB)
    const smallFile = join(projDir, 'small.jsonl')
    const smallMeta = writeSyntheticJsonl(smallFile, 2 * 1024 * 1024, 2048)
    const pool = new LineScanSlotPool(4)
    const scanner = new LineScanner<{ lines: number }>({
      pool,
      createState: () => ({ lines: 0 }),
      onLine: (state) => {
        state.lines += 1
      },
    })

    try {
      const syncRes = scanner.scan(smallFile)
      expect(syncRes.ready).toBe(true)
      expect(syncRes.scanning).toBe(false)
      expect(syncRes.state?.lines).toBe(smallMeta.lineCount)

      // Incremental append on cached sync entry only reads appended delta.
      appendFileSync(smallFile, `${claudeLine(9999, 'delta')}\n`, 'utf8')
      const incRes = scanner.scan(smallFile)
      expect(incRes.ready).toBe(true)
      expect(incRes.state?.lines).toBe(smallMeta.lineCount + 1)

      // Truncation resets cached state cleanly.
      truncateSync(smallFile, 0)
      writeFileSync(smallFile, `${claudeLine(0, 'only-one')}\n`, 'utf8')
      const resetRes = scanner.scan(smallFile)
      expect(resetRes.ready).toBe(true)
      expect(resetRes.state?.lines).toBe(1)

      // 2. 12 simultaneous large-file (> 8 MiB) scans throttled to max 4 slots!
      const largeFiles: Array<{ path: string; lineCount: number }> = []
      const single10MiB = join(projDir, 'template-10mb.jsonl')
      const tplMeta = writeSyntheticJsonl(single10MiB, 10 * 1024 * 1024, 4096)
      const tplBuf = await Bun.file(single10MiB).arrayBuffer()
      for (let i = 0; i < 12; i++) {
        const p = join(projDir, `large-${i}.jsonl`)
        writeFileSync(p, new Uint8Array(tplBuf))
        largeFiles.push({ path: p, lineCount: tplMeta.lineCount })
      }

      const promises: Promise<boolean>[] = []
      for (const item of largeFiles) {
        const first = scanner.scan(item.path)
        expect(first.scanning).toBe(true)
        expect(first.settled).toBeDefined()
        // Coalescing: a second scan() call for the exact same file shares the same in-flight promise!
        const dup = scanner.scan(item.path)
        expect(dup.scanning).toBe(true)
        expect(dup.settled).toBe(first.settled)
        promises.push(first.settled!)
      }

      const results = await Promise.all(promises)
      expect(results.every(Boolean)).toBe(true)
      expect(pool.peakActiveSlots).toBeLessThanOrEqual(4)
      expect(pool.peakActiveSlots).toBeGreaterThanOrEqual(2)
      expect(pool.activeSlots).toBe(0)
      expect(pool.queuedWaiters).toBe(0)

      for (const item of largeFiles) {
        const cached = scanner.getCachedState(item.path)
        expect(cached?.lines).toBe(item.lineCount)
      }

      // 3. Cancellation aborts queued/in-flight background scans cleanly with 0 leaks.
      const cancelPath = join(projDir, 'cancel-10mb.jsonl')
      writeFileSync(cancelPath, new Uint8Array(tplBuf))
      const started = scanner.scan(cancelPath)
      expect(started.scanning).toBe(true)
      scanner.cancel(cancelPath)
      const finished = await started.settled
      expect(finished).toBe(false)
      expect(pool.activeSlots).toBe(0)
      expect(pool.queuedWaiters).toBe(0)
    } finally {
      scanner.dispose()
      expect(pool.activeSlots).toBe(0)
      expect(pool.queuedWaiters).toBe(0)
    }
  }, 30_000)

  test('ByteWindowSource edge cases: cross-chunk UTF-8, partial-line completion, rolling 4 KiB append, rotation/delete, zstd paging, and remote upgrade', async () => {
    const home = makeHome()
    const claudeDir = join(home, '.claude', 'projects', 'edge-cases')
    const codexDir = join(home, '.codex', 'sessions', '2026', '12', '31')
    mkdirSync(claudeDir, { recursive: true })
    mkdirSync(codexDir, { recursive: true })
    const io = makeLocalIO(home)

    // 1. Cross-chunk 3-byte CJK & 4-byte emoji UTF-8 across backward/forward windows
    const utf8Path = join(claudeDir, 'utf8-chunks.jsonl')
    const emojiBlock = '🚀中文边界テスト😀'.repeat(120)
    const utf8Rows = Array.from({ length: 18 }, (_, i) =>
      claudeLine(i, emojiBlock),
    )
    writeFileSync(utf8Path, `${utf8Rows.join('\n')}\n`, 'utf8')
    const utf8Reader = createTranscriptTailReader({
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: 'utf8-edge',
        path: utf8Path,
        source: 'manual',
      },
      on: null,
      io,
      pageSize: 4,
      byteWindowTargetBytes: 4096,
    })
    const utf8Snap1 = await utf8Reader.open()
    expect(utf8Snap1.hasEarlier).toBe(true)
    expect(utf8Snap1.messages).toHaveLength(2)
    // Exact pageSize regression: loadEarlier with endByte must not count the trailing \n at lineEnd as an empty line.
    const exactPagePath = join(claudeDir, 'exact-page.jsonl')
    writeFileSync(
      exactPagePath,
      `${Array.from({ length: 12 }, (_, i) => claudeLine(i, `row-${i}`)).join('\n')}\n`,
      'utf8',
    )
    const exactReader = createTranscriptTailReader({
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: 'exact-page',
        path: exactPagePath,
        source: 'manual',
      },
      on: null,
      io,
      pageSize: 4,
    })
    const ep1 = await exactReader.open()
    expect(ep1.messages).toHaveLength(4)
    const ep2 = await exactReader.loadEarlier()
    expect(ep2.messages).toHaveLength(8)
    const ep3 = await exactReader.loadEarlier()
    expect(ep3.messages).toHaveLength(12)
    expect(ep3.hasEarlier).toBe(false)

    let utf8Snap = utf8Snap1
    while (utf8Snap.hasEarlier) utf8Snap = await utf8Reader.loadEarlier()
    expect(utf8Snap.messages).toHaveLength(18)
    for (let i = 0; i < 18; i++) {
      expect(utf8Snap.messages[i]?.text).toBe(`msg-${i} ${emojiBlock}`)
      expect(utf8Snap.messages[i]?.text).not.toContain('\uFFFD')
    }

    // 2. Half-line at initial EOF -> completed later, plus split multi-byte UTF-8 sequence across appends
    const halfPath = join(claudeDir, 'half-line.jsonl')
    const fullFirst = `${claudeLine(0, '你好世界🎉')}\n`
    const firstBuf = Buffer.from(fullFirst, 'utf8')
    const splitAt = firstBuf.indexOf(0xf0) + 2 // split right inside 4-byte emoji
    writeFileSync(halfPath, firstBuf.subarray(0, splitAt))
    const halfReader = createTranscriptTailReader({
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: 'half-edge',
        path: halfPath,
        source: 'manual',
      },
      on: null,
      io,
    })
    const emptyOpen = await halfReader.open()
    expect(emptyOpen.messages).toEqual([])
    expect(emptyOpen.totalLines).toBe(0)

    appendFileSync(halfPath, firstBuf.subarray(splitAt))
    const completed = await halfReader.tail()
    expect(completed.messages.map((m) => m.text)).toEqual(['msg-0 你好世界🎉'])

    // 3. Rapid sequential appends crossing 4 KiB rolling fingerprint boundary + structural sharing
    const appPath = join(claudeDir, 'rolling-fp.jsonl')
    writeFileSync(appPath, `${claudeLine(0, 'seed-0')}\n`, 'utf8')
    const appReader = createTranscriptTailReader({
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: 'rolling-fp',
        path: appPath,
        source: 'manual',
      },
      on: null,
      io,
    })
    const s0 = await appReader.open()
    expect(await appReader.tail()).toBe(s0)
    let prevSnap = s0
    for (let i = 1; i <= 25; i++) {
      appendFileSync(
        appPath,
        `${claudeLine(i, `step-${i}-${'a'.repeat(300)}`)}\n`,
        'utf8',
      )
      const next = await appReader.tail()
      expect(next.messages).toHaveLength(i + 1)
      expect(next.messages[0]).toBe(prevSnap.messages[0])
      prevSnap = next
    }

    // 4. Truncation, inode rotation, and delete+recreate reset cleanly
    truncateSync(appPath, 0)
    writeFileSync(appPath, `${claudeLine(100, 'truncated-fresh')}\n`, 'utf8')
    const afterTrunc = await appReader.tail()
    expect(afterTrunc.messages.map((m) => m.text)).toEqual([
      'msg-100 truncated-fresh',
    ])

    const rotatedTmp = join(claudeDir, 'rolling-fp.tmp')
    writeFileSync(rotatedTmp, `${claudeLine(101, 'rotated-inode')}\n`, 'utf8')
    renameSync(rotatedTmp, appPath)
    const afterRot = await appReader.tail()
    expect(afterRot.messages.map((m) => m.text)).toEqual([
      'msg-101 rotated-inode',
    ])

    unlinkSync(appPath)
    const afterDel = await appReader.tail()
    expect(afterDel.messages).toEqual([])
    writeFileSync(
      appPath,
      `${claudeLine(102, 'recreated-after-unlink')}\n`,
      'utf8',
    )
    const afterRecreate = await appReader.tail()
    expect(afterRecreate.messages.map((m) => m.text)).toEqual([
      'msg-102 recreated-after-unlink',
    ])

    // 5. .jsonl.zst lazy Buffer paging + UTF-8 preservation + archive replacement
    const zstPath = join(codexDir, 'edge-utf8.jsonl.zst')
    const mkCodexZst = (tag: string, count: number) =>
      zstdCompressSync(
        Buffer.from(
          `${Array.from({ length: count }, (_, i) =>
            JSON.stringify({
              type: 'event_msg',
              timestamp: `2026-12-31T00:00:${String(i).padStart(2, '0')}Z`,
              payload: { type: 'user_message', message: `${tag}-${i}-中文🚀` },
            }),
          ).join('\n')}\n`,
          'utf8',
        ),
      )
    writeFileSync(zstPath, mkCodexZst('v1', 9))
    const zstReader = createTranscriptTailReader({
      binding: {
        kind: 'file',
        engine: 'codex',
        sessionId: 'zst-edge',
        path: zstPath,
        source: 'manual',
      },
      on: null,
      io,
      pageSize: 3,
    })
    const z0 = await zstReader.open()
    expect(zstReader.getIdMode()).toBe('line')
    expect(z0.messages.map((m) => m.text)).toEqual([
      'v1-6-中文🚀',
      'v1-7-中文🚀',
      'v1-8-中文🚀',
    ])
    const z1 = await zstReader.loadEarlier()
    expect(z1.messages).toHaveLength(6)
    expect(z1.messages[0]?.text).toBe('v1-3-中文🚀')
    writeFileSync(zstPath, mkCodexZst('v2', 2))
    const z2 = await zstReader.tail()
    expect(z2.messages.map((m) => m.text)).toEqual([
      'v2-0-中文🚀',
      'v2-1-中文🚀',
    ])

    // 6. Remote ByteWindowSource seamless upgrade from file.read -> python3 byte-window on >64MB
    const remoteRel = '.claude/projects/edge-cases/remote-upgrade.jsonl'
    const remoteAbs = join(home, remoteRel)
    writeFileSync(
      remoteAbs,
      `${[claudeLine(0, 'remote-p1-中文'), claudeLine(1, 'remote-p2-🚀')].join('\n')}\n`,
      'utf8',
    )
    let over64 = false
    const remoteIo: TranscriptIO = {
      homeDir: home,
      isLocal: () => false,
      async readLines({ offset, limit }) {
        if (over64) throw new Error('file is over 64 MB')
        const raw = await Bun.file(remoteAbs).text()
        const rows = raw.trimEnd().split('\n')
        const slice = rows.slice(offset - 1, offset - 1 + limit)
        return {
          text: slice.length ? `${slice.join('\n')}\n` : '',
          first: offset,
          last: offset + slice.length - 1,
          lines: rows.length,
        }
      },
      async readLocalFile() {
        return null
      },
      async exec({ argv }) {
        const proc = Bun.spawn(argv, {
          cwd: home,
          env: { ...process.env, HOME: home },
          stdout: 'pipe',
          stderr: 'pipe',
        })
        const [stdout, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ])
        return { code, stdout, stderr }
      },
    }
    const remoteReader = createTranscriptTailReader({
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: 'rem-up',
        path: remoteRel,
        source: 'label',
      },
      on: 'remote-box',
      io: remoteIo,
      pageSize: 1,
    })
    const r0 = await remoteReader.open()
    expect(remoteReader.getIdMode()).toBe('line')
    expect(r0.messages.map((m) => m.text)).toEqual(['msg-1 remote-p2-🚀'])

    over64 = true
    appendFileSync(
      remoteAbs,
      `${claudeLine(2, 'remote-p3-after-upgrade')}\n`,
      'utf8',
    )
    const r1 = await remoteReader.tail()
    expect(remoteReader.getIdMode()).toBe('byte')
    expect(r1.messages.map((m) => m.text)).toEqual([
      'msg-2 remote-p3-after-upgrade',
    ])
    const r2 = await remoteReader.loadEarlier()
    expect(r2.messages.map((m) => m.text)).toEqual([
      'msg-1 remote-p2-🚀',
      'msg-2 remote-p3-after-upgrade',
    ])
  })
})
