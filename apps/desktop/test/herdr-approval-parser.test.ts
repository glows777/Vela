import { describe, expect, test } from 'bun:test'
import {
  parseApprovalScreen,
  parseUnreportedApprovalScreen,
} from '../src/main/herdr/approval-parser.ts'
import { alignApprovalPrompt } from '../src/main/herdr/approval-prompt-align.ts'
import { isScreenDialog } from '../src/main/herdr/approval-prompt-bare.ts'
import { inputBoxShows } from '../src/main/herdr/live-input-box.ts'
import {
  extractCodexComposer,
  isAgyInputBoxShows,
  isScreenBlockedOrModal,
  waitsOnPerson,
} from '../src/main/herdr/submit-screen.ts'
import {
  isAgyWriteInLabel,
  isFreeTextPlaceholderLabel,
  mergeScrolledApproval,
  sameScrolledApprovalList,
} from '../src/shared/herdr-approval-scroll.ts'

describe('parseApprovalScreen (truth-driven 3A)', () => {
  test('extracts verbatim options from a high-confidence numbered permission menu', () => {
    const screen = [
      'Bash command',
      '  rm -rf build/',
      '',
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. Yes, and always allow for this session',
      '  3. No',
      '',
      'Esc to cancel',
    ].join('\n')

    const parsed = parseApprovalScreen({
      screen,
      kind: 'permission',
      engine: 'claude-code',
    })
    expect(parsed).toMatchObject({
      kind: 'permission',
      mode: 'numbered',
      title: 'Do you want to proceed?',
      screen,
      cursor: 0,
      cancel: true,
      context: {
        raw: 'Bash command\nrm -rf build/',
      },
      options: [
        {
          label: 'Yes',
          number: '1',
          selected: true,
          keys: ['1', 'enter'],
          primary: true,
        },
        {
          label: 'Yes, and always allow for this session',
          number: '2',
          keys: ['2', 'enter'],
        },
        { label: 'No', number: '3', keys: ['3', 'enter'] },
      ],
    })
  })

  test('supports agy command approval dialog with model footer and rejects folded commands', () => {
    const screen = [
      'Command',
      '────────────────────────',
      'Run this command?',
      '> 1. Yes, run command',
      '  2. No, cancel',
      '  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command',
      'esc to cancel                          Gemini 4 Neon · high',
    ].join('\n')

    const parsed = parseApprovalScreen({
      screen,
      kind: 'permission',
      engine: 'agy',
    })
    expect(parsed.mode).toBe('numbered')
    expect(parsed.options).toMatchObject([
      {
        label: 'Yes, run command',
        number: '1',
        selected: true,
        keys: ['1', 'enter'],
        primary: true,
      },
      { label: 'No, cancel', number: '2', keys: ['2', 'enter'] },
    ])

    const folded = [
      'Command',
      '  ⋯ (14 lines hidden)',
      'Run this command?',
      '> 1. Yes, run command',
      '  2. No, cancel',
    ].join('\n')
    expect(
      parseApprovalScreen({ screen: folded, kind: 'permission', engine: 'agy' })
        .mode,
    ).toBe('inline-terminal')
  })

  test('returns text-input for agy plan review expecting feedback', () => {
    const screen = [
      'Plan review',
      '────────────────────────',
      'Review implementation_plan.md before execution.',
      'Approve or provide feedback to revise the plan.',
    ].join('\n')

    const parsed = parseApprovalScreen({
      screen,
      kind: 'question',
      engine: 'agy',
      msg: 'Waiting for plan review',
    })
    expect(parsed.mode).toBe('text-input')
    expect(parsed.kind).toBe('question')
    expect(parsed.title).toBe('Waiting for plan review')
    expect(parsed.options).toBeUndefined()
  })

  test('detects (y/n), [Y/n], and [y/N] confirm prompts', () => {
    const yesDefault = parseApprovalScreen({
      screen: 'Overwrite config.json? [Y/n]',
      kind: 'permission',
      engine: 'codex',
    })
    expect(yesDefault.mode).toBe('confirm')
    expect(yesDefault.title).toBe('Overwrite config.json?')
    expect(yesDefault.options).toMatchObject([
      { label: 'Yes', number: '1', keys: ['y', 'enter'], primary: true },
      { label: 'No', number: '2', keys: ['n', 'enter'] },
    ])

    const noDefault = parseApprovalScreen({
      screen: 'Delete branch? (y/N):',
      kind: 'permission',
      engine: 'pi',
    })
    expect(noDefault.mode).toBe('confirm')
    expect(noDefault.options).toMatchObject([
      { label: 'Yes', number: '1', keys: ['y', 'enter'] },
      { label: 'No', number: '2', keys: ['n', 'enter'], primary: true },
    ])
  })

  test('falls back to inline-terminal for ambiguous, unnumbered, non-sequential, multi-select, or auth screens', () => {
    // Color-only / unnumbered highlight menu.
    expect(
      parseApprovalScreen({
        screen: 'Allow network access?\n  Allow\n  Deny',
        kind: 'permission',
        engine: 'claude',
      }).mode,
    ).toBe('inline-terminal')

    // Non-sequential numbering or not starting at 1.
    expect(
      parseApprovalScreen({
        screen: 'Pick one?\n1. Alpha\n3. Gamma',
        kind: 'question',
        engine: 'pi',
      }).mode,
    ).toBe('inline-terminal')
    expect(
      parseApprovalScreen({
        screen: 'Pick one?\n2. Beta\n3. Gamma',
        kind: 'question',
        engine: 'pi',
      }).mode,
    ).toBe('inline-terminal')

    // Plain markdown list with colon header and no cursor/hint.
    expect(
      parseApprovalScreen({
        screen: 'Summary:\n1. Updated parser\n2. Added tests',
        kind: 'permission',
        engine: 'claude',
      }).mode,
    ).toBe('inline-terminal')

    // Multi-select checkboxes are now parsed cleanly with checked state and spaceToggles.
    const multi = parseApprovalScreen({
      screen:
        'Select packages?\n❯ 1. [x] core\n  2. [ ] cli\n↑/↓ Navigate · space Toggle · Enter to submit',
      kind: 'question',
      engine: 'agy',
    })
    expect(multi.mode).toBe('numbered')
    expect(multi.spaceToggles).toBe(true)
    expect(multi.cursor).toBe(0)
    expect(multi.options).toMatchObject([
      { label: 'core', number: '1', checked: true, selected: true },
      { label: 'cli', number: '2', checked: false },
    ])

    // Multiple cursor markers (ambiguous).
    expect(
      parseApprovalScreen({
        screen: 'Choose one?\n> 1. One\n> 2. Two',
        kind: 'question',
        engine: 'codex',
      }).mode,
    ).toBe('inline-terminal')

    // Auth flow without numbered menu.
    expect(
      parseApprovalScreen({
        screen: 'Visit https://example.com/device and enter code ABCD-1234',
        kind: 'auth',
        engine: 'codex',
      }),
    ).toMatchObject({
      kind: 'auth',
      mode: 'inline-terminal',
      title: 'Authentication required',
    })
  })

  test('detects Antigravity ┃ subagent approval bar above live input box and ignores quoted or folded panels', () => {
    const subagentScreen = [
      '● Spawned 1 subagent (ctrl+o to expand)',
      '',
      ' ┃ self needs approval for Bash',
      ' ┃ ──────────────────────────────────────────────────────────────────────────',
      ' ┃',
      ' ┃ ● Bash(touch s5.txt)',
      ' ┃',
      ' ┃ ctrl+k approve · alt+j manage',
      '────────────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────────────',
      '  ● Agent(self: S5 Shell Runner)  Blocked · Bash · 6s',
      '────────────────────────────────────────────────────────────────────────────────',
      '? for shortcuts                             Gemini 4 Neon · high · 1 subagent(s)',
    ].join('\n')

    const parsed = parseApprovalScreen({
      screen: subagentScreen,
      kind: 'permission',
      engine: 'agy',
    })
    expect(parsed).toMatchObject({
      kind: 'permission',
      mode: 'confirm',
      title: 'self needs approval for Bash',
      screen: subagentScreen,
      context: {
        title: 'Bash',
        command: 'touch s5.txt',
      },
      options: [
        { label: 'Approve', number: '1', keys: ['ctrl+k'], primary: true },
        { label: 'Deny', number: '2', keys: ['alt+j', '2', 'esc'] },
      ],
    })

    // Also works when the subagent status row is absent under the live input box.
    const bare = subagentScreen.replace(
      '  ● Agent(self: S5 Shell Runner)  Blocked · Bash · 6s\n',
      '',
    )
    expect(
      parseApprovalScreen({ screen: bare, kind: 'permission', engine: 'agy' }),
    ).toMatchObject({
      mode: 'confirm',
      title: 'self needs approval for Bash',
    })

    // Quoted bar in prose (not directly above the input box horizontal rule) must not trigger.
    const quoted = [
      '┃ ctrl+k approve · alt+j manage',
      'that is what it said.',
      '────────────────────',
      '> ',
      '────────────────────',
      '? for shortcuts',
    ].join('\n')
    expect(
      parseApprovalScreen({ screen: quoted, kind: 'permission', engine: 'agy' })
        .mode,
    ).toBe('inline-terminal')

    // Folded lines inside a ┃ bar must still fail closed to inline-terminal.
    const foldedSubagent = [
      ' ┃ self needs approval for Bash',
      ' ┃ ⋯ (12 lines hidden)',
      ' ┃ ctrl+k approve · alt+j manage',
      '────────────────────────────────────────',
      '>',
    ].join('\n')
    expect(
      parseApprovalScreen({
        screen: foldedSubagent,
        kind: 'permission',
        engine: 'agy',
      }).mode,
    ).toBe('inline-terminal')

    // Non-agy engines ignore ┃ panel syntax.
    expect(
      parseApprovalScreen({
        screen: subagentScreen,
        kind: 'permission',
        engine: 'claude',
      }).mode,
    ).toBe('inline-terminal')
  })

  test('parses multi-select checkboxes with Submit row, inline Type something row, and queue counter', () => {
    const screen = [
      'Question 1/2                                      1 of 3',
      'Which frameworks should we target?',
      '  1. [✔] React',
      '❯ 2. [ ] Solid',
      '  3. [ ] Type something.',
      '  4. Submit',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n')

    const parsed = parseApprovalScreen({
      screen,
      kind: 'question',
      engine: 'claude',
    })
    expect(parsed.mode).toBe('numbered')
    expect(parsed.cursor).toBe(1)
    expect(parsed.cancel).toBe(true)
    expect(parsed.context?.queue).toBe('1 of 3')
    expect(parsed.submit).toEqual({ label: 'Submit', row: 3 })
    expect(parsed.options).toMatchObject([
      { label: 'React', number: '1', checked: true },
      { label: 'Solid', number: '2', checked: false, selected: true },
      { label: 'Type something.', number: '3', checked: false, freeText: true },
    ])
  })

  test('parses scrollable numbered menus (↑ N. / … +M more) and merges scrolled windows cleanly', () => {
    const page1 = parseApprovalScreen({
      screen: [
        'Select model',
        '❯ 1. claude-sonnet-4-6',
        '  2. claude-opus-4-6',
        '  3. claude-haiku-4-5',
        '  … +2 more',
        'Enter to select · ↑/↓ to navigate · Esc to cancel',
      ].join('\n'),
      kind: 'question',
      engine: 'claude',
    })
    expect(page1.mode).toBe('numbered')
    expect(page1.moreAbove).toBeUndefined()
    expect(page1.moreBelow).toBe(2)

    const page2 = parseApprovalScreen({
      screen: [
        'Select model',
        '  ↑ 3. claude-haiku-4-5',
        '❯ 4. gpt-5.4',
        '  5. gemini-2.5-pro',
        'Enter to select · ↑/↓ to navigate · Esc to cancel',
      ].join('\n'),
      kind: 'question',
      engine: 'claude',
    })
    expect(page2.mode).toBe('numbered')
    expect(page2.moreAbove).toBe(2)
    expect(page2.moreBelow).toBeUndefined()
    expect(sameScrolledApprovalList(page1, page2)).toBe(true)

    const merged = mergeScrolledApproval(page1, page2)!
    expect(merged.options?.map((o) => `${o.number}:${o.label}`)).toEqual([
      '1:claude-sonnet-4-6',
      '2:claude-opus-4-6',
      '3:claude-haiku-4-5',
      '4:gpt-5.4',
      '5:gemini-2.5-pro',
    ])
    expect(merged.moreAbove).toBeUndefined()
    expect(merged.moreBelow).toBeUndefined()
    expect(merged.cursor).toBe(3)
  })

  test('parses bare unnumbered menus, cycleable rows, Agy effort slider, and quota dialogs via unreported parser', () => {
    // 1. pi unnumbered select menu
    const piScreen = [
      'Select an action',
      '→ Retry with smaller diff',
      '  Skip this step',
      '  Abort task',
      'Enter to select · Esc to cancel',
    ].join('\n')
    const piParsed = parseUnreportedApprovalScreen({
      screen: piScreen,
      engine: 'pi',
    })
    expect(piParsed).toMatchObject({
      mode: 'numbered',
      bare: true,
      cursor: 0,
      cancel: true,
      title: 'Select an action',
      options: [
        { label: 'Retry with smaller diff', selected: true },
        { label: 'Skip this step' },
        { label: 'Abort task' },
      ],
    })

    // 2. Cycleable rows & Agy Effort slider (unnumbered bare menu)
    const effortScreen = [
      'Select model',
      '> Gemini 4 Neon',
      '  Claude Opus 4.6',
      '  Effort  ◂ ●─◉──○ ▸  high',
      '  Mode    ‹ Balanced ›',
      'Enter to confirm · ←/→ to adjust · Esc to cancel',
    ].join('\n')
    const effortParsed = parseUnreportedApprovalScreen({
      screen: effortScreen,
      engine: 'agy',
    })
    expect(effortParsed).not.toBeNull()
    expect(effortParsed?.options).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: 'Effort',
          value: 'high',
          cycles: true,
          free: true,
        }),
        expect.objectContaining({
          label: 'Mode',
          value: 'Balanced',
          cycles: true,
        }),
      ]),
    )

    // 3. Agy quota / credit dialog with detail pairs
    const quotaScreen = [
      'Antigravity CLI   quota limit reached',
      'Quota limit reached',
      '> Add AI credits',
      '  Purchase top-up credits in your browser right now',
      '  Switch model',
      '  Continue working with another available model via slash model',
      'Keyboard: ↑/↓ Navigate  enter Select  esc Close',
    ].join('\n')
    const quotaParsed = parseUnreportedApprovalScreen({
      screen: quotaScreen,
      engine: 'agy',
    })
    expect(quotaParsed).toMatchObject({
      mode: 'numbered',
      bare: true,
      title: 'Quota limit reached',
      options: [
        {
          label: 'Add AI credits',
          detail: 'Purchase top-up credits in your browser right now',
          selected: true,
        },
        {
          label: 'Switch model',
          detail:
            'Continue working with another available model via slash model',
        },
      ],
    })

    // 4. Pre-turn-1 trust dialog without OSC 7501 blocked
    const trustScreen = [
      '/workspace/project',
      'Do you trust the files in this folder?',
      '❯ 1. Yes, proceed',
      '  2. No, exit',
      'Enter to confirm · Esc to exit',
    ].join('\n')
    const trustParsed = parseUnreportedApprovalScreen({
      screen: trustScreen,
      engine: 'claude',
    })
    expect(trustParsed).toMatchObject({
      mode: 'numbered',
      title: 'Do you trust the files in this folder?',
      options: [
        { label: 'Yes, proceed', number: '1', selected: true },
        { label: 'No, exit', number: '2' },
      ],
    })

    // 5. Quoted `<hc>` dialog note inside a normal idle screen MUST NOT trigger a fake dialog
    const quotedIdle = [
      '<hc from="t2">',
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. No',
      'Esc to cancel',
      '</hc>',
      '────────────────────────────────────────',
      '❯ ',
      '────────────────────────────────────────',
      '? for shortcuts',
    ].join('\n')
    expect(
      parseUnreportedApprovalScreen({ screen: quotedIdle, engine: 'claude' }),
    ).toBeNull()
  })

  test('G2: recognizes Agy Write-in..., Write-in…, and Write-in reply* as freeText placeholder options across parser and AlignPrompt', () => {
    for (const writeInLabel of [
      'Write-in...',
      'Write-in…',
      'Write-in reply...',
    ]) {
      expect(isAgyWriteInLabel(writeInLabel)).toBe(true)
      expect(isFreeTextPlaceholderLabel(writeInLabel)).toBe(true)
      const screen = [
        'Question 1/1: Which colour?',
        '',
        '> 1. Red',
        '  2. Blue',
        `  3. ${writeInLabel}`,
        '',
        '  ↑/↓ Navigate · enter Select · esc Skip',
      ].join('\n')
      const parsed = parseApprovalScreen({
        screen,
        kind: 'question',
        engine: 'agy',
      })
      expect(parsed.mode).toBe('numbered')
      expect(parsed.options?.[2]).toMatchObject({
        number: '3',
        label: writeInLabel,
        freeText: true,
      })

      const aligned = alignApprovalPrompt(parsed, [
        {
          id: 'agy:q1',
          name: 'ask_question',
          input: {
            questions: [
              {
                header: 'Palette',
                question: 'Which colour?',
                options: [
                  { label: 'Red', description: 'Warm primary' },
                  { label: 'Blue', description: 'Cool primary' },
                ],
              },
            ],
          },
        },
      ])!
      expect(aligned.header).toBe('Palette')
      expect(aligned.options?.[0]?.detail).toBe('Warm primary')
      expect(aligned.options?.[2]).toMatchObject({
        number: '3',
        label: writeInLabel,
        freeText: true,
      })
    }
    expect(isFreeTextPlaceholderLabel('Custom answer already typed')).toBe(
      false,
    )
  })

  test('G3 & G11-Agy: recognizes agy 1.6.4 subagent/swarm work rows under input box, blocks wrapped prose above input box, and excludes user /model esc Go Back', () => {
    // G3: agy 1.6.4 subagent/swarm work panel rows (`● Agent(...)`, `● Swarm(...)`, `↓ N more`) under live input box
    const swarmWorkScreen = [
      '> 选A：全量修复',
      '  一定的收口说明，防止被误判为无编号菜单',
      '  继续输出第二行折行文本',
      '────────────────────────────────────────────────────────────────────────────────',
      '> ',
      '────────────────────────────────────────────────────────────────────────────────',
      '  ● Swarm(engine-parity)  Working · 6 agents · 18s',
      '  ● Agent(approvals: Slice 1)  Working · Edit · 12s',
      '  ○ Agent(delivery: Slice 2)  Waiting · 4s',
      '  ◉ Agent(transcripts: Slice 3)  Working · Read · 9s',
      '  ◌ Agent(queues: Slice 4)  Queued',
      '  • Background check running',
      '  ↓ 2 more',
      '────────────────────────────────────────────────────────────────────────────────',
      'esc to cancel                                          Gemini 4 Neon · xhigh',
    ].join('\n')

    expect(inputBoxShows(swarmWorkScreen)).toBe(true)
    expect(
      parseUnreportedApprovalScreen({ screen: swarmWorkScreen, engine: 'agy' }),
    ).toBeNull()
    expect(
      parseApprovalScreen({
        screen: swarmWorkScreen,
        kind: 'question',
        engine: 'agy',
      }).mode,
    ).toBe('inline-terminal')

    // G3 defense-in-depth: even if footer below input box has non-standard dialog hints,
    // wrapped cursor-like prose ABOVE an input box (`inputBoxBelow`) must never parse as a bare menu.
    const wrappedProseAboveBox = [
      '> Option A summary from user prompt',
      '  wrapped continuation line one',
      '  Option B aligned paragraph line',
      '────────────────────────────────────────',
      '> ',
      '────────────────────────────────────────',
      'Some custom statusbar',
      'Enter to select · Esc to cancel',
    ].join('\n')
    expect(
      parseUnreportedApprovalScreen({
        screen: wrappedProseAboveBox,
        engine: 'agy',
      }),
    ).toBeNull()

    // G11-Agy: user-opened `/model` picker (`Keyboard: ... esc Go Back`) MUST be excluded from unreported probes
    const agyModelPickerScreen = [
      'Select model',
      '> Gemini 4 Neon     (current)',
      '  Claude Sonnet 4.6',
      '  Effort            ◂ ● ● ◉ ○ ▸',
      '                    low medium high xhigh',
      'Keyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Go Back',
    ].join('\n')
    expect(
      parseUnreportedApprovalScreen({
        screen: agyModelPickerScreen,
        engine: 'agy',
      }),
    ).toBeNull()

    // Meanwhile Agy quota dialog (`Add AI credits / Switch model / Not now` with `esc Close`) stays detected!
    const agyQuotaWithNotNow = [
      'Antigravity CLI   quota limit reached',
      'You reached your usage limit for this model.',
      '> Add AI credits',
      '  Purchase top-up credits in your browser right now',
      '  Switch model',
      '  Continue with another available model in this session',
      '  Not now',
      '  Return to your session without sending a new turn',
      'Keyboard: ↑/↓ Navigate  enter Select  esc Close',
    ].join('\n')
    const parsedQuota = parseUnreportedApprovalScreen({
      screen: agyQuotaWithNotNow,
      engine: 'agy',
    })
    expect(parsedQuota?.options?.map((o) => o.label)).toEqual([
      'Add AI credits',
      'Switch model',
      'Not now',
    ])
  })

  test('unifies live input-box detection across Codex, Claude, Agy, and Pi without suppressing real dialogs (#1342)', () => {
    // 1. Codex borderless composer: idle reply mentioning Esc to cancel & blocked numbered reply must not trigger fake cards.
    const codexIdleReply = [
      '› First line of user prompt',
      '  /tmp/image.png',
      '',
      '• Press Esc to cancel if a modal opens.',
      '',
      '› Ask Codex to do anything',
      '',
      '  GPT-6.3 Astra xhigh · ~ · Context 80% used · 5h 33% left · weekly 90% left',
      '  ← for agents · ? for shortcuts                                           ⚠ 2 warnings · f2 to view',
    ].join('\n')
    expect(inputBoxShows(codexIdleReply)).toBe(true)
    expect(isScreenDialog(codexIdleReply)).toBe(false)
    expect(waitsOnPerson(codexIdleReply)).toBe(false)
    expect(isScreenBlockedOrModal(codexIdleReply)).toBe(false)
    expect(extractCodexComposer(codexIdleReply)).toBe(
      'Ask Codex to do anything',
    )
    expect(
      parseUnreportedApprovalScreen({
        screen: codexIdleReply,
        kind: 'question',
        engine: 'codex',
      }),
    ).toBeNull()

    const codexBlockedNumbered = [
      '• Which approach do you prefer?',
      '  1. Keep current schema',
      '  2. Migrate to v5',
      '',
      '› Ask Codex to do anything',
      '',
      '  GPT-6.3 Astra xhigh · ~ · Context 80% used',
    ].join('\n')
    expect(
      parseApprovalScreen({
        screen: codexBlockedNumbered,
        kind: 'question',
        engine: 'codex',
      }).mode,
    ).toBe('inline-terminal')

    // Non-regression: real Codex unnumbered choice menus MUST NOT match extractCodexComposer and MUST remain detected.
    for (const [screen, expected] of [
      [
        [
          'Allow Codex to run this command?',
          '› Yes, allow',
          '  No, cancel',
          '  Enter to confirm · Esc to cancel',
        ].join('\n'),
        ['Yes, allow', 'No, cancel'],
      ],
      [
        [
          'Select reasoning effort',
          '› High',
          '  Medium',
          '',
          '  Enter to select · Esc to cancel',
        ].join('\n'),
        ['High', 'Medium'],
      ],
    ] as const) {
      expect(extractCodexComposer(screen)).toBeNull()
      expect(inputBoxShows(screen)).toBe(false)
      expect(isScreenDialog(screen)).toBe(true)
      expect(waitsOnPerson(screen)).toBe(true)
      expect(isScreenBlockedOrModal(screen)).toBe(true)
      expect(
        parseUnreportedApprovalScreen({
          screen,
          kind: 'question',
          engine: 'codex',
        })?.options?.map((o) => o.label),
      ).toEqual(expected)
    }

    // 2. Claude Code: 3-line status footer + esc to cancel, plus tall (>10 / >16 row) multi-line drafts.
    const claudeThreeLineFooter = [
      '────────────────────────────────────────────────────────────',
      '❯ first draft line',
      '  second draft line',
      '────────────────────────────────────────────────────────────',
      '  Vela on main · DeepSeek',
      '  2 background tasks running',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
      '  esc to cancel',
    ].join('\n')
    expect(inputBoxShows(claudeThreeLineFooter)).toBe(true)
    expect(isScreenDialog(claudeThreeLineFooter)).toBe(false)
    expect(waitsOnPerson(claudeThreeLineFooter)).toBe(false)
    expect(isScreenBlockedOrModal(claudeThreeLineFooter)).toBe(false)
    expect(
      parseUnreportedApprovalScreen({
        screen: claudeThreeLineFooter,
        kind: 'question',
        engine: 'claude',
      }),
    ).toBeNull()

    // Real claude 2.1.358 bypass footer without `? for shortcuts` (including trailing `· ← for agents`).
    const claudeBypassIdle = [
      '────────────────────────────────────────────────────────────',
      '❯\u00a0Try "refactor host.ts"',
      '────────────────────────────────────────────────────────────',
      '  Vela on main DeepSeek V4.1 Flash · xinze-ant',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents',
    ].join('\n')
    expect(inputBoxShows(claudeBypassIdle)).toBe(true)
    expect(isScreenDialog(claudeBypassIdle)).toBe(false)

    const claudeTallDraftBlocked = [
      '⏺ Which option should we pick?',
      '  1. Option A',
      '  2. Option B',
      '────────────────────────────────────────────────────────────',
      '❯\u00a0line 1',
      ...Array.from({ length: 11 }, (_, i) => `  line ${i + 2}`),
      '────────────────────────────────────────────────────────────',
      '  Vela on main DeepSeek V4.1 Flash',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ].join('\n')
    expect(
      parseApprovalScreen({
        screen: claudeTallDraftBlocked,
        kind: 'question',
        engine: 'claude',
      }).mode,
    ).toBe('inline-terminal')

    const claudeVeryTallDraft = [
      '────────────────────────────────────────────────────────────',
      '❯ line 1',
      ...Array.from({ length: 16 }, (_, i) => `  line ${i + 2}`),
      '────────────────────────────────────────────────────────────',
      '  esc to cancel',
    ].join('\n')
    expect(inputBoxShows(claudeVeryTallDraft)).toBe(true)
    expect(isScreenDialog(claudeVeryTallDraft)).toBe(false)
    expect(waitsOnPerson(claudeVeryTallDraft)).toBe(false)
    expect(
      parseUnreportedApprovalScreen({
        screen: claudeVeryTallDraft,
        kind: 'question',
        engine: 'claude',
      }),
    ).toBeNull()

    // 3. Agy: wrapped subagent rows, Braille spinner work rows, bottom dynamic panels (/context, /agents),
    //    tall (>16-row) drafts, and 3 stacked bottom panels.
    const agyLiveScreens = [
      // Real agy 1.6.5 hides `? for shortcuts` when the input box has text, leaving only the right-aligned model footer.
      [
        '──────────────────────────────────────────────────────────',
        '> test line 1',
        '  /tmp/a.png',
        '──────────────────────────────────────────────────────────',
        '                                auto · Gemini Neon · xhigh',
      ].join('\n'),
      [
        '──────────────────────────────────────────────────────────',
        '> Draft first line',
        '  /Users/dev/.local/state/herdr-core/default/files/t1mq/image-2.png',
        '──────────────────────────────────────────────────────────',
        '● Agent(self: Slice 1 Implementer) · Gemini Neon',
        '  Running command · 11m16s',
        '──────────────────────────────────────────────────────────',
        'esc to cancel   auto · Gemini Neon · xhigh · 1 subagent',
      ].join('\n'),
      [
        '──────────────────────────────────────────────────────────',
        '> Draft first line',
        '  /tmp/image.png',
        '──────────────────────────────────────────────────────────',
        '  ⠋ Agent(worker-1) · Running tests · 12s',
        '──────────────────────────────────────────────────────────',
        'esc to cancel                    auto · Gemini Neon · xhigh',
      ].join('\n'),
      [
        '──────────────────────────────────────────────────────────',
        '> Draft first line',
        '  /tmp/image.png',
        '──────────────────────────────────────────────────────────',
        'Context Usage: 42% (84k / 200k)',
        '  System: 12k · History: 72k',
        '──────────────────────────────────────────────────────────',
        'esc to close                     auto · Gemini Neon · xhigh',
      ].join('\n'),
      [
        '──────────────────────────────────────────────────────────',
        '> ',
        '──────────────────────────────────────────────────────────',
        'Agents (2 active)',
        '> self: Slice 1 Implementer   Running · 11m',
        '  research: Codebase Audit    Done · 2m',
        '──────────────────────────────────────────────────────────',
        'esc to close                     auto · Gemini Neon · xhigh',
      ].join('\n'),
      [
        '──────────────────────────────────────────────────────────',
        '> line 1',
        ...Array.from({ length: 16 }, (_, i) => `  line ${i + 2}`),
        '──────────────────────────────────────────────────────────',
        'esc to cancel                    auto · Gemini Neon · xhigh',
      ].join('\n'),
      [
        '──────────────────────────────────────────────────────────',
        '> Draft first line',
        '  /tmp/image.png',
        '──────────────────────────────────────────────────────────',
        '● Swarm(main) · 2 agents',
        '──────────────────────────────────────────────────────────',
        '● Agent(sub-1) · Running',
        '──────────────────────────────────────────────────────────',
        '● [14:00] Background task',
        '──────────────────────────────────────────────────────────',
        'esc to cancel                    auto · Gemini Neon · xhigh',
      ].join('\n'),
    ]
    for (const screen of agyLiveScreens) {
      expect(inputBoxShows(screen)).toBe(true)
      expect(isAgyInputBoxShows(screen)).toBe(true)
      expect(isScreenDialog(screen)).toBe(false)
      expect(waitsOnPerson(screen)).toBe(false)
      expect(isScreenBlockedOrModal(screen)).toBe(false)
      expect(
        parseUnreportedApprovalScreen({
          screen,
          kind: 'question',
          engine: 'agy',
        }),
      ).toBeNull()
    }

    // Adversarial non-regression: real command approval below an old rule-framed user prompt,
    // and real rule-bordered bare dialog with explicit Enter-to-select hint MUST still be detected.
    const realCmdBelowOldPrompt = [
      '──────────────────────────────────────────────────────────',
      '> run rm -rf build',
      '──────────────────────────────────────────────────────────',
      'Command',
      'Run this command?',
      '> 1. Yes, run command',
      '  2. No, cancel',
      '──────────────────────────────────────────────────────────',
      'esc to cancel                          Gemini 4 Neon · high',
    ].join('\n')
    expect(inputBoxShows(realCmdBelowOldPrompt)).toBe(false)
    expect(isScreenDialog(realCmdBelowOldPrompt)).toBe(true)
    expect(waitsOnPerson(realCmdBelowOldPrompt)).toBe(true)
    expect(
      parseApprovalScreen({
        screen: realCmdBelowOldPrompt,
        kind: 'permission',
        engine: 'agy',
      }).options?.map((o) => o.label),
    ).toEqual(['Yes, run command', 'No, cancel'])

    const realRuleBorderedBareDialog = [
      'Select an option',
      '──────────────────────────────────────────────────────────',
      '> Yes, proceed',
      '  No, cancel',
      '──────────────────────────────────────────────────────────',
      'Enter to select · Esc to cancel',
    ].join('\n')
    expect(inputBoxShows(realRuleBorderedBareDialog)).toBe(false)
    expect(isScreenDialog(realRuleBorderedBareDialog)).toBe(true)
    expect(waitsOnPerson(realRuleBorderedBareDialog)).toBe(true)
    expect(
      parseUnreportedApprovalScreen({
        screen: realRuleBorderedBareDialog,
        kind: 'question',
        engine: 'agy',
      })?.options?.map((o) => o.label),
    ).toEqual(['Yes, proceed', 'No, cancel'])

    // 4. Pi / Vela spinner top border directly beneath a numbered reply does not wrap into Option 2.
    const piSpinnerBelowNumbered = [
      'Which plan?',
      '  1. Plan A',
      '  2. Plan B',
      '── ⠋ Retrying (1/3) in 2s... (escape to cancel) ────────────────────────',
      '',
      '────────────────────────────────────────────────────────────────────────',
      ' ~/codes/wcg/Vela',
    ].join('\n')
    expect(
      parseApprovalScreen({
        screen: piSpinnerBelowNumbered,
        kind: 'question',
        engine: 'pi',
      }).mode,
    ).toBe('inline-terminal')
  })
})
