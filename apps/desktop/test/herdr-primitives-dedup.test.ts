import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applySgrCellStyle,
  consumeStyledEscape,
  findVisibleCharOffset,
  matchSgrCodesAt,
  type SgrCellStyle,
  skipStyledAnsi,
  stripAnsi,
} from '../src/main/herdr/ansi.ts'
import { readAttachSnapshot } from '../src/main/herdr/attach-snapshot.ts'
import { MAX_FD_ENTRIES, scanLsofFieldOutput } from '../src/main/herdr/lsof.ts'
import {
  isStrictlyInside,
  readLocalBoundedNoFollow,
} from '../src/main/herdr/safe-fs.ts'
import {
  capTextWithTail,
  finalizeScrolledPreviewSnapshot,
  joinWrappedPreviewLines,
  splitStyledScreenLines,
  stitchScrolled,
} from '../src/main/herdr/screen-stitch.ts'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vela-herdr-prim-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Herdr ANSI primitives (ansi.ts)', () => {
  test('preserves exact escape-sequence coverage across basic, screen, and styled profiles', () => {
    const sample =
      '\x18\x1b(B\x1b[32mgreen\x1b[38:2::0:255:0mcolon\x1b]8;;https://velab.si\x07link\x1b]8;;\x1b\\\x1b[0m'
    // basic: standard CSI + OSC only (preserves CAN \x18, G0 charset, and colon-form CSI)
    expect(stripAnsi(sample, 'basic')).toBe(
      '\x18\x1b(Bgreen\x1b[38:2::0:255:0mcolonlink',
    )
    // screen: full ECMA-48 CSI (incl. colon-form), OSC, and charset, preserving \x18
    expect(stripAnsi(sample, 'screen')).toBe('\x18greencolonlink')
    // styled (default): also strips \x18 CAN control
    expect(stripAnsi(sample)).toBe('greencolonlink')

    // Multi-line OSC is stripped by basic/screen, while styled keeps OSC single-line bounded
    const multilineOsc = '\x1b]0;first\nsecond\x07visible'
    expect(stripAnsi(multilineOsc, 'basic')).toBe('visible')
    expect(stripAnsi(multilineOsc, 'screen')).toBe('visible')
    expect(stripAnsi(multilineOsc, 'styled')).toBe(multilineOsc)
  })

  test('tracks SGR cell attributes without misinterpreting 256-color/truecolor subparameters', () => {
    const style: SgrCellStyle = {
      faint: false,
      italic: false,
      fg: false,
      bg: false,
    }
    // 48;5;3 sets bg only (must NOT treat parameter 3 as italic!)
    // 58;2;2;3;4 sets underline color only (must NOT treat 2 or 3 as faint/italic!)
    const sgr1 = '\x1b[48;5;3;58;2;2;3;4m'
    const sgr2 = '\x1b[2;3;38;2;10;20;30m'
    const sgr3 = '\x1b[m'
    const line = `${sgr1}A${sgr2}B${sgr3}C`
    expect(consumeStyledEscape(line, 0, style)).toBe(sgr1.length)
    expect(style).toEqual({ faint: false, italic: false, fg: false, bg: true })

    const sgr2At = sgr1.length + 1
    expect(consumeStyledEscape(line, sgr2At, style)).toBe(sgr2.length)
    expect(style).toEqual({ faint: true, italic: true, fg: true, bg: true })

    const sgr3At = sgr2At + sgr2.length + 1
    expect(matchSgrCodesAt(line, sgr3At)).toEqual({
      length: sgr3.length,
      codes: [0],
    })
    applySgrCellStyle(style, [0])
    expect(style).toEqual({
      faint: false,
      italic: false,
      fg: false,
      bg: false,
    })

    // Non-SGR escape sequences advance via skipStyledAnsi without mutating style
    const oscAndCursor = '\x1b]0;title\x07\x1b[2K  ❯ draft'
    expect(skipStyledAnsi(oscAndCursor, 0)).toBe(10)
    const firstVisible = findVisibleCharOffset(
      oscAndCursor,
      (ch) => !/\s/.test(ch),
    )
    expect(oscAndCursor[firstVisible]).toBe('❯')
  })
})

describe('Herdr screen stitching & tail capping (screen-stitch.ts)', () => {
  test('splits styled screen rows, unwraps CJK soft-wraps, and stitches scrolled thinking/prose', () => {
    expect(splitStyledScreenLines('a\nb\nc\n\n')).toBeNull()
    const split = splitStyledScreenLines(
      '\x1b[2mrow1\x1b[0m  \nrow2\nrow3\nrow4\n   \n',
    )
    expect(split).toEqual({
      rawLines: ['\x1b[2mrow1\x1b[0m', 'row2', 'row3', 'row4'],
      cleanLines: ['row1', 'row2', 'row3', 'row4'],
    })

    // Width 10: 5 CJK chars = visualWidth 10 >= 8 -> unwraps without newline
    const joined = joinWrappedPreviewLines(
      [
        { text: '这是一段测', rawClean: '这是一段测' },
        { text: '试文本', rawClean: '试文本' },
        { text: 'next line', rawClean: 'next line' },
      ],
      10,
    )
    expect(joined).toBe('这是一段测试文本\nnext line')

    // Ambiguous anchor fails closed
    expect(
      stitchScrolled('alpha beta\nalpha beta', 'alpha beta\ngamma'),
    ).toBeNull()
    expect(
      stitchScrolled(
        'line one\nanchor row\nold tail',
        'anchor row\nold tail plus',
      ),
    ).toBe('line one\nanchor row\nold tail plus')

    const capped = capTextWithTail('hello world', undefined, undefined, 5)
    expect(capped).toEqual({ text: 'hello', tail: 'world' })

    const finalized = finalizeScrolledPreviewSnapshot({
      visibleProse: 'anchor prose\nmore output',
      visibleThinking: '',
      scrolled: true,
      previous: {
        text: 'prefix line\nanchor prose',
        thinking: 'kept thinking',
      },
      maxBytes: 1024,
    })
    expect(finalized).toEqual({
      text: 'prefix line\nanchor prose\nmore output',
      thinking: 'kept thinking',
    })
  })
})

describe('Herdr observe-attach snapshot reader (attach-snapshot.ts)', () => {
  test('unrefs both hardTimer and idleTimer on streamed chunks and closes handle', async () => {
    const timerSpy = spyOn(globalThis, 'setTimeout')
    const activeAborts = new Set<() => void>()
    let closed = 0
    const acked: number[] = []

    try {
      const snapshot = await readAttachSnapshot({
        terminal: { address: 'local:pane-1', cols: 100, rows: 30 },
        idleMs: 15,
        timeoutMs: 250,
        activeAborts,
        isStopped: () => false,
        attach: async (_req, handlers) => {
          queueMicrotask(() => {
            handlers.onData(Buffer.from('first row\n'))
            handlers.onData(Buffer.from('second row\n'))
          })
          return {
            terminal: {} as never,
            automaticInput: false,
            resizeNotifications: false,
            write: () => {},
            resize: () => {},
            focus: () => {},
            ack: (n) => acked.push(n),
            close: async () => {
              closed++
            },
          }
        },
      })

      expect(snapshot).toEqual({
        text: 'first row\nsecond row\n',
        reason: 'idle',
      })
      expect(acked).toEqual([21])
      expect(closed).toBe(1)
      expect(activeAborts.size).toBe(0)

      const matchedTimers = timerSpy.mock.calls
        .map(([, delay], idx) => ({
          delay,
          timer: timerSpy.mock.results[idx]?.value as
            | ReturnType<typeof setTimeout>
            | undefined,
        }))
        .filter((entry) => entry.delay === 250 || entry.delay === 15)

      expect(matchedTimers.some((t) => t.delay === 250)).toBe(true)
      expect(matchedTimers.filter((t) => t.delay === 15).length).toBe(2)
      for (const { timer } of matchedTimers) {
        expect(timer?.hasRef()).toBe(false)
      }
    } finally {
      timerSpy.mockRestore()
    }
  })
})

describe('Herdr safe-fs & lsof primitives (safe-fs.ts, lsof.ts)', () => {
  test('enforces strict path containment, bounded head/tail reads, and rejects symlinks/directories/FIFOs', () => {
    const root = makeTempDir()
    expect(isStrictlyInside(root, root)).toBe(false)
    expect(isStrictlyInside(root, `${root}-sibling/file.jsonl`)).toBe(false)
    expect(isStrictlyInside(root, join(root, '..', 'outside'))).toBe(false)
    expect(isStrictlyInside(root, join(root, 'nested', 'file.jsonl'))).toBe(
      true,
    )

    const regular = join(root, 'regular.jsonl')
    writeFileSync(regular, 'line-1\nline-2\nline-3\n')
    expect(readLocalBoundedNoFollow(regular, 1024)).toBe(
      'line-1\nline-2\nline-3\n',
    )
    expect(readLocalBoundedNoFollow(regular, 10)).toBe('line-1\nlin')
    expect(
      readLocalBoundedNoFollow(regular, 10, { rejectOversize: true }),
    ).toBeNull()
    expect(readLocalBoundedNoFollow(regular, 10, { fromTail: true })).toBe(
      'line-3\n',
    )

    const empty = join(root, 'empty.jsonl')
    writeFileSync(empty, '')
    expect(readLocalBoundedNoFollow(empty, 64)).toBe('')
    expect(
      readLocalBoundedNoFollow(empty, 64, { emptyAsNull: true }),
    ).toBeNull()

    const link = join(root, 'symlink.jsonl')
    symlinkSync(regular, link)
    expect(readLocalBoundedNoFollow(link, 1024)).toBeNull()

    const subdir = join(root, 'dir')
    mkdirSync(subdir)
    expect(readLocalBoundedNoFollow(subdir, 1024)).toBeNull()

    if (process.platform !== 'win32') {
      const fifo = join(root, 'pipe.fifo')
      expect(
        spawnSync('/bin/sh', ['-c', 'mkfifo -- "$1"', '_', fifo]).status,
      ).toBe(0)
      const t0 = Date.now()
      expect(readLocalBoundedNoFollow(fifo, 1024)).toBeNull()
      expect(Date.now() - t0).toBeLessThan(200)
    }
  })

  test('validates lsof -F framing, orphan tags, PID allowlists, and descriptor caps', () => {
    const seen: string[] = []
    expect(
      scanLsofFieldOutput('p42\nf3\naw\nn/tmp/a\n', {
        allowPid: (pid) => pid === 42,
        rejectOrphanTags: new Set(['a', 'n']),
        onDescriptor: (rec) => {
          seen.push(`${rec.pid}:${rec.fd}:${rec.access}:${rec.name}`)
          return true
        },
      }),
    ).toBe(true)
    expect(seen).toEqual(['42:3:w:/tmp/a'])

    // Rejects missing trailing newline, descriptor before pid, orphan field tag, or disallowed pid
    expect(
      scanLsofFieldOutput('p42\nf3\nn/tmp/a', { onDescriptor: () => true }),
    ).toBe(false)
    expect(
      scanLsofFieldOutput('f3\nn/tmp/a\n', { onDescriptor: () => true }),
    ).toBe(false)
    expect(
      scanLsofFieldOutput('p42\nn/tmp/a\n', {
        rejectOrphanTags: new Set(['n']),
        onDescriptor: () => true,
      }),
    ).toBe(false)
    expect(MAX_FD_ENTRIES).toBe(4096)
  })
})
