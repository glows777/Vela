import { describe, expect, test } from 'bun:test'
import {
  extractHerdrLivePreview,
  LIVE_PREVIEW_MAX_BYTES,
  LIVE_PREVIEW_STREAM_MAX_BYTES,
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
    expect(supportsLivePreviewEngine('pi')).toBe(true)
    expect(supportsLivePreviewEngine('agy')).toBe(true)
    expect(supportsLivePreviewEngine('antigravity')).toBe(true)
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

  test('recognizes a reply marker styled with colon-form truecolor', () => {
    const screen = claudeScreen(
      '❯ Show the current status',
      '\x1b[38:2::0:255:0m●\x1b[0m The report is still streaming.',
    )
    expect(extractHerdrLivePreview('claude', screen)).toEqual({
      text: 'The report is still streaming.',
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

  test('streams smoothly past 16 KiB up to 64 KiB and enforces explicit maxBytes with rolling tail', () => {
    // Long replies (>16 KiB) keep streaming smoothly without freezing at 16 KiB.
    const twentyK = 'a'.repeat(20_000)
    const growing1 = extractHerdrLivePreview(
      'claude',
      claudeScreen(`● ${twentyK}`),
    )
    expect(growing1?.text.length).toBe(20_000)
    expect(growing1?.tail).toBeUndefined()
    const growing2 = extractHerdrLivePreview(
      'claude',
      claudeScreen(`● ${twentyK} more text`),
      growing1,
    )
    expect(growing2?.text).toBe(`${twentyK} more text`)

    // Bounded at 64 KiB UTF-8 default cap with rolling tail.
    const huge = 'a'.repeat(LIVE_PREVIEW_STREAM_MAX_BYTES + 1000)
    const cappedDefault = extractHerdrLivePreview(
      'claude',
      claudeScreen(`● ${huge}`),
    )
    expect(cappedDefault?.text.length).toBe(LIVE_PREVIEW_STREAM_MAX_BYTES)
    expect(cappedDefault?.tail?.length).toBe(LIVE_PREVIEW_STREAM_MAX_BYTES)

    // Explicit maxBytes cap is still honored without splitting Hangul or surrogates.
    const prefix = '가'.repeat(5461)
    const first = extractHerdrLivePreview(
      'claude',
      claudeScreen(`● ${prefix}🌿`),
      null,
      { maxBytes: LIVE_PREVIEW_MAX_BYTES },
    )
    expect(first?.text).toBe(prefix)
    expect(first?.tail).toBeDefined()
    const next = extractHerdrLivePreview(
      'claude',
      claudeScreen(`● ${prefix}🌿 grows`),
      first,
      { maxBytes: LIVE_PREVIEW_MAX_BYTES },
    )
    expect(next?.text).toBe(prefix)
    expect(next?.tail?.endsWith('🌿 grows')).toBe(true)

    // Regression: CJK > 64 KiB lands at 65535 bytes (< 65536); scrolled frames must NOT overwrite prefix with tail!
    const cjkPrefix = '가'.repeat(21846) // 65538 bytes -> truncates to 65535 bytes (< 65536)
    const cjk1 = extractHerdrLivePreview(
      'claude',
      claudeScreen(`● ${cjkPrefix}`, '  ANCHOR_LINE_KEEP', '  ANCHOR_LINE_TWO'),
    )
    expect(cjk1?.tail).toBeDefined()
    expect(Buffer.byteLength(cjk1!.text, 'utf8')).toBe(65535)
    const cjkScrolled = extractHerdrLivePreview(
      'claude',
      claudeScreen(
        '  ANCHOR_LINE_KEEP',
        '  ANCHOR_LINE_TWO',
        '  Trailing scrolled line',
      ),
      cjk1,
    )
    expect(cjkScrolled?.text).toBe(cjk1!.text)
    expect(cjkScrolled?.tail?.endsWith('Trailing scrolled line')).toBe(true)
  })

  test('strips trailing (ctrl+o to expand) hint lines without wiping streamed prose', () => {
    const withHint = claudeScreen(
      '● Detailed analysis paragraph one.',
      '  More context on line two.',
      '  … +12 lines (ctrl+o to expand)',
    )
    expect(extractHerdrLivePreview('claude', withHint)?.text).toBe(
      'Detailed analysis paragraph one.\nMore context on line two.',
    )

    const withBareHint = claudeScreen(
      '● Detailed analysis paragraph one.',
      '  (ctrl+o to expand)',
    )
    expect(extractHerdrLivePreview('claude', withBareHint)?.text).toBe(
      'Detailed analysis paragraph one.',
    )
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

    // Strip right-aligned Codex rate-limit banner rows above the composer (real codex 0.180.0 layout).
    const withWeeklyLimit = codexScreen(
      '• Streaming MDX prose',
      '  <Slider value={rps} />',
      '',
      '',
      '',
      '                                                                ⚠ weekly limit: 7% left · /status',
    )
    expect(
      extractHerdrLivePreview('codex', withWeeklyLimit, null, {
        lastUserPrompt: CODEX_PROMPT,
      })?.text,
    ).toBe('Streaming MDX prose\n<Slider value={rps} />')

    const with5hLimitAndQueue = codexScreen(
      '• Current answer',
      '',
      '• Queued follow-up inputs',
      '  ↳ draft entry',
      '',
      '                                                            ⚠ 5h limit: 12% left · /status',
    )
    expect(
      extractHerdrLivePreview('codex', with5hLimitAndQueue, null, {
        lastUserPrompt: CODEX_PROMPT,
      })?.text,
    ).toBe('Current answer')

    // Prompt + weekly-limit banner alone (no assistant prose yet) must fail closed.
    const bannerOnly = codexScreen(
      '',
      '                                                                ⚠ weekly limit: 7% left · /status',
    )
    expect(
      extractHerdrLivePreview('codex', bannerOnly, null, {
        lastUserPrompt: CODEX_PROMPT,
      }),
    ).toBeNull()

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

  test('allows box-drawing │ inside Markdown tables and directory trees while still rejecting split panes', () => {
    const withTableAndTree = codexScreen(
      '• Project layout and summary:',
      '',
      '  │ Layer   │ File                  │',
      '  ├─────────┼───────────────────────┤',
      '  │ Main    │ live-preview-stream   │',
      '',
      '  ├── apps/',
      '  │   └── desktop/',
      '  └── packages/',
    )
    expect(
      extractHerdrLivePreview('codex', withTableAndTree, null, {
        lastUserPrompt: CODEX_PROMPT,
      })?.text,
    ).toBe(
      [
        'Project layout and summary:',
        '',
        '│ Layer   │ File                  │',
        '├─────────┼───────────────────────┤',
        '│ Main    │ live-preview-stream   │',
        '',
        '├── apps/',
        '│   └── desktop/',
        '└── packages/',
      ].join('\n'),
    )
  })

  test('stitches scrolled-past-prompt Codex replies seamlessly and fails closed without anchor', () => {
    const prev = {
      text: 'Paragraph one intro.\nAnchor paragraph two line A.\nAnchor paragraph two line B.',
    }
    // Case 1: Prompt scrolled off top, leading `• ` still visible.
    const scrolledWithBullet = [
      '• Paragraph one intro.',
      '  Anchor paragraph two line A.',
      '  Anchor paragraph two line B.',
      '  New paragraph three.',
      '',
      CODEX_RULE,
      '› Ask Codex to do anything',
      CODEX_RULE,
      CODEX_MODEL,
      CODEX_WORKING,
    ].join('\n')
    expect(
      extractHerdrLivePreview('codex', scrolledWithBullet, prev, {
        lastUserPrompt: CODEX_PROMPT,
      })?.text,
    ).toBe(`${prev.text}\nNew paragraph three.`)

    // Case 2: Both prompt and `• ` bullet scrolled off top, leaving 2-space continuation lines.
    const scrolledContinuation = [
      '  Anchor paragraph two line A.',
      '  Anchor paragraph two line B.',
      '  Paragraph three arrives smoothly.',
      '',
      CODEX_RULE,
      '› Ask Codex to do anything',
      CODEX_RULE,
      CODEX_MODEL,
      CODEX_WORKING,
    ].join('\n')
    expect(
      extractHerdrLivePreview('codex', scrolledContinuation, prev, {
        lastUserPrompt: CODEX_PROMPT,
      })?.text,
    ).toBe(`${prev.text}\nParagraph three arrives smoothly.`)

    // Unanchored scrolled screen without previous fails closed.
    expect(
      extractHerdrLivePreview('codex', scrolledContinuation, null, {
        lastUserPrompt: CODEX_PROMPT,
      }),
    ).toBeNull()

    // Visible mismatched prompt must STILL fail closed even when `previous` is provided.
    const visibleMismatchedPrompt = [
      '› Unrelated older prompt',
      '',
      '• Paragraph one intro.',
      '  Anchor paragraph two line A.',
      '',
      CODEX_RULE,
      '› Ask Codex to do anything',
      CODEX_RULE,
      CODEX_MODEL,
      CODEX_WORKING,
    ].join('\n')
    expect(
      extractHerdrLivePreview('codex', visibleMismatchedPrompt, prev, {
        lastUserPrompt: CODEX_PROMPT,
      }),
    ).toBeNull()

    // Post-tool continuation when user prompt scrolled off above tool output.
    const postToolScrolled = [
      '• Ran ls -la',
      '  └ README.md',
      '',
      '• Found README.md in the root.',
      '',
      CODEX_RULE,
      '› Ask Codex to do anything',
      CODEX_RULE,
      CODEX_MODEL,
      CODEX_WORKING,
    ].join('\n')
    expect(
      extractHerdrLivePreview('codex', postToolScrolled, null, {
        lastUserPrompt: CODEX_PROMPT,
        afterToolStep: true,
      })?.text,
    ).toBe('Found README.md in the root.')
  })

  test('bounds Codex preview at 64 KiB default and honors explicit maxBytes', () => {
    const huge = 'a'.repeat(LIVE_PREVIEW_STREAM_MAX_BYTES + 200)
    const result = extractHerdrLivePreview(
      'codex',
      codexScreen(`• ${huge}`),
      null,
      {
        lastUserPrompt: CODEX_PROMPT,
      },
    )
    expect(result?.text.length).toBe(LIVE_PREVIEW_STREAM_MAX_BYTES)
    const custom = extractHerdrLivePreview(
      'codex',
      codexScreen(`• ${huge}`),
      null,
      {
        lastUserPrompt: CODEX_PROMPT,
        maxBytes: LIVE_PREVIEW_MAX_BYTES,
      },
    )
    expect(custom?.text.length).toBe(LIVE_PREVIEW_MAX_BYTES)
  })
})

describe('Agy live PTY screen preview (real Antigravity CLI 1.6.0 fixtures)', () => {
  const AGY_RULE = '─'.repeat(120)
  const AGY_USER_RULE = '─'.repeat(60)
  const AGY_WORKING_FOOTER =
    'esc to cancel                                                                       auto · Gemini 4 Carbon · medium'
  const AGY_IDLE_FOOTER =
    '? for shortcuts                                                                     auto · Gemini 4 Carbon · medium'
  const agyScreen = (body: readonly string[], footer = AGY_WORKING_FOOTER) =>
    [...body, AGY_RULE, '>', AGY_RULE, footer].join('\n')

  test('extracts streaming prose after tool card and collapsed Thought header', () => {
    const frame1 = agyScreen([
      AGY_USER_RULE,
      '> Read hello.txt first, then write two short paragraphs about Amberlake.',
      '',
      '● Explored 1 file (hello.txt) (ctrl+o to expand)',
      '',
      '▸ Thought for 21s',
      '',
      '  Nestled between pine-covered ridges, Amberlake is a quiet ba',
      '⣟  Language request requires English output based on the user... 2s',
      '└ Tip: Use /btw to ask a question without breaking context.',
    ])
    const s1 = extractHerdrLivePreview('agy', frame1, null, {
      lastUserPrompt:
        'Read hello.txt first, then write two short paragraphs about Amberlake.',
    })
    expect(s1).toEqual({
      text: 'Nestled between pine-covered ridges, Amberlake is a quiet ba',
    })

    const frame2 = agyScreen([
      AGY_USER_RULE,
      '> Read hello.txt first, then write two short paragraphs about Amberlake.',
      '',
      '● Explored 1 file (hello.txt) (ctrl+o to expand)',
      '',
      '▸ Thought for 21s, 366 tokens',
      '',
      '  Nestled between pine-covered ridges, Amberlake is a quiet basin.',
      '',
      '  Late each evening, the station locks onto signal 42.',
      '⣾  Language request requires English output based on the user... 2s',
      '└ Tip: Use /btw to ask a question without breaking context.',
    ])
    const s2 = extractHerdrLivePreview('antigravity', frame2, s1, {
      lastUserPrompt:
        'Read hello.txt first, then write two short paragraphs about Amberlake.',
    })
    expect(s2).toEqual({
      text: 'Nestled between pine-covered ridges, Amberlake is a quiet basin.\n\nLate each evening, the station locks onto signal 42.',
    })
  })

  test('extracts direct prose with Markdown headings, bullets, and indented code blocks', () => {
    const mdScreen = agyScreen([
      AGY_USER_RULE,
      '> Reply with a heading, bullets, and a code block.',
      '',
      '  Quick Summary',
      '',
      '  • Keep helpers focused and easy to read.',
      '  • Return early when inputs are empty.',
      '',
      '    const greet = (name) => "Hello, " + name;',
      '    console.log(greet("world"));',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', mdScreen, null, {
        lastUserPrompt: 'Reply with a heading, bullets, and a code block.',
      })?.text,
    ).toBe(
      [
        'Quick Summary',
        '',
        '• Keep helpers focused and easy to read.',
        '• Return early when inputs are empty.',
        '',
        '  const greet = (name) => "Hello, " + name;',
        '  console.log(greet("world"));',
      ].join('\n'),
    )
  })

  test('separates expanded dim/italic thinking from prose and stitches scrolled-past-prompt replies', () => {
    const expanded = agyScreen([
      AGY_USER_RULE,
      '> Explain 97',
      '',
      '▾ Thought for 5s',
      '  \x1b[2mChecking divisors 2, 3, 5, 7.\x1b[0m',
      '',
      '  97 is a prime number.',
      '⣷  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', expanded, null, {
        lastUserPrompt: 'Explain 97',
      }),
    ).toEqual({
      text: '97 is a prime number.',
      thinking: 'Checking divisors 2, 3, 5, 7.',
    })

    // Unstyled expanded Thought fails closed so reasoning cannot leak as prose.
    const unstyledExpanded = agyScreen([
      AGY_USER_RULE,
      '> Explain 97',
      '',
      '▾ Thought for 5s',
      '  Checking divisors 2, 3, 5, 7.',
      '⣷  Generating...',
    ])
    expect(extractHerdrLivePreview('agy', unstyledExpanded)).toBeNull()

    // Scrolled past user prompt stitches cleanly with previous snapshot.
    const prev = {
      text: 'Paragraph one.\nAnchor paragraph two stays visible.',
    }
    const scrolled = agyScreen([
      '  Anchor paragraph two stays visible.',
      '  Paragraph three arrives.',
      '⡿  Generating...',
    ])
    expect(extractHerdrLivePreview('agy', scrolled, prev)?.text).toBe(
      'Paragraph one.\nAnchor paragraph two stays visible.\nParagraph three arrives.',
    )
    expect(extractHerdrLivePreview('agy', scrolled, null)).toBeNull()

    // Regression: scrolled expanded `▾ Thought` continues thinking and transitions cleanly to prose.
    const prevThinking = {
      text: '',
      thinking: 'Step one reasoning.\nAnchor thinking line remains visible.',
    }
    const scrolledThinkingOnly = agyScreen([
      '  \x1b[2mAnchor thinking line remains visible.\x1b[0m',
      '  \x1b[2mMore reasoning arrives.\x1b[0m',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', scrolledThinkingOnly, prevThinking),
    ).toEqual({
      text: '',
      thinking:
        'Step one reasoning.\nAnchor thinking line remains visible.\nMore reasoning arrives.',
    })

    const scrolledThinkingAndProse = agyScreen([
      '  \x1b[2mAnchor thinking line remains visible.\x1b[0m',
      '',
      '  Final answer begins here.',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', scrolledThinkingAndProse, prevThinking),
    ).toEqual({
      text: 'Final answer begins here.',
      thinking: 'Step one reasoning.\nAnchor thinking line remains visible.',
    })

    // Regression: colored Markdown heading after blank line under `▾ Thought` transitions to prose.
    const coloredHeadingAfterThinking = agyScreen([
      AGY_USER_RULE,
      '> Summarize',
      '',
      '▾ Thought for 3s',
      '  \x1b[2mChecking structure.\x1b[0m',
      '',
      '  \x1b[36mSummary\x1b[0m',
      '  All checks pass.',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', coloredHeadingAfterThinking, null, {
        lastUserPrompt: 'Summarize',
      }),
    ).toEqual({
      text: 'Summary\nAll checks pass.',
      thinking: 'Checking structure.',
    })

    // Regression: CJK > 64 KiB in agy preserves exact prefix (65535B) across scrolled frames.
    const agyCjk1 = extractHerdrLivePreview(
      'agy',
      agyScreen([
        AGY_USER_RULE,
        '> Long CJK',
        '',
        `  ${'가'.repeat(21846)}`,
        '  AGY_ANCHOR_LINE',
        '⡿  Generating...',
      ]),
      null,
      { lastUserPrompt: 'Long CJK' },
    )
    expect(agyCjk1?.tail).toBeDefined()
    expect(Buffer.byteLength(agyCjk1!.text, 'utf8')).toBe(65535)
    const agyCjkScrolled = extractHerdrLivePreview(
      'agy',
      agyScreen([
        '  AGY_ANCHOR_LINE',
        '  Scrolled continuation',
        '⡿  Generating...',
      ]),
      agyCjk1,
    )
    expect(agyCjkScrolled?.text).toBe(agyCjk1!.text)
    expect(agyCjkScrolled?.tail?.endsWith('Scrolled continuation')).toBe(true)
  })

  test('fails closed on tool stdout connectors, mid-prose ctrl+o expand, and stale Frame 0 when prompt scrolled off', () => {
    // Tool stdout / tree connectors under `● Tool` must fail closed.
    expect(
      extractHerdrLivePreview(
        'agy',
        agyScreen([
          AGY_USER_RULE,
          '> Run command',
          '',
          '● Ran ls -la',
          '  └ README.md',
          '⡿  Generating...',
        ]),
        null,
        { lastUserPrompt: 'Run command' },
      ),
    ).toBeNull()
    expect(
      extractHerdrLivePreview(
        'agy',
        agyScreen([
          AGY_USER_RULE,
          '> Run command',
          '',
          '● Explored files',
          '  ├── src/',
          '  │   └── index.ts',
          '⡿  Generating...',
        ]),
        null,
        { lastUserPrompt: 'Run command' },
      ),
    ).toBeNull()
    // `(ctrl+o to expand)` on a later prose line fails closed.
    expect(
      extractHerdrLivePreview(
        'agy',
        agyScreen([
          AGY_USER_RULE,
          '> Inspect repo',
          '',
          '● Explored 3 files',
          '  First summary line',
          '  … +4 lines (ctrl+o to expand)',
          '⡿  Generating...',
        ]),
        null,
        { lastUserPrompt: 'Inspect repo' },
      ),
    ).toBeNull()
    // Stale Turn-1 prose with old prompt scrolled off top must fail closed on Frame 0.
    expect(
      extractHerdrLivePreview(
        'agy',
        agyScreen([
          '▸ Thought for 8s',
          '',
          '  Old turn 1 answer still visible.',
          '⡿  Generating...',
        ]),
        null,
        { lastUserPrompt: 'Brand new turn 2 question' },
      ),
    ).toBeNull()
    expect(
      extractHerdrLivePreview(
        'agy',
        agyScreen([
          '▾ Thought for 8s',
          '  \x1b[2mOld turn 1 thinking.\x1b[0m',
          '',
          '  Old turn 1 answer.',
          '⡿  Generating...',
        ]),
        null,
        { lastUserPrompt: 'Brand new turn 2 question' },
      ),
    ).toBeNull()
  })

  test('fails closed on idle footer, tool/spinner only, modals, alt buffer, prompt mismatch, and unsupported vela', () => {
    const validBody = [
      AGY_USER_RULE,
      '> Write two lines',
      '',
      '  First line of answer.',
      '⡿  Generating...',
    ]
    // Idle footer (`? for shortcuts`)
    expect(
      extractHerdrLivePreview('agy', agyScreen(validBody, AGY_IDLE_FOOTER)),
    ).toBeNull()
    // Alternate screen buffer (workspace trust dialog)
    expect(
      extractHerdrLivePreview('agy', agyScreen(validBody), null, {
        isAltBuffer: true,
      }),
    ).toBeNull()
    // Tool-only / spinner-only
    expect(
      extractHerdrLivePreview(
        'agy',
        agyScreen([
          AGY_USER_RULE,
          '> Read hello.txt',
          '',
          '● Explored 1 file (hello.txt) (ctrl+o to expand)',
          '⣯  Reading file...',
        ]),
      ),
    ).toBeNull()
    // Numbered picker inside composer
    expect(
      extractHerdrLivePreview(
        'agy',
        [
          ...validBody,
          AGY_RULE,
          '> 1. Allow once',
          AGY_RULE,
          AGY_WORKING_FOOTER,
        ].join('\n'),
      ),
    ).toBeNull()
    // Stale user prompt mismatch on Frame 0
    expect(
      extractHerdrLivePreview('agy', agyScreen(validBody), null, {
        lastUserPrompt: 'A completely different question',
      }),
    ).toBeNull()
    // Idle pi and vela PTY still fail closed
    const idlePi = [
      'Here is a response line at column zero.',
      '────────────────────────────────────────────────',
      '',
      '────────────────────────────────────────────────',
      '~/repo (main)',
      '12.4%/272k $0.08  (anthropic) claude-sonnet-4-5 • high',
    ].join('\n')
    expect(extractHerdrLivePreview('pi', idlePi)).toBeNull()
    expect(extractHerdrLivePreview('vela', claudeScreen('● Hello'))).toBeNull()
  })

  test('never leaks 2-space-indented multi-line user prompts (t1d5-style CJK, numbered lists, attachment paths) before reply', () => {
    const t1d5Prompt = [
      '请帮我排查下面几个桌面端实时预览问题：',
      '',
      '1. 多行用户输入在回复到达前会被当成正文漏出',
      '2. 附带的截图路径也带有两个空格缩进',
      '',
      '/Users/glows777/.local/share/herdr-core/default/files/t1d5/image-01.png',
      '/Users/glows777/.local/share/herdr-core/default/files/t1d5/image-02.png',
    ].join('\n')

    const beforeReply = agyScreen([
      AGY_USER_RULE,
      '> 请帮我排查下面几个桌面端实时预览问题：',
      '',
      '  1. 多行用户输入在回复到达前会被当成正文漏出',
      '  2. 附带的截图路径也带有两个空格缩进',
      '',
      '  /Users/glows777/.local/share/herdr-core/default/files/t1d5/image-01.png',
      '  /Users/glows777/.local/share/herdr-core/default/files/t1d5/image-02.png',
      '⣷  Thinking...',
    ])

    // Must return null when lastUserPrompt matches the full prompt AND when lastUserPrompt is absent.
    expect(
      extractHerdrLivePreview('agy', beforeReply, null, {
        lastUserPrompt: t1d5Prompt,
      }),
    ).toBeNull()
    expect(
      extractHerdrLivePreview('agy', beforeReply, null, {
        lastUserPrompt: null,
      }),
    ).toBeNull()
    expect(extractHerdrLivePreview('agy', beforeReply)).toBeNull()
  })

  test('consumes 2-space-indented soft-wrapped prompts and extracts only direct assistant prose across frames', () => {
    const wrappedPrompt =
      'Please inspect /Users/glows777/.local/share/herdr-core/default/files/t1d5/report.txt and explain why the preview leaks.'

    const wrappedBeforeReply = agyScreen([
      AGY_USER_RULE,
      '> Please inspect /Users/glows777/.local/share/herdr-core/default/',
      '  files/t1d5/report.txt and explain why the preview leaks.',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', wrappedBeforeReply, null, {
        lastUserPrompt: wrappedPrompt,
      }),
    ).toBeNull()
    expect(extractHerdrLivePreview('agy', wrappedBeforeReply)).toBeNull()

    const wrappedWithReply = agyScreen([
      AGY_USER_RULE,
      '> Please inspect /Users/glows777/.local/share/herdr-core/default/',
      '  files/t1d5/report.txt and explain why the preview leaks.',
      '',
      '  The leak happens because lines 2..N share 2-space indentation.',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', wrappedWithReply, null, {
        lastUserPrompt: wrappedPrompt,
      }),
    ).toEqual({
      text: 'The leak happens because lines 2..N share 2-space indentation.',
    })

    // Multi-line prompt followed by genuine direct assistant prose across Frame 0 and Frame 1.
    const multiPrompt = [
      'Summarize these tasks:',
      '',
      '1. alpha',
      '2. beta',
    ].join('\n')
    const directFrame0 = agyScreen([
      AGY_USER_RULE,
      '> Summarize these tasks:',
      '',
      '  1. alpha',
      '  2. beta',
      '',
      '  First line of direct assistant prose.',
      '⡿  Generating...',
    ])
    const snap0 = extractHerdrLivePreview('agy', directFrame0, null, {
      lastUserPrompt: multiPrompt,
    })
    expect(snap0).toEqual({
      text: 'First line of direct assistant prose.',
    })

    const directFrame1 = agyScreen([
      AGY_USER_RULE,
      '> Summarize these tasks:',
      '',
      '  1. alpha',
      '  2. beta',
      '',
      '  First line of direct assistant prose.',
      '  Second line streams cleanly without leaking prompt lines.',
      '⡿  Generating...',
    ])
    const snap1 = extractHerdrLivePreview('agy', directFrame1, snap0, {
      lastUserPrompt: multiPrompt,
    })
    expect(snap1).toEqual({
      text: 'First line of direct assistant prose.\nSecond line streams cleanly without leaking prompt lines.',
    })

    // Without lastUserPrompt, direct-prompt branch fails closed even when reply prose is present.
    expect(
      extractHerdrLivePreview('agy', directFrame0, null, {
        lastUserPrompt: null,
      }),
    ).toBeNull()
  })

  test('verifies short-first-line multi-line prompts before collapsed Thought, expanded Thought, and Tool rows', () => {
    const shortHeadPrompt = ['Check:', '', '1. item A', '2. item B'].join('\n')

    const collapsedThought = agyScreen([
      AGY_USER_RULE,
      '> Check:',
      '',
      '  1. item A',
      '  2. item B',
      '',
      '▸ Thought for 3s',
      '',
      '  Both items look consistent.',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', collapsedThought, null, {
        lastUserPrompt: shortHeadPrompt,
      }),
    ).toEqual({
      text: 'Both items look consistent.',
    })

    const expandedThought = agyScreen([
      AGY_USER_RULE,
      '> Check:',
      '',
      '  1. item A',
      '  2. item B',
      '',
      '▾ Thought for 3s',
      '  \x1b[2mComparing item A against item B.\x1b[0m',
      '',
      '  Both items look consistent.',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', expandedThought, null, {
        lastUserPrompt: shortHeadPrompt,
      }),
    ).toEqual({
      text: 'Both items look consistent.',
      thinking: 'Comparing item A against item B.',
    })

    const afterTool = agyScreen([
      AGY_USER_RULE,
      '> Check:',
      '',
      '  1. item A',
      '  2. item B',
      '',
      '● Explored 1 file (notes.md) (ctrl+o to expand)',
      '',
      '  Item A and item B are up to date.',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', afterTool, null, {
        lastUserPrompt: shortHeadPrompt,
      }),
    ).toEqual({
      text: 'Item A and item B are up to date.',
    })
  })

  test('handles trailing symbol-only lines, pure-symbol prompts, rich Markdown prompts, and stale multi-line mismatches', () => {
    // 1. Trailing symbol-only line (`Explain:\n???` and `Explain:\n---`) never leaks and stops before reply symbols.
    const trailingSymPrompt = 'Explain:\n???'
    expect(
      extractHerdrLivePreview(
        'agy',
        agyScreen([AGY_USER_RULE, '> Explain:', '  ???', '⡿  Generating...']),
        null,
        { lastUserPrompt: trailingSymPrompt },
      ),
    ).toBeNull()
    expect(
      extractHerdrLivePreview(
        'agy',
        agyScreen([
          AGY_USER_RULE,
          '> Explain:',
          '  ???',
          '',
          '  ---',
          '  Here is the explanation.',
          '⡿  Generating...',
        ]),
        null,
        { lastUserPrompt: trailingSymPrompt },
      ),
    ).toEqual({
      text: '---\nHere is the explanation.',
    })
    // Stale Turn-1 `> Explain:` fails closed when Turn-2 prompt is `Explain:\n???`.
    expect(
      extractHerdrLivePreview(
        'agy',
        agyScreen([
          AGY_USER_RULE,
          '> Explain:',
          '',
          '  Old answer.',
          '⡿  Generating...',
        ]),
        null,
        { lastUserPrompt: trailingSymPrompt },
      ),
    ).toBeNull()

    // 2. Pure-symbol prompts (`???`, `👍`)
    expect(
      extractHerdrLivePreview(
        'agy',
        agyScreen([AGY_USER_RULE, '> ???', '  ---', '⡿  Generating...']),
        null,
        { lastUserPrompt: '???\n---' },
      ),
    ).toBeNull()
    expect(
      extractHerdrLivePreview(
        'agy',
        agyScreen([
          AGY_USER_RULE,
          '> ???',
          '',
          '  How can I help?',
          '⡿  Generating...',
        ]),
        null,
        { lastUserPrompt: '???' },
      ),
    ).toEqual({
      text: 'How can I help?',
    })
    expect(
      extractHerdrLivePreview(
        'agy',
        agyScreen([
          AGY_USER_RULE,
          '> 👍',
          '',
          '  Glad that worked!',
          '⡿  Generating...',
        ]),
        null,
        { lastUserPrompt: '👍' },
      ),
    ).toEqual({
      text: 'Glad that worked!',
    })

    // 3. Prompt containing Markdown links (wrapped), backticks, fenced code blocks, and quoted `  > block`.
    const richMarkdownPrompt = [
      'Review this snippet:',
      '> quoted block line',
      'See [guide](https://example.com/docs/live-preview) and `live-preview-agy.ts`',
      '```ts',
      'const count = 1',
      '```',
    ].join('\n')
    const richBeforeReply = agyScreen([
      AGY_USER_RULE,
      '> Review this snippet:',
      '  > quoted block line',
      '  See [guide](https://example.com/docs/',
      '  live-preview) and `live-preview-agy.ts`',
      '  ```ts',
      '  const count = 1',
      '  ```',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', richBeforeReply, null, {
        lastUserPrompt: richMarkdownPrompt,
      }),
    ).toBeNull()

    const richWithReply = agyScreen([
      AGY_USER_RULE,
      '> Review this snippet:',
      '  > quoted block line',
      '  See [guide](https://example.com/docs/',
      '  live-preview) and `live-preview-agy.ts`',
      '  ```ts',
      '  const count = 1',
      '  ```',
      '',
      '  The snippet compiles cleanly.',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', richWithReply, null, {
        lastUserPrompt: richMarkdownPrompt,
      }),
    ).toEqual({
      text: 'The snippet compiles cleanly.',
    })

    // 4. Stale Turn-1 multi-line prompt mismatch on Frame 0 fails closed (direct-prompt AND Thought branches).
    const staleTurn1Direct = agyScreen([
      AGY_USER_RULE,
      '> Check:',
      '',
      '  1. old item one',
      '  2. old item two',
      '',
      '  Old Turn 1 answer.',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', staleTurn1Direct, null, {
        lastUserPrompt:
          'Check:\n\n1. brand new item one\n2. brand new item two',
      }),
    ).toBeNull()

    const staleTurn1Thought = agyScreen([
      AGY_USER_RULE,
      '> Check:',
      '',
      '  1. old item one',
      '  2. old item two',
      '',
      '▸ Thought for 4s',
      '',
      '  Old Turn 1 answer.',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', staleTurn1Thought, null, {
        lastUserPrompt:
          'Check:\n\n1. brand new item one\n2. brand new item two',
      }),
    ).toBeNull()

    // 5. Col-0 hard-wrapped prompt line must not be left behind when lastUserPrompt is shorter.
    const col0Wrapped = agyScreen([
      AGY_USER_RULE,
      '> First col0 prompt line',
      'second col0 wrapped line',
      '',
      '  Direct reply text.',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', col0Wrapped, null, {
        lastUserPrompt: 'First col0 prompt line',
      }),
    ).toBeNull()
    expect(
      extractHerdrLivePreview('agy', col0Wrapped, null, {
        lastUserPrompt: 'First col0 prompt line second col0 wrapped line',
      }),
    ).toEqual({
      text: 'Direct reply text.',
    })
  })

  test('blocks prefix-prompt leaks on contiguous 2-space continuations and multi-paragraph Thought anchors while preserving pre-tool commentary', () => {
    // (a) Contiguous 2-space continuation before reply (Esc-cancel / pre-JSONL-sync Turn-2 race).
    const escRaceAlnum = agyScreen([
      AGY_USER_RULE,
      '> Continue',
      '  1. step one',
      '  2. step two',
      '⣷  Thinking...',
    ])
    expect(
      extractHerdrLivePreview('agy', escRaceAlnum, null, {
        lastUserPrompt: 'Continue',
      }),
    ).toBeNull()

    // Pure-symbol contiguous 2-space continuation with shorter prefix prompt.
    const escRaceSymbol = agyScreen([
      AGY_USER_RULE,
      '> ???',
      '  ---',
      '⣷  Thinking...',
    ])
    expect(
      extractHerdrLivePreview('agy', escRaceSymbol, null, {
        lastUserPrompt: '???',
      }),
    ).toBeNull()

    // Stale Turn-1 2-space wrapped prompt (direct AND Thought) with shorter Turn-2 prefix.
    const staleWrappedDirect = agyScreen([
      AGY_USER_RULE,
      '> First prompt line',
      '  second 2-space wrapped line',
      '',
      '  Old Turn 1 answer.',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', staleWrappedDirect, null, {
        lastUserPrompt: 'First prompt line',
      }),
    ).toBeNull()

    const staleWrappedThought = agyScreen([
      AGY_USER_RULE,
      '> First prompt line',
      '  second 2-space wrapped line',
      '',
      '▸ Thought for 4s',
      '',
      '  Old Turn 1 answer.',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', staleWrappedThought, null, {
        lastUserPrompt: 'First prompt line',
      }),
    ).toBeNull()

    // Wrapped Markdown link with truncated/mismatched URL must not split at stripped label row.
    const wrappedTruncatedLink = agyScreen([
      AGY_USER_RULE,
      '> See [guide](',
      '  https://example.com/very-long...',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', wrappedTruncatedLink, null, {
        lastUserPrompt: 'See [guide](https://example.com/very-long-url)',
      }),
    ).toBeNull()

    // 2-space indented banner-like text must NOT act as a col-0 prompt-end barrier.
    const indentedBannerCont = agyScreen([
      AGY_USER_RULE,
      '> Inspect',
      '  Antigravity CLI preview',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', indentedBannerCont, null, {
        lastUserPrompt: 'Inspect',
      }),
    ).toBeNull()

    // (b) Multi-paragraph Turn-1 above collapsed/expanded Thought with shorter Turn-2 prefix fails closed.
    const staleMultiParagraphCollapsed = agyScreen([
      AGY_USER_RULE,
      '> Check:',
      '',
      '  1. old item one',
      '  2. old item two',
      '',
      '▸ Thought for 4s',
      '',
      '  Old Turn 1 answer.',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', staleMultiParagraphCollapsed, null, {
        lastUserPrompt: 'Check:',
      }),
    ).toBeNull()

    const staleMultiParagraphExpanded = agyScreen([
      AGY_USER_RULE,
      '> Check:',
      '',
      '  1. old item one',
      '  2. old item two',
      '',
      '▾ Thought for 4s',
      '  \x1b[2mOld Turn 1 thinking.\x1b[0m',
      '',
      '  Old Turn 1 answer.',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', staleMultiParagraphExpanded, null, {
        lastUserPrompt: 'Check:',
      }),
    ).toBeNull()

    // (c) Legitimate commentary prose before ● Tool (and before ● Tool -> ▸ Thought) still succeeds.
    const commentaryBeforeTool = agyScreen([
      AGY_USER_RULE,
      '> Read hello.txt',
      '',
      '  Let me check hello.txt first.',
      '',
      '● Explored 1 file (hello.txt) (ctrl+o to expand)',
      '',
      '  hello.txt says welcome.',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', commentaryBeforeTool, null, {
        lastUserPrompt: 'Read hello.txt',
      }),
    ).toEqual({
      text: 'hello.txt says welcome.',
    })

    const commentaryBeforeToolAndThought = agyScreen([
      AGY_USER_RULE,
      '> Read hello.txt',
      '',
      '  Let me check hello.txt first.',
      '',
      '● Explored 1 file (hello.txt) (ctrl+o to expand)',
      '',
      '▸ Thought for 3s',
      '',
      '  hello.txt says welcome.',
      '⡿  Generating...',
    ])
    expect(
      extractHerdrLivePreview('agy', commentaryBeforeToolAndThought, null, {
        lastUserPrompt: 'Read hello.txt',
      }),
    ).toEqual({
      text: 'hello.txt says welcome.',
    })
  })
})

describe('Pi live PTY screen preview (ANSI-styled attach)', () => {
  const PI_RULE = '─'.repeat(80)
  const PI_WORKING_TOP = `\x1b[0m\x1b[38;2;97;147;140m── ⠸\x1b[0m \x1b[0m\x1b[38;2;97;147;140mWorking ${'─'.repeat(68)}\x1b[0m`
  const PI_FOOTER = [
    `\x1b[0m\x1b[38;2;97;147;140m${PI_RULE}\x1b[0m`,
    '\x1b[0m\x1b[38;2;134;134;134m~/codes/vela (main)\x1b[0m',
    '\x1b[0m\x1b[38;2;134;134;134m1.0%/1.0M (auto)     flashway/claude-sonnet-5-5 • medium\x1b[0m\x1b[34;1H\x1b]7501;state=working:app=pi\x1b\\',
  ]
  const piBoxRow = (text: string, bg = '48;2;45;59;71') =>
    `\x1b[0m\x1b[${bg}m${text}\x1b[0m`
  const piThinkRow = (text: string) =>
    ` \x1b[0m\x1b[3m\x1b[38;2;157;157;157m${text}\x1b[0m`
  const piScreen = (
    bodyRows: readonly string[],
    topBorder = PI_WORKING_TOP,
    prefix = '\x18\x1b[!p\x1b[HWarning: normal screen noise\x1b[?1049h\x1b[!p\x1b[H',
  ) => `${prefix}${[...bodyRows, '', topBorder, '', ...PI_FOOTER].join('\r\n')}`

  test('streams italic thinking first, then prose below it, stripping pre-alt-screen noise and inline emphasis inside prose', () => {
    const thinkingOnly = piScreen([
      piBoxRow('                                                    '),
      piBoxRow(' Think carefully about 97                           '),
      piBoxRow('                                                    '),
      '',
      piThinkRow("I'm checking primes up to sqrt(97): 2, 3, 5, 7."),
    ])
    const s1 = extractHerdrLivePreview('pi', thinkingOnly)
    expect(s1).toEqual({
      text: '',
      thinking: "I'm checking primes up to sqrt(97): 2, 3, 5, 7.",
    })

    const thinkingAndProse = piScreen([
      piBoxRow(' Think carefully about 97                           '),
      '',
      piThinkRow("I'm checking primes up to sqrt(97): 2, 3, 5, 7."),
      '',
      ' \x1b[0m\x1b[38;2;180;152;189m- \x1b[0m97 is prime.',
      ' \x1b[0m\x1b[3mNote: verified inline italic stays in prose.\x1b[0m',
    ])
    const s2 = extractHerdrLivePreview('pi', thinkingAndProse, s1)
    expect(s2).toEqual({
      text: '- 97 is prime.\nNote: verified inline italic stays in prose.',
      thinking: "I'm checking primes up to sqrt(97): 2, 3, 5, 7.",
    })
  })

  test('seals step 1 behind boxed tool execution and extracts only fresh post-tool step 2', () => {
    const duringTool = piScreen([
      piBoxRow(' Run bash echo hi '),
      '',
      piThinkRow('Step 1 thinking before running bash.'),
      '',
      piBoxRow(' $ echo hi ', '48;2;57;61;25'),
      piBoxRow(' hi ', '48;2;57;61;25'),
      piBoxRow(' Took 0.0s ', '48;2;57;61;25'),
    ])
    expect(extractHerdrLivePreview('pi', duringTool)).toBeNull()

    const afterTool = piScreen([
      piBoxRow(' Run bash echo hi '),
      '',
      piThinkRow('Step 1 thinking before running bash.'),
      '',
      piBoxRow(' $ echo hi ', '48;2;57;61;25'),
      piBoxRow(' Took 0.0s ', '48;2;57;61;25'),
      '',
      ' The command printed hi cleanly.',
    ])
    expect(extractHerdrLivePreview('pi', afterTool)).toEqual({
      text: 'The command printed hi cleanly.',
    })
  })

  test('strips queued Steering/Follow-up lines, handles scrolled-off continuation, and falls back to lastUserPrompt when theme has no bg fill', () => {
    const withQueue = piScreen([
      piBoxRow(' Explain pi '),
      '',
      ' Streaming answer line one.',
      '',
      ' Steering: also mention sessions',
      ' Follow-up: keep it concise',
      ' ↳ alt+up to edit all queued messages',
    ])
    expect(extractHerdrLivePreview('pi', withQueue)).toEqual({
      text: 'Streaming answer line one.',
    })

    // Scrolled off top of viewport: preserves earlier thinking and stitches prose uniquely.
    const prev = {
      text: 'Paragraph one line A.\nAnchor paragraph two starts here.',
      thinking: 'Earlier reasoning that scrolled off top.',
    }
    const scrolledProse = piScreen([
      ' Anchor paragraph two starts here.',
      ' Newly streamed paragraph three.',
    ])
    expect(extractHerdrLivePreview('pi', scrolledProse, prev)).toEqual({
      text: 'Paragraph one line A.\nAnchor paragraph two starts here.\nNewly streamed paragraph three.',
      thinking: 'Earlier reasoning that scrolled off top.',
    })

    // Unanchored scrolled screen with no previous snapshot fails closed.
    expect(extractHerdrLivePreview('pi', scrolledProse, null)).toBeNull()

    // Transparent custom theme (no 48; bg fill) anchored via lastUserPrompt.
    const noBgScreen = piScreen([
      ' [Extensions]',
      '   magpie.ts',
      '',
      ' Explain why 97 is prime',
      '',
      piThinkRow('Checking 2, 3, 5, 7.'),
      '',
      ' 97 has no divisors.',
    ])
    expect(
      extractHerdrLivePreview('pi', noBgScreen, null, {
        lastUserPrompt: 'Explain why 97 is prime',
      }),
    ).toEqual({
      text: '97 has no divisors.',
      thinking: 'Checking 2, 3, 5, 7.',
    })
    // Without matching prompt below startup banner, fails closed (never leaks [Extensions]).
    expect(extractHerdrLivePreview('pi', noBgScreen, null)).toBeNull()
  })

  test('fails closed on idle borders, Retrying/Compacting status, open selectors, and caps text/thinking at 16 KiB UTF-8', () => {
    const retrying = piScreen(
      [piBoxRow(' Hi '), '', ' Stale reply'],
      `\x1b[0m── ⠸ Retrying (1/3) in 2s... ${'─'.repeat(48)}\x1b[0m`,
    )
    expect(extractHerdrLivePreview('pi', retrying)).toBeNull()

    const selectorOpen = [
      piBoxRow(' Hi '),
      '',
      ' Old text',
      PI_WORKING_TOP,
      '  claude-sonnet-5-5 (active)',
      '  ↑↓ to navigate · enter to select · esc to cancel',
      ...PI_FOOTER,
    ].join('\r\n')
    expect(extractHerdrLivePreview('pi', selectorOpen)).toBeNull()

    // Standalone Working indicator fallback (embedWorkingStatus: false).
    const standaloneWorking = [
      piBoxRow(' Hi '),
      '',
      piThinkRow('Reasoning live.'),
      '',
      ' ⠋ Working...',
      PI_RULE,
      '',
      ...PI_FOOTER,
    ].join('\r\n')
    expect(extractHerdrLivePreview('pi', standaloneWorking)).toEqual({
      text: '',
      thinking: 'Reasoning live.',
    })

    // Enforces explicit 16 KiB and default 64 KiB UTF-8 caps independently on thinking and text.
    const big = '思'.repeat(6000)
    const capped = extractHerdrLivePreview(
      'pi',
      piScreen([piBoxRow(' Big '), '', piThinkRow(big), '', ` ${big}`]),
      null,
      { maxBytes: LIVE_PREVIEW_MAX_BYTES },
    )
    expect(capped).not.toBeNull()
    expect(Buffer.byteLength(capped!.text, 'utf8')).toBeLessThanOrEqual(
      LIVE_PREVIEW_MAX_BYTES,
    )
    expect(Buffer.byteLength(capped!.thinking!, 'utf8')).toBeLessThanOrEqual(
      LIVE_PREVIEW_MAX_BYTES,
    )
  })

  test('keeps inline codespans/bullets inside pi thinking, stitches indented scrolled lines, blocks stale Frame 0 turns, and ignores pre-alt sync markers', () => {
    // 1. Inline codespan + list bullet inside pi thinking (non-italic styled fg tokens) stay in thinking;
    //    prose italic with default fg stays in prose.
    const richThinking = piScreen([
      piBoxRow(' Check foo.ts '),
      '',
      ' \x1b[0m\x1b[38;2;180;152;189m- \x1b[0m\x1b[3m\x1b[38;2;157;157;157mCheck \x1b[0m\x1b[38;2;97;175;239m`foo.ts`\x1b[0m\x1b[3m\x1b[38;2;157;157;157m carefully.\x1b[0m',
      ' \x1b[0m\x1b[38;2;180;152;189m1. \x1b[0m\x1b[3m\x1b[38;2;157;157;157mVerify \x1b[0m\x1b[38;2;97;175;239m`bar()`\x1b[0m\x1b[3m\x1b[38;2;157;157;157m return value.\x1b[0m',
      '',
      ' \x1b[0m\x1b[3mNote:\x1b[0m Everything in foo.ts looks clean.',
    ])
    expect(extractHerdrLivePreview('pi', richThinking)).toEqual({
      text: 'Note: Everything in foo.ts looks clean.',
      thinking: '- Check `foo.ts` carefully.\n1. Verify `bar()` return value.',
    })

    // 2. Scrolled indented code block preserves indentation and stitches cleanly;
    //    scrolled prose starting with an italic line does not create phantom thinking.
    const prevCode = {
      text: 'function demo() {\n  const x = 1\n  return x',
    }
    const scrolledCode = piScreen(['   const x = 1', '   return x', ' }'])
    expect(extractHerdrLivePreview('pi', scrolledCode, prevCode)).toEqual({
      text: 'function demo() {\n  const x = 1\n  return x\n}',
    })

    const prevProseOnly = {
      text: 'Intro line.\nNote: watch indentation.',
    }
    const scrolledItalicProse = piScreen([
      ' \x1b[0m\x1b[3m\x1b[38;2;157;157;157mNote: watch indentation.\x1b[0m',
      ' Next prose line.',
    ])
    expect(
      extractHerdrLivePreview('pi', scrolledItalicProse, prevProseOnly),
    ).toEqual({
      text: 'Intro line.\nNote: watch indentation.\nNext prose line.',
    })

    // 3. Frame 0 multi-turn: Turn 1's boxed prompt + reply must NOT leak when lastUserPrompt is Turn 2.
    const staleTurnOne = piScreen([
      piBoxRow(' Explain 97 '),
      '',
      piThinkRow('Checking 97.'),
      '',
      ' 97 is prime.',
    ])
    expect(
      extractHerdrLivePreview('pi', staleTurnOne, null, {
        lastUserPrompt: 'Explain 101',
      }),
    ).toBeNull()

    // 4. Pre-alt-screen newline + \x1b[?2026h before \x1b[?1049h must NOT wipe alt-screen rows.
    const withPreAltSync = piScreen(
      [piBoxRow(' Explain 101 '), '', ' 101 is prime.'],
      PI_WORKING_TOP,
      '\x18\x1b[!pnormal line 1\r\n\x1b[?2026h\x1b[?1049h\x1b[H',
    )
    expect(
      extractHerdrLivePreview('pi', withPreAltSync, null, {
        lastUserPrompt: 'Explain 101',
      }),
    ).toEqual({
      text: '101 is prime.',
    })
  })

  test('streams pi Frame 0 with Markdown, multi-paragraph, >9-row, top-clipped prompts, and post-tool Step 2 when prompt scrolled off', () => {
    // 1. Markdown user prompt rendered by pi-tui (backticks, bold, link stripped on screen).
    const mdPrompt =
      'Fix `live-preview-pi.ts` **please** and check [docs](https://example.com/guide)'
    const mdScreen = piScreen([
      piBoxRow('                                                    '),
      piBoxRow(' Fix live-preview-pi.ts please and check docs       '),
      piBoxRow('                                                    '),
      '',
      piThinkRow('Inspecting live-preview-pi.ts now.'),
      '',
      ' I found the issue.',
    ])
    expect(
      extractHerdrLivePreview('pi', mdScreen, null, {
        lastUserPrompt: mdPrompt,
      }),
    ).toEqual({
      text: 'I found the issue.',
      thinking: 'Inspecting live-preview-pi.ts now.',
    })

    // 2. Multi-paragraph + >9-row wrapped prompt inside contiguous bg box AND unboxed transparent theme.
    const longParagraphs = [
      'First paragraph explains the architecture in detail across lines.',
      '',
      ...Array.from(
        { length: 10 },
        (_, idx) => `Requirement line number ${idx + 1} for pi streaming.`,
      ),
    ]
    const rawMultiPrompt = longParagraphs.join('\n')
    const boxedMulti = piScreen([
      piBoxRow(' '),
      ...longParagraphs.map((line) => piBoxRow(` ${line} `)),
      piBoxRow(' '),
      '',
      ' Understood all 10 requirements.',
    ])
    expect(
      extractHerdrLivePreview('pi', boxedMulti, null, {
        lastUserPrompt: rawMultiPrompt,
      }),
    ).toEqual({
      text: 'Understood all 10 requirements.',
    })

    const unboxedMulti = piScreen([
      ' [Extensions]',
      '   magpie.ts',
      '',
      ...longParagraphs.map((line) => (line ? ` ${line}` : '')),
      '',
      ' Unboxed prompt matched.',
    ])
    expect(
      extractHerdrLivePreview('pi', unboxedMulti, null, {
        lastUserPrompt: rawMultiPrompt,
      }),
    ).toEqual({
      text: 'Unboxed prompt matched.',
    })

    // 3. Very long prompt partially scrolled off row 0 (`boxStart === 0` suffix match).
    const clippedPromptBox = piScreen([
      piBoxRow(' Requirement line number 9 for pi streaming. '),
      piBoxRow(' Requirement line number 10 for pi streaming. '),
      piBoxRow(' '),
      '',
      ' Clipped long prompt matched.',
    ])
    expect(
      extractHerdrLivePreview('pi', clippedPromptBox, null, {
        lastUserPrompt: rawMultiPrompt,
      }),
    ).toEqual({
      text: 'Clipped long prompt matched.',
    })

    // 4. Post-tool Step 2+ (`afterToolStep: true`): user prompt scrolled completely off-screen behind tool boxes.
    const postToolScrolledPrompt = piScreen([
      piBoxRow(' $ bun test ', '48;2;57;61;25'),
      piBoxRow(' 42 pass, 0 fail ', '48;2;57;61;25'),
      piBoxRow(' Took 1.2s ', '48;2;57;61;25'),
      '',
      piThinkRow('All 42 tests passed, summarizing results.'),
      '',
      ' All 42 tests passed with zero failures.',
    ])
    expect(
      extractHerdrLivePreview('pi', postToolScrolledPrompt, null, {
        lastUserPrompt: 'Run tests and summarize',
        afterToolStep: true,
      }),
    ).toEqual({
      text: 'All 42 tests passed with zero failures.',
      thinking: 'All 42 tests passed, summarizing results.',
    })
    // Without `afterToolStep`, a screen lacking the active user prompt still fails closed on Frame 0.
    expect(
      extractHerdrLivePreview('pi', postToolScrolledPrompt, null, {
        lastUserPrompt: 'Run tests and summarize',
      }),
    ).toBeNull()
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
