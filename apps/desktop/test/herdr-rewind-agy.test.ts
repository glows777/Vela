/**
 * Focused unit tests for Antigravity (`agy`) native double-`Esc` chat-only
 * rewind, transcript-mode detection & fallback, header/row verification
 * guardrails, and non-Git Retry / Edit-and-Resend (`main/herdr/rewind-agy.ts`).
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HerdrCheckpointStore } from '../src/main/herdr/checkpoints.ts'
import {
  executeAgyRewindMode,
  isAgyTranscriptModeScreen,
  parseAgyRewindSelectedRow,
} from '../src/main/herdr/rewind-agy.ts'
import type { HerdrPromptDeliveryClient } from '../src/main/herdr/submit-guard.ts'
import type { HerdrTerminal } from '../src/shared/herdr.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createGitRepo(): string {
  const dir = makeTempDir('vela-agy-rw-git-')
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@vela.local'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Vela Test'], { cwd: dir })
  writeFileSync(join(dir, 'app.ts'), 'export const v = 1\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir })
  return dir
}

function makeAgyTerminal(address: string, cwd: string): HerdrTerminal {
  return {
    address,
    machine: null,
    name: 'agy',
    state: 'live',
    pid: 4242,
    cwd,
    argv: ['agy'],
    labels: {},
    status: { state: 'done', app: 'antigravity' },
    started_at: '2026-12-30T00:00:00.000Z',
    turn: 2,
  }
}

const FAST_TIMING = {
  sendEnterDelayMs: 0,
  doubleEscDelayMs: 0,
  openPollMs: 1,
  openTimeoutMs: 10,
  selectSettleMs: 0,
  confirmSettleMs: 0,
}

type FakeAgyMode =
  | 'inline-chat-only'
  | 'fullscreen-transcript'
  | 'legacy-full-on-esc'
  | 'legacy-no-esc'

function createAgyTuiHarness(options: {
  mode: FakeAgyMode
  rows: string[]
  forceMismatch?: boolean
  scrollbackPrefix?: string
  narrowTranscriptFooter?: boolean
  onFullRewindConfirm?: () => void
  onChatOnlyConfirm?: () => void
  failTrailingCtrlU?: boolean
}) {
  let screenState: 'idle' | 'chat-only' | 'full' | 'transcript' = 'idle'
  let cursor = options.rows.length - 1
  let escArmed = false
  let confirmed = false
  const keyLog: string[][] = []
  const attachWrites: string[] = []

  const client: HerdrPromptDeliveryClient = {
    getSnapshot: () => ({ terminals: [] }),
    send: async () => ({
      turn: 3,
      started: true,
      status: { state: 'working', app: 'antigravity' },
    }),
    attach: async () => ({
      automaticInput: true,
      write: (data: string | Uint8Array) => {
        attachWrites.push(
          typeof data === 'string' ? data : Buffer.from(data).toString('utf8'),
        )
      },
      close: async () => {},
    }),
    keys: async (_addr, keys) => {
      keyLog.push([...keys])
      if (
        options.failTrailingCtrlU &&
        confirmed &&
        keys.length === 1 &&
        keys[0] === 'ctrl+u'
      ) {
        throw new Error('simulated trailing ctrl+u error')
      }
      if (keys.length === 1 && keys[0] === 'esc') {
        if (screenState !== 'idle') {
          screenState = 'idle'
          escArmed = false
          return
        }
        if (!escArmed) {
          escArmed = true
          return
        }
        escArmed = false
        if (options.mode === 'inline-chat-only') {
          screenState = 'chat-only'
          cursor = options.rows.length - 1
        } else if (options.mode === 'fullscreen-transcript') {
          screenState = 'transcript'
        } else if (options.mode === 'legacy-full-on-esc') {
          screenState = 'full'
          cursor = options.rows.length - 1
        }
        return
      }
      escArmed = false
      if (keys.length === 1 && keys[0] === 'enter') {
        if (screenState === 'idle' && attachWrites.at(-1) === '/rewind') {
          screenState = 'full'
          cursor = options.rows.length - 1
        } else if (screenState === 'chat-only') {
          screenState = 'idle'
          confirmed = true
          options.onChatOnlyConfirm?.()
        } else if (screenState === 'full') {
          screenState = 'idle'
          confirmed = true
          options.onFullRewindConfirm?.()
        }
        return
      }
      if (
        (screenState === 'chat-only' || screenState === 'full') &&
        keys.every((k) => k === 'up')
      ) {
        cursor = Math.max(0, cursor - keys.length)
      }
    },
    readScreen: async () => {
      const prefix = options.scrollbackPrefix
        ? `${options.scrollbackPrefix}\n`
        : ''
      if (screenState === 'transcript') {
        const footer = options.narrowTranscriptFooter
          ? [
              '  transcript  ↑/↓ scroll · [ ] prev/next',
              '  prompt · c copy · r rewind · / search',
              '  g/G top/bottom · esc close',
            ]
          : [
              '  transcript  ↑/↓ scroll · [ ] prev/next prompt · c copy prompt · r rewind · / search · g/G top/bottom · esc close',
            ]
        return {
          text: [
            `${prefix}> First prompt`,
            '  Reply',
            '────────────────────────────────────────────',
            '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
            '────────────────────────────────────────────',
            ...footer,
            '? for shortcuts',
          ].join('\n'),
          complete: true,
          how: 'screen',
          why: null,
        }
      }
      if (screenState === 'chat-only' || screenState === 'full') {
        const header =
          screenState === 'chat-only'
            ? 'Rewind Conversation (chat only)\nWorkspace and artifact files are left untouched.'
            : 'Rewind Conversation'
        const body = options.rows
          .map((row, idx) => {
            const label =
              options.forceMismatch &&
              idx === cursor &&
              idx < options.rows.length - 1
                ? 'WRONG ROW TEXT'
                : row
            return idx === cursor ? `> ${label}` : `  ${label}`
          })
          .join('\n')
        return {
          text: `${prefix}────────────────────────────────────────────\n>\n────────────────────────────────────────────\n${header}\n\n${body}\n\nKeyboard: ↑/↓ Navigate  enter Select  esc Cancel`,
          complete: true,
          how: 'screen',
          why: null,
        }
      }
      return {
        text: [
          `${prefix}────────────────────────────────────────────`,
          '>',
          '────────────────────────────────────────────',
          escArmed ? '  press esc again to rewind' : '',
          '? for shortcuts',
        ]
          .filter(Boolean)
          .join('\n'),
        complete: true,
        how: 'screen',
        why: null,
      }
    },
  }

  return {
    client,
    keyLog,
    attachWrites,
    getScreenState: () => screenState,
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('agy native double-Esc chat-only rewind', () => {
  test('validates only the single bottom-most anchored header and rejects scrollback or mismatched pickers', () => {
    const chatOnlyOverScrollback = [
      '> Please check Rewind Conversation behavior',
      '  Rewind Conversation',
      '  > Old scrollback quote',
      '────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────',
      'Rewind Conversation (chat only)',
      'Workspace and artifact files are left untouched.',
      '',
      '  First prompt',
      '> Second prompt',
      '  (current)',
      'Keyboard: ↑/↓ Navigate  enter Select  esc Cancel',
    ].join('\n')

    expect(
      parseAgyRewindSelectedRow(chatOnlyOverScrollback, { chatOnly: true }),
    ).toBe('Second prompt')
    // Must NEVER climb past active `(chat only)` picker to match scrollback `Rewind Conversation`.
    expect(
      parseAgyRewindSelectedRow(chatOnlyOverScrollback, { chatOnly: false }),
    ).toBeNull()

    // Symmetric safety case: active full `/rewind` below scrollback `Rewind Conversation (chat only)`.
    const fullOverChatOnlyScrollback = [
      '  Rewind Conversation (chat only)',
      '  Workspace and artifact files are left untouched.',
      '────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────',
      'Rewind Conversation',
      '  First prompt',
      '> Second prompt',
      '  (current)',
      'Keyboard: ↑/↓ Navigate  enter Select  esc Cancel',
    ].join('\n')

    expect(
      parseAgyRewindSelectedRow(fullOverChatOnlyScrollback, { chatOnly: true }),
    ).toBeNull()
    expect(
      parseAgyRewindSelectedRow(fullOverChatOnlyScrollback, {
        chatOnly: false,
      }),
    ).toBe('Second prompt')

    // Unanchored prose must never match as a full picker header.
    const unanchoredProse = [
      'Rewind Conversation (chat only) leaves files untouched',
      '> Second prompt',
      '  (current)',
    ].join('\n')
    expect(
      parseAgyRewindSelectedRow(unanchoredProse, { chatOnly: false }),
    ).toBeNull()
    expect(
      parseAgyRewindSelectedRow(unanchoredProse, { chatOnly: true }),
    ).toBeNull()

    // Scrollback header above a live input box or idle chrome must return null (no picker open).
    const idleWithScrollbackHeader = [
      'Rewind Conversation (chat only)',
      '> Second prompt',
      '────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────',
      '? for shortcuts',
    ].join('\n')
    expect(
      parseAgyRewindSelectedRow(idleWithScrollbackHeader, { chatOnly: true }),
    ).toBeNull()
    expect(parseAgyRewindSelectedRow(idleWithScrollbackHeader)).toBeNull()
  })

  test('detects wrapped narrow-pane transcript mode while ignoring scrollback quotes above the live input box', () => {
    const wrappedTranscript = [
      '> First prompt',
      '────────────────────────────────────────────',
      '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
      '────────────────────────────────────────────',
      '\x1b[2m  transcript  ↑/↓ scroll · [ ] prev/next',
      '  prompt · c copy prompt · r rewind · / search',
      '  g/G top/bottom · esc close\x1b[0m',
      '? for shortcuts',
    ].join('\n')
    expect(isAgyTranscriptModeScreen(wrappedTranscript)).toBe(true)

    const idleQuotingTranscriptHelp = [
      'Assistant:',
      '  transcript  ↑/↓ scroll · [ ] prev/next prompt · r rewind · esc close',
      '────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────',
      '? for shortcuts',
    ].join('\n')
    expect(isAgyTranscriptModeScreen(idleQuotingTranscriptHelp)).toBe(false)
    expect(isAgyTranscriptModeScreen('>\n  press esc again to rewind')).toBe(
      false,
    )
  })

  test('non-Git conversation rewind succeeds via double-Esc without touching files or invoking /rewind', async () => {
    const nonGitDir = makeTempDir('vela-agy-nongit-')
    const shadowDir = makeTempDir('vela-agy-shadow-')
    writeFileSync(join(nonGitDir, 'notes.md'), 'keep untouched\n', 'utf8')
    const checkpoints = new HerdrCheckpointStore({ baseDir: shadowDir })
    let chatOnlyConfirmed = 0
    let fullConfirmed = 0

    const harness = createAgyTuiHarness({
      mode: 'inline-chat-only',
      rows: ['First prompt', 'Second prompt', '(current)'],
      onChatOnlyConfirm: () => {
        chatOnlyConfirmed++
      },
      onFullRewindConfirm: () => {
        fullConfirmed++
      },
    })

    const res = await executeAgyRewindMode({
      client: harness.client,
      checkpoints,
      terminal: makeAgyTerminal('t-agy-nongit', nonGitDir),
      cwd: nonGitDir,
      mode: 'conversation',
      back: 1,
      targetText: 'Second prompt',
      codeCheckpoint: null,
      sleep: async () => {},
      timing: FAST_TIMING,
      mapRestoreError: (err) => ({
        ok: false,
        code: 'rewind_failed',
        message: String(err),
      }),
    })

    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.mode).toBe('conversation')
      expect(res.filesChanged).toBe(0)
    }
    expect(chatOnlyConfirmed).toBe(1)
    expect(fullConfirmed).toBe(0)
    expect(harness.attachWrites).toEqual([])
    expect(harness.keyLog).toEqual([
      ['ctrl+u'],
      ['esc'],
      ['esc'],
      ['up'],
      ['enter'],
      ['ctrl+u'],
    ])
    expect(readFileSync(join(nonGitDir, 'notes.md'), 'utf8')).toBe(
      'keep untouched\n',
    )
  })

  test('chat-only row mismatch aborts cleanly with Esc and NEVER falls back to /rewind', async () => {
    const repo = createGitRepo()
    const shadowDir = makeTempDir('vela-agy-shadow-')
    const checkpoints = new HerdrCheckpointStore({ baseDir: shadowDir })
    let fullConfirmed = 0

    const harness = createAgyTuiHarness({
      mode: 'inline-chat-only',
      rows: ['First prompt', 'Second prompt', '(current)'],
      forceMismatch: true,
      onFullRewindConfirm: () => {
        fullConfirmed++
      },
    })

    const res = await executeAgyRewindMode({
      client: harness.client,
      checkpoints,
      terminal: makeAgyTerminal('t-agy-git', repo),
      cwd: repo,
      mode: 'conversation',
      back: 1,
      targetText: 'Second prompt',
      codeCheckpoint: null,
      sleep: async () => {},
      timing: FAST_TIMING,
      mapRestoreError: (err) => ({
        ok: false,
        code: 'rewind_failed',
        message: String(err),
      }),
    })

    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.code).toBe('rewind_failed')
    expect(fullConfirmed).toBe(0)
    expect(harness.attachWrites).toEqual([])
    expect(harness.getScreenState()).toBe('idle')
    expect(harness.keyLog).toEqual([
      ['ctrl+u'],
      ['esc'],
      ['esc'],
      ['up'],
      ['esc'],
    ])
  })

  test('full-screen transcript mode (even wrapped or with chat-only scrollback) exits cleanly with Esc and falls back to Git shadow + /rewind inside Git', async () => {
    const repo = createGitRepo()
    const shadowDir = makeTempDir('vela-agy-shadow-')
    writeFileSync(join(repo, 'app.ts'), 'export const v = 2 // keep\n', 'utf8')
    const checkpoints = new HerdrCheckpointStore({ baseDir: shadowDir })

    const harness = createAgyTuiHarness({
      mode: 'fullscreen-transcript',
      rows: ['First prompt', 'Second prompt', '(current)'],
      narrowTranscriptFooter: true,
      scrollbackPrefix: 'Rewind Conversation (chat only)\n> Second prompt',
      onFullRewindConfirm: () => {
        writeFileSync(join(repo, 'app.ts'), 'export const v = 1\n', 'utf8')
      },
    })

    const res = await executeAgyRewindMode({
      client: harness.client,
      checkpoints,
      terminal: makeAgyTerminal('t-agy-full-git', repo),
      cwd: repo,
      mode: 'conversation',
      back: 1,
      targetText: 'Second prompt',
      codeCheckpoint: null,
      sleep: async () => {},
      timing: FAST_TIMING,
      mapRestoreError: (err) => ({
        ok: false,
        code: 'rewind_failed',
        message: String(err),
      }),
    })

    expect(res.ok).toBe(true)
    expect(harness.getScreenState()).toBe('idle')
    expect(harness.attachWrites).toEqual(['/rewind'])
    expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe(
      'export const v = 2 // keep\n',
    )
    expect(harness.keyLog).toEqual([
      ['ctrl+u'],
      ['esc'],
      ['esc'],
      ['esc'],
      ['ctrl+u'],
      ['enter'],
      ['up'],
      ['enter'],
      ['ctrl+u'],
    ])
  })

  test('full-screen transcript mode outside Git exits transcript mode cleanly and returns actionable altScreenMode error', async () => {
    const nonGitDir = makeTempDir('vela-agy-full-nongit-')
    const shadowDir = makeTempDir('vela-agy-shadow-')
    const checkpoints = new HerdrCheckpointStore({ baseDir: shadowDir })

    const harness = createAgyTuiHarness({
      mode: 'fullscreen-transcript',
      rows: ['First prompt', 'Second prompt', '(current)'],
      narrowTranscriptFooter: true,
      scrollbackPrefix: 'Rewind Conversation (chat only)\n> Second prompt',
    })

    const res = await executeAgyRewindMode({
      client: harness.client,
      checkpoints,
      terminal: makeAgyTerminal('t-agy-full-nongit', nonGitDir),
      cwd: nonGitDir,
      mode: 'conversation',
      back: 1,
      targetText: 'Second prompt',
      codeCheckpoint: null,
      sleep: async () => {},
      timing: FAST_TIMING,
      mapRestoreError: (err) => ({
        ok: false,
        code: 'rewind_failed',
        message: String(err),
      }),
    })

    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.code).toBe('unsupported_agent')
      expect(res.message).toContain('altScreenMode')
    }
    expect(harness.getScreenState()).toBe('idle')
    expect(harness.attachWrites).toEqual([])
  })

  test('older agy opening full file-reverting picker on double-Esc is dismissed with Esc before fallback or non-Git refusal', async () => {
    const nonGitDir = makeTempDir('vela-agy-legacy-nongit-')
    const repo = createGitRepo()
    const shadowDir = makeTempDir('vela-agy-shadow-')
    writeFileSync(join(repo, 'app.ts'), 'export const v = 3 // keep\n', 'utf8')
    const checkpoints = new HerdrCheckpointStore({ baseDir: shadowDir })

    // Outside Git: dismisses full picker via Esc so terminal returns to idle, refuses cleanly.
    const nonGitHarness = createAgyTuiHarness({
      mode: 'legacy-full-on-esc',
      rows: ['First prompt', 'Second prompt', '(current)'],
    })
    const ngRes = await executeAgyRewindMode({
      client: nonGitHarness.client,
      checkpoints,
      terminal: makeAgyTerminal('t-agy-legacy-ng', nonGitDir),
      cwd: nonGitDir,
      mode: 'conversation',
      back: 1,
      targetText: 'Second prompt',
      codeCheckpoint: null,
      sleep: async () => {},
      timing: FAST_TIMING,
      mapRestoreError: (err) => ({
        ok: false,
        code: 'rewind_failed',
        message: String(err),
      }),
    })
    expect(ngRes.ok).toBe(false)
    if (!ngRes.ok) expect(ngRes.code).toBe('unsupported_agent')
    expect(nonGitHarness.getScreenState()).toBe('idle')
    expect(nonGitHarness.attachWrites).toEqual([])

    // Inside Git: dismisses full picker first, then snapshots Git and runs clean /rewind + restore.
    const gitHarness = createAgyTuiHarness({
      mode: 'legacy-full-on-esc',
      rows: ['First prompt', 'Second prompt', '(current)'],
      onFullRewindConfirm: () => {
        writeFileSync(join(repo, 'app.ts'), 'export const v = 1\n', 'utf8')
      },
    })
    const gitRes = await executeAgyRewindMode({
      client: gitHarness.client,
      checkpoints,
      terminal: makeAgyTerminal('t-agy-legacy-git', repo),
      cwd: repo,
      mode: 'conversation',
      back: 1,
      targetText: 'Second prompt',
      codeCheckpoint: null,
      sleep: async () => {},
      timing: FAST_TIMING,
      mapRestoreError: (err) => ({
        ok: false,
        code: 'rewind_failed',
        message: String(err),
      }),
    })
    expect(gitRes.ok).toBe(true)
    expect(gitHarness.getScreenState()).toBe('idle')
    expect(gitHarness.attachWrites).toEqual(['/rewind'])
    expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe(
      'export const v = 3 // keep\n',
    )
  })

  test('idle screen with scrollback Rewind Conversation header never triggers false open or prompt submission', async () => {
    const nonGitDir = makeTempDir('vela-agy-scrollback-idle-')
    const shadowDir = makeTempDir('vela-agy-shadow-')
    const checkpoints = new HerdrCheckpointStore({ baseDir: shadowDir })

    const harness = createAgyTuiHarness({
      mode: 'legacy-no-esc',
      rows: ['First prompt', 'Second prompt', '(current)'],
      scrollbackPrefix:
        'Rewind Conversation (chat only)\n> Second prompt\n  (current)',
    })

    const res = await executeAgyRewindMode({
      client: harness.client,
      checkpoints,
      terminal: makeAgyTerminal('t-agy-idle-sb', nonGitDir),
      cwd: nonGitDir,
      mode: 'conversation',
      back: 1,
      targetText: 'Second prompt',
      codeCheckpoint: null,
      sleep: async () => {},
      timing: FAST_TIMING,
      mapRestoreError: (err) => ({
        ok: false,
        code: 'rewind_failed',
        message: String(err),
      }),
    })

    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.code).toBe('unsupported_agent')
    // Must NEVER send `up` or `enter` when only scrollback matched.
    expect(harness.keyLog).toEqual([['ctrl+u'], ['esc'], ['esc']])
  })

  test('trailing ctrl+u error after chat-only Enter still returns ok', async () => {
    const nonGitDir = makeTempDir('vela-agy-trailing-')
    const shadowDir = makeTempDir('vela-agy-shadow-')
    const checkpoints = new HerdrCheckpointStore({ baseDir: shadowDir })

    const harness = createAgyTuiHarness({
      mode: 'inline-chat-only',
      rows: ['First prompt', 'Second prompt', '(current)'],
      failTrailingCtrlU: true,
    })

    const res = await executeAgyRewindMode({
      client: harness.client,
      checkpoints,
      terminal: makeAgyTerminal('t-agy-trailing', nonGitDir),
      cwd: nonGitDir,
      mode: 'conversation',
      back: 1,
      targetText: 'Second prompt',
      codeCheckpoint: null,
      sleep: async () => {},
      timing: FAST_TIMING,
      mapRestoreError: (err) => ({
        ok: false,
        code: 'rewind_failed',
        message: String(err),
      }),
    })

    expect(res.ok).toBe(true)
  })
})
