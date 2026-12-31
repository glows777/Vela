import { afterAll, describe, expect, test } from 'bun:test'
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
  parseAgyTranscript,
  stripAgyUserEnvelope,
} from '../src/main/herdr/parsers/agy.ts'
import { parseClaudeTranscript } from '../src/main/herdr/parsers/claude.ts'
import { parseCodexTranscript } from '../src/main/herdr/parsers/codex.ts'
import {
  parseTranscript,
  toIndexedLines,
} from '../src/main/herdr/parsers/index.ts'
import {
  assertUnderAllowedRoot,
  DEFAULT_MAX_TOOL_OUTPUT_CHARS,
  encodeClaudeCwd,
  encodePiCwd,
  formatHcText,
  normalizeEngine,
  parseHcTags,
  readLocalFileNoFollow,
  sanitizeText,
  stripLargeDataUris,
  truncateUtf16,
} from '../src/main/herdr/parsers/normalize.ts'
import { parsePiTranscript } from '../src/main/herdr/parsers/pi.ts'
import {
  appendAssistantText,
  appendAssistantThinking,
  appendAssistantToolCall,
  computeAdditiveContextUsage,
  createAssistantDraft,
  hasAssistantBody,
  hasAssistantMessageBody,
  PendingToolTracker,
  pruneRewoundStepsByIndex,
  resolveSubsetUsedTokens,
  retainParallelToolResultSiblings,
  rollbackTurnHistory,
  syncAssistantDraft,
  type UserTurnBoundary,
  walkActiveParentChain,
} from '../src/main/herdr/parsers/turn-reducer.ts'
import type {
  FileSessionBinding,
  TranscriptIO,
} from '../src/main/herdr/parsers/types.ts'
import {
  createTranscriptTailReader,
  DEFAULT_TAIL_PAGE_SIZE,
  splitCompleteLines,
} from '../src/main/herdr/transcript-tail.ts'
import {
  failedBindingState,
  stateSignature,
} from '../src/main/herdr/transcript-watch.ts'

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

function jsonl(entries: unknown[], firstLine = 1) {
  return toIndexedLines(
    `${entries.map((entry) => (typeof entry === 'string' ? entry : JSON.stringify(entry))).join('\n')}\n`,
    firstLine,
  )
}

function makeMemoryIO(
  files: Record<string, string>,
  homeDir = '/home/test',
): TranscriptIO {
  return {
    homeDir,
    isLocal: (on) => on === null,
    async readLocalFile(filePath) {
      return files[filePath] ?? null
    },
    async exec() {
      return { code: 1, stdout: '', stderr: 'not mocked' }
    },
    async readLines({ path: filePath, offset, limit }) {
      const content = files[filePath]
      if (content === undefined || content.length === 0) {
        return { text: '', first: 1, last: 0, lines: 0 }
      }
      const endsWithNewline = content.endsWith('\n')
      const raw = (endsWithNewline ? content.slice(0, -1) : content).split('\n')
      const total = raw.length
      if (offset > total) {
        throw new Error(`offset ${offset}: the file has ${total} lines`)
      }
      if (limit <= 0) {
        return { text: '', first: offset, last: offset - 1, lines: total }
      }
      const end = Math.min(total, offset + limit - 1)
      let text = ''
      for (let i = offset; i <= end; i++) {
        text += raw[i - 1]!
        if (i < total || endsWithNewline) text += '\n'
      }
      return { text, first: offset, last: end, lines: total }
    },
  }
}

describe('normalize helpers', () => {
  test('normalizes engine aliases and shells', () => {
    expect(normalizeEngine('claude')).toBe('claude')
    expect(normalizeEngine('claude-code')).toBe('claude')
    expect(normalizeEngine('/usr/local/bin/Claude')).toBe('claude')
    expect(normalizeEngine('antigravity')).toBe('agy')
    expect(normalizeEngine('agy')).toBe('agy')
    expect(normalizeEngine('pi')).toBe('pi')
    expect(normalizeEngine('codex')).toBe('codex')
    expect(normalizeEngine('vela')).toBe('vela')
    for (const sh of ['zsh', '-zsh', '/bin/bash', 'fish', 'sh', 'nu']) {
      expect(normalizeEngine(sh)).toBe('shell')
    }
    expect(normalizeEngine('vim')).toBe('unknown')
    expect(normalizeEngine(null)).toBe('unknown')
  })

  test('encodes Claude and Pi working directories accurately', () => {
    expect(encodeClaudeCwd('/Users/alice/.claude')).toBe('-Users-alice--claude')
    expect(encodeClaudeCwd('/Users/alice/my_app.v2')).toBe(
      '-Users-alice-my-app-v2',
    )
    const longCwd = `/Users/alice/${'segment-'.repeat(35)}repo`
    const encodedLong = encodeClaudeCwd(longCwd)
    expect(encodedLong.length).toBeLessThanOrEqual(215)
    expect(encodedLong.startsWith('-Users-alice-')).toBe(true)
    expect(encodedLong).toMatch(/^.{200}-[0-9a-z]+$/)

    expect(encodePiCwd('/Users/alice/repo')).toBe('--Users-alice-repo--')
    expect(encodePiCwd('/Users/alice/repo/')).toBe('--Users-alice-repo--')
  })

  test('enforces path allowlist, traversal rejection, and local symlink checks', () => {
    const home = makeTempDir('vela-herdr-norm-')
    const claudeDir = join(home, '.claude', 'projects', '-Users-alice-repo')
    mkdirSync(claudeDir, { recursive: true })
    const validFile = join(claudeDir, 'sess-1.jsonl')
    writeFileSync(validFile, '{}\n')

    const outside = join(home, 'secret.txt')
    writeFileSync(outside, 'secret')
    const linkFile = join(claudeDir, 'escape.jsonl')
    symlinkSync(outside, linkFile)

    const customAgy = join(home, 'custom-agy')
    mkdirSync(join(customAgy, 'brain', 'abc', '.system_generated', 'logs'), {
      recursive: true,
    })

    expect(
      assertUnderAllowedRoot(
        'claude',
        '.claude/projects/-Users-alice-repo/sess-1.jsonl',
        home,
        {
          verifyLocal: true,
        },
      ),
    ).toBe(validFile)
    expect(
      assertUnderAllowedRoot(
        'agy',
        join(
          customAgy,
          'brain',
          'abc',
          '.system_generated',
          'logs',
          'transcript.jsonl',
        ),
        home,
        { agyDataDir: customAgy },
      ),
    ).toBe(
      join(
        customAgy,
        'brain',
        'abc',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      ),
    )

    expect(() =>
      assertUnderAllowedRoot(
        'claude',
        '.claude/projects/../sessions/1.json',
        home,
      ),
    ).toThrow(/traversal/i)
    expect(() =>
      assertUnderAllowedRoot('claude', '.claude/projects/a\0b.jsonl', home),
    ).toThrow(/invalid/i)
    expect(() => assertUnderAllowedRoot('codex', '/etc/passwd', home)).toThrow(
      /escapes/i,
    )
    expect(() =>
      assertUnderAllowedRoot('claude', linkFile, home, { verifyLocal: true }),
    ).toThrow(/symlink/i)
    expect(readLocalFileNoFollow(linkFile)).toBeNull()
    expect(readLocalFileNoFollow(validFile)).toBe('{}\n')
  })

  test('strips large base64 data URIs and preserves UTF-16 surrogate pairs', () => {
    const small = `data:image/png;base64,${'A'.repeat(100)}`
    expect(stripLargeDataUris(small)).toBe(small)

    const huge = `before data:image/png;base64,${'A'.repeat(60_000)} after`
    const stripped = stripLargeDataUris(huge)
    expect(stripped).toContain('[omitted base64 image/png')
    expect(stripped).toStartWith('before ')
    expect(stripped).toEndWith(' after')

    const emoji = 'ab😀cd' // 😀 is UTF-16 indices 2..3
    expect(truncateUtf16(emoji, 3)).toBe('ab')
    expect(truncateUtf16(emoji, 4)).toBe('ab😀')
    expect(
      sanitizeText('x'.repeat(DEFAULT_MAX_TOOL_OUTPUT_CHARS + 10), 100),
    ).toContain('… [truncated]')
  })

  test('parses and formats <hc> sub-agent tags without raw XML', () => {
    const raw =
      'Intro\n<hc from="t31" reach="parent">Line 1\nLine 2</hc>\nOutro'
    const segments = parseHcTags(raw)
    expect(segments).toHaveLength(3)
    expect(segments[1]).toEqual({
      kind: 'hc',
      tag: { from: 't31', reach: 'parent', body: 'Line 1\nLine 2' },
    })
    const formatted = formatHcText(raw)
    expect(formatted).not.toContain('<hc')
    expect(formatted).toContain('> **From `t31`** (parent)')
    expect(formatted).toContain('> Line 1')
    expect(formatHcText('plain <hc>missing from</hc>')).toBe(
      'plain <hc>missing from</hc>',
    )
  })
})

const TS = '2026-01-01T00:00:01Z'

describe('Claude parser', () => {
  test('skips metadata/sidechain entries, resolves parentUuid branch, and pairs tools', () => {
    const c = (
      uuid: string,
      parentUuid: string | null,
      type: string,
      message?: unknown,
      extra?: object,
    ) => ({
      type,
      uuid,
      parentUuid,
      timestamp: TS,
      ...(message ? { message } : {}),
      ...extra,
    })
    const lines = jsonl([
      '{broken json',
      { type: 'summary', summary: 'Ignored' },
      { type: 'file-history-snapshot', snapshot: {} },
      c('u1', null, 'user', { role: 'user', content: 'Run check' }),
      c('a-dead', 'u1', 'assistant', {
        id: 'msg-dead',
        model: 'claude-old',
        content: [{ type: 'text', text: 'Abandoned reply' }],
      }),
      c('p1', 'u1', 'progress', undefined, { data: { step: 1 } }),
      c('a1', 'p1', 'assistant', {
        id: 'msg-1',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'thinking', thinking: 'Checking tests' }],
      }),
      c('a2', 'a1', 'assistant', {
        id: 'msg-1',
        model: 'claude-sonnet-4-5',
        content: [
          {
            type: 'tool_use',
            id: 'tu-1',
            name: 'Bash',
            input: { command: 'echo ok' },
          },
        ],
      }),
      c(
        'u-side',
        'a2',
        'user',
        { role: 'user', content: 'Sidechain noise' },
        { isSidechain: true },
      ),
      c('u2', 'a2', 'user', {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu-1',
            content: 'ok',
            is_error: false,
          },
        ],
      }),
      c('a3', 'u2', 'assistant', {
        id: 'msg-2',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'All good.' }],
      }),
    ])

    const res = parseClaudeTranscript(lines, 's1')
    expect(res.model).toBe('claude-sonnet-4-5')
    expect(res.messages).toHaveLength(3)
    expect(res.messages[0]).toMatchObject({ role: 'user', text: 'Run check' })
    expect(res.messages[1]).toMatchObject({
      role: 'assistant',
      thinking: 'Checking tests',
      tools: [
        {
          id: 'tu-1',
          name: 'Bash',
          input: { command: 'echo ok' },
          output: 'ok',
          isError: false,
          status: 'done',
        },
      ],
    })
    expect(res.messages[2]).toMatchObject({
      role: 'assistant',
      text: 'All good.',
    })
  })

  test('drops abandoned Turn-1 user prompt on root rewind before any assistant reply (#1096)', () => {
    const rewoundRoot = jsonl([
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        timestamp: TS,
        message: { role: 'user', content: 'old turn 1' },
      },
      {
        type: 'user',
        uuid: 'u2',
        parentUuid: null,
        timestamp: TS,
        message: { role: 'user', content: 'rewound turn 1' },
      },
    ])
    const res = parseClaudeTranscript(rewoundRoot, 'c-root-rewind')
    expect(res.messages).toHaveLength(1)
    expect(res.messages[0]).toMatchObject({
      role: 'user',
      text: 'rewound turn 1',
    })

    // Synthetic entries omitting `parentUuid` altogether keep backward-compatible linear parsing.
    const syntheticNoParentKey = jsonl([
      {
        type: 'user',
        uuid: 'u1',
        timestamp: TS,
        message: { role: 'user', content: 'first' },
      },
      {
        type: 'user',
        uuid: 'u2',
        timestamp: TS,
        message: { role: 'user', content: 'second' },
      },
    ])
    expect(
      parseClaudeTranscript(syntheticNoParentKey, 'c-no-parent').messages.map(
        (m) => m.text,
      ),
    ).toEqual(['first', 'second'])
  })

  test('retains sibling parallel tool_result receipts while excluding abandoned rewind branches (#1274)', () => {
    const entries = jsonl([
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        timestamp: TS,
        message: { role: 'user', content: 'Inspect both files in parallel' },
      },
      {
        type: 'assistant',
        uuid: 'a-think',
        parentUuid: 'u1',
        timestamp: TS,
        message: {
          id: 'msg-parallel',
          role: 'assistant',
          content: [{ type: 'thinking', thinking: 'Run two Bash calls.' }],
        },
      },
      {
        type: 'assistant',
        uuid: 'a-tu1',
        parentUuid: 'a-think',
        timestamp: TS,
        message: {
          id: 'msg-parallel',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call_parallel_1',
              name: 'Bash',
              input: { command: 'ls a' },
            },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'a-tu2',
        parentUuid: 'a-tu1',
        timestamp: TS,
        message: {
          id: 'msg-parallel',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call_parallel_2',
              name: 'Bash',
              input: { command: 'ls b' },
            },
          ],
        },
      },
      // Claude Code links the first parallel tool_result directly to a-tu1 (off the leaf chain).
      {
        type: 'user',
        uuid: 'u-tr1',
        parentUuid: 'a-tu1',
        timestamp: TS,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call_parallel_1',
              content: 'file-a.ts',
              is_error: false,
            },
          ],
        },
      },
      // Abandoned rewind branch off u1 with its own tool_use + tool_result must stay excluded.
      {
        type: 'assistant',
        uuid: 'a-abandoned-tu',
        parentUuid: 'u1',
        timestamp: TS,
        message: {
          id: 'msg-abandoned',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call_abandoned',
              name: 'Bash',
              input: { command: 'echo dead' },
            },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'u-abandoned-tr',
        parentUuid: 'a-abandoned-tu',
        timestamp: TS,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call_abandoned',
              content: 'dead',
            },
          ],
        },
      },
      // Main branch continues from the second parallel tool_result -> final assistant text.
      {
        type: 'user',
        uuid: 'u-tr2',
        parentUuid: 'a-tu2',
        timestamp: TS,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call_parallel_2',
              content: 'file-b.ts',
              is_error: false,
            },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'a-final',
        parentUuid: 'u-tr2',
        timestamp: TS,
        message: {
          id: 'msg-final',
          role: 'assistant',
          content: [{ type: 'text', text: 'Both commands finished.' }],
        },
      },
    ])

    const res = parseClaudeTranscript(entries, 'c-parallel')
    expect(res.messages).toHaveLength(3)
    const parallelMsg = res.messages[1]!
    expect(parallelMsg.tools).toEqual([
      {
        id: 'call_parallel_1',
        name: 'Bash',
        input: { command: 'ls a' },
        output: 'file-a.ts',
        isError: false,
        status: 'done',
      },
      {
        id: 'call_parallel_2',
        name: 'Bash',
        input: { command: 'ls b' },
        output: 'file-b.ts',
        isError: false,
        status: 'done',
      },
    ])
    expect(res.messages[2]?.text).toBe('Both commands finished.')
  })
})

describe('Agy parser', () => {
  test('strips envelope, unwraps JSON-stringified tool args, pairs GENERIC, and flags truncated content', () => {
    expect(
      stripAgyUserEnvelope(
        '<USER_REQUEST>\nHello\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>',
      ),
    ).toBe('Hello')

    const lines = jsonl([
      { type: 'SYSTEM_MESSAGE', step_index: 0, status: 'DONE', content: 'sys' },
      {
        type: 'USER_INPUT',
        step_index: 1,
        status: 'DONE',
        created_at: '2026-01-01T00:00:01Z',
        content:
          '<USER_REQUEST>Fix bug</USER_REQUEST>\n<USER_SETTINGS_CHANGE>changed</USER_SETTINGS_CHANGE>',
        truncated_fields: ['content'],
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        status: 'RUNNING',
        content: 'partial',
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        status: 'DONE',
        model: 'gemini-4-neon-high',
        thinking: 'Inspect file',
        tool_calls: [
          {
            name: 'read_file',
            args: { Path: '"/repo/a.ts"', StartLine: '1', Flags: '["a"]' },
          },
        ],
      },
      {
        type: 'GENERIC',
        step_index: 3,
        status: 'DONE',
        content: 'file contents...',
        truncated_fields: ['content'],
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 4,
        status: 'DONE',
        model: 'gemini-4-neon-high',
        content: 'Short preview',
        truncated_fields: ['content'],
      },
      'not-json',
    ])

    const res = parseAgyTranscript(lines, 'agy-1')
    expect(res.model).toBe('gemini-4-neon-high')
    // Line 2 is USER_INPUT, line 6 is final PLANNER_RESPONSE; line 5 GENERIC is intentionally excluded.
    expect(res.truncatedContentLines).toEqual([2, 6])
    expect(res.messages).toHaveLength(3)
    expect(res.messages[0]!.text).toBe('Fix bug')
    expect(res.messages[1]!.tools).toEqual([
      {
        id: 'agy:agy-1:s2:t0',
        name: 'read_file',
        input: { Path: '/repo/a.ts', StartLine: 1, Flags: ['a'] },
        output: 'file contents...',
        status: 'done',
      },
    ])
    expect(res.messages[2]!.text).toBe('Short preview')
  })

  test('truncates abandoned suffix when TUI rewind reuses an earlier step_index (#1096)', () => {
    const base = [
      {
        type: 'USER_INPUT',
        step_index: 53,
        status: 'DONE',
        content: '<USER_REQUEST>Earlier prompt</USER_REQUEST>',
      },
      {
        type: 'USER_INPUT',
        step_index: 54,
        status: 'DONE',
        content: '<USER_REQUEST>Abandoned prompt</USER_REQUEST>',
        truncated_fields: ['content'],
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 55,
        status: 'DONE',
        model: 'gemini-4-neon-high',
        thinking: 'Old plan',
        tool_calls: [
          { name: 'read_file', args: { Path: '"/repo/old.ts"' } },
          { name: 'run_command', args: { CommandLine: '"ls"' } },
        ],
      },
      {
        type: 'GENERIC',
        step_index: 56,
        status: 'DONE',
        content: 'old file output',
      },
      {
        type: 'GENERIC',
        step_index: 57,
        status: 'DONE',
        content: 'old shell output',
      },
      // Rewind back to step_index 54 with a new user prompt.
      {
        type: 'USER_INPUT',
        step_index: 54,
        status: 'DONE',
        content: '<USER_REQUEST>Rewound prompt</USER_REQUEST>',
      },
    ]

    const atRewind = parseAgyTranscript(jsonl(base), 'agy-rewind')
    expect(atRewind.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'Earlier prompt'],
      ['user', 'Rewound prompt'],
    ])
    // Discarded abandoned USER_INPUT (line 2) must not be queued for hydration.
    expect(atRewind.truncatedContentLines).toBeUndefined()

    // Once the new text-only reply lands at step_index 55, no orphaned Tool output cards remain.
    const afterReply = parseAgyTranscript(
      jsonl([
        ...base,
        {
          type: 'PLANNER_RESPONSE',
          step_index: 55,
          status: 'DONE',
          model: 'gemini-4-neon-high',
          content: 'Clean rewound answer',
        },
      ]),
      'agy-rewind',
    )
    expect(afterReply.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'Earlier prompt'],
      ['user', 'Rewound prompt'],
      ['assistant', 'Clean rewound answer'],
    ])
    expect(afterReply.messages.at(-1)?.tools).toBeUndefined()
  })

  test('normalizes agy ask_question inputs and formats GENERIC A1/A2 answer summaries', () => {
    const questionsPayload = [
      {
        header: 'Scope',
        question: 'Which targets should we run?',
        options: [
          'Unit tests',
          { label: 'Live check', description: 'Run against real CLI' },
        ],
        is_multi_select: true,
      },
      {
        question: 'Optional note?',
        options: ['Skip', 'Add note'],
        is_multi_select: false,
      },
      {
        question: 'Extra detail?',
        options: ['None'],
      },
    ]

    const lines = jsonl([
      {
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        status: 'DONE',
        tool_calls: [
          {
            name: 'ask_question',
            args: { questions: JSON.stringify(questionsPayload) },
          },
        ],
      },
      {
        type: 'GENERIC',
        step_index: 2,
        status: 'DONE',
        content:
          'Created At: 2026-12-28T10:00:00Z\nCompleted At: 2026-12-28T10:00:12Z\nDuration: 12s\nA1: Unit tests, Live check\nA2: User Skipped\nA3:   ',
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 3,
        status: 'DONE',
        tool_calls: [
          {
            name: 'ask_question',
            args: {
              questions: [
                {
                  question: 'Proceed now?',
                  options: ['Yes', 'No'],
                },
              ],
            },
          },
        ],
      },
      {
        type: 'GENERIC',
        step_index: 4,
        status: 'DONE',
        content:
          'Created At: 2026-12-28T10:01:00Z\nCompleted At: 2026-12-28T10:01:05Z\n\nA1: User Skipped',
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 5,
        status: 'DONE',
        tool_calls: [
          {
            name: 'ask_question',
            args: {
              questions: [{ question: 'Fallback case?', options: ['A'] }],
            },
          },
        ],
      },
      {
        type: 'GENERIC',
        step_index: 6,
        status: 'DONE',
        content:
          'Created At: 2026-12-28T10:02:00Z\nDuration: 2s\nPrompt cancelled before response',
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 7,
        status: 'DONE',
        tool_calls: [
          {
            name: 'ask_question',
            args: {
              questions: [
                {
                  question: 'Still waiting?',
                  options: ['Option A'],
                  is_multi_select: true,
                },
              ],
            },
          },
        ],
      },
    ])

    const res = parseAgyTranscript(lines, 'agy-ask')
    expect(res.messages).toHaveLength(4)

    const first = res.messages[0]!.tools![0]!
    expect(first.name).toBe('ask_question')
    expect(first.status).toBe('done')
    expect(first.input).toEqual({
      questions: [
        {
          header: 'Scope',
          question: 'Which targets should we run?',
          options: [
            { label: 'Unit tests' },
            { label: 'Live check', description: 'Run against real CLI' },
          ],
          is_multi_select: true,
          multiSelect: true,
        },
        {
          question: 'Optional note?',
          options: [{ label: 'Skip' }, { label: 'Add note' }],
          is_multi_select: false,
          multiSelect: false,
        },
        {
          question: 'Extra detail?',
          options: [{ label: 'None' }],
          multiSelect: false,
        },
      ],
    })
    expect(first.output).toBe(
      'Your questions have been answered: "Which targets should we run?"="Unit tests, Live check". You can now continue with these answers in mind.',
    )

    expect(res.messages[1]!.tools![0]!.output).toBe(
      'The user did not answer the questions.',
    )
    expect(res.messages[2]!.tools![0]!.output).toBe(
      'Prompt cancelled before response',
    )
    expect(res.messages[3]!.tools![0]!.status).toBe('pending')
    expect(res.messages[3]!.tools![0]!.input).toEqual({
      questions: [
        {
          question: 'Still waiting?',
          options: [{ label: 'Option A' }],
          is_multi_select: true,
          multiSelect: true,
        },
      ],
    })
  })
})

describe('Pi parser', () => {
  test('walks active parentId branch, respects compaction, tracks model, and attaches tool results', () => {
    const lines = jsonl([
      { type: 'session', id: 'sess-root', cwd: '/repo' },
      {
        type: 'model_change',
        id: 'e1',
        parentId: null,
        provider: 'anthropic',
        modelId: 'claude-4',
      },
      {
        type: 'thinking_level_change',
        id: 'e2',
        parentId: 'e1',
        thinkingLevel: 'high',
      },
      {
        type: 'message',
        id: 'e3',
        parentId: 'e2',
        message: { role: 'user', content: 'Old compacted prompt' },
      },
      {
        type: 'message',
        id: 'e4',
        parentId: 'e3',
        message: { role: 'user', content: 'Kept prompt' },
      },
      {
        type: 'compaction',
        id: 'e5',
        parentId: 'e4',
        summary: 'Discussed initial setup',
        firstKeptEntryId: 'e4',
      },
      {
        type: 'message',
        id: 'e-dead',
        parentId: 'e5',
        message: { role: 'user', content: 'Abandoned branch' },
      },
      {
        type: 'message',
        id: 'e6',
        parentId: 'e5',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Checking status' },
            {
              type: 'toolCall',
              id: 'tc-1',
              name: 'bash',
              arguments: { command: 'ls' },
            },
          ],
        },
      },
      {
        type: 'message',
        id: 'e7',
        parentId: 'e6',
        message: {
          role: 'toolResult',
          toolCallId: 'tc-1',
          content: [{ type: 'text', text: 'README.md' }],
          isError: false,
        },
      },
      {
        type: 'message',
        id: 'e8',
        parentId: 'e7',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Done!' }],
        },
      },
    ])

    const res = parsePiTranscript(lines, 'pi-1')
    expect(res.model).toBe('anthropic/claude-4')
    expect(res.messages.map((m) => m.text)).toEqual([
      'Kept prompt',
      '[Compacted earlier context]\n\nDiscussed initial setup',
      '',
      'Done!',
    ])
    expect(res.messages[2]!.tools?.[0]).toMatchObject({
      id: 'tc-1',
      name: 'bash',
      output: 'README.md',
      status: 'done',
    })
  })
})

describe('Codex parser', () => {
  test('skips developer/context metadata, deduplicates event_msg & response_item, and flags failed calls', () => {
    const row = (type: string, payload: unknown, timestamp = TS) => ({
      type,
      timestamp,
      payload,
    })
    const lines = jsonl([
      row('session_meta', {
        model: 'gpt-5-codex',
        base_instructions: 'SECRET PROMPT',
      }),
      row('internal_chat_message_metadata_passthrough', { internal: true }),
      row('response_item', {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: 'Dev system instructions' }],
      }),
      row('response_item', {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: '<environment_context><cwd>/repo</cwd></environment_context>',
          },
        ],
      }),
      row(
        'event_msg',
        { type: 'user_message', message: 'Build it' },
        '2026-01-01T00:00:02Z',
      ),
      row(
        'response_item',
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Build it' }],
        },
        '2026-01-01T00:00:02.200Z',
      ),
      row('response_item', {
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: 'Running build' }],
      }),
      row('response_item', {
        type: 'function_call',
        call_id: 'call-1',
        name: 'exec_command',
        arguments: '{"cmd":"bun run build"}',
      }),
      row('response_item', {
        type: 'function_call_output',
        call_id: 'call-1',
        output: 'Exit code: 1\ncompile error',
      }),
      row(
        'event_msg',
        { type: 'agent_message', message: 'Build failed.' },
        '2026-01-01T00:00:06Z',
      ),
      row(
        'response_item',
        {
          type: 'message',
          role: 'assistant',
          content: [
            {
              type: 'output_text',
              text: 'Build failed.<oai-mem-citation>ref</oai-mem-citation>',
            },
          ],
        },
        '2026-01-01T00:00:06Z',
      ),
    ])

    const res = parseCodexTranscript(lines, 'cx-1')
    expect(res.model).toBe('gpt-5-codex')
    expect(res.messages).toHaveLength(2)
    expect(res.messages[0]).toMatchObject({ role: 'user', text: 'Build it' })
    expect(res.messages[1]).toMatchObject({
      role: 'assistant',
      thinking: 'Running build',
      text: 'Build failed.',
      tools: [
        {
          id: 'call-1',
          name: 'exec_command',
          input: { cmd: 'bun run build' },
          output: 'Exit code: 1\ncompile error',
          isError: true,
          status: 'error',
        },
      ],
    })
  })

  test('seals assistant turns on task_complete and task_started while preserving paired deduplication (#1073)', () => {
    const row = (type: string, payload: unknown, timestamp = TS) => ({
      type,
      timestamp,
      payload,
    })
    const lines = jsonl([
      row('event_msg', { type: 'task_started' }, '2026-01-01T00:00:00Z'),
      row(
        'event_msg',
        {
          type: 'agent_message',
          message: 'First turn answer.',
          phase: 'final_answer',
        },
        '2026-01-01T00:00:01Z',
      ),
      row('event_msg', { type: 'task_complete' }, '2026-01-01T00:00:01.200Z'),
      // Paired response_item arriving right after task_complete still deduplicates cleanly.
      row(
        'response_item',
        {
          type: 'message',
          role: 'assistant',
          phase: 'final_answer',
          content: [{ type: 'output_text', text: 'First turn answer.' }],
        },
        '2026-01-01T00:00:01.400Z',
      ),
      row('event_msg', { type: 'task_started' }, '2026-01-01T00:05:00Z'),
      row(
        'response_item',
        {
          type: 'function_call',
          call_id: 'hb-1',
          name: 'exec_command',
          arguments: '{"cmd":"date"}',
        },
        '2026-01-01T00:05:01Z',
      ),
      row(
        'response_item',
        {
          type: 'function_call_output',
          call_id: 'hb-1',
          output: 'ok',
        },
        '2026-01-01T00:05:02Z',
      ),
      row(
        'event_msg',
        { type: 'task_complete', error: { message: 'heartbeat failed' } },
        '2026-01-01T00:05:03Z',
      ),
      row(
        'event_msg',
        {
          type: 'agent_message',
          message: 'Third turn answer.',
          phase: 'final_answer',
        },
        '2026-01-01T00:10:00Z',
      ),
    ])

    const res = parseCodexTranscript(lines, 'cx-seal')
    expect(res.messages).toHaveLength(3)
    expect(res.messages[0]).toMatchObject({
      role: 'assistant',
      text: 'First turn answer.',
    })
    expect(res.messages[1]).toMatchObject({
      role: 'assistant',
      text: 'Error: heartbeat failed',
      tools: [{ id: 'hb-1', status: 'done' }],
    })
    expect(res.messages[2]).toMatchObject({
      role: 'assistant',
      text: 'Third turn answer.',
    })
  })

  test('drops rolled-back turns on thread_rolled_back and allows resending identical text (#1096)', () => {
    const row = (type: string, payload: unknown, timestamp = TS) => ({
      type,
      timestamp,
      payload,
    })
    const lines = jsonl([
      row(
        'event_msg',
        { type: 'user_message', message: 'Turn 1' },
        '2026-01-01T00:00:01Z',
      ),
      row(
        'event_msg',
        { type: 'agent_message', message: 'Answer 1' },
        '2026-01-01T00:00:02Z',
      ),
      row(
        'event_msg',
        { type: 'user_message', message: 'Retryable prompt' },
        '2026-01-01T00:00:03Z',
      ),
      row(
        'response_item',
        {
          type: 'function_call',
          call_id: 'call-abandoned',
          name: 'exec_command',
          arguments: '{"cmd":"pwd"}',
        },
        '2026-01-01T00:00:03.100Z',
      ),
      row(
        'event_msg',
        { type: 'agent_message', message: 'Abandoned answer 2' },
        '2026-01-01T00:00:03.200Z',
      ),
      // Invalid num_turns values are ignored without mutating history.
      row(
        'event_msg',
        { type: 'thread_rolled_back', num_turns: 0 },
        '2026-01-01T00:00:03.300Z',
      ),
      row(
        'event_msg',
        { type: 'thread_rolled_back', num_turns: 1.5 },
        '2026-01-01T00:00:03.350Z',
      ),
      // Real rollback of 1 turn drops Turn 2, clears pendingTools, and clears dedup window.
      row(
        'event_msg',
        { type: 'thread_rolled_back', num_turns: 1 },
        '2026-01-01T00:00:03.400Z',
      ),
      // Late output for dropped tool call must not attach anywhere.
      row(
        'response_item',
        {
          type: 'function_call_output',
          call_id: 'call-abandoned',
          output: 'late output',
        },
        '2026-01-01T00:00:03.450Z',
      ),
      // Re-sending the exact same prompt text within 1s must not be deduplicated away.
      row(
        'event_msg',
        { type: 'user_message', message: 'Retryable prompt' },
        '2026-01-01T00:00:03.500Z',
      ),
      row(
        'event_msg',
        { type: 'agent_message', message: 'Fresh answer 2' },
        '2026-01-01T00:00:04Z',
      ),
    ])

    const res = parseCodexTranscript(lines, 'cx-rollback')
    expect(res.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'Turn 1'],
      ['assistant', 'Answer 1'],
      ['user', 'Retryable prompt'],
      ['assistant', 'Fresh answer 2'],
    ])

    // Rolling back >= loaded turn count clears all messages and stale context usage.
    const wiped = parseCodexTranscript(
      jsonl([
        row('event_msg', {
          type: 'token_count',
          info: {
            model_context_window: 200_000,
            last_token_usage: { total_tokens: 50_000 },
          },
        }),
        row('event_msg', { type: 'user_message', message: 'Only turn' }),
        row('event_msg', { type: 'agent_message', message: 'Only answer' }),
        row('event_msg', { type: 'thread_rolled_back', num_turns: 3 }),
      ]),
      'cx-rollback-all',
    )
    expect(wiped.messages).toEqual([])
    expect(wiped.contextUsage).toBeUndefined()

    // Partial rollback restores contextUsage from the last surviving turn and counts
    // paired image-only user turns as a single turn boundary without over-deleting Turn 1.
    const partialAndImageOnly = parseCodexTranscript(
      jsonl([
        row(
          'event_msg',
          { type: 'user_message', message: 'Turn 1' },
          '2026-01-01T00:00:01Z',
        ),
        row(
          'event_msg',
          {
            type: 'token_count',
            info: {
              model_context_window: 200_000,
              last_token_usage: { total_tokens: 10_000 },
            },
          },
          '2026-01-01T00:00:02Z',
        ),
        row(
          'event_msg',
          { type: 'agent_message', message: 'Answer 1' },
          '2026-01-01T00:00:02.100Z',
        ),
        // Image-only Turn 2 emitted as paired event_msg + response_item without caption text.
        row(
          'event_msg',
          {
            type: 'user_message',
            message: '',
            images: ['data:image/png;base64,AAA='],
          },
          '2026-01-01T00:00:05Z',
        ),
        row(
          'response_item',
          {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: '<image name=[Image #1]>' },
              { type: 'input_image', image_url: 'data:image/png;base64,AAA=' },
              { type: 'input_text', text: '</image>' },
            ],
          },
          '2026-01-01T00:00:05.100Z',
        ),
        row(
          'event_msg',
          {
            type: 'token_count',
            info: {
              model_context_window: 200_000,
              last_token_usage: { total_tokens: 180_000 },
            },
          },
          '2026-01-01T00:00:06Z',
        ),
        row(
          'response_item',
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'I see the screenshot' }],
          },
          '2026-01-01T00:00:06.100Z',
        ),
        row(
          'event_msg',
          { type: 'thread_rolled_back', num_turns: 1 },
          '2026-01-01T00:00:07Z',
        ),
      ]),
      'cx-rollback-image-only',
    )
    expect(partialAndImageOnly.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'Turn 1'],
      ['assistant', 'Answer 1'],
    ])
    expect(partialAndImageOnly.contextUsage).toEqual({
      usedTokens: 10_000,
      maxTokens: 200_000,
      percent: 5,
    })
  })
})

describe('transcript tail reader', () => {
  test('handles empty file, bounded pagination, loadEarlier, and partial trailing lines', async () => {
    const home = '/home/test'
    const claudePath = '.claude/projects/-repo/s1.jsonl'
    const binding: FileSessionBinding = {
      kind: 'file',
      engine: 'claude',
      sessionId: 's1',
      path: claudePath,
      source: 'label',
    }
    const files: Record<string, string> = { [claudePath]: '' }
    const io = makeMemoryIO(files, home)
    const remoteIo: TranscriptIO = { ...io, isLocal: () => false }

    const reader = createTranscriptTailReader({
      binding,
      on: 'remote-1',
      io: remoteIo,
      pageSize: 2,
    })
    expect(DEFAULT_TAIL_PAGE_SIZE).toBe(200)
    expect(await reader.open()).toEqual({
      messages: [],
      hasEarlier: false,
      firstLine: 1,
      totalLines: 0,
      nextOffset: 1,
    })

    const mkUser = (n: number) =>
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: `m${n}` },
      })
    files[claudePath] = `${mkUser(1)}\n${mkUser(2)}\n${mkUser(3)}\n`

    const opened = await reader.open()
    expect(opened.hasEarlier).toBe(true)
    expect(opened.firstLine).toBe(2)
    expect(opened.totalLines).toBe(3)
    expect(opened.nextOffset).toBe(4)
    expect(opened.messages.map((m) => m.text)).toEqual(['m2', 'm3'])

    // Append an incomplete trailing line without newline.
    files[claudePath] += '{"type":"user","message":{"role":"user","content":"m4'
    const partial = await reader.tail()
    expect(partial.messages.map((m) => m.text)).toEqual(['m2', 'm3'])
    expect(partial.nextOffset).toBe(4)

    // Finish writing the line.
    files[claudePath] += '"}}\n'
    const tailed = await reader.tail()
    expect(tailed.messages.map((m) => m.text)).toEqual(['m2', 'm3', 'm4'])
    expect(tailed.nextOffset).toBe(5)

    // Load earlier page.
    const earlier = await reader.loadEarlier()
    expect(earlier.hasEarlier).toBe(false)
    expect(earlier.firstLine).toBe(1)
    expect(earlier.messages.map((m) => m.text)).toEqual([
      'm1',
      'm2',
      'm3',
      'm4',
    ])
  })

  test('advances nextOffset accurately when file.read stops before requested end', () => {
    const split = splitCompleteLines(
      { text: '{"a":1}\n{"b":2}\n', first: 10, last: 11, lines: 50 },
      10,
    )
    expect(split.lines).toHaveLength(2)
    expect(split.nextOffset).toBe(12)

    const partialEof = splitCompleteLines(
      { text: '{"a":1}\n{"b":', first: 10, last: 11, lines: 11 },
      10,
    )
    expect(partialEof.lines).toHaveLength(1)
    expect(partialEof.nextOffset).toBe(11)
  })

  test('hydrates truncated agy USER_INPUT/PLANNER_RESPONSE lines from transcript_full.jsonl', async () => {
    const home = '/home/test'
    const compact =
      '.gemini/antigravity-cli/brain/id1/.system_generated/logs/transcript.jsonl'
    const full =
      '.gemini/antigravity-cli/brain/id1/.system_generated/logs/transcript_full.jsonl'
    const files: Record<string, string> = {
      [compact]: `${[
        JSON.stringify({
          type: 'USER_INPUT',
          step_index: 1,
          status: 'DONE',
          content: 'short',
          truncated_fields: ['content'],
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 2,
          status: 'DONE',
          content: 'preview',
          truncated_fields: ['content'],
        }),
        JSON.stringify({
          type: 'GENERIC',
          step_index: 3,
          status: 'DONE',
          content: 'compact tool out',
          truncated_fields: ['content'],
        }),
      ].join('\n')}\n`,
      [full]: `${[
        JSON.stringify({
          type: 'USER_INPUT',
          step_index: 1,
          status: 'DONE',
          content: '<USER_REQUEST>full prompt text</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 2,
          status: 'DONE',
          content: 'full assistant response',
        }),
        JSON.stringify({
          type: 'GENERIC',
          step_index: 3,
          status: 'DONE',
          content: 'should not be fetched',
        }),
      ].join('\n')}\n`,
    }

    const hydratedOffsets: number[] = []
    const baseIo = makeMemoryIO(files, home)
    const io: TranscriptIO = {
      ...baseIo,
      isLocal: () => false,
      async readLines(req) {
        if (req.path === full) hydratedOffsets.push(req.offset)
        return baseIo.readLines(req)
      },
    }

    const reader = createTranscriptTailReader({
      binding: {
        kind: 'file',
        engine: 'agy',
        sessionId: 'id1',
        path: compact,
        fullPath: full,
        source: 'label',
      },
      on: 'remote-1',
      io,
    })

    const snap = await reader.open()
    expect(hydratedOffsets.sort((a, b) => a - b)).toEqual([1, 2])
    expect(snap.messages[0]!.text).toBe('full prompt text')
    expect(snap.messages[1]!.text).toBe('full assistant response')
    expect(snap.messages[2]!.tools?.[0]?.output).toBe('compact tool out')

    // Subsequent tail does not re-hydrate already hydrated lines.
    await reader.tail()
    expect(hydratedOffsets).toHaveLength(2)
    expect(parseTranscript('claude', [], 'x').messages).toEqual([])
  })

  test('preserves structural sharing for unchanged historical messages across incremental tail()', async () => {
    const home = '/home/test'
    const claudePath = '.claude/projects/-repo/s-share.jsonl'
    const mkRow = (id: string, text: string) =>
      JSON.stringify({
        type: 'assistant',
        uuid: id,
        message: {
          id,
          role: 'assistant',
          content: [{ type: 'text', text }],
        },
      })
    const files: Record<string, string> = {
      [claudePath]: `${mkRow('m1', 'First reply')}\n${mkRow('m2', 'Second reply')}\n`,
    }
    const baseIo = makeMemoryIO(files, home)
    const reader = createTranscriptTailReader({
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: 's-share',
        path: claudePath,
        source: 'label',
      },
      on: 'remote-1',
      io: { ...baseIo, isLocal: () => false },
    })

    const snap1 = await reader.open()
    expect(snap1.messages).toHaveLength(2)

    // No-op EOF tail returns the exact cached snapshot.
    const noop = await reader.tail()
    expect(noop).toBe(snap1)

    // Incremental append reuses exact Message references for unchanged m1 & m2.
    files[claudePath] += `${mkRow('m3', 'Third reply')}\n`
    const snap2 = await reader.tail()
    expect(snap2.messages).toHaveLength(3)
    expect(snap2.messages[0]).toBe(snap1.messages[0])
    expect(snap2.messages[1]).toBe(snap1.messages[1])
    expect(snap2.messages[2]!.text).toBe('Third reply')
  })

  test('does not skip agy hydration on EOF tail() while truncated lines remain unhydrated', async () => {
    const home = '/home/test'
    const compact =
      '.gemini/antigravity-cli/brain/id-retry/.system_generated/logs/transcript.jsonl'
    const full =
      '.gemini/antigravity-cli/brain/id-retry/.system_generated/logs/transcript_full.jsonl'
    const files: Record<string, string> = {
      [compact]: `${JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        status: 'DONE',
        content: 'truncated preview',
        truncated_fields: ['content'],
      })}\n`,
      [full]: `${JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        status: 'DONE',
        content: 'full hydrated reply after retry',
      })}\n`,
    }

    let failFullRead = true
    const baseIo = makeMemoryIO(files, home)
    const io: TranscriptIO = {
      ...baseIo,
      isLocal: () => false,
      async readLines(req) {
        if (req.path === full && failFullRead) {
          throw new Error('transient read error')
        }
        return baseIo.readLines(req)
      },
    }

    const reader = createTranscriptTailReader({
      binding: {
        kind: 'file',
        engine: 'agy',
        sessionId: 'id-retry',
        path: compact,
        fullPath: full,
        source: 'label',
      },
      on: 'remote-1',
      io,
    })

    const initial = await reader.open()
    expect(initial.messages[0]!.text).toBe('truncated preview')

    // Even with zero new lines at EOF, tail() must retry hydrating the remaining truncated line.
    failFullRead = false
    const retried = await reader.tail()
    expect(retried).not.toBe(initial)
    expect(retried.messages[0]!.text).toBe('full hydrated reply after retry')

    // Once hydrated, a subsequent no-op EOF tail() reuses the cached snapshot.
    const cached = await reader.tail()
    expect(cached).toBe(retried)
  })
})

describe('contextUsage extraction and preservation', () => {
  test('extracts Claude context usage for 200k default and 1m models without clobbering on zero-usage rows', () => {
    const lines = jsonl([
      {
        type: 'assistant',
        uuid: 'a1',
        parentUuid: null,
        message: {
          id: 'msg-1',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          usage: {
            input_tokens: 1_000,
            cache_read_input_tokens: 40_000,
            cache_creation_input_tokens: 9_000,
            output_tokens: 300,
          },
          content: [{ type: 'text', text: 'First reply' }],
        },
      },
      {
        type: 'assistant',
        uuid: 'a2',
        parentUuid: 'a1',
        message: {
          id: 'msg-2',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          usage: {
            input_tokens: 420,
            cache_read_input_tokens: 100_000,
            cache_creation_input_tokens: 13_000,
            output_tokens: 600,
          },
          content: [{ type: 'text', text: 'Second reply' }],
        },
      },
      {
        type: 'assistant',
        uuid: 'a3',
        parentUuid: 'a2',
        message: {
          id: 'msg-3',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 0 },
          content: [{ type: 'text', text: 'Zero-usage synthetic row' }],
        },
      },
    ])
    const res = parseClaudeTranscript(lines, 'c-200k')
    expect(res.contextUsage).toEqual({
      usedTokens: 113_420,
      maxTokens: 200_000,
      percent: 57,
    })

    const oneM = parseClaudeTranscript(
      jsonl([
        {
          type: 'assistant',
          message: {
            id: 'msg-1m',
            role: 'assistant',
            model: 'claude-opus-4-6[1m]',
            usage: {
              input_tokens: 500,
              cache_read_input_tokens: 249_500,
              cache_creation_input_tokens: 0,
            },
            content: [{ type: 'text', text: 'Big context' }],
          },
        },
      ]),
      'c-1m',
    )
    expect(oneM.contextUsage).toEqual({
      usedTokens: 250_000,
      maxTokens: 1_000_000,
      percent: 25,
    })

    // Session switched to opus[1m] keeps 1M window even when API rows emit base model id,
    // and > 200k usage promotes to 1M even without an explicit [1m] tag.
    const stickyOneM = parseClaudeTranscript(
      jsonl([
        {
          type: 'user',
          isMeta: true,
          message: {
            role: 'user',
            content:
              '<local-command-stdout>Set model to opus[1m]</local-command-stdout>',
          },
        },
        {
          type: 'assistant',
          message: {
            id: 'msg-sticky',
            role: 'assistant',
            model: 'claude-opus-4-6',
            usage: { input_tokens: 150_000 },
            content: [{ type: 'text', text: 'Sticky 1m' }],
          },
        },
      ]),
      'c-1m-sticky',
    )
    expect(stickyOneM.contextUsage).toEqual({
      usedTokens: 150_000,
      maxTokens: 1_000_000,
      percent: 15,
    })

    const inferredOneM = parseClaudeTranscript(
      jsonl([
        {
          type: 'assistant',
          message: {
            id: 'msg-over-200k',
            role: 'assistant',
            model: 'claude-opus-4-6',
            usage: { input_tokens: 250_000 },
            content: [{ type: 'text', text: 'Over 200k' }],
          },
        },
      ]),
      'c-1m-over',
    )
    expect(inferredOneM.contextUsage).toEqual({
      usedTokens: 250_000,
      maxTokens: 1_000_000,
      percent: 25,
    })

    // Trailing <synthetic> error/abort row must not clobber prior real model or contextUsage (#1070).
    const withTrailingSynthetic = parseClaudeTranscript(
      jsonl([
        {
          type: 'assistant',
          uuid: 'a1',
          parentUuid: null,
          message: {
            id: 'msg-real',
            role: 'assistant',
            model: 'claude-opus-4-6[1m]',
            usage: {
              input_tokens: 1_000,
              cache_read_input_tokens: 199_000,
            },
            content: [{ type: 'text', text: 'Real reply' }],
          },
        },
        {
          type: 'assistant',
          uuid: 'a2',
          parentUuid: 'a1',
          message: {
            id: 'msg-synth',
            role: 'assistant',
            model: '<synthetic>',
            usage: { input_tokens: 0, output_tokens: 0 },
            content: [{ type: 'text', text: 'Interrupted' }],
          },
        },
      ]),
      'c-synth-trailing',
    )
    expect(withTrailingSynthetic.model).toBe('claude-opus-4-6[1m]')
    expect(withTrailingSynthetic.contextUsage).toEqual({
      usedTokens: 200_000,
      maxTokens: 1_000_000,
      percent: 20,
    })

    // Sessions containing only <synthetic> rows must not surface model: '<synthetic>' (#1070).
    const onlySynthetic = parseClaudeTranscript(
      jsonl([
        {
          type: 'assistant',
          uuid: 'a1',
          parentUuid: null,
          message: {
            id: 'msg-only-synth',
            role: 'assistant',
            model: '<synthetic>',
            usage: { input_tokens: 0 },
            content: [{ type: 'text', text: 'Synthetic error' }],
          },
        },
      ]),
      'c-synth-only',
    )
    expect(onlySynthetic.model).toBeUndefined()
  })

  test('extracts Codex context usage from token_count / turn_context and applies model fallbacks', () => {
    const withWindow = parseCodexTranscript(
      jsonl([
        {
          type: 'turn_context',
          payload: { model: 'gpt-5-codex', model_context_window: 272_000 },
        },
        {
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: {
                input_tokens: 120_000,
                cached_input_tokens: 90_000,
                output_tokens: 2_400,
                total_tokens: 122_400,
              },
              model_context_window: 272_000,
            },
          },
        },
      ]),
      'cx-win',
    )
    expect(withWindow.contextUsage).toEqual({
      usedTokens: 122_400,
      maxTokens: 272_000,
      percent: 45,
    })

    const fallbackO3 = parseCodexTranscript(
      jsonl([
        { type: 'session_meta', payload: { model: 'o3' } },
        {
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: {
                input_tokens: 160_000,
                output_tokens: 4_000,
              },
            },
          },
        },
      ]),
      'cx-o3',
    )
    expect(fallbackO3.contextUsage).toEqual({
      usedTokens: 164_000,
      maxTokens: 200_000,
      percent: 82,
    })

    // Unrecognized model without explicit model_context_window leaves maxTokens/percent null (#1070).
    const unknownFallback = parseCodexTranscript(
      jsonl([
        { type: 'session_meta', payload: { model: 'custom-local-llm' } },
        {
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { total_tokens: 42_000 },
            },
          },
        },
      ]),
      'cx-unknown',
    )
    expect(unknownFallback.contextUsage).toEqual({
      usedTokens: 42_000,
      maxTokens: null,
      percent: null,
    })

    // Known gpt-5/codex models still infer 272k when model_context_window is omitted (#1070).
    const fallbackGpt5 = parseCodexTranscript(
      jsonl([
        { type: 'session_meta', payload: { model: 'gpt-5-codex' } },
        {
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { total_tokens: 136_000 },
            },
          },
        },
      ]),
      'cx-gpt5-fallback',
    )
    expect(fallbackGpt5.contextUsage).toEqual({
      usedTokens: 136_000,
      maxTokens: 272_000,
      percent: 50,
    })
  })

  test('updates Codex model, reasoning effort, and mode on event_msg thread_settings_applied', () => {
    const applied = parseCodexTranscript(
      jsonl([
        {
          type: 'turn_context',
          payload: {
            model: 'gpt-6.3-astra',
            effort: 'high',
            collaboration_mode: { mode: 'default' },
          },
        },
        {
          type: 'event_msg',
          payload: {
            type: 'thread_settings_applied',
            thread_settings: {
              model: 'gpt-6.2-astra',
              reasoning_effort: 'XHIGH',
              collaboration_mode: { mode: 'plan' },
            },
          },
        },
      ]),
      'cx-settings-applied',
    )
    expect(applied.model).toBe('gpt-6.2-astra')
    expect(applied.effort).toBe('xhigh')
    expect(applied.permissionMode).toBe('plan')

    // Switching to a model with null/omitted reasoning_effort clears stale effort
    const cleared = parseCodexTranscript(
      jsonl([
        {
          type: 'turn_context',
          payload: { model: 'gpt-6.3-astra', effort: 'high' },
        },
        {
          type: 'event_msg',
          payload: {
            type: 'thread_settings_applied',
            thread_settings: {
              model: 'gpt-no-think',
              reasoning_effort: null,
            },
          },
        },
      ]),
      'cx-settings-cleared',
    )
    expect(cleared.model).toBe('gpt-no-think')
    expect(cleared.effort).toBeUndefined()
  })

  test('extracts Pi and Agy context usage and leaves unknown maxTokens as null or absent', () => {
    const piKnown = parsePiTranscript(
      jsonl([
        {
          type: 'message',
          id: 'p1',
          parentId: null,
          message: {
            role: 'assistant',
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            usage: {
              input: 2_000,
              cacheRead: 78_000,
              cacheWrite: 10_000,
              output: 500,
              totalTokens: 90_500,
            },
            content: [{ type: 'text', text: 'Done' }],
          },
        },
      ]),
      'pi-known',
    )
    expect(piKnown.contextUsage).toEqual({
      usedTokens: 90_000,
      maxTokens: 200_000,
      percent: 45,
    })

    const piUnknown = parsePiTranscript(
      jsonl([
        {
          type: 'message',
          id: 'p2',
          parentId: null,
          message: {
            role: 'assistant',
            provider: 'local',
            model: 'custom-7b',
            usage: { totalTokens: 42_000 },
            content: [{ type: 'text', text: 'Local reply' }],
          },
        },
      ]),
      'pi-unknown',
    )
    expect(piUnknown.contextUsage).toEqual({
      usedTokens: 42_000,
      maxTokens: null,
      percent: null,
    })

    const agyAbsent = parseAgyTranscript(
      jsonl([
        {
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          status: 'DONE',
          model: 'gemini-4-pro',
          content: 'No usage field',
        },
      ]),
      'agy-no-usage',
    )
    expect(agyAbsent.contextUsage).toBeUndefined()

    const agyWithUsage = parseAgyTranscript(
      jsonl([
        {
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          status: 'DONE',
          model: 'gemini-4-pro',
          usage: { input_tokens: 150_000, cache_read_input_tokens: 50_000 },
          content: 'With usage',
        },
      ]),
      'agy-usage',
    )
    expect(agyWithUsage.contextUsage).toEqual({
      usedTokens: 200_000,
      maxTokens: 1_000_000,
      percent: 20,
    })

    // cached_input_tokens is a subset of prompt_tokens (not additive), and inherits running session model.
    const agySubsetAndInherited = parseAgyTranscript(
      jsonl([
        {
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          status: 'DONE',
          model: 'gemini-4-pro',
          content: 'Step 1 sets model',
        },
        {
          type: 'PLANNER_RESPONSE',
          step_index: 2,
          status: 'DONE',
          usage: { prompt_tokens: 120_000, cached_input_tokens: 80_000 },
          content: 'Step 2 inherits model',
        },
      ]),
      'agy-subset',
    )
    expect(agySubsetAndInherited.contextUsage).toEqual({
      usedTokens: 120_000,
      maxTokens: 1_000_000,
      percent: 12,
    })

    // Real agy PLANNER_RESPONSE stores top-level input_tokens + cache_read_tokens (+ optional cache_creation_tokens) (#1070).
    const agyTopLevel = parseAgyTranscript(
      jsonl([
        {
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          status: 'DONE',
          model: 'gemini-4-neon-xhigh',
          input_tokens: 3_173,
          cache_read_tokens: 331_288,
          output_tokens: 1_955,
          content: 'Step 1',
        },
      ]),
      'agy-top-level',
    )
    expect(agyTopLevel.contextUsage).toEqual({
      usedTokens: 334_461,
      maxTokens: 1_000_000,
      percent: 33,
    })

    const agyTopLevelWithCreation = parseAgyTranscript(
      jsonl([
        {
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          status: 'DONE',
          model: 'gemini-4-carbon-high',
          input_tokens: 10_000,
          cache_read_tokens: 40_000,
          cache_creation_tokens: 50_000,
          cached_input_tokens: 25_000,
          content: 'Step 1 with creation and non-additive subset',
        },
      ]),
      'agy-top-level-create',
    )
    expect(agyTopLevelWithCreation.contextUsage).toEqual({
      usedTokens: 100_000,
      maxTokens: 1_000_000,
      percent: 10,
    })

    // AGY Claude >200k promotes to 1M (avoiding false 100% red alerts), CHECKPOINT rows do not
    // overwrite contextUsage, empty nested usage falls back to top-level tokens, and top-level
    // max_tokens does not hijack context_window (#1070).
    const agyClaude1MAndCheckpoint = parseAgyTranscript(
      jsonl([
        {
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          status: 'DONE',
          model: 'claude-opus-5-5-high',
          usage: {},
          max_tokens: 8_192,
          input_tokens: 2_682,
          cache_read_tokens: 265_078,
          content: 'Large Claude turn inside agy',
        },
        {
          type: 'CHECKPOINT',
          step_index: 2,
          status: 'DONE',
          input_tokens: 89_961,
          cache_read_tokens: 474_001,
          content: 'Compaction summary',
        },
      ]),
      'agy-claude-checkpoint',
    )
    expect(agyClaude1MAndCheckpoint.contextUsage).toEqual({
      usedTokens: 267_760,
      maxTokens: 1_000_000,
      percent: 27,
    })
  })

  test('preserves contextUsage across tail updates, failedBindingState, and stateSignature', async () => {
    const home = '/home/test'
    const claudePath = '.claude/projects/-repo/ctx.jsonl'
    const row1 = JSON.stringify({
      type: 'assistant',
      message: {
        id: 'a1',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 20_000, cache_read_input_tokens: 20_000 },
        content: [{ type: 'text', text: 'Turn 1' }],
      },
    })
    const row2 = JSON.stringify({
      type: 'assistant',
      message: {
        id: 'a2',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 10_000, cache_read_input_tokens: 150_000 },
        content: [{ type: 'text', text: 'Turn 2' }],
      },
    })
    const files: Record<string, string> = { [claudePath]: `${row1}\n` }
    const io: TranscriptIO = {
      ...makeMemoryIO(files, home),
      isLocal: () => false,
    }
    const binding: FileSessionBinding = {
      kind: 'file',
      engine: 'claude',
      sessionId: 'ctx',
      path: claudePath,
      source: 'label',
    }
    const reader = createTranscriptTailReader({ binding, on: 'remote', io })
    const first = await reader.open()
    expect(first.contextUsage).toEqual({
      usedTokens: 40_000,
      maxTokens: 200_000,
      percent: 20,
    })

    files[claudePath] += `${row2}\n`
    const second = await reader.tail()
    expect(second.contextUsage).toEqual({
      usedTokens: 160_000,
      maxTokens: 200_000,
      percent: 80,
    })

    const cachedState = {
      terminal: 't1',
      binding: {
        kind: 'file' as const,
        engine: 'claude' as const,
        sessionId: 'ctx',
        source: 'label' as const,
      },
      messages: second.messages,
      model: second.model,
      contextUsage: second.contextUsage,
      hasEarlier: false,
      totalLines: 2,
    }
    const failed = failedBindingState(
      't1',
      binding,
      cachedState,
      new Error('transient'),
    )
    expect(failed.contextUsage).toEqual(second.contextUsage)

    const sigA = stateSignature(cachedState)
    const sigB = stateSignature({
      ...cachedState,
      contextUsage: { usedTokens: 170_000, maxTokens: 200_000, percent: 85 },
    })
    expect(sigB).not.toBe(sigA)
  })

  test('tail reader memoizes no-op tails, resets on same-length overlap rewrite, and opens <=100 lines in 1 RPC', async () => {
    const home = '/home/test'
    const claudePath = '.claude/projects/-repo/perf.jsonl'
    const mkUser = (n: number) =>
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: `msg-${n}` },
      })
    const files: Record<string, string> = {
      [claudePath]: `${Array.from({ length: 60 }, (_, i) => mkUser(i + 1)).join('\n')}\n`,
    }
    const readCalls: Array<{ offset: number; limit: number }> = []
    const baseIo = makeMemoryIO(files, home)
    const io: TranscriptIO = {
      ...baseIo,
      isLocal: () => false,
      async readLines(req) {
        readCalls.push({ offset: req.offset, limit: req.limit })
        return baseIo.readLines(req)
      },
    }
    const binding: FileSessionBinding = {
      kind: 'file',
      engine: 'claude',
      sessionId: 'perf',
      path: claudePath,
      source: 'label',
    }

    const reader = createTranscriptTailReader({ binding, on: 'remote', io })
    const opened = await reader.open()
    expect(readCalls).toHaveLength(1)
    expect(opened.messages).toHaveLength(60)
    expect(opened.hasEarlier).toBe(false)

    // No-op tail returns exact cached snapshot reference with zero re-parse.
    const noop = await reader.tail()
    expect(noop).toBe(opened)

    // Rotating/rewriting file in place with the SAME line count changes overlap line -> resets via open().
    files[claudePath] =
      `${Array.from({ length: 60 }, (_, i) => mkUser(1000 + i + 1)).join('\n')}\n`
    const rotated = await reader.tail()
    expect(rotated).not.toBe(opened)
    expect(rotated.messages[0]?.text).toBe('msg-1001')
    expect(rotated.messages[59]?.text).toBe('msg-1060')

    // 140-line file reuses probe lines 1..100 and fetches only 101..140 in the second RPC.
    readCalls.length = 0
    files[claudePath] =
      `${Array.from({ length: 140 }, (_, i) => mkUser(i + 1)).join('\n')}\n`
    const reopened = await reader.open()
    expect(reopened.messages).toHaveLength(140)
    expect(reopened.messages[0]?.text).toBe('msg-1')
    expect(reopened.messages[139]?.text).toBe('msg-140')
    expect(readCalls).toEqual([
      { offset: 1, limit: 100 },
      { offset: 101, limit: 100 },
    ])
  })

  test('paginated agy tail reader drops stale suffix when rewind crosses before firstLine and stitches on loadEarlier (#1096)', async () => {
    const home = '/home/test'
    const compact =
      '.gemini/antigravity-cli/brain/id-rewind/.system_generated/logs/transcript.jsonl'
    const row = (stepIndex: number, type: string, content: string) =>
      JSON.stringify({
        type,
        step_index: stepIndex,
        status: 'DONE',
        content,
      })
    const initial = [
      row(1, 'USER_INPUT', '<USER_REQUEST>Turn 1</USER_REQUEST>'),
      row(2, 'PLANNER_RESPONSE', 'Answer 1'),
      row(3, 'USER_INPUT', '<USER_REQUEST>Abandoned 2</USER_REQUEST>'),
      row(4, 'PLANNER_RESPONSE', 'Abandoned answer 2'),
      row(5, 'USER_INPUT', '<USER_REQUEST>Abandoned 3</USER_REQUEST>'),
      row(6, 'PLANNER_RESPONSE', 'Abandoned answer 3'),
    ]
    const files: Record<string, string> = {
      [compact]: `${initial.join('\n')}\n`,
    }
    const io: TranscriptIO = {
      ...makeMemoryIO(files, home),
      isLocal: () => false,
    }
    const binding: FileSessionBinding = {
      kind: 'file',
      engine: 'agy',
      sessionId: 'id-rewind',
      path: compact,
      source: 'label',
    }

    const reader = createTranscriptTailReader({
      binding,
      on: 'remote',
      io,
      pageSize: 3,
    })
    const opened = await reader.open()
    expect(opened.firstLine).toBe(4)
    expect(opened.messages.map((m) => m.text)).toEqual([
      'Abandoned answer 2',
      'Abandoned 3',
      'Abandoned answer 3',
    ])

    // Rewind all the way back to step_index 3 (which sits BEFORE firstLine = 4).
    files[compact] +=
      `${row(3, 'USER_INPUT', '<USER_REQUEST>Rewound 2</USER_REQUEST>')}\n`
    const rewound = await reader.tail()
    expect(rewound.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'Rewound 2'],
    ])

    // Loading earlier lines 1..3 stitches Turn 1 + Answer 1 cleanly without reviving abandoned 2/3.
    const earlier = await reader.loadEarlier()
    expect(earlier.firstLine).toBe(1)
    expect(earlier.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'Turn 1'],
      ['assistant', 'Answer 1'],
      ['user', 'Rewound 2'],
    ])
  })
})

describe('Stage-2 turn-reducer primitives', () => {
  test('accumulates AssistantDraft blocks, deduplicates thinking/tool IDs, and tracks body presence', () => {
    const draft = createAssistantDraft('m1', 's1', TS)
    expect(hasAssistantBody(draft)).toBe(false)
    expect(hasAssistantMessageBody(draft.message)).toBe(false)

    expect(appendAssistantText(draft, '   ')).toBeNull()
    expect(appendAssistantThinking(draft, 'Step 1', { dedupeLast: true })).toBe(
      true,
    )
    expect(appendAssistantThinking(draft, 'Step 1', { dedupeLast: true })).toBe(
      false,
    )
    const commentary = appendAssistantText(draft, 'Checking files', {
      commentary: true,
    })
    expect(commentary).toEqual({
      type: 'text',
      text: 'Checking files',
      commentary: true,
    })

    const tracker = new PendingToolTracker()
    const call = {
      id: 't1',
      name: 'bash',
      input: { cmd: 'ls' },
      status: 'pending' as const,
    }
    expect(appendAssistantToolCall(draft, call, { dedupeById: true })).toBe(
      true,
    )
    expect(appendAssistantToolCall(draft, call, { dedupeById: true })).toBe(
      false,
    )
    tracker.register(call)

    const settled = tracker.settle('t1', {
      output: 'Exit code: 1\nboom',
      isError: (out) => out.includes('Exit code: 1'),
    })
    expect(settled).toBe(call)
    expect(call.status).toBe('error')
    expect(call.isError).toBe(true)
    expect(call.output).toBe('Exit code: 1\nboom')

    syncAssistantDraft(draft)
    expect(hasAssistantBody(draft)).toBe(true)
    expect(hasAssistantMessageBody(draft.message)).toBe(true)
    expect(draft.message.thinking).toBe('Step 1')
    expect(draft.message.text).toBe('Checking files')
    expect(draft.message.blocks).toEqual([
      { type: 'thinking', text: 'Step 1' },
      { type: 'text', text: 'Checking files', commentary: true },
      { type: 'tool', id: 't1' },
    ])
  })

  test('walks active parent chains, retains parallel tool_result siblings (#1275), prunes rewound indices, and rolls back turns', () => {
    type Node = {
      id: string | null
      parent: string | null
      role: 'user' | 'assistant'
      uses?: string[]
      results?: string[]
      pureResults?: string[]
    }
    const nodes: Node[] = [
      { id: 'a1', parent: null, role: 'assistant', uses: ['t1', 't2'] },
      {
        id: 'u-t1',
        parent: 'a1',
        role: 'user',
        results: ['t1'],
        pureResults: ['t1'],
      },
      {
        id: 'u-t2',
        parent: 'a1',
        role: 'user',
        results: ['t2'],
        pureResults: ['t2'],
      },
      { id: 'u-dead', parent: 'a1', role: 'user' },
      { id: 'a2', parent: 'u-t2', role: 'assistant' },
    ]
    const active = walkActiveParentChain(nodes, {
      getId: (n) => n.id,
      getParentId: (n) => n.parent,
      isLeafCandidate: () => true,
      expandActiveIds: (all, ids) =>
        retainParallelToolResultSiblings(all, ids, {
          getId: (n) => n.id,
          getParentId: (n) => n.parent,
          isAssistant: (n) => n.role === 'assistant',
          isUser: (n) => n.role === 'user',
          getToolUseIds: (n) => n.uses ?? [],
          getToolResultIds: (n) => n.results ?? [],
          getPureToolResultIds: (n) => n.pureResults ?? [],
        }),
    })
    expect(active.map((n) => n.id)).toEqual(['a1', 'u-t1', 'u-t2', 'a2'])

    const steps = [{ idx: 1 }, { idx: 2 }, { idx: 3 }]
    pruneRewoundStepsByIndex(steps, 2, (s) => s.idx)
    expect(steps).toEqual([{ idx: 1 }])

    const tracker = new PendingToolTracker()
    const tool = { id: 'c2', name: 'sh', status: 'pending' as const }
    tracker.register(tool)
    const msgs = [
      {
        id: 'u1',
        sessionId: 's',
        role: 'user' as const,
        text: 'hi',
        createdAt: TS,
      },
      {
        id: 'u2',
        sessionId: 's',
        role: 'user' as const,
        text: 'bye',
        createdAt: TS,
      },
      {
        id: 'a2',
        sessionId: 's',
        role: 'assistant' as const,
        text: '',
        tools: [tool],
        createdAt: TS,
      },
    ]
    const boundaries: UserTurnBoundary[] = [
      { messageIndex: 0, tokensBefore: null },
      { messageIndex: 1, tokensBefore: 1200 },
    ]
    const restored = rollbackTurnHistory({
      messages: msgs,
      userTurns: boundaries,
      numTurns: 1,
      pendingTools: tracker,
    })
    expect(restored).toBe(1200)
    expect(msgs.map((m) => m.id)).toEqual(['u1'])
    expect(tracker.take('c2')).toBeUndefined()
  })

  test('computes additive and subset context usage accurately', () => {
    expect(
      computeAdditiveContextUsage({
        input: 10_000,
        cacheRead: 240_000,
        cacheWrite: 10_000,
        model: 'claude-sonnet-4-6',
        promoteClaudeToOneMillion: true,
      }),
    ).toEqual({ usedTokens: 260_000, maxTokens: 1_000_000, percent: 26 })

    expect(
      computeAdditiveContextUsage({
        input: 0,
        fallbackTotal: 50_000,
        explicitMax: 100_000,
      }),
    ).toEqual({ usedTokens: 50_000, maxTokens: 100_000, percent: 50 })

    expect(
      resolveSubsetUsedTokens({
        totalTokens: null,
        inputTokens: 1200,
        outputTokens: 300,
      }),
    ).toBe(1500)
    expect(
      resolveSubsetUsedTokens({
        totalTokens: 9000,
        inputTokens: 1200,
        outputTokens: 300,
      }),
    ).toBe(9000)
  })
})
