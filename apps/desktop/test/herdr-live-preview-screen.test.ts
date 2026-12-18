import { describe, expect, test } from 'bun:test'
import {
  extractHerdrLivePreview,
  LIVE_PREVIEW_MAX_BYTES,
  previewMatchesCommittedMessage,
  supportsLivePreviewEngine,
  truncatePreviewUtf8,
  visualWidth,
} from '../src/main/herdr/live-preview-screen.ts'

const CLAUDE_RULE = '─'.repeat(120)
const CLAUDE_FOOTER =
  '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ← for agents'
const CLAUDE_SPINNER = '✢ Schlepping… (5s · ↓ 77 tokens)'
const CLAUDE_QUEUED = '  ⎿  Queued · ctrl+enter to send now'
const CLAUDE_EFFORT = `${' '.repeat(100)}◐ medium · /effort`
const claudeScreen = (...rows: string[]) =>
  [
    ...rows,
    '',
    CLAUDE_SPINNER,
    '',
    CLAUDE_EFFORT,
    CLAUDE_RULE,
    '❯',
    CLAUDE_RULE,
    CLAUDE_FOOTER,
  ].join('\n')

const CODEX_RULE = '─'.repeat(119)
const CODEX_MODEL = '  gpt-5.4 default · /tmp/work · Warmup-8893'
const CODEX_WORKING =
  '  ← for agents · esc to interrupt                          ⚠ 2 warnings · f2 to view'
const CODEX_PROMPT = 'primary-check-4098'
const codexScreen = (...rows: string[]) =>
  [
    '› Warmup-8893',
    '',
    '• Overview',
    '',
    '  Worked for <1s • 07:09',
    '',
    '',
    `› ${CODEX_PROMPT}`,
    '',
    '',
    ...rows,
    '',
    CODEX_RULE,
    '› Ask Codex to do anything',
    CODEX_RULE,
    CODEX_MODEL,
    CODEX_WORKING,
  ].join('\n')

describe('supportsLivePreviewEngine & width/UTF-8 helpers', () => {
  test('enables only verified engines and normalizes aliases', () => {
    expect(supportsLivePreviewEngine('claude')).toBe(true)
    expect(supportsLivePreviewEngine('claude-code')).toBe(true)
    expect(supportsLivePreviewEngine('codex')).toBe(true)
    expect(supportsLivePreviewEngine('agy')).toBe(false)
    expect(supportsLivePreviewEngine('antigravity')).toBe(false)
    expect(supportsLivePreviewEngine('pi')).toBe(false)
    expect(supportsLivePreviewEngine('vela')).toBe(false)
    expect(supportsLivePreviewEngine('zsh')).toBe(false)
    expect(supportsLivePreviewEngine(null)).toBe(false)
  })

  test('computes East-Asian and emoji visual width without Bun.stringWidth', () => {
    expect(visualWidth('hello')).toBe(5)
    expect(visualWidth('● 가나다라마바사')).toBe(16)
    expect(visualWidth('中文テスト')).toBe(10)
    expect(visualWidth('a🌿b')).toBe(4)
    expect(visualWidth('e\u0301')).toBe(1)
  })

  test('truncates UTF-8 at exact byte cap without splitting Hangul or emoji surrogates', () => {
    const prefix = '가'.repeat(5461) // 16383 bytes
    expect(Buffer.byteLength(prefix, 'utf8')).toBe(16383)
    const truncated = truncatePreviewUtf8(`${prefix}🌿`, LIVE_PREVIEW_MAX_BYTES)
    expect(truncated).toBe(prefix)
    expect(Buffer.byteLength(truncated, 'utf8')).toBeLessThanOrEqual(
      LIVE_PREVIEW_MAX_BYTES,
    )
  })
})

describe('Claude live PTY screen preview', () => {
  test('extracts growing reply block above spinner and strips ANSI sequences', () => {
    const screen = claudeScreen(
      '❯ First question',
      '● First answer.',
      '❯ Next question',
      '',
      '\x1b[32m●\x1b[0m Amberlake opens beside a long valley where the westbound train pauses.',
      '  The first platform looks out over fresh water and narrow footpaths.',
    )
    expect(extractHerdrLivePreview('claude', screen)).toEqual({
      text: 'Amberlake opens beside a long valley where the westbound train pauses.\nThe first platform looks out over fresh water and narrow footpaths.',
    })
  })

  test('skips queued prompts including wrapped multi-prompt groups', () => {
    const screen = claudeScreen(
      '● Current answer',
      '  still arriving',
      '',
      '❯ My follow-up',
      '  wraps here',
      CLAUDE_QUEUED,
    ).replace('\n❯\n', '\n❯\u00a0Press up to edit queued messages\n')
    expect(extractHerdrLivePreview('claude', screen)?.text).toBe(
      'Current answer\nstill arriving',
    )

    const bar = '─'.repeat(40)
    const narrow = [
      '● 이곳은 서울에서 멀리 떨어진 작은',
      '  마을로 사람들은 벚꽃이 피기 시작하는',
      '',
      '❯ This is a very long queued followup',
      '  that will wrap.',
      '❯ second message queued for you',
      CLAUDE_QUEUED,
      '',
      '· Fiddle-faddling… (3s · ↓ 75 tokens)',
      '                    ◐ medium · /effort',
      bar,
      '❯\u00a0Press up to edit queued messages',
      bar,
      '  ⏵⏵ auto mode on · esc to interrupt …',
    ].join('\n')
    expect(extractHerdrLivePreview('claude', narrow)?.text).toBe(
      '이곳은 서울에서 멀리 떨어진 작은\n마을로 사람들은 벚꽃이 피기 시작하는',
    )
  })

  test('joins full-width CJK soft-wraps while preserving paragraph breaks', () => {
    const bar = '─'.repeat(16)
    const screen = [
      '● 가나다라마바사',
      '  아자차',
      '',
      '  다음 문단',
      bar,
      '❯',
      bar,
      '  esc to interrupt',
    ].join('\n')
    expect(extractHerdrLivePreview('claude', screen)?.text).toBe(
      '가나다라마바사아자차\n\n다음 문단',
    )
  })

  test('stitches scrolled-off replies only on unique prefix anchor overlap', () => {
    const previous = {
      text: 'First sentence\nA line that remained on screen\nAnd another line',
    }
    const scrolled = claudeScreen(
      '  A line that remained on screen',
      '  And another line',
      '  Now more.',
    )
    expect(extractHerdrLivePreview('claude', scrolled, previous)?.text).toBe(
      `${previous.text}\nNow more.`,
    )

    const rewrapped = claudeScreen(
      '  A line that remained on screen',
      '  And',
      '  another line',
      '  Now more.',
    )
    expect(extractHerdrLivePreview('claude', rewrapped, previous)?.text).toBe(
      'First sentence\nA line that remained on screen\nAnd\nanother line\nNow more.',
    )

    expect(
      extractHerdrLivePreview('claude', scrolled, {
        text: 'A different reply',
      }),
    ).toBeNull()
    expect(
      extractHerdrLivePreview(
        'claude',
        claudeScreen('  And another line', '  Now more.'),
        previous,
      ),
    ).toBeNull()
    expect(
      extractHerdrLivePreview(
        'claude',
        claudeScreen('  A line that remained on screen', '  Changed line'),
        previous,
      ),
    ).toBeNull()
  })

  test('bounds oversized frames at 16 KiB UTF-8 and retains rolling tail for scrolling', () => {
    const prefix = '가'.repeat(5461)
    const first = extractHerdrLivePreview(
      'claude',
      claudeScreen(`● ${prefix}🌿`),
    )
    expect(first?.text).toBe(prefix)
    expect(first?.tail).toBeDefined()
    const next = extractHerdrLivePreview(
      'claude',
      claudeScreen(`● ${prefix}🌿 grows`),
      first,
    )
    expect(next?.text).toBe(prefix)
    expect(next?.tail?.endsWith('🌿 grows')).toBe(true)

    // Poll 1 under cap (200B, tail === undefined) -> Poll 2 jumps over 16 KiB -> freezes at 16 KiB, NOT 200B.
    const small = extractHerdrLivePreview(
      'claude',
      claudeScreen(`● ${'a'.repeat(200)}`),
    )
    expect(small?.text.length).toBe(200)
    expect(small?.tail).toBeUndefined()
    const crossed = extractHerdrLivePreview(
      'claude',
      claudeScreen(`● ${'a'.repeat(17_000)}`),
      small,
    )
    expect(crossed?.text.length).toBe(LIVE_PREVIEW_MAX_BYTES)
    expect(crossed?.tail?.length).toBe(LIVE_PREVIEW_MAX_BYTES)
    const afterCrossed = extractHerdrLivePreview(
      'claude',
      claudeScreen(`● ${'a'.repeat(17_500)}`),
      crossed,
    )
    expect(afterCrossed?.text.length).toBe(LIVE_PREVIEW_MAX_BYTES)
  })

  test('preserves paragraphs, indentation, ⏺ marker, CRLF, and multiline drafts', () => {
    const screen = [
      '⏺ First paragraph',
      '',
      '  Second paragraph',
      '    indented',
      '',
      CLAUDE_RULE,
      '❯ draft',
      '  ● More draft text',
      CLAUDE_RULE,
      CLAUDE_FOOTER,
    ].join('\r\n')
    expect(extractHerdrLivePreview('claude', screen)?.text).toBe(
      'First paragraph\n\nSecond paragraph\n  indented',
    )
  })

  test.each([
    ['scrolled away with no previous', '  only the end remains'],
    ['unmarked prompt', '● Earlier\n❯ Just entered'],
    [
      'unanswered prompt above queue',
      `● Earlier\n\n❯ Just entered\n\n❯ Queued\n${CLAUDE_QUEUED}`,
    ],
    ['incomplete queue', `● Earlier\n${CLAUDE_QUEUED}`],
    ['bash tool call', '● Bash(ls)'],
    ['MCP tool call', '● plugin - search (MCP)(query)'],
    ['tool output', '● Found it\n  ⎿  List of files'],
    ['collapsed tools', '● Read 2 files (ctrl+o\n  to expand)'],
    ['wrapped expand hint', '● Searched for a pattern (ctrl+o to\n  expand)'],
    ['picker menu', '● Earlier\n❯ 1. Allow'],
    ['unknown status line', '● Earlier\n✻ Unknown'],
  ])('rejects %s', (_label, rows) => {
    expect(extractHerdrLivePreview('claude', claudeScreen(rows))).toBeNull()
  })

  test('requires active composer box and esc to interrupt strictly below bottom rule', () => {
    expect(
      extractHerdrLivePreview(
        'claude',
        [
          '● Answer',
          CLAUDE_SPINNER,
          CLAUDE_RULE,
          '❯ esc to interrupt',
          CLAUDE_RULE,
          '  ? for shortcuts',
        ].join('\n'),
      ),
    ).toBeNull()
    expect(
      extractHerdrLivePreview(
        'claude',
        ['● Answer', CLAUDE_SPINNER, CLAUDE_RULE, '❯', CLAUDE_FOOTER].join(
          '\n',
        ),
      ),
    ).toBeNull()
    expect(
      extractHerdrLivePreview(
        'claude',
        [
          '● Answer',
          CLAUDE_SPINNER,
          CLAUDE_RULE,
          '❯ 1. Allow',
          CLAUDE_RULE,
          '  esc to cancel',
        ].join('\n'),
      ),
    ).toBeNull()
  })
})

describe('Codex live PTY screen preview', () => {
  test('extracts current prose answer and checks lastUserPrompt when provided', () => {
    const screen = codexScreen(
      '• Amberlake is a small village on a river. The train stops at',
      '  the bridge before the tracks turn south.',
      '',
      '  1. The northbound train leaves at 7 AM.',
    )
    const expected =
      'Amberlake is a small village on a river. The train stops at\nthe bridge before the tracks turn south.\n\n1. The northbound train leaves at 7 AM.'
    expect(
      extractHerdrLivePreview('codex', screen, null, {
        lastUserPrompt: CODEX_PROMPT,
      })?.text,
    ).toBe(expected)
    expect(extractHerdrLivePreview('codex', screen)?.text).toBe(expected)
    expect(
      extractHerdrLivePreview('codex', screen, null, {
        lastUserPrompt: 'Warmup-8893',
      }),
    ).toBeNull()
    expect(
      extractHerdrLivePreview('codex', screen, null, { lastUserPrompt: '' }),
    ).toBeNull()
  })

  test('handles wrapped Korean prompt, unruled Ultra » editor, and CRLF', () => {
    const screen = [
      '› 서울 날씨를',
      '  알려줘',
      '',
      '• 맑습니다.',
      '',
      '» Ask Codex to do anything',
      '',
      CODEX_MODEL,
      CODEX_WORKING,
    ].join('\r\n')
    expect(
      extractHerdrLivePreview('codex', screen, null, {
        lastUserPrompt: '서울 날씨를 알려줘',
      })?.text,
    ).toBe('맑습니다.')
    expect(
      extractHerdrLivePreview('codex', screen, null, {
        lastUserPrompt: '서울 날씨를',
      }),
    ).toBeNull()
  })

  test('excludes ruled drafts, queued follow-ups, and accepts prose after tool output', () => {
    const draft = codexScreen('• Current answer')
      .replace('› Ask Codex to do anything', '› • draft text')
      .replace(CODEX_WORKING, '  tab to queue message · esc to interrupt')
    expect(
      extractHerdrLivePreview('codex', draft, null, {
        lastUserPrompt: CODEX_PROMPT,
      })?.text,
    ).toBe('Current answer')

    const queued = codexScreen(
      '• Current answer',
      '',
      '• Queued follow-up inputs',
      '  ↳ draft entry',
      '    shift+← edit last queued message',
    )
    expect(
      extractHerdrLivePreview('codex', queued, null, {
        lastUserPrompt: CODEX_PROMPT,
      })?.text,
    ).toBe('Current answer')

    const afterTool = codexScreen(
      '• Ran ls',
      '  └ secret.txt',
      '',
      '• Found one file.',
    )
    expect(
      extractHerdrLivePreview('codex', afterTool, null, {
        lastUserPrompt: CODEX_PROMPT,
      })?.text,
    ).toBe('Found one file.')
  })

  test.each([
    ['unanswered prompt', ''],
    ['working status', '• Working (2s • esc to interrupt)'],
    ['status update', '• Reconnecting… (2s • esc to interrupt)'],
    ['menu', '› 1. Yes'],
    ['tool call', '• Ran ls -al'],
    ['edit summary', '• Edited abc.ts (+1 -1)'],
    ['plan update', '• Updated Plan\n  ✓ Write tests'],
    [
      'steering panel',
      '• Messages to be submitted after next tool call (press esc)',
    ],
    ['folded tool group', '• I will check\n    ▸ Edited file.ts'],
    ['tool result', '• I will check\n  └ secret.txt'],
    ['work summary footer', '• Done\n\n  Worked for 2s • 12:03'],
    ['quoted dialog answer', '• Done\n  answer: private'],
    ['queue alone', '• Queued follow-up inputs\n  ↳ private'],
    ['tool activity after prose', '• Previous answer\n\n• Running ls'],
    ['unrecognized panel', '• Previous answer\n\nUnexpected status'],
  ])('withholds %s', (_label, rows) => {
    expect(
      extractHerdrLivePreview('codex', codexScreen(rows), null, {
        lastUserPrompt: CODEX_PROMPT,
      }),
    ).toBeNull()
  })

  test('rejects split panes (│), idle footers, and malformed composers', () => {
    const base = codexScreen('• Response')
    for (const invalid of [
      base.replace(CODEX_WORKING, '  ← for agents · ? for shortcuts'),
      base.replace(
        CODEX_WORKING,
        '  tab to add notes | enter to submit answer | esc to interrupt',
      ),
      base.replace('› Ask Codex to do anything', '› 1. Approve'),
      base.replace('• Response', '• Response │ • Side answer'),
      base.replace(`› ${CODEX_PROMPT}`, '  clipped'),
    ]) {
      expect(
        extractHerdrLivePreview('codex', invalid, null, {
          lastUserPrompt: CODEX_PROMPT,
        }),
      ).toBeNull()
    }
  })

  test('bounds Codex preview at 16 KiB UTF-8', () => {
    const huge = 'a'.repeat(LIVE_PREVIEW_MAX_BYTES + 200)
    const result = extractHerdrLivePreview(
      'codex',
      codexScreen(`• ${huge}`),
      null,
      {
        lastUserPrompt: CODEX_PROMPT,
      },
    )
    expect(result?.text.length).toBe(LIVE_PREVIEW_MAX_BYTES)
  })
})

describe('Agy & Pi fail-closed extraction', () => {
  test('returns null cleanly for agy and pi screens so zero terminal chrome leaks', () => {
    const agyScreen = [
      '✦ Looking into the repository now.',
      '────────────────────────────────────────────────',
      '> ',
      '────────────────────────────────────────────────',
      '~/repo (main)     Gemini 4 Neon · medium · esc to interrupt',
    ].join('\n')
    const piScreen = [
      'Here is a response line at column zero.',
      '────────────────────────────────────────────────',
      '',
      '────────────────────────────────────────────────',
      '~/repo (main)',
      '12.4%/272k $0.08  (anthropic) claude-sonnet-4-5 • high',
    ].join('\n')
    expect(extractHerdrLivePreview('agy', agyScreen)).toBeNull()
    expect(extractHerdrLivePreview('antigravity', agyScreen)).toBeNull()
    expect(extractHerdrLivePreview('pi', piScreen)).toBeNull()
    expect(extractHerdrLivePreview('vela', claudeScreen('● Hello'))).toBeNull()
  })
})

describe('previewMatchesCommittedMessage', () => {
  test('matches exact, wrapped, surpassed, and markdown-formatted committed replies', () => {
    expect(previewMatchesCommittedMessage('Hello world', 'Hello world')).toBe(
      true,
    )
    expect(
      previewMatchesCommittedMessage(
        'Hello\nworld',
        'Hello world, plus extra committed detail.',
      ),
    ).toBe(true)
    expect(
      previewMatchesCommittedMessage(
        'Check our docs and run build now',
        'Check [our docs](https://example.com/a/b) and run `build` **now**!',
      ),
    ).toBe(true)
    expect(previewMatchesCommittedMessage('OK', '**OK**!')).toBe(true)
    expect(previewMatchesCommittedMessage('你好', '你好世界')).toBe(true)
    // Fenced code blocks with language info strings stripped in PTY
    for (const lang of ['typescript', 'bash', 'python', 'json']) {
      expect(
        previewMatchesCommittedMessage(
          'Here is code:\nconst x = 1\nDone',
          `Here is code:\n\`\`\`${lang}\nconst x = 1\n\`\`\`\nDone and verified.`,
        ),
      ).toBe(true)
    }
    // Inline links followed by URL-initial letters ('h' in here / 's' in shows)
    expect(
      previewMatchesCommittedMessage(
        'See the docs here for deploy steps',
        'See [the docs](https://docs.example.com/guide/deploy) here for deploy steps and more.',
      ),
    ).toBe(true)
    expect(
      previewMatchesCommittedMessage(
        'Check file shows errors',
        'Check [file](src/foo.ts) shows errors clearly.',
      ),
    ).toBe(true)
  })

  test('rejects shorter partial commits, word splits, and unrelated replies', () => {
    expect(previewMatchesCommittedMessage('Hello world', 'Hello')).toBe(false)
    expect(previewMatchesCommittedMessage('Hi', 'History of Unix')).toBe(false)
    expect(
      previewMatchesCommittedMessage(
        'Amberlake village',
        'Completely different',
      ),
    ).toBe(false)
    expect(previewMatchesCommittedMessage('', 'Hello')).toBe(false)
    expect(previewMatchesCommittedMessage('Hello', null)).toBe(false)
  })
})
