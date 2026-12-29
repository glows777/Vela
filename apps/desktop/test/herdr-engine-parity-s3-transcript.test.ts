import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  selectDaemonThread,
  selectUniqueCodexSession,
} from '../src/main/herdr/adapters/codex/fallback-select.ts'
import { resolveSessionBinding } from '../src/main/herdr/binding.ts'
import { parseClaudeTranscript } from '../src/main/herdr/parsers/claude.ts'
import { parseCodexTranscript } from '../src/main/herdr/parsers/codex.ts'
import { toIndexedLines } from '../src/main/herdr/parsers/index.ts'
import type { TranscriptIO } from '../src/main/herdr/parsers/types.ts'
import { HerdrTranscriptService } from '../src/main/herdr/transcript-service.ts'
import type { HerdrSnapshot, HerdrTerminal } from '../src/shared/herdr.ts'
import { parseAskCardData } from '../src/shared/herdr-ask-card.ts'
import {
  CONTEXT_COMPACTED_MARKER,
  parseCompactedMessage,
} from '../src/shared/herdr-compaction.ts'
import { parseSlashEchoMessage } from '../src/shared/herdr-slash-echo.ts'

const UUID_OLD = '01967511-1111-7111-8111-111111111111'
const UUID_NEW = '01967522-2222-7222-8222-222222222222'

function jsonl(entries: unknown[]) {
  return toIndexedLines(
    `${entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n')}\n`,
    1,
  )
}

function makeTerminal(overrides: Partial<HerdrTerminal> = {}): HerdrTerminal {
  return {
    address: 't1',
    state: 'live',
    machine: null,
    cwd: '/repo',
    argv: ['codex'],
    cols: 120,
    rows: 40,
    created_ms: 1_700_000_000_000,
    pid: 1001,
    foreground: {
      pid: 1002,
      name: 'codex',
      argv: ['codex'],
      cwd: '/repo',
    },
    labels: { 'vela.gui_launch': '1' },
    status: { state: 'idle', app: 'codex' },
    records: {},
    turn: 2,
    first_message: null,
    finished_ms: null,
    ...overrides,
  }
}

describe('Slice 3 G12: Structured AskUserQuestion / ask_question / ask Q&A Card parser', () => {
  test('parses Claude/Agy multi-question, (Recommended), comma-in-option multi-select, custom write-in, and unanswered states', () => {
    const answered = parseAskCardData({
      name: 'AskUserQuestion',
      status: 'done',
      input: {
        questions: [
          {
            header: 'Layout',
            question: 'Which card layout?',
            options: [
              {
                label: 'Compact Mono (Recommended)',
                description: 'Matches TodoCard border & density',
              },
              { label: 'Expanded Form' },
            ],
          },
          {
            header: 'Targets',
            question: 'Which targets should run?',
            multiSelect: true,
            options: [
              { label: 'Desktop, macOS' },
              { label: 'iOS 26' },
              { label: 'CLI' },
            ],
          },
          {
            question: 'Any custom note?',
            options: [{ label: 'None' }],
          },
        ],
      },
      output:
        'User has answered your questions: "Which card layout?"="Compact Mono (Recommended)", "Which targets should run?"="Desktop, macOS, iOS 26", "Any custom note?"="Verify Light & Dark themes". You can now continue with the user\'s answers in mind.',
    })

    expect(answered).not.toBeNull()
    expect(answered?.state).toBe('answered')
    expect(answered?.rows[0]).toMatchObject({
      selected: ['Compact Mono (Recommended)'],
      custom: '',
    })
    expect(answered?.rows[0]?.question.options[0]).toMatchObject({
      displayLabel: 'Compact Mono',
      recommended: true,
    })
    expect(answered?.rows[1]).toMatchObject({
      selected: ['Desktop, macOS', 'iOS 26'],
      custom: '',
    })
    expect(answered?.rows[2]).toMatchObject({
      selected: [],
      custom: 'Verify Light & Dark themes',
    })

    const unanswered = parseAskCardData({
      name: 'ask_question',
      status: 'done',
      input: {
        questions: [{ question: 'Proceed?', options: ['Yes', 'No'] }],
      },
      output: 'The user did not answer the questions.',
    })
    expect(unanswered?.state).toBe('unanswered')

    const secretPi = parseAskCardData({
      name: 'ask',
      status: 'done',
      input: {
        question: 'Enter staging token',
        isSecret: true,
        options: [],
      },
      output: 'User answers: {"Enter staging token":"tok_live_12345"}',
    })
    expect(secretPi?.state).toBe('answered')
    expect(secretPi?.rows[0]?.custom).toBe('••••••')
  })
})

describe('Slice 3 G15: Claude <local-command-stdout> & <bash-input>/<bash-stdout> XML cleaning', () => {
  test('pairs consecutive slash and !bash XML entries into clean :local-cmd cards, preserves Set model/effort, and recovers scripted Bash output', () => {
    const lines = jsonl([
      {
        type: 'user',
        uuid: 'u0',
        parentUuid: null,
        isMeta: true,
        timestamp: '2026-12-29T01:00:00Z',
        message: {
          role: 'user',
          content:
            '<local-command-caveat>Caveat: The messages below were generated by the user while running local commands.</local-command-caveat>',
        },
      },
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: 'u0',
        timestamp: '2026-12-29T01:00:01Z',
        message: {
          role: 'user',
          content:
            '<command-name>/cost</command-name>\n<command-message>cost</command-message>\n<command-args></command-args>',
        },
      },
      {
        type: 'user',
        uuid: 'u2',
        parentUuid: 'u1',
        timestamp: '2026-12-29T01:00:02Z',
        message: {
          role: 'user',
          content:
            '<local-command-stdout>\x1b[1mTotal cost:\x1b[0m $0.14\nSet model to `claude-opus-4-6`\nSet effort level to max</local-command-stdout>',
        },
      },
      {
        type: 'user',
        uuid: 'u3',
        parentUuid: 'u2',
        timestamp: '2026-12-29T01:00:03Z',
        message: {
          role: 'user',
          content: '<bash-input>git status -sb</bash-input>',
        },
      },
      {
        type: 'user',
        uuid: 'u4',
        parentUuid: 'u3',
        timestamp: '2026-12-29T01:00:04Z',
        message: {
          role: 'user',
          content:
            '<bash-stdout>## feat/engine-parity-s3-transcripts</bash-stdout><bash-stderr></bash-stderr>',
        },
      },
      {
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u4',
        timestamp: '2026-12-29T01:00:05Z',
        message: {
          id: 'msg-code-mode',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'tu-code-1',
              name: 'Bash',
              input: { command: 'make check' },
            },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'u5',
        parentUuid: 'a1',
        timestamp: '2026-12-29T01:00:06Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu-code-1',
              content: '',
              is_error: false,
            },
          ],
        },
        toolUseResult: {
          stdout: 'All checks passed',
          stderr: '1 warning',
          isImage: false,
        },
      },
    ])

    const parsed = parseClaudeTranscript(lines, 'c-xml')
    expect(parsed.model).toBe('claude-opus-4-6')
    expect(parsed.effort).toBe('max')
    expect(parsed.messages).toHaveLength(3)

    const slashCard = parseSlashEchoMessage(parsed.messages[0]!)
    expect(slashCard).toMatchObject({
      command: '/cost',
      output:
        'Total cost: $0.14\nSet model to `claude-opus-4-6`\nSet effort level to max',
      ephemeral: false,
    })

    const bashCard = parseSlashEchoMessage(parsed.messages[1]!)
    expect(bashCard).toMatchObject({
      command: '!git status -sb',
      output: '## feat/engine-parity-s3-transcripts',
      ephemeral: false,
    })

    expect(parsed.messages[2]?.tools?.[0]?.output).toBe(
      'All checks passed\n1 warning',
    )
    for (const msg of parsed.messages) {
      expect(msg.text).not.toContain('<command-name>')
      expect(msg.text).not.toContain('<local-command-stdout>')
      expect(msg.text).not.toContain('<bash-input>')
      expect(msg.text).not.toContain('<bash-stdout>')
    }

    // Normal user prose mentioning `<bash-input>` or `<command-name>` must stay intact with zero bogus `:local-cmd` rows.
    const proseQuestion =
      'Why does <bash-input>git status</bash-input> or <command-name>/cost</command-name> leak in parser.ts?'
    const leadingBashProse =
      '<bash-input>git status</bash-input> is a tag Claude writes — how should we parse it?'
    const proseParsed = parseClaudeTranscript(
      jsonl([
        {
          type: 'user',
          uuid: 'up-1',
          parentUuid: null,
          timestamp: '2026-12-29T01:02:00Z',
          message: { role: 'user', content: proseQuestion },
        },
        {
          type: 'user',
          uuid: 'up-2',
          parentUuid: 'up-1',
          timestamp: '2026-12-29T01:02:01Z',
          message: { role: 'user', content: leadingBashProse },
        },
      ]),
      'c-prose',
    )
    expect(proseParsed.messages).toHaveLength(2)
    expect(proseParsed.messages[0]).toMatchObject({
      role: 'user',
      text: proseQuestion,
    })
    expect(proseParsed.messages[1]).toMatchObject({
      role: 'user',
      text: leadingBashProse,
    })
    expect(parseSlashEchoMessage(proseParsed.messages[0]!)).toBeNull()
    expect(parseSlashEchoMessage(proseParsed.messages[1]!)).toBeNull()
  })
})

describe('Slice 3 G16: Codex /new & /clear unbind/rebind + Context compacted folding', () => {
  test('folds preceding local multi-page compaction reply in place (keeping ID) and handles empty server compacted records', () => {
    const localSummary =
      '## Goal\nFinish Slice 3 parity across 5 engines.\n\n## Progress\n- Completed Batches 1-5.'
    const lines = jsonl([
      {
        type: 'event_msg',
        timestamp: '2026-12-29T01:10:00Z',
        payload: { type: 'user_message', message: 'Build Slice 3' },
      },
      {
        type: 'response_item',
        timestamp: '2026-12-29T01:10:05Z',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: localSummary }],
        },
      },
      {
        type: 'compacted',
        timestamp: '2026-12-29T01:10:05Z',
        payload: {
          message: `Another language model started to solve this problem and produced a summary:\n${localSummary}`,
        },
      },
      {
        type: 'compacted',
        timestamp: '2026-12-29T01:20:00Z',
        payload: { message: '' },
      },
    ])

    const res = parseCodexTranscript(lines, 'cx-compact')
    expect(res.messages).toHaveLength(3)
    expect(res.messages[0]).toMatchObject({
      role: 'user',
      text: 'Build Slice 3',
    })

    expect(res.messages[1]?.id).toBe('codex:cx-compact:L2')
    expect(res.messages[1]?.role).toBe('system')
    expect(parseCompactedMessage(res.messages[1]!)).toEqual({
      id: 'codex:cx-compact:L2',
      summary: localSummary,
      createdAt: '2026-12-29T01:10:05Z',
    })

    expect(res.messages[2]?.text).toBe(CONTEXT_COMPACTED_MARKER)
    expect(parseCompactedMessage(res.messages[2]!)).toEqual({
      id: 'codex:cx-compact:L4',
      summary: '',
      createdAt: '2026-12-29T01:20:00Z',
    })
  })

  test('sending /new or /clear to Codex clears vela.session, ignores old lock/argv/label, and binds fresh rollout immediately', async () => {
    const home = mkdtempSync(join(tmpdir(), 'vela-codex-reset-'))
    try {
      const sessDir = join(home, '.codex', 'sessions', '2026', '12', '29')
      const lockDir = join(home, '.codex', 'thread-writer-locks')
      mkdirSync(sessDir, { recursive: true })
      mkdirSync(lockDir, { recursive: true })

      const oldRollout = join(
        sessDir,
        `rollout-2026-12-29T01-00-00-${UUID_OLD}.jsonl`,
      )
      const newRollout = join(
        sessDir,
        `rollout-2026-12-29T01-05-00-${UUID_NEW}.jsonl`,
      )
      const oldLock = join(lockDir, `${UUID_OLD}.lock`)
      const newLock = join(lockDir, `${UUID_NEW}.lock`)
      writeFileSync(
        oldRollout,
        `${JSON.stringify({ type: 'event_msg', timestamp: '2026-12-29T01:00:01Z', payload: { type: 'user_message', message: 'Old session prompt' } })}\n`,
      )
      writeFileSync(oldLock, '')
      writeFileSync(newLock, '')

      const resetAtMs = Date.now()
      const left = {
        leftSessionIds: new Set([UUID_OLD]),
        resetAtMs,
      }
      expect(
        selectUniqueCodexSession(
          [
            { path: oldLock, writable: true, mtimeMs: resetAtMs - 100 },
            { path: oldRollout, writable: true },
            { path: newLock, writable: true, mtimeMs: resetAtMs + 10 },
          ],
          { local: true, homeDir: home },
          left,
        ),
      ).toEqual({ kind: 'lock', sessionId: UUID_NEW })

      expect(
        selectUniqueCodexSession(
          [
            { path: oldLock, writable: true, mtimeMs: resetAtMs + 10_000 },
            { path: oldRollout, writable: true },
            { path: newLock, writable: true, mtimeMs: resetAtMs + 10 },
          ],
          { local: true, homeDir: home },
          left,
        ),
      ).toEqual({
        kind: 'rollout',
        path: oldRollout,
        sessionId: UUID_OLD,
        lockVerified: true,
      })

      expect(
        selectDaemonThread(
          [
            {
              sessionId: UUID_OLD,
              path: oldRollout,
              title: 'Same Title',
              cwd: '/repo',
            },
            {
              sessionId: UUID_NEW,
              path: newRollout,
              title: 'Same Title',
              cwd: '/repo',
            },
          ],
          { title: 'Same Title | repo', cwd: '/repo', excluded: left },
          true,
        ),
      ).toMatchObject({ sessionId: UUID_NEW })

      let currentTerminal = makeTerminal({
        address: 't-cx',
        engine: 'codex',
        argv: ['codex', 'resume', UUID_OLD],
        foreground: {
          pid: 999999,
          name: 'codex',
          argv: ['codex', 'resume', UUID_OLD],
          cwd: '/repo',
        },
        labels: {
          'vela.gui_launch': '1',
          'vela.session': `codex:id:${UUID_OLD}`,
        },
      })
      const labelCalls: Array<Record<string, string>> = []
      const io: TranscriptIO = {
        homeDir: home,
        isLocal: () => true,
        readLocalFile: async () => null,
        exec: async () => ({ code: 1, stdout: '', stderr: '' }),
        readLines: async ({ path }) => {
          const content = await Bun.file(path).text()
          const lines = content.trimEnd().split('\n')
          return {
            text: content,
            first: 1,
            last: lines.length,
            lines: lines.length,
          }
        },
      }
      const svc = new HerdrTranscriptService({
        client: {
          getSnapshot: () =>
            ({
              connection: 'connected',
              terminals: [currentTerminal],
            }) as unknown as HerdrSnapshot,
          subscribe: () => () => {},
          fileRead: async () => ({ text: '', first: 1, last: 0, lines: 0 }),
          machineExec: async () => ({ code: 1, stdout: '', stderr: '' }),
          label: async (_addr, labels) => {
            labelCalls.push(labels)
            const nextLabels = { ...currentTerminal.labels }
            for (const [k, v] of Object.entries(labels)) {
              if (!v) delete nextLabels[k]
              else nextLabels[k] = v
            }
            currentTerminal = { ...currentTerminal, labels: nextLabels }
          },
        },
        homeDir: home,
        io,
      })

      const before = await svc.getTranscript('t-cx', true)
      expect(before.binding.kind).toBe('file')
      expect(before.messages[0]?.text).toBe('Old session prompt')

      svc.notifySent('t-cx', '/new')
      const afterReset = await svc.getTranscript('t-cx', true, true)
      expect(labelCalls[0]).toEqual({ 'vela.session': '', 'alma.session': '' })
      expect(afterReset.binding.kind).toBe('pending')
      expect(afterReset.messages).toHaveLength(0)

      const directPending = await resolveSessionBinding({
        terminal: {
          address: 't-cx',
          machine: null,
          cwd: '/repo',
          argv: ['codex', 'resume', UUID_OLD],
          state: 'live',
          labels: { 'vela.session': `codex:id:${UUID_OLD}` },
          turn: 1,
        },
        io: { ...io, getCodexLeftSession: () => left },
      })
      expect(directPending).toEqual({
        kind: 'pending',
        engine: 'codex',
        reason: 'awaiting_transcript',
      })

      writeFileSync(
        newRollout,
        `${JSON.stringify({ type: 'event_msg', timestamp: '2026-12-29T01:05:01Z', payload: { type: 'user_message', message: 'Fresh post-/new prompt' } })}\n`,
      )
      currentTerminal = {
        ...currentTerminal,
        records: {
          '7577': { state: 'idle', msg: `codex resume ${UUID_NEW}` },
        },
        turn: 3,
      }
      const rebound = await svc.getTranscript('t-cx', true, true)
      expect(rebound.binding).toMatchObject({
        kind: 'file',
        engine: 'codex',
        sessionId: UUID_NEW,
      })
      expect(rebound.messages.map((m) => m.text)).toEqual([
        'Fresh post-/new prompt',
      ])

      svc.dispose()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
